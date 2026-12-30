import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readSessionWatchRoots, startSessionRootWatch } from './background-session-watch'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

describe('background session root watcher', () => {
  it('reads manifest roots, watches session trees and file roots, and ignores SQLite shm reads', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'codeburn-session-watch-'))
    dirs.push(dir)
    const sessions = path.join(dir, 'sessions')
    const dbDir = path.join(dir, 'db')
    mkdirSync(sessions, { recursive: true })
    mkdirSync(dbDir, { recursive: true })
    const dbFile = path.join(dbDir, 'app.db')
    writeFileSync(dbFile, 'db')
    const manifest = path.join(dir, 'watch-roots.json')
    writeFileSync(manifest, JSON.stringify({ version: 1, roots: [sessions, dbFile] }))

    let changes = 0
    const watcher = startSessionRootWatch(() => { changes++ })
    try {
      expect(readSessionWatchRoots(manifest)).toEqual([sessions, dbFile])
      expect(watcher.reload(readSessionWatchRoots(manifest))).toBe(2)
      expect(watcher.healthy()).toBe(true)
      // FSEvents streams become live shortly after watch(); avoid racing registration.
      await new Promise(resolve => setTimeout(resolve, 50))

      writeFileSync(path.join(sessions, 'a.jsonl'), '{}\n')
      await vi.waitFor(() => expect(changes).toBeGreaterThanOrEqual(1))
      // Let every FSEvents report from the first write settle before measuring.
      await new Promise(resolve => setTimeout(resolve, 150))

      const beforeShm = changes
      writeFileSync(path.join(dbDir, 'app.db-shm'), 'read-index')
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(changes).toBe(beforeShm)

      writeFileSync(path.join(dbDir, 'app.db-wal'), 'write-ahead-log')
      await vi.waitFor(() => expect(changes).toBeGreaterThan(beforeShm))
    } finally {
      watcher.close()
    }
    expect(watcher.healthy()).toBe(false)
  })

  it('returns an empty root list for a missing or malformed manifest', () => {
    expect(readSessionWatchRoots('/definitely/missing/watch-roots.json')).toEqual([])
  })
})
