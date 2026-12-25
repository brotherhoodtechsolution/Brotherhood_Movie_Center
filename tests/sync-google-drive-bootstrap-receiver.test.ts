import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import test from 'node:test'
import { importNextGoogleDriveBootstrapPackage } from '../src/main/database/sync-google-drive-bootstrap-receiver.ts'
import { createAndUploadGoogleDriveBootstrapPackage } from '../src/main/database/sync-google-drive-bootstrap-source.ts'

const sourceDeviceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const recipientDeviceId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function setup(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE sync_state(device_id TEXT PRIMARY KEY, sync_status TEXT NOT NULL);
    CREATE TABLE device_credentials(
      credential_id TEXT PRIMARY KEY, device_id TEXT NOT NULL,
      status TEXT NOT NULL, activated_at TEXT
    );
    CREATE TABLE sync_peer_delivery_state(
      peer_device_id TEXT PRIMARY KEY, bootstrap_status TEXT NOT NULL
    );
  `)
  db.prepare("INSERT INTO app_settings(setting_key, setting_value) VALUES ('sync_device_id', ?)").run(recipientDeviceId)
  db.prepare("INSERT INTO devices(id, status) VALUES (?, 'active')").run(sourceDeviceId)
  db.prepare("INSERT INTO sync_state(device_id, sync_status) VALUES (?, 'idle')").run(sourceDeviceId)
  db.prepare("INSERT INTO sync_peer_delivery_state(peer_device_id, bootstrap_status) VALUES (?, 'pending')").run(sourceDeviceId)
  db.prepare("INSERT INTO device_credentials(credential_id, device_id, status, activated_at) VALUES (?, ?, 'active', '2026-01-01')")
    .run('dddddddd-dddd-4ddd-8ddd-dddddddddddd', sourceDeviceId)
  return db
}

test('bootstrap receiver rejects an approved source with ambiguous active signing credentials before Drive access', async () => {
  const db = setup()
  db.prepare(`
    INSERT INTO device_credentials(credential_id, device_id, status, activated_at)
    VALUES (?, ?, 'active', '2026-02-01')
  `).run('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', sourceDeviceId)
  try {
    await assert.rejects(
      importNextGoogleDriveBootstrapPackage({
        db,
        safeStorage: {} as never,
        folderId: 'valid-folder-id-123',
        sourceDeviceId
      }),
      /exactly one active signing credential/
    )
  } finally {
    db.close()
  }
})


test('bootstrap source rejects an approved recipient with ambiguous active signing credentials before Drive access', async () => {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE sync_state(device_id TEXT PRIMARY KEY, sync_status TEXT NOT NULL);
    CREATE TABLE device_credentials(
      credential_id TEXT PRIMARY KEY, device_id TEXT NOT NULL,
      status TEXT NOT NULL, activated_at TEXT
    );
    CREATE TABLE sync_peer_delivery_state(
      peer_device_id TEXT PRIMARY KEY, bootstrap_status TEXT NOT NULL
    );
  `)
  db.prepare("INSERT INTO app_settings(setting_key, setting_value) VALUES ('sync_device_id', ?)").run(sourceDeviceId)
  db.prepare("INSERT INTO devices(id, status) VALUES (?, 'active')").run(recipientDeviceId)
  db.prepare("INSERT INTO sync_state(device_id, sync_status) VALUES (?, 'idle')").run(recipientDeviceId)
  db.prepare("INSERT INTO sync_peer_delivery_state(peer_device_id, bootstrap_status) VALUES (?, 'pending')").run(recipientDeviceId)
  db.prepare("INSERT INTO device_credentials(credential_id, device_id, status, activated_at) VALUES (?, ?, 'active', '2026-01-01')")
    .run('dddddddd-dddd-4ddd-8ddd-dddddddddddd', recipientDeviceId)
  db.prepare(`
    INSERT INTO device_credentials(credential_id, device_id, status, activated_at)
    VALUES (?, ?, 'active', '2026-02-01')
  `).run('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', recipientDeviceId)
  try {
    await assert.rejects(
      createAndUploadGoogleDriveBootstrapPackage({
        db,
        safeStorage: {} as never,
        folderId: 'valid-folder-id-123',
        recipientDeviceId
      }),
      /exactly one active signing credential/
    )
  } finally {
    db.close()
  }
})
