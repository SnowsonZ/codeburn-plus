import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'

const run = promisify(execFile)

it('runs without a GUI, retries offline sync, refreshes quotas and writes remote v2 usage', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'codeburn-background-work-'))
  try {
    const container = path.join(home, 'Library', 'Containers', 'local.codeburn.bigmodel.widgets', 'Data')
    const sessions = path.join(home, '.cache', 'codeburn', 'mirrors', 'remote', 'sessions')
    await mkdir(container, { recursive: true })
    await mkdir(sessions, { recursive: true })
    await writeFile(path.join(sessions, '2020-01.json'), '[]')
    const script = `
      const Module = require('node:module'), fs = require('node:fs'), path = require('node:path')
      const original = Module._load; let syncs = 0, quotaReads = 0, codexReads = 0, syncsAtRetry = 0
      const home = process.env.TEST_HOME
      const now = new Date(), day = [now.getFullYear(), now.getMonth()+1, now.getDate()].map(v => String(v).padStart(2,'0')).join('-')
      const window = { label: 'Weekly', percent: 0.3, resetsAt: null }
      const quota = provider => ({ provider, connection:'connected', primary:window, details:[], planLabel:null, footerLines:[] })
      Module._load = function(id, parent, main) {
        if (id === './cli' && parent.filename.endsWith('background-work.ts')) return {
          startHubWhyWorker: () => ({ stop() {}, running: () => true }),
          spawnCli: async args => {
            if (args[0] === '_widget-mirror-today') return { day, records:[{day,deviceId:'remote',accountId:'acct',agent:'codex',tokens:10,input:8,cached:3}] }
            if (args[0] === '_widget-usage') {
              if (++codexReads === 1) return { reports: [{ stale: true, history:{daily:[]} }, ...Array.from({ length: 4 }, () => ({ history:{daily:[]} }))] }
              syncsAtRetry = syncs
              return { reports: Array.from({ length: 5 }, () => ({ history:{daily:[]} })) }
            }
            return { history:{daily:[]} }
          },
          spawnCliAction: async () => { if (++syncs === 1) throw Error('offline'); return {ok:true} },
        }
        if (id === './bridge-handlers' && parent.filename.endsWith('background-work.ts')) return { hasConfiguredHubs: () => true }
        if (id === './quota/widget-refresh' && parent.filename.endsWith('background-work.ts')) return { createWidgetQuotaReader: () => async () => { quotaReads++; return [quota('codex'),quota('zcode')] } }
        if (id === './quota/antigravity-cli' && parent.filename.endsWith('background-work.ts')) return { fetchAntigravityCliQuota: async () => ({connection:'disconnected',details:[]}) }
        if (id === './quota/zcode' && parent.filename.endsWith('background-work.ts')) return { fetchZcodeQuota: async () => ({quota:quota('zcode')}) }
        return original.apply(this, arguments)
      }
      const { startBackgroundWork } = require('./electron/background-work.ts')
      const work = startBackgroundWork({ home, widgetAvailable:true, syncIntervalMs:40, widgetCadenceMs:50, immediateSync:true })
      const file = path.join(home,'Library','Containers','local.codeburn.bigmodel.widgets','Data','Library','Application Support','CodeBurn Widgets','snapshot.json')
      let attempts = 0
      const timer = setInterval(() => {
        let snapshot; try { snapshot=JSON.parse(fs.readFileSync(file,'utf8')) } catch {}
        if (snapshot && syncs >= 2 && quotaReads >= 1) {
          clearInterval(timer); work.stop()
          const remote = snapshot.usage.records.find(r => r.deviceId==='remote' && r.accountId==='acct' && r.tokens===10)
          process.stdout.write(JSON.stringify({version:snapshot.version,remote:!!remote,syncs,quotaReads,syncsAtRetry})); process.exit(0)
        }
        if (++attempts > 250) { clearInterval(timer); work.stop(); process.exit(2) }
      }, 20)
    `
    const result = await run(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: process.cwd(), env: { ...process.env, TEST_HOME: home }, timeout: 10000,
    })
    const resultJson = JSON.parse(result.stdout)
    expect(resultJson).toMatchObject({ version: 2, remote: true })
    expect(resultJson.syncs).toBeGreaterThanOrEqual(2)
    expect(resultJson.syncsAtRetry).toBeGreaterThanOrEqual(2)
    expect(resultJson.quotaReads).toBeGreaterThanOrEqual(1)
  } finally { await rm(home, { recursive: true, force: true }) }
}, 15000)

it('does not defer an urgent flush behind a foreground query in another process', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'codeburn-urgent-'))
  const { createForegroundActivity } = await import('./foreground-activity')
  const foreground = createForegroundActivity(home)
  const end = foreground.begin()
  try {
    const script = `
      const Module = require('node:module'), original = Module._load; let calls = []
      Module._load = function(id, parent, main) {
        if (id === './cli' && parent.filename.endsWith('background-work.ts')) return {
          startHubWhyWorker: () => null, spawnCli: async () => ({}),
          spawnCliAction: async args => { calls.push(args); return {ok:true} },
        }
        if (id === './bridge-handlers' && parent.filename.endsWith('background-work.ts')) return { hasConfiguredHubs: () => false }
        if (id === './quota/antigravity-cli' && parent.filename.endsWith('background-work.ts')) return { fetchAntigravityCliQuota: async () => ({connection:'disconnected',details:[]}) }
        if (id === './quota/zcode' && parent.filename.endsWith('background-work.ts')) return { fetchZcodeQuota: async () => ({quota:{connection:'disconnected',details:[]}}) }
        return original.apply(this, arguments)
      }
      const { startBackgroundWork } = require('./electron/background-work.ts')
      const work = startBackgroundWork({home:process.env.TEST_HOME, stateDir:process.env.TEST_HOME, widgetAvailable:false, immediateSync:true})
      setTimeout(async () => { await work.flush(); work.stop(); process.stdout.write(JSON.stringify(calls)); }, 100)
    `
    const { stdout } = await run(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: process.cwd(), env: { ...process.env, TEST_HOME: home }, timeout: 5000,
    })
    expect(JSON.parse(stdout)).toEqual([['hub', 'sync', '--urgent', '--format', 'json']])
  } finally { end(); foreground.stop(); await rm(home, { recursive: true, force: true }) }
}, 8000)


it('skips the safety full when watch roots are unchanged and escalates on change or unhealthy watcher', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'codeburn-background-safety-'))
  try {
    const script = `
      const Module = require('node:module'), original = Module._load; const calls = []
      let currentFp = 'fp1', healthy = true
      const fingerprint = async () => ({ fingerprint: currentFp, files: 1 })
      Module._load = function(id, parent, main) {
        if (parent.filename.endsWith('background-work.ts') && id === './background-session-watch') return {
          readSessionWatchRoots: () => [process.env.TEST_HOME],
          startSessionRootWatch: () => ({ reload: () => 1, healthy: () => healthy, armed: () => 1, close() {} }),
          fingerprintSessionWatchRoots: fingerprint,
        }
        if (id === './cli' && parent.filename.endsWith('background-work.ts')) return {
          startHubWhyWorker: () => null,
          spawnCli: async () => ({}),
          spawnCliAction: async args => { calls.push(args); return { ok: true, stdout: '{}', stderr: '', code: 0 } },
        }
        if (id === './bridge-handlers' && parent.filename.endsWith('background-work.ts')) return { hasConfiguredHubs: () => true }
        if (id === './quota/antigravity-cli' && parent.filename.endsWith('background-work.ts')) return { fetchAntigravityCliQuota: async () => ({ connection: 'disconnected', details: [] }) }
        if (id === './quota/zcode' && parent.filename.endsWith('background-work.ts')) return { fetchZcodeQuota: async () => ({ quota: { connection: 'disconnected', details: [] } }) }
        return original.apply(this, arguments)
      }
      const { startBackgroundWork, DEFAULT_FULL_SYNC_MAX_AGE_MS } = require('./electron/background-work.ts')
      const path = require('node:path')
      const work = startBackgroundWork({
        home: process.env.TEST_HOME, widgetAvailable: false, immediateSync: true,
        syncIntervalMs: 50, watchManifestPath: path.join(process.env.TEST_HOME, 'watch-roots.json'),
        changeDebounceMs: 10, minFullSyncGapMs: 0, fullSyncMaxAgeMs: 180,
      })
      const full = () => calls.filter(a => a[0] === 'hub' && a[1] === 'sync' && !a.includes('--remote-only'))
      const remote = () => calls.filter(a => a.includes('--remote-only'))
      let quietFull = -1
      const started = Date.now()
      const stage1 = setTimeout(() => {
        quietFull = full().length
        currentFp = 'fp2'
      }, 340)
      const timer = setInterval(() => {
        if (quietFull >= 0 && full().length >= 2 && healthy) {
          healthy = false
        } else if (!healthy && full().length >= 5) {
          clearInterval(timer); clearTimeout(stage1); work.stop()
          process.stdout.write(JSON.stringify({ quietFull, full: full().length, remote: remote().length, defaultMaxAge: DEFAULT_FULL_SYNC_MAX_AGE_MS }))
          process.exit(0)
        }
        if (Date.now() - started > 4000) { clearInterval(timer); clearTimeout(stage1); work.stop(); process.exit(2) }
      }, 10)
    `
    const { stdout } = await run(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: process.cwd(), env: { ...process.env, TEST_HOME: home }, timeout: 10000,
    })
    const parsed = JSON.parse(stdout) as { quietFull: number; full: number; remote: number; defaultMaxAge: number }
    expect(parsed.defaultMaxAge).toBe(15 * 60_000)
    expect(parsed.quietFull).toBe(1)
    expect(parsed.full).toBeGreaterThanOrEqual(5)
    expect(parsed.remote).toBeGreaterThanOrEqual(2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 15000)

it('pushes on local filesystem changes and uses cheap remote-only pulls while quiet', async () => {
  const home = await mkdtemp(path.join(tmpdir(), 'codeburn-background-watch-'))
  try {
    const sessions = path.join(home, 'sessions')
    await mkdir(sessions, { recursive: true })
    const manifest = path.join(home, 'watch-roots.json')
    await writeFile(manifest, JSON.stringify({ version: 1, roots: [sessions] }))
    const script = `
      const Module = require('node:module'), fs = require('node:fs'), path = require('node:path')
      const original = Module._load; const calls = []
      Module._load = function(id, parent, main) {
        if (id === './cli' && parent.filename.endsWith('background-work.ts')) return {
          startHubWhyWorker: () => null,
          spawnCli: async () => ({}),
          spawnCliAction: async args => { calls.push(args); return { ok: true, stdout: '{}', stderr: '', code: 0 } },
        }
        if (id === './bridge-handlers' && parent.filename.endsWith('background-work.ts')) return { hasConfiguredHubs: () => true }
        if (id === './quota/antigravity-cli' && parent.filename.endsWith('background-work.ts')) return { fetchAntigravityCliQuota: async () => ({ connection: 'disconnected', details: [] }) }
        if (id === './quota/zcode' && parent.filename.endsWith('background-work.ts')) return { fetchZcodeQuota: async () => ({ quota: { connection: 'disconnected', details: [] } }) }
        return original.apply(this, arguments)
      }
      const { startBackgroundWork } = require('./electron/background-work.ts')
      const home = process.env.TEST_HOME
      const work = startBackgroundWork({
        home, widgetAvailable: false, immediateSync: true,
        syncIntervalMs: 120, watchManifestPath: path.join(home, 'watch-roots.json'),
        changeDebounceMs: 25, minFullSyncGapMs: 0, fullSyncMaxAgeMs: 600000,
      })
      const full = () => calls.filter(a => a[0] === 'hub' && a[1] === 'sync' && !a.includes('--remote-only'))
      const remote = () => calls.filter(a => a.includes('--remote-only'))
      let stage = 0
      const timer = setInterval(() => {
        if (stage === 0 && full().length >= 1 && remote().length >= 1) {
          stage = 1
          fs.writeFileSync(path.join(home, 'sessions', 'new.jsonl'), '{}')
        } else if (stage === 1 && full().length >= 2) {
          clearInterval(timer); work.stop()
          process.stdout.write(JSON.stringify({ full: full().length, remote: remote().length, fullArgs: full()[1] }))
          process.exit(0)
        }
      }, 20)
      setTimeout(() => { clearInterval(timer); work.stop(); process.exit(2) }, 5000)
    `
    const result = await run(process.execPath, ['--import', 'tsx', '-e', script], {
      cwd: process.cwd(), env: { ...process.env, TEST_HOME: home }, timeout: 10000,
    })
    const parsed = JSON.parse(result.stdout) as { full: number; remote: number; fullArgs: string[] }
    expect(parsed.full).toBeGreaterThanOrEqual(2)
    expect(parsed.remote).toBeGreaterThanOrEqual(1)
    expect(parsed.fullArgs).toEqual(['hub', 'sync', '--format', 'json'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
}, 15000)
