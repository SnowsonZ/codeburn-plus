import { EventEmitter } from 'events'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createHubQuotaSampler, quotaSamplesForSync, startHubSyncer, type HubSyncerApp, type HubSyncerPowerMonitor } from './hub-syncer'
import { flushForQuit } from './main'

describe('startHubSyncer (Electron power & quit hooks)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('runs on the fixed two-minute cadence without 25-second activity polling', async () => {
    vi.useFakeTimers()
    let idle = 0
    const power = Object.assign(new EventEmitter(), { getSystemIdleTime: () => idle }) as unknown as HubSyncerPowerMonitor
    const runSync = vi.fn(async () => {})
    const syncer = startHubSyncer({ powerMonitor: power, runSync })
    await vi.advanceTimersByTimeAsync(25_000)
    expect(runSync).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(95_000)
    expect(runSync).toHaveBeenCalledTimes(1)
    idle = 300
    await vi.advanceTimersByTimeAsync(119_999)
    expect(runSync).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(runSync).toHaveBeenCalledTimes(2)
    syncer.stop()
  })

  it('triggers suspend, delayed resume, and will-quit sync hooks with AbortSignal', async () => {
    vi.useFakeTimers()
    const power = new EventEmitter() as unknown as HubSyncerPowerMonitor & EventEmitter
    const app = new EventEmitter() as unknown as HubSyncerApp & EventEmitter
    const calls: Array<{ reason: string; timeoutMs: number; hasSignal: boolean }> = []

    const syncer = startHubSyncer({
      powerMonitor: power,
      app,
      intervalMs: 60_000,
      flushTimeoutMs: 3000,
      resumeDelayMs: 1000,
      runSync: async ({ reason, timeoutMs, signal }) => {
        calls.push({ reason, timeoutMs, hasSignal: signal instanceof AbortSignal })
      },
    })

    // 1. suspend triggers immediate flush with 3s timeout
    power.emit('suspend')
    await Promise.resolve()
    expect(calls).toEqual([{ reason: 'suspend', timeoutMs: 3000, hasSignal: true }])

    // 2. resume waits 1s before firing cursor catch-up
    power.emit('resume')
    await vi.advanceTimersByTimeAsync(999)
    expect(calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(calls).toEqual([
      { reason: 'suspend', timeoutMs: 3000, hasSignal: true },
      { reason: 'resume', timeoutMs: 45000, hasSignal: true },
    ])

    // 3. will-quit triggers fast flush with 3s timeout
    app.emit('will-quit')
    await Promise.resolve()
    expect(calls).toHaveLength(3)
    expect(calls[2]).toEqual({ reason: 'will-quit', timeoutMs: 3000, hasSignal: true })

    // 4. stop unregisters listeners so subsequent events do not fire
    syncer.stop()
    power.emit('suspend')
    app.emit('will-quit')
    await Promise.resolve()
    expect(calls).toHaveLength(3)
  })

  it('aborts the underlying signal and resolves at 3s when runSync hangs during sleep or quit', async () => {
    vi.useFakeTimers()
    let observedSignal: AbortSignal | undefined
    const syncer = startHubSyncer({
      intervalMs: 60_000,
      flushTimeoutMs: 3000,
      runSync: ({ signal }) => {
        observedSignal = signal
        return new Promise(() => { /* never resolves */ })
      },
    })

    let resolved = false
    const p = syncer.flushBeforeSleepOrQuit('suspend').then(() => {
      resolved = true
    })

    await vi.advanceTimersByTimeAsync(2999)
    expect(resolved).toBe(false)
    expect(observedSignal?.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    await p
    expect(resolved).toBe(true)
    expect(observedSignal?.aborted).toBe(true)

    syncer.stop()
  })

  it('gives interval and manual sync 45 seconds and preempts normal work for suspend', async () => {
    vi.useFakeTimers()
    const calls: Array<{ reason: string; timeoutMs: number; signal: AbortSignal }> = []
    const syncer = startHubSyncer({
      intervalMs: 120_000,
      runSync: ({ reason, timeoutMs, signal }) => {
        calls.push({ reason, timeoutMs, signal })
        return new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      },
    })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(calls[0]).toMatchObject({ reason: 'interval', timeoutMs: 45_000 })
    await vi.advanceTimersByTimeAsync(10_300)
    expect(calls[0]!.signal.aborted).toBe(false)
    const urgent = syncer.flushBeforeSleepOrQuit('suspend')
    expect(calls[0]!.signal.aborted).toBe(true)
    expect(calls[1]).toMatchObject({ reason: 'suspend', timeoutMs: 3000 })
    await vi.advanceTimersByTimeAsync(3000)
    await urgent
    expect(calls[1]!.signal.aborted).toBe(true)
    const manual = syncer.triggerNow()
    expect(calls[2]).toMatchObject({ reason: 'manual', timeoutMs: 45_000 })
    await vi.advanceTimersByTimeAsync(44_999)
    expect(calls[2]!.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await manual
    expect(calls[2]!.signal.aborted).toBe(true)
    syncer.stop()
  })

  it('runs Hub quit flush before killAll() reaps CLI children in flushForQuit', async () => {
    const order: string[] = []
    await flushForQuit({
      getTelemetry: () => null,
      beforeKillAll: async () => {
        order.push('hub-flush')
      },
      killAll: async () => {
        order.push('kill-all')
      },
      timeoutMs: 2000,
    })
    expect(order).toEqual(['hub-flush', 'kill-all'])
  })
})


describe('Hub quota sampler', () => {
  it('never refreshes or consumes samples during urgent sync', () => {
    const samplers = [0, 1].map(() => ({ refresh: vi.fn(), latest: vi.fn(() => 'sample') }))
    expect(quotaSamplesForSync('suspend', samplers)).toEqual([undefined, undefined])
    expect(quotaSamplesForSync('will-quit', samplers)).toEqual([undefined, undefined])
    for (const sampler of samplers) {
      expect(sampler.refresh).not.toHaveBeenCalled()
      expect(sampler.latest).not.toHaveBeenCalled()
    }
    expect(quotaSamplesForSync('interval', samplers)).toEqual(['sample', 'sample'])
    for (const sampler of samplers) expect(sampler.refresh).toHaveBeenCalledOnce()
  })

  it('does not invoke the reader without a configured Hub', () => {
    const read = vi.fn(async () => 'sample')
    const sampler = createHubQuotaSampler(read, () => false)
    sampler.refresh()
    expect(read).not.toHaveBeenCalled()
    sampler.stop()
  })

  it('runs outside the flush, retains the last healthy result, and aborts on stop', async () => {
    let resolveRead!: (value: string | null) => void
    let signal!: AbortSignal
    const read = vi.fn((s: AbortSignal) => { signal = s; return new Promise<string | null>(resolve => { resolveRead = resolve }) })
    const sampler = createHubQuotaSampler(read, () => true, { minIntervalMs: 0, failureRetryMs: 0 })
    sampler.refresh()
    sampler.refresh()
    expect(read).toHaveBeenCalledTimes(1)
    expect(sampler.latest()).toBeUndefined()
    resolveRead('healthy')
    await vi.waitFor(() => expect(sampler.latest()).toBe('healthy'))
    await vi.waitFor(() => { sampler.refresh(); expect(read).toHaveBeenCalledTimes(2) })
    resolveRead(null)
    await vi.waitFor(() => expect(sampler.latest()).toBe('healthy'))
    await vi.waitFor(() => { sampler.refresh(); expect(read).toHaveBeenCalledTimes(3) })
    sampler.stop()
    expect(signal.aborted).toBe(true)
    resolveRead('late')
    await Promise.resolve()
    expect(sampler.latest()).toBe('healthy')
  })

  it('gates quota reads by TTL and backs off failures while retaining the last healthy sample', async () => {
    let clock = 1_000
    let attempts = 0
    const read = vi.fn(async () => {
      attempts++
      if (attempts === 1) return 'first'
      if (attempts === 2) return null
      return 'third'
    })
    const sampler = createHubQuotaSampler(read, () => true, {
      minIntervalMs: 1_000, failureRetryMs: 500, now: () => clock,
    })
    expect(await sampler.ensure()).toBe('first')
    expect(read).toHaveBeenCalledTimes(1)
    clock = 1_500
    expect(await sampler.ensure()).toBe('first')
    expect(read).toHaveBeenCalledTimes(1)
    clock = 2_000
    expect(await sampler.ensure()).toBe('first')
    expect(read).toHaveBeenCalledTimes(2)
    clock = 2_300
    expect(await sampler.ensure()).toBe('first')
    expect(read).toHaveBeenCalledTimes(2)
    clock = 2_500
    expect(await sampler.ensure()).toBe('third')
    expect(read).toHaveBeenCalledTimes(3)
    expect(sampler.latest()).toBe('third')
    sampler.stop()
  })

  it('joins concurrent ensure calls into one backend read', async () => {
    let finish!: (value: string) => void
    const read = vi.fn(() => new Promise<string>(resolve => { finish = resolve }))
    const sampler = createHubQuotaSampler(read)
    const a = sampler.ensure()
    const b = sampler.ensure()
    expect(read).toHaveBeenCalledTimes(1)
    finish('shared')
    expect(await a).toBe('shared')
    expect(await b).toBe('shared')
    expect(sampler.latest()).toBe('shared')
    sampler.stop()
  })
})
