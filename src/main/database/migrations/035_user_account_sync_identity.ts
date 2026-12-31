import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Migration } from './index'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function hasColumn(db: Database.Database, name: string): boolean {
  return (db.prepare('PRAGMA table_info(users)').all() as { name: string }[])
    .some(column => column.name === name)
}

export const userAccountSyncIdentityMigration: Migration = {
  version: 35,
  name: 'user_account_sync_identity',
  up(db: Database.Database): void {
    if (!hasColumn(db, 'sync_id')) db.exec('ALTER TABLE users ADD COLUMN sync_id TEXT')
    if (!hasColumn(db, 'sync_revision')) {
      db.exec('ALTER TABLE users ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 1 CHECK (sync_revision >= 1)')
    }
    if (!hasColumn(db, 'sync_updated_at')) {
      db.exec("ALTER TABLE users ADD COLUMN sync_updated_at TEXT NOT NULL DEFAULT ''")
    }
    if (!hasColumn(db, 'sync_origin_device_id')) {
      db.exec('ALTER TABLE users ADD COLUMN sync_origin_device_id TEXT')
    }

    const localDevice = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    const rows = db.prepare(
      'SELECT id, sync_id, sync_updated_at, updated_at FROM users ORDER BY id'
    ).all() as Array<{
      id: number
      sync_id: string | null
      sync_updated_at: string
      updated_at: string
    }>
    const update = db.prepare(
      'UPDATE users SET sync_id = ?, sync_revision = CASE WHEN sync_revision < 1 THEN 1 ELSE sync_revision END, sync_updated_at = ?, sync_origin_device_id = COALESCE(sync_origin_device_id, ?) WHERE id = ?'
    )
    for (const row of rows) {
      const syncId = typeof row.sync_id === 'string' && UUID.test(row.sync_id) ? row.sync_id : randomUUID()
      const updatedAt = typeof row.sync_updated_at === 'string' && row.sync_updated_at.length > 0
        ? row.sync_updated_at
        : row.updated_at || new Date(0).toISOString()
      update.run(syncId, updatedAt, localDevice?.setting_value ?? null, row.id)
    }

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_sync_id
        ON users(sync_id);

      CREATE TRIGGER IF NOT EXISTS trg_users_assign_sync_identity
      AFTER INSERT ON users
      WHEN NEW.sync_id IS NULL OR length(NEW.sync_id) = 0
      BEGIN
        UPDATE users
        SET sync_id =
          lower(hex(randomblob(4))) || '-' ||
          lower(hex(randomblob(2))) || '-4' ||
          substr(lower(hex(randomblob(2))), 2) || '-' ||
          substr('89ab', (random() & 3) + 1, 1) ||
          substr(lower(hex(randomblob(2))), 2) || '-' ||
          lower(hex(randomblob(6))),
          sync_revision = CASE WHEN NEW.sync_revision < 1 THEN 1 ELSE NEW.sync_revision END,
          sync_updated_at = COALESCE(NULLIF(NEW.updated_at, ''), CURRENT_TIMESTAMP)
        WHERE id = NEW.id;
      END;
    `)
  }
}