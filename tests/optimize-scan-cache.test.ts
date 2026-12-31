import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { clearScanFileMemo, scanAndDetect } from '../src/optimize.js'
import type { ProjectSummary } from '../src/types.js'
import { setHome } from './setup/home.js'

function tinyProject(cost = 1): ProjectSummary {
  const session = {
    sessionId: 's1',
    project: 'app',
    firstTimestamp: '2026-08-20T10:00:00.000Z',
    lastTimestamp: '2026-08-20T10:30:00.000Z',
    totalCostUSD: cost,
    totalInputTokens: 1000,
    totalOutputTokens: 100,
    totalReasoningTokens: 0,
    totalCacheReadTokens: 0,
    totalCacheWriteTokens: 0,
    apiCalls: 1,
    turns: [],
    modelBreakdown: {},
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {},
    categoryBreakdown: {},
    skillBreakdown: {},
  }
  return {
    project: 'app',
    projectPath: '/work/app',
    sessions: [session as unknown as ProjectSummary['sessions'][number]],
    totalCostUSD: cost,
    totalApiCalls: 1,
  }
}

const transcript = (ts: string): string => [
  JSON.stringify({ type: 'user', timestamp: ts, cwd: '/work/app', message: { role: 'user', content: 'do the thing' } }),
  JSON.stringify({
    type: 'assistant', timestamp: ts, message: {
      role: 'assistant', usage: { cache_creation_input_tokens: 10 },
      content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/work/app/a.ts' } }],
    },
  }),
].join('\n') + '\n'

describe('optimize transcript scan fingerprint cache', () => {
  let root: string
  let previousHome: string | undefined
  let previousUserProfile: string | undefined
  let previousCache: string | undefined

  beforeEach(() => {
    clearScanFileMemo()
    root = mkdtempSync(join(tmpdir(), 'codeburn-scan-cache-'))
    previousHome = process.env['HOME']
    previousUserProfile = process.env['USERPROFILE']
    previousCache = process.env['CODEBURN_CACHE_DIR']
    setHome(root)
    process.env['CODEBURN_CACHE_DIR'] = join(root, 'cache')
    mkdirSync(join(root, '.claude', 'projects', 'app'), { recursive: true })
  })

  afterEach(() => {
    clearScanFileMemo()
    if (previousHome === undefined) delete process.env['HOME']
    else process.env['HOME'] = previousHome
    if (previousUserProfile === undefined) delete process.env['USERPROFILE']
    else process.env['USERPROFILE'] = previousUserProfile
    if (previousCache === undefined) delete process.env['CODEBURN_CACHE_DIR']
    else process.env['CODEBURN_CACHE_DIR'] = previousCache
    rmSync(root, { recursive: true, force: true })
  })

  it('reuses the aggregated scan by corpus fingerprint and invalidates when a transcript changes', async () => {
    expect(homedir()).toBe(root)
    const file = join(root, '.claude', 'projects', 'app', 'session.jsonl')
    writeFileSync(file, transcript('2026-08-20T10:00:00.000Z'))
    const range = {
      start: new Date('2026-08-01T00:00:00.000Z'),
      end: new Date('2026-08-31T23:59:59.999Z'),
    }
    const cacheDir = join(root, 'cache', 'scan-facts.v4', 'optimize-scan')

    const first = await scanAndDetect([tinyProject(1)], range, 'all')
    expect(first.findings.length).toBeGreaterThan(0)
    const cacheNames = readdirSync(cacheDir).filter(name => name.endsWith('.json'))
    expect(cacheNames).toHaveLength(1)
    const cacheFile = join(cacheDir, cacheNames[0]!)
    const mtimeAfterFirst = statSync(cacheFile, { bigint: true }).mtimeNs

    // A fresh memo (fresh process equivalent) still answers from the disk cache:
    // vary the project cost so scanAndDetect's own result memo misses too, and
    // confirm the cache file was read rather than rewritten.
    await new Promise(resolve => setTimeout(resolve, 20))
    clearScanFileMemo()
    const second = await scanAndDetect([tinyProject(2)], range, 'all')
    expect(second.findings.length).toBeGreaterThan(0)
    expect(statSync(cacheFile, { bigint: true }).mtimeNs).toBe(mtimeAfterFirst)
    expect(readdirSync(cacheDir).filter(name => name.endsWith('.json'))).toHaveLength(1)

    // Corrupting the cache never breaks a scan: it falls back and rewrites.
    writeFileSync(cacheFile, '{not json')
    clearScanFileMemo()
    const recovered = await scanAndDetect([tinyProject(3)], range, 'all')
    expect(recovered.findings.length).toBeGreaterThan(0)
    expect(() => JSON.parse(readFileSync(cacheFile, 'utf-8'))).not.toThrow()

    // Appending a transcript (same size/mtime tick avoided) gets a new key.
    appendFileSync(file, transcript('2026-08-21T10:00:00.000Z'))
    const next = statSync(file).mtimeMs + 1000
    utimesSync(file, new Date(next), new Date(next))
    clearScanFileMemo()
    await scanAndDetect([tinyProject(4)], range, 'all')
    expect(readdirSync(cacheDir).filter(name => name.endsWith('.json'))).toHaveLength(2)
    expect(existsSync(cacheFile)).toBe(true)
  })
})
