import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Migration } from './index'

function hasColumn(db: Database.Database, name: string): boolean {
  return (db.prepare('PRAGMA table_info(users)').all() as { name: string }[]).some(column => column.name === name)
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('Account user snapshot contains an unsupported value.')
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}

export const accountUserEventLedgerMigration: Migration = {
  version: 36,
  name: 'account_user_event_ledger',
  up(db: Database.Database): void {
    if (!hasColumn(db, 'sync_payload_digest')) {
      db.exec("ALTER TABLE users ADD COLUMN sync_payload_digest TEXT NOT NULL DEFAULT ''")
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_account_user_changes (
        change_id TEXT PRIMARY KEY,
        account_sync_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        parent_revision INTEGER NOT NULL CHECK (parent_revision >= 0 AND parent_revision < revision),
        parent_digest_sha256 TEXT,
        payload_digest_sha256 TEXT NOT NULL CHECK (length(payload_digest_sha256) = 64),
        payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
        origin_device_id TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (account_sync_id, revision),
        CHECK ((parent_revision = 0 AND parent_digest_sha256 IS NULL) OR
               (parent_revision > 0 AND length(parent_digest_sha256) = 64))
      );

      CREATE INDEX IF NOT EXISTS idx_sync_account_user_changes_pending
        ON sync_account_user_changes(origin_device_id, account_sync_id, revision);

      CREATE TABLE IF NOT EXISTS sync_account_user_event_deliveries (
        delivery_id TEXT PRIMARY KEY,
        change_id TEXT NOT NULL,
        recipient_device_id TEXT NOT NULL,
        recipient_registration_generation INTEGER NOT NULL CHECK (recipient_registration_generation > 0),
        delivery_kind TEXT NOT NULL DEFAULT 'revision' CHECK (delivery_kind IN ('revision', 'snapshot')),
        event_id TEXT NOT NULL UNIQUE,
        event_json TEXT NOT NULL CHECK (json_valid(event_json)),
        event_digest_sha256 TEXT NOT NULL CHECK (length(event_digest_sha256) = 64),
        remote_file_id TEXT,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'published')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        published_at TEXT,
        FOREIGN KEY (change_id) REFERENCES sync_account_user_changes(change_id) ON DELETE RESTRICT,
        UNIQUE (change_id, recipient_device_id, recipient_registration_generation)
      );

      CREATE INDEX IF NOT EXISTS idx_sync_account_user_deliveries_pending
        ON sync_account_user_event_deliveries(status, recipient_device_id);

      CREATE TABLE IF NOT EXISTS sync_account_user_event_inbox (
        event_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        sender_device_id TEXT NOT NULL,
        sender_registration_generation INTEGER NOT NULL DEFAULT 1 CHECK (sender_registration_generation > 0),
        recipient_device_id TEXT NOT NULL,
        account_sync_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        account_role TEXT NOT NULL DEFAULT 'cashier' CHECK (account_role IN ('admin', 'manager', 'cashier')),
        action TEXT NOT NULL DEFAULT 'snapshot' CHECK (action IN ('snapshot', 'create', 'update', 'username', 'password', 'password-reset', 'admin-recovery')),
        event_digest_sha256 TEXT NOT NULL CHECK (length(event_digest_sha256) = 64),
        status TEXT NOT NULL DEFAULT 'received'
          CHECK (status IN ('received', 'applied', 'stale', 'waiting', 'conflict')),
        last_error TEXT,
        received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        applied_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sync_account_user_inbox_account
        ON sync_account_user_event_inbox(workspace_id, account_sync_id, revision, status);

      CREATE TRIGGER IF NOT EXISTS trg_sync_account_user_changes_immutable
      BEFORE UPDATE ON sync_account_user_changes
      BEGIN
        SELECT RAISE(ABORT, 'account user change snapshots are immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_account_user_changes_append_only
      BEFORE DELETE ON sync_account_user_changes
      BEGIN
        SELECT RAISE(ABORT, 'account user change history is append-only');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_account_user_delivery_content_immutable
      BEFORE UPDATE OF change_id, recipient_device_id, recipient_registration_generation, delivery_kind, event_id, event_json, event_digest_sha256 ON sync_account_user_event_deliveries
      BEGIN
        SELECT RAISE(ABORT, 'account user delivery content is immutable');
      END;
    `)

    const local = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    const users = db.prepare(`
      SELECT id, sync_id, sync_revision, username, app_role, is_active, password_hash,
        created_at, updated_at, sync_origin_device_id
      FROM users ORDER BY id
    `).all() as Array<{
      id: number
      sync_id: string
      sync_revision: number
      username: string
      app_role: 'admin' | 'manager' | 'cashier'
      is_active: number
      password_hash: string
      created_at: string
      updated_at: string
      sync_origin_device_id: string | null
    }>
    const updateDigest = db.prepare('UPDATE users SET sync_payload_digest = ? WHERE id = ?')
    const insertChange = db.prepare(`
      INSERT OR IGNORE INTO sync_account_user_changes (
        change_id, account_sync_id, revision, parent_revision, parent_digest_sha256,
        payload_digest_sha256, payload_json, origin_device_id
      ) VALUES (?, ?, ?, 0, NULL, ?, ?, ?)
    `)
    for (const user of users) {
      if (!user.sync_id || !Number.isSafeInteger(user.sync_revision) || user.sync_revision < 1 ||
          !['admin', 'manager', 'cashier'].includes(user.app_role) ||
          typeof user.password_hash !== 'string' || user.password_hash.length < 1) {
        throw new Error('Existing user account cannot be prepared for secure synchronization.')
      }
      const payload = {
        syncId: user.sync_id,
        revision: user.sync_revision,
        parentRevision: 0,
        parentDigestSha256: null,
        snapshot: true,
        actorSyncId: user.sync_id,
        action: 'snapshot',
        username: user.username,
        role: user.app_role,
        isActive: user.is_active === 1,
        passwordHash: user.password_hash,
        createdAt: user.created_at,
        updatedAt: user.updated_at
      }
      const payloadDigest = digest({
        syncId: payload.syncId,
        username: payload.username,
        role: payload.role,
        isActive: payload.isActive,
        passwordHash: payload.passwordHash,
        createdAt: payload.createdAt,
        updatedAt: payload.updatedAt
      })
      updateDigest.run(payloadDigest, user.id)
      insertChange.run(
        randomUUID(), user.sync_id, user.sync_revision, payloadDigest, JSON.stringify(payload),
        user.sync_origin_device_id ?? local?.setting_value ?? null
      )
    }
  }
}