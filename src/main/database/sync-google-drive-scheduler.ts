import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { getGoogleDriveAutomaticAccessToken } from './sync-google-drive-token-provider.ts'
import { publishNextGoogleDriveCloudChange } from './sync-google-drive-cloud-outbox.ts'
import { receiveGoogleDriveAccountCloudChanges } from './sync-google-drive-account-cloud-receiver.ts'

const DEFAULT_INTERVAL_MS = 60_000

export function isGoogleDriveSyncConfigured(db: Database.Database): boolean {
  const configured = db.prepare(`
    SELECT
      SUM(CASE WHEN (setting_key IN ('google_drive_auto_refresh_token_encrypted', 'google_drive_auto_workspace_id')
        AND length(setting_value) > 0) OR
        (setting_key = 'google_drive_auto_sync_ready' AND setting_value = 'true')
        THEN 1 ELSE 0 END) AS automatic
    FROM app_settings
  `).get() as { legacy: number; automatic: number } | undefined
  return configured?.automatic === 3 || configured?.legacy === 2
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
  storageDirectory: string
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
          const accessToken = await (input.getAutomaticAccessToken ?? getGoogleDriveAutomaticAccessToken)(
            input.db, input.safeStorage, platform
          )
          // Publish in sequence order. A bounded batch keeps one poll cycle responsive.
          for (let index = 0; index < 20; index += 1) {
            const published = await (input.publishCloudChange ?? publishNextGoogleDriveCloudChange)({
              db: input.db, accessToken, workspaceId: automaticWorkspaceId
            })
            if (published.status === 'idle') break
          }
          await (input.receiveCloudChanges ?? receiveGoogleDriveAccountCloudChanges)({
            db: input.db, accessToken, workspaceId: automaticWorkspaceId
          })
        } catch (error) {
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
      await activeRun
    },
    isRunning: () => timer !== null,
    runNow
  }
}
