import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import { countPendingGoogleDriveSyncConflicts, listPendingGoogleDriveSyncConflicts } from '../src/main/database/sync-google-drive-conflict-summary.ts'

test('lists pending cloud sync conflicts without exposing business payloads', () => {
  const db = new Database(':memory:')
  try {
    initializeDatabase(db)
    runMigrations(db)
    db.prepare(`
      INSERT INTO sync_conflict_records(
        id, origin_device_id, change_id, entity_type, entity_sync_id, operation,
        local_version, incoming_version, local_payload, incoming_payload, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'cccccccccccccccccccccccccccccccc',
      'transaction',
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      'UPDATE',
      3,
      5,
      JSON.stringify({ customerName: 'local customer' }),
      JSON.stringify({ customerName: 'remote customer' }),
      'The incoming version does not directly follow the local version.'
    )
    db.prepare(`
      UPDATE sync_conflict_records SET resolution_status = 'resolved'
      WHERE id = ?
    `).run('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')

    db.prepare(`
      INSERT INTO sync_conflict_records(
        id, origin_device_id, change_id, entity_type, entity_sync_id, operation,
        local_version, incoming_version, local_payload, incoming_payload, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'ffffffffffffffffffffffffffffffff',
      'business_day',
      '11111111-1111-4111-8111-111111111111',
      'DELETE',
      null,
      2,
      null,
      JSON.stringify({ deletedAt: '2026-12-26T10:00:00.000Z' }),
      'A business day still has financial records.'
    )

    const conflicts = listPendingGoogleDriveSyncConflicts(db)
    assert.equal(conflicts.length, 1)
    assert.equal(countPendingGoogleDriveSyncConflicts(db), 1)
    assert.deepEqual(conflicts[0], {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      entityType: 'business_day',
      operation: 'DELETE',
      localVersion: null,
      incomingVersion: 2,
      reason: 'A business day still has financial records.',
      detectedAt: conflicts[0].detectedAt
    })
    assert.equal('localPayload' in conflicts[0], false)
    assert.equal('incomingPayload' in conflicts[0], false)
    assert.throws(() => listPendingGoogleDriveSyncConflicts(db, 0), /between 1 and 100/)
  } finally {
    db.close()
  }
})
