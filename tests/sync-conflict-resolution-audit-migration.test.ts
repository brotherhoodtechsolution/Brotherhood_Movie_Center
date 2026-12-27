import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'

const conflictId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  initializeDatabase(db)
  runMigrations(db)
  db.prepare(`
    INSERT INTO sync_conflict_records(
      id, origin_device_id, change_id, entity_type, entity_sync_id, operation,
      local_version, incoming_version, local_payload, incoming_payload, reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    conflictId,
    'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    'cccccccccccccccccccccccccccccccc',
    'transaction',
    'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    'UPDATE',
    1,
    3,
    '{"version":1}',
    '{"version":3}',
    'Version mismatch'
  )
  return db
}

test('migration creates one immutable audited decision per conflict', () => {
  const db = fixture()
  try {
    const insert = db.prepare(`
      INSERT INTO sync_conflict_resolution_audit(
        decision_id, conflict_id, actor_user_id, policy,
        resulting_change_ids_json, decision_digest
      ) VALUES (?, ?, ?, ?, ?, ?)
    `)
    insert.run(
      'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      conflictId,
      'admin-user-1',
      'keep_local',
      '["ffffffff-ffff-4fff-8fff-ffffffffffff"]',
      'a'.repeat(64)
    )
    assert.deepEqual(
      db.prepare('SELECT actor_user_id, policy, resulting_change_ids_json FROM sync_conflict_resolution_audit WHERE conflict_id = ?')
        .get(conflictId),
      {
        actor_user_id: 'admin-user-1',
        policy: 'keep_local',
        resulting_change_ids_json: '["ffffffff-ffff-4fff-8fff-ffffffffffff"]'
      }
    )
    assert.throws(
      () => insert.run(
        '11111111-1111-4111-8111-111111111111',
        conflictId,
        'admin-user-2',
        'accept_incoming',
        '[]',
        'b'.repeat(64)
      ),
      /UNIQUE constraint/
    )
  } finally {
    db.close()
  }
})

test('audit decisions reject mutation and deletion', () => {
  const db = fixture()
  try {
    db.prepare(`
      INSERT INTO sync_conflict_resolution_audit(
        decision_id, conflict_id, actor_user_id, policy,
        resulting_change_ids_json, decision_digest
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      conflictId,
      'admin-user-1',
      'manual_reconciliation',
      '[]',
      'a'.repeat(64)
    )
    assert.throws(
      () => db.prepare("UPDATE sync_conflict_resolution_audit SET policy = 'keep_local'").run(),
      /immutable/
    )
    assert.throws(
      () => db.prepare('DELETE FROM sync_conflict_resolution_audit').run(),
      /append-only/
    )
    assert.throws(
      () => db.prepare('DELETE FROM sync_conflict_records WHERE id = ?').run(conflictId),
      /FOREIGN KEY constraint/
    )
  } finally {
    db.close()
  }
})

test('audit decisions reject malformed policy, actor, result list, and digest', () => {
  const db = fixture()
  try {
    const insert = db.prepare(`
      INSERT INTO sync_conflict_resolution_audit(
        decision_id, conflict_id, actor_user_id, policy,
        resulting_change_ids_json, decision_digest
      ) VALUES (?, ?, ?, ?, ?, ?)
    `)
    const base = [
      'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      conflictId,
      'admin-user-1',
      'keep_local',
      '[]',
      'a'.repeat(64)
    ]
    for (const [index, patch] of [
      { 3: 'force_overwrite' },
      { 2: '   ' },
      { 4: '{not-json}' },
      { 5: 'invalid-digest' }
    ].entries()) {
      const values = [...base]
      for (const [key, value] of Object.entries(patch)) values[Number(key)] = value
      values[0] = `eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee${index + 1}`
      assert.throws(() => insert.run(...values), /CHECK constraint/)
    }
  } finally {
    db.close()
  }
})
