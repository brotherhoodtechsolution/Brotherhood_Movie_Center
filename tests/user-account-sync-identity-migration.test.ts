import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { userAccountSyncIdentityMigration } from '../src/main/database/migrations/035_user_account_sync_identity.ts'

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO app_settings (setting_key, setting_value) VALUES ('sync_device_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    INSERT INTO users (username, password_hash, role) VALUES ('admin', 'hash-a', 'admin');
    INSERT INTO users (username, password_hash, role) VALUES ('cashier', 'hash-b', 'staff');
  `)
  return db
}

test('user account migration assigns stable unique UUIDs and preserves local credentials', () => {
  const db = fixture()
  try {
    userAccountSyncIdentityMigration.up(db)
    const rows = db.prepare('SELECT id, username, password_hash, sync_id, sync_revision, sync_origin_device_id FROM users ORDER BY id').all() as Array<Record<string, unknown>>
    assert.equal(rows.length, 2)
    const ids = rows.map(row => String(row.sync_id))
    assert.match(ids[0], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.match(ids[1], /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.notEqual(ids[0], ids[1])
    assert.deepEqual(rows.map(row => row.password_hash), ['hash-a', 'hash-b'])
    assert.deepEqual(rows.map(row => row.sync_revision), [1, 1])
    assert.deepEqual(rows.map(row => row.sync_origin_device_id), [
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    ])
  } finally { db.close() }
})

test('new user inserts receive an RFC 4122 sync identity without changing local account IDs', () => {
  const db = fixture()
  try {
    userAccountSyncIdentityMigration.up(db)
    const result = db.prepare("INSERT INTO users (username, password_hash, role) VALUES ('manager', 'hash-c', 'staff')").run()
    const row = db.prepare('SELECT id, sync_id, sync_revision FROM users WHERE id = ?').get(Number(result.lastInsertRowid)) as { id: number; sync_id: string; sync_revision: number }
    assert.equal(row.id, Number(result.lastInsertRowid))
    assert.match(row.sync_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.equal(row.sync_revision, 1)
  } finally { db.close() }
})

test('migration is safe to run again and keeps previously assigned account identities', () => {
  const db = fixture()
  try {
    userAccountSyncIdentityMigration.up(db)
    const before = db.prepare('SELECT id, sync_id FROM users ORDER BY id').all()
    userAccountSyncIdentityMigration.up(db)
    const after = db.prepare('SELECT id, sync_id FROM users ORDER BY id').all()
    assert.deepEqual(after, before)
  } finally { db.close() }
})