import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import {
  assertValidAccountCloudCheckpointV2,
  createAccountCloudCheckpointV2
} from '../src/main/database/sync-google-drive-account-checkpoint-v2.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const entityTypes = JSON.stringify([
  'bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'
])

function fixture(): Database.Database {
  const db = new Database(':memory:')
  initializeDatabase(db)
  runMigrations(db)
  const originalId = (db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as { setting_value: string }).setting_value
  db.prepare('UPDATE devices SET id = ?, status = \'active\' WHERE id = ?').run(localId, originalId)
  db.prepare('UPDATE sync_state SET device_id = ? WHERE device_id = ?').run(localId, originalId)
  db.prepare('UPDATE sync_device_counters SET device_id = ?, next_sequence = 13 WHERE device_id = ?').run(localId, originalId)
  db.prepare("UPDATE app_settings SET setting_value = ? WHERE setting_key = 'sync_device_id'").run(localId)
  db.prepare("INSERT INTO sync_cloud_account_device_registrations(workspace_id, device_id, registration_generation, device_name, protocol_version, supported_entity_types, registered_at, last_seen_at, status) VALUES (?, ?, 1, 'Main', 1, ?, '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z', 'active')").run(workspaceId, localId, entityTypes)
  db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Sandbox', 'cloud')").run(remoteId)
  db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 4, 'idle')").run(remoteId)
  db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 4)").run(workspaceId, remoteId)
  db.prepare("INSERT INTO sync_cloud_account_device_registrations(workspace_id, device_id, registration_generation, device_name, protocol_version, supported_entity_types, registered_at, last_seen_at, status) VALUES (?, ?, 1, 'Sandbox', 1, ?, '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z', 'active')").run(workspaceId, remoteId, entityTypes)
  const publication = db.prepare(`
    INSERT INTO sync_cloud_publications(change_id, origin_device_id, device_sequence, drive_file_id, content_digest)
    VALUES (?, ?, ?, ?, ?)
  `)
  for (let sequence = 1; sequence <= 13; sequence += 1) {
    publication.run(sequence.toString(16).padStart(32, '0'), localId, sequence,
      `drive-file-${sequence.toString().padStart(4, '0')}`, 'a'.repeat(64))
  }
  return db
}

test('captures independent per-origin baselines in one checkpoint', () => {
  const db = fixture()
  try {
    const checkpoint = createAccountCloudCheckpointV2({ db, workspaceId, createdAt: '2026-12-26T12:00:00.000Z' })
    assert.deepEqual(checkpoint.originBaselines, [
      { originDeviceId: localId, registrationGeneration: 1, highestContiguousSequence: 13 },
      { originDeviceId: remoteId, registrationGeneration: 1, highestContiguousSequence: 4 }
    ])
    assertValidAccountCloudCheckpointV2(checkpoint)
  } finally { db.close() }
})


test('includes a retired origin only after its final sequence and acknowledgement proof are applied', () => {
  const db = fixture()
  try {
    db.prepare("UPDATE sync_cloud_account_device_registrations SET status = 'retired' WHERE workspace_id = ? AND device_id = ?")
      .run(workspaceId, remoteId)
    db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = 5 WHERE workspace_id = ? AND origin_device_id = ?')
      .run(workspaceId, remoteId)
    db.prepare("UPDATE sync_state SET last_server_sequence = 5, sync_status = 'idle' WHERE device_id = ?")
      .run(remoteId)
    db.prepare(`
      INSERT INTO sync_cloud_account_device_retirement_coverage (
        workspace_id, device_id, registration_generation, finalization_id,
        finalization_digest, prior_checkpoint_sequence, final_sequence,
        retirement_event_id, retirement_event_digest, acknowledgement_count,
        acknowledgement_coverage_digest, retired_at, verified_at
      ) VALUES (?, ?, 1, ?, ?, 4, 5, ?, ?, 1, ?, ?, ?)
    `).run(
      workspaceId, remoteId,
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'a'.repeat(64),
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'b'.repeat(64), 'c'.repeat(64),
      '2026-12-27T10:00:00.000Z', '2026-12-27T10:01:00.000Z'
    )
    const checkpoint = createAccountCloudCheckpointV2({ db, workspaceId })
    assert.equal(
      checkpoint.originBaselines.find(item => item.originDeviceId === remoteId)?.highestContiguousSequence,
      5
    )
    assertValidAccountCloudCheckpointV2(checkpoint)
  } finally { db.close() }
})

test('blocks retired-origin checkpoint coverage when the final sequence has not been applied', () => {
  const db = fixture()
  try {
    db.prepare("UPDATE sync_cloud_account_device_registrations SET status = 'retired' WHERE workspace_id = ? AND device_id = ?")
      .run(workspaceId, remoteId)
    db.prepare(`
      INSERT INTO sync_cloud_account_device_retirement_coverage (
        workspace_id, device_id, registration_generation, finalization_id,
        finalization_digest, prior_checkpoint_sequence, final_sequence,
        retirement_event_id, retirement_event_digest, acknowledgement_count,
        acknowledgement_coverage_digest, retired_at, verified_at
      ) VALUES (?, ?, 1, ?, ?, 4, 5, ?, ?, 1, ?, ?, ?)
    `).run(
      workspaceId, remoteId,
      'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'a'.repeat(64),
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'b'.repeat(64), 'c'.repeat(64),
      '2026-12-27T10:00:00.000Z', '2026-12-27T10:01:00.000Z'
    )
    assert.throws(
      () => createAccountCloudCheckpointV2({ db, workspaceId }),
      /applied the retired origin final sequence/
    )
  } finally { db.close() }
})

test('blocks checkpoint capture when any local journal sequence is not published', () => {
  const db = fixture()
  try {
    db.prepare('DELETE FROM sync_cloud_publications WHERE origin_device_id = ? AND device_sequence = 7').run(localId)
    assert.throws(
      () => createAccountCloudCheckpointV2({ db, workspaceId }),
      /every local journal event.*published and verified/
    )
  } finally { db.close() }
})

test('uses the previous immutable snapshot baseline when checking new local publications', () => {
  const db = fixture()
  try {
    db.prepare(`
      INSERT INTO sync_cloud_snapshot_source_baselines(
        workspace_id, origin_device_id, snapshot_id, last_sequence
      ) VALUES (?, ?, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 10)
    `).run(workspaceId, localId)
    db.prepare('DELETE FROM sync_cloud_publications WHERE origin_device_id = ? AND device_sequence <= 10').run(localId)
    const checkpoint = createAccountCloudCheckpointV2({ db, workspaceId })
    assert.equal(
      checkpoint.originBaselines.find(item => item.originDeviceId === localId)?.highestContiguousSequence,
      13
    )
  } finally { db.close() }
})

test('uses the digest from the fully verified cloud registry including signed credentials', () => {
  const db = fixture()
  const verifiedDigest = 'd'.repeat(64)
  try {
    const checkpoint = createAccountCloudCheckpointV2({
      db, workspaceId, verifiedRegistryDigest: verifiedDigest
    })
    assert.equal(checkpoint.registryDigest, verifiedDigest)
    assertValidAccountCloudCheckpointV2(checkpoint)
  } finally { db.close() }
})

test('rejects an origin cursor that disagrees with its sync state', () => {
  const db = fixture()
  try {
    db.prepare('UPDATE sync_state SET last_server_sequence = 3 WHERE device_id = ?').run(remoteId)
    assert.throws(() => createAccountCloudCheckpointV2({ db, workspaceId }), /cursor and sync state disagree/)
  } finally { db.close() }
})

test('rejects a missing registered origin cursor', () => {
  const db = fixture()
  try {
    db.prepare('DELETE FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?').run(workspaceId, remoteId)
    assert.throws(() => createAccountCloudCheckpointV2({ db, workspaceId }), /incomplete local origin state/)
  } finally { db.close() }
})

test('rejects a non-idle origin', () => {
  const db = fixture()
  try {
    db.prepare("UPDATE sync_state SET sync_status = 'conflict' WHERE device_id = ?").run(remoteId)
    assert.throws(() => createAccountCloudCheckpointV2({ db, workspaceId }), /pending synchronization or recovery/)
  } finally { db.close() }
})

test('rejects pending incoming changes and unresolved conflicts', () => {
  const db = fixture()
  try {
    db.prepare("INSERT INTO sync_inbox(change_id, origin_device_id, device_sequence, protocol_version, apply_status) VALUES ('change-1', ?, 5, 1, 'received')").run(remoteId)
    assert.throws(() => createAccountCloudCheckpointV2({ db, workspaceId }), /unapplied incoming/)
    db.prepare("DELETE FROM sync_inbox").run()
    db.prepare("INSERT INTO sync_conflict_records(id, origin_device_id, change_id, entity_type, entity_sync_id, operation, local_version, incoming_version, local_payload, incoming_payload, reason, resolution_status) VALUES ('conflict-1', ?, 'change-2', 'transaction', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'UPDATE', 1, 2, '{}', '{}', 'version_mismatch', 'pending')").run(remoteId)
    assert.throws(() => createAccountCloudCheckpointV2({ db, workspaceId }), /unresolved synchronization conflict/)
  } finally { db.close() }
})

test('rejects a source baseline that disagrees with the snapshot sequence', () => {
  const db = fixture()
  try {
    const checkpoint = createAccountCloudCheckpointV2({ db, workspaceId })
    checkpoint.originBaselines[0].highestContiguousSequence -= 1
    checkpoint.contentSha256 = '0'.repeat(64)
    assert.throws(
      () => assertValidAccountCloudCheckpointV2(checkpoint),
      /source baseline does not match/
    )
  } finally { db.close() }
})

test('rejects checkpoint content modified after its digest was created', () => {
  const db = fixture()
  try {
    const checkpoint = createAccountCloudCheckpointV2({ db, workspaceId })
    checkpoint.originBaselines[1].highestContiguousSequence += 1
    assert.throws(() => assertValidAccountCloudCheckpointV2(checkpoint), /integrity check failed/)
  } finally { db.close() }
})
