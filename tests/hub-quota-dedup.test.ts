import { describe, expect, it } from 'vitest'

import { QUOTA_STALE_MAX_AGE_MS, dedupeQuotaSnapshots } from '../src/hub/quota-dedup.js'
import type { QuotaSnapshotRecord } from '../src/hub/types.js'
import { buildWidgetSnapshotV2, filterWidgetSnapshotV2, projectWidgetSnapshotForClientVersion, WIDGET_AGENTS } from '../src/hub/widget-snapshot-v2.js'

function snap(overrides: Partial<QuotaSnapshotRecord> = {}): QuotaSnapshotRecord {
  return {
    provider: 'codex',
    accountId: 'codex-aaa111bbb222',
    accountLabel: 'Personal Codex',
    deviceId: 'dev-mbp',
    deviceName: 'MBP',
    connection: 'connected',
    primary: { label: '5h', percent: 40, resetsAt: '2026-12-09T15:00:00.000Z' },
    details: [],
    planLabel: 'Plus',
    updatedAt: '2026-12-09T10:00:00.000Z',
    ...overrides,
  }
}

describe('quota fraction overage', () => {
  it('clamps a marked 125% fraction without treating it as a legacy percentage', () => {
    const result = buildWidgetSnapshotV2({ sessions: [], devices: [], quotaSnapshots: [snap({ percentUnit: 'fraction', primary: { label: '5h', percent: 1.25, resetsAt: null } })] })
    expect(result.quota.entries[0]!.windows[0]!.percent).toBe(1)
  })
})

describe('stale widget quota validity', () => {
  it('drops an old stale provider and keeps a recent transient failure across v3/v2/v1', () => {
    const now = new Date('2026-12-26T16:00:00.000Z')
    const staleZcode = snap({
      provider: 'zcode', accountId: 'zcode-unidentified-907a2661667a', accountLabel: 'ZCode',
      connection: 'stale', stale: true,
      primary: { label: '5-hour', percent: 0, resetsAt: null },
      details: [
        { label: '5-hour', percent: 0, resetsAt: null },
        { label: 'Weekly', percent: 0.07, resetsAt: '2026-12-22T13:09:27.983Z' },
      ],
      updatedAt: '2026-12-20T12:45:08.386Z',
    })
    const recentStale = snap({
      provider: 'antigravity', accountId: 'antigravity-aaaaaaaaaaaa', connection: 'stale', stale: true,
      primary: { label: '5h', percent: 0.2, resetsAt: null },
      updatedAt: new Date(now.getTime() - 60 * 60 * 1000).toISOString(),
    })
    const freshCodex = snap({ updatedAt: now.toISOString() })
    const staleHermes = snap({
      provider: 'hermes', accountId: 'hermes-aaaaaaaaaaaa', connection: 'stale', stale: true,
      primary: { label: 'Weekly', percent: 0.5, resetsAt: null }, updatedAt: now.toISOString(),
    })
    const snapshot = buildWidgetSnapshotV2({
      sessions: [], devices: [], quotaSnapshots: [staleZcode, recentStale, freshCodex, staleHermes], now,
    })
    expect(snapshot.quota.entries.map(entry => entry.agent).sort()).toEqual(['antigravity', 'codex'])
    expect(snapshot.quota.agents.map(agent => agent.id).sort()).toEqual(['antigravity', 'codex'])
    expect(snapshot.quota.agents.find(agent => agent.id === 'antigravity')?.stale).toBe(true)
    expect(snapshot.quota.entries.some(entry => entry.agent === 'zcode')).toBe(false)
    expect(snapshot.quota.entries.some(entry => entry.agent === 'hermes')).toBe(false)
    for (const version of [3, 2, 1]) {
      const projected = projectWidgetSnapshotForClientVersion(snapshot, version)
      expect(projected.quota.entries.some(entry => entry.agent === 'zcode')).toBe(false)
      expect(projected.quota.agents.some(agent => agent.id === 'zcode')).toBe(false)
      expect(projected.quota.entries.some(entry => entry.agent === 'hermes')).toBe(false)
      expect(projected.quota.agents.some(agent => agent.id === 'hermes')).toBe(false)
    }
  })

  it('keeps stale quota through the one-day boundary and drops it beyond', () => {
    const now = new Date('2026-12-26T16:00:00.000Z')
    const at = (ageMs: number) => snap({
      provider: 'zcode', accountId: 'zcode-unidentified-907a2661667a', connection: 'stale', stale: true,
      primary: { label: '5-hour', percent: 0.2, resetsAt: null },
      updatedAt: new Date(now.getTime() - ageMs).toISOString(),
    })
    const boundary = buildWidgetSnapshotV2({
      sessions: [], devices: [], quotaSnapshots: [at(QUOTA_STALE_MAX_AGE_MS)], now,
    })
    expect(boundary.quota.entries.map(entry => entry.agent)).toEqual(['zcode'])
    const expired = buildWidgetSnapshotV2({
      sessions: [], devices: [], quotaSnapshots: [at(QUOTA_STALE_MAX_AGE_MS + 1)], now,
    })
    expect(expired.quota.entries).toEqual([])
    expect(expired.quota.agents).toEqual([])
  })
})

describe('OpenCode widget coverage', () => {
  it('counts OpenCode usage and publishes all three Go quota windows', () => {
    const now = new Date('2026-12-19T12:00:00.000Z')
    const session = {
      sessionId: 'oc-1', firstTimestamp: '2026-12-19T10:00:00.000Z', lastTimestamp: '2026-12-19T10:00:00.000Z',
      device: { id: 'dev-mbp', name: 'MBP' }, account: { id: 'opencode-aaaaaaaaaaaa', provider: 'opencode', label: 'OpenCode Go' },
      turns: [{ timestamp: '2026-12-19T10:00:00.000Z', assistantCalls: [
        { provider: 'opencode', timestamp: '2026-12-19T10:00:00.000Z', usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 40 } },
      ] }],
    } as never
    const windows = [
      { label: '5-hour', percent: 0, resetsAt: '2026-12-19T14:40:03.000Z' },
      { label: 'Weekly', percent: 0.49, resetsAt: '2026-12-21T00:00:00.000Z' },
      { label: 'Monthly', percent: 0.24, resetsAt: '2027-01-16T17:56:29.000Z' },
    ]
    const snapshot = buildWidgetSnapshotV2({
      sessions: [session],
      devices: [],
      quotaSnapshots: [snap({
        provider: 'opencode', accountId: 'opencode-aaaaaaaaaaaa', accountLabel: 'OpenCode Go',
        planLabel: 'Go', primary: windows[1], details: windows, updatedAt: now.toISOString(),
      })],
      now,
    })
    expect(snapshot.usage.agents.find(agent => agent.id === 'opencode')).toMatchObject({ tokens: 160, input: 140, cached: 40 })
    const ordered = [windows[1], windows[0], windows[2]]
    expect(snapshot.quota.entries.find(entry => entry.agent === 'opencode')).toMatchObject({
      accountId: 'opencode-aaaaaaaaaaaa', windows: ordered,
    })
    expect(snapshot.quota.agents.find(agent => agent.id === 'opencode')?.windows).toEqual(ordered)
  })
})

describe('Hermes widget coverage', () => {
  it('counts Hermes usage and projects it out for legacy clients without a Hermes quota row', () => {
    const now = new Date('2026-12-19T12:00:00.000Z')
    const session = (id: string, provider: string, inputTokens: number, cacheReadInputTokens: number, outputTokens: number, reasoningTokens = 0) => ({
      sessionId: id, firstTimestamp: '2026-12-19T10:00:00.000Z', lastTimestamp: '2026-12-19T10:00:00.000Z',
      device: { id: 'dev-mbp', name: 'MBP' }, account: { id: `${provider}-account`, provider, label: provider },
      turns: [{ timestamp: '2026-12-19T10:00:00.000Z', assistantCalls: [
        { provider, timestamp: '2026-12-19T10:00:00.000Z', usage: { inputTokens, outputTokens, reasoningTokens, cacheReadInputTokens } },
      ] }],
    }) as never
    const snapshot = buildWidgetSnapshotV2({
      sessions: [
        session('hermes', 'hermes', 100, 40, 20, 99),
        session('opencode', 'opencode', 30, 15, 5),
      ],
      devices: [],
      quotaSnapshots: [snap({
        provider: 'hermes', accountId: 'hermes-account', accountLabel: 'Hermes Agent',
        primary: { label: 'Weekly', percent: 0.5, resetsAt: null }, updatedAt: now.toISOString(),
      })],
      now,
    })
    expect(WIDGET_AGENTS).toEqual(['codex', 'zcode', 'antigravity', 'opencode', 'hermes'])
    expect(snapshot.usage.agents.find(agent => agent.id === 'hermes')).toEqual({ id: 'hermes', tokens: 160, input: 140, cached: 40 })
    expect(snapshot.usage.records.find(record => record.agent === 'hermes')).toMatchObject({
      day: '2026-12-19', deviceId: 'dev-mbp', accountId: 'hermes-account', tokens: 160, input: 140, cached: 40,
    })
    expect(snapshot.usage.days.at(-1)?.tokens).toBe(210)
    expect(snapshot.quota.entries.some(entry => entry.agent === 'hermes')).toBe(false)
    expect(snapshot.quota.agents.some(agent => agent.id === 'hermes')).toBe(false)

    const previous = projectWidgetSnapshotForClientVersion(snapshot, 2)
    expect(previous.usage.agents.map(agent => agent.id)).toEqual(['codex', 'zcode', 'antigravity', 'opencode'])
    expect(previous.usage.records.some(record => record.agent === 'hermes')).toBe(false)
    expect(previous.usage.days.at(-1)?.tokens).toBe(50)

    const legacy = projectWidgetSnapshotForClientVersion(snapshot, 1)
    expect(legacy.usage.agents.map(agent => agent.id)).toEqual(['codex', 'zcode', 'antigravity'])
    expect(legacy.usage.records).toEqual([])
    expect(legacy.usage.days.at(-1)?.tokens).toBe(0)

    expect(projectWidgetSnapshotForClientVersion(snapshot, 3).usage.agents.map(agent => agent.id)).toEqual(WIDGET_AGENTS)
  })
})

describe('dedupeQuotaSnapshots', () => {
  it('deduplicates same (provider, accountId) across devices, picks newest connected, and preserves all deviceIds', () => {
    const out = dedupeQuotaSnapshots([
      snap({ deviceId: 'dev-home', primary: { label: '5h', percent: 30, resetsAt: null }, updatedAt: '2026-12-09T09:00:00.000Z' }),
      snap({ deviceId: 'dev-mbp', primary: { label: '5h', percent: 55, resetsAt: null }, updatedAt: '2026-12-09T10:00:00.000Z' }),
      snap({ deviceId: 'dev-other', connection: 'transientFailure', primary: null, updatedAt: '2026-12-09T10:05:00.000Z' }),
    ])

    expect(out).toHaveLength(1)
    expect(out[0]!.deviceId).toBe('dev-mbp')
    expect(out[0]!.deviceIds).toEqual(['dev-home', 'dev-mbp', 'dev-other'])
    expect(out[0]!.primary?.percent).toBe(55)
    expect(out[0]!.connection).toBe('connected')
  })

  it('keeps distinct accounts under the same provider side by side', () => {
    const out = dedupeQuotaSnapshots([
      snap({ accountId: 'codex-work', accountLabel: 'Work', deviceId: 'dev-mbp' }),
      snap({ accountId: 'codex-home', accountLabel: 'Home', deviceId: 'dev-home' }),
    ])

    expect(out).toHaveLength(2)
    expect(out.map(x => x.accountId).sort()).toEqual(['codex-home', 'codex-work'])
  })

  it('falls back to historical healthy snapshot marked stale when all current snapshots fail transiently', () => {
    const historical = snap({
      deviceId: 'dev-home',
      primary: { label: '5h', percent: 72, resetsAt: null },
      updatedAt: '2026-12-09T08:00:00.000Z',
    })
    const out = dedupeQuotaSnapshots(
      [
        snap({ deviceId: 'dev-mbp', connection: 'transientFailure', primary: null, updatedAt: '2026-12-09T10:00:00.000Z' }),
        snap({ deviceId: 'dev-home', connection: 'stale', primary: null, updatedAt: '2026-12-09T10:01:00.000Z' }),
      ],
      [historical],
    )

    expect(out).toHaveLength(1)
    expect(out[0]!.connection).toBe('stale')
    expect(out[0]!.stale).toBe(true)
    expect(out[0]!.primary?.percent).toBe(72)
  })

  it('retains shared-account quota in filterWidgetSnapshotV2 when filtering by any participating device', () => {
    const snapshot = buildWidgetSnapshotV2({
      sessions: [],
      devices: [
        { id: 'dev-home', name: 'home', registeredAt: '2026-12-09T00:00:00.000Z', online: true },
        { id: 'dev-mbp', name: 'MBP', registeredAt: '2026-12-09T00:00:00.000Z', online: true },
        { id: 'dev-mini', name: 'Mini', registeredAt: '2026-12-09T00:00:00.000Z', online: true },
      ],
      quotaSnapshots: [
        snap({ deviceId: 'dev-home', accountId: 'codex-shared', primary: { label: '5h', percent: 30, resetsAt: null }, updatedAt: '2026-12-09T09:00:00.000Z' }),
        snap({ deviceId: 'dev-mbp', accountId: 'codex-shared', primary: { label: '5h', percent: 60, resetsAt: null }, updatedAt: '2026-12-09T10:00:00.000Z' }),
      ],
      now: new Date('2026-12-09T10:05:00.000Z'),
    })

    // Filtering by dev-home (not the newest reporter) still retains the shared account's freshest quota
    const homeFiltered = filterWidgetSnapshotV2(snapshot, { device: 'dev-home' })
    expect(homeFiltered.quota.entries).toHaveLength(1)
    expect(homeFiltered.quota.entries[0]!.accountId).toBe('codex-shared')
    expect(homeFiltered.quota.entries[0]!.deviceIds).toEqual(['dev-home', 'dev-mbp'])
    expect(homeFiltered.quota.entries[0]!.windows[0]!.percent).toBeCloseTo(0.6, 6)

    // Filtering by an unrelated device excludes the shared account
    const miniFiltered = filterWidgetSnapshotV2(snapshot, { device: 'dev-mini' })
    expect(miniFiltered.quota.entries).toHaveLength(0)
  })
})
