import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { deliverNextGoogleDriveSyncChange } from './sync-google-drive-delivery.ts'
import { advanceGoogleDriveBootstrapReceiverFinalization, advanceGoogleDriveBootstrapSourceFinalization } from './sync-google-drive-bootstrap-finalization.ts'
import { getGoogleDriveAutomaticAccessToken } from './sync-google-drive-token-provider.ts'
import { publishNextGoogleDriveCloudChange } from './sync-google-drive-cloud-outbox.ts'
import { receiveGoogleDriveAccountCloudChanges } from './sync-google-drive-account-cloud-receiver.ts'

const DEFAULT_INTERVAL_MS = 60_000
const MAX_PEERS_PER_CYCLE = 50

export function isGoogleDriveSyncConfigured(db: Database.Database): boolean {
  const configured = db.prepare(`
    SELECT
      SUM(CASE WHEN setting_key IN ('google_drive_refresh_token_encrypted', 'google_drive_sync_folder_id')
        AND length(setting_value) > 0 THEN 1 ELSE 0 END) AS legacy,
      SUM(CASE WHEN (setting_key IN ('google_drive_auto_refresh_token_encrypted', 'google_drive_auto_workspace_id')
        AND length(setting_value) > 0) OR
        (setting_key = 'google_drive_auto_sync_ready' AND setting_value = 'true')
        THEN 1 ELSE 0 END) AS automatic
    FROM app_settings
  `).get() as { legacy: number; automatic: number } | undefined
  return configured?.automatic === 3 || configured?.legacy === 2 || configured?.legacy === 2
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
  advanceBootstrapSource?: typeof advanceGoogleDriveBootstrapSourceFinalization
  advanceBootstrapReceiver?: typeof advanceGoogleDriveBootstrapReceiverFinalization
  deliverSyncChange?: typeof deliverNextGoogleDriveSyncChange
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
      if (automaticToken && automaticWorkspaceId && !automaticReady) return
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

      const folder = input.db.prepare(
        "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_sync_folder_id'"
      ).get() as { setting_value: string } | undefined
      if (folder?.setting_value) {
        const sourceRecipients = input.db.prepare(`
          SELECT DISTINCT recipient_device_id
          FROM sync_bootstrap_exports
          WHERE source_device_id = ? AND status IN ('uploaded', 'accepted')
            AND upload_state = 'uploaded'
          ORDER BY recipient_device_id
          LIMIT ?
        `).all(local.setting_value, MAX_PEERS_PER_CYCLE) as { recipient_device_id: string }[]
        for (const item of sourceRecipients) {
          try {
            await (input.advanceBootstrapSource ?? advanceGoogleDriveBootstrapSourceFinalization)({
              db: input.db,
              safeStorage: input.safeStorage,
              storageDirectory: input.storageDirectory,
              folderId: folder.setting_value,
              recipientDeviceId: item.recipient_device_id,
              platform
            })
          } catch (error) {
            input.onError?.(error)
          }
        }

        const reviewSources = input.db.prepare(`
          SELECT DISTINCT source_device_id
          FROM sync_bootstrap_imports
          WHERE recipient_device_id = ? AND review_status = 'receipt_created'
          ORDER BY source_device_id
          LIMIT ?
        `).all(local.setting_value, MAX_PEERS_PER_CYCLE) as { source_device_id: string }[]
        for (const item of reviewSources) {
          try {
            await (input.advanceBootstrapReceiver ?? advanceGoogleDriveBootstrapReceiverFinalization)({
              db: input.db,
              safeStorage: input.safeStorage,
              storageDirectory: input.storageDirectory,
              folderId: folder.setting_value,
              sourceDeviceId: item.source_device_id,
              platform
            })
          } catch (error) {
            input.onError?.(error)
          }
        }
      }

      const peers = input.db.prepare(`
        SELECT d.id
        FROM devices d
        JOIN sync_peer_delivery_state state ON state.peer_device_id = d.id
        JOIN sync_state peer_state ON peer_state.device_id = d.id
        WHERE d.status = 'active' AND state.bootstrap_status = 'ready'
          AND d.id <> ?
        ORDER BY d.id
        LIMIT ?
      `).all(local.setting_value, MAX_PEERS_PER_CYCLE) as { id: string }[]

      for (const peer of peers) {
        try {
          await (input.deliverSyncChange ?? deliverNextGoogleDriveSyncChange)(
            input.db, input.safeStorage, input.storageDirectory, peer.id, platform
          )
        } catch (error) {
          input.onError?.(error)
        }
      }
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
