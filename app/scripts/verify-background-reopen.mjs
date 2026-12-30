// Opt-in macOS LaunchServices regression. Uses an ad hoc signed temporary bundle;
// run `npm --prefix app run build:electron` first. No production app is launched.
import { spawn, execFileSync } from 'node:child_process'
import { copyFile, mkdtemp, mkdir, writeFile, readFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

if (process.platform !== 'darwin') throw new Error('LaunchServices verification requires macOS')
const appDir = dirname(dirname(fileURLToPath(import.meta.url)))
const root = await mkdtemp(join(homedir(), '.codeburn-ls-reopen-'))
const bundle = join(root, 'Fixture.app')
const log = join(root, 'events')
let worker
const domain = `gui/${process.getuid()}`
const label = `local.codeburn.fixture.reopen.${process.pid}`
const service = `${domain}/${label}`
const plist = join(root, 'fixture.plist')
let loaded = false
const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
try {
  execFileSync('/usr/bin/ditto', [join(appDir, 'node_modules/electron/dist/Electron.app'), bundle], { stdio: 'ignore' })
  execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :CFBundleIdentifier local.codeburn.fixture.reopen.${process.pid}`, join(bundle, 'Contents/Info.plist')])
  // Electron derives app.isPackaged from the executable name on macOS.
  // Exercise the production branch, not the dev executable fallback.
  const exe = join(bundle, 'Contents/MacOS/Fixture')
  await rename(join(bundle, 'Contents/MacOS/Electron'), exe)
  execFileSync('/usr/libexec/PlistBuddy', ['-c', 'Set :CFBundleExecutable Fixture', join(bundle, 'Contents/Info.plist')])
  const dir = join(bundle, 'Contents/Resources/app')
  await mkdir(dir, { recursive: true })
  await copyFile(join(appDir, 'dist/electron/background-reopen.js'), join(dir, 'background-reopen.js'))
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'codeburn-reopen-fixture', version: '1.0.0', main: 'main.cjs' }))
  const fixture = `
    const { app, BrowserWindow } = require('electron')
    const { forwardBackgroundActivation, focusOrCreateWindow } = require('./background-reopen.js')
    const fs = require('node:fs'), path = require('node:path')
    const root = ${JSON.stringify(root)}, log = ${JSON.stringify(log)}
    const worker = process.argv.includes('--fixture-worker')
    const mark = s => fs.appendFileSync(log, (worker ? 'worker:' : 'gui:') + process.pid + ':' + s + '\\n')
    mark('parent=' + process.ppid + ',packaged=' + app.isPackaged)
    app.setPath('userData', path.join(root, worker ? 'background-profile' : 'gui-profile'))
    let win
    const create = () => { win = new BrowserWindow({ width: 180, height: 80 }); mark('window'); win.once('show', () => mark('visible')); win.on('focus', () => mark('focused')); win.on('minimize', () => mark('minimized')); win.on('restore', () => mark('restored')); win.on('closed', () => { mark('closed'); win = null }) }
    const focus = () => focusOrCreateWindow(BrowserWindow.getAllWindows(), create)
    if (worker) {
      try { app.setActivationPolicy('accessory') } catch {}
      app.on('activate', () => {
        mark('activate')
        if (process.env.TEST_MODE !== 'baseline') forwardBackgroundActivation(app)
      })
    } else if (!app.requestSingleInstanceLock()) {
      mark('duplicate'); app.quit()
    } else {
      app.on('second-instance', () => { mark('second-instance'); focus() })
      app.on('activate', focus)
      app.on('window-all-closed', () => {})
      app.on('quit', () => mark('quit'))
      const timer = setInterval(() => {
        for (const action of ['minimize', 'close', 'quit']) {
          const file = path.join(root, action)
          if (!fs.existsSync(file)) continue
          fs.unlinkSync(file)
          if (action === 'minimize' && win) win.minimize()
          if (action === 'close' && win) win.close()
          if (action === 'quit') { clearInterval(timer); app.quit() }
        }
      }, 40)
    }
    process.on('SIGTERM', () => app.quit())
    app.whenReady().then(() => {
      if (worker) { app.setActivationPolicy('accessory'); app.dock.hide(); mark('ready') }
      else if (app.hasSingleInstanceLock()) create()
    })
  `
  await writeFile(join(dir, 'main.cjs'), fixture)
  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'ignore' })
  const events = async () => { try { return (await readFile(log, 'utf8')).trim().split('\n') } catch { return [] } }
  const count = (list, suffix) => list.filter(row => row.endsWith(`:${suffix}`)).length
  const waitFor = async predicate => {
    for (let i = 0; i < 600; i++) { const list = await events(); if (predicate(list)) return list; await delay(50) }
    throw new Error(`Timed out waiting for fixture events: ${(await events()).join(', ')}`)
  }
  const open = async () => {
    const child = spawn('/usr/bin/open', [bundle], { stdio: 'ignore' })
    const status = await new Promise(resolve => child.once('close', resolve))
    if (status !== 0) throw new Error(`LaunchServices open failed (${status})`)
  }
  const launchWorker = async mode => {
    // A genuine temporary LaunchAgent with the same process-type as production.
    // Unique label/path and disposable HOME; no production service is touched.
    await writeFile(plist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${xml(exe)}</string><string>--fixture-worker</string></array>
<key>EnvironmentVariables</key><dict><key>HOME</key><string>${xml(root)}</string><key>TEST_MODE</key><string>${mode}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ProcessType</key><string>Background</string>
<key>LimitLoadToSessionType</key><string>Aqua</string>
<key>StandardOutPath</key><string>${xml(join(root, "worker.out"))}</string><key>StandardErrorPath</key><string>${xml(join(root, "worker.err"))}</string></dict></plist>`)
    execFileSync('/bin/launchctl', ['bootstrap', domain, plist], { stdio: 'ignore' })
    loaded = true
    const list = await waitFor(rows => count(rows, 'ready') === 1).catch(async error => {
      console.error(execFileSync('/bin/launchctl', ['print', service], { encoding: 'utf8' }))
      for (const file of ['worker.out', 'worker.err']) try { console.error(file, await readFile(join(root, file), 'utf8')) } catch {}
      throw error
    })
    return { pid: Number(list.find(row => row.endsWith(':ready')).split(':')[1]) }
  }
  const stopWorker = async () => {
    const pid = worker?.pid
    execFileSync('/bin/launchctl', ['bootout', service], { stdio: 'ignore' })
    loaded = false
    worker = undefined
    for (let i = 0; pid && i < 100; i++) {
      try { process.kill(pid, 0) } catch { return }
      await delay(50)
    }
    if (pid) throw new Error('Fixture worker did not stop')
  }
  const appType = pid => {
    const result = execFileSync('/usr/bin/lsappinfo', ['info', '-only', 'applicationType', String(pid)], { encoding: 'utf8' })
    return /\btype="([^"]+)"/.exec(result)?.[1] ?? 'unknown'
  }
  const workerType = (label, allowed = ['UIElement', 'BackgroundOnly']) => {
    const type = appType(worker.pid)
    if (!allowed.includes(type)) throw new Error(`${label}: worker type is ${type}`)
    console.log(`${label}: worker ${type}`)
  }
  const foregroundGui = async () => {
    const row = (await events()).filter(row => /^gui:\d+:window$/.test(row)).at(-1)
    const pid = Number(row?.split(':')[1])
    const type = appType(pid)
    if (type !== 'Foreground') throw new Error(`GUI type is ${type}`)
    const parentRow = (await events()).find(row => row.startsWith(`gui:${pid}:parent=`))
    if (!parentRow?.endsWith('parent=1,packaged=true')) throw new Error(`GUI did not launch independently: ${parentRow}`)
    console.log(`GUI ${type}, independent launchd parent`)
  }

  worker = await launchWorker('baseline')
  await waitFor(list => count(list, 'ready') === 1)
  await delay(1000)
  workerType('startup')
  if (count(await events(), 'window')) throw new Error('Worker unexpectedly opened a window at startup')
  await open()
  await waitFor(list => count(list, 'activate') === 1)
  await delay(300)
  workerType('baseline open', ['Foreground'])
  if (count(await events(), 'window')) throw new Error('Baseline failed to reproduce the missing GUI')
  await stopWorker()
  await writeFile(log, '')

  worker = await launchWorker('fixed')
  await waitFor(list => count(list, 'ready') === 1)
  await delay(1000)
  if (count(await events(), 'window')) throw new Error('Worker unexpectedly opened a GUI')
  await open()
  await waitFor(list => count(list, 'window') === 1)
  await waitFor(list => count(list, 'visible') === 1)
  await delay(650)
  workerType('first open')
  await foregroundGui()
  if (!count(await events(), 'focused')) throw new Error('First open did not focus its window')
  await open()
  await waitFor(list => count(list, 'second-instance') === 1)
  await delay(650)
  workerType('repeated open')
  if (count(await events(), 'window') !== 1) throw new Error('Repeated open created an extra window')
  await Promise.all([open(), open(), open()])
  await delay(900)
  workerType('concurrent open')
  if (count(await events(), 'window') !== 1) throw new Error('Concurrent opens created extra windows')
  await writeFile(join(root, 'minimize'), '')
  await waitFor(list => count(list, 'minimized') === 1)
  await open()
  await waitFor(list => count(list, 'restored') === 1)
  if (count(await events(), 'window') !== 1) throw new Error('Minimized-window reopen created an extra window')
  await writeFile(join(root, 'close'), '')
  await waitFor(list => count(list, 'closed') === 1)
  await open()
  await waitFor(list => count(list, 'window') === 2)
  await waitFor(list => count(list, 'visible') === 2)
  await delay(650)
  workerType('closed-window reopen')
  await foregroundGui()
  await writeFile(join(root, 'quit'), '')
  await waitFor(list => count(list, 'quit') >= 1)
  await delay(300)
  await open()
  await waitFor(list => count(list, 'window') === 3)
  await waitFor(list => count(list, 'visible') === 3)
  await delay(650)
  workerType('after quit and open')
  await foregroundGui()
  await writeFile(join(root, 'quit'), '')
  await waitFor(list => count(list, 'quit') >= 2)
  console.log('PASS: genuine isolated LaunchAgent baseline reproduced; ordinary, concurrent, minimized/closed-window, quit/reopen and focus succeeded')
} finally {
  if (loaded) { try { execFileSync('/bin/launchctl', ['bootout', service], { stdio: 'ignore' }) } catch { /* still run exact fixture cleanup */ } }
  // If a test failed mid-flow, stop only fixture processes whose command still
  // names this unique temporary bundle; never signal a PID based on a stale log alone.
  try {
    for (const row of (await readFile(log, 'utf8')).split('\n')) {
      const match = /^gui:(\d+):window$/.exec(row)
      if (!match) continue
      const pid = Number(match[1])
      const ps = spawn('/bin/ps', ['-o', 'command=', '-p', String(pid)], { stdio: ['ignore', 'pipe', 'ignore'] })
      let command = ''
      ps.stdout.on('data', chunk => { command += chunk })
      await new Promise(resolve => ps.once('close', resolve))
      if (command.trim().startsWith(`${bundle}/Contents/MacOS/Fixture`)) {
        try { process.kill(pid, 'SIGTERM') } catch { /* already gone */ }
      }
    }
  } catch { /* no fixture logs */ }
  await rm(root, { recursive: true, force: true })
}
