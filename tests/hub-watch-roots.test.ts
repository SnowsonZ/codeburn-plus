import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'

import { narrowProviderWatchRoots } from '../src/hub/watch-roots.js'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length) await rm(dirs.pop()!, { recursive: true, force: true })
})

it('narrows OpenCode watch roots to session storage and SQLite databases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codeburn-watch-roots-'))
  dirs.push(dir)
  for (const sub of ['storage/session', 'shell', 'snapshot', 'repos', 'log', 'tool-output']) {
    await mkdir(join(dir, sub), { recursive: true })
  }
  await writeFile(join(dir, 'opencode.db'), 'db')
  await writeFile(join(dir, 'opencode.db-wal'), 'wal')
  await writeFile(join(dir, 'auth.json'), '{}')
  const roots = await narrowProviderWatchRoots('opencode', [dir])
  expect(roots).toContain(join(dir, 'storage'))
  expect(roots).toContain(join(dir, 'opencode.db'))
  expect(roots.some(root => /\/(shell|snapshot|repos|log|tool-output)(\/|$)/.test(root))).toBe(false)
  expect(roots.some(root => root.endsWith('.db-wal') || root.endsWith('auth.json'))).toBe(false)
})

it('narrows Hermes watch roots to its live state databases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'codeburn-hermes-watch-roots-'))
  dirs.push(dir)
  await mkdir(join(dir, 'profiles', 'work'), { recursive: true })
  await mkdir(join(dir, 'hermes-agent'), { recursive: true })
  await writeFile(join(dir, 'state.db'), 'db')
  await writeFile(join(dir, 'profiles', 'work', 'state.db'), 'db')
  await writeFile(join(dir, 'hermes-agent', 'huge-checkout.ts'), 'ignored')
  expect(await narrowProviderWatchRoots('hermes', [dir])).toEqual([
    join(dir, 'state.db'),
    join(dir, 'profiles'),
  ])
})

it('leaves other providers watch roots unchanged', async () => {
  expect(await narrowProviderWatchRoots('codex', ['/tmp/a', '/tmp/b'])).toEqual(['/tmp/a', '/tmp/b'])
})
