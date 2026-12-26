import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { quotaServer } from './quota-bridge.mjs'

test('private endpoint projects only quota fields and fails closed without a usable snapshot', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codeburn-quota-test-'))
  const file = join(dir, 'snapshot.json')
  const key = randomBytes(32).toString('hex')
  const server = quotaServer(key, file).listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}/codeburn-quota`
    const headers = { Authorization: `Bearer ${key}`, 'X-CodeBurn-Widget-Version': '2' }
    assert.equal((await fetch(url)).status, 401)
    assert.equal((await fetch(url, { headers: { Authorization: 'Bearer ' + '0'.repeat(64) } })).status, 401)
    assert.equal((await fetch(url, { method: 'POST', headers })).status, 405)
    assert.equal((await fetch(url + '?all=true', { headers })).status, 404)
    assert.equal((await fetch(url, { headers })).status, 503)
    const usageUrl = new URL('/codeburn-usage', url)
    const artUrl = new URL('/codeburn-vinyl/light-18.png', url)
    const snapshotUrl = new URL('/codeburn-snapshot', url)
    assert.equal((await fetch(snapshotUrl)).status, 401)
    assert.equal((await fetch(usageUrl)).status, 401)
    assert.equal((await fetch(artUrl)).status, 401)
    const art = await fetch(artUrl, { headers })
    assert.equal(art.status, 200)
    assert.equal(art.headers.get('content-type'), 'image/png')
    assert.equal(Buffer.from(await art.arrayBuffer()).subarray(1, 4).toString(), 'PNG')

    const updatedAt = '2026-11-20T01:00:00.000Z'
    const agents = ['codex', 'zcode', 'antigravity', 'opencode']
    const quotaAgents = ['codex', 'zcode']
    const generation = {
      version: 1, updatedAt, usage: {
        sessions: ['example'], updatedAt, day: '2026-11-20',
        agents: agents.map((id, i) => ({ id, tokens: i ? 0 : 500, input: i ? 0 : 400, cached: i ? 0 : 350, extra: 'discard' })),
        days: Array.from({ length: 7 }, (_, i) => ({ day: `2026-11-${14 + i}`, tokens: i === 6 ? 500 : 0, extra: 'discard' })),
      },
      quota: { updatedAt, agents: quotaAgents.map((id, i) => ({
        id, extra: 'discard',
        windows: [{ label: 'Weekly', percent: [0.56, 0, 1][i], resetsAt: null, extra: 'discard' }],
      })) },
    }
    const save = async value => writeFile(file, JSON.stringify(value), { mode: 0o600 })
    await save({ ...generation, updatedAt: undefined })
    assert.equal((await fetch(snapshotUrl, { headers })).status, 503) // matching legacy block timestamps insufficient
    await save({ ...generation, quota: { ...generation.quota, updatedAt: '2026-11-19T00:00:00Z' } })
    assert.equal((await fetch(snapshotUrl, { headers })).status, 503)
    await save({ ...generation, quota: { ...generation.quota, agents: generation.quota.agents.slice(1) } })
    assert.equal((await fetch(snapshotUrl, { headers })).status, 503)
    await save({ ...generation, quota: { ...generation.quota, agents: generation.quota.agents.map((agent, i) => ({ ...agent, stale: !i })) } })
    assert.equal((await fetch(snapshotUrl, { headers })).status, 503)
    await save({ ...generation, usage: { ...generation.usage, agents: generation.usage.agents.map((agent, i) => ({ ...agent, cached: i ? 0 : null })) } })
    assert.equal((await fetch(snapshotUrl, { headers })).status, 503)

    const agy = {
      id: 'antigravity',
      windows: [
        { label: 'Gemini Models · weekly', percent: 0.2, resetsAt: null },
        { label: 'Gemini Models · Five Hour', percent: 0, resetsAt: '2026-11-20T05:00:00.000Z' },
        { label: 'Claude and GPT models · Weekly', percent: 1, resetsAt: null },
      ],
    }
    const opencode = { id: 'opencode', windows: [{ label: '5-hour', percent: 0, resetsAt: null }, { label: 'Weekly', percent: 0.49, resetsAt: null }, { label: 'Monthly', percent: 0.24, resetsAt: null }] }
    await save({ ...generation, quota: { ...generation.quota, agents: [...generation.quota.agents, agy, opencode] } })
    const expanded = await fetch(snapshotUrl, { headers })
    assert.equal(expanded.status, 200)
    const expandedBody = await expanded.json()
    assert.deepEqual(expandedBody.quota.agents.find(agent => agent.id === 'antigravity'), { ...agy, stale: false })
    assert.deepEqual(expandedBody.quota.agents.find(agent => agent.id === 'opencode'), { ...opencode, stale: false })
    for (const bad of [{ ...agy, id: 'codex' }, { ...agy, stale: true }]) {
      await save({ ...generation, quota: { ...generation.quota, agents: [...generation.quota.agents, bad, opencode] } })
      assert.equal((await fetch(snapshotUrl, { headers })).status, 503)
    }
    await save({ ...generation, quota: { ...generation.quota, agents: [...generation.quota.agents, { ...agy, windows: [] }, opencode] } })
    const withoutEmpty = await fetch(snapshotUrl, { headers })
    assert.equal(withoutEmpty.status, 200)
    assert.equal((await withoutEmpty.json()).quota.agents.some(agent => agent.id === 'antigravity'), false)
    await save(generation)
    const response = await fetch(url, { headers })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const quota = await response.json()
    assert.deepEqual(quota, {
      version: 1, updatedAt,
      agents: quotaAgents.map((id, i) => ({ id, stale: false, windows: [{ label: 'Weekly', percent: [0.56, 0, 1][i], resetsAt: null }] })),
    })
    const usageResponse = await fetch(usageUrl, { headers })
    assert.equal(usageResponse.status, 200)
    const usage = await usageResponse.json()
    assert.deepEqual(usage, {
      version: 1, updatedAt, day: '2026-11-20',
      agents: agents.map((id, i) => ({ id, tokens: i ? 0 : 500, input: i ? 0 : 400, cached: i ? 0 : 350 })),
      days: Array.from({ length: 7 }, (_, i) => ({ day: `2026-11-${14 + i}`, tokens: i === 6 ? 500 : 0 })),
    })
    const complete = await fetch(snapshotUrl, { headers })
    assert.equal(complete.status, 200)
    assert.deepEqual(await complete.json(), { version: 1, updatedAt, usage, quota })
    await chmod(file, 0o644)
    assert.equal((await fetch(url, { headers })).status, 503)
    await chmod(file, 0o600)
    await writeFile(file, JSON.stringify({ version: 1, quota: null }))
    assert.equal((await fetch(url, { headers })).status, 503)

    const v2 = {
      version: 2,
      updatedAt,
      devices: [
        { id: 'dev-a', name: 'MacBook Pro', online: true, lastSyncAt: updatedAt },
        { id: 'dev-b', name: 'Home Mini', online: true, lastSyncAt: updatedAt },
      ],
      accounts: [
        { id: 'acc-1', provider: 'codex', label: 'Work' },
        { id: 'acc-2', provider: 'codex', label: 'Personal' },
      ],
      usage: {
        updatedAt,
        day: '2026-11-20',
        agents: [
          { id: 'codex', tokens: 1500, input: 1200, cached: 600 },
          { id: 'zcode', tokens: 0, input: 0, cached: 0 },
          { id: 'antigravity', tokens: 0, input: 0, cached: 0 },
          { id: 'opencode', tokens: 0, input: 0, cached: 0 },
        ],
        days: Array.from({ length: 7 }, (_, i) => ({ day: `2026-11-${14 + i}`, tokens: i === 6 ? 1500 : 0 })),
        records: [
          { day: '2026-11-20', deviceId: 'dev-a', accountId: 'acc-1', agent: 'codex', tokens: 1000, input: 800, cached: 400 },
          { day: '2026-11-20', deviceId: 'dev-b', accountId: 'acc-2', agent: 'codex', tokens: 500, input: 400, cached: 200 },
        ],
      },
      quota: {
        updatedAt,
        agents: [
          { id: 'codex', windows: [{ label: 'Weekly', percent: 0.3, resetsAt: null }] },
          { id: 'zcode', windows: [{ label: 'Weekly', percent: 0.1, resetsAt: null }] },
        ],
        entries: [
          { agent: 'codex', accountId: 'acc-1', accountLabel: 'Work', deviceId: 'dev-a', deviceIds: ['dev-b', 'dev-a', 'dev-b'], updatedAt, windows: [{ label: 'Weekly', percent: 0.3, resetsAt: null }] },
          { agent: 'codex', accountId: 'acc-2', accountLabel: 'Personal', deviceId: 'dev-b', updatedAt, windows: [{ label: 'Weekly', percent: 0.8, resetsAt: null }] },
        ],
      },
    }
    await save(v2)
    const filteredRes = await fetch(`${snapshotUrl}?device=dev-b&account=Personal`, { headers })
    assert.equal(filteredRes.status, 200)
    const filtered = await filteredRes.json()
    assert.equal(filtered.version, 2)
    assert.equal(filtered.usage.agents.find(a => a.id === 'codex').tokens, 500)
    assert.equal(filtered.quota.entries.length, 1)
    assert.equal(filtered.quota.entries[0].accountId, 'acc-2')
    const sharedRes = await fetch(`${snapshotUrl}?device=Home%20Mini&account=Work`, { headers })
    const shared = await sharedRes.json()
    assert.deepEqual(shared.quota.entries[0].deviceIds, ['dev-a', 'dev-b'])
    assert.equal(shared.quota.agents.find(a => a.id === 'codex').windows[0].percent, 0.3)
  } finally {
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})

test('serves legacy three-agent snapshots unchanged while the Mac app is updated', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codeburn-quota-legacy-'))
  const file = join(dir, 'snapshot.json')
  const key = randomBytes(32).toString('hex')
  const server = quotaServer(key, file).listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}/codeburn-snapshot`
    const headers = { Authorization: `Bearer ${key}` }
    const updatedAt = '2026-11-20T01:00:00.000Z'
    const legacy = {
      version: 2, updatedAt,
      devices: [{ id: 'dev-a', name: 'Mac', online: true, lastSyncAt: updatedAt }],
      accounts: [{ id: 'codex-a', provider: 'codex', label: 'Codex' }],
      usage: {
        updatedAt, day: '2026-11-20',
        agents: [
          { id: 'codex', tokens: 500, input: 400, cached: 350 },
          { id: 'zcode', tokens: 0, input: 0, cached: 0 },
          { id: 'antigravity', tokens: 0, input: 0, cached: 0 },
          { id: 'opencode', tokens: 900, input: 800, cached: 700 },
        ],
        days: Array.from({ length: 7 }, (_, i) => ({ day: `2026-11-${14 + i}`, tokens: i === 6 ? 1400 : 0 })),
        records: [
          { day: '2026-11-20', deviceId: 'dev-a', accountId: 'codex-a', agent: 'codex', tokens: 500, input: 400, cached: 350 },
          { day: '2026-11-20', deviceId: 'dev-a', accountId: 'opencode-a', agent: 'opencode', tokens: 900, input: 800, cached: 700 },
        ],
      },
      quota: {
        updatedAt,
        agents: [
          { id: 'codex', windows: [{ label: 'Weekly', percent: 0.3, resetsAt: null }] },
          { id: 'zcode', windows: [{ label: 'Weekly', percent: 0.1, resetsAt: null }] },
          { id: 'opencode', windows: [{ label: 'Weekly', percent: 0.5, resetsAt: null }, { label: '5-hour', percent: 0, resetsAt: null }, { label: 'Monthly', percent: 0.25, resetsAt: null }] },
        ],
        entries: [
          { agent: 'codex', accountId: 'codex-a', accountLabel: 'Codex', deviceId: 'dev-a', updatedAt, windows: [{ label: 'Weekly', percent: 0.3, resetsAt: null }] },
          { agent: 'opencode', accountId: 'opencode-a', accountLabel: 'Go', deviceId: 'dev-a', updatedAt, windows: [{ label: 'Weekly', percent: 0.5, resetsAt: null }, { label: '5-hour', percent: 0, resetsAt: null }, { label: 'Monthly', percent: 0.25, resetsAt: null }] },
        ],
      },
    }
    await writeFile(file, JSON.stringify(legacy), { mode: 0o600 })
    const response = await fetch(url, { headers })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(body.usage.agents.map(agent => agent.id), ['codex', 'zcode', 'antigravity'])
    assert.deepEqual(body.quota.agents.map(agent => agent.id), ['codex', 'zcode'])
    assert.equal(body.usage.days.at(-1).tokens, 500)
    assert(body.quota.entries.every(entry => entry.agent !== 'opencode'))
    const current = await fetch(url + '?v=2', { headers })
    assert.equal(current.status, 200)
    const modern = await current.json()
    assert.deepEqual(modern.usage.agents.map(agent => agent.id), ['codex', 'zcode', 'antigravity', 'opencode'])
    assert(modern.quota.entries.some(entry => entry.agent === 'opencode'))
  } finally {
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})

test('omits unsubscribed v2 quota agents and accepts an empty plan list', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codeburn-quota-empty-'))
  const file = join(dir, 'snapshot.json')
  const key = randomBytes(32).toString('hex')
  const server = quotaServer(key, file).listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}/codeburn-snapshot?v=2`
    const headers = { Authorization: `Bearer ${key}` }
    const updatedAt = '2026-11-20T01:00:00.000Z'
    const base = {
      version: 2, updatedAt,
      devices: [{ id: 'dev-a', name: 'Mac', online: true, lastSyncAt: updatedAt }],
      accounts: [],
      usage: {
        updatedAt, day: '2026-11-20',
        agents: [
          { id: 'codex', tokens: 0, input: 0, cached: 0 },
          { id: 'zcode', tokens: 0, input: 0, cached: 0 },
          { id: 'antigravity', tokens: 0, input: 0, cached: 0 },
          { id: 'opencode', tokens: 0, input: 0, cached: 0 },
        ],
        days: Array.from({ length: 7 }, (_, i) => ({ day: `2026-11-${14 + i}`, tokens: 0 })),
        records: [],
      },
    }
    await writeFile(file, JSON.stringify({ ...base, quota: {
      updatedAt,
      agents: [
        { id: 'codex', windows: [{ label: 'Weekly', percent: 0.2, resetsAt: null }] },
        { id: 'zcode', windows: [], stale: true },
      ],
      entries: [
        { agent: 'codex', accountId: 'codex-a', accountLabel: 'Codex', deviceId: 'dev-a', updatedAt, windows: [{ label: 'Weekly', percent: 0.2, resetsAt: null }] },
      ],
    } }), { mode: 0o600 })
    const partial = await fetch(url, { headers })
    assert.equal(partial.status, 200)
    const partialBody = await partial.json()
    assert.deepEqual(partialBody.quota.agents.map(agent => agent.id), ['codex'])
    assert.deepEqual(partialBody.quota.entries.map(entry => entry.agent), ['codex'])

    await writeFile(file, JSON.stringify({ ...base, quota: { updatedAt, agents: [], entries: [] } }), { mode: 0o600 })
    const none = await fetch(url, { headers })
    assert.equal(none.status, 200)
    const noneBody = await none.json()
    assert.deepEqual(noneBody.quota.agents, [])
    assert.deepEqual(noneBody.quota.entries, [])
  } finally {
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})


test('projects Hermes for v3 clients while v2 and legacy clients keep four and three agents', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codeburn-quota-hermes-'))
  const file = join(dir, 'snapshot.json')
  const key = randomBytes(32).toString('hex')
  const server = quotaServer(key, file).listen(0, '127.0.0.1')
  try {
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}`
    const url = base + '/codeburn-snapshot'
    const updatedAt = '2026-11-20T01:00:00.000Z'
    const allAgents = ['codex', 'zcode', 'antigravity', 'opencode', 'hermes']
    const snapshot = {
      version: 2, updatedAt,
      devices: [{ id: 'dev-a', name: 'Mac', online: true, lastSyncAt: updatedAt }],
      accounts: [{ id: 'hermes-a', provider: 'hermes', label: 'Hermes Agent' }],
      usage: {
        updatedAt, day: '2026-11-20',
        agents: allAgents.map((id, index) => ({
          id, tokens: [100, 0, 0, 200, 300][index], input: [80, 0, 0, 150, 250][index], cached: 0,
        })),
        days: Array.from({ length: 7 }, (_, i) => ({ day: `2026-11-${14 + i}`, tokens: i === 6 ? 600 : 0 })),
        records: [
          { day: '2026-11-20', deviceId: 'dev-a', accountId: 'codex-a', agent: 'codex', tokens: 100, input: 80, cached: 0 },
          { day: '2026-11-20', deviceId: 'dev-a', accountId: 'opencode-a', agent: 'opencode', tokens: 200, input: 150, cached: 0 },
          { day: '2026-11-20', deviceId: 'dev-a', accountId: 'hermes-a', agent: 'hermes', tokens: 300, input: 250, cached: 0 },
        ],
      },
      quota: {
        updatedAt,
        agents: [
          { id: 'codex', windows: [{ label: 'Weekly', percent: 0.2, resetsAt: null }] },
          { id: 'zcode', windows: [{ label: 'Weekly', percent: 0.1, resetsAt: null }] },
        ],
        entries: [
          { agent: 'codex', accountId: 'codex-a', accountLabel: 'Codex', deviceId: 'dev-a', updatedAt, windows: [{ label: 'Weekly', percent: 0.2, resetsAt: null }] },
        ],
      },
    }
    await writeFile(file, JSON.stringify(snapshot), { mode: 0o600 })
    const auth = { Authorization: `Bearer ${key}` }
    const current = await fetch(url + '?v=3', { headers: { ...auth, 'X-CodeBurn-Widget-Version': '3' } }).then(r => r.json())
    assert.deepEqual(current.usage.agents.map(agent => agent.id), allAgents)
    assert.equal(current.usage.agents.find(agent => agent.id === 'hermes').tokens, 300)
    assert.equal(current.usage.days.at(-1).tokens, 600)
    assert.equal(current.usage.records.some(record => record.agent === 'hermes'), true)
    assert.equal(current.quota.entries.some(entry => entry.agent === 'hermes'), false)

    const previous = await fetch(url + '?v=2', { headers: auth }).then(r => r.json())
    assert.deepEqual(previous.usage.agents.map(agent => agent.id), ['codex', 'zcode', 'antigravity', 'opencode'])
    assert.equal(previous.usage.records.some(record => record.agent === 'hermes'), false)
    assert.equal(previous.usage.days.at(-1).tokens, 300)

    const legacy = await fetch(url, { headers: auth }).then(r => r.json())
    assert.deepEqual(legacy.usage.agents.map(agent => agent.id), ['codex', 'zcode', 'antigravity'])
    assert.equal(legacy.usage.days.at(-1).tokens, 100)
    assert.equal(legacy.usage.records.some(record => record.agent === 'opencode' || record.agent === 'hermes'), false)

    const usage = await fetch(base + '/codeburn-usage?v=2', { headers: auth }).then(r => r.json())
    assert.deepEqual(usage.agents.map(agent => agent.id), ['codex', 'zcode', 'antigravity', 'opencode'])

    // A snapshot written before Hermes support stays readable and is normalized
    // for v3 clients with a zero Hermes row instead of rejecting the refresh.
    const oldAgents = allAgents.slice(0, 4)
    await writeFile(file, JSON.stringify({
      ...snapshot,
      usage: {
        ...snapshot.usage,
        agents: snapshot.usage.agents.slice(0, 4),
        records: snapshot.usage.records.filter(record => record.agent !== 'hermes'),
        days: snapshot.usage.days.map(day => ({ ...day, tokens: day.day === '2026-11-20' ? 300 : 0 })),
      },
    }), { mode: 0o600 })
    const normalized = await fetch(url + '?v=3', { headers: auth }).then(r => r.json())
    assert.deepEqual(normalized.usage.agents.map(agent => agent.id), allAgents)
    assert.equal(normalized.usage.agents.find(agent => agent.id === 'hermes').tokens, 0)
    assert.equal(normalized.usage.days.at(-1).tokens, 300)
    assert.deepEqual(oldAgents, ['codex', 'zcode', 'antigravity', 'opencode'])
  } finally {
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})
