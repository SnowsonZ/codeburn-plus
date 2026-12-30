import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { setHome } from './setup/home.js'

let tempHome: string | undefined
afterEach(async () => {
  setHome(undefined)
  if (tempHome) await rm(tempHome, { recursive: true, force: true })
  tempHome = undefined
})

function codexLines(threadId: string, timestamp: string, input: number, output: number): string[] {
  const usage = { input_tokens: input, cached_input_tokens: 0, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output }
  return [
    JSON.stringify({
      type: 'session_meta', timestamp,
      payload: { id: threadId, session_id: threadId, cwd: '/tmp/widget-fixture', model_provider: 'openai' },
    }),
    JSON.stringify({
      type: 'event_msg', timestamp,
      payload: { type: 'token_count', info: { model: 'gpt-5.1-codex', last_token_usage: usage, total_token_usage: usage } },
    }),
  ]
}

async function writeRollout(home: string, threadId: string, when: Date, input: number, output: number): Promise<void> {
  const stamp = when.toISOString()
  const dir = join(home, '.codex', 'sessions',
    String(when.getFullYear()), String(when.getMonth() + 1).padStart(2, '0'), String(when.getDate()).padStart(2, '0'))
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, `rollout-${stamp.replace(/[:.]/g, '-')}-${threadId}.jsonl`),
    codexLines(threadId, stamp, input, output).join('\n') + '\n')
}

function tokenRows(report: { history?: { daily?: Array<{ date: string; inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }> } } | null | undefined) {
  return new Map((report?.history?.daily ?? []).map(row => [row.date, {
    inputTokens: row.inputTokens, outputTokens: row.outputTokens,
    cacheReadTokens: row.cacheReadTokens, cacheWriteTokens: row.cacheWriteTokens,
  }]))
}

describe('widget single-process usage reports', () => {
  it('matches provider-scoped menubar daily token rows for the trailing week', async () => {
    tempHome = await mkdtemp(join(tmpdir(), 'codeburn-widget-usage-'))
    setHome(tempHome)
    process.env['CODEX_HOME'] = join(tempHome, '.codex')
    await writeFile(join(tempHome, 'placeholder'), '').catch(() => undefined)
    const now = new Date()
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12)
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 1)
    await writeRollout(tempHome, '01a50000-0000-7000-8000-000000000001', yesterday, 100, 20)
    await writeRollout(tempHome, '01a50000-0000-7000-8000-000000000002', today, 300, 40)

    const { loadPricing } = await import('../src/models.js')
    await loadPricing({ allowNetwork: false })
    const { buildWidgetUsageReports, buildMenubarPayloadForRange, hydrateCache, WIDGET_USAGE_PROVIDERS } = await import('../src/usage-aggregator.js')
    const { getDateRange } = await import('../src/cli-date.js')
    const { toDateString } = await import('../src/daily-cache.js')
    const { clearSessionCache } = await import('../src/parser.js')
    clearSessionCache()
    const cache = await hydrateCache()
    expect(cache.days.find(day => day.date === toDateString(yesterday))?.providers.codex?.inputTokens).toBe(100)

    const reports = await buildWidgetUsageReports(now)
    expect(reports).toHaveLength(WIDGET_USAGE_PROVIDERS.length)
    expect(WIDGET_USAGE_PROVIDERS).toEqual(['codex', 'zcode', 'antigravity', 'opencode', 'hermes'])

    const oldCodex = await buildMenubarPayloadForRange(getDateRange('week'), {
      provider: 'codex', optimize: false, timeline: false,
    })
    const expected = tokenRows(oldCodex as Parameters<typeof tokenRows>[0])
    const actual = tokenRows(reports[0])
    const yesterdayKey = toDateString(yesterday)
    const todayKey = toDateString(today)
    expect(actual.get(yesterdayKey)).toEqual(expected.get(yesterdayKey))
    expect(actual.get(todayKey)).toEqual(expected.get(todayKey))
    expect(actual.get(todayKey)).toMatchObject({ inputTokens: 300, outputTokens: 40 })
    for (const report of reports) {
      expect(report.history.daily.length).toBeGreaterThan(0)
      expect(report.history.daily.length).toBeLessThanOrEqual(7)
      expect(report.stale).toBeUndefined()
    }
    expect(actual.size).toBeLessThanOrEqual(7)
  })
})
