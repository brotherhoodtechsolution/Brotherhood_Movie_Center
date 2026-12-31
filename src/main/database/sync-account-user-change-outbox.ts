import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  digestAccountUserSyncPayload,
  validateAccountUserSyncPayload,
  type AccountUserSyncPayload
} from './sync-account-user-event.ts'

interface UserAccountRow {
  id: number
  sync_id: string
  sync_revision: number
  sync_payload_digest: string
  username: string
  app_role: 'admin' | 'manager' | 'cashier'
  is_active: number
  password_hash: string
  created_at: string
  updated_at: string
  sync_origin_device_id: string | null
}

function localDeviceId(db: Database.Database): string | null {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  return row?.setting_value ?? null
}

function readUser(db: Database.Database, userId: number): UserAccountRow {
  const row = db.prepare(`
    SELECT id, sync_id, sync_revision, sync_payload_digest, username, app_role, is_active,
      password_hash, created_at, updated_at, sync_origin_device_id
    FROM users WHERE id = ?
  `).get(userId) as UserAccountRow | undefined
  if (!row || typeof row.sync_id !== 'string' || row.sync_id.length < 1 ||
      !Number.isSafeInteger(row.sync_revision) || row.sync_revision < 1) {
    throw new Error('User account is missing its stable synchronization identity.')
  }
  return row
}

function readActorSyncId(db: Database.Database, actorUserId: number): string {
  const actor = db.prepare('SELECT sync_id FROM users WHERE id = ?').get(actorUserId) as { sync_id: string } | undefined
  if (!actor?.sync_id) throw new Error('Account change actor is missing its stable synchronization identity.')
  return actor.sync_id
}

function payloadFromRow(
  row: UserAccountRow,
  revision: number,
  parentRevision: number,
  parentDigestSha256: string | null,
  snapshot: boolean,
  actorSyncId: string,
  action: AccountUserSyncPayload['action']
): AccountUserSyncPayload {
  return validateAccountUserSyncPayload({
    syncId: row.sync_id, revision, parentRevision, parentDigestSha256, snapshot,
    actorSyncId, action,
    username: row.username, role: row.app_role, isActive: row.is_active === 1,
    passwordHash: row.password_hash, createdAt: row.created_at, updatedAt: row.updated_at
  })
}

function insertChange(db: Database.Database, payload: AccountUserSyncPayload, originDeviceId: string | null): void {
  const payloadDigest = digestAccountUserSyncPayload(payload)
  db.prepare(`
    INSERT INTO sync_account_user_changes (
      change_id, account_sync_id, revision, parent_revision, parent_digest_sha256,
      payload_digest_sha256, payload_json, origin_device_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    randomUUID(), payload.syncId, payload.revision, payload.parentRevision, payload.parentDigestSha256,
    payloadDigest, JSON.stringify(payload), originDeviceId
  )
  db.prepare('UPDATE users SET sync_payload_digest = ?, sync_origin_device_id = COALESCE(?, sync_origin_device_id) WHERE id = ?')
    .run(payloadDigest, originDeviceId, (db.prepare('SELECT id FROM users WHERE sync_id = ?').get(payload.syncId) as { id: number }).id)
}

/** Records the initial account snapshot after a local user row has been inserted. */
export function recordNewLocalAccountUserChange(
  db: Database.Database,
  userId: number,
  actorUserId: number = userId,
  action: AccountUserSyncPayload['action'] = 'create'
): void {
  const row = readUser(db, userId)
  const existing = db.prepare(
    'SELECT payload_digest_sha256 FROM sync_account_user_changes WHERE account_sync_id = ? AND revision = ?'
  ).get(row.sync_id, row.sync_revision) as { payload_digest_sha256: string } | undefined
  const payload = payloadFromRow(row, row.sync_revision, 0, null, action === 'snapshot', readActorSyncId(db, actorUserId), action)
  const payloadDigest = digestAccountUserSyncPayload(payload)
  if (existing) {
    if (existing.payload_digest_sha256 !== payloadDigest) {
      throw new Error('A different account change already exists for this user revision.')
    }
    return
  }
  insertChange(db, payload, localDeviceId(db))
}

/** Persists a verified incoming revision locally so this device can relay it to later peers. */
export function recordRelayedLocalAccountUserChange(db: Database.Database, value: unknown): void {
  const payload = validateAccountUserSyncPayload(value)
  const userId = db.prepare('SELECT id FROM users WHERE sync_id = ?').get(payload.syncId) as { id: number } | undefined
  if (!userId) throw new Error('Relayed account state is missing its local user row.')
  const row = readUser(db, userId.id)
  const payloadDigest = digestAccountUserSyncPayload(payload)
  if (row.sync_revision !== payload.revision || row.sync_payload_digest !== payloadDigest) {
    throw new Error('Relayed account state does not match the locally applied revision.')
  }
  const existing = db.prepare(
    'SELECT payload_digest_sha256 FROM sync_account_user_changes WHERE account_sync_id = ? AND revision = ?'
  ).get(payload.syncId, payload.revision) as { payload_digest_sha256: string } | undefined
  if (existing) {
    if (existing.payload_digest_sha256 !== payloadDigest) {
      throw new Error('A different account state already occupies this relay revision.')
    }
    return
  }
  insertChange(db, payload, localDeviceId(db))
}

/** Records a local account mutation with a strict parent revision and state digest. */
export function recordUpdatedLocalAccountUserChange(
  db: Database.Database,
  userId: number,
  actorUserId: number = userId,
  action: AccountUserSyncPayload['action'] = 'password'
): void {
  const row = readUser(db, userId)
  const originDeviceId = localDeviceId(db) ?? row.sync_origin_device_id
  const parentRevision = row.sync_revision
  let parentDigest = row.sync_payload_digest
  if (!/^[a-f0-9]{64}$/i.test(parentDigest)) {
    const baseline = payloadFromRow(row, row.sync_revision, 0, null, true, row.sync_id, 'snapshot')
    parentDigest = digestAccountUserSyncPayload(baseline)
    db.prepare('UPDATE users SET sync_payload_digest = ? WHERE id = ?').run(parentDigest, userId)
    insertChange(db, baseline, originDeviceId)
  }
  const revision = parentRevision + 1
  if (!Number.isSafeInteger(revision)) throw new Error('User account synchronization revision is exhausted.')
  const payload = payloadFromRow(row, revision, parentRevision, parentDigest, false, readActorSyncId(db, actorUserId), action)
  const payloadDigest = digestAccountUserSyncPayload(payload)
  db.prepare(`
    UPDATE users SET sync_revision = ?, sync_payload_digest = ?,
      sync_updated_at = CURRENT_TIMESTAMP, sync_origin_device_id = COALESCE(?, sync_origin_device_id)
    WHERE id = ?
  `).run(revision, payloadDigest, originDeviceId, userId)
  db.prepare(`
    INSERT INTO sync_account_user_changes (
      change_id, account_sync_id, revision, parent_revision, parent_digest_sha256,
      payload_digest_sha256, payload_json, origin_device_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    randomUUID(), payload.syncId, payload.revision, payload.parentRevision, payload.parentDigestSha256,
    payloadDigest, JSON.stringify(payload), originDeviceId
  )
}