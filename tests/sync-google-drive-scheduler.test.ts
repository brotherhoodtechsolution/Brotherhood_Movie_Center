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

test('Google Drive background sync requires both encrypted account token and selected folder', () => {
  const db = createSettingsDatabase()
  try {
    assert.equal(isGoogleDriveSyncConfigured(db), false)
    db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run(
      'google_drive_refresh_token_encrypted', 'encrypted-token'
    )
    assert.equal(isGoogleDriveSyncConfigured(db), false)
    db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run(
      'google_drive_sync_folder_id', 'folder_123456789'
    )
    assert.equal(isGoogleDriveSyncConfigured(db), true)
    db.prepare("UPDATE app_settings SET setting_value = '' WHERE setting_key = 'google_drive_sync_folder_id'").run()
    assert.equal(isGoogleDriveSyncConfigured(db), false)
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


test('background scheduler advances approved bootstrap handshakes and only delivers to ready peers', async () => {
  const db = new Database(':memory:')
  const localId = '11111111-1111-4111-8111-111111111111'
  const sourceRecipientId = '22222222-2222-4222-8222-222222222222'
  const receiverSourceId = '33333333-3333-4333-8333-333333333333'
  const readyPeerId = '44444444-4444-4444-8444-444444444444'
  try {
    db.exec(`
      CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
      CREATE TABLE sync_bootstrap_exports (
        source_device_id TEXT NOT NULL, recipient_device_id TEXT NOT NULL,
        status TEXT NOT NULL, upload_state TEXT NOT NULL
      );
      CREATE TABLE sync_bootstrap_imports (
        recipient_device_id TEXT NOT NULL, source_device_id TEXT NOT NULL,
        review_status TEXT NOT NULL
      );
      CREATE TABLE devices (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE sync_peer_delivery_state (
        peer_device_id TEXT PRIMARY KEY, bootstrap_status TEXT NOT NULL
      );
      CREATE TABLE sync_state (device_id TEXT PRIMARY KEY, sync_status TEXT NOT NULL);
    `)
    const setting = db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
    setting.run('sync_device_id', localId)
    setting.run('google_drive_refresh_token_encrypted', 'encrypted-token')
    setting.run('google_drive_sync_folder_id', 'folder_123456789')
    db.prepare(`
      INSERT INTO sync_bootstrap_exports(source_device_id, recipient_device_id, status, upload_state)
      VALUES (?, ?, 'uploaded', 'uploaded')
    `).run(localId, sourceRecipientId)
    db.prepare(`
      INSERT INTO sync_bootstrap_imports(recipient_device_id, source_device_id, review_status)
      VALUES (?, ?, 'receipt_created')
    `).run(localId, receiverSourceId)
    db.prepare('INSERT INTO devices(id, status) VALUES (?, ?)').run(readyPeerId, 'active')
    db.prepare('INSERT INTO sync_peer_delivery_state(peer_device_id, bootstrap_status) VALUES (?, ?)').run(readyPeerId, 'ready')
    db.prepare('INSERT INTO sync_state(device_id, sync_status) VALUES (?, ?)').run(readyPeerId, 'idle')

    const sourceCalls: string[] = []
    const receiverCalls: string[] = []
    const deliveryCalls: string[] = []
    const errors: unknown[] = []
    const scheduler = createGoogleDriveSyncScheduler({
      db,
      safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
      storageDirectory: '/test-only',
      onError: (error) => errors.push(error),
      advanceBootstrapSource: async ({ recipientDeviceId }) => {
        sourceCalls.push(recipientDeviceId)
        throw new Error('temporary source handshake failure')
      },
      advanceBootstrapReceiver: async ({ sourceDeviceId }) => {
        receiverCalls.push(sourceDeviceId)
        return { status: 'awaiting_peer', completedSteps: [] }
      },
      deliverSyncChange: async (_database, _safeStorage, _directory, peerDeviceId) => {
        deliveryCalls.push(peerDeviceId)
      }
    })

    await scheduler.runNow()

    assert.deepEqual(sourceCalls, [sourceRecipientId])
    assert.deepEqual(receiverCalls, [receiverSourceId])
    assert.deepEqual(deliveryCalls, [readyPeerId])
    assert.equal(errors.length, 1)
    assert.match(String(errors[0]), /temporary source handshake failure/)
  } finally {
    db.close()
  }
})
