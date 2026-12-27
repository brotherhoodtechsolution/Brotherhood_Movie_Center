import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import {
  createGoogleDriveAccountSetupRecovery
} from '../src/main/database/sync-google-drive-account-setup-recovery.ts'
import type { SecureStorageAdapter } from '../src/main/database/sync-device-key-storage.ts'

function fixture(): Database.Database {
  const db = new Database(':memory:')
  initializeDatabase(db)
  runMigrations(db)
  return db
}

const storage = {} as SecureStorageAdapter

test('retries interrupted setup with bounded backoff and starts sync after recovery', async () => {
  const db = fixture()
  try {
    let now = 1_000
    let attempts = 0
    let syncStarts = 0
    const errors: unknown[] = []
    const recovery = createGoogleDriveAccountSetupRecovery({
      db,
      safeStorage: storage,
      storageDirectory: 'secure-sync',
      intervalMs: 1_000,
      now: () => now,
      random: () => 0.5,
      resumeSetup: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('temporary network failure')
        return { status: 'resumed', workspaceId: '33333333-3333-4333-8333-333333333333' }
      },
      runSyncNow: async () => { syncStarts += 1 },
      onError: error => errors.push(error)
    })

    await recovery.runScheduled()
    assert.equal(attempts, 1)
    assert.equal(errors.length, 1)
    await recovery.runScheduled()
    assert.equal(attempts, 1, 'retry must respect its backoff deadline')

    now = 3_000
    await recovery.runScheduled()
    assert.equal(attempts, 2)
    assert.equal(syncStarts, 1)
    assert.equal(recovery.isRunning(), false)
    await recovery.runScheduled()
    assert.equal(attempts, 2, 'successful setup must not be repeated')
  } finally {
    db.close()
  }
})

test('keeps polling after startup with no account and recovers a later connection in the same session', async () => {
  const db = fixture()
  try {
    let attempts = 0
    let syncStarts = 0
    const recovery = createGoogleDriveAccountSetupRecovery({
      db,
      safeStorage: storage,
      storageDirectory: 'secure-sync',
      intervalMs: 1_000,
      resumeSetup: async () => {
        attempts += 1
        return attempts === 1
          ? { status: 'skipped', reason: 'credentials-incomplete' }
          : { status: 'resumed', workspaceId: '33333333-3333-4333-8333-333333333333' }
      },
      runSyncNow: async () => { syncStarts += 1 }
    })

    await recovery.runScheduled()
    assert.equal(attempts, 1)
    await recovery.runScheduled()
    assert.equal(attempts, 2, 'a later saved account must be picked up without restarting')
    assert.equal(syncStarts, 1)
    await recovery.runScheduled()
    assert.equal(attempts, 2, 'completed setup must not be repeated')
  } finally {
    db.close()
  }
})

test('does not repeat account setup when only the first post-recovery sync fails', async () => {
  const db = fixture()
  try {
    let attempts = 0
    let syncAttempts = 0
    const errors: unknown[] = []
    const recovery = createGoogleDriveAccountSetupRecovery({
      db,
      safeStorage: storage,
      storageDirectory: 'secure-sync',
      intervalMs: 1_000,
      resumeSetup: async () => {
        attempts += 1
        return { status: 'resumed', workspaceId: '33333333-3333-4333-8333-333333333333' }
      },
      runSyncNow: async () => {
        syncAttempts += 1
        throw new Error('sync request failed')
      },
      onError: error => errors.push(error)
    })
    await recovery.runScheduled()
    await recovery.runScheduled()
    assert.equal(attempts, 1)
    assert.equal(syncAttempts, 1)
    assert.equal(errors.length, 1)
    assert.equal(recovery.isRunning(), false)
  } finally {
    db.close()
  }
})
