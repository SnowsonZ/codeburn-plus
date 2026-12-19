// Live OpenCode Go quota via the local OpenCode server's usage endpoint.
//
// OpenCode 2.x runs a loopback HTTP service and writes its address and a
// random Basic-auth password to <state>/service.json (mode 0600). The desktop
// plugin reads GET /api/experimental/usage/limits through that same service.
// We read the service descriptor fresh on each attempt, restrict requests to
// loopback HTTP, and never log or persist the password.
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { quotaRequestSignal, sanitizeError } from './security.js'
import type { QuotaProvider, QuotaWindow } from './types.js'

const USAGE_PATH = '/api/experimental/usage/limits'
const SOURCE_FOOTER = ['Source: OpenCode Go']
const SIGNED_OUT_FOOTER = ['Sign in to OpenCode Console in the OpenCode app, then refresh.']
const NO_GO_FOOTER = ['This OpenCode workspace has no Go plan allowance.']
const REJECTED_FOOTER = ['OpenCode rejected the local service credential.']
const UNAVAILABLE_FOOTER = ['OpenCode is temporarily unavailable.']
const PARSE_FOOTER = ['OpenCode returned an unrecognized quota response.']
const MAX_SERVICE_BYTES = 16 * 1024

type MeterKey = 'rolling' | 'weekly' | 'monthly'
const WINDOW_KEYS: ReadonlyArray<[MeterKey, string]> = [
  ['rolling', '5-hour'],
  ['weekly', 'Weekly'],
  ['monthly', 'Monthly'],
]

export type OpenCodeDeps = {
  fetch: typeof fetch
  servicePath: string
  readFile: (filePath: string) => Promise<string | null>
  env: NodeJS.ProcessEnv
}

function stateDir(env: NodeJS.ProcessEnv): string {
  const override = env['OPENCODE_STATE_DIR']?.trim()
  if (override) return override
  const xdg = env['XDG_STATE_HOME']?.trim()
  if (xdg) return path.join(xdg, 'opencode')
  return path.join(os.homedir(), '.local', 'state', 'opencode')
}

function servicePath(env: NodeJS.ProcessEnv): string {
  const explicit = env['OPENCODE_SERVICE_FILE']?.trim()
  return explicit || path.join(stateDir(env), 'service.json')
}

function defaultDeps(): OpenCodeDeps {
  return {
    fetch: globalThis.fetch,
    servicePath: servicePath(process.env),
    readFile: async filePath => {
      try {
        const raw = await readFile(filePath, 'utf8')
        return raw.length <= MAX_SERVICE_BYTES ? raw : null
      } catch {
        return null
      }
    },
    env: process.env,
  }
}

function empty(connection: QuotaProvider['connection'], footerLines: string[] = []): QuotaProvider {
  return { provider: 'opencode', connection, primary: null, details: [], planLabel: null, footerLines }
}

function clampPercent(value: number): number {
  return Math.min(1, Math.max(0, value / 100))
}

function parseMeter(raw: unknown): { percent: number; resetsAt: string | null } | null {
  if (!raw || typeof raw !== 'object') return null
  const meter = raw as Record<string, unknown>
  if (typeof meter['percent'] !== 'number' || !Number.isFinite(meter['percent'])) return null
  if (typeof meter['limited'] !== 'boolean') return null
  if (typeof meter['resetsAt'] !== 'number' || !Number.isFinite(meter['resetsAt'])) return null
  const resetsAt = new Date(meter['resetsAt'])
  if (!Number.isFinite(resetsAt.getTime())) return null
  return {
    percent: meter['limited'] ? 1 : clampPercent(meter['percent']),
    resetsAt: resetsAt.toISOString(),
  }
}

/**
 * Decodes the OpenCode server response of GET /api/experimental/usage/limits.
 * Returns 'signed-out' for `data: null` and 'no-go' when the workspace has no
 * Go meters; null for any unrecognized shape.
 */
export function decodeOpenCodeUsage(body: unknown): QuotaProvider | 'signed-out' | 'no-go' | null {
  if (!body || typeof body !== 'object' || !('data' in body)) return null
  const data = (body as { data?: unknown }).data
  if (data === null) return 'signed-out'
  if (!data || typeof data !== 'object') return null
  const root = data as Record<string, unknown>
  const workspace = root['workspace']
  if (!workspace || typeof workspace !== 'object') return null
  const workspaceId = (workspace as Record<string, unknown>)['id']
  if (typeof workspaceId !== 'string' || !workspaceId.trim()) return null

  const go = root['go']
  if (go === null || go === undefined) return 'no-go'
  if (typeof go !== 'object' || Array.isArray(go)) return null
  const meters = go as Record<string, unknown>
  const details: QuotaWindow[] = []
  for (const [key, label] of WINDOW_KEYS) {
    const meter = parseMeter(meters[key])
    if (!meter) return null
    details.push({ label, percent: meter.percent, resetsAt: meter.resetsAt })
  }
  let primary = details[0]!
  for (const window of details) {
    if (window.percent > primary.percent) primary = window
  }
  return {
    provider: 'opencode',
    connection: 'connected',
    primary,
    details,
    planLabel: 'Go',
    footerLines: SOURCE_FOOTER,
    accountId: `opencode-${createHash('sha256').update(`opencode:${workspaceId}`).digest('hex').slice(0, 12)}`,
  }
}

function loopbackOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:') return null
    if (url.username || url.password) return null
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) return null
    if (url.pathname !== '/' && url.pathname !== '') return null
    return url.origin
  } catch {
    return null
  }
}

export type OpenCodeResult = { quota: QuotaProvider; retryAfterSeconds?: number }

export async function fetchOpenCodeQuota(options: Partial<OpenCodeDeps> & { signal?: AbortSignal } = {}): Promise<OpenCodeResult> {
  const deps = { ...defaultDeps(), ...options }
  try {
    options.signal?.throwIfAborted()
    const raw = await deps.readFile(deps.servicePath)
    options.signal?.throwIfAborted()
    if (raw === null) return { quota: empty('disconnected') }
    let service: unknown
    try {
      service = JSON.parse(raw)
    } catch {
      return { quota: empty('transientFailure', ['OpenCode service details could not be read.']) }
    }
    if (!service || typeof service !== 'object') {
      return { quota: empty('transientFailure', ['OpenCode service details could not be read.']) }
    }
    const descriptor = service as Record<string, unknown>
    const origin = loopbackOrigin(descriptor['url'])
    const password = descriptor['password']
    if (!origin || typeof password !== 'string' || !password || password.length > 512) {
      return { quota: empty('transientFailure', ['OpenCode service details could not be read.']) }
    }
    const response = await deps.fetch(`${origin}${USAGE_PATH}`, {
      method: 'GET',
      signal: quotaRequestSignal(options.signal),
      headers: {
        Accept: 'application/json',
        'Accept-Language': 'en-US,en',
        Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`,
        'User-Agent': 'CodeBurn',
      },
    })
    if (response.status === 401 || response.status === 403) return { quota: empty('transientFailure', REJECTED_FOOTER) }
    if (response.status === 429) {
      const rawHeader = response.headers.get('Retry-After')
      const seconds = rawHeader === null ? NaN : Number(rawHeader)
      return {
        quota: { ...empty('transientFailure', ['OpenCode rate-limited the quota request.']), rateLimited: true },
        retryAfterSeconds: Math.max(Number.isFinite(seconds) ? Math.ceil(seconds) : 300, 60),
      }
    }
    if (response.status >= 500) return { quota: empty('transientFailure', UNAVAILABLE_FOOTER) }
    if (!response.ok) return { quota: empty('transientFailure', PARSE_FOOTER) }
    // Never log the body: it carries workspace identity.
    let decoded: ReturnType<typeof decodeOpenCodeUsage>
    try {
      decoded = decodeOpenCodeUsage(await response.json())
    } catch {
      return { quota: empty('transientFailure', PARSE_FOOTER) }
    }
    if (decoded === 'signed-out') return { quota: empty('disconnected', SIGNED_OUT_FOOTER) }
    if (decoded === 'no-go') return { quota: empty('terminalFailure', NO_GO_FOOTER) }
    return { quota: decoded ?? empty('transientFailure', PARSE_FOOTER) }
  } catch (error) {
    if (!options.signal?.aborted) console.warn(`OpenCode quota unavailable: ${sanitizeError(error)}`)
    return { quota: empty('transientFailure') }
  }
}
