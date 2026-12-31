import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { stageBridge, resolveBridgeNode } from './bridge-runtime.mjs'
test('immutable private bridge release works independently of source tree on ephemeral port', async () => {
 const root = await mkdtemp(join(tmpdir(), 'codeburn-bridge-runtime-'))
 const dir = dirname(fileURLToPath(import.meta.url))
 let server
 try {
  const file = await stageBridge(dir, root)
  assert.equal(await stageBridge(dir, root), file)
  assert.deepEqual(await readFile(file), await readFile(join(dir, 'quota-bridge.mjs')))
  const { quotaServer } = await import(pathToFileURL(file))
  const key = randomBytes(32).toString('hex')
  server = quotaServer(key, join(root, 'missing.json')).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = 'http://127.0.0.1:' + server.address().port
  assert.equal((await fetch(base + '/codeburn-quota')).status, 401)
  assert.equal((await fetch(base + '/codeburn-vinyl/light-18.png', {headers:{Authorization:'Bearer '+key}})).status, 200)
  assert.equal((await fetch(base + '/codeburn-quota', {headers:{Authorization:'Bearer '+key}})).status, 503)
  const node = resolveBridgeNode()
  assert.ok(!node.includes('/Cellar/'))
 } finally { if (server) await new Promise(r => server.close(r)); await rm(root, {recursive:true,force:true}) }
})

test('failed staged boot or readiness restores the previous service; initial stop failure never writes', async () => {
 const { replaceBridge } = await import('./bridge-runtime.mjs')
 for (const failure of ['stop', 'write', 'bootstrap', 'ready']) {
  const seen = []
  let failed = false
  const op = name => async () => {
   seen.push(name)
   if (name === failure && !failed) { failed = true; throw new Error(name) }
  }
  await assert.rejects(replaceBridge({stop:op('stop'),write:op('write'),bootstrap:op('bootstrap'),ready:op('ready'),restore:op('restore')}), new RegExp(failure))
  if (failure === 'stop') assert.deepEqual(seen, ['stop'])
  else assert.deepEqual(seen.slice(-2), ['stop','restore'])
 }
})
