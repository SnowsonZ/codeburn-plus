#!/usr/bin/env node
// Official Antigravity CLI custom statusLine helper for CodeBurn.
// Receives documented status JSON on stdin, stores only plan_tier/quota, and
// prints a compact status line for the Antigravity TUI.
import { chmodSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'

const MAX_INPUT_BYTES = 2 * 1024 * 1024

function outputPath() {
  return process.env.CODEBURN_AGY_STATUSLINE_OUT?.trim() ||
    join(homedir(), '.gemini', 'antigravity-cli', 'codeburn-statusline.json')
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function readStdin() {
  return new Promise(resolve => {
    const chunks = []
    let size = 0
    process.stdin.on('data', chunk => {
      size += chunk.length
      if (size <= MAX_INPUT_BYTES) chunks.push(chunk)
    })
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', () => resolve(''))
    process.stdin.resume()
  })
}

function sanitizeQuota(raw) {
  const source = record(raw)
  const out = {}
  if (!source) return out
  for (const [id, value] of Object.entries(source).slice(0, 64)) {
    if (!/^[A-Za-z0-9_.-]{1,80}$/.test(id)) continue
    const row = record(value)
    if (!row) continue
    const clean = {}
    for (const key of ['remaining_fraction', 'remaining_amount', 'reset_in_seconds']) {
      if (typeof row[key] === 'number' && Number.isFinite(row[key])) clean[key] = row[key]
    }
    if (typeof row.reset_time === 'string' && row.reset_time.length <= 64 &&
        Number.isFinite(Date.parse(row.reset_time))) clean.reset_time = row.reset_time
    if (typeof row.disabled === 'boolean') clean.disabled = row.disabled
    if (Object.keys(clean).length) out[id] = clean
  }
  return out
}

function statusLineText(payload) {
  const plan = typeof payload?.plan_tier === 'string' ? payload.plan_tier.trim().slice(0, 120) : ''
  const model = typeof payload?.model?.display_name === 'string' ? payload.model.display_name.trim().slice(0, 80) : ''
  if (plan && model) return `${model} · ${plan}`
  return plan || model
}

async function main() {
  const input = await readStdin()
  let payload = null
  try { payload = record(JSON.parse(input)) } catch { /* ignore malformed stdin */ }
  if (payload) {
    const planTier = typeof payload.plan_tier === 'string' ? payload.plan_tier.trim().slice(0, 120) || null : null
    const quota = sanitizeQuota(payload.quota)
    const target = outputPath()
    const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
    try {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
      writeFileSync(temporary, `${JSON.stringify({
        version: 1,
        updatedAt: new Date().toISOString(),
        plan_tier: planTier,
        quota,
      })}\n`, { mode: 0o600, flag: 'wx' })
      chmodSync(temporary, 0o600)
      renameSync(temporary, target)
    } catch {
      try { unlinkSync(temporary) } catch { /* nothing staged */ }
    }
  }
  try { process.stdout.write(statusLineText(payload)) } catch { /* TUI closed */ }
}

main().catch(() => {})
