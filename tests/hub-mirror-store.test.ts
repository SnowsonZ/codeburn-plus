import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearMirrorSessionMemo, clipSessionToRange, dedupeCrossDeviceSessions, MirrorStore } from '../src/hub/mirror-store.js'
import { buildWidgetSnapshotV2 } from '../src/hub/widget-snapshot-v2.js'
import { sanitizeOutboundSession, type SyncedSessionRecord } from '../src/hub/types.js'

function makeSyncedSession(overrides: Partial<SyncedSessionRecord> = {}): SyncedSessionRecord {
  return {
    sessionId: 'sess-1',
    project: 'codeburn',
    device: { id: 'dev-a', name: 'MacBook Pro' },
    account: { id: 'codex-111111111111', provider: 'codex', label: 'Personal' },
    firstTimestamp: '2026-12-08T10:00:00.000Z',
    lastTimestamp: '2026-12-08T10:30:00.000Z',
    updatedAt: '2026-12-08T10:35:00.000Z',
    totalCostUSD: 3.25,
    totalSavingsUSD: 0,
    totalInputTokens: 2000,
    totalOutputTokens: 800,
    totalReasoningTokens: 0,
    totalCacheReadTokens: 500,
    totalCacheWriteTokens: 0,
    apiCalls: 4,
    turns: [
      {
        userMessage: 'SUPER SECRET PROMPT BODY DO NOT SYNC',
        timestamp: '2026-12-08T10:00:00.000Z',
        sessionId: 'sess-1',
        category: 'coding',
        retries: 0,
        hasEdits: true,
        assistantCalls: [
          {
            provider: 'codex',
            model: 'gpt-5',
            usage: {
              inputTokens: 2000,
              outputTokens: 800,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 500,
              cachedInputTokens: 500,
              reasoningTokens: 0,
              webSearchRequests: 0,
            },
            costUSD: 3.25,
            tools: ['Bash'],
            mcpTools: [],
            skills: [],
            subagentTypes: [],
            hasAgentSpawn: false,
            hasPlanMode: false,
            speed: 'standard',
            timestamp: '2026-12-08T10:00:00.000Z',
            bashCommands: ['curl -H "Authorization: Bearer sk-secret-123" https://api.example.com'],
            toolSequence: [[{ tool: 'Bash', command: 'export API_KEY=sk-secret-123' }]],
            deduplicationKey: 'dk-1',
          },
        ],
      },
    ],
    modelBreakdown: {},
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {
      'git status': { calls: 2 },
      'API_KEY=sk-secret-123': { calls: 1 },
    },
    categoryBreakdown: {
      coding: { turns: 1, costUSD: 3.25, savingsUSD: 0, retries: 0, editTurns: 1, oneShotTurns: 1 },
      debugging: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      feature: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      refactoring: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      testing: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      exploration: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      planning: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      delegation: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      git: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      'build/deploy': { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      conversation: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      brainstorming: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
      general: { turns: 0, costUSD: 0, savingsUSD: 0, retries: 0, editTurns: 0, oneShotTurns: 0 },
    },
    skillBreakdown: {},
    subagentBreakdown: {},
    ...overrides,
  }
}

describe('MirrorStore & cross-device deduplication', () => {
  let root: string
  let store: MirrorStore

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'codeburn-mirrors-'))
    store = new MirrorStore(join(root, 'mirrors'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('filters by the provider after clipping a mixed session to the requested window', async () => {
    const mixed = makeSyncedSession()
    const turn = mixed.turns[0]!
    const later = { ...turn.assistantCalls[0]!, timestamp: mixed.lastTimestamp, provider: 'hermes', deduplicationKey: 'later' }
    turn.assistantCalls.push(later)
    await store.upsertSessions('dev-a', [mixed])
    const range = { start: new Date('2026-12-08T10:15:00Z'), end: new Date('2026-12-08T11:00:00Z') }
    const selected = await store.readSessions(['dev-a'], range, undefined, 'hermes')
    expect(selected).toHaveLength(1)
    expect(selected[0]!.apiCalls).toBe(1)
    expect(await store.readSessions(['dev-a'], range, undefined, 'codex')).toEqual([])
  })

  it('deduplicates matching Hermes profile aliases already in a stored session, without removing repeated calls of one profile', async () => {
    const session = makeSyncedSession({ sessionId: 'local-123' })
    const call = session.turns[0]!.assistantCalls[0]!
    call.provider = 'hermes'
    call.deduplicationKey = 'hermes:code-dev:local-123'
    const alias = { ...structuredClone(call), deduplicationKey: 'hermes:code:local-123', hermesBillingChannel: 'zai' as const, account: { id: 'zcode-aaaaaaaaaaaa', provider: 'zcode', label: 'ZCode' } }
    const thirdAlias = { ...structuredClone(call), deduplicationKey: 'hermes:code-next:local-123' }
    session.turns[0]!.assistantCalls = [call, structuredClone(call), alias, thirdAlias]
    const path = join(root, 'mirrors', 'dev-a', 'sessions')
    await mkdir(path, { recursive: true })
    await writeFile(join(path, '2026-12.json'), JSON.stringify([session]))
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns[0]!.assistantCalls).toHaveLength(2)
    expect(result!.apiCalls).toBe(2)
    expect(result!.totalCostUSD).toBe(6.5)
    expect(result!.turns[0]!.assistantCalls.some(c => c.hermesBillingChannel === 'zai')).toBe(true)
    await store.upsertSessions('dev-a', [session])
    const rows = JSON.parse(await readFile(join(path, '2026-12.json'), 'utf8')) as SyncedSessionRecord[]
    expect(rows[0]!.turns[0]!.assistantCalls).toHaveLength(2)
  })

  it('keeps Hermes observations distinct when their accounting evidence or observation identity differs', async () => {
    const session = makeSyncedSession({ sessionId: 'local-123' })
    const call = session.turns[0]!.assistantCalls[0]!
    call.provider = 'hermes'; call.deduplicationKey = 'hermes:code:local-123'
    const differentCost = { ...structuredClone(call), costUSD: 4, deduplicationKey: 'hermes:code-dev:local-123' }
    const differentRoute = { ...structuredClone(call), route: 'helper', deduplicationKey: 'hermes:code-dev:local-123' }
    const differentObservation = { ...structuredClone(call), deduplicationKey: 'hermes:code-dev:local-123:obs:1' }
    session.turns[0]!.assistantCalls.push(differentCost, differentRoute, differentObservation)
    const path = join(root, 'mirrors', 'dev-a', 'sessions')
    await mkdir(path, { recursive: true })
    await writeFile(join(path, '2026-12.json'), JSON.stringify([session]))
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns[0]!.assistantCalls).toHaveLength(4)
  })

  it('reads legacy sessions without turns', async () => {
    const session = makeSyncedSession()
    delete (session as Partial<SyncedSessionRecord>).turns
    const path = join(root, 'mirrors', 'dev-a', 'sessions')
    await mkdir(path, { recursive: true })
    await writeFile(join(path, '2026-12.json'), JSON.stringify([session]))
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.apiCalls).toBe(session.apiCalls)
    expect(result!.turns).toBeUndefined()
  })

  it('merges aliases from separate revisions while retaining a new observation', async () => {
    const old = makeSyncedSession({ sessionId: 'local-123' })
    const call = old.turns[0]!.assistantCalls[0]!
    call.provider = 'hermes'; call.deduplicationKey = 'hermes:code-dev:local-123'
    const newer = structuredClone(old)
    newer.turns[0]!.assistantCalls[0]!.deduplicationKey = 'hermes:code:local-123'
    newer.turns[0]!.assistantCalls.push({ ...structuredClone(call), deduplicationKey: 'hermes:code:local-123:obs:1', timestamp: '2026-12-08T10:01:00.000Z', costUSD: 1 })
    await store.upsertSessions('dev-a', [old])
    await store.upsertSessions('dev-a', [newer])
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls)).toHaveLength(2)
    expect(result!.totalCostUSD).toBe(4.25)
  })

  it('strips prompts, sensitive bash arguments, and secret fields before persisting, and enforces 0700/0600 permissions', async () => {
    const dirty = {
      ...makeSyncedSession(),
      prompt: 'raw prompt',
      diff: '--- a/file\n+++ b/file',
      apiKey: 'sk-secret-999',
    } as unknown as SyncedSessionRecord

    await store.upsertSessions('dev-a', [dirty])

    const monthFile = join(root, 'mirrors', 'dev-a', 'sessions', '2026-12.json')
    const raw = await readFile(monthFile, 'utf-8')
    expect(raw).not.toContain('SUPER SECRET PROMPT BODY')
    expect(raw).not.toContain('sk-secret-123')
    expect(raw).not.toContain('sk-secret-999')
    expect(raw).not.toContain('--- a/file')

    const dirStat = await stat(join(root, 'mirrors', 'dev-a', 'sessions'))
    const fileStat = await stat(monthFile)
    expect(dirStat.isDirectory()).toBe(true)
    expect(fileStat.isFile()).toBe(true)
    // Windows stat exposes the read-only flag, not POSIX owner/group permissions.
    if (process.platform !== 'win32') {
      expect(dirStat.mode & 0o777).toBe(0o700)
      expect(fileStat.mode & 0o777).toBe(0o600)
    }

    const sanitized = sanitizeOutboundSession(dirty)
    expect(sanitized.turns[0]!.userMessage).toBe('')
    expect(sanitized.turns[0]!.assistantCalls[0]!.bashCommands).toEqual([])
    expect(sanitized.turns[0]!.assistantCalls[0]!.toolSequence?.[0]?.[0]?.command).toBeUndefined()
    expect(sanitized.bashBreakdown).toEqual({ git: { calls: 2 } })
  })

  it('rejects malformed runtime timestamps and enum values while retaining valid billing', () => {
    const session = makeSyncedSession()
    const call = session.turns[0]!.assistantCalls[0]! as unknown as Record<string, unknown>
    call.timestamp = { value: '2026-12-08T10:00:00Z' }
    call.costBasis = ['estimated']
    call.billing = 'subscription'
    ;(session as unknown as Record<string, unknown>).agentStartedAt = 'not-a-date'
    const safe = sanitizeOutboundSession(session)
    expect(safe.turns[0]!.assistantCalls[0]!.timestamp).toBe('')
    expect(safe.turns[0]!.assistantCalls[0]!.costBasis).toBeUndefined()
    expect(safe.turns[0]!.assistantCalls[0]!.billing).toBe('subscription')
    expect(safe.agentStartedAt).toBeUndefined()
  })

  it('preserves omitted quota providers as stale and clears on an explicit empty snapshot', async () => {
    const row = (provider: string) => ({ provider, accountId: `${provider}-id`, accountLabel: provider,
      deviceId: 'dev-a', connection: 'connected' as const, primary: { label: '5h', percent: 0.4, resetsAt: null },
      details: [], planLabel: null, updatedAt: '2026-12-08T10:00:00.000Z' })
    await store.writeQuotaSnapshots('dev-a', [row('antigravity'), row('codex')])
    await store.writeQuotaSnapshots('dev-a', [row('codex')])
    const rows = await store.readQuotaSnapshots(['dev-a'])
    expect(rows).toHaveLength(2)
    expect(rows.find(item => item.provider === 'antigravity')).toMatchObject({ stale: true, primary: { percent: 0.4 } })
    await store.writeQuotaSnapshots('dev-a', [])
    expect(await store.readQuotaSnapshots(['dev-a'])).toEqual([])
  })

  it('performs concurrent idempotent upserts keeping newer updatedAt', async () => {
    const older = makeSyncedSession({ totalCostUSD: 2.0, updatedAt: '2026-12-08T10:10:00.000Z' })
    const newer = makeSyncedSession({ totalCostUSD: 5.5, updatedAt: '2026-12-08T10:50:00.000Z' })

    await Promise.all([
      store.upsertSessions('dev-a', [newer]),
      store.upsertSessions('dev-a', [older]),
    ])

    const read = await store.readSessions(['dev-a'])
    expect(read).toHaveLength(1)
    expect(read[0]!.totalCostUSD).toBe(5.5)
  })

  it('preserves a cross-month session when a forced sync sends its clipped suffix', async () => {
    const seed = makeSyncedSession()
    const turn = seed.turns[0]!
    const call = turn.assistantCalls[0]!
    const original = makeSyncedSession({ firstTimestamp: '2026-06-21T00:00:00Z', lastTimestamp: '2026-09-28T00:00:00Z', updatedAt: '2026-09-28T00:00:00Z', apiCalls: 2, turns: [
      { ...turn, timestamp: '2026-06-21T00:00:00Z', assistantCalls: [{ ...call, timestamp: '2026-06-21T00:00:00Z', deduplicationKey: 'early' }] },
      { ...turn, timestamp: '2026-09-28T00:00:00Z', assistantCalls: [{ ...call, timestamp: '2026-09-28T00:00:00Z', deduplicationKey: 'late' }] },
    ] })
    const suffix = clipSessionToRange(original, Date.parse('2026-09-10T00:00:00Z'), Date.parse('2026-12-10T00:00:00Z'))!
    await store.upsertSessions('dev-a', [original], '2026-12-01T00:00:00Z')
    await store.upsertSessions('dev-a', [suffix], '2026-12-10T00:00:00Z')
    const rows = await store.readSessions(['dev-a'])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual(['early', 'late'])
    const pull = await store.readSessionsByMonth('dev-a')
    expect(Object.values(pull).flat()).toHaveLength(1)
  })

  it('unions a later suffix continuation and forwards the complete session at the new cursor', async () => {
    const seed = makeSyncedSession()
    const turn = seed.turns[0]!, call = turn.assistantCalls[0]!
    const makeTurn = (timestamp: string, key: string) => ({ ...turn, timestamp, assistantCalls: [{ ...call, timestamp, deduplicationKey: key }] })
    const old = makeSyncedSession({ firstTimestamp: '2026-06-21T00:00:00Z', lastTimestamp: '2026-09-28T00:00:00Z', updatedAt: '2026-09-28T00:00:00Z', account: { id: 'unattributed', label: 'unattributed', provider: 'codex' }, turns: [makeTurn('2026-06-21T00:00:00Z', 'early'), makeTurn('2026-09-28T00:00:00Z', 'same')] })
    const later = makeSyncedSession({ firstTimestamp: '2026-09-28T00:00:00Z', lastTimestamp: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', turns: [makeTurn('2026-09-28T00:00:00Z', 'same'), makeTurn('2026-10-01T00:00:00Z', 'new')] })
    await store.upsertSessions('dev-a', [old], '2026-12-01T00:00:00Z')
    await store.upsertSessions('dev-a', [later], '2026-12-10T00:00:00Z')
    const [merged] = await store.readSessions(['dev-a'])
    expect(merged!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual(['early', 'same', 'new'])
    expect(merged!.apiCalls).toBe(3)
    expect(merged!.account?.id).toBe('codex-111111111111')
    const updated = Object.values(await store.readSessionsByMonth('dev-a', '2026-12-09T00:00:00Z')).flat()
    expect(updated).toHaveLength(1)
    expect(updated[0]!.apiCalls).toBe(3)
    await store.upsertSessions('dev-a', [later], '2026-12-11T00:00:00Z')
    expect((await store.readSessions(['dev-a']))[0]!.apiCalls).toBe(3)
  })

  it('reconciles legacy shadow shards before range clipping and incremental replica reads', async () => {
    const seed = makeSyncedSession()
    const turn = seed.turns[0]!, call = turn.assistantCalls[0]!
    const makeTurn = (timestamp: string, key: string) => ({ ...turn, timestamp, assistantCalls: [{ ...call, timestamp, deduplicationKey: key }] })
    const full = makeSyncedSession({ firstTimestamp: '2026-06-21T00:00:00Z', lastTimestamp: '2026-09-28T00:00:00Z', updatedAt: '2026-09-28T00:00:00Z', turns: [makeTurn('2026-06-21T00:00:00Z', 'early'), makeTurn('2026-09-28T00:00:00Z', 'shared')] })
    const short = makeSyncedSession({ firstTimestamp: '2026-09-28T00:00:00Z', lastTimestamp: '2026-09-28T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', apiCalls: 1, turns: [makeTurn('2026-09-28T00:00:00Z', 'shared')] })
    const path = join(store.rootDir, 'dev-a', 'sessions')
    await mkdir(path, { recursive: true })
    await writeFile(join(path, '2026-06.json'), JSON.stringify([{ ...full, _hubReceivedAt: '2026-12-01T00:00:00Z' }]))
    await writeFile(join(path, '2026-09.json'), JSON.stringify([{ ...short, _hubReceivedAt: '2026-12-10T00:00:00Z' }]))
    const rows = await store.readSessions(['dev-a'])
    expect(rows).toHaveLength(1)
    expect(rows[0]!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual(['early', 'shared'])
    const early = await store.readSessions(['dev-a'], { start: new Date('2026-06-01'), end: new Date('2026-07-01') })
    expect(early[0]!.turns[0]!.assistantCalls[0]!.deduplicationKey).toBe('early')
    const delta = Object.values(await store.readSessionsByMonth('dev-a', '2026-12-09T00:00:00Z')).flat()
    expect(delta).toHaveLength(1)
    expect(delta[0]!.turns).toHaveLength(2)
    const replica = new MirrorStore(join(root, 'replica'))
    await replica.upsertSessions('dev-a', [short])
    await replica.upsertSessions('dev-a', delta)
    expect(await replica.readSessions(['dev-a'])).toHaveLength(1)
    expect((await replica.readSessions(['dev-a']))[0]!.turns).toHaveLength(2)
  })

  it('keeps same-timestamp distinct calls and refuses to overwrite a damaged shard', async () => {
    const seed = makeSyncedSession(), turn = seed.turns[0]!, call = turn.assistantCalls[0]!
    const t = '2026-09-28T00:00:00Z'
    const first = makeSyncedSession({ firstTimestamp: '2026-06-21T00:00:00Z', lastTimestamp: t, turns: [{ ...turn, timestamp: '2026-06-21T00:00:00Z', assistantCalls: [{ ...call, timestamp: '2026-06-21T00:00:00Z', deduplicationKey: 'early' }, { ...call, timestamp: t, deduplicationKey: 'same-time-a' }] }] })
    const suffix = makeSyncedSession({ firstTimestamp: t, lastTimestamp: t, turns: [{ ...turn, timestamp: t, assistantCalls: [{ ...call, timestamp: t, deduplicationKey: 'same-time-a' }, { ...call, timestamp: t, deduplicationKey: 'same-time-b' }] }] })
    await store.upsertSessions('dev-a', [first])
    await store.upsertSessions('dev-a', [suffix])
    expect((await store.readSessions(['dev-a']))[0]!.apiCalls).toBe(3)
    const corrupt = join(store.rootDir, 'dev-a', 'sessions', '2026-08.json')
    await writeFile(corrupt, '{broken')
    await expect(store.upsertSessions('dev-a', [suffix])).rejects.toThrow()
    expect(await readFile(corrupt, 'utf8')).toBe('{broken')
  })

  it('reconciles a repriced keyless tail by stable call identity without duplicating it', async () => {
    const seed = makeSyncedSession(), turn = seed.turns[0]!, call = seed.turns[0]!.assistantCalls[0]!
    const earlyTime = '2026-06-21T00:00:00Z', tailTime = '2026-09-28T00:00:00Z'
    const old = makeSyncedSession({ firstTimestamp: earlyTime, lastTimestamp: tailTime, updatedAt: '2026-09-28T00:00:00Z', turns: [
      { ...turn, timestamp: earlyTime, assistantCalls: [{ ...call, timestamp: earlyTime, deduplicationKey: '' }] },
      { ...turn, timestamp: tailTime, assistantCalls: [{ ...call, timestamp: tailTime, deduplicationKey: '', costUSD: 4 }] },
    ] })
    const revised = makeSyncedSession({ firstTimestamp: tailTime, lastTimestamp: tailTime, updatedAt: '2026-10-01T00:00:00Z', turns: [
      { ...turn, timestamp: tailTime, assistantCalls: [{ ...call, timestamp: tailTime, deduplicationKey: '', costUSD: 7 }] },
    ] })
    await store.upsertSessions('dev-a', [old])
    await store.upsertSessions('dev-a', [revised])
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.apiCalls).toBe(2)
    expect(result!.totalCostUSD).toBeCloseTo(10.25)
    expect(result!.turns[1]!.assistantCalls[0]!.costUSD).toBe(7)
  })

  it('replaces a deleted leading prefix from a newer complete revision and keeps the CLI count', async () => {
    const seed = makeSyncedSession({ sessionId: 'ses_d6987ef44ffdtDzbbc0NV38Ixz', device: { id: 'dev-a', name: 'MacBook Pro' } })
    const turn = seed.turns[0]!, baseCall = turn.assistantCalls[0]!
    const call = (timestamp: string, suffix: string, inputTokens: number, cacheReadInputTokens: number, outputTokens: number, reasoningTokens: number) => ({
      ...baseCall, provider: 'opencode', model: 'deepseek-v4.1-flash', timestamp,
      deduplicationKey: `opencode:${seed.sessionId}:${suffix}`,
      usage: { inputTokens, outputTokens, cacheCreationInputTokens: 0, cacheReadInputTokens, cachedInputTokens: cacheReadInputTokens, reasoningTokens, webSearchRequests: 0 },
    })
    // 12,634 (9,987 + 2,432 + 130 + 85) + 13,929 (269 + 12,544 + 121 + 995) = 26,563 stale prefix tokens.
    const ghostA = call('2026-12-21T02:39:40.789Z', 'msg_2967810f2001', 9987, 2432, 130, 85)
    const ghostB = call('2026-12-21T02:39:44.003Z', 'msg_296781d81001', 269, 12544, 121, 995)
    const live = call('2026-12-21T02:40:11.604Z', 'msg_296788950001', 800000, 0, 9007, 0)
    const makeTurn = (timestamp: string, c: ReturnType<typeof call>) => ({ ...turn, timestamp, assistantCalls: [c] })
    const stale = makeSyncedSession({
      sessionId: seed.sessionId, device: seed.device, firstTimestamp: ghostA.timestamp, lastTimestamp: '2026-12-21T03:16:07.674Z',
      updatedAt: '2026-12-21T03:17:20.157Z', apiCalls: 3,
      turns: [makeTurn(ghostA.timestamp, ghostA), makeTurn(ghostB.timestamp, ghostB), makeTurn(live.timestamp, live)],
    })
    const complete = makeSyncedSession({
      sessionId: seed.sessionId, device: seed.device, firstTimestamp: live.timestamp, lastTimestamp: '2026-12-21T03:16:07.674Z',
      updatedAt: '2026-12-26T15:55:00.000Z', complete: true, apiCalls: 1,
      totalInputTokens: 800000, totalOutputTokens: 9007, totalReasoningTokens: 0,
      totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
      turns: [makeTurn(live.timestamp, live)],
    })
    await store.upsertSessions('dev-a', [stale], '2026-12-21T03:17:20.157Z')
    await store.upsertSessions('dev-a', [complete], '2026-12-26T15:55:00.000Z')
    let [result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual([`opencode:${seed.sessionId}:msg_296788950001`])
    expect(result!.firstTimestamp).toBe(live.timestamp)
    expect(result!.apiCalls).toBe(1)
    // The Hub snapshot now matches the CLI's 12-21 opencode total (809,007) instead of 835,570.
    let snapshot = buildWidgetSnapshotV2({ sessions: [result!], quotaSnapshots: [], devices: [], now: new Date('2026-12-26T16:00:00.000Z') })
    expect(snapshot.usage.days.find(day => day.day === '2026-12-21')?.tokens).toBe(809007)
    expect(snapshot.usage.records.filter(r => r.day === '2026-12-21' && r.agent === 'opencode').map(r => r.tokens)).toEqual([809007])
    // Repeating the forced full push is idempotent.
    await store.upsertSessions('dev-a', [complete], '2026-12-26T15:56:00.000Z')
    ;[result] = await store.readSessions(['dev-a'])
    snapshot = buildWidgetSnapshotV2({ sessions: [result!], quotaSnapshots: [], devices: [], now: new Date('2026-12-26T16:00:00.000Z') })
    expect(result!.turns.flatMap(t => t.assistantCalls)).toHaveLength(1)
    expect(snapshot.usage.days.find(day => day.day === '2026-12-21')?.tokens).toBe(809007)
  })

  it('replaces a complete revision with disjoint calls instead of rejecting aggregate-only leftovers', async () => {
    // Production shape: Hub holds 153 calls/apiCalls=153 for a Claude session;
    // the forced full push sends a complete 1-call revision whose key is not in
    // the old set. The old calls are all removed, and its leftover apiCalls must
    // not trip the aggregate-only guard.
    const sessionId = '2e54bd41-374a-41c9-b0fe-d6762350a183'
    const seed = makeSyncedSession({ sessionId, device: { id: 'dev-a', name: 'MacBook Pro' } })
    const turn = seed.turns[0]!, baseCall = turn.assistantCalls[0]!
    const call = (timestamp: string, suffix: string) => ({
      ...baseCall, provider: 'claude', model: 'claude-opus-5-5', timestamp,
      deduplicationKey: suffix, costUSD: 0.01,
      usage: { ...baseCall.usage, inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
      tools: [], mcpTools: [], skills: [], subagentTypes: [],
    })
    const makeTurn = (timestamp: string, c: ReturnType<typeof call>) => ({ ...turn, timestamp, assistantCalls: [c] })
    const oldStartMs = Date.parse('2026-10-22T23:40:38.249Z')
    const oldCalls = Array.from({ length: 153 }, (_, i) => {
      const timestamp = new Date(oldStartMs + i * 60_000).toISOString()
      return { timestamp, call: call(timestamp, `msg_old_${i}`) }
    })
    const old = makeSyncedSession({
      sessionId, device: seed.device,
      firstTimestamp: oldCalls[0]!.timestamp, lastTimestamp: oldCalls.at(-1)!.timestamp,
      updatedAt: '2026-12-21T03:17:20.157Z', apiCalls: 153,
      turns: oldCalls.map(({ timestamp, call: c }) => makeTurn(timestamp, c)),
    })
    const liveAt = '2026-10-23T00:29:22.468Z'
    const complete = makeSyncedSession({
      sessionId, device: seed.device,
      firstTimestamp: liveAt, lastTimestamp: liveAt,
      updatedAt: '2026-12-26T15:55:00.000Z', complete: true, apiCalls: 1,
      totalInputTokens: 1, totalOutputTokens: 1, totalReasoningTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
      totalCostUSD: 0.01,
      turns: [makeTurn(liveAt, call(liveAt, 'msg_live_1'))],
    })
    await store.upsertSessions('dev-a', [old], '2026-12-21T03:17:20.157Z')
    expect((await store.readSessions(['dev-a']))[0]!.apiCalls).toBe(153)
    await expect(store.upsertSessions('dev-a', [complete], '2026-12-26T15:55:00.000Z')).resolves.toBe(1)
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual(['msg_live_1'])
    expect([result!.apiCalls, result!.firstTimestamp, result!.lastTimestamp]).toEqual([1, liveAt, liveAt])
  })

  it('replaces the target session 27-call transcript with its 25-call complete revision and matches 809,007', async () => {
    const sessionId = 'ses_d6987ef44ffdtDzbbc0NV38Ixz'
    const seed = makeSyncedSession({ sessionId, device: { id: 'dev-a', name: 'MacBook Pro' } })
    const turn = seed.turns[0]!, baseCall = turn.assistantCalls[0]!
    const call = (timestamp: string, suffix: string, inputTokens: number, cacheReadInputTokens: number, outputTokens: number, reasoningTokens: number) => ({
      ...baseCall, provider: 'opencode', model: 'deepseek-v4.1-flash', timestamp,
      deduplicationKey: `opencode:${sessionId}:${suffix}`, costUSD: 0.01,
      usage: { inputTokens, outputTokens, cacheCreationInputTokens: 0, cacheReadInputTokens, cachedInputTokens: cacheReadInputTokens, reasoningTokens, webSearchRequests: 0 },
    })
    const makeTurn = (timestamp: string, c: ReturnType<typeof call>) => ({ ...turn, timestamp, assistantCalls: [c] })
    // 12,634 (9,987 + 2,432 + 130 + 85) + 13,929 (269 + 12,544 + 121 + 995) = 26,563 stale leading tokens.
    const ghostA = call('2026-12-21T02:39:40.789Z', 'msg_2967810f2001', 9987, 2432, 130, 85)
    const ghostB = call('2026-12-21T02:39:44.003Z', 'msg_296781d81001', 269, 12544, 121, 995)
    const liveStart = '2026-12-21T02:40:11.604Z', lastAt = '2026-12-21T03:16:07.674Z'
    const startMs = Date.parse(liveStart), endMs = Date.parse(lastAt)
    const live = Array.from({ length: 25 }, (_, i) => {
      const timestamp = i === 24 ? lastAt : new Date(startMs + Math.round((endMs - startMs) * i / 24)).toISOString()
      const inputTokens = i === 24 ? 40932 : 32000
      return { timestamp, call: call(timestamp, `msg_live_${i}`, inputTokens, 0, 3, 0) }
    })
    const stale = makeSyncedSession({
      sessionId, device: seed.device, firstTimestamp: ghostA.timestamp, lastTimestamp: lastAt,
      updatedAt: '2026-12-21T03:17:20.157Z', apiCalls: 27,
      totalInputTokens: 819188, totalOutputTokens: 326, totalReasoningTokens: 1080, totalCacheReadTokens: 14976,
      totalCacheWriteTokens: 0, totalCostUSD: 0.27,
      turns: [makeTurn(ghostA.timestamp, ghostA), makeTurn(ghostB.timestamp, ghostB), ...live.map(({ timestamp, call: c }) => makeTurn(timestamp, c))],
    })
    const complete = makeSyncedSession({
      sessionId, device: seed.device, firstTimestamp: liveStart, lastTimestamp: lastAt,
      updatedAt: '2026-12-26T15:55:00.000Z', complete: true, apiCalls: 25,
      totalInputTokens: 808932, totalOutputTokens: 75, totalReasoningTokens: 0, totalCacheReadTokens: 0,
      totalCacheWriteTokens: 0, totalCostUSD: 0.25,
      turns: live.map(({ timestamp, call: c }) => makeTurn(timestamp, c)),
    })
    await store.upsertSessions('dev-a', [stale], '2026-12-21T03:17:20.157Z')
    let [current] = await store.readSessions(['dev-a'])
    let snapshot = buildWidgetSnapshotV2({ sessions: [current!], quotaSnapshots: [], devices: [], now: new Date('2026-12-26T16:00:00.000Z') })
    expect(snapshot.usage.records.filter(r => r.day === '2026-12-21' && r.agent === 'opencode').map(r => r.tokens)).toEqual([835570])
    await store.upsertSessions('dev-a', [complete], '2026-12-26T15:55:00.000Z')
    ;[current] = await store.readSessions(['dev-a'])
    const calls = current!.turns.flatMap(t => t.assistantCalls)
    expect(calls).toHaveLength(25)
    expect(calls[0]!.deduplicationKey).toBe(`opencode:${sessionId}:msg_live_0`)
    expect(calls.some(c => c.deduplicationKey === `opencode:${sessionId}:msg_2967810f2001` || c.deduplicationKey === `opencode:${sessionId}:msg_296781d81001`)).toBe(false)
    expect(current!.apiCalls).toBe(25)
    snapshot = buildWidgetSnapshotV2({ sessions: [current!], quotaSnapshots: [], devices: [], now: new Date('2026-12-26T16:00:00.000Z') })
    expect(snapshot.usage.days.find(day => day.day === '2026-12-21')?.tokens).toBe(809007)
    expect(snapshot.usage.records.filter(r => r.day === '2026-12-21' && r.agent === 'opencode').map(r => r.tokens)).toEqual([809007])
  })

  it('keeps an older prefix when an incremental clipped suffix is pushed without the complete marker', async () => {
    const seed = makeSyncedSession({ sessionId: 'opencode-clipped' })
    const turn = seed.turns[0]!, baseCall = turn.assistantCalls[0]!
    const call = (timestamp: string, suffix: string) => ({
      ...baseCall, provider: 'opencode', model: 'deepseek-v4.1-flash', timestamp,
      deduplicationKey: `opencode:${seed.sessionId}:${suffix}`,
    })
    const early = call('2026-12-21T02:39:40.789Z', 'early'), tail = call('2026-12-21T03:16:07.674Z', 'tail')
    const makeTurn = (timestamp: string, c: ReturnType<typeof call>) => ({ ...turn, timestamp, assistantCalls: [c] })
    const old = makeSyncedSession({
      sessionId: seed.sessionId, firstTimestamp: early.timestamp, lastTimestamp: tail.timestamp,
      updatedAt: '2026-12-21T03:17:20.157Z', apiCalls: 2,
      turns: [makeTurn(early.timestamp, early), makeTurn(tail.timestamp, tail)],
    })
    const clipped = makeSyncedSession({
      sessionId: seed.sessionId, firstTimestamp: tail.timestamp, lastTimestamp: tail.timestamp,
      updatedAt: '2026-12-26T15:55:00.000Z', apiCalls: 1,
      turns: [makeTurn(tail.timestamp, tail)],
    })
    await store.upsertSessions('dev-a', [old], '2026-12-21T03:17:20.157Z')
    await store.upsertSessions('dev-a', [clipped], '2026-12-26T15:55:00.000Z')
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual([
      `opencode:${seed.sessionId}:early`, `opencode:${seed.sessionId}:tail`,
    ])
  })

  it('replaces calls deleted from a newer complete revision and appends its late tail', async () => {
    const seed = makeSyncedSession({ sessionId: 'opencode-sess' })
    const turn = seed.turns[0]!, baseCall = turn.assistantCalls[0]!
    const earlyAt = '2026-12-23T00:50:21.286Z', ghostAt = '2026-12-23T03:58:20.677Z', tailAt = '2026-12-23T13:28:46.145Z'
    const call = (timestamp: string, suffix: string, costUSD: number) => ({
      ...baseCall, provider: 'opencode', model: 'deepseek-v4.1-flash', timestamp, costUSD,
      deduplicationKey: `opencode:opencode-sess:${suffix}`,
      usage: { inputTokens: 100, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 1000, cachedInputTokens: 1000, reasoningTokens: 5, webSearchRequests: 0 },
    })
    const early = call(earlyAt, 'msg-early', 1), ghost = call(ghostAt, 'msg-ghost', 2), tail = call(tailAt, 'msg-tail', 3)
    const makeTurn = (timestamp: string, c: ReturnType<typeof call>) => ({ ...turn, timestamp, assistantCalls: [c] })
    const old = makeSyncedSession({
      sessionId: 'opencode-sess', firstTimestamp: earlyAt, lastTimestamp: '2026-12-23T13:28:04.250Z',
      updatedAt: '2026-12-23T13:28:04.250Z', apiCalls: 2, totalCostUSD: 3,
      turns: [makeTurn(earlyAt, early), makeTurn(ghostAt, ghost)],
    })
    const current = makeSyncedSession({
      sessionId: 'opencode-sess', firstTimestamp: earlyAt, lastTimestamp: tailAt,
      updatedAt: '2026-12-26T00:00:00.000Z', apiCalls: 2, totalCostUSD: 4,
      totalInputTokens: 200, totalOutputTokens: 20, totalReasoningTokens: 10,
      totalCacheReadTokens: 2000, totalCacheWriteTokens: 0,
      turns: [makeTurn(earlyAt, early), makeTurn(tailAt, tail)],
    })
    await store.upsertSessions('dev-a', [old], '2026-12-23T13:29:22.005Z')
    await store.upsertSessions('dev-a', [current], '2026-12-26T03:23:09.400Z')
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual([
      'opencode:opencode-sess:msg-early', 'opencode:opencode-sess:msg-tail',
    ])
    expect(result!.apiCalls).toBe(2)
    expect(result!.totalInputTokens).toBe(200)
    expect(result!.totalOutputTokens).toBe(20)
    expect(result!.totalReasoningTokens).toBe(10)
    expect(result!.totalCacheReadTokens).toBe(2000)
    expect(result!.totalCostUSD).toBeCloseTo(4)
    const delta = Object.values(await store.readSessionsByMonth('dev-a', '2026-12-26T00:00:00.000Z')).flat()
    expect(delta).toHaveLength(1)
    expect(delta[0]!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual([
      'opencode:opencode-sess:msg-early', 'opencode:opencode-sess:msg-tail',
    ])
  })

  it('removes a rolled-back tail when the newer revision still starts at the session start', async () => {
    const seed = makeSyncedSession({ sessionId: 'rollback-sess' })
    const turn = seed.turns[0]!, baseCall = turn.assistantCalls[0]!
    const earlyAt = '2026-12-23T00:50:21.286Z', tailAt = '2026-12-23T13:28:46.145Z'
    const call = (timestamp: string, key: string) => ({ ...baseCall, timestamp, deduplicationKey: key, costUSD: 1 })
    const early = call(earlyAt, 'rollback:early'), tail = call(tailAt, 'rollback:tail')
    const old = makeSyncedSession({
      sessionId: 'rollback-sess', firstTimestamp: earlyAt, lastTimestamp: tailAt,
      updatedAt: '2026-12-23T13:28:04.250Z', apiCalls: 2, totalCostUSD: 2,
      turns: [{ ...turn, timestamp: earlyAt, assistantCalls: [early] }, { ...turn, timestamp: tailAt, assistantCalls: [tail] }],
    })
    const rolledBack = makeSyncedSession({
      sessionId: 'rollback-sess', firstTimestamp: earlyAt, lastTimestamp: earlyAt,
      updatedAt: '2026-12-23T14:00:00.000Z', apiCalls: 1, totalCostUSD: 1,
      turns: [{ ...turn, timestamp: earlyAt, assistantCalls: [early] }],
    })
    await store.upsertSessions('dev-a', [old], '2026-12-23T13:29:00.000Z')
    await store.upsertSessions('dev-a', [rolledBack], '2026-12-23T14:01:00.000Z')
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual(['rollback:early'])
    expect(result!.apiCalls).toBe(1)
    expect(result!.totalCostUSD).toBeCloseTo(1)
    expect(result!.lastTimestamp).toBe(earlyAt)
  })

  it('keeps per-message calls over session-level fallbacks and never adds a later fallback', async () => {
    const seed = makeSyncedSession({ sessionId: 'opencode-rollup' })
    const turn = seed.turns[0]!, baseCall = turn.assistantCalls[0]!
    const firstAt = '2026-12-23T12:55:15.678Z', secondAt = '2026-12-23T12:56:15.678Z'
    const call = (timestamp: string, key: string, input: number, output: number, costUSD: number) => ({
      ...baseCall, provider: 'opencode', model: 'deepseek-v4.1-flash', timestamp, costUSD,
      deduplicationKey: key,
      usage: { inputTokens: input, outputTokens: output, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
    })
    const fallback = call(firstAt, 'opencode:opencode-rollup:session-level', 448, 11, 0.01)
    const real = call(firstAt, 'opencode:opencode-rollup:msg-1', 400, 10, 0.02)
    const second = call(secondAt, 'opencode:opencode-rollup:msg-2', 100, 20, 0.03)
    const fallbackOnly = makeSyncedSession({
      sessionId: 'opencode-rollup', firstTimestamp: firstAt, lastTimestamp: firstAt,
      updatedAt: '2026-12-23T12:55:30.000Z', apiCalls: 1, totalCostUSD: 0.01,
      totalInputTokens: 448, totalOutputTokens: 11, totalReasoningTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
      turns: [{ ...turn, timestamp: firstAt, assistantCalls: [fallback] }],
    })
    const withReal = makeSyncedSession({
      sessionId: 'opencode-rollup', firstTimestamp: firstAt, lastTimestamp: secondAt,
      updatedAt: '2026-12-23T13:20:00.000Z', apiCalls: 2, totalCostUSD: 0.05,
      totalInputTokens: 500, totalOutputTokens: 30, totalReasoningTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
      turns: [{ ...turn, timestamp: firstAt, assistantCalls: [real] }, { ...turn, timestamp: secondAt, assistantCalls: [second] }],
    })
    await store.upsertSessions('dev-a', [fallbackOnly], '2026-12-23T12:56:00.000Z')
    await store.upsertSessions('dev-a', [withReal], '2026-12-23T13:21:00.000Z')
    let [result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual([
      'opencode:opencode-rollup:msg-1', 'opencode:opencode-rollup:msg-2',
    ])
    expect([result!.apiCalls, result!.totalInputTokens, result!.totalOutputTokens, result!.totalCostUSD]).toEqual([2, 500, 30, 0.05])

    const laterFallback = makeSyncedSession({
      sessionId: 'opencode-rollup', firstTimestamp: firstAt, lastTimestamp: '2026-12-23T14:00:00.000Z',
      updatedAt: '2026-12-23T14:00:00.000Z', apiCalls: 1, totalCostUSD: 0.01,
      totalInputTokens: 448, totalOutputTokens: 11, totalReasoningTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
      turns: [{ ...turn, timestamp: firstAt, assistantCalls: [{ ...fallback, timestamp: '2026-12-23T14:00:00.000Z' }] }],
    })
    await store.upsertSessions('dev-a', [laterFallback], '2026-12-23T14:00:01.000Z')
    ;[result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual([
      'opencode:opencode-rollup:msg-1', 'opencode:opencode-rollup:msg-2',
    ])
    expect([result!.apiCalls, result!.totalCostUSD]).toEqual([2, 0.05])

    // Legacy mirror records that already stored both forms are normalized on read.
    const path = join(store.rootDir, 'dev-a', 'sessions', '2026-12.json')
    await writeFile(path, JSON.stringify([{
      ...withReal, turns: [
        ...withReal.turns,
        { ...turn, timestamp: firstAt, assistantCalls: [fallback] },
      ],
    }]))
    clearMirrorSessionMemo()
    ;[result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls).map(c => c.deduplicationKey)).toEqual([
      'opencode:opencode-rollup:msg-1', 'opencode:opencode-rollup:msg-2',
    ])
    expect([result!.apiCalls, result!.totalInputTokens, result!.totalOutputTokens, result!.totalCostUSD]).toEqual([2, 500, 30, 0.05])
  })

  it('applies a same-timestamp priced suffix correction without losing the earlier prefix', async () => {
    const seed = makeSyncedSession(), turn = seed.turns[0]!, call = seed.turns[0]!.assistantCalls[0]!
    const early = '2026-06-21T00:00:00Z', tail = '2026-09-28T00:00:00Z'
    const full = makeSyncedSession({ firstTimestamp: early, lastTimestamp: tail, updatedAt: tail, turns: [
      { ...turn, timestamp: early, assistantCalls: [{ ...call, timestamp: early, deduplicationKey: 'early' }] },
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, timestamp: tail, deduplicationKey: 'tail', costUSD: 0, costBasis: 'unpriced' }] },
    ] })
    const suffix = makeSyncedSession({ firstTimestamp: tail, lastTimestamp: tail, updatedAt: tail, turns: [
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, timestamp: tail, deduplicationKey: 'tail', costUSD: 7, costBasis: 'calculated' }] },
    ] })
    await store.upsertSessions('dev-a', [full], '2026-12-10T00:00:00Z')
    await store.upsertSessions('dev-a', [suffix], '2026-12-11T00:00:00Z')
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.apiCalls).toBe(2)
    expect(result!.firstTimestamp).toBe(early)
    expect(result!.turns[1]!.assistantCalls[0]!.costUSD).toBe(7)
    expect(result!.totalCostUSD).toBeCloseTo(10.25)
  })

  it('updates Hermes cost provenance at the same source timestamp without changing amounts', async () => {
    const estimated = makeSyncedSession({ totalEstimatedCostUSD: 3.25 })
    const call = estimated.turns[0]!.assistantCalls[0]!
    call.provider = 'hermes'
    call.costBasis = 'estimated'
    call.isEstimated = true
    const corrected = structuredClone(estimated)
    delete corrected.totalEstimatedCostUSD
    delete corrected.turns[0]!.assistantCalls[0]!.isEstimated
    corrected.turns[0]!.assistantCalls[0]!.costBasis = 'calculated'
    await store.upsertSessions('dev-a', [estimated], '2026-12-10T00:00:00Z')
    await store.upsertSessions('dev-a', [corrected], '2026-12-11T00:00:00Z')
    const [stored] = await store.readSessions(['dev-a'])
    expect(stored!.totalCostUSD).toBe(3.25)
    expect(stored!.totalEstimatedCostUSD).toBeUndefined()
    expect(stored!.turns[0]!.assistantCalls[0]!.costBasis).toBe('calculated')
    const delta = Object.values(await store.readSessionsByMonth('dev-a', '2026-12-10T12:00:00Z')).flat()
    expect(delta).toHaveLength(1)
    expect(delta[0]!.turns[0]!.assistantCalls[0]!.costBasis).toBe('calculated')
  })

  it('enriches an equal-time Hermes suffix without changing the full session cost', async () => {
    const seed = makeSyncedSession(), turn = seed.turns[0]!, call = turn.assistantCalls[0]!
    const early = '2026-06-21T00:00:00Z', tail = '2026-09-28T00:00:00Z'
    const full = makeSyncedSession({ firstTimestamp: early, lastTimestamp: tail, updatedAt: tail, turns: [
      { ...turn, timestamp: early, assistantCalls: [{ ...call, provider: 'hermes', timestamp: early, deduplicationKey: 'early' }] },
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, provider: 'hermes', timestamp: tail, deduplicationKey: 'tail' }] },
    ] })
    const suffix = makeSyncedSession({ firstTimestamp: tail, lastTimestamp: tail, updatedAt: tail, turns: [
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, provider: 'hermes', timestamp: tail, deduplicationKey: 'tail', hermesBillingChannel: 'openai-codex', account: { id: 'codex-aaaaaaaaaaaa', provider: 'codex', label: 'Private alias' }, costUSD: 999 }] },
    ] })
    await store.upsertSessions('dev-a', [full])
    await store.upsertSessions('dev-a', [suffix])
    const [result] = await store.readSessions(['dev-a'])
    expect(result!.turns.flatMap(t => t.assistantCalls)).toHaveLength(2)
    expect(result!.totalCostUSD).toBe(full.totalCostUSD)
    expect(result!.turns[1]!.assistantCalls[0]).toMatchObject({ costUSD: call.costUSD, hermesBillingChannel: 'openai-codex', account: { id: 'codex-aaaaaaaaaaaa', provider: 'codex', label: 'codex-aaaaaa' } })
  })

  it('preserves repeated keyless calls at the same timestamp by occurrence', async () => {
    const seed = makeSyncedSession(), turn = seed.turns[0]!, call = seed.turns[0]!.assistantCalls[0]!
    const early = '2026-06-21T00:00:00Z', tail = '2026-09-28T00:00:00Z'
    const old = makeSyncedSession({ firstTimestamp: early, lastTimestamp: tail, turns: [
      { ...turn, timestamp: early, assistantCalls: [{ ...call, timestamp: early, deduplicationKey: '' }] },
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, timestamp: tail, deduplicationKey: '' }] },
    ] })
    const suffix = makeSyncedSession({ firstTimestamp: tail, lastTimestamp: tail, turns: [
      { ...turn, timestamp: tail, assistantCalls: [{ ...call, timestamp: tail, deduplicationKey: '' }, { ...call, timestamp: tail, deduplicationKey: '' }] },
    ] })
    await store.upsertSessions('dev-a', [old])
    await store.upsertSessions('dev-a', [suffix])
    expect((await store.readSessions(['dev-a']))[0]!.apiCalls).toBe(3)
  })

  it('does not combine same-id sessions from different devices or providers', async () => {
    const codex = makeSyncedSession()
    const claude = structuredClone(codex)
    claude.turns[0]!.assistantCalls[0]!.provider = 'claude'
    claude.account = { id: 'claude-1', provider: 'claude', label: 'Claude' }
    const otherDevice = { ...codex, device: { id: 'dev-b', name: 'Other' } }
    const otherSession = { ...codex, sessionId: 'another' }
    await store.upsertSessions('dev-a', [codex, claude, otherSession])
    await store.upsertSessions('dev-b', [otherDevice])
    const rows = await store.readSessions(['dev-a', 'dev-b'])
    expect(rows).toHaveLength(4)
    expect(rows.filter(s => s.device?.id === 'dev-a')).toHaveLength(3)
  })

  it('rejects an ambiguous undated continuation without changing the stored session', async () => {
    const old = makeSyncedSession()
    await store.upsertSessions('dev-a', [old])
    const oldFile = join(store.rootDir, 'dev-a', 'sessions', '2026-12.json')
    const before = await readFile(oldFile, 'utf8')
    const newer = structuredClone(old)
    newer.turns[0]!.timestamp = ''
    newer.turns[0]!.assistantCalls[0]!.timestamp = ''
    newer.turns[0]!.assistantCalls[0]!.deduplicationKey = 'new-unknown'
    await expect(store.upsertSessions('dev-a', [newer])).rejects.toThrow(/undated/)
    expect(await readFile(oldFile, 'utf8')).toBe(before)
  })

  it('keeps the Hub ingestion watermark internal while using it for incremental reads', async () => {
    const receivedAt = '2026-12-09T10:00:00.000Z'
    await store.upsertSessions('dev-a', [makeSyncedSession()], receivedAt)
    const raw = await readFile(join(store.rootDir, 'dev-a', 'sessions', '2026-12.json'), 'utf8')
    expect(JSON.parse(raw)[0]._hubReceivedAt).toBe(receivedAt)
    const all = await store.readSessions(['dev-a'])
    const ranged = await store.readSessions(['dev-a'], {
      start: new Date('2026-12-08T00:00:00.000Z'), end: new Date('2026-12-09T00:00:00.000Z'),
    })
    const delta = await store.readSessionsByMonth('dev-a', '2026-12-09T09:00:00.000Z')
    expect(all[0]).not.toHaveProperty('_hubReceivedAt')
    expect(ranged[0]).not.toHaveProperty('_hubReceivedAt')
    expect(delta['2026-12'][0]).not.toHaveProperty('_hubReceivedAt')
    expect(await store.readSessionsByMonth('dev-a', receivedAt)).toEqual({})
  })

  it('deduplicates identical cross-device session copies by content fingerprint while keeping distinct sessions', () => {
    const copyA = makeSyncedSession({
      sessionId: 'shared-1',
      device: { id: 'dev-a', name: 'MBP' },
      updatedAt: '2026-12-08T10:30:00.000Z',
    })
    const copyB = makeSyncedSession({
      sessionId: 'shared-1',
      device: { id: 'dev-b', name: 'Home' },
      updatedAt: '2026-12-08T10:40:00.000Z',
    })
    const distinct = makeSyncedSession({
      sessionId: 'unique-2',
      device: { id: 'dev-b', name: 'Home' },
      totalInputTokens: 9999,
    })

    const { sessions, dedupedCount } = dedupeCrossDeviceSessions([copyA, copyB, distinct], 'dev-a')
    expect(dedupedCount).toBe(1)
    expect(sessions).toHaveLength(2)
    expect(sessions.find(s => s.sessionId === 'shared-1')?.device?.id).toBe('dev-a')
  })

  it('rejects path-traversal deviceIds', async () => {
    await expect(store.upsertSessions('../escape', [makeSyncedSession()])).rejects.toThrow(/Invalid deviceId/)
  })

  it('reads cross-month sessions and clips calls strictly to the requested range', async () => {
    const baseCall = makeSyncedSession().turns[0]!.assistantCalls[0]!
    const crossMonth = makeSyncedSession({
      sessionId: 'cross-month-1',
      firstTimestamp: '2026-01-31T23:50:00.000Z',
      lastTimestamp: '2026-02-01T00:20:00.000Z',
      updatedAt: '2026-02-01T00:25:00.000Z',
      totalCostUSD: 7.0,
      totalInputTokens: 3000,
      totalOutputTokens: 1200,
      apiCalls: 2,
      turns: [
        {
          userMessage: '',
          timestamp: '2026-01-31T23:50:00.000Z',
          sessionId: 'cross-month-1',
          category: 'coding',
          retries: 0,
          hasEdits: true,
          assistantCalls: [
            {
              ...baseCall,
              timestamp: '2026-01-31T23:55:00.000Z',
              costUSD: 2.0,
              usage: { ...baseCall.usage, inputTokens: 1000, outputTokens: 400 },
            },
            {
              ...baseCall,
              timestamp: '2026-02-01T00:15:00.000Z',
              costUSD: 5.0,
              usage: { ...baseCall.usage, inputTokens: 2000, outputTokens: 800 },
            },
          ],
        },
      ],
    })

    await store.upsertSessions('dev-a', [crossMonth])

    // Querying strictly in February must still discover the session stored in 2026-01.json
    // and clip its totals down to the February call only ($5.00, 1 call, 2000 input tokens).
    const febSessions = await store.readSessions(['dev-a'], {
      start: new Date('2026-02-01T00:00:00.000Z'),
      end: new Date('2026-02-28T23:59:59.999Z'),
    })
    expect(febSessions).toHaveLength(1)
    expect(febSessions[0]!.sessionId).toBe('cross-month-1')
    expect(febSessions[0]!.apiCalls).toBe(1)
    expect(febSessions[0]!.totalCostUSD).toBeCloseTo(5.0, 6)
    expect(febSessions[0]!.totalInputTokens).toBe(2000)
    expect(febSessions[0]!.totalOutputTokens).toBe(800)
    expect(febSessions[0]!.turns).toHaveLength(1)
    expect(febSessions[0]!.turns[0]!.assistantCalls).toHaveLength(1)
    expect(febSessions[0]!.turns[0]!.assistantCalls[0]!.timestamp).toBe('2026-02-01T00:15:00.000Z')
  })
})

describe('shared mirror location index', () => {
  it('preserves cross-month variants, updates and damaged-index fallback without storing session content', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codeburn-index-'))
    try {
      const dir = join(root, 'dev-a', 'sessions')
      await mkdir(dir, { recursive: true })
      const old = makeSyncedSession({ sessionId: 'private-session-id', firstTimestamp: '2026-11-30T23:00:00.000Z', lastTimestamp: '2026-11-30T23:30:00.000Z' })
      old.turns[0]!.timestamp = '2026-11-30T23:00:00.000Z'
      old.turns[0]!.assistantCalls[0]!.timestamp = old.turns[0]!.timestamp
      const next = structuredClone(old)
      next.firstTimestamp = '2026-12-08T10:00:00.000Z'
      next.lastTimestamp = '2026-12-08T10:30:00.000Z'
      next.turns[0]!.timestamp = next.firstTimestamp
      next.turns[0]!.assistantCalls[0]!.timestamp = next.firstTimestamp
      next.turns[0]!.assistantCalls[0]!.deduplicationKey = 'different-call'
      await writeFile(join(dir, '2026-11.json'), JSON.stringify([old]))
      await writeFile(join(dir, '2026-12.json'), JSON.stringify([next]))
      const range = { start: new Date('2026-12-01T00:00:00Z'), end: new Date('2026-12-31T23:59:59Z') }
      const store = new MirrorStore(root)
      // Compute the legacy result by forcing SQLite to reject its index file.
      const index = join(root, '.session-locations-v4.sqlite')
      await writeFile(index, 'broken index')
      const expected = await store.readSessions(['dev-a'], range)
      await rm(index)
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      expect(await new MirrorStore(root).readSessions(['dev-a'], range)).toEqual(expected)
      expect(await store.readSessions(['dev-a'], range, undefined, 'hermes')).toEqual([])
      expect(await store.readSessions(['dev-a'], range, undefined, 'codex')).toEqual(expected)
      const altered = await store.readSessions(['dev-a'], range)
      altered[0]!.project = 'caller changed this copy'
      expect(await new MirrorStore(root).readSessions(['dev-a'], range)).toEqual(expected)
      const readSpy = vi.spyOn(store, 'readSessions')
      const evidence = await store.readSessionAccountEvidence(['dev-a'])
      expect(evidence).toEqual([{ device: 'dev-a', provider: 'codex', account: 'codex-111111111111' }])
      const reads = readSpy.mock.calls.length
      await writeFile(join(root, 'sync-state.json'), '{"cursor":"new"}')
      expect(await store.readSessionAccountEvidence(['dev-a'])).toEqual(evidence)
      expect(readSpy.mock.calls.length).toBe(reads)
      readSpy.mockRestore()
      const completeFirst = await store.readSessions(['dev-a'])
      completeFirst[0]!.project = 'mutated by caller'
      const completeSecond = await new MirrorStore(root).readSessions(['dev-a'])
      expect(completeSecond[0]!.project).not.toBe('mutated by caller')
      const dbBytes = await readFile(index)
      expect(dbBytes.includes(Buffer.from('private-session-id'))).toBe(false)
      expect(dbBytes.includes(Buffer.from('SUPER SECRET PROMPT'))).toBe(false)
      expect(dbBytes.includes(Buffer.from('sk-secret'))).toBe(false)
      const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
      // A readable database can have a valid row count and offsets while its
      // time bounds silently exclude a matching session. Test corruption from
      // a different process, then verify fallback and a subsequent rebuild.
      execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '-e', `
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(process.argv[1]);
        db.exec("UPDATE locations SET first = 0, last = 0");
        db.close();
      `, index])
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      const retired = new DatabaseSync(index)
      expect(retired.prepare('SELECT COUNT(*) AS n FROM shards').get()!.n).toBe(0)
      retired.close()
      clearMirrorSessionMemo()
      expect(await new MirrorStore(root).readSessions(['dev-a'], range)).toEqual(expected)
      const rebuilt = new DatabaseSync(index)
      expect(rebuilt.prepare('SELECT COUNT(*) AS n FROM shards').get()!.n).toBe(2)
      rebuilt.exec("UPDATE locations SET first = 0, last = 0")
      rebuilt.close()
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      const db = new DatabaseSync(index)
      db.exec("DELETE FROM locations WHERE shard = '2026-11.json'")
      db.close()
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      await rm(index)
      clearMirrorSessionMemo()
      expect(await store.readSessions(['dev-a'], range)).toEqual(expected)
      next.turns[0]!.assistantCalls[0]!.costUSD = 8
      await writeFile(join(dir, '2026-12.json'), JSON.stringify([next]))
      const changedFull = await new MirrorStore(root).readSessions(['dev-a'])
      expect(changedFull[0]!.turns.some(t => t.assistantCalls.some(c => c.costUSD === 8))).toBe(true)
      const changed = await new MirrorStore(root).readSessions(['dev-a'], range)
      await rm(index)
      await writeFile(index, 'broken index')
      clearMirrorSessionMemo()
      expect(changed).toEqual(await store.readSessions(['dev-a'], range))
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('fingerprints replacement of an existing mirror file', async () => {
    const root = await mkdtemp(join(tmpdir(), 'codeburn-index-'))
    try {
      const dir = join(root, 'dev-a', 'sessions')
      await mkdir(dir, { recursive: true })
      const path = join(dir, '2026-12.json')
      await writeFile(path, '[]')
      const store = new MirrorStore(root)
      const before = await store.sourceFingerprint()
      await writeFile(path, '[1]')
      expect(await store.sourceFingerprint()).not.toBe(before)
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})

it('counts a confirmed Claude transcript prefix once across linked devices and preserves divergent usage', () => {
  const first = makeSyncedSession({ apiCalls: 1, account: { id: 'claude-a', provider: 'claude', label: 'Claude' } })
  first.turns[0]!.assistantCalls[0]!.provider = 'claude'
  const longer = structuredClone(first)
  longer.device = { id: 'dev-b', name: 'Second' }
  longer.lastTimestamp = '2026-12-10T10:00:00.000Z'
  longer.turns[0]!.assistantCalls.push({ ...longer.turns[0]!.assistantCalls[0]!, deduplicationKey: 'dk-2', timestamp: longer.lastTimestamp })
  longer.totalInputTokens *= 2
  longer.totalCostUSD *= 2
  longer.apiCalls++
  const devices = ['dev-a', 'dev-b']
  expect(dedupeCrossDeviceSessions([first, longer], 'dev-a').sessions).toHaveLength(2)
  for (const data of [[first, longer], [longer, first]]) {
    const result = dedupeCrossDeviceSessions(data, 'dev-a', devices)
    expect(result.sessions).toEqual([longer])
    expect(result.crossDeviceDuplicates).toEqual([first])
  }
  // Merging a copied transcript can change the storage order of identical requests.
  const reordered = structuredClone(longer)
  reordered.device = first.device
  reordered.turns[0]!.assistantCalls.reverse()
  expect(dedupeCrossDeviceSessions([longer, reordered], 'dev-a', devices).sessions).toEqual([reordered])
  const other = structuredClone(first)
  other.device = longer.device
  other.turns[0]!.assistantCalls[0]!.deduplicationKey = 'different-request'
  expect(dedupeCrossDeviceSessions([first, other], 'dev-a', devices).sessions).toHaveLength(2)
  for (const field of ['account', 'key', 'tokens', 'cost', 'device']) {
    const conflict = structuredClone(first)
    const call = conflict.turns[0]!.assistantCalls[0]!
    if (field === 'account') conflict.account.id = 'claude-b'
    if (field === 'key') call.deduplicationKey = 'dk-3'
    if (field === 'tokens') call.usage.cacheReadInputTokens++
    if (field === 'cost') call.costUSD = 0
    if (field === 'device') conflict.device.id = 'unlinked'
    expect(dedupeCrossDeviceSessions([longer, conflict], 'dev-a', devices).sessions).toHaveLength(2)
  }
})
