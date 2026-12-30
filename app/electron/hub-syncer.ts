export type HubSyncerPowerMonitor = {
  on(event: 'suspend', listener: () => void): unknown
  on(event: 'resume', listener: () => void): unknown
  removeListener?(event: 'suspend', listener: () => void): unknown
  removeListener?(event: 'resume', listener: () => void): unknown
  getSystemIdleTime?(): number
}

export type HubSyncerApp = {
  on(event: 'will-quit', listener: () => void): unknown
  removeListener?(event: 'will-quit', listener: () => void): unknown
}

export type HubSyncerReason = 'interval' | 'suspend' | 'resume' | 'will-quit' | 'manual'

export type HubSyncerDeps = {
  runSync: (opts: { timeoutMs: number; reason: HubSyncerReason; signal: AbortSignal }) => Promise<unknown>
  powerMonitor?: HubSyncerPowerMonitor
  app?: HubSyncerApp
  intervalMs?: number
  flushTimeoutMs?: number
  resumeDelayMs?: number
}

export type HubSyncerHandle = {
  triggerNow: () => Promise<void>
  flushBeforeSleepOrQuit: (reason: 'suspend' | 'will-quit') => Promise<void>
  stop: () => void
}

const DEFAULT_INTERVAL_MS = 2 * 60 * 1000
const DEFAULT_QUOTA_REFRESH_MS = 5 * 60 * 1000
const DEFAULT_QUOTA_FAILURE_RETRY_MS = 2 * 60 * 1000
const DEFAULT_SYNC_TIMEOUT_MS = 45_000
const DEFAULT_FLUSH_TIMEOUT_MS = 3000
const DEFAULT_RESUME_DELAY_MS = 1000

async function runWithAbortableTimeout(
  task: (signal: AbortSignal) => Promise<unknown>,
  timeoutMs: number,
  controller: AbortController,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(() => {
        if (!controller.signal.aborted) {
          controller.abort(new Error(`hub_sync_timeout_${timeoutMs}ms`))
        }
        resolve()
      }, timeoutMs)
    })
    await Promise.race([
      task(controller.signal).catch(() => undefined),
      timeout,
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Background multi-device Hub syncer for Electron main process:
 * - Periodic incremental push + pull every 2 minutes
 * - `powerMonitor.on('suspend')`: fast flush bounded by 3s AbortController deadline
 * - `powerMonitor.on('resume')`: 1s delayed pull + push cursor catch-up
 * - `flushBeforeSleepOrQuit('will-quit')`: invoked from `before-quit` before CLI shutdown, bounded by 3s deadline
 */
export function startHubSyncer(deps: HubSyncerDeps): HubSyncerHandle {
  const intervalMs = deps.intervalMs ?? DEFAULT_INTERVAL_MS
  const flushTimeoutMs = deps.flushTimeoutMs ?? DEFAULT_FLUSH_TIMEOUT_MS
  const resumeDelayMs = deps.resumeDelayMs ?? DEFAULT_RESUME_DELAY_MS

  let inFlight: Promise<void> | null = null
  let inFlightController: AbortController | null = null
  let stopped = false
  let resumeTimer: ReturnType<typeof setTimeout> | undefined

  const execute = (reason: HubSyncerReason, timeoutMs: number): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (inFlight) {
      if (reason !== 'suspend' && reason !== 'will-quit') return inFlight
      // Cancel a slow collection immediately so the urgent path can skip auxiliary collectors.
      inFlightController?.abort(new Error(`hub_sync_${reason}_preempted`))
      inFlight = null
    }
    const controller = new AbortController()
    inFlightController = controller
    const run = runWithAbortableTimeout(
      signal => deps.runSync({ timeoutMs, reason, signal }),
      timeoutMs,
      controller,
    ).finally(() => {
      if (inFlightController === controller) inFlightController = null
      if (inFlight === run) inFlight = null
    })
    inFlight = run
    return run
  }

  // Fixed cadence: local changes are pushed from the filesystem watcher, and
  // the periodic tick is a remote-change pull (or a bounded safety refresh).
  // No 25s activity polling wakeup.
  const interval = setInterval(() => {
    void execute('interval', Math.max(flushTimeoutMs, DEFAULT_SYNC_TIMEOUT_MS))
  }, intervalMs)
  interval.unref?.()

  const onSuspend = () => {
    void execute('suspend', flushTimeoutMs)
  }

  const onResume = () => {
    if (resumeTimer !== undefined) clearTimeout(resumeTimer)
    resumeTimer = setTimeout(() => {
      resumeTimer = undefined
      void execute('resume', Math.max(flushTimeoutMs, DEFAULT_SYNC_TIMEOUT_MS))
    }, resumeDelayMs)
    resumeTimer.unref?.()
  }

  const onWillQuit = () => {
    void execute('will-quit', flushTimeoutMs)
  }

  deps.powerMonitor?.on('suspend', onSuspend)
  deps.powerMonitor?.on('resume', onResume)
  deps.app?.on('will-quit', onWillQuit)

  return {
    triggerNow: () => execute('manual', Math.max(flushTimeoutMs, DEFAULT_SYNC_TIMEOUT_MS)),
    flushBeforeSleepOrQuit: (reason) => execute(reason, flushTimeoutMs),
    stop: () => {
      stopped = true
      if (inFlightController && !inFlightController.signal.aborted) {
        inFlightController.abort(new Error('hub_syncer_stopped'))
      }
      clearInterval(interval)
      if (resumeTimer !== undefined) {
        clearTimeout(resumeTimer)
        resumeTimer = undefined
      }
      deps.powerMonitor?.removeListener?.('suspend', onSuspend)
      deps.powerMonitor?.removeListener?.('resume', onResume)
      deps.app?.removeListener?.('will-quit', onWillQuit)
    },
  }
}

/** Refresh separately from the bounded Hub sync; retain only the latest healthy sample. */
export function createHubQuotaSampler<T>(
  read: (signal: AbortSignal) => Promise<T | null>,
  enabled: () => boolean = () => true,
  options: { minIntervalMs?: number; failureRetryMs?: number; now?: () => number } = {},
): {
  refresh: () => void
  /** Join or start one admitted read, honoring the TTL and failure backoff. */
  ensure: () => Promise<T | undefined>
  latest: () => T | undefined
  stop: () => void
} {
  const minIntervalMs = options.minIntervalMs ?? DEFAULT_QUOTA_REFRESH_MS
  const failureRetryMs = options.failureRetryMs ?? DEFAULT_QUOTA_FAILURE_RETRY_MS
  const now = options.now ?? Date.now
  let sample: T | undefined
  let lastAttemptAt = Number.NEGATIVE_INFINITY
  let lastFailed = false
  let current: Promise<void> | undefined
  let currentAbort: AbortController | undefined
  let stopped = false
  const run = (): Promise<T | undefined> => {
    if (stopped || !enabled()) return Promise.resolve(undefined)
    if (current) return current.then(() => sample)
    if (lastAttemptAt !== Number.NEGATIVE_INFINITY) {
      const elapsed = now() - lastAttemptAt
      if (elapsed >= 0 && elapsed < (lastFailed ? failureRetryMs : minIntervalMs)) {
        return Promise.resolve(sample)
      }
    }
    lastAttemptAt = now()
    const controller = new AbortController()
    currentAbort = controller
    let pending: Promise<T | null>
    try {
      pending = Promise.resolve(read(controller.signal))
    } catch {
      pending = Promise.resolve(null)
    }
    const task = pending
      .then(value => {
        if (!controller.signal.aborted && value !== null && value !== undefined) {
          sample = value
          lastFailed = false
        } else if (!controller.signal.aborted) {
          lastFailed = true
        }
      })
      .catch(() => { lastFailed = true })
      .finally(() => {
        if (current === task) {
          current = undefined
          currentAbort = undefined
        }
      })
    current = task
    return task.then(() => sample)
  }
  return {
    refresh: () => { void run() },
    ensure: () => run(),
    latest: () => sample,
    stop: () => {
      stopped = true
      currentAbort?.abort()
    },
  }
}

/** Urgent flushes must never start or consume background quota sampling. */
export function quotaSamplesForSync<T>(reason: HubSyncerReason, samplers: { refresh: () => void; latest: () => T | undefined }[]): (T | undefined)[] {
  if (reason === 'suspend' || reason === 'will-quit') return samplers.map(() => undefined)
  for (const sampler of samplers) sampler.refresh()
  return samplers.map(sampler => sampler.latest())
}
