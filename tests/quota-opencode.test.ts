import { afterEach, describe, expect, it, vi } from 'vitest'

import { decodeOpenCodeUsage, fetchOpenCodeQuota } from '../src/quota/opencode.js'
import type { OpenCodeDeps } from '../src/quota/opencode.js'

const PASSWORD = 'synthetic-opencode-service-password'
const SERVICE = JSON.stringify({ id: 'service', version: '2.6.4', url: 'http://127.0.0.1:49374', password: PASSWORD })
const GO_BODY = {
  location: { directory: '/workspace' },
  data: {
    workspace: { id: 'org_synthetic_workspace', name: 'private@example.test', usageURL: 'https://opencode.ai/console/org/activity' },
    go: {
      rolling: { percent: 0, limited: false, resetsAt: 1_797_691_203_000 },
      weekly: { percent: 49, limited: false, resetsAt: 1_797_811_200_000 },
      monthly: { percent: 24, limited: false, resetsAt: 1_800_122_189_000 },
    },
    budgets: [],
  },
}

const okJson = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status })

function deps(overrides: Partial<OpenCodeDeps> = {}): OpenCodeDeps {
  return {
    fetch: vi.fn(async () => okJson(GO_BODY)),
    servicePath: '/mock/service.json',
    readFile: vi.fn(async () => SERVICE),
    env: {},
    ...overrides,
  }
}

afterEach(() => vi.restoreAllMocks())

describe('OpenCode Go usage decode', () => {
  it('maps the Go 5-hour, weekly and monthly windows with the most-used window as primary', () => {
    const quota = decodeOpenCodeUsage(GO_BODY)
    if (quota === null || quota === 'signed-out' || quota === 'no-go') throw new Error('expected a decoded provider')
    expect(quota.connection).toBe('connected')
    expect(quota.planLabel).toBe('Go')
    expect(quota.details).toEqual([
      { label: '5-hour', percent: 0, resetsAt: '2026-12-19T14:40:03.000Z' },
      { label: 'Weekly', percent: 0.49, resetsAt: '2026-12-21T00:00:00.000Z' },
      { label: 'Monthly', percent: 0.24, resetsAt: '2027-01-16T17:56:29.000Z' },
    ])
    expect(quota.primary).toEqual(quota.details[1])
    expect(quota.accountId).toMatch(/^opencode-[0-9a-f]{12}$/)
    expect(quota.footerLines).toEqual(['Source: OpenCode Go'])
  })

  it('treats a limited meter as fully used and clamps out-of-range percentages', () => {
    const quota = decodeOpenCodeUsage({
      data: {
        workspace: { id: 'w' },
        go: {
          rolling: { percent: 12, limited: true, resetsAt: 1_800_000_000_000 },
          weekly: { percent: 140, limited: false, resetsAt: 1_800_000_000_000 },
          monthly: { percent: -5, limited: false, resetsAt: 1_800_000_000_000 },
        },
      },
    })
    if (quota === null || quota === 'signed-out' || quota === 'no-go') throw new Error('expected a decoded provider')
    expect(quota.details.map(row => row.percent)).toEqual([1, 1, 0])
    expect(quota.primary?.label).toBe('5-hour')
  })

  it('distinguishes signed-out and no-Go workspaces from malformed payloads', () => {
    expect(decodeOpenCodeUsage({ data: null })).toBe('signed-out')
    expect(decodeOpenCodeUsage({ data: { workspace: { id: 'w' }, go: null, budgets: [] } })).toBe('no-go')
    expect(decodeOpenCodeUsage({ data: { workspace: { id: 'w' }, go: { rolling: { percent: 1, limited: false, resetsAt: 1 } } } })).toBeNull()
    expect(decodeOpenCodeUsage({ data: { workspace: {}, go: GO_BODY.data.go } })).toBeNull()
    expect(decodeOpenCodeUsage({})).toBeNull()
    expect(decodeOpenCodeUsage('garbage')).toBeNull()
  })
})

describe('OpenCode Go quota fetch', () => {
  it('returns disconnected without a service descriptor and never fetches', async () => {
    const fetchMock = vi.fn()
    const result = await fetchOpenCodeQuota(deps({ fetch: fetchMock as unknown as typeof fetch, readFile: async () => null }))
    expect(result.quota.connection).toBe('disconnected')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends Basic auth only to the loopback service usage endpoint', async () => {
    const fetchMock = vi.fn(async () => okJson(GO_BODY))
    const result = await fetchOpenCodeQuota(deps({ fetch: fetchMock as unknown as typeof fetch }))
    expect(result.quota.connection).toBe('connected')
    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit]
    expect(url).toBe('http://127.0.0.1:49374/api/experimental/usage/limits')
    expect(init.method).toBe('GET')
    expect((init.headers as Record<string, string>)['Authorization']).toBe(`Basic ${Buffer.from(`opencode:${PASSWORD}`).toString('base64')}`)
  })

  it('refuses non-loopback or non-http service URLs without sending the password', async () => {
    for (const url of ['https://127.0.0.1:49374', 'http://example.test:49374', 'http://user:pass@127.0.0.1:49374']) {
      const fetchMock = vi.fn()
      const result = await fetchOpenCodeQuota(deps({
        fetch: fetchMock as unknown as typeof fetch,
        readFile: async () => JSON.stringify({ url, password: PASSWORD }),
      }))
      expect(result.quota.connection).toBe('transientFailure')
      expect(fetchMock).not.toHaveBeenCalled()
    }
  })

  it('reports signed-out, rejected, unavailable and malformed responses honestly', async () => {
    const signedOut = await fetchOpenCodeQuota(deps({ fetch: async () => okJson({ data: null }) as never }))
    expect(signedOut.quota).toMatchObject({ connection: 'disconnected', footerLines: ['Sign in to OpenCode Console in the OpenCode app, then refresh.'] })
    const noGo = await fetchOpenCodeQuota(deps({ fetch: async () => okJson({ data: { workspace: { id: 'w' }, go: null } }) as never }))
    expect(noGo.quota.connection).toBe('terminalFailure')
    for (const status of [401, 403]) {
      const rejected = await fetchOpenCodeQuota(deps({ fetch: async () => new Response('', { status }) as never }))
      expect(rejected.quota.connection).toBe('transientFailure')
    }
    const unavailable = await fetchOpenCodeQuota(deps({ fetch: async () => new Response('', { status: 503 }) as never }))
    expect(unavailable.quota).toMatchObject({ connection: 'transientFailure', footerLines: ['OpenCode is temporarily unavailable.'] })
    const malformed = await fetchOpenCodeQuota(deps({ readFile: async () => '{not-json' }))
    expect(malformed.quota.connection).toBe('transientFailure')
  })

  it('honours Retry-After on a rate-limited local service', async () => {
    const result = await fetchOpenCodeQuota(deps({
      fetch: async () => new Response('', { status: 429, headers: { 'Retry-After': '120' } }) as never,
    }))
    expect(result.quota.rateLimited).toBe(true)
    expect(result.retryAfterSeconds).toBe(120)
  })
})
