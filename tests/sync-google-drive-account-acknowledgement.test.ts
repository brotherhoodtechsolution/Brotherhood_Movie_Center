import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { buildGoogleDriveAccountDeviceAcknowledgements } from '../src/main/database/sync-google-drive-account-acknowledgement.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const originId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE sync_state(device_id TEXT PRIMARY KEY, last_server_sequence INTEGER NOT NULL, sync_status TEXT NOT NULL);
    CREATE TABLE sync_cloud_receive_cursors(workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_applied_sequence INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT '2026-12-26 12:00:00', PRIMARY KEY(workspace_id, origin_device_id));
    CREATE TABLE sync_conflict_records(origin_device_id TEXT NOT NULL, resolution_status TEXT NOT NULL);
  `)
  db.prepare("INSERT INTO app_settings VALUES ('sync_device_id', ?)").run(localId)
  return db
}

function addOrigin(db: Database.Database, options: {
  sequence?: number; stateSequence?: number; state?: string; status?: string
} = {}): void {
  const sequence = options.sequence ?? 4
  db.prepare('INSERT INTO devices VALUES (?, ?)').run(originId, options.status ?? 'cloud')
  db.prepare('INSERT INTO sync_state VALUES (?, ?, ?)').run(originId, options.stateSequence ?? sequence, options.state ?? 'idle')
  db.prepare('INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, ?)').run(workspaceId, originId, sequence)
}

test('builds an acknowledgement from a matching durable idle cursor', () => {
  const db = fixture()
  try {
    addOrigin(db)
    assert.deepEqual(buildGoogleDriveAccountDeviceAcknowledgements({
      db, workspaceId, createdAt: '2026-12-26T12:00:00.000Z'
    }), [{
      protocolVersion: 1, workspaceId, acknowledgingDeviceId: localId,
      originDeviceId: originId, highestContiguousSequence: 4,
      createdAt: '2026-12-26T12:00:00.000Z'
    }])
  } finally { db.close() }
})

test('does not acknowledge conflicted, waiting, inactive, or inconsistent origins', () => {
  const db = fixture()
  try {
    addOrigin(db, { state: 'conflict' })
    assert.deepEqual(buildGoogleDriveAccountDeviceAcknowledgements({ db, workspaceId }), [])
    db.prepare('UPDATE sync_state SET sync_status = ?, last_server_sequence = ? WHERE device_id = ?')
      .run('idle', 3, originId)
    assert.deepEqual(buildGoogleDriveAccountDeviceAcknowledgements({ db, workspaceId }), [])
    db.prepare('UPDATE sync_state SET last_server_sequence = 4 WHERE device_id = ?').run(originId)
    db.prepare('UPDATE devices SET status = ? WHERE id = ?').run('inactive', originId)
    assert.deepEqual(buildGoogleDriveAccountDeviceAcknowledgements({ db, workspaceId }), [])
  } finally { db.close() }
})

test('does not acknowledge an origin with a pending conflict record even if its state looks idle', () => {
  const db = fixture()
  try {
    addOrigin(db)
    db.prepare("INSERT INTO sync_conflict_records VALUES (?, 'pending')").run(originId)
    assert.deepEqual(buildGoogleDriveAccountDeviceAcknowledgements({ db, workspaceId }), [])
  } finally { db.close() }
})

test('does not acknowledge local device cursors or sequence zero', () => {
  const db = fixture()
  try {
    db.prepare('INSERT INTO devices VALUES (?, ?)').run(localId, 'active')
    db.prepare('INSERT INTO sync_state VALUES (?, 5, ?)').run(localId, 'idle')
    db.prepare('INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 5)').run(workspaceId, localId)
    assert.deepEqual(buildGoogleDriveAccountDeviceAcknowledgements({ db, workspaceId }), [])
    addOrigin(db, { sequence: 0 })
    assert.deepEqual(buildGoogleDriveAccountDeviceAcknowledgements({ db, workspaceId }), [])
  } finally { db.close() }
})

test('uses the durable cursor timestamp so retries publish identical acknowledgement content', () => {
  const db = fixture()
  try {
    addOrigin(db)
    const first = buildGoogleDriveAccountDeviceAcknowledgements({ db, workspaceId })
    const second = buildGoogleDriveAccountDeviceAcknowledgements({ db, workspaceId })
    assert.deepEqual(first, second)
    assert.equal(first[0].createdAt, '2026-12-26T12:00:00.000Z')
  } finally { db.close() }
})
