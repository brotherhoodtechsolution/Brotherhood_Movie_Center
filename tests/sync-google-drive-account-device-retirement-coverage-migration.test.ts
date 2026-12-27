import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { googleDriveAccountDeviceRetirementCoverageMigration } from '../src/main/database/migrations/030_google_drive_account_device_retirement_coverage.ts'

function fixture(): Database.Database {
  const db = new Database(':memory:')
  googleDriveAccountDeviceRetirementCoverageMigration.up(db)
  db.prepare(`
    INSERT INTO sync_cloud_account_device_retirement_coverage (
      workspace_id, device_id, registration_generation, finalization_id,
      finalization_digest, prior_checkpoint_sequence, final_sequence,
      retirement_event_id, retirement_event_digest, acknowledgement_count,
      acknowledgement_coverage_digest, retired_at, verified_at
    ) VALUES (?, ?, 1, ?, ?, 2, 5, ?, ?, 1, ?, ?, ?)
  `).run(
    '11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222',
    '33333333-3333-4333-8333-333333333333',
    'a'.repeat(64),
    '44444444-4444-4444-8444-444444444444',
    'b'.repeat(64),
    'c'.repeat(64),
    '2026-12-27T10:00:00.000Z',
    '2026-12-27T10:01:00.000Z'
  )
  return db
}

test('retirement coverage migration stores the verified final sequence and receipt proof', () => {
  const db = fixture()
  try {
    const row = db.prepare(`
      SELECT final_sequence, acknowledgement_count, acknowledgement_coverage_digest
      FROM sync_cloud_account_device_retirement_coverage
    `).get() as { final_sequence: number; acknowledgement_count: number; acknowledgement_coverage_digest: string }
    assert.deepEqual(row, {
      final_sequence: 5,
      acknowledgement_count: 1,
      acknowledgement_coverage_digest: 'c'.repeat(64)
    })
  } finally { db.close() }
})

test('retirement coverage is append-only', () => {
  const db = fixture()
  try {
    assert.throws(() => db.prepare(`
      UPDATE sync_cloud_account_device_retirement_coverage SET final_sequence = 6
    `).run(), /immutable/)
    assert.throws(() => db.prepare(`
      DELETE FROM sync_cloud_account_device_retirement_coverage
    `).run(), /append-only/)
  } finally { db.close() }
})

test('retirement coverage rejects invalid sequence ranges and digests', () => {
  const db = fixture()
  try {
    assert.throws(() => db.prepare(`
      INSERT INTO sync_cloud_account_device_retirement_coverage (
        workspace_id, device_id, registration_generation, finalization_id,
        finalization_digest, prior_checkpoint_sequence, final_sequence,
        retirement_event_id, retirement_event_digest, acknowledgement_count,
        acknowledgement_coverage_digest, retired_at, verified_at
      ) VALUES (?, ?, 1, ?, ?, 6, 5, ?, ?, 0, ?, ?, ?)
    `).run(
      '11111111-1111-4111-8111-111111111111',
      '55555555-5555-4555-8555-555555555555',
      '66666666-6666-4666-8666-666666666666',
      'a'.repeat(64),
      '77777777-7777-4777-8777-777777777777',
      'b'.repeat(64),
      'c'.repeat(64),
      '2026-12-27T10:00:00.000Z',
      '2026-12-27T10:01:00.000Z'
    ), /CHECK constraint/)
  } finally { db.close() }
})
