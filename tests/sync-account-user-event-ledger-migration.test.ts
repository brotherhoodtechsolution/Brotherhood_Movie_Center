import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { accountUserEventLedgerMigration } from '../src/main/database/migrations/036_account_user_event_ledger.ts'

const accountId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const deviceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, password_hash TEXT NOT NULL,
      role TEXT NOT NULL, app_role TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sync_id TEXT NOT NULL,
      sync_revision INTEGER NOT NULL DEFAULT 1, sync_origin_device_id TEXT
    );
    INSERT INTO app_settings (setting_key, setting_value) VALUES ('sync_device_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  `)
  db.prepare(`
    INSERT INTO users (username, password_hash, role, app_role, is_active, created_at, updated_at, sync_id, sync_revision, sync_origin_device_id)
    VALUES (?, ?, 'staff', 'cashier', 1, ?, ?, ?, 1, ?)
  `).run('cashier01', 'scrypt:' + '1'.repeat(32) + ':' + '2'.repeat(128),
    '2026-12-28 09:00:00', '2026-12-29 10:00:00', accountId, deviceId)
  return db
}

test('account user event ledger creates a signed-snapshot baseline without changing local credentials', () => {
  const db = fixture()
  try {
    accountUserEventLedgerMigration.up(db)
    const user = db.prepare('SELECT password_hash, sync_payload_digest FROM users WHERE sync_id = ?').get(accountId) as { password_hash: string; sync_payload_digest: string }
    const change = db.prepare('SELECT * FROM sync_account_user_changes WHERE account_sync_id = ?').get(accountId) as {
      revision: number; parent_revision: number; parent_digest_sha256: string | null;
      payload_digest_sha256: string; payload_json: string; origin_device_id: string
    }
    const payload = JSON.parse(change.payload_json) as Record<string, unknown>
    assert.equal(user.password_hash.startsWith('scrypt:'), true)
    assert.equal(user.sync_payload_digest, change.payload_digest_sha256)
    assert.equal(change.revision, 1)
    assert.equal(change.parent_revision, 0)
    assert.equal(change.parent_digest_sha256, null)
    assert.equal(change.origin_device_id, deviceId)
    assert.equal(payload.syncId, accountId)
    assert.equal(payload.snapshot, true)
    assert.equal(payload.passwordHash, user.password_hash)
  } finally { db.close() }
})

test('account user change history is append-only and immutable', () => {
  const db = fixture()
  try {
    accountUserEventLedgerMigration.up(db)
    assert.throws(() => db.prepare("UPDATE sync_account_user_changes SET payload_json = '{}' ").run(), /snapshots are immutable/)
    assert.throws(() => db.prepare('DELETE FROM sync_account_user_changes').run(), /history is append-only/)
  } finally { db.close() }
})

test('encrypted delivery content is immutable while delivery status can advance', () => {
  const db = fixture()
  try {
    accountUserEventLedgerMigration.up(db)
    const change = db.prepare('SELECT change_id FROM sync_account_user_changes WHERE account_sync_id = ?').get(accountId) as { change_id: string }
    db.prepare(`
      INSERT INTO sync_account_user_event_deliveries (delivery_id, change_id, recipient_device_id, recipient_registration_generation, event_id, event_json, event_digest_sha256)
      VALUES (?, ?, ?, 1, ?, ?, ?)
    `).run('cccccccc-cccc-4ccc-8ccc-cccccccccccc', change.change_id,
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      '{"encryptedEnvelopeBase64":"ciphertext"}', 'a'.repeat(64))
    db.prepare("UPDATE sync_account_user_event_deliveries SET status = 'published', published_at = CURRENT_TIMESTAMP").run()
    assert.throws(() => db.prepare("UPDATE sync_account_user_event_deliveries SET event_json = '{}'").run(), /content is immutable/)
    const status = db.prepare('SELECT status FROM sync_account_user_event_deliveries').get() as { status: string }
    assert.equal(status.status, 'published')
  } finally { db.close() }
})

test('account user inbox records delivery state for retry and conflict handling', () => {
  const db = fixture()
  try {
    accountUserEventLedgerMigration.up(db)
    db.prepare(`
      INSERT INTO sync_account_user_event_inbox (event_id, workspace_id, sender_device_id, recipient_device_id, account_sync_id, revision, event_digest_sha256)
      VALUES (?, ?, ?, ?, ?, 1, ?)
    `).run('ffffffff-ffff-4fff-8fff-ffffffffffff', '11111111-1111-4111-8111-111111111111',
      deviceId, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', accountId, 'b'.repeat(64))
    db.prepare("UPDATE sync_account_user_event_inbox SET status = 'waiting', last_error = 'missing parent revision'").run()
    const row = db.prepare('SELECT status, last_error FROM sync_account_user_event_inbox').get() as { status: string; last_error: string }
    assert.deepEqual(row, { status: 'waiting', last_error: 'missing parent revision' })
  } finally { db.close() }
})