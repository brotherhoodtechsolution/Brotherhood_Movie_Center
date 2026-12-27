import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { createGoogleDriveSyncScheduler, isGoogleDriveSyncConfigured } from '../src/main/database/sync-google-drive-scheduler.ts'
import { deferSyncDeliveryUntilAcknowledgement } from '../src/main/database/sync-delivery.ts'

function createSettingsDatabase(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL
    )
  `)
  return db
}

test('Google Drive background sync requires a complete automatic account workspace', () => {
  const db = createSettingsDatabase()
  try {
    assert.equal(isGoogleDriveSyncConfigured(db), false)
    db.exec('DELETE FROM app_settings')
    assert.equal(isGoogleDriveSyncConfigured(db), false)
    const insert = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
    insert.run('google_drive_refresh_token_encrypted', 'legacy-encrypted-token')
    insert.run('google_drive_sync_folder_id', 'legacy-folder')
    assert.equal(isGoogleDriveSyncConfigured(db), false)
    insert.run('google_drive_auto_refresh_token_encrypted', 'encrypted-account-token')
    insert.run('google_drive_auto_workspace_id', '22222222-2222-4222-8222-222222222222')
    assert.equal(isGoogleDriveSyncConfigured(db), false)
    insert.run('google_drive_auto_sync_ready', 'false')
    assert.equal(isGoogleDriveSyncConfigured(db), false)
    db.prepare("UPDATE app_settings SET setting_value = 'true' WHERE setting_key = 'google_drive_auto_sync_ready'").run()
    assert.equal(isGoogleDriveSyncConfigured(db), true)
  } finally {
    db.close()
  }
})

test('successful cloud upload waits for acknowledgement without recording a delivery failure', () => {
  const db = new Database(':memory:')
  try {
    db.exec(`
      CREATE TABLE sync_deliveries (
        peer_device_id TEXT NOT NULL,
        change_id TEXT NOT NULL,
        delivery_status TEXT NOT NULL,
        lease_expires_at TEXT,
        last_error TEXT,
        attempt_count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (peer_device_id, change_id)
      );
      CREATE TABLE sync_queue (id TEXT PRIMARY KEY, sync_status TEXT NOT NULL);
      INSERT INTO sync_deliveries(peer_device_id, change_id, delivery_status, last_error, attempt_count)
      VALUES ('peer', 'change', 'processing', 'old error', 2);
      INSERT INTO sync_queue(id, sync_status) VALUES ('change', 'failed');
    `)
    deferSyncDeliveryUntilAcknowledgement(
      db as unknown as Parameters<typeof deferSyncDeliveryUntilAcknowledgement>[0],
      'peer',
      'change',
      60_000,
      new Date('2026-12-24T12:00:00.000Z')
    )
    const delivery = db.prepare('SELECT * FROM sync_deliveries').get() as {
      delivery_status: string
      lease_expires_at: string
      last_error: string | null
      attempt_count: number
    }
    const queue = db.prepare('SELECT sync_status FROM sync_queue').get() as { sync_status: string }
    assert.equal(delivery.delivery_status, 'processing')
    assert.equal(delivery.lease_expires_at, '2026-12-24 12:01:00.000')
    assert.equal(delivery.last_error, null)
    assert.equal(delivery.attempt_count, 2)
    assert.equal(queue.sync_status, 'pending')
  } finally {
    db.close()
  }
})



test('automatic account workspace scheduler publishes queued changes and receives cloud changes without peer delivery', async () => {
  const db = createSettingsDatabase()
  const localId = '11111111-1111-4111-8111-111111111111'
  const workspaceId = '22222222-2222-4222-8222-222222222222'
  try {
    const setting = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
    setting.run('sync_device_id', localId)
    setting.run('google_drive_auto_refresh_token_encrypted', 'encrypted-account-token')
    setting.run('google_drive_auto_workspace_id', workspaceId)
    setting.run('google_drive_auto_sync_ready', 'true')
    db.exec(`
      CREATE TABLE devices (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE sync_state (device_id TEXT PRIMARY KEY, last_server_sequence INTEGER NOT NULL, sync_status TEXT NOT NULL);
      CREATE TABLE sync_cloud_receive_cursors (workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_applied_sequence INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT '2026-12-26 12:00:00', PRIMARY KEY(workspace_id, origin_device_id));
      CREATE TABLE sync_conflict_records (origin_device_id TEXT NOT NULL, resolution_status TEXT NOT NULL);
      CREATE TABLE sync_queue (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        device_sequence INTEGER NOT NULL
      );
      CREATE TABLE sync_cloud_publications (change_id TEXT PRIMARY KEY);
      CREATE TABLE sync_cloud_snapshot_source_baselines (
        workspace_id TEXT NOT NULL,
        origin_device_id TEXT NOT NULL,
        last_sequence INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, origin_device_id)
      );
    `)
    const published: string[] = []
    const received: string[] = []
    const errors: unknown[] = []
    const scheduler = createGoogleDriveSyncScheduler({
      db,
      safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
      onError: error => errors.push(error),
      getAutomaticAccessToken: async () => 'fresh_google_access_token_for_test',
      publishCloudChange: async input => {
        published.push(input.workspaceId)
        return published.length === 1 ? { status: 'published', changeId: 'a'.repeat(32), reference: {
          fileId: 'drive_file_123456789', changeId: 'a'.repeat(32),
          originDeviceId: localId, deviceSequence: 1, digest: '1'.repeat(64)
        } } : { status: 'idle' }
      },
      receiveCloudChanges: async input => {
        received.push(input.workspaceId)
        return { discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0 }
      },
      deliverSyncChange: async () => { throw new Error('legacy peer delivery must not run in account mode') }
    })
    await scheduler.runNow()
    assert.deepEqual(published, [workspaceId, workspaceId])
    assert.deepEqual(received, [workspaceId])
    assert.deepEqual(errors, [])
    const status = db.prepare(`
      SELECT setting_key, setting_value FROM app_settings
      WHERE setting_key IN ('google_drive_auto_sync_state', 'google_drive_auto_last_success_at',
        'google_drive_auto_last_published_count', 'google_drive_auto_last_received_count')
    `).all() as { setting_key: string; setting_value: string }[]
    const saved = new Map(status.map(item => [item.setting_key, item.setting_value]))
    assert.equal(saved.get('google_drive_auto_sync_state'), 'idle')
    assert.ok(saved.get('google_drive_auto_last_success_at'))
    assert.equal(saved.get('google_drive_auto_last_published_count'), '1')
    assert.equal(saved.get('google_drive_auto_last_received_count'), '0')
  } finally { db.close() }
})


test('automatic account scheduler records a recoverable error state when cloud sync fails', async () => {
  const db = createSettingsDatabase()
  const setting = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
  setting.run('sync_device_id', '11111111-1111-4111-8111-111111111111')
  setting.run('google_drive_auto_refresh_token_encrypted', 'encrypted-account-token')
  setting.run('google_drive_auto_workspace_id', '22222222-2222-4222-8222-222222222222')
  setting.run('google_drive_auto_sync_ready', 'true')
  const errors: unknown[] = []
  try {
    const scheduler = createGoogleDriveSyncScheduler({
      db,
      safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
      onError: error => errors.push(error),
      getAutomaticAccessToken: async () => { throw new Error('Google authorization expired') }
    })
    await scheduler.runNow()
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    const lastError = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_error'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'error')
    assert.equal(lastError.setting_value, 'Google authorization expired')
    assert.equal(errors.length, 1)
  } finally {
    db.close()
  }
})


test('automatic account scheduler retries queued work after an offline request recovers', async () => {
  const db = createSettingsDatabase()
  const localId = '11111111-1111-4111-8111-111111111111'
  const workspaceId = '22222222-2222-4222-8222-222222222222'
  const setting = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
  setting.run('sync_device_id', localId)
  setting.run('google_drive_auto_refresh_token_encrypted', 'encrypted-account-token')
  setting.run('google_drive_auto_workspace_id', workspaceId)
  setting.run('google_drive_auto_sync_ready', 'true')
  db.exec(`
    CREATE TABLE devices (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE sync_state (device_id TEXT PRIMARY KEY, last_server_sequence INTEGER NOT NULL, sync_status TEXT NOT NULL);
    CREATE TABLE sync_cloud_receive_cursors (workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_applied_sequence INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT '2026-12-26 12:00:00', PRIMARY KEY(workspace_id, origin_device_id));
    CREATE TABLE sync_conflict_records (origin_device_id TEXT NOT NULL, resolution_status TEXT NOT NULL);
    CREATE TABLE sync_queue (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, device_sequence INTEGER NOT NULL);
    CREATE TABLE sync_cloud_publications (change_id TEXT PRIMARY KEY);
    CREATE TABLE sync_cloud_snapshot_source_baselines (
      workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_sequence INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, origin_device_id)
    );
  `)
  let tokenAttempts = 0
  let receiveAttempts = 0
  const errors: unknown[] = []
  try {
    const scheduler = createGoogleDriveSyncScheduler({
      db,
      safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
      onError: error => errors.push(error),
      getAutomaticAccessToken: async () => {
        tokenAttempts += 1
        if (tokenAttempts === 1) throw new TypeError('fetch failed')
        return 'recovered_google_access_token'
      },
      publishCloudChange: async () => ({ status: 'idle' }),
      receiveCloudChanges: async () => {
        receiveAttempts += 1
        return { discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0 }
      }
    })

    await scheduler.runNow()
    let state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'offline')
    assert.equal(receiveAttempts, 0)

    // The next scheduled/manual poll reuses the same scheduler and retries the
    // durable local queue; it does not require reconnecting the Google account.
    await scheduler.runNow()
    state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'idle')
    assert.equal(tokenAttempts, 2)
    assert.equal(receiveAttempts, 1)
    assert.equal(errors.length, 1)
  } finally {
    db.close()
  }
})


test('scheduler performs its first eligible sync immediately on startup', async () => {
  const db = createSettingsDatabase()
  const setting = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
  setting.run('sync_device_id', '11111111-1111-4111-8111-111111111111')
  setting.run('google_drive_auto_refresh_token_encrypted', 'encrypted-account-token')
  setting.run('google_drive_auto_workspace_id', '22222222-2222-4222-8222-222222222222')
  setting.run('google_drive_auto_sync_ready', 'true')
  createAccountSyncTables(db)
  let attempts = 0
  let signalStarted!: () => void
  const started = new Promise<void>(resolve => { signalStarted = resolve })
  const scheduler = createGoogleDriveSyncScheduler({
    db,
    safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
    getAutomaticAccessToken: async () => {
      attempts += 1
      signalStarted()
      return 'startup_google_access_token'
    },
    publishCloudChange: async () => ({ status: 'idle' }),
    receiveCloudChanges: async () => ({
      discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
    })
  })
  try {
    scheduler.start()
    await Promise.race([
      started,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Startup sync did not begin immediately.')), 1_000))
    ])
    await scheduler.stop()
    assert.equal(attempts, 1)
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'idle')
  } finally {
    await scheduler.stop()
    db.close()
  }
})

function createAccountSyncTables(db: Database.Database): void {
  db.exec(`
    CREATE TABLE devices (id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE sync_state (device_id TEXT PRIMARY KEY, last_server_sequence INTEGER NOT NULL, sync_status TEXT NOT NULL);
    CREATE TABLE sync_cloud_receive_cursors (workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_applied_sequence INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT '2026-12-26 12:00:00', PRIMARY KEY(workspace_id, origin_device_id));
    CREATE TABLE sync_conflict_records (origin_device_id TEXT NOT NULL, resolution_status TEXT NOT NULL);
    CREATE TABLE sync_queue (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, device_sequence INTEGER NOT NULL);
    CREATE TABLE sync_cloud_publications (change_id TEXT PRIMARY KEY);
    CREATE TABLE sync_cloud_snapshot_source_baselines (
      workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_sequence INTEGER NOT NULL,
      PRIMARY KEY (workspace_id, origin_device_id)
    );
  `)
}

test('automatic retry deadline survives scheduler restart and clears after recovery', async () => {
  const db = createSettingsDatabase()
  const setting = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
  setting.run('sync_device_id', '11111111-1111-4111-8111-111111111111')
  setting.run('google_drive_auto_refresh_token_encrypted', 'encrypted-account-token')
  setting.run('google_drive_auto_workspace_id', '22222222-2222-4222-8222-222222222222')
  setting.run('google_drive_auto_sync_ready', 'true')
  createAccountSyncTables(db)
  let clock = 1_000
  let attempts = 0
  const errors: unknown[] = []
  const dependencies = {
    publishCloudChange: async () => ({ status: 'idle' as const }),
    receiveCloudChanges: async () => ({
      discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
    }),
    getAutomaticAccessToken: async () => {
      attempts += 1
      if (attempts === 1) throw new Error('Google Drive is temporarily unavailable (HTTP 429). Retry later.')
      return 'recovered_google_access_token'
    }
  }
  try {
    const firstScheduler = createGoogleDriveSyncScheduler({
      db,
      safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
      intervalMs: 15_000,
      now: () => clock,
      random: () => 0.5,
      ...dependencies,
      onError: error => errors.push(error)
    })

    await firstScheduler.runScheduled()
    assert.equal(attempts, 1)
    assert.equal(errors.length, 1)
    const savedRetry = db.prepare(`
      SELECT setting_key, setting_value FROM app_settings
      WHERE setting_key IN ('google_drive_auto_retry_failure_count', 'google_drive_auto_retry_after')
    `).all() as { setting_key: string; setting_value: string }[]
    const retryState = new Map(savedRetry.map(item => [item.setting_key, item.setting_value]))
    assert.equal(retryState.get('google_drive_auto_retry_failure_count'), '1')
    assert.equal(retryState.get('google_drive_auto_retry_after'), '31000')

    // A fresh scheduler instance simulates an application restart while the
    // same durable SQLite settings remain available.
    const restartedScheduler = createGoogleDriveSyncScheduler({
      db,
      safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
      intervalMs: 15_000,
      now: () => clock,
      random: () => 0.5,
      ...dependencies,
      onError: error => errors.push(error)
    })
    clock += 29_999
    await restartedScheduler.runScheduled()
    assert.equal(attempts, 1, 'restarted scheduler must restore and respect the saved retry deadline')

    clock += 1
    await restartedScheduler.runScheduled()
    assert.equal(attempts, 2)
    assert.equal(errors.length, 1)
    const remaining = db.prepare(`
      SELECT COUNT(*) AS count FROM app_settings
      WHERE setting_key IN ('google_drive_auto_retry_failure_count', 'google_drive_auto_retry_after')
    `).get() as { count: number }
    assert.equal(remaining.count, 0, 'successful sync must clear persisted retry state')
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'idle')
  } finally {
    db.close()
  }
})

test('manual sync bypasses a retry deadline restored after scheduler restart', async () => {
  const db = createSettingsDatabase()
  const setting = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
  setting.run('sync_device_id', '11111111-1111-4111-8111-111111111111')
  setting.run('google_drive_auto_refresh_token_encrypted', 'encrypted-account-token')
  setting.run('google_drive_auto_workspace_id', '22222222-2222-4222-8222-222222222222')
  setting.run('google_drive_auto_sync_ready', 'true')
  createAccountSyncTables(db)
  let attempts = 0
  try {
    const dependencies = {
      now: () => 5_000,
      publishCloudChange: async () => ({ status: 'idle' as const }),
      receiveCloudChanges: async () => ({
        discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
      }),
      getAutomaticAccessToken: async () => {
        attempts += 1
        if (attempts === 1) throw new TypeError('fetch failed')
        return 'recovered_google_access_token'
      }
    }
    const firstScheduler = createGoogleDriveSyncScheduler({
      db,
      safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
      ...dependencies
    })
    await firstScheduler.runScheduled()
    assert.equal(attempts, 1)

    const restartedScheduler = createGoogleDriveSyncScheduler({
      db,
      safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
      ...dependencies
    })
    await restartedScheduler.runScheduled()
    assert.equal(attempts, 1, 'automatic retry must respect the restored deadline')
    await restartedScheduler.runNow()
    assert.equal(attempts, 2, 'manual retry must bypass the restored deadline')
    const remaining = db.prepare(`
      SELECT COUNT(*) AS count FROM app_settings
      WHERE setting_key IN ('google_drive_auto_retry_failure_count', 'google_drive_auto_retry_after')
    `).get() as { count: number }
    assert.equal(remaining.count, 0)
  } finally {
    db.close()
  }
})

test('scheduler clears an in-memory retry deadline when account setup resets persisted retry state', async () => {
  const db = createSettingsDatabase()
  const setting = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
  setting.run('sync_device_id', '11111111-1111-4111-8111-111111111111')
  setting.run('google_drive_auto_refresh_token_encrypted', 'encrypted-account-token')
  setting.run('google_drive_auto_workspace_id', '22222222-2222-4222-8222-222222222222')
  setting.run('google_drive_auto_sync_ready', 'true')
  createAccountSyncTables(db)
  let attempts = 0
  try {
    const scheduler = createGoogleDriveSyncScheduler({
      db,
      safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
      now: () => 5_000,
      getAutomaticAccessToken: async () => {
        attempts += 1
        if (attempts === 1) throw new TypeError('fetch failed')
        return 'reconnected_google_access_token'
      },
      publishCloudChange: async () => ({ status: 'idle' }),
      receiveCloudChanges: async () => ({
        discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
      })
    })

    await scheduler.runScheduled()
    assert.equal(attempts, 1)
    const savedRetry = db.prepare(
      "SELECT COUNT(*) AS count FROM app_settings WHERE setting_key IN ('google_drive_auto_retry_failure_count', 'google_drive_auto_retry_after')"
    ).get() as { count: number }
    assert.equal(savedRetry.count, 2)

    // Simulate account setup completing while the scheduler remains alive.
    db.prepare(
      "DELETE FROM app_settings WHERE setting_key IN ('google_drive_auto_retry_failure_count', 'google_drive_auto_retry_after')"
    ).run()
    await scheduler.runScheduled()

    assert.equal(attempts, 2, 'a cleared persisted deadline must not remain active in scheduler memory')
    const remainingRetry = db.prepare(
      "SELECT COUNT(*) AS count FROM app_settings WHERE setting_key IN ('google_drive_auto_retry_failure_count', 'google_drive_auto_retry_after')"
    ).get() as { count: number }
    assert.equal(remainingRetry.count, 0)
  } finally {
    db.close()
  }
})

test('automatic retry backoff jitters within the bounded window', async () => {
  for (const scenario of [
    { random: 0, expectedRetryAt: '25000' },
    { random: 0.999999, expectedRetryAt: '37000' }
  ]) {
    const db = createSettingsDatabase()
    const setting = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
    setting.run('sync_device_id', '11111111-1111-4111-8111-111111111111')
    setting.run('google_drive_auto_refresh_token_encrypted', 'encrypted-account-token')
    setting.run('google_drive_auto_workspace_id', '22222222-2222-4222-8222-222222222222')
    setting.run('google_drive_auto_sync_ready', 'true')
    try {
      const scheduler = createGoogleDriveSyncScheduler({
        db,
        safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
        now: () => 1_000,
        random: () => scenario.random,
        getAutomaticAccessToken: async () => {
          throw new Error('Google Drive is temporarily unavailable (HTTP 429). Retry later.')
        }
      })
      await scheduler.runScheduled()
      const retryAt = db.prepare(
        "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_retry_after'"
      ).get() as { setting_value: string }
      assert.equal(retryAt.setting_value, scenario.expectedRetryAt)
    } finally {
      db.close()
    }
  }
})
