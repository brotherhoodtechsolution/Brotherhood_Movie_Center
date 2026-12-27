import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import {
  resumeGoogleDriveAccountSetupAtStartup,
  type ResumeGoogleDriveStartupSetupResult
} from './sync-google-drive-account-startup.ts'

const DEFAULT_INTERVAL_MS = 15_000
const MAX_RETRY_DELAY_MS = 15 * 60_000

export interface GoogleDriveAccountSetupRecovery {
  start(): void
  stop(): Promise<void>
  runNow(): Promise<void>
  runScheduled(): Promise<void>
  isRunning(): boolean
}

/**
 * Retries an interrupted OAuth/workspace setup while the app remains open.
 * This is deliberately separate from the normal sync scheduler: sync is not
 * marked ready until workspace restore and device registration both complete.
 */
export function createGoogleDriveAccountSetupRecovery(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  recoveryDirectory?: string
  intervalMs?: number
  now?: () => number
  random?: () => number
  resumeSetup?: typeof resumeGoogleDriveAccountSetupAtStartup
  runSyncNow?: () => Promise<void>
  onError?: (error: unknown) => void
}): GoogleDriveAccountSetupRecovery {
  const intervalMs = input.intervalMs ?? DEFAULT_INTERVAL_MS
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 15 * 60_000) {
    throw new Error('Google Drive setup recovery interval must be between 1 second and 15 minutes.')
  }
  const now = input.now ?? Date.now
  const random = input.random ?? Math.random
  const resumeSetup = input.resumeSetup ?? resumeGoogleDriveAccountSetupAtStartup
  let timer: ReturnType<typeof setInterval> | null = null
  let activeRun: Promise<void> | null = null
  let failures = 0
  let nextAttemptAt = 0
  let terminal = false

  const clearTimer = (): void => {
    if (timer) clearInterval(timer)
    timer = null
  }

  const run = async (force: boolean): Promise<void> => {
    if (activeRun) return activeRun
    if (terminal) return
    if (!force && now() < nextAttemptAt) return
    const task = (async () => {
      try {
        const result: ResumeGoogleDriveStartupSetupResult = await resumeSetup({
          db: input.db,
          safeStorage: input.safeStorage,
          storageDirectory: input.storageDirectory,
          ...(input.recoveryDirectory ? { recoveryDirectory: input.recoveryDirectory } : {})
        })
        if (result.status === 'already-ready') {
          terminal = true
          clearTimer()
          return
        }
        if (result.status === 'skipped') {
          // No account may be connected yet when the app starts. Keep the
          // lightweight poll alive so a connection created later in this same
          // session can still recover automatically without an app restart.
          failures = 0
          nextAttemptAt = 0
          return
        }
        failures = 0
        nextAttemptAt = 0
        terminal = true
        clearTimer()
        try {
          await input.runSyncNow?.()
        } catch (error) {
          // Setup is complete. The independent sync scheduler will retry cloud
          // publication; do not repeat OAuth, restore, or device registration.
          input.onError?.(error)
        }
      } catch (error) {
        failures = Math.min(failures + 1, 10)
        const baseDelay = Math.min(intervalMs * (2 ** failures), MAX_RETRY_DELAY_MS)
        const sample = random()
        const normalized = Number.isFinite(sample)
          ? Math.min(Math.max(sample, 0), 1 - Number.EPSILON)
          : 0.5
        nextAttemptAt = now() + Math.min(
          Math.round(baseDelay * (0.8 + normalized * 0.4)),
          MAX_RETRY_DELAY_MS
        )
        input.onError?.(error)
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
      if (timer || terminal) return
      timer = setInterval(() => { void run(false).catch(error => input.onError?.(error)) }, intervalMs)
      timer.unref?.()
      void run(false).catch(error => input.onError?.(error))
    },
    stop: async () => {
      clearTimer()
      await activeRun
    },
    runNow: () => run(true),
    runScheduled: () => run(false),
    isRunning: () => timer !== null
  }
}
