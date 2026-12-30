#!/usr/bin/env node
// Reproducible synthetic benchmark for resident `hub sync`.
//
// Creates a disposable HOME + cache fixture (Codex rollouts including Orca
// mirrors, Claude transcripts, local mock Hub) and runs fresh syncOnce child
// processes against a chosen source tree. Compare a baseline worktree and an
// optimized worktree with:
//
//   node scripts/perf/hub-sync-bench.mjs --repo /path/to/baseline --runs 3
//   node scripts/perf/hub-sync-bench.mjs --repo /path/to/optimized --runs 3
//
// Every run uses the same synthetic fixture shape and never touches the real
// HOME, its cache, or the network (only 127.0.0.1).
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

function arg(name, fallback) {
  const index = process.argv.indexOf(name)
  return index !== -1 && process.argv[index + 1] ? process.argv[index + 1] : fallback
}
const repo = path.resolve(arg('--repo', process.cwd()))
const runs = Number(arg('--runs', '3'))
const remoteOnly = process.argv.includes('--remote-only')
const keep = process.argv.includes('--keep')
const root = mkdtempSync(path.join(tmpdir(), 'codeburn-hub-sync-bench-'))
const home = path.join(root, 'home')
const cache = path.join(root, 'cache')

function write(rel, text) {
  const target = path.join(home, rel)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, text)
}

function setupFixture() {
  const now = Date.now()
  const iso = offsetMin => new Date(now - offsetMin * 60_000).toISOString()
  const minutes = offset => iso(offset)
  const day = d => {
    const date = new Date(now - d * 86_400_000)
    return [String(date.getUTCFullYear()), String(date.getUTCMonth() + 1).padStart(2, '0'), String(date.getUTCDate()).padStart(2, '0')]
  }
  const codexLine = (type, payload, ts) => JSON.stringify({ type, timestamp: ts, payload })
  const writeCodex = (base, [y, m, d], name, threadId, offset) => {
    const dir = path.join(base, 'sessions', y, m, d)
    mkdirSync(dir, { recursive: true })
    const usage = { input_tokens: 800, cached_input_tokens: 200, output_tokens: 120, reasoning_output_tokens: 10, total_tokens: 920 }
    const lines = [
      codexLine('session_meta', { id: threadId, session_id: threadId, cwd: '/tmp/bench-project', model_provider: 'openai' }, minutes(offset + 5)),
      codexLine('event_msg', { type: 'token_count', info: { model: 'gpt-5.1-codex', last_token_usage: usage, total_token_usage: usage } }, minutes(offset)),
    ]
    const file = path.join(dir, name)
    writeFileSync(file, lines.join('\n') + '\n')
    return file
  }
  const codexRoot = path.join(home, '.codex')
  const orcaRoot = path.join(home, 'Library', 'Application Support', 'orca', 'codex-runtime-home', 'home')
  for (let i = 0; i < 320; i++) {
    const d = day(i % 6)
    const id = `019a0000-1111-7000-8000-${String(i).padStart(12, '0')}`
    writeCodex(codexRoot, d, `rollout-${d.join('-')}T00-00-00-${id}.jsonl`, id, (i % 6) * 1_440 + (i % 60))
  }
  for (let i = 0; i < 60; i++) {
    const d = day(i % 4)
    const id = `019b0000-2222-7000-8000-${String(i).padStart(12, '0')}`
    writeCodex(orcaRoot, d, `rollout-${d.join('-')}T01-00-00-${id}.jsonl`, id, (i % 4) * 1_440 + (i % 45))
  }
  // Claude transcripts across a few projects.
  const model = 'claude-sonnet-4-5'
  for (let p = 0; p < 12; p++) {
    const projectDir = path.join(home, '.claude', 'projects', `bench-project-${p}`)
    mkdirSync(projectDir, { recursive: true })
    for (let s = 0; s < 8; s++) {
      const offset = (s % 8) * 180 + p
      const ts = minutes(offset)
      const sessionId = `claude-${p}-${s}`
      const lines = [
        JSON.stringify({ type: 'user', timestamp: minutes(offset + 4), sessionId, cwd: `/tmp/bench-project-${p}`, message: { role: 'user', content: 'fix the parser' } }),
        JSON.stringify({
          type: 'assistant', timestamp: ts, sessionId,
          message: {
            role: 'assistant', model,
            content: [{ type: 'text', text: 'done' }],
            usage: { input_tokens: 1200, output_tokens: 140, cache_creation_input_tokens: 0, cache_read_input_tokens: 800 },
          },
        }),
      ]
      writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), lines.join('\n') + '\n')
    }
  }
  mkdirSync(path.join(home, '.config', 'codeburn'), { recursive: true })
  mkdirSync(cache, { recursive: true })
}

async function startMockHub() {
  const stats = { capabilities: 0, push: 0, pushBytes: 0, pull: 0 }
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname
      if (pathname === '/api/v1/sync/capabilities') {
        stats.capabilities++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ dailyHermesMerge: true, callAccounts: true }))
      } else if (pathname === '/api/v1/sync/push') {
        stats.push++
        stats.pushBytes += body.length
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true, batchCursorVersion: 1 }))
      } else if (pathname === '/api/v1/sync/pull') {
        stats.pull++
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ bundles: [], devices: [], cursors: {} }))
      } else {
        res.writeHead(404)
        res.end('{}')
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { url: `http://127.0.0.1:${port}`, stats, close: () => new Promise(resolve => server.close(resolve)) }
}

async function main() {
  setupFixture()
  const hub = await startMockHub()
  const configPath = path.join(home, '.config', 'codeburn', 'config.json')
  writeFileSync(configPath, JSON.stringify({
    deviceName: 'bench-mac',
    hubs: [{ id: 'hub', name: 'bench', url: hub.url }],
  }))
  writeFileSync(path.join(home, '.config', 'codeburn', 'hub-auth.json'), JSON.stringify({
    version: 1,
    tokens: { hub: { hubId: 'hub', url: hub.url, deviceId: 'benchdev', syncToken: 'bench-token', updatedAt: new Date().toISOString() } },
  }))
  const resolvedRepo = existsSync(path.join(repo, 'src', 'hub', 'client.ts'))
  if (!resolvedRepo) throw new Error(`src/hub/client.ts not found under ${repo}`)
  const childPath = path.join(root, 'child.mjs')
  writeFileSync(childPath, `
    import { readFileSync } from 'node:fs'
    import { join } from 'node:path'
    const { syncOnce } = await import(process.env.BENCH_REPO + '/src/hub/client.ts')
    const { loadPricing } = await import(process.env.BENCH_REPO + '/src/models.ts')
    const config = JSON.parse(readFileSync(join(process.env.HOME, '.config', 'codeburn', 'config.json'), 'utf8'))
    const authStore = JSON.parse(readFileSync(join(process.env.HOME, '.config', 'codeburn', 'hub-auth.json'), 'utf8'))
    await loadPricing({ allowNetwork: false })
    const t0 = performance.now()
    const result = await syncOnce({
      config, authStore, includeQuota: false,
      ...(process.env.BENCH_REMOTE_ONLY === '1' ? { remoteOnly: true } : {}),
    })
    const wallMs = performance.now() - t0
    const ru = process.resourceUsage()
    process.stdout.write(JSON.stringify({ result, timing: {
      wallMs: Math.round(wallMs), userMs: Math.round(ru.userCPUTime / 1000), systemMs: Math.round(ru.systemCPUTime / 1000),
      maxRssMB: Math.round(ru.maxRSS / 1024),
    } }))
  `)
  const results = []
  try {
    for (let i = 0; i < runs; i++) {
      const before = { ...hub.stats }
      const proc = await new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', childPath], {
          cwd: repo,
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            CODEBURN_CACHE_DIR: cache,
            CODEBURN_PRICING_SNAPSHOT_ONLY: '1',
            CODEBURN_FX_NO_FETCH: '1',
            BENCH_REPO: repo,
            BENCH_REMOTE_ONLY: remoteOnly ? '1' : '0',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = '', stderr = ''
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('child timed out')) }, 180_000)
        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')
        child.stdout.on('data', chunk => { stdout += chunk })
        child.stderr.on('data', chunk => { stderr += chunk })
        child.on('error', error => { clearTimeout(timer); reject(error) })
        child.on('close', code => { clearTimeout(timer); resolve({ status: code, stdout, stderr }) })
      })
      if (proc.status !== 0) throw new Error(`child failed (${proc.status}): ${proc.stderr.slice(-2000)}`)
      const child = JSON.parse(proc.stdout)
      results.push({
        run: i + 1,
        wallMs: child.timing.wallMs,
        userMs: child.timing.userMs,
        systemMs: child.timing.systemMs,
        maxRssMB: child.timing.maxRssMB,
        pushRequests: hub.stats.push - before.push,
        pushBytes: hub.stats.pushBytes - before.pushBytes,
        pushedSessions: child.result.pushedSessions ?? 0,
        pushedYield: child.result.pushedYield ?? 0,
        pushedQuota: child.result.pushedQuota ?? 0,
        pulledBundles: child.result.pulledBundles ?? 0,
        ok: child.result.ok,
      })
    }
  } finally {
    await hub.close()
    if (!keep) rmSync(root, { recursive: true, force: true })
  }
  const summary = {
    repo,
    mode: remoteOnly ? 'remote-only' : 'full',
    runs: results,
    steady: results.slice(1),
    note: 'Synthetic fixture; includeQuota=false. Runs are fresh CLI processes over a shared cache.',
  }
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
