import { createHash } from 'node:crypto'
import { readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'

/** Provider roots published by `hub sync`; drives event-based background pushes. */
export function readSessionWatchRoots(manifestPath: string): string[] {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: unknown; roots?: unknown }
    if (parsed?.version !== 1 || !Array.isArray(parsed.roots)) return []
    return parsed.roots.filter((root): root is string => typeof root === 'string' && root.length > 0)
  } catch {
    return []
  }
}

export type WatchRootFingerprint = { fingerprint: string; files: number }

/**
 * Cheap change probe for the safety-net full sync: a deterministic hash of
 * every watched session file's identity (path/dev/ino/size/mtimeMs). Mirrors
 * the watcher's ignore rules (-shm and empty/missing -wal are not changes), so
 * a quiet period can skip a full parse/push. Returns null on any read error so
 * the caller fails safe to a full sync.
 */
export async function fingerprintSessionWatchRoots(roots: readonly string[]): Promise<WatchRootFingerprint | null> {
  const records: string[] = []
  const visited = new Set<string>()
  let files = 0

  const recordFile = async (full: string, info: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs?: number }): Promise<void> => {
    if (path.posix.basename(full.replace(/\\/g, '/')).endsWith('-shm')) return
    const base = path.basename(full)
    if (base.endsWith('-wal') && info.size === 0) return
    records.push(`f\0${full}\0${info.dev}\0${info.ino}\0${info.size}\0${info.mtimeMs}\0${info.ctimeMs ?? ''}`)
    files++
  }

  const walk = async (dir: string): Promise<boolean> => {
    let real: string
    try {
      real = await realpath(dir)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw error
    }
    if (visited.has(real)) return true
    visited.add(real)
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await stat(full)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') continue
        throw error
      }
      if (info.isDirectory()) {
        if (!await walk(full)) return false
      } else if (info.isFile()) {
        await recordFile(full, info)
      }
    }
    return true
  }

  try {
    for (const root of roots) {
      // Matches the watcher: UNC/WSL paths can hang stat/readdir when offline.
      if (root.startsWith('\\\\') || root.startsWith('//')) continue
      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await stat(root)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ENOTDIR') {
          records.push(`m\0${root}`)
          continue
        }
        return null
      }
      if (info.isDirectory()) {
        if (!await walk(root)) return null
      } else if (info.isFile()) {
        await recordFile(root, info)
        // SQLite file roots also watch their WAL/journal siblings.
        for (const suffix of ['-wal', '-journal']) {
          try {
            const side = await stat(root + suffix)
            if (side.isFile()) await recordFile(root + suffix, side)
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (code !== 'ENOENT' && code !== 'ENOTDIR') return null
          }
        }
      }
    }
  } catch {
    return null
  }
  records.sort()
  const hash = createHash('sha256')
  for (const record of records) hash.update(record).update('\0')
  return { fingerprint: hash.digest('hex'), files }
}

type WatchEntry = {
  watcher: FSWatcher
  names: Set<string> | null
}

/**
 * Pure event filter used by the watcher (exported for tests).
 * - null/empty filenames and directory-only events are ignored;
 * - SQLite -shm sidecars are ignored (reads mutate them);
 * - file roots only react to their exact target name, -wal or -journal;
 * - recursive tree roots react to real files and file-like deletions, never dirs.
 */
export function isRelevantSessionEvent(
  root: string,
  filename: string | Buffer | null,
  names: ReadonlySet<string> | null,
  stat: (path: string) => { isDirectory(): boolean; isFile(): boolean; size?: number } = statSync,
): boolean {
  const raw = typeof filename === 'string' ? filename : null
  if (!raw) return false
  const normalized = raw.replace(/\\/g, '/')
  const base = path.posix.basename(normalized)
  if (!base || base.endsWith('-shm')) return false
  const full = path.join(root, raw)
  let info: ReturnType<typeof stat> | null = null
  try {
    info = stat(full)
  } catch { /* deleted/renamed: classify by extension below */ }
  // A non-empty WAL is a real write. A missing or zero-byte WAL is a transient
  // sidecar some tools create and remove (Antigravity's `agy usage` touches its
  // conversation DBs on every quota query), or a leftover from a read-only
  // open; it carries no rows to sync and must not invalidate the session cache.
  if (base.endsWith('-wal')) {
    return !!info && info.isFile() && typeof info.size === 'number' && info.size > 0
  }
  if (names) {
    return names.has(base) || [...names].some(target => base === `${target}-wal` || base === `${target}-journal`)
  }
  if (info) {
    if (info.isDirectory()) return false
    if (info.isFile()) return true
  }
  // A deleted session file (or journal) has an extension; a deleted directory
  // typically does not. Prefer missing an exotic extensionless delete (the
  // periodic full sweep catches it) over firing on dir churn.
  return base.includes('.')
}

export type SessionWatchHandle = {
  /** Refresh watched roots from the manifest-provided list. Returns armed entry count. */
  reload(roots: readonly string[]): number
  healthy(): boolean
  armed(): number
  close(): void
}

/**
 * Watch provider session roots for local writes. macOS fs.watch rides FSEvents
 * for recursive directory trees; file roots (SQLite DBs) watch their parent
 * directory and ignore events for unrelated names and -shm read updates.
 */
export function startSessionRootWatch(onChange: () => void): SessionWatchHandle {
  const entries = new Map<string, WatchEntry>()
  const failures = new Set<string>()
  let closed = false

  const closeEntry = (key: string): void => {
    const entry = entries.get(key)
    if (!entry) return
    entries.delete(key)
    try { entry.watcher.close() } catch { /* already closed */ }
  }

  const addEntry = (key: string, target: string, recursive: boolean, names: Set<string> | null): void => {
    try {
      const entry: WatchEntry = { watcher: null as unknown as FSWatcher, names }
      const watcher = watch(target, { recursive }, (_event, filename) => {
        if (!closed && isRelevantSessionEvent(target, filename, entry.names)) onChange()
      })
      watcher.on('error', () => {
        failures.add(key)
        closeEntry(key)
      })
      entry.watcher = watcher
      entries.set(key, entry)
      watcher.unref?.()
    } catch {
      failures.add(key)
    }
  }

  return {
    reload(roots) {
      if (closed) return 0
      failures.clear()
      const treeRoots: string[] = []
      const fileDirs = new Map<string, Set<string>>()
      for (const root of roots) {
        // UNC/WSL paths can hang stat/watch when a remote host is offline.
        if (root.startsWith('\\\\') || root.startsWith('//')) continue
        let info: ReturnType<typeof statSync>
        try { info = statSync(root) } catch (error) {
          // Absent roots hold no sessions; the periodic full sweep catches a later creation.
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && (error as NodeJS.ErrnoException).code !== 'ENOTDIR') failures.add(`stat:${root}`)
          continue
        }
        if (info.isDirectory()) treeRoots.push(root)
        else {
          const dir = path.dirname(root)
          const names = fileDirs.get(dir) ?? new Set<string>()
          names.add(path.basename(root))
          fileDirs.set(dir, names)
        }
      }
      // Drop nested roots already covered by a recursive parent watcher.
      treeRoots.sort((a, b) => a.length - b.length)
      const minimalTrees: string[] = []
      for (const root of treeRoots) {
        if (minimalTrees.some(parent => root === parent || root.startsWith(parent + path.sep))) continue
        minimalTrees.push(root)
      }
      for (const dir of [...fileDirs.keys()]) {
        if (minimalTrees.some(parent => dir === parent || dir.startsWith(parent + path.sep))) fileDirs.delete(dir)
      }

      const desired = new Map<string, { target: string; recursive: boolean; names: Set<string> | null }>()
      for (const root of minimalTrees) desired.set(`tree:${root}`, { target: root, recursive: true, names: null })
      for (const [dir, names] of fileDirs) desired.set(`files:${dir}`, { target: dir, recursive: false, names })

      for (const key of [...entries.keys()]) if (!desired.has(key)) closeEntry(key)
      for (const [key, spec] of desired) {
        const existing = entries.get(key)
        if (existing) {
          existing.names = spec.names
          continue
        }
        addEntry(key, spec.target, spec.recursive, spec.names)
      }
      return entries.size
    },
    healthy: () => !closed && failures.size === 0 && entries.size > 0,
    armed: () => entries.size,
    close() {
      if (closed) return
      closed = true
      for (const key of [...entries.keys()]) closeEntry(key)
    },
  }
}
