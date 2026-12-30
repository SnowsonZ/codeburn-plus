import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { isRelevantSessionEvent, readSessionWatchRoots, startSessionRootWatch } from './background-session-watch'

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

describe('background session event filter', () => {
  it('ignores null/directory/shm events and accepts real session files and SQLite WAL/journal writes', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'codeburn-session-filter-'))
    dirs.push(dir)
    const nested = path.join(dir, 'project')
    mkdirSync(nested, { recursive: true })
    const file = path.join(nested, 'session.jsonl')
    writeFileSync(file, '{}\n')
    expect(isRelevantSessionEvent(nested, null, null)).toBe(false)
    expect(isRelevantSessionEvent(nested, '', null)).toBe(false)
    expect(isRelevantSessionEvent(nested, 'project', null)).toBe(false)
    expect(isRelevantSessionEvent(nested, 'session.jsonl', null)).toBe(true)
    expect(isRelevantSessionEvent(nested, 'session.jsonl', null, () => ({ isDirectory: () => false, isFile: () => true }))).toBe(true)
    expect(isRelevantSessionEvent(nested, 'dir.event', null, () => ({ isDirectory: () => true, isFile: () => false }))).toBe(false)
    expect(isRelevantSessionEvent(nested, 'session.db-shm', null)).toBe(false)
    // A transient (missing or empty) WAL carries no rows and is ignored.
    expect(isRelevantSessionEvent(nested, 'session.db-wal', null)).toBe(false)
    writeFileSync(path.join(nested, 'session.db-wal'), '')
    expect(isRelevantSessionEvent(nested, 'session.db-wal', null)).toBe(false)
    writeFileSync(path.join(nested, 'session.db-wal'), 'write-ahead-log')
    expect(isRelevantSessionEvent(nested, 'session.db-wal', null)).toBe(true)
    expect(isRelevantSessionEvent(nested, 'deleted.jsonl', null)).toBe(true)
    expect(isRelevantSessionEvent(nested, 'deleted-dir', null)).toBe(false)
    const names = new Set(['app.db'])
    expect(isRelevantSessionEvent(nested, 'app.db', names)).toBe(true)
    expect(isRelevantSessionEvent(nested, 'app.db-wal', names)).toBe(false)
    writeFileSync(path.join(nested, 'app.db-wal'), 'write-ahead-log')
    expect(isRelevantSessionEvent(nested, 'app.db-wal', names)).toBe(true)
    expect(isRelevantSessionEvent(nested, 'app.db-journal', names)).toBe(true)
    expect(isRelevantSessionEvent(nested, 'app.db-shm', names)).toBe(false)
    expect(isRelevantSessionEvent(nested, 'other.db-wal', names)).toBe(false)
    expect(isRelevantSessionEvent(nested, null, names)).toBe(false)
  })

  it('ignores directory creation in a watched tree but notifies for a real session file', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'codeburn-session-dirs-'))
    dirs.push(dir)
    const sessions = path.join(dir, 'sessions')
    mkdirSync(sessions, { recursive: true })
    let changes = 0
    const watcher = startSessionRootWatch(() => { changes++ })
    try {
      expect(watcher.reload([sessions])).toBe(1)
      await new Promise(resolve => setTimeout(resolve, 50))
      mkdirSync(path.join(sessions, 'project-a'))
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(changes).toBe(0)
      writeFileSync(path.join(sessions, 'project-a', 'real.jsonl'), '{}\n')
      await vi.waitFor(() => expect(changes).toBeGreaterThanOrEqual(1))
    } finally {
      watcher.close()
    }
  })
})
