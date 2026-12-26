import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { runGoogleDriveAccountSync, waitForGoogleDriveAccountSync } from './sync-google-drive-account-sync.ts'
import { getGoogleDriveAutomaticAccessToken } from './sync-google-drive-token-provider.ts'
import { publishNextGoogleDriveCloudChange } from './sync-google-drive-cloud-outbox.ts'
import { receiveGoogleDriveAccountCloudChanges } from './sync-google-drive-account-cloud-receiver.ts'

const DEFAULT_INTERVAL_MS = 15_000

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
  runNow(): Promise<void>
}

/**
 * In-process background poller. It is single-flight, skips disconnected installs,
 * and stops/awaits its active cycle before the database is closed.
 */
export function createGoogleDriveSyncScheduler(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory?: string
  platform?: NodeJS.Platform
  intervalMs?: number
  onError?: (error: unknown) => void
  publishCloudChange?: typeof publishNextGoogleDriveCloudChange
  receiveCloudChanges?: typeof receiveGoogleDriveAccountCloudChanges
  getAutomaticAccessToken?: typeof getGoogleDriveAutomaticAccessToken
}): GoogleDriveSyncScheduler {
  const intervalMs = input.intervalMs ?? DEFAULT_INTERVAL_MS
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 15_000 || intervalMs > 15 * 60_000) {
    throw new Error('Google Drive sync interval must be between 15 seconds and 15 minutes.')
  }
  const platform = input.platform ?? process.platform
  let timer: ReturnType<typeof setInterval> | null = null
  let activeRun: Promise<void> | null = null

  const runNow = async (): Promise<void> => {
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
            platform,
            workspaceId: automaticWorkspaceId,
            dependencies: {
              ...(input.getAutomaticAccessToken ? { getAccessToken: input.getAutomaticAccessToken } : {}),
              ...(input.publishCloudChange ? { publishChange: input.publishCloudChange } : {}),
              ...(input.receiveCloudChanges ? { receiveChanges: input.receiveCloudChanges } : {})
            }
          })
        } catch (error) {
          // The shared cycle has already persisted the failure status. Preserve
          // the scheduler's non-throwing poll behavior so shutdown can proceed.
          input.onError?.(error)
        }
        return
      }

      // Account-workspace sync is the only active background transport. Legacy
      // peer records remain in the database for compatibility and recovery, but
      // are never used as an automatic fallback.

    })()
    activeRun = task
    try {
      await task
    } finally {
      if (activeRun === task) activeRun = null
    }
  }

  return {
    start: () => {
      if (timer) return
      timer = setInterval(() => {
        void runNow().catch((error) => input.onError?.(error))
      }, intervalMs)
      timer.unref?.()
      void runNow().catch((error) => input.onError?.(error))
    },
    stop: async () => {
      if (timer) clearInterval(timer)
      timer = null
      try {
        await activeRun
      } finally {
        // A manual IPC-triggered cycle is shared with this scheduler but may not
        // be represented by activeRun. Wait for it before the database closes.
        await waitForGoogleDriveAccountSync(input.db)
      }
    },
    isRunning: () => timer !== null,
    runNow
  }
}
