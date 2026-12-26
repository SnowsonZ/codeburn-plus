import { describe, expect, it, vi } from 'vitest'

import { createWidgetQuotaReader } from './widget-refresh'
import { createAntigravityCliReader, fetchAntigravityCliQuota } from './antigravity-cli'
import { buildWidgetSnapshotV2, WIDGET_AGENTS, WIDGET_KEYCHAIN_PENDING } from '../widget-snapshot'
import usage from './fixtures/antigravity-cli-usage.json'
import type { QuotaProvider } from './types'

const window = { label: 'Model · Weekly', percent: 0.4, resetsAt: null }
const row = (provider: 'codex' | 'zcode'): QuotaProvider => ({
  provider, connection: 'connected', primary: window, details: [window], planLabel: null, footerLines: [],
})

describe('widget Antigravity sample', () => {
  it('publishes complete usage while native key decrypt waits, without reusing identity or opening another prompt, and recovers', async () => {
    let finish!: (key: string) => void
    const readKey = vi.fn().mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve })).mockResolvedValue('new')
    const pollZcode = vi.fn(async (_signal: AbortSignal, read: () => Promise<string | null>) => {
      await read()
      return { quota: { ...row('zcode'), accountId: 'new-account' } }
    })
    const reader = createWidgetQuotaReader({ timeoutMs: 40, readBackoff: async () => null, readKey, pollZcode,
      poll: { codex: async () => ({ quota: { ...row('codex'), accountId: 'codex-account' } }), zcode: async () => ({ quota: row('zcode') }) } })
    const first = await reader(new AbortController().signal)
    expect(WIDGET_KEYCHAIN_PENDING in first[1]!).toBe(true)
    const reports = Array.from({ length: WIDGET_AGENTS.length }, () => ({ history: { daily: [{ date: '2026-11-20', inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }] } }))
    const snapshot = buildWidgetSnapshotV2({ reports, quotaRows: first, now: new Date('2026-11-20T12:00:00') })!
    expect(snapshot.usage.records.find(record => record.agent === 'zcode')).toMatchObject({ accountId: 'unattributed', tokens: 11 })
    expect(snapshot.quota.entries.some(entry => entry.agent === 'zcode')).toBe(false)
    expect(snapshot.quota.entries.find(entry => entry.agent === 'codex')?.windows).toEqual([window])
    expect(snapshot.quota.agents.find(agent => agent.id === 'zcode')).toBeUndefined()
    await reader(new AbortController().signal)
    expect(readKey).toHaveBeenCalledOnce()
    finish('new')
    await vi.waitFor(() => expect(pollZcode).toHaveReturnedTimes(1))
    await new Promise(resolve => setTimeout(resolve, 0))
    const recovered = await reader(new AbortController().signal)
    // The second decrypt resolves immediately after authorization.
    expect(recovered[1]).toMatchObject({ provider: 'zcode', accountId: 'new-account' })
  })

  it('still rejects cancellation and ordinary quota timeout', async () => {
    const reader = createWidgetQuotaReader({ timeoutMs: 30, readBackoff: async () => null,
      poll: { codex: async () => ({ quota: row('codex') }), zcode: async () => new Promise(() => {}) } })
    const controller = new AbortController()
    const cancelled = reader(controller.signal)
    controller.abort(new Error('cancelled'))
    await expect(cancelled).rejects.toThrow('cancelled')
    const fresh = createWidgetQuotaReader({ timeoutMs: 30, readBackoff: async () => null,
      poll: { codex: async () => ({ quota: row('codex') }), zcode: async () => new Promise(() => {}) } })
    await expect(fresh(new AbortController().signal)).rejects.toThrow()
  })
  it('reuses a recent trusted Hub sample without starting another CLI read', async () => {
    const now = Date.parse('2026-11-20T12:00:00Z')
    const pollAntigravity = vi.fn(async () => { throw new Error('unexpected CLI read') })
    const reader = createWidgetQuotaReader({
      now: () => now, readBackoff: async () => null,
      poll: { codex: async () => ({ quota: row('codex') }), zcode: async () => ({ quota: row('zcode') }) },
      pollAntigravity,
      antigravitySample: () => ({ windows: [window], updatedAt: new Date(now - 30_000).toISOString() }),
    })
    const rows = await reader(new AbortController().signal)
    expect(pollAntigravity).not.toHaveBeenCalled()
    expect(rows[2]).toMatchObject({ provider: 'antigravity', source: 'antigravity-cli', connection: 'connected', details: [window], updatedAt: new Date(now - 30_000).toISOString() })
    const snapshot = buildWidgetSnapshotV2({ reports: Array.from({ length: WIDGET_AGENTS.length }, () => ({ history: { daily: [] } })), quotaRows: rows, now: new Date(now) })
    expect(snapshot?.quota.entries.find(entry => entry.agent === 'antigravity')).toMatchObject({ windows: [window], updatedAt: new Date(now - 30_000).toISOString() })
  })

  it('does not publish an expired or future sample when the official read fails', async () => {
    const now = Date.parse('2026-11-20T12:00:00Z')
    for (const sampleTime of [now - 5 * 60_000, now + 1]) {
      const pollAntigravity = vi.fn(async () => { throw new Error('unavailable') })
      const reader = createWidgetQuotaReader({
        now: () => now, readBackoff: async () => null,
        poll: { codex: async () => ({ quota: row('codex') }), zcode: async () => ({ quota: row('zcode') }) },
        pollAntigravity, antigravitySample: () => ({ windows: [window], updatedAt: new Date(sampleTime).toISOString() }),
      })
      const rows = await reader(new AbortController().signal)
      expect(pollAntigravity).toHaveBeenCalledOnce()
      expect(rows.map(item => item.provider)).toEqual(['codex', 'zcode'])
    }
  })

  it('joins an in-flight official CLI read without starting another process', async () => {
    let finish!: (value: string) => void
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    const run = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === '--help') return 'Available subcommands:\n  usage           Show account quota usage\n'
      entered()
      return new Promise<string>(resolve => { finish = resolve })
    })
    const cli = createAntigravityCliReader({ executable: async () => '/fixture/agy', run })
    const hubRead = fetchAntigravityCliQuota(new AbortController().signal, true, cli)
    await started
    const reader = createWidgetQuotaReader({
      readBackoff: async () => null,
      poll: { codex: async () => ({ quota: row('codex') }), zcode: async () => ({ quota: row('zcode') }) },
      pollAntigravity: signal => fetchAntigravityCliQuota(signal, true, cli),
    })
    const widgetRead = reader(new AbortController().signal)
    finish(JSON.stringify(usage))
    expect((await hubRead).connection).toBe('connected')
    expect((await widgetRead)[2]).toMatchObject({ provider: 'antigravity', connection: 'connected' })
    expect(run).toHaveBeenCalledTimes(2)
  })

  it('includes connected OpenCode Go quota and omits a disconnected opencode plan', async () => {
    const now = Date.parse('2026-11-20T12:00:00Z')
    const opencodeWindow = [
      { label: '5-hour', percent: 0.1, resetsAt: null },
      { label: 'Weekly', percent: 0.49, resetsAt: null },
      { label: 'Monthly', percent: 0.24, resetsAt: null },
    ]
    const pollOpenCode = vi.fn(async () => ({ quota: {
      provider: 'opencode' as const, connection: 'connected' as const, primary: opencodeWindow[1]!,
      details: opencodeWindow, planLabel: 'Go', footerLines: [], accountId: 'opencode-aaaaaaaaaaaa',
    } }))
    const reader = createWidgetQuotaReader({
      now: () => now, readBackoff: async () => null,
      poll: { codex: async () => ({ quota: row('codex') }), zcode: async () => ({ quota: row('zcode') }) },
      pollOpenCode,
    })
    const rows = await reader(new AbortController().signal)
    expect(rows.map(item => item.provider)).toEqual(['codex', 'zcode', 'opencode'])
    const reports = Array.from({ length: WIDGET_AGENTS.length }, () => ({ history: { daily: [] } }))
    const snapshot = buildWidgetSnapshotV2({ reports, quotaRows: rows, now: new Date(now) })!
    expect(snapshot.quota.agents.map(agent => agent.id)).toEqual(['codex', 'zcode', 'opencode'])
    const ordered = [opencodeWindow[1], opencodeWindow[0], opencodeWindow[2]]
    expect(snapshot.quota.agents[2]?.windows).toEqual(ordered)
    expect(snapshot.quota.entries.find(entry => entry.agent === 'opencode')?.windows).toEqual(ordered)

    const disconnected = createWidgetQuotaReader({
      now: () => now, readBackoff: async () => null,
      poll: { codex: async () => ({ quota: row('codex') }), zcode: async () => ({ quota: row('zcode') }) },
      pollOpenCode: async () => ({ quota: { provider: 'opencode', connection: 'disconnected', primary: null, details: [], planLabel: null, footerLines: [] } }),
    })
    const offlineRows = await disconnected(new AbortController().signal)
    const offline = buildWidgetSnapshotV2({ reports, quotaRows: offlineRows, now: new Date(now) })!
    expect(offline.quota.agents.find(agent => agent.id === 'opencode')).toBeUndefined()
    expect(offline.quota.entries.some(entry => entry.agent === 'opencode')).toBe(false)
  })

  it('returns unavailable quota rows instead of rejecting the whole widget round', async () => {
    const terminal = createWidgetQuotaReader({
      now: () => Date.parse('2026-11-20T12:00:00Z'), readBackoff: async () => null,
      poll: {
        codex: async () => ({ quota: row('codex') }),
        zcode: async () => ({ quota: { provider: 'zcode', connection: 'terminalFailure', primary: null, details: [], planLabel: null, footerLines: ['BigModel rejected the Coding Plan API key.'] } }),
      },
    })
    const terminalRows = await terminal(new AbortController().signal)
    expect(terminalRows.map(item => [item.provider, item.connection])).toEqual([['codex', 'connected'], ['zcode', 'terminalFailure']])

    const failed = createWidgetQuotaReader({
      readBackoff: async () => null,
      poll: {
        codex: async () => ({ quota: row('codex') }),
        zcode: async () => { throw new Error('offline') },
      },
    })
    const failedRows = await failed(new AbortController().signal)
    expect(failedRows[0]).toMatchObject({ provider: 'codex', connection: 'connected' })
    expect(failedRows[1]).toMatchObject({ provider: 'zcode', connection: 'transientFailure', primary: null, details: [] })
  })
})
