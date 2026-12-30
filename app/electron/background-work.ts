import path from 'node:path'

import { readBigModelApiKey } from './bigmodel-key'
import { waitForForeground } from './foreground-activity'
import { hasConfiguredHubs } from './bridge-handlers'
import { spawnCli, spawnCliAction, startHubWhyWorker } from './cli'
import { fingerprintSessionWatchRoots, readSessionWatchRoots, startSessionRootWatch } from './background-session-watch'
import { createHubQuotaSampler, quotaSamplesForSync, startHubSyncer, type HubSyncerHandle, type HubSyncerPowerMonitor } from './hub-syncer'
import { fetchAntigravityCliQuota } from './quota/antigravity-cli'
import { createWidgetQuotaReader } from './quota/widget-refresh'
import { fetchZcodeQuota } from './quota/zcode'
import { fetchOpenCodeQuota } from './quota/opencode'
import { reportWidgetDiagnostic, startWidgetSnapshots, type WidgetDiagnostic } from './widget-snapshot'

const QUOTA_REFRESH_MS = 5 * 60_000
const QUOTA_FAILURE_RETRY_MS = 2 * 60_000
const DEFAULT_CHANGE_DEBOUNCE_MS = 10_000
const DEFAULT_MIN_FULL_SYNC_GAP_MS = 60_000
export const DEFAULT_FULL_SYNC_MAX_AGE_MS = 15 * 60_000

/** One owner runs the same collectors in the UI or the independent agent. */
export function startBackgroundWork(options: {
  home: string
  widgetAvailable: boolean
  diagnostic?: WidgetDiagnostic
  powerMonitor?: HubSyncerPowerMonitor
  syncIntervalMs?: number
  widgetCadenceMs?: number
  immediateSync?: boolean
  stateDir?: string
  changeDebounceMs?: number
  minFullSyncGapMs?: number
  fullSyncMaxAgeMs?: number
  watchManifestPath?: string
}): { stop(): void; flush(): Promise<void> } {
  const { diagnostic } = options
  let why: ReturnType<typeof startHubWhyWorker> = null
  const reconcileWhy = () => {
    if (!hasConfiguredHubs()) { why?.stop(); why = null; return }
    if (!why?.running()) why = startHubWhyWorker()
  }
  reconcileWhy()
  const whyTimer = setInterval(reconcileWhy, 5000)
  whyTimer.unref()
  const samplerOptions = { minIntervalMs: QUOTA_REFRESH_MS, failureRetryMs: QUOTA_FAILURE_RETRY_MS }
  const antigravity = createHubQuotaSampler(async signal => {
    const row = await fetchAntigravityCliQuota(signal, true)
    return row.connection === 'connected' && row.details.length
      ? { windows: row.details.map(w => ({ label: w.label, percent: w.percent, resetsAt: w.resetsAt })), updatedAt: new Date().toISOString() } : null
  }, hasConfiguredHubs, samplerOptions)
  const zcode = createHubQuotaSampler(async signal => {
    const { quota, accountId } = await fetchZcodeQuota({ signal, readBigModelApiKey: process.platform === 'darwin' ? readBigModelApiKey : undefined })
    if (quota.connection !== 'connected' || quota.rateLimited) return null
    const windows = quota.details.filter(w => (w.label === '5-hour' || w.label === 'Weekly') &&
      Number.isFinite(w.percent) && w.percent >= 0 && w.percent <= 1 &&
      (w.resetsAt === null || (typeof w.resetsAt === 'string' && Number.isFinite(Date.parse(w.resetsAt)))))
      .map(w => ({ label: w.label, percent: w.percent, resetsAt: w.resetsAt === null ? null : new Date(w.resetsAt).toISOString() }))
    return windows.length > 0 && windows.length <= 2 ? { windows, updatedAt: new Date().toISOString(), ...(accountId ? { accountId } : {}) } : null
  }, hasConfiguredHubs, samplerOptions)
  antigravity.refresh()
  zcode.refresh()

  let stopWidget: (() => void) | undefined
  if (options.widgetAvailable) {
    stopWidget = startWidgetSnapshots(options.home, async (args, opts) => {
      if (options.stateDir && opts?.signal) await waitForForeground(options.stateDir, opts.signal)
      return spawnCli(args, opts)
    }, createWidgetQuotaReader({
      diagnostic,
      antigravitySample: antigravity.latest,
      // Share the TTL-gated Hub sample so a widget round does not launch a
      // second agy read unless the retained sample has actually expired.
      pollAntigravity: async signal => {
        const sample = await antigravity.ensure()
        if (signal.aborted) throw signal.reason ?? new Error('Aborted')
        if (!sample) throw new Error('Antigravity quota unavailable')
        const updated = Date.parse(sample.updatedAt)
        const now = Date.now()
        if (!Number.isFinite(updated) || updated > now + 60_000 || now - updated >= 5 * 60_000) {
          throw new Error('Antigravity quota unavailable')
        }
        return {
          provider: 'antigravity', connection: 'connected', source: 'antigravity-cli',
          primary: sample.windows[0] ?? null, details: sample.windows,
          planLabel: null, footerLines: [], updatedAt: sample.updatedAt,
        }
      },
      pollOpenCode: signal => fetchOpenCodeQuota({ signal }),
    }), { diagnostic, cadenceMs: options.widgetCadenceMs })
  } else {
    reportWidgetDiagnostic(diagnostic, { stage: 'startup', result: 'unsupported' })
  }

  const cacheDir = process.env['CODEBURN_CACHE_DIR']?.trim() || path.join(options.home, '.cache', 'codeburn')
  const watchManifestPath = options.watchManifestPath ?? path.join(cacheDir, 'mirrors', 'watch-roots.json')
  const changeDebounceMs = options.changeDebounceMs ?? DEFAULT_CHANGE_DEBOUNCE_MS
  const minFullSyncGapMs = options.minFullSyncGapMs ?? DEFAULT_MIN_FULL_SYNC_GAP_MS
  const fullSyncMaxAgeMs = options.fullSyncMaxAgeMs ?? DEFAULT_FULL_SYNC_MAX_AGE_MS
  let stopped = false
  let syncer: HubSyncerHandle | undefined
  let changeTimer: ReturnType<typeof setTimeout> | undefined
  let lastFullSyncStartedAt = 0
  // Last time the lightweight probe proved the watched roots unchanged; a
  // successful probe pushes the next safety check out by fullSyncMaxAgeMs
  // without pretending a full sync ran (the min-gap timer still keys on the
  // real full start).
  let lastSafetyValidatedAt = 0
  // Fingerprint of the watched roots captured before the last successful full
  // sync. Captured before the spawn so writes landing during the sync remain
  // visible as a difference on the next probe.
  let lastFullFingerprint: string | null = null
  let watchRoots: string[] = []
  let localDirty = true
  let changeVersion = 0
  let armedRoots = 0
  let afterSyncTimer: ReturnType<typeof setTimeout> | undefined

  const armed = () => armedRoots > 0 && sessionWatch.healthy()
  const armChangeTimer = (delayOverride?: number): void => {
    if (stopped || changeTimer) return
    let delay = delayOverride ?? changeDebounceMs
    if (delayOverride === undefined && lastFullSyncStartedAt > 0) {
      const since = Date.now() - lastFullSyncStartedAt
      if (since < minFullSyncGapMs) delay = Math.max(delay, minFullSyncGapMs - since)
    }
    changeTimer = setTimeout(() => {
      changeTimer = undefined
      if (stopped || !syncer || !hasConfiguredHubs()) return
      if (!localDirty && armed() && Date.now() - Math.max(lastFullSyncStartedAt, lastSafetyValidatedAt) < fullSyncMaxAgeMs) return
      const wait = minFullSyncGapMs - (Date.now() - lastFullSyncStartedAt)
      if (lastFullSyncStartedAt > 0 && wait > 0) { armChangeTimer(wait); return }
      void syncer.triggerNow().then(() => {
        if (!stopped && localDirty) armChangeTimer()
      }).catch(() => { if (!stopped && localDirty) armChangeTimer() })
    }, Math.max(0, delay))
    changeTimer.unref?.()
  }
  const onLocalChange = (): void => {
    localDirty = true
    changeVersion++
    armChangeTimer()
  }
  const sessionWatch = startSessionRootWatch(onLocalChange)
  const reloadWatchRoots = (): void => {
    const roots = readSessionWatchRoots(watchManifestPath)
    watchRoots = roots
    armedRoots = sessionWatch.reload(roots)
  }
  reloadWatchRoots()

  const syncerHandle: HubSyncerHandle = startHubSyncer({
    powerMonitor: options.powerMonitor,
    intervalMs: options.syncIntervalMs,
    runSync: async ({ timeoutMs, signal, reason }) => {
      if (stopped) return
      const urgent = reason === 'suspend' || reason === 'will-quit'
      if (!urgent && reason === 'interval' && !hasConfiguredHubs()) return
      const forceFull = urgent || reason === 'resume' || reason === 'manual'
      const watcherReady = armed()
      const sinceLastHealthy = Date.now() - Math.max(lastFullSyncStartedAt, lastSafetyValidatedAt)
      let fullDue = localDirty || !watcherReady || lastFullSyncStartedAt === 0 || sinceLastHealthy >= fullSyncMaxAgeMs
      // Safety net: with a healthy watcher and no local change, probe the watch
      // roots cheaply before paying for a full parse/push. No difference keeps
      // the tick a remote-only pull; any difference or probe failure escalates
      // to full. Unhealthy watchers keep the 2-minute full cadence.
      if (!forceFull && !localDirty && watcherReady && lastFullSyncStartedAt > 0 && fullDue) {
        const probe = await fingerprintSessionWatchRoots(watchRoots)
        if (probe !== null && lastFullFingerprint !== null && probe.fingerprint === lastFullFingerprint) {
          fullDue = false
          lastSafetyValidatedAt = Date.now()
        }
      }
      const remoteOnly = !forceFull && !fullDue
      const [sample, zcodeSample] = remoteOnly
        ? [undefined, undefined]
        : quotaSamplesForSync(reason, [antigravity, zcode])
      if (!urgent && options.stateDir) await waitForForeground(options.stateDir, signal)
      if (signal.aborted) return
      let preSyncFingerprint: string | null = null
      if (!remoteOnly && !urgent) {
        // Keep a baseline for the next safety probe from the pre-sync state so
        // writes landing during the sync show up as a difference next time.
        preSyncFingerprint = (await fingerprintSessionWatchRoots(watchRoots))?.fingerprint ?? null
      }
      const versionAtStart = changeVersion
      if (!remoteOnly) {
        lastFullSyncStartedAt = Date.now()
        lastSafetyValidatedAt = 0
      }
      const args = ['hub', 'sync', ...(urgent ? ['--urgent'] : []), ...(remoteOnly ? ['--remote-only'] : []), '--format', 'json']
      const result = await spawnCliAction(args, {
        timeoutMs, signal,
        extraEnv: { ...(sample ? { CODEBURN_HUB_ANTIGRAVITY: JSON.stringify(sample) } : {}), ...(zcodeSample ? { CODEBURN_HUB_ZCODE: JSON.stringify(zcodeSample) } : {}) },
      }).catch(() => null)
      if (stopped || remoteOnly) return
      const changedDuringSync = changeVersion !== versionAtStart
      if (result?.ok) {
        localDirty = changedDuringSync
        reloadWatchRoots()
        // An urgent flush skips the probe (3s budget); clear the baseline so
        // the next safety check re-establishes it with a full sync.
        lastFullFingerprint = urgent ? null : preSyncFingerprint
      } else {
        localDirty = true
      }
      // Only coalesce another full sync for genuinely new local changes; a
      // failed sync waits for the normal periodic retry instead of burning CPU.
      if ((result?.ok ? localDirty : changedDuringSync) && afterSyncTimer === undefined) {
        // Let startHubSyncer clear its in-flight promise before re-triggering.
        afterSyncTimer = setTimeout(() => {
          afterSyncTimer = undefined
          if (!stopped && localDirty) armChangeTimer()
        }, 0)
        afterSyncTimer.unref?.()
      }
    },
  })
  syncer = syncerHandle
  if (options.immediateSync) void syncerHandle.triggerNow()

  return {
    stop: () => {
      stopped = true
      if (changeTimer !== undefined) { clearTimeout(changeTimer); changeTimer = undefined }
      if (afterSyncTimer !== undefined) { clearTimeout(afterSyncTimer); afterSyncTimer = undefined }
      clearInterval(whyTimer); why?.stop(); stopWidget?.(); antigravity.stop(); zcode.stop()
      sessionWatch.close()
      syncerHandle.stop()
    },
    flush: () => syncerHandle.flushBeforeSleepOrQuit('will-quit'),
  }
}
