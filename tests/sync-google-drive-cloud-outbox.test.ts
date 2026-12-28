import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { mapLocalQueueRowToCloudChange, publishGoogleDriveCloudChangesBatch } from '../src/main/database/sync-google-drive-cloud-outbox.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const deviceId = '11111111-1111-4111-8111-111111111111'
const row = {
  id: '0123456789abcdef0123456789abcdef',
  origin_device_id: deviceId,
  device_sequence: 7,
  protocol_version: 1,
  entity_type: 'transaction',
  entity_sync_id: '22222222-2222-4222-8222-222222222222',
  operation: 'INSERT',
  entity_version: 1,
  payload: JSON.stringify({ syncId: '22222222-2222-4222-8222-222222222222', version: 1, amountPaid: 25 }),
  created_at: '2026-12-25 10:00:00'
}

test('maps a local journal row into the account cloud journal envelope', () => {
  const result = mapLocalQueueRowToCloudChange(row, workspaceId, deviceId)
  assert.equal(result.changeId, row.id)
  assert.equal(result.originDeviceId, deviceId)
  assert.equal(result.deviceSequence, 7)
  assert.equal(result.createdAt, '2026-12-25T10:00:00.000Z')
  assert.equal(result.payload.amountPaid, 25)
})

test('publishes manual order events through the cloud outbox protocol', () => {
  const orderId = '55555555-5555-4555-8555-555555555555'
  const orderRow = {
    ...row,
    entity_type: 'order',
    entity_sync_id: orderId,
    payload: JSON.stringify({
      syncId: orderId,
      version: 1,
      customerName: 'Customer',
      itemDescription: 'Movie',
      status: 'pending'
    })
  }
  const result = mapLocalQueueRowToCloudChange(orderRow, workspaceId, deviceId)
  assert.equal(result.entityType, 'order')
  assert.equal(result.entitySyncId, orderId)
})

test('accepts canonical legacy entity IDs generated before RFC 4122 bits were set', () => {
  const legacyId = 'aaaaaaaa-bbbb-0000-0000-cccccccccccc'
  const legacyRow = {
    ...row,
    entity_sync_id: legacyId,
    payload: JSON.stringify({ syncId: legacyId, version: 1 })
  }
  const result = mapLocalQueueRowToCloudChange(legacyRow, workspaceId, deviceId)
  assert.equal(result.entitySyncId, legacyId)
})

test('rejects legacy unsequenced rows instead of silently publishing them', () => {
  assert.throws(() => mapLocalQueueRowToCloudChange({ ...row, device_sequence: 0 }, workspaceId, deviceId), /invalid cloud publication metadata/)
})

test('rejects a queue row attributed to another device', () => {
  assert.throws(() => mapLocalQueueRowToCloudChange({ ...row, origin_device_id: '44444444-4444-4444-8444-444444444444' }, workspaceId, deviceId), /invalid cloud publication metadata/)
})

test('rejects payloads whose entity identity or version disagrees with queue metadata', () => {
  assert.throws(() => mapLocalQueueRowToCloudChange({ ...row, payload: JSON.stringify({ syncId: row.entity_sync_id, version: 2 }) }, workspaceId, deviceId), /payload identity or version/)
})


test('publishes a bounded outbox batch concurrently and records each verified sequence', async () => {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    INSERT INTO app_settings VALUES ('sync_device_id', '${deviceId}');
    CREATE TABLE sync_queue(
      id TEXT PRIMARY KEY, device_id TEXT NOT NULL, origin_device_id TEXT,
      device_sequence INTEGER NOT NULL, protocol_version INTEGER NOT NULL,
      entity_type TEXT NOT NULL, entity_sync_id TEXT NOT NULL, operation TEXT NOT NULL,
      entity_version INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE sync_cloud_publications(
      change_id TEXT PRIMARY KEY, origin_device_id TEXT NOT NULL, device_sequence INTEGER NOT NULL,
      drive_file_id TEXT NOT NULL, content_digest TEXT NOT NULL
    );
    CREATE TABLE sync_cloud_snapshot_source_baselines(
      workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_sequence INTEGER NOT NULL,
      PRIMARY KEY(workspace_id, origin_device_id)
    );
  `)
  const insert = db.prepare(`
    INSERT INTO sync_queue(
      id, device_id, origin_device_id, device_sequence, protocol_version,
      entity_type, entity_sync_id, operation, entity_version, payload, created_at
    ) VALUES (?, ?, ?, ?, 1, 'transaction', ?, 'INSERT', 1, ?, '2026-12-25 10:00:00')
  `)
  for (let sequence = 1; sequence <= 8; sequence += 1) {
    const changeId = sequence.toString(16).padStart(32, '0')
    insert.run(
      changeId, deviceId, deviceId, sequence,
      row.entity_sync_id,
      JSON.stringify({ syncId: row.entity_sync_id, version: 1, amountPaid: sequence })
    )
  }
  let active = 0
  let maximumActive = 0
  const publishedSequences: number[] = []
  try {
    const result = await publishGoogleDriveCloudChangesBatch({
      db,
      accessToken: 'test-access-token',
      workspaceId,
      limit: 8,
      concurrency: 3,
      publish: async ({ change }) => {
        active += 1
        maximumActive = Math.max(maximumActive, active)
        await new Promise(resolve => setTimeout(resolve, 2))
        publishedSequences.push(change.deviceSequence)
        active -= 1
        return {
          fileId: 'drive_file_' + String(change.deviceSequence).padStart(10, '0'),
          digest: 'a'.repeat(64)
        }
      }
    })
    assert.equal(result.publishedCount, 8)
    assert.equal(maximumActive, 3)
    assert.deepEqual(publishedSequences.sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8])
    assert.deepEqual(
      db.prepare('SELECT device_sequence FROM sync_cloud_publications ORDER BY device_sequence').all(),
      [1, 2, 3, 4, 5, 6, 7, 8].map(device_sequence => ({ device_sequence }))
    )
  } finally {
    db.close()
  }
})

test('keeps successfully verified batch entries recorded when another upload fails', async () => {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    INSERT INTO app_settings VALUES ('sync_device_id', '${deviceId}');
    CREATE TABLE sync_queue(
      id TEXT PRIMARY KEY, device_id TEXT NOT NULL, origin_device_id TEXT,
      device_sequence INTEGER NOT NULL, protocol_version INTEGER NOT NULL,
      entity_type TEXT NOT NULL, entity_sync_id TEXT NOT NULL, operation TEXT NOT NULL,
      entity_version INTEGER NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE sync_cloud_publications(
      change_id TEXT PRIMARY KEY, origin_device_id TEXT NOT NULL, device_sequence INTEGER NOT NULL,
      drive_file_id TEXT NOT NULL, content_digest TEXT NOT NULL
    );
    CREATE TABLE sync_cloud_snapshot_source_baselines(
      workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_sequence INTEGER NOT NULL,
      PRIMARY KEY(workspace_id, origin_device_id)
    );
  `)
  for (let sequence = 1; sequence <= 3; sequence += 1) {
    db.prepare(`
      INSERT INTO sync_queue(
        id, device_id, origin_device_id, device_sequence, protocol_version,
        entity_type, entity_sync_id, operation, entity_version, payload, created_at
      ) VALUES (?, ?, ?, ?, 1, 'transaction', ?, 'INSERT', 1, ?, '2026-12-25 10:00:00')
    `).run(
      sequence.toString(16).padStart(32, '0'), deviceId, deviceId, sequence,
      row.entity_sync_id,
      JSON.stringify({ syncId: row.entity_sync_id, version: 1 })
    )
  }
  try {
    await assert.rejects(publishGoogleDriveCloudChangesBatch({
      db,
      accessToken: 'test-access-token',
      workspaceId,
      limit: 3,
      concurrency: 2,
      publish: async ({ change }) => {
        if (change.deviceSequence === 2) throw new Error('temporary upload failure')
        return {
          fileId: 'drive_file_' + String(change.deviceSequence).padStart(10, '0'),
          digest: 'b'.repeat(64)
        }
      }
    }), /temporary upload failure/)
    const saved = db.prepare('SELECT device_sequence FROM sync_cloud_publications ORDER BY device_sequence').all()
    assert.deepEqual(saved, [{ device_sequence: 1 }, { device_sequence: 3 }])
  } finally {
    db.close()
  }
})
