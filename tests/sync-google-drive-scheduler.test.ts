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


test('automatic scheduler backs off after temporary Drive failures and retries when the delay expires', async () => {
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

  const db = createSettingsDatabase()
  const setting = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
  setting.run('sync_device_id', '11111111-1111-4111-8111-111111111111')
  setting.run('google_drive_auto_refresh_token_encrypted', 'encrypted-account-token')
  setting.run('google_drive_auto_workspace_id', '22222222-2222-4222-8222-222222222222')
  setting.run('google_drive_auto_sync_ready', 'true')
  let clock = 1_000
  let attempts = 0
  const errors: unknown[] = []
  try {
    const scheduler = createGoogleDriveSyncScheduler({
      db,
      safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
      intervalMs: 15_000,
      now: () => clock,
      publishCloudChange: async () => ({ status: 'idle' }),
      receiveCloudChanges: async () => ({
        discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
      }),
      onError: error => errors.push(error),
      getAutomaticAccessToken: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('Google Drive is temporarily unavailable (HTTP 429). Retry later.')
        return 'recovered_google_access_token'
      }
    })

    await scheduler.runScheduled()
    assert.equal(attempts, 1)
    assert.equal(errors.length, 1)

    clock += 29_999
    await scheduler.runScheduled()
    assert.equal(attempts, 1, 'scheduled polling must respect the 30-second first retry delay')

    clock += 1
    await scheduler.runScheduled()
    assert.equal(attempts, 2)
    assert.equal(errors.length, 1)
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'idle')
  } finally {
    db.close()
  }
})

test('manual sync bypasses automatic retry backoff', async () => {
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

  const db = createSettingsDatabase()
  const setting = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)') 
  setting.run('sync_device_id', '11111111-1111-4111-8111-111111111111')
  setting.run('google_drive_auto_refresh_token_encrypted', 'encrypted-account-token')
  setting.run('google_drive_auto_workspace_id', '22222222-2222-4222-8222-222222222222')
  setting.run('google_drive_auto_sync_ready', 'true')
  let attempts = 0
  try {
    const scheduler = createGoogleDriveSyncScheduler({
      db,
      safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
      now: () => 5_000,
      publishCloudChange: async () => ({ status: 'idle' }),
      receiveCloudChanges: async () => ({
        discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
      }),
      getAutomaticAccessToken: async () => {
        attempts += 1
        if (attempts === 1) throw new TypeError('fetch failed')
        return 'recovered_google_access_token'
      }
    })
    await scheduler.runScheduled()
    assert.equal(attempts, 1)
    await scheduler.runScheduled()
    assert.equal(attempts, 1)
    await scheduler.runNow()
    assert.equal(attempts, 2)
  } finally {
    db.close()
  }
})
