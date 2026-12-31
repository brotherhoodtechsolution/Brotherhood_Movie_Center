import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { userAccountSyncIdentityMigration } from '../src/main/database/migrations/035_user_account_sync_identity.ts'
import { accountUserEventLedgerMigration } from '../src/main/database/migrations/036_account_user_event_ledger.ts'
import { digestAccountUserSyncPayload, type AccountUserSyncPayload } from '../src/main/database/sync-account-user-event.ts'
import { applyIncomingAccountUserPayload } from '../src/main/database/sync-account-user-event-apply.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const localDeviceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const senderDeviceId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const adminSyncId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const cashierSyncId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const remoteAdminSyncId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const localHash = 'scrypt:' + '1'.repeat(32) + ':' + '2'.repeat(128)
const remoteHash = 'scrypt:' + '3'.repeat(32) + ':' + '4'.repeat(128)

function fixture(includeCashier = true): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL, updated_at TEXT);
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      role TEXT NOT NULL, app_role TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, sync_id TEXT NOT NULL,
      sync_revision INTEGER NOT NULL DEFAULT 1, sync_origin_device_id TEXT
    );
    CREATE TABLE audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, action TEXT NOT NULL,
      entity TEXT NOT NULL, entity_id TEXT, details TEXT
    );
    INSERT INTO app_settings (setting_key, setting_value) VALUES ('sync_device_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb');
  `)
  const insert = db.prepare(`
    INSERT INTO users (username, password_hash, role, app_role, is_active, created_at, updated_at, sync_id, sync_revision, sync_origin_device_id)
    VALUES (?, ?, ?, ?, 1, '2026-12-28 09:00:00', '2026-12-29 10:00:00', ?, 1, ?)
  `)
  insert.run('admin01', localHash, 'admin', 'admin', adminSyncId, localDeviceId)
  if (includeCashier) insert.run('cashier01', localHash, 'staff', 'cashier', cashierSyncId, localDeviceId)
  userAccountSyncIdentityMigration.up(db)
  accountUserEventLedgerMigration.up(db)
  return db
}

function eventPayload(input: Partial<AccountUserSyncPayload> & Pick<AccountUserSyncPayload, 'syncId' | 'revision' | 'username' | 'role' | 'isActive' | 'passwordHash'>): AccountUserSyncPayload {
  return {
    syncId: input.syncId, revision: input.revision, parentRevision: input.parentRevision ?? 0,
    parentDigestSha256: input.parentDigestSha256 ?? null, snapshot: input.snapshot ?? false,
    actorSyncId: input.actorSyncId ?? adminSyncId, action: input.action ?? 'update',
    username: input.username, role: input.role, isActive: input.isActive, passwordHash: input.passwordHash,
    createdAt: input.createdAt ?? '2026-12-28 09:00:00', updatedAt: input.updatedAt ?? '2026-12-29 10:00:00'
  }
}

function apply(db: Database.Database, payload: AccountUserSyncPayload, eventId: string): ReturnType<typeof applyIncomingAccountUserPayload> {
  return applyIncomingAccountUserPayload({
    db, workspaceId, senderDeviceId, senderRegistrationGeneration: 1, eventId, eventDigestSha256: eventId.replace(/-/g, '').padEnd(64, 'a').slice(0, 64), payload
  })
}

test('new user creation applies only when an active administrator authorizes it', () => {
  const db = fixture(false)
  try {
    const payload = eventPayload({
      syncId: cashierSyncId, revision: 1, parentRevision: 0, parentDigestSha256: null, snapshot: false,
      actorSyncId: adminSyncId, action: 'create', username: 'cashier01', role: 'cashier', isActive: true, passwordHash: remoteHash
    })
    const result = apply(db, payload, '11111111-1111-4111-8111-111111111112')
    assert.equal(result.status, 'applied')
    const user = db.prepare('SELECT username, password_hash, app_role, sync_revision FROM users WHERE sync_id = ?').get(cashierSyncId) as {
      username: string; password_hash: string; app_role: string; sync_revision: number
    }
    assert.deepEqual(user, { username: 'cashier01', password_hash: remoteHash, app_role: 'cashier', sync_revision: 1 })
  } finally { db.close() }
})

test('account revisions apply in order and wait for a missing parent revision', () => {
  const db = fixture()
  try {
    const current = db.prepare('SELECT sync_payload_digest FROM users WHERE sync_id = ?').get(cashierSyncId) as { sync_payload_digest: string }
    const revision2 = eventPayload({
      syncId: cashierSyncId, revision: 2, parentRevision: 1, parentDigestSha256: current.sync_payload_digest,
      actorSyncId: adminSyncId, action: 'update', username: 'cashier02', role: 'cashier', isActive: true, passwordHash: remoteHash
    })
    const revision3 = eventPayload({
      syncId: cashierSyncId, revision: 3, parentRevision: 2, parentDigestSha256: digestAccountUserSyncPayload(revision2),
      actorSyncId: adminSyncId, action: 'update', username: 'cashier03', role: 'cashier', isActive: true, passwordHash: remoteHash
    })
    assert.equal(apply(db, revision3, '11111111-1111-4111-8111-111111111113').status, 'waiting')
    assert.equal(apply(db, revision2, '11111111-1111-4111-8111-111111111114').status, 'applied')
    assert.equal(apply(db, revision3, '11111111-1111-4111-8111-111111111113').status, 'applied')
    const row = db.prepare('SELECT username, sync_revision FROM users WHERE sync_id = ?').get(cashierSyncId) as { username: string; sync_revision: number }
    assert.deepEqual(row, { username: 'cashier03', sync_revision: 3 })
  } finally { db.close() }
})

test('concurrent account branches with the same revision are reported as conflicts', () => {
  const db = fixture()
  try {
    const current = db.prepare('SELECT sync_payload_digest FROM users WHERE sync_id = ?').get(cashierSyncId) as { sync_payload_digest: string }
    const revision2 = eventPayload({
      syncId: cashierSyncId, revision: 2, parentRevision: 1, parentDigestSha256: current.sync_payload_digest,
      actorSyncId: adminSyncId, action: 'update', username: 'cashier-remote', role: 'cashier', isActive: true, passwordHash: remoteHash
    })
    const competing = eventPayload({
      syncId: cashierSyncId, revision: 2, parentRevision: 1, parentDigestSha256: current.sync_payload_digest,
      actorSyncId: adminSyncId, action: 'update', username: 'cashier-local', role: 'cashier', isActive: true, passwordHash: localHash
    })
    assert.equal(apply(db, revision2, '11111111-1111-4111-8111-111111111115').status, 'applied')
    assert.equal(apply(db, competing, '11111111-1111-4111-8111-111111111116').status, 'conflict')
  } finally { db.close() }
})

test('recovered administrator links to the shared identity while preserving its new local password', () => {
  const db = fixture(false)
  try {
    const payload = eventPayload({
      syncId: remoteAdminSyncId, revision: 4, parentRevision: 0, parentDigestSha256: null, snapshot: true,
      actorSyncId: remoteAdminSyncId, action: 'snapshot', username: 'sharedadmin', role: 'admin', isActive: true, passwordHash: remoteHash
    })
    const eventId = '11111111-1111-4111-8111-111111111117'
    assert.equal(apply(db, payload, eventId).status, 'conflict')
    db.prepare("INSERT INTO app_settings (setting_key, setting_value) VALUES ('google_drive_auto_admin_account_link_pending', 'true')").run()
    const result = apply(db, payload, eventId)
    assert.equal(result.status, 'applied')
    const admin = db.prepare('SELECT sync_id, username, password_hash, sync_revision FROM users WHERE id = 1').get() as {
      sync_id: string; username: string; password_hash: string; sync_revision: number
    }
    assert.equal(admin.sync_id, remoteAdminSyncId)
    assert.equal(admin.username, 'sharedadmin')
    assert.equal(admin.password_hash, localHash)
    assert.equal(admin.sync_revision, 5)
    const marker = db.prepare("SELECT 1 FROM app_settings WHERE setting_key = 'google_drive_auto_admin_account_link_pending'").get()
    assert.equal(marker, undefined)
    const queued = db.prepare('SELECT revision, parent_revision, parent_digest_sha256 FROM sync_account_user_changes WHERE account_sync_id = ? ORDER BY revision DESC LIMIT 1').get(remoteAdminSyncId) as {
      revision: number; parent_revision: number; parent_digest_sha256: string
    }
    assert.equal(queued.revision, 5)
    assert.equal(queued.parent_revision, 4)
    assert.equal(queued.parent_digest_sha256, digestAccountUserSyncPayload(payload))
  } finally { db.close() }
})

test('a remote event cannot deactivate the last active administrator', () => {
  const db = fixture(false)
  try {
    const current = db.prepare('SELECT sync_payload_digest FROM users WHERE sync_id = ?').get(adminSyncId) as { sync_payload_digest: string }
    const payload = eventPayload({
      syncId: adminSyncId, revision: 2, parentRevision: 1, parentDigestSha256: current.sync_payload_digest,
      actorSyncId: adminSyncId, action: 'admin-recovery', username: 'admin01', role: 'admin', isActive: false, passwordHash: remoteHash
    })
    assert.equal(apply(db, payload, '11111111-1111-4111-8111-111111111118').status, 'conflict')
  } finally { db.close() }
})