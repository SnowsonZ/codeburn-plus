import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

import {
  applyAntigravityStatuslinePlan,
  antigravityCliDirectory,
  ensureAntigravityStatusline,
  readAntigravityStatusline,
} from './antigravity-statusline'
import type { QuotaProvider } from './types'

const helperSource = resolve(dirname(fileURLToPath(import.meta.url)), '../../../scripts/codeburn-antigravity-statusline.mjs')
const roots: string[] = []

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'codeburn-agy-statusline-'))
  roots.push(root)
  return root
}

function connectedQuota(): QuotaProvider {
  return {
    provider: 'antigravity', connection: 'connected', primary: null, details: [], planLabel: null, footerLines: [],
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('Antigravity official statusLine helper', () => {
  it('stores only plan_tier and sanitized quota and prints a compact status line', () => {
    const root = tempRoot()
    const output = join(root, 'statusline.json')
    const input = {
      cwd: '/private/project',
      session_id: 'session-secret',
      transcript_path: '/private/transcript.jsonl',
      model: { id: 'gemini-4-argon', display_name: 'Gemini 4 Argon', effort: 'medium' },
      email: 'developer@example.com',
      plan_tier: 'Pro',
      quota: {
        'gemini-weekly': {
          remaining_fraction: 0.9,
          remaining_amount: 12,
          reset_time: '2026-07-06T07:50:32Z',
          reset_in_seconds: 560580,
          disabled: false,
          unexpected: 'drop-me',
        },
        'gemini-5h': { remaining_fraction: 0.75, disabled: true },
        'invalid bucket': { remaining_fraction: 0.5 },
        'bad-values': { remaining_fraction: '0.5', reset_time: 'not-a-date', disabled: 'no' },
      },
    }

    const run = spawnSync(process.execPath, [helperSource], {
      encoding: 'utf8',
      input: JSON.stringify(input),
      env: { ...process.env, CODEBURN_AGY_STATUSLINE_OUT: output },
    })

    expect(run.status).toBe(0)
    expect(run.stdout).toBe('Gemini 4 Argon · Pro')
    const raw = readFileSync(output, 'utf8')
    expect(raw).not.toContain('developer@example.com')
    expect(raw).not.toContain('/private/project')
    expect(raw).not.toContain('session-secret')
    expect(raw).not.toContain('transcript')
    expect(raw).not.toContain('drop-me')
    expect(statSync(output).mode & 0o077).toBe(0)
    const parsed = JSON.parse(raw) as Record<string, unknown>
    expect(parsed).toMatchObject({
      version: 1,
      plan_tier: 'Pro',
      quota: {
        'gemini-weekly': {
          remaining_fraction: 0.9,
          remaining_amount: 12,
          reset_time: '2026-07-06T07:50:32Z',
          reset_in_seconds: 560580,
          disabled: false,
        },
        'gemini-5h': { remaining_fraction: 0.75, disabled: true },
      },
    })
    expect(Object.keys(parsed['quota'] as Record<string, unknown>)).not.toContain('invalid bucket')
    expect(Object.keys(parsed['quota'] as Record<string, unknown>)).not.toContain('bad-values')
    expect(Date.parse(String(parsed['updatedAt']))).not.toBeNaN()
  })

  it('ignores malformed stdin without creating an output file', () => {
    const root = tempRoot()
    const output = join(root, 'malformed.json')
    const run = spawnSync(process.execPath, [helperSource], {
      encoding: 'utf8',
      input: '{not-json',
      env: { ...process.env, CODEBURN_AGY_STATUSLINE_OUT: output },
    })

    expect(run.status).toBe(0)
    expect(run.stdout).toBe('')
    expect(existsSync(output)).toBe(false)
  })
})

describe('Antigravity statusLine reader', () => {
  it('reads a sanitized plan label and applies it only to a connected quota', async () => {
    const root = tempRoot()
    const file = join(root, 'statusline.json')
    writeFileSync(file, JSON.stringify({
      version: 1,
      updatedAt: '2026-12-21T04:00:00.000Z',
      plan_tier: ' Pro ',
      quota: {},
    }), { mode: 0o600 })
    chmodSync(file, 0o600)

    const statusline = await readAntigravityStatusline(file)
    expect(statusline).toEqual({ planLabel: 'Pro', updatedAt: '2026-12-21T04:00:00.000Z' })
    expect(applyAntigravityStatuslinePlan(connectedQuota(), statusline)).toMatchObject({ planLabel: 'Pro' })
    expect(applyAntigravityStatuslinePlan({ ...connectedQuota(), connection: 'disconnected' }, statusline).planLabel).toBeNull()
  })

  it('rejects invalid payloads and unsafe file permissions', async () => {
    const root = tempRoot()
    const broad = join(root, 'broad.json')
    writeFileSync(broad, JSON.stringify({ version: 1, updatedAt: '2026-12-21T04:00:00.000Z', plan_tier: 'Pro' }), { mode: 0o600 })
    chmodSync(broad, 0o644)
    expect(await readAntigravityStatusline(broad)).toBeNull()

    const missing = join(root, 'missing.json')
    writeFileSync(missing, JSON.stringify({ version: 2, updatedAt: '2026-12-21T04:00:00.000Z', plan_tier: 'Pro' }), { mode: 0o600 })
    chmodSync(missing, 0o600)
    expect(await readAntigravityStatusline(missing)).toBeNull()
  })
})

describe('Antigravity statusLine installer', () => {
  it('installs the helper and configures an empty/disabled settings entry without touching other settings', async () => {
    const home = tempRoot()
    const directory = antigravityCliDirectory(home)
    const settingsPath = join(directory, 'settings.json')
    const helperPath = join(directory, 'codeburn-statusline.mjs')
    mkdirSync(directory, { recursive: true })
    writeFileSync(settingsPath, `${JSON.stringify({
      model: 'gemini-4-argon',
      statusLine: { type: '', command: '', enabled: false },
    }, null, 2)}\n`, { mode: 0o600 })

    await expect(ensureAntigravityStatusline({ home, source: helperSource, nodePath: '/opt/node', electronAsNode: false }))
      .resolves.toBe('installed')
    expect(readFileSync(helperPath, 'utf8')).toBe(readFileSync(helperSource, 'utf8'))
    expect(statSync(helperPath).mode & 0o077).toBe(0)
    expect(statSync(settingsPath).mode & 0o077).toBe(0)
    const settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>
    expect(settings['model']).toBe('gemini-4-argon')
    expect(settings['statusLine']).toEqual({
      type: 'command',
      command: "'/opt/node' '" + helperPath + "'",
      enabled: true,
      padding: 0,
      stack_with_default: true,
    })
    await expect(ensureAntigravityStatusline({ home, source: helperSource, nodePath: '/opt/node', electronAsNode: false }))
      .resolves.toBe('already-installed')
  })

  it('uses Electron as Node when running inside the packaged app', async () => {
    const home = tempRoot()
    await expect(ensureAntigravityStatusline({
      home, source: helperSource, nodePath: '/Applications/CodeBurn.app/Contents/MacOS/CodeBurn', electronAsNode: true,
    })).resolves.toBe('installed')
    const settings = JSON.parse(readFileSync(join(antigravityCliDirectory(home), 'settings.json'), 'utf8')) as {
      statusLine: { command: string }
    }
    expect(settings.statusLine.command).toMatch(/^ELECTRON_RUN_AS_NODE=1 '\/Applications\/CodeBurn\.app\/Contents\/MacOS\/CodeBurn' /)
    expect(settings.statusLine.command).toContain('codeburn-statusline.mjs')
  })

  it('leaves an existing custom command and a disabled CodeBurn command untouched', async () => {
    const home = tempRoot()
    const directory = antigravityCliDirectory(home)
    const settingsPath = join(directory, 'settings.json')
    mkdirSync(directory, { recursive: true })

    const custom = {
      statusLine: { type: 'command', command: 'my-statusline --flag', enabled: true, padding: 1 },
    }
    writeFileSync(settingsPath, `${JSON.stringify(custom)}\n`, { mode: 0o600 })
    const customBefore = readFileSync(settingsPath, 'utf8')
    await expect(ensureAntigravityStatusline({ home, source: helperSource, nodePath: '/opt/node', electronAsNode: false }))
      .resolves.toBe('existing-custom')
    expect(readFileSync(settingsPath, 'utf8')).toBe(customBefore)

    const ours = {
      statusLine: {
        type: 'command',
        command: "'/old/node' '" + join(directory, 'codeburn-statusline.mjs') + "'",
        enabled: false,
      },
    }
    writeFileSync(settingsPath, `${JSON.stringify(ours)}\n`, { mode: 0o600 })
    const oursBefore = readFileSync(settingsPath, 'utf8')
    await expect(ensureAntigravityStatusline({ home, source: helperSource, nodePath: '/opt/node', electronAsNode: false }))
      .resolves.toBe('disabled')
    expect(readFileSync(settingsPath, 'utf8')).toBe(oursBefore)
  })
})
