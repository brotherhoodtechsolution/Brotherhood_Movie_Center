import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { googleDriveAccountDeviceRegistryEventsMigration } from '../src/main/database/migrations/027_google_drive_account_device_registry_events.ts'

function fixture(): Database.Database {
  const db = new Database(':memory:')
  googleDriveAccountDeviceRegistryEventsMigration.up(db)
  db.prepare(`
    INSERT INTO sync_cloud_account_device_registry_events (
      workspace_id, event_id, device_id, registration_generation,
      event_type, event_digest, event_payload_json, occurred_at, verified_at
    ) VALUES (?, ?, ?, 1, 'device_registered', ?, ?, ?, ?)
  `).run(
    '33333333-3333-4333-8333-333333333333',
    'event-registration-001',
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    'a'.repeat(64),
    '{"deviceId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"}',
    '2026-12-26T12:00:00.000Z',
    '2026-12-26T12:00:01.000Z'
  )
  return db
}

test('registry event migration stores immutable registration history', () => {
  const db = fixture()
  try {
    const row = db.prepare('SELECT event_type, event_digest FROM sync_cloud_account_device_registry_events')
      .get() as { event_type: string; event_digest: string }
    assert.deepEqual(row, { event_type: 'device_registered', event_digest: 'a'.repeat(64) })
  } finally { db.close() }
})

test('registry event ledger rejects updates', () => {
  const db = fixture()
  try {
    assert.throws(
      () => db.prepare(`
        UPDATE sync_cloud_account_device_registry_events
        SET event_type = 'device_retired'
      `).run(),
      /immutable/
    )
  } finally { db.close() }
})

test('registry event ledger rejects deletion', () => {
  const db = fixture()
  try {
    assert.throws(
      () => db.prepare('DELETE FROM sync_cloud_account_device_registry_events').run(),
      /append-only/
    )
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registry_events').get() as { count: number }).count,
      1
    )
  } finally { db.close() }
})

test('registry event ledger rejects duplicate event identities and malformed digests', () => {
  const db = fixture()
  try {
    assert.throws(() => db.prepare(`
      INSERT INTO sync_cloud_account_device_registry_events (
        workspace_id, event_id, device_id, registration_generation,
        event_type, event_digest, event_payload_json, occurred_at, verified_at
      ) VALUES (?, ?, ?, 1, 'device_registered', ?, '{}', ?, ?)
    `).run(
      '33333333-3333-4333-8333-333333333333',
      'event-registration-001',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'b'.repeat(64),
      '2026-12-26T12:00:00.000Z',
      '2026-12-26T12:00:01.000Z'
    ), /UNIQUE constraint/)
    assert.throws(() => db.prepare(`
      INSERT INTO sync_cloud_account_device_registry_events (
        workspace_id, event_id, device_id, registration_generation,
        event_type, event_digest, event_payload_json, occurred_at, verified_at
      ) VALUES (?, ?, ?, 1, 'device_retired', 'bad', '{}', ?, ?)
    `).run(
      '33333333-3333-4333-8333-333333333333',
      'event-retirement-001',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      '2026-12-26T12:00:00.000Z',
      '2026-12-26T12:00:01.000Z'
    ), /CHECK constraint/)
  } finally { db.close() }
})
