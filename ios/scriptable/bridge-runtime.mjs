import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')
export async function stageBridge(dir, state) {
  const releaseRoot = join(state, 'bridge-releases')
  await mkdir(releaseRoot, { recursive: true, mode: 0o700 })
  const rootInfo = await lstat(releaseRoot)
  if (!rootInfo.isDirectory() || rootInfo.uid !== process.getuid() || (rootInfo.mode & 0o077)) throw new Error('Unsafe bridge release directory')
  const src = join(dir, '../../mac/Widgets/Vinyl')
  const names = (await readdir(src)).filter(n => /^(light|dark|walnut)-\d{1,2}\.png$/.test(n)).sort()
  if (!names.length) throw new Error('Missing bridge vinyl assets')
  const bridge = await readFile(join(dir, 'quota-bridge.mjs'))
  const files = [['ios/scriptable/quota-bridge.mjs', bridge]]
  for (const n of names) files.push(['mac/Widgets/Vinyl/' + n, await readFile(join(src, n))])
  const id = hash(JSON.stringify(files.map(([name, bytes]) => [name, hash(bytes)]))).slice(0, 20)
  const release = join(releaseRoot, id)
  const temp = await mkdtemp(join(releaseRoot, '.stage-'))
  try {
    for (const [name, bytes] of files) {
      const file = join(temp, name)
      await mkdir(dirname(file), { recursive: true, mode: 0o700 })
      await writeFile(file, bytes, { mode: 0o600 })
    }
    try { await rename(temp, release) } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error
      const info = await lstat(release)
      if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error('Unsafe existing bridge release')
      for (const [name, bytes] of files) {
        const f = join(release, name)
        if (!(await lstat(f)).isFile() || hash(await readFile(f)) !== hash(bytes)) throw new Error('Existing bridge release failed integrity verification')
      }
    }
    return join(release, 'ios/scriptable/quota-bridge.mjs')
  } finally { await rm(temp, { recursive: true, force: true }) }
}

export function resolveBridgeNode() {
  const explicit = process.env.CODEBURN_WIDGET_NODE
  const candidates = explicit ? [explicit] : ['/opt/homebrew/bin/node', '/usr/local/bin/node', process.execPath]
  for (const path of candidates) {
    if (!path.startsWith('/') || path.includes('/Cellar/')) continue
    const result = spawnSync(path, ['--version'], { encoding: 'utf8', timeout: 3000 })
    if (result.status === 0 && /^v(2[2-9]|[3-9]\d)\./.test(result.stdout.trim())) return path
  }
  throw new Error('A stable absolute Node >=22 path is required (CODEBURN_WIDGET_NODE)')
}

export async function replaceBridge({ stop, write, bootstrap, ready, restore }) {
  // Do not touch the previous configuration until its job has stopped.
  await stop()
  try {
    await write()
    await bootstrap()
    await ready()
  } catch (error) {
    try { await stop(); await restore() }
    catch (rollback) { throw new AggregateError([error, rollback], 'Bridge installation and rollback failed; restore the previous LaunchAgent') }
    throw error
  }
}

export async function installLocalBridge({ dir, state, keyFile, accessKey, plist, domain, label }) {
  const bridge = await stageBridge(dir, state)
  const strings = [resolveBridgeNode(), bridge, keyFile]
  const xmlString = value => '<string>' + value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') + '</string>'
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key>${xmlString(label)}
<key>ProgramArguments</key><array>${strings.map(xmlString).join('')}</array>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>
`
  const service = `${domain}/${label}`
  const loaded = () => spawnSync('/bin/launchctl', ['print', service], { stdio: 'ignore' }).status === 0
  const ctl = args => execFileSync('/bin/launchctl', args, { stdio: 'ignore' })
  const waitGone = async () => {
    for (let i = 0; i < 80; i++) { if (!loaded()) return; await delay(100) }
    throw new Error('Previous quota bridge still unloading')
  }
  const stop = async () => { if (loaded()) { ctl(['bootout', service]); await waitGone() } }
  const ready = async () => {
    for (let i = 0; i < 40; i++) {
      try {
        if (loaded()) {
          const base = 'http://127.0.0.1:37461'
          const a = await fetch(base + '/codeburn-quota', { signal: AbortSignal.timeout(500) })
          const b = await fetch(base + '/codeburn-vinyl/light-18.png', { headers: { Authorization: 'Bearer ' + accessKey }, signal: AbortSignal.timeout(500) })
          if (a.status === 401 && b.status === 200 && b.headers.get('content-type') === 'image/png') return
        }
      } catch {}
      await delay(150)
    }
    throw new Error('Quota bridge readiness check failed')
  }
  await mkdir(dirname(plist), { recursive: true, mode: 0o700 })
  let prior
  try { if (!(await lstat(plist)).isFile()) throw new Error('Unsafe LaunchAgent target'); prior = await readFile(plist) } catch (error) { if (error.code !== 'ENOENT') throw error }
  const wasLoaded = loaded()
  const atomic = async bytes => {
    const temp = plist + '.stage-' + randomBytes(8).toString('hex')
    try { await writeFile(temp, bytes, { mode: 0o600, flag: 'wx' }); await rename(temp, plist) }
    finally { await rm(temp, { force: true }) }
  }
  await replaceBridge({
    stop, ready,
    write: () => atomic(xml),
    bootstrap: () => ctl(['bootstrap', domain, plist]),
    restore: async () => {
      if (prior) { await atomic(prior); if (wasLoaded) { ctl(['bootstrap', domain, plist]); await ready() } }
      else await rm(plist, { force: true })
    },
  })
  return bridge
}
