import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { userAccountSyncIdentityMigration } from '../src/main/database/migrations/035_user_account_sync_identity.ts'
import { accountUserEventLedgerMigration } from '../src/main/database/migrations/036_account_user_event_ledger.ts'
import { recordNewLocalAccountUserChange, recordUpdatedLocalAccountUserChange } from '../src/main/database/sync-account-user-change-outbox.ts'

const deviceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const adminId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const hash = 'scrypt:' + '1'.repeat(32) + ':' + '2'.repeat(128)

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL, app_role TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO app_settings (setting_key, setting_value) VALUES ('sync_device_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  `)
  db.prepare(`INSERT INTO users (username, password_hash, role, app_role) VALUES ('admin01', ?, 'admin', 'admin')`).run(hash)
  userAccountSyncIdentityMigration.up(db)
  accountUserEventLedgerMigration.up(db)
  return db
}

test('new user creation records an immutable revision-one account snapshot', () => {
  const db = fixture()
  try {
    const result = db.prepare(`
      INSERT INTO users (username, password_hash, role, app_role, is_active)
      VALUES ('cashier01', ?, 'staff', 'cashier', 1)
    `).run(hash)
    const userId = Number(result.lastInsertRowid)
    recordNewLocalAccountUserChange(db, userId)
    recordNewLocalAccountUserChange(db, userId)
    const user = db.prepare('SELECT sync_id, sync_revision, sync_payload_digest FROM users WHERE id = ?').get(userId) as {
      sync_id: string; sync_revision: number; sync_payload_digest: string
    }
    const changes = db.prepare('SELECT revision, parent_revision, parent_digest_sha256, payload_json, payload_digest_sha256, origin_device_id FROM sync_account_user_changes WHERE account_sync_id = ?').all(user.sync_id) as Array<Record<string, unknown>>
    assert.match(user.sync_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(user.sync_revision, 1)
    assert.equal(changes.length, 1)
    assert.equal(changes[0].revision, 1)
    assert.equal(changes[0].parent_revision, 0)
    assert.equal(changes[0].parent_digest_sha256, null)
    assert.equal(changes[0].payload_digest_sha256, user.sync_payload_digest)
    assert.equal(changes[0].origin_device_id, deviceId)
    assert.equal((JSON.parse(String(changes[0].payload_json)) as { snapshot: boolean }).snapshot, false)
  } finally { db.close() }
})

test('account mutation advances exactly one revision and links to the previous state digest', () => {
  const db = fixture()
  try {
    const before = db.prepare('SELECT sync_id, sync_revision, sync_payload_digest FROM users WHERE username = ?').get('admin01') as {
      sync_id: string; sync_revision: number; sync_payload_digest: string
    }
    db.prepare("UPDATE users SET username = 'admin02', updated_at = '2026-12-29 11:00:00' WHERE sync_id = ?").run(before.sync_id)
    recordUpdatedLocalAccountUserChange(db, 1)
    const after = db.prepare('SELECT sync_revision, sync_payload_digest FROM users WHERE sync_id = ?').get(before.sync_id) as {
      sync_revision: number; sync_payload_digest: string
    }
    const change = db.prepare('SELECT revision, parent_revision, parent_digest_sha256, payload_digest_sha256, payload_json FROM sync_account_user_changes WHERE account_sync_id = ? ORDER BY revision DESC LIMIT 1').get(before.sync_id) as Record<string, unknown>
    const payload = JSON.parse(String(change.payload_json)) as { username: string; revision: number; parentRevision: number; parentDigestSha256: string }
    assert.equal(after.sync_revision, before.sync_revision + 1)
    assert.equal(change.revision, 2)
    assert.equal(change.parent_revision, 1)
    assert.equal(change.parent_digest_sha256, before.sync_payload_digest)
    assert.equal(payload.username, 'admin02')
    assert.equal(payload.revision, 2)
    assert.equal(payload.parentRevision, 1)
    assert.equal(payload.parentDigestSha256, before.sync_payload_digest)
    assert.equal(change.payload_digest_sha256, after.sync_payload_digest)
  } finally { db.close() }
})

test('account mutation and its outbox record roll back together in a transaction', () => {
  const db = fixture()
  try {
    const before = db.prepare('SELECT sync_id, sync_revision, username FROM users WHERE id = 1').get() as {
      sync_id: string; sync_revision: number; username: string
    }
    const mutate = db.transaction(() => {
      db.prepare("UPDATE users SET username = 'admin03', updated_at = '2026-12-29 11:00:00' WHERE id = 1").run()
      recordUpdatedLocalAccountUserChange(db, 1)
      throw new Error('rollback test')
    })
    assert.throws(() => mutate(), /rollback test/)
    const after = db.prepare('SELECT sync_revision, username FROM users WHERE id = 1').get() as {
      sync_revision: number; username: string
    }
    const count = db.prepare('SELECT COUNT(*) AS count FROM sync_account_user_changes WHERE account_sync_id = ?').get(before.sync_id) as { count: number }
    assert.equal(after.sync_revision, before.sync_revision)
    assert.equal(after.username, before.username)
    assert.equal(count.count, 1)
  } finally { db.close() }
})