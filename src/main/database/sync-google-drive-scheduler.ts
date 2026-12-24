import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { deliverNextGoogleDriveSyncChange } from './sync-google-drive-delivery.ts'

const DEFAULT_INTERVAL_MS = 60_000
const MAX_PEERS_PER_CYCLE = 50

export function isGoogleDriveSyncConfigured(db: Database.Database): boolean {
  const configured = db.prepare(`
    SELECT COUNT(*) AS configured
    FROM app_settings
    WHERE setting_key IN ('google_drive_refresh_token_encrypted', 'google_drive_sync_folder_id')
      AND length(setting_value) > 0
  `).get() as { configured: number } | undefined
  return configured?.configured === 2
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
          await deliverNextGoogleDriveSyncChange(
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
