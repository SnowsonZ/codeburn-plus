import { readdir, realpath, stat } from 'fs/promises'
import { homedir } from 'os'
import { join, resolve, sep } from 'path'

async function listDirectories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter(entry => entry.isDirectory() || entry.isSymbolicLink())
      .map(entry => join(dir, entry.name))
      .sort()
  } catch {
    return []
  }
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function dedupePaths(paths: string[]): Promise<string[]> {
  const seen = new Set<string>()
  const result: string[] = []
  for (const path of paths) {
    const resolved = await realpath(path).catch(() => resolve(path))
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (seen.has(key)) continue
    seen.add(key)
    result.push(path)
  }
  return result
}

/**
 * Candidate Orca data roots. Electron's userData is
 * `~/Library/Application Support/orca` on macOS; Linux/WSL use the XDG-style
 * `.local/share/orca` location, and older/local Orca state can live in
 * `~/.orca`. Scanning is directory-driven, so roots that do not exist cost
 * nothing.
 */
export function orcaDataRoots(home = homedir()): string[] {
  const roots = [
    join(home, 'Library', 'Application Support', 'orca'),
    join(home, '.local', 'share', 'orca'),
    join(home, '.orca'),
  ]
  if (process.platform === 'win32') {
    const appData = process.env['APPDATA']?.trim()
    if (appData) roots.push(join(appData, 'orca'))
  }
  return [...new Set(roots.map(root => resolve(root)))]
}

/** Orca Codex homes: the runtime home (e.g. `codex-runtime-home/home`) and
 *  managed account homes (`codex-accounts/<id>/home`). */
export async function discoverOrcaCodexHomes(home = homedir()): Promise<string[]> {
  const candidates: string[] = []
  for (const root of orcaDataRoots(home)) {
    for (const profile of await listDirectories(join(root, 'codex-runtime-home'))) {
      if (await isDirectory(profile)) candidates.push(profile)
    }
    for (const account of await listDirectories(join(root, 'codex-accounts'))) {
      const accountHome = join(account, 'home')
      if (await isDirectory(accountHome)) candidates.push(accountHome)
    }
  }
  return dedupePaths(candidates)
}

/** Orca managed Claude account homes (`claude-profiles/<id>/home`), used as
 *  CLAUDE_CONFIG_DIR by Orca-launched Claude sessions. */
export async function discoverOrcaClaudeConfigDirs(home = homedir()): Promise<string[]> {
  const candidates: string[] = []
  for (const root of orcaDataRoots(home)) {
    for (const profile of await listDirectories(join(root, 'claude-profiles'))) {
      const profileHome = join(profile, 'home')
      if (await isDirectory(profileHome)) candidates.push(profileHome)
    }
  }
  return dedupePaths(candidates)
}

export function orcaClaudeProfileLabel(path: string): string | null {
  const segments = resolve(path).split(sep)
  const n = segments.length
  if (n >= 3 && segments[n - 1] === 'home' && segments[n - 3] === 'claude-profiles') {
    const accountId = segments[n - 2]
    if (accountId) return `Orca Claude ${accountId.slice(0, 8)}`
  }
  return null
}

/** Orca managed OpenCode account data dirs. Orca sets XDG_DATA_HOME to
 *  `<userData>/managed-data-accounts/opencode/<id>/data`, so OpenCode writes
 *  its DB/storage under `<...>/data/opencode/`. */
export async function discoverOrcaOpenCodeDataDirs(home = homedir()): Promise<string[]> {
  const candidates: string[] = []
  for (const root of orcaDataRoots(home)) {
    const accountsRoot = join(root, 'managed-data-accounts', 'opencode')
    for (const account of await listDirectories(accountsRoot)) {
      const dataDir = join(account, 'data', 'opencode')
      if (await isDirectory(dataDir)) candidates.push(dataDir)
    }
  }
  return dedupePaths(candidates)
}

/** Orca managed Devin CLI dirs. Orca sets XDG_DATA_HOME to
 *  `<userData>/managed-data-accounts/devin/<id>/data`, so Devin CLI writes
 *  under `<...>/data/devin/cli/`. */
export async function discoverOrcaDevinCliDirs(home = homedir()): Promise<string[]> {
  const candidates: string[] = []
  for (const root of orcaDataRoots(home)) {
    const accountsRoot = join(root, 'managed-data-accounts', 'devin')
    for (const account of await listDirectories(accountsRoot)) {
      const cliDir = join(account, 'data', 'devin', 'cli')
      if (await isDirectory(cliDir)) candidates.push(cliDir)
    }
  }
  return dedupePaths(candidates)
}
