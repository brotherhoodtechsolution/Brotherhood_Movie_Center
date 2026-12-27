import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { runGoogleDriveAccountSync, waitForGoogleDriveAccountSync } from './sync-google-drive-account-sync.ts'
import { getGoogleDriveAutomaticAccessToken } from './sync-google-drive-token-provider.ts'
import { publishNextGoogleDriveCloudChange } from './sync-google-drive-cloud-outbox.ts'
import { receiveGoogleDriveAccountCloudChanges } from './sync-google-drive-account-cloud-receiver.ts'

const DEFAULT_INTERVAL_MS = 15_000
const MAX_AUTOMATIC_RETRY_DELAY_MS = 15 * 60_000

export function isGoogleDriveSyncConfigured(db: Database.Database): boolean {
  const configured = db.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN (setting_key IN ('google_drive_auto_refresh_token_encrypted', 'google_drive_auto_workspace_id')
        AND length(setting_value) > 0) OR
        (setting_key = 'google_drive_auto_sync_ready' AND setting_value = 'true')
        THEN 1 ELSE 0 END), 0) AS automatic
    FROM app_settings
  `).get() as { automatic: number } | undefined
  return configured?.automatic === 3
}

export interface GoogleDriveSyncScheduler {
  start(): void
  stop(): Promise<void>
  isRunning(): boolean
  /** User-requested sync; bypasses automatic retry backoff. */
  runNow(): Promise<void>
  /** One timer-driven poll; respects transient-failure backoff. */
  runScheduled(): Promise<void>
}

/**
 * In-process background poller. It is single-flight, skips disconnected installs,
 * backs off after failed cloud requests, and drains its active cycle before DB close.
 */
export function createGoogleDriveSyncScheduler(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory?: string
  recoveryDirectory?: string
  platform?: NodeJS.Platform
  intervalMs?: number
  onError?: (error: unknown) => void
  publishCloudChange?: typeof publishNextGoogleDriveCloudChange
  receiveCloudChanges?: typeof receiveGoogleDriveAccountCloudChanges
  getAutomaticAccessToken?: typeof getGoogleDriveAutomaticAccessToken
  now?: () => number
  /** Injectable random source for deterministic retry-backoff tests. */
  random?: () => number
}): GoogleDriveSyncScheduler {
  const intervalMs = input.intervalMs ?? DEFAULT_INTERVAL_MS
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 15_000 || intervalMs > 15 * 60_000) {
    throw new Error('Google Drive sync interval must be between 15 seconds and 15 minutes.')
  }
  const platform = input.platform ?? process.platform
  const now = input.now ?? Date.now
  const random = input.random ?? Math.random
  const retrySettingKeys = [
    'google_drive_auto_retry_failure_count',
    'google_drive_auto_retry_after'
  ] as const
  let timer: ReturnType<typeof setInterval> | null = null
  let activeRun: Promise<void> | null = null
  let consecutiveFailures = 0
  let nextAutomaticAttemptAt = 0

  const persistRetryState = (): void => {
    const save = input.db.prepare(`
      INSERT INTO app_settings (setting_key, setting_value)
      VALUES (?, ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value
    `)
    input.db.transaction(() => {
      save.run(retrySettingKeys[0], String(consecutiveFailures))
      save.run(retrySettingKeys[1], String(nextAutomaticAttemptAt))
    })()
  }

  const clearPersistedRetryState = (): void => {
    input.db.prepare('DELETE FROM app_settings WHERE setting_key IN (?, ?)').run(...retrySettingKeys)
  }

  // Retry timing survives application restarts. Invalid or implausibly distant
  // values are discarded so corrupted settings cannot block sync indefinitely.
  const restoreRetryState = (): void => {
    // Account setup/disconnect may clear persisted retry state while this
    // scheduler remains alive. Always reset memory before loading SQLite.
    consecutiveFailures = 0
    nextAutomaticAttemptAt = 0
    const rows = input.db.prepare(
      'SELECT setting_key AS key, setting_value AS value FROM app_settings WHERE setting_key IN (?, ?)'
    ).all(...retrySettingKeys) as { key: string; value: string }[]
    if (rows.length === 0) return
    const values = new Map(rows.map((row) => [row.key, row.value]))
    const failures = Number(values.get(retrySettingKeys[0]))
    const retryAt = Number(values.get(retrySettingKeys[1]))
    const currentTime = now()
    if (!Number.isSafeInteger(failures) || failures < 1 || failures > 10 ||
        !Number.isSafeInteger(retryAt) || retryAt < 0 ||
        retryAt > currentTime + MAX_AUTOMATIC_RETRY_DELAY_MS) {
      clearPersistedRetryState()
      return
    }
    consecutiveFailures = failures
    nextAutomaticAttemptAt = Math.max(0, retryAt)
  }

  const recordSuccess = (): void => {
    consecutiveFailures = 0
    nextAutomaticAttemptAt = 0
    clearPersistedRetryState()
  }
  const recordFailure = (): void => {
    consecutiveFailures = Math.min(consecutiveFailures + 1, 10)
    const multiplier = 2 ** consecutiveFailures
    const baseDelay = Math.min(intervalMs * multiplier, MAX_AUTOMATIC_RETRY_DELAY_MS)
    // Spread computers across a bounded +/-20% window after a shared outage so
    // they do not all retry the Google Drive API at the same instant.
    const sample = random()
    const normalizedSample = Number.isFinite(sample)
      ? Math.min(Math.max(sample, 0), 1 - Number.EPSILON)
      : 0.5
    const jitteredDelay = Math.round(baseDelay * (0.8 + normalizedSample * 0.4))
    const delay = Math.min(jitteredDelay, MAX_AUTOMATIC_RETRY_DELAY_MS)
    nextAutomaticAttemptAt = now() + delay
    persistRetryState()
  }

  restoreRetryState()

  const runCycle = async (): Promise<void> => {
    if (activeRun) return activeRun
    const task = (async () => {
      if (!isGoogleDriveSyncConfigured(input.db)) return

      const local = input.db.prepare(
        "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
      ).get() as { setting_value: string } | undefined
      if (!local?.setting_value) return

      const automatic = input.db.prepare(`
        SELECT setting_key AS key, setting_value AS value FROM app_settings
        WHERE setting_key IN ('google_drive_auto_refresh_token_encrypted', 'google_drive_auto_workspace_id', 'google_drive_auto_sync_ready')
      `).all() as { key: string; value: string }[]
      const automaticSettings = new Map(automatic.map((item) => [item.key, item.value]))
      const automaticToken = automaticSettings.get('google_drive_auto_refresh_token_encrypted')
      const automaticWorkspaceId = automaticSettings.get('google_drive_auto_workspace_id')
      const automaticReady = automaticSettings.get('google_drive_auto_sync_ready') === 'true'
      if (automaticToken && (!automaticWorkspaceId || !automaticReady)) return
      if (automaticToken && automaticWorkspaceId && automaticReady) {
        try {
          await runGoogleDriveAccountSync({
            db: input.db,
            safeStorage: input.safeStorage,
            ...(input.storageDirectory ? { storageDirectory: input.storageDirectory } : {}),
            ...(input.recoveryDirectory ? { recoveryDirectory: input.recoveryDirectory } : {}),
            platform,
            workspaceId: automaticWorkspaceId,
            dependencies: {
              ...(input.getAutomaticAccessToken ? { getAccessToken: input.getAutomaticAccessToken } : {}),
              ...(input.publishCloudChange ? { publishChange: input.publishCloudChange } : {}),
              ...(input.receiveCloudChanges ? { receiveChanges: input.receiveCloudChanges } : {})
            }
          })
          recordSuccess()
        } catch (error) {
          // The shared cycle has persisted its failure status. Backoff prevents
          // repeated 429/5xx or offline requests from hammering the Drive API.
          recordFailure()
          input.onError?.(error)
        }
      }
      // Account-workspace sync is the only active background transport. Legacy
      // peer records remain available for compatibility and recovery, not fallback.
    })()
    activeRun = task
    try {
      await task
    } finally {
      if (activeRun === task) activeRun = null
    }
  }

  const runNow = async (): Promise<void> => {
    if (activeRun) return activeRun
    // A deliberate user action should not wait for the automatic retry timer.
    consecutiveFailures = 0
    nextAutomaticAttemptAt = 0
    clearPersistedRetryState()
    return runCycle()
  }

  const runScheduled = async (): Promise<void> => {
    if (activeRun) return activeRun
    // Reload on every poll so a completed account setup or disconnect can
    // invalidate a retry deadline without restarting the application.
    restoreRetryState()
    if (now() < nextAutomaticAttemptAt) return
    return runCycle()
  }

  return {
    start: () => {
      if (timer) return
      timer = setInterval(() => {
        void runScheduled().catch((error) => input.onError?.(error))
      }, intervalMs)
      timer.unref?.()
      // Startup is automatic, so it must respect any retry deadline restored from SQLite.
      void runScheduled().catch((error) => input.onError?.(error))
    },
    stop: async () => {
      if (timer) clearInterval(timer)
      timer = null
      try {
        await activeRun
      } finally {
        await waitForGoogleDriveAccountSync(input.db)
      }
    },
    isRunning: () => timer !== null,
    runNow,
    runScheduled
  }
}
