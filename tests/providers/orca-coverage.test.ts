import { link, mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { createCodexProvider } from '../../src/providers/codex.js'
import { claude, getClaudeConfigDirs } from '../../src/providers/claude.js'
import { createOpenCodeProvider } from '../../src/providers/opencode.js'
import { createDevinProvider } from '../../src/providers/devin.js'
import { isSqliteAvailable } from '../../src/sqlite.js'
import { setHome } from '../setup/home.js'
import type { ParsedProviderCall } from '../../src/providers/types.js'

let tmpHome: string

const skipUnlessSqlite = isSqliteAvailable() ? describe : describe.skip

beforeEach(async () => {
  tmpHome = await mkdtemp(join(tmpdir(), 'codeburn-orca-'))
  setHome(tmpHome)
})

afterEach(async () => {
  await rm(tmpHome, { recursive: true, force: true })
})

function orcaDataRoot(home: string): string {
  return join(home, 'Library', 'Application Support', 'orca')
}

function codexSessionLines(opts: { threadId: string; sessionId?: string; input?: number; output?: number }): string[] {
  const sessionId = opts.sessionId ?? opts.threadId
  return [
    JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-07T11:05:37.000Z',
      payload: {
        id: opts.threadId,
        session_id: sessionId,
        originator: 'orca_desktop',
        cwd: '/Users/test/orca-project',
        model_provider: 'openai',
      },
    }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-12-07T11:05:38.000Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: opts.input ?? 100,
            cached_input_tokens: 0,
            output_tokens: opts.output ?? 50,
            reasoning_output_tokens: 0,
            total_tokens: (opts.input ?? 100) + (opts.output ?? 50),
          },
          total_token_usage: {
            input_tokens: opts.input ?? 100,
            cached_input_tokens: 0,
            output_tokens: opts.output ?? 50,
            reasoning_output_tokens: 0,
            total_tokens: (opts.input ?? 100) + (opts.output ?? 50),
          },
        },
      },
    }),
  ]
}

async function writeCodexRollout(homeDir: string, filename: string, lines: string[]): Promise<string> {
  const dir = join(homeDir, 'sessions', '2026', '12', '07')
  await mkdir(dir, { recursive: true })
  const path = join(dir, filename)
  await writeFile(path, lines.join('\n') + '\n')
  return path
}

async function collectCalls(provider: { createSessionParser: NonNullable<import('../../src/providers/types.js').Provider['createSessionParser']> }, sources: Array<{ path: string; project: string; provider: string }>): Promise<ParsedProviderCall[]> {
  const seenKeys = new Set<string>()
  const calls: ParsedProviderCall[] = []
  for (const source of sources) {
    for await (const call of provider.createSessionParser(source, seenKeys).parse()) calls.push(call)
  }
  return calls
}

describe('Orca Codex homes', () => {
  it('counts Orca-only sessions and deduplicates a hardlinked copy of ~/.codex', async () => {
    const primaryHome = join(tmpHome, '.codex')
    const primaryName = 'rollout-2026-12-07T11-08-28-01a24e79-6789-7dd1-b4bf-e5528b79de9e.jsonl'
    const sharedId = '01a24e79-6789-7dd1-b4bf-e5528b79de9e'
    const primaryPath = await writeCodexRollout(primaryHome, primaryName, codexSessionLines({ threadId: sharedId }))

    const orcaHome = join(orcaDataRoot(tmpHome), 'codex-runtime-home', 'home')
    const duplicateDir = join(orcaHome, 'sessions', '2026', '12', '07')
    await mkdir(duplicateDir, { recursive: true })
    const duplicatePath = join(duplicateDir, primaryName)
    await link(primaryPath, duplicatePath)

    const orcaOnlyId = '01a24e76-cb4a-7782-962f-3540548bf00c'
    const orcaOnlyPath = await writeCodexRollout(
      orcaHome,
      'rollout-2026-12-07T11-05-37-01a24e76-cb4a-7782-962f-3540548bf00c.jsonl',
      codexSessionLines({ threadId: orcaOnlyId, input: 300, output: 100 }),
    )
    const orcaSecondOnlyId = '01a24e79-5a82-7d80-9e48-ad031b43c34a'
    const orcaSecondOnlyPath = await writeCodexRollout(
      orcaHome,
      'rollout-2026-12-07T11-08-25-01a24e79-5a82-7d80-9e48-ad031b43c34a.jsonl',
      codexSessionLines({
        threadId: orcaSecondOnlyId,
        input: 200,
        output: 50,
      }),
    )

    const provider = createCodexProvider()
    const sources = await provider.discoverSessions()
    const paths = sources.map(source => source.path)

    expect(paths).toContain(primaryPath)
    expect(paths).toContain(orcaOnlyPath)
    expect(paths).toContain(orcaSecondOnlyPath)
    expect(paths).not.toContain(duplicatePath)
    expect(sources).toHaveLength(3)

    const roots = await provider.probeRoots!()
    expect(roots.map(root => root.path)).toEqual(expect.arrayContaining([
      join(orcaHome, 'sessions'),
      join(orcaHome, 'archived_sessions'),
    ]))

    const calls = await collectCalls(provider, sources)
    expect(calls).toHaveLength(3)
    expect(calls.map(call => call.sessionId).sort()).toEqual([sharedId, orcaOnlyId, orcaSecondOnlyId].sort())
    expect(calls.reduce(
      (total, call) => total + call.inputTokens + call.outputTokens + call.cachedInputTokens + call.reasoningTokens,
      0,
    )).toBe(150 + 400 + 250)
  })

  it('caches rollout identities across discoveries and invalidates a changed rollout', async () => {
    const primaryHome = join(tmpHome, '.codex')
    const sharedId = '01a24e79-6789-7dd1-b4bf-e5528b79de9e'
    const primaryName = `rollout-2026-12-07T11-08-28-${sharedId}.jsonl`
    const primaryPath = await writeCodexRollout(primaryHome, primaryName, codexSessionLines({ threadId: sharedId }))

    const orcaHome = join(orcaDataRoot(tmpHome), 'codex-runtime-home', 'home')
    const duplicateDir = join(orcaHome, 'sessions', '2026', '12', '07')
    await mkdir(duplicateDir, { recursive: true })
    const duplicatePath = join(duplicateDir, primaryName)
    await link(primaryPath, duplicatePath)

    const orcaOnlyId = '01a24e76-cb4a-7782-962f-3540548bf00c'
    const orcaOnlyPath = await writeCodexRollout(
      orcaHome,
      'rollout-2026-12-07T11-05-37-01a24e76-cb4a-7782-962f-3540548bf00c.jsonl',
      codexSessionLines({ threadId: orcaOnlyId }),
    )

    const provider = createCodexProvider()
    const first = await provider.discoverSessions()
    expect(first.map(source => source.path)).toHaveLength(2)
    expect(first.map(source => source.path)).not.toContain(duplicatePath)

    const cachePath = join(tmpHome, '.cache', 'codeburn', 'codex-rollout-identities.v1.json')
    const cache = JSON.parse(await readFile(cachePath, 'utf8')) as { version: number; files: Record<string, { threadId?: string }> }
    expect(cache.version).toBe(1)
    expect(cache.files[primaryPath]?.threadId).toBe(sharedId)
    expect(cache.files[orcaOnlyPath]?.threadId).toBe(orcaOnlyId)

    // A second unchanged discovery returns the same sources from the cache.
    const second = await provider.discoverSessions()
    expect(second.map(source => source.path)).toEqual(first.map(source => source.path))

    // The cached identity is invalidated when the rollout's first line changes.
    await writeFile(orcaOnlyPath, codexSessionLines({ threadId: sharedId }).join('\n') + '\n')
    const third = await provider.discoverSessions()
    expect(third.map(source => source.path)).not.toContain(orcaOnlyPath)
    expect(third.map(source => source.path)).toEqual([primaryPath])
  })

  it('discovers Orca managed Codex account homes', async () => {
    const accountHome = join(orcaDataRoot(tmpHome), 'codex-accounts', 'acct-01', 'home')
    const managedId = '01a30000-0000-7000-8000-000000000001'
    const managedPath = await writeCodexRollout(
      accountHome,
      'rollout-2026-12-08T09-00-00-01a30000-0000-7000-8000-000000000001.jsonl',
      codexSessionLines({ threadId: managedId }),
    )

    const provider = createCodexProvider()
    const sources = await provider.discoverSessions()

    expect(sources.map(source => source.path)).toContain(managedPath)
    expect(sources).toHaveLength(1)
    const roots = await provider.probeRoots!()
    expect(roots.map(root => root.path)).toEqual(expect.arrayContaining([
      join(accountHome, 'sessions'),
      join(accountHome, 'archived_sessions'),
    ]))
  })

  it('does not double-count an Orca copy that shares session_id but has no payload.id', async () => {
    const primaryHome = join(tmpHome, '.codex')
    const sharedSessionId = 'legacy-session-id'
    const primaryMeta = JSON.stringify({
      type: 'session_meta',
      timestamp: '2026-12-07T11:05:37.000Z',
      payload: { session_id: sharedSessionId, cwd: '/Users/test/legacy', model_provider: 'openai' },
    })
    const token = codexSessionLines({ threadId: sharedSessionId })[1]!
    await writeCodexRollout(primaryHome, 'rollout-legacy-primary.jsonl', [primaryMeta, token])
    await writeCodexRollout(
      join(orcaDataRoot(tmpHome), 'codex-runtime-home', 'home'),
      'rollout-legacy-renamed-copy.jsonl',
      [primaryMeta, token],
    )

    const provider = createCodexProvider()
    const sources = await provider.discoverSessions()
    expect(sources).toHaveLength(1)
    expect(sources[0]!.path).toContain(join(primaryHome, 'sessions'))
  })
})

describe('Orca managed Claude profiles', () => {
  it('adds claude-profiles account homes to Claude config discovery', async () => {
    const profileHome = join(orcaDataRoot(tmpHome), 'claude-profiles', 'acct123456789', 'home')
    const projectDir = join(profileHome, 'projects', '-Users-test-orca-claude')
    await mkdir(projectDir, { recursive: true })

    expect(await getClaudeConfigDirs()).toContain(profileHome)
    const sources = await claude.discoverSessions()
    expect(sources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: projectDir,
        sourcePath: profileHome,
        sourceLabel: 'Orca Claude acct1234',
      }),
    ]))
  })
})

describe('Orca PI_CODING_AGENT_DIR override', () => {
  async function writePiSession(agentDir: string): Promise<string> {
    const projectDir = join(agentDir, 'sessions', '--Users-test-pi-env--')
    await mkdir(projectDir, { recursive: true })
    const filePath = join(projectDir, '2026-12-26T00-00-00-000Z_sess-pi-env.jsonl')
    await writeFile(filePath, [
      JSON.stringify({
        type: 'session',
        version: 3,
        id: 'sess-pi-env',
        timestamp: '2026-12-26T00:00:00.000Z',
        cwd: '/Users/test/pi-env',
      }),
      JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: 'hi' } }),
    ].join('\n') + '\n')
    return filePath
  }

  it('scans the PI_CODING_AGENT_DIR sessions root for both pi and omp', async () => {
    const { createPiProvider, createOmpProvider } = await import('../../src/providers/pi.js')
    const piAgentDir = join(tmpHome, 'custom-pi-agent')
    process.env['PI_CODING_AGENT_DIR'] = piAgentDir
    const piFile = await writePiSession(piAgentDir)

    const piProvider = createPiProvider()
    expect((await piProvider.probeRoots!()).map(root => root.path)).toEqual([join(piAgentDir, 'sessions')])
    expect((await piProvider.discoverSessions()).map(source => source.path)).toContain(piFile)

    const ompProvider = createOmpProvider()
    expect((await ompProvider.probeRoots!()).map(root => root.path)).toEqual([join(piAgentDir, 'sessions')])
    expect((await ompProvider.discoverSessions()).map(source => source.path)).toContain(piFile)
  })
})

skipUnlessSqlite('Orca managed OpenCode accounts', () => {
  it('discovers and parses sessions from managed-data-accounts/opencode/<id>/data/opencode', async () => {
    const dataDir = join(
      orcaDataRoot(tmpHome),
      'managed-data-accounts',
      'opencode',
      '11111111-1111-4111-8111-111111111111',
      'data',
      'opencode',
    )
    await mkdir(dataDir, { recursive: true })
    const dbPath = join(dataDir, 'opencode.db')
    const { DatabaseSync: Database } = require('node:sqlite')
    const db = new Database(dbPath)
    db.exec(`
      CREATE TABLE session (
        id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT,
        slug TEXT NOT NULL, directory TEXT NOT NULL, title TEXT NOT NULL,
        version TEXT NOT NULL, time_created INTEGER, time_updated INTEGER,
        time_archived INTEGER
      );
      CREATE TABLE message (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL,
        time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL
      );
      CREATE TABLE part (
        id TEXT PRIMARY KEY, message_id TEXT NOT NULL,
        session_id TEXT NOT NULL, time_created INTEGER,
        time_updated INTEGER, data TEXT NOT NULL
      );
    `)
    db.prepare(`
      INSERT INTO session (id, project_id, slug, directory, title, version, time_created, parent_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('orca-managed-sess', 'proj', 'slug', '/Users/test/orca-opencode', 'Orca managed', '1.0', 1700000000000, null)
    db.prepare(`INSERT INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)`)
      .run('orca-managed-msg', 'orca-managed-sess', 1700000001000, JSON.stringify({
        role: 'assistant',
        modelID: 'claude-opus-4-6',
        tokens: { input: 10, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
      }))
    db.prepare(`INSERT INTO part (id, message_id, session_id, data) VALUES (?, ?, ?, ?)`)
      .run('orca-managed-part', 'orca-managed-msg', 'orca-managed-sess', JSON.stringify({ type: 'text', text: 'ok' }))
    db.close()

    const provider = createOpenCodeProvider()
    const sources = await provider.discoverSessions()
    const managed = sources.find(source => source.path === `${dbPath}:orca-managed-sess`)
    expect(managed).toBeDefined()
    expect((await provider.probeRoots!()).map(root => root.path)).toContain(dataDir)

    const calls = await collectCalls(provider, [managed!])
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      provider: 'opencode',
      sessionId: 'orca-managed-sess',
      inputTokens: 10,
      outputTokens: 5,
    })
  })
})

describe('Orca managed Devin accounts', () => {
  it('discovers and parses transcripts from managed-data-accounts/devin/<id>/data/devin/cli', async () => {
    const cliDir = join(
      orcaDataRoot(tmpHome),
      'managed-data-accounts',
      'devin',
      '22222222-2222-4222-8222-222222222222',
      'data',
      'devin',
      'cli',
    )
    const transcriptDir = join(cliDir, 'transcripts')
    await mkdir(transcriptDir, { recursive: true })
    const transcriptPath = join(transcriptDir, 'orca-devin.json')
    await writeFile(transcriptPath, JSON.stringify({
      schema_version: '1',
      session_id: 'orca-devin-session',
      agent: { model_name: 'agent-model' },
      steps: [
        {
          step_id: 1,
          message: 'run the task',
          metadata: { is_user_input: true, created_at: '2027-01-15T08:00:00.000Z' },
        },
        {
          step_id: 2,
          metadata: {
            created_at: '2027-01-15T08:00:01.000Z',
            generation_model: 'claude-opus-4-6',
            metrics: { input_tokens: 10, output_tokens: 5 },
          },
        },
      ],
    }))

    const provider = createDevinProvider()
    const sources = await provider.discoverSessions()
    expect(sources).toEqual([{ path: transcriptPath, project: 'devin', provider: 'devin' }])
    expect((await provider.probeRoots!()).map(root => root.path)).toEqual(expect.arrayContaining([
      join(cliDir, 'transcripts'),
      join(cliDir, 'sessions.db'),
    ]))

    const calls = await collectCalls(provider, sources)
    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({
      provider: 'devin',
      sessionId: 'orca-devin-session',
      inputTokens: 10,
      outputTokens: 5,
    })
  })
})
