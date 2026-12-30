import { readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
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

type WatchEntry = {
  watcher: FSWatcher
  names: Set<string> | null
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
 * directory and ignore events for unrelated names. SQLite `-shm` sidecars are
 * ignored because reads update them and would self-trigger a sync loop.
 */
export function startSessionRootWatch(onChange: () => void): SessionWatchHandle {
  const entries = new Map<string, WatchEntry>()
  const failures = new Set<string>()
  let closed = false

  const relevantName = (name: string | Buffer | null, names: Set<string> | null): boolean => {
    const text = typeof name === 'string' ? name : null
    // Unknown filenames must be treated as relevant; a false positive costs a
    // debounced check, while a false negative would delay a real change.
    if (text === null) return true
    if (text.endsWith('-shm')) return false
    if (names === null) return true
    return names.has(text) || [...names].some(target => text === `${target}-wal` || text === `${target}-journal`)
  }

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
        if (!closed && relevantName(filename, entry.names)) onChange()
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
