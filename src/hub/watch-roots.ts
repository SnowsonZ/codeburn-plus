import { randomBytes } from 'node:crypto'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { getCodeburnCacheDir } from '../cache-dir.js'

/** Manifest the desktop background owner watches to follow provider roots. */
export function hubWatchRootsPath(cacheDir = getCodeburnCacheDir()): string {
  return join(cacheDir, 'mirrors', 'watch-roots.json')
}

/** Same authoritative root list `codeburn doctor` and resident serve watch. */
export async function collectProviderWatchRoots(): Promise<string[]> {
  const { getAllProviders } = await import('../providers/index.js')
  const providers = await getAllProviders()
  const roots = new Set<string>()
  for (const provider of providers) {
    if (!provider.probeRoots) continue
    try {
      for (const root of await provider.probeRoots()) {
        if (typeof root.path === 'string' && root.path) roots.add(root.path)
      }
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
