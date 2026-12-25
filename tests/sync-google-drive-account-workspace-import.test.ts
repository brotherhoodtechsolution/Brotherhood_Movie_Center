import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import { createSyncBootstrapSnapshot, importSyncBootstrapSnapshot } from '../src/main/database/sync-bootstrap.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const driveFileId = 'drive_file_123456789'
const fileSha256 = 'a'.repeat(64)

function createDatabase(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  initializeDatabase(db)
  runMigrations(db)
  return db
}

function deviceId(db: Database.Database): string {
  const row = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as { setting_value: string }
  return row.setting_value
}

test('account workspace restore seeds the source cursor at the snapshot sequence without local echo events', () => {
  const source = createDatabase()
  const receiver = createDatabase()
  try {
    source.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2018, 2, 3)').run()
    const snapshot = createSyncBootstrapSnapshot(source)
    const receiverId = deviceId(receiver)

    const imported = importSyncBootstrapSnapshot(receiver, snapshot, undefined, {
      workspaceId,
      driveFileId,
      fileSha256
    })

    assert.equal(imported.snapshotId, snapshot.snapshotId)
    assert.equal(imported.businessDays, 1)
    assert.equal(deviceId(receiver), receiverId)
    assert.notEqual(receiverId, snapshot.sourceDeviceId)

    const sourceDevice = receiver.prepare('SELECT status FROM devices WHERE id = ?').get(snapshot.sourceDeviceId) as { status: string }
    const sourceState = receiver.prepare('SELECT last_server_sequence, sync_status FROM sync_state WHERE device_id = ?').get(snapshot.sourceDeviceId) as { last_server_sequence: number; sync_status: string }
    const cursor = receiver.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?').get(workspaceId, snapshot.sourceDeviceId) as { last_applied_sequence: number }
    const receipt = receiver.prepare('SELECT drive_file_id, source_last_sequence, file_sha256 FROM sync_cloud_snapshot_imports WHERE workspace_id = ? AND snapshot_id = ?').get(workspaceId, snapshot.snapshotId) as { drive_file_id: string; source_last_sequence: number; file_sha256: string }
    const queue = receiver.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }

    assert.equal(sourceDevice.status, 'cloud')
    assert.equal(sourceState.last_server_sequence, snapshot.sourceLastSequence)
    assert.equal(sourceState.sync_status, 'idle')
    assert.equal(cursor.last_applied_sequence, snapshot.sourceLastSequence)
    assert.equal(receipt.drive_file_id, driveFileId)
    assert.equal(receipt.source_last_sequence, snapshot.sourceLastSequence)
    assert.equal(receipt.file_sha256, fileSha256)
    assert.equal(queue.count, 0)
  } finally {
    source.close()
    receiver.close()
  }
})

test('account workspace restore refuses a non-empty receiver without changing its business records or cursors', () => {
  const source = createDatabase()
  const receiver = createDatabase()
  try {
    source.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2019, 3, 4)').run()
    const snapshot = createSyncBootstrapSnapshot(source)

    receiver.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2020, 4, 5)').run()
    const before = receiver.prepare('SELECT ethiopian_year, ethiopian_month, ethiopian_day, sync_id, version FROM business_days ORDER BY id').all()

    assert.throws(() => importSyncBootstrapSnapshot(receiver, snapshot, undefined, {
      workspaceId,
      driveFileId,
      fileSha256
    }), /no business history/)

    const after = receiver.prepare('SELECT ethiopian_year, ethiopian_month, ethiopian_day, sync_id, version FROM business_days ORDER BY id').all()
    const imports = receiver.prepare('SELECT COUNT(*) AS count FROM sync_cloud_snapshot_imports').get() as { count: number }
    const cursors = receiver.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_cursors').get() as { count: number }

    assert.deepEqual(after, before)
    assert.equal(imports.count, 0)
    assert.equal(cursors.count, 0)
  } finally {
    source.close()
    receiver.close()
  }
})
