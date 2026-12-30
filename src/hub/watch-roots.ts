import { randomBytes } from 'node:crypto'
import { mkdir, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { getCodeburnCacheDir } from '../cache-dir.js'

/** Manifest the desktop background owner watches to follow provider roots. */
export function hubWatchRootsPath(cacheDir = getCodeburnCacheDir()): string {
  return join(cacheDir, 'mirrors', 'watch-roots.json')
}

/**
 * OpenCode's data directory also holds shell output, snapshots, repos, logs and
 * tool output. Only storage/ (legacy JSON sessions) and the SQLite databases
 * carry session changes, so watch those instead of the whole tree.
 */
export async function narrowProviderWatchRoots(providerName: string, roots: readonly string[]): Promise<string[]> {
  if (providerName === 'hermes') {
    // Hermes reads profile SQLite databases only; its home also holds a large
    // application/tool checkout whose files are not session data. Watch the
    // state database and profiles directory (including paths not yet created,
    // so a new profile is observed) instead of the whole tree.
    const out: string[] = []
    for (const root of roots) {
      out.push(join(root, 'state.db'), join(root, 'profiles'))
    }
    return out
  }
  if (providerName !== 'opencode') return [...roots]
  const out: string[] = []
  for (const root of roots) {
    out.push(join(root, 'storage'))
    let entries: Array<{ isFile(): boolean; name: string }> = []
    try { entries = await readdir(root, { withFileTypes: true, encoding: 'utf8' }) } catch { continue }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.db')) out.push(join(root, entry.name))
    }
  }
  return out
}

/** Same authoritative root list `codeburn doctor` and resident serve watch. */
export async function collectProviderWatchRoots(): Promise<string[]> {
  const { getAllProviders } = await import('../providers/index.js')
  const providers = await getAllProviders()
  const roots = new Set<string>()
  for (const provider of providers) {
    if (!provider.probeRoots) continue
    try {
      const discovered = (await provider.probeRoots()).map(root => root.path).filter(path => typeof path === 'string' && path)
      for (const root of await narrowProviderWatchRoots(provider.name, discovered)) roots.add(root)
    } catch { /* one provider's unknown root must not hide the others */ }
  }
  return [...roots].sort()
}

export async function writeHubWatchRoots(filePath = hubWatchRootsPath()): Promise<void> {
  const roots = await collectProviderWatchRoots()
  const target = filePath
  const tmp = `${target}.${randomBytes(8).toString('hex')}.tmp`
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 })
    await writeFile(tmp, JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), roots }) + '\n', { mode: 0o600 })
    await rename(tmp, target)
  } catch (err) {
    await unlink(tmp).catch(() => {})
    throw err
  }
}
