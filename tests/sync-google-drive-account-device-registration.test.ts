import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { buildGoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'

const workspaceA = '33333333-3333-4333-8333-333333333333'
const workspaceB = '44444444-4444-4444-8444-444444444444'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, device_name TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE sync_cloud_account_device_registrations (
      workspace_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      registration_generation INTEGER NOT NULL DEFAULT 1 CHECK (registration_generation > 0),
      device_name TEXT NOT NULL,
      protocol_version INTEGER NOT NULL DEFAULT 1 CHECK (protocol_version = 1),
      supported_entity_types TEXT NOT NULL,
      registered_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired', 'recovery-required')),
      PRIMARY KEY (workspace_id, device_id, registration_generation)
    );
  `)
  db.prepare("INSERT INTO app_settings VALUES ('sync_device_id', ?)").run(localId)
  db.prepare("INSERT INTO devices VALUES (?, ?, 'active')").run(localId, 'Main Computer')
  return db
}

test('creates a stable account registration for the local installation', () => {
  const db = fixture()
  try {
    const first = buildGoogleDriveAccountDeviceRegistration({
      db, workspaceId: workspaceA, registeredAt: '2026-12-26T12:00:00.000Z'
    })
    const second = buildGoogleDriveAccountDeviceRegistration({
      db, workspaceId: workspaceA, registeredAt: '2026-12-27T12:00:00.000Z'
    })
    assert.deepEqual(second, first)
    assert.equal(first.deviceId, localId)
    assert.equal(first.registrationGeneration, 1)
    assert.equal(first.deviceName, 'Main Computer')
    assert.equal(first.registeredAt, '2026-12-26T12:00:00.000Z')
    assert.deepEqual(first.supportedEntityTypes, [
      'bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'
    ])
  } finally { db.close() }
})

test('keeps registrations separate between different workspaces', () => {
  const db = fixture()
  try {
    buildGoogleDriveAccountDeviceRegistration({ db, workspaceId: workspaceA })
    buildGoogleDriveAccountDeviceRegistration({ db, workspaceId: workspaceB })
    const rows = db.prepare(
      'SELECT workspace_id FROM sync_cloud_account_device_registrations ORDER BY workspace_id'
    ).all() as { workspace_id: string }[]
    assert.deepEqual(rows.map(row => row.workspace_id), [workspaceA, workspaceB])
  } finally { db.close() }
})

test('does not silently reactivate a retired device registration', () => {
  const db = fixture()
  try {
    buildGoogleDriveAccountDeviceRegistration({ db, workspaceId: workspaceA })
    db.prepare(`
      UPDATE sync_cloud_account_device_registrations
      SET status = 'retired' WHERE workspace_id = ? AND device_id = ?
    `).run(workspaceA, localId)
    assert.throws(
      () => buildGoogleDriveAccountDeviceRegistration({ db, workspaceId: workspaceA }),
      /registration conflicts/
    )
  } finally { db.close() }
})

test('rejects a local device name change rather than silently changing an immutable registration', () => {
  const db = fixture()
  try {
    buildGoogleDriveAccountDeviceRegistration({ db, workspaceId: workspaceA })
    db.prepare('UPDATE devices SET device_name = ? WHERE id = ?').run('Renamed Computer', localId)
    assert.throws(
      () => buildGoogleDriveAccountDeviceRegistration({ db, workspaceId: workspaceA }),
      /registration conflicts/
    )
  } finally { db.close() }
})

test('rejects invalid workspace and missing local device identity', () => {
  const db = fixture()
  try {
    assert.throws(() => buildGoogleDriveAccountDeviceRegistration({ db, workspaceId: 'invalid' }), /workspace identity/)
    db.prepare("DELETE FROM app_settings WHERE setting_key = 'sync_device_id'").run()
    assert.throws(() => buildGoogleDriveAccountDeviceRegistration({ db, workspaceId: workspaceA }), /identity is unavailable/)
  } finally { db.close() }
})
