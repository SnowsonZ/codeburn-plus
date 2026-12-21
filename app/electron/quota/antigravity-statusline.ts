import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { atomicWriteSecureFile, readSecureFile } from './security'
import type { QuotaProvider } from './types'

const HELPER_FILENAME = 'codeburn-statusline.mjs'
const OUTPUT_FILENAME = 'codeburn-statusline.json'

export type AntigravityStatusline = {
  planLabel: string | null
  updatedAt: string
}

export type EnsureAntigravityStatuslineOptions = {
  home?: string
  source?: string
  nodePath?: string
  electronAsNode?: boolean
}

export type EnsureAntigravityStatuslineResult =
  | 'installed'
  | 'updated'
  | 'already-installed'
  | 'existing-custom'
  | 'disabled'
  | 'invalid-settings'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

export function antigravityCliDirectory(home = os.homedir()): string {
  return path.join(home, '.gemini', 'antigravity-cli')
}

/**
 * Local sanitized output written by CodeBurn's official Antigravity CLI
 * statusLine helper. Never reads Antigravity credentials or internal RPCs.
 */
export function antigravityStatuslineFile(home = os.homedir()): string {
  return process.env['CODEBURN_AGY_STATUSLINE_FILE']?.trim() ||
    path.join(antigravityCliDirectory(home), OUTPUT_FILENAME)
}

function antigravityStatuslineHelperSource(): string {
  const override = process.env['CODEBURN_AGY_STATUSLINE_SOURCE']?.trim()
  if (override) return override
  if (process.resourcesPath) {
    const packaged = path.join(process.resourcesPath, 'antigravity-statusline', HELPER_FILENAME)
    if (existsSync(packaged)) return packaged
  }
  return path.resolve(__dirname, '../../../../scripts', HELPER_FILENAME)
}

function buildStatuslineCommand(helperPath: string, nodePath: string, electronAsNode: boolean): string {
  const runtime = `${shellQuote(nodePath)} ${shellQuote(helperPath)}`
  return electronAsNode ? `ELECTRON_RUN_AS_NODE=1 ${runtime}` : runtime
}

export async function readAntigravityStatusline(
  file = antigravityStatuslineFile(),
  read: typeof readSecureFile = readSecureFile,
): Promise<AntigravityStatusline | null> {
  const text = await read(file, 64 * 1024).catch(() => null)
  if (!text) return null
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return null }
  if (!isRecord(parsed)) return null
  if (parsed.version !== 1 || typeof parsed.updatedAt !== 'string' || !Number.isFinite(Date.parse(parsed.updatedAt))) return null
  const plan = typeof parsed.plan_tier === 'string' ? parsed.plan_tier.trim() : ''
  return {
    planLabel: plan ? plan.slice(0, 120) : null,
    updatedAt: parsed.updatedAt,
  }
}

export function applyAntigravityStatuslinePlan(
  quota: QuotaProvider,
  statusline: AntigravityStatusline | null,
): QuotaProvider {
  if (quota.connection !== 'connected' || !statusline?.planLabel) return quota
  return { ...quota, planLabel: statusline.planLabel }
}

/**
 * Installs CodeBurn's helper for Antigravity CLI's documented custom
 * statusLine command and points settings.json at it when the user has no
 * active custom command. Never overwrites an existing custom command, and
 * honors a disabled CodeBurn command.
 */
export async function ensureAntigravityStatusline(
  options: EnsureAntigravityStatuslineOptions = {},
): Promise<EnsureAntigravityStatuslineResult> {
  const home = options.home ?? os.homedir()
  const directory = antigravityCliDirectory(home)
  const helperPath = path.join(directory, HELPER_FILENAME)
  const settingsPath = path.join(directory, 'settings.json')
  const source = options.source ?? antigravityStatuslineHelperSource()
  const nodePath = options.nodePath ?? process.execPath
  const electronAsNode = options.electronAsNode ?? Boolean(process.versions.electron)

  const helperSource = await readFile(source, 'utf8')
  const currentHelper = await readFile(helperPath, 'utf8').catch(() => null)
  if (currentHelper !== helperSource) await atomicWriteSecureFile(helperPath, helperSource)

  let settings: Record<string, unknown> = {}
  const settingsText = await readFile(settingsPath, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (settingsText !== null) {
    let parsed: unknown
    try { parsed = JSON.parse(settingsText) } catch { return 'invalid-settings' }
    if (!isRecord(parsed)) return 'invalid-settings'
    settings = parsed
  }

  const existing = isRecord(settings['statusLine']) ? settings['statusLine'] : null
  const existingCommand = typeof existing?.['command'] === 'string' ? existing['command'].trim() : ''
  const owned = existingCommand.includes(HELPER_FILENAME)
  if (existingCommand && !owned) return 'existing-custom'
  if (owned && existing?.['enabled'] === false) return 'disabled'

  const command = buildStatuslineCommand(helperPath, nodePath, electronAsNode)
  const next: Record<string, unknown> = {
    ...(existing ?? {}),
    type: 'command',
    command,
    enabled: true,
    padding: typeof existing?.['padding'] === 'number' ? existing['padding'] : 0,
    stack_with_default: typeof existing?.['stack_with_default'] === 'boolean' ? existing['stack_with_default'] : true,
  }
  if (existing && JSON.stringify(existing) === JSON.stringify(next)) return 'already-installed'

  settings['statusLine'] = next
  await atomicWriteSecureFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`)
  return existingCommand ? 'updated' : 'installed'
}
