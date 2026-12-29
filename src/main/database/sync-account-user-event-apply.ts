import type Database from 'better-sqlite3'
import {
  digestAccountUserSyncPayload,
  validateAccountUserSyncPayload,
  type AccountUserSyncPayload
} from './sync-account-user-event.ts'
import { recordRelayedLocalAccountUserChange, recordUpdatedLocalAccountUserChange } from './sync-account-user-change-outbox.ts'

export type AccountUserEventApplyStatus = 'applied' | 'stale' | 'waiting' | 'conflict'

export interface AccountUserEventApplyResult {
  status: AccountUserEventApplyStatus
  userId?: number
  reason?: string
}

interface ExistingUser {
  id: number
  sync_id: string
  sync_revision: number
  sync_payload_digest: string
  username: string
  app_role: 'admin' | 'manager' | 'cashier'
  is_active: number
}

function updateInboxStatus(db: Database.Database, eventId: string, status: AccountUserEventApplyStatus, reason?: string): void {
  db.prepare(`
    UPDATE sync_account_user_event_inbox
    SET status = ?, last_error = ?, applied_at = CASE WHEN ? IN ('applied', 'stale') THEN CURRENT_TIMESTAMP ELSE applied_at END
    WHERE event_id = ?
  `).run(status, reason ?? null, status, eventId)
}

function recordConflict(db: Database.Database, eventId: string, reason: string): AccountUserEventApplyResult {
  updateInboxStatus(db, eventId, 'conflict', reason)
  return { status: 'conflict', reason }
}

function readExistingUser(db: Database.Database, syncId: string): ExistingUser | undefined {
  return db.prepare(`
    SELECT id, sync_id, sync_revision, sync_payload_digest, username, app_role, is_active
    FROM users WHERE sync_id = ?
  `).get(syncId) as ExistingUser | undefined
}

function readActor(db: Database.Database, syncId: string): ExistingUser | undefined {
  return readExistingUser(db, syncId)
}

function authorizeAccountChange(
  db: Database.Database,
  payload: AccountUserSyncPayload,
  target: ExistingUser | undefined
): { allowed: true; actorId: number | null } | { allowed: false; status: 'waiting' | 'conflict'; reason: string } {
  if (payload.snapshot && payload.action === 'snapshot' && payload.actorSyncId === payload.syncId) {
    return { allowed: true, actorId: target?.id ?? null }
  }
  if (!target) {
    if (payload.action === 'create') {
      const actor = readActor(db, payload.actorSyncId)
      if (!actor) {
        return { allowed: false, status: 'waiting', reason: 'The administrator account authorizing this change has not synchronized yet.' }
      }
      if (actor.is_active !== 1 || actor.app_role !== 'admin') {
        return { allowed: false, status: 'conflict', reason: 'Only an active administrator can create a synchronized account.' }
      }
      return { allowed: true, actorId: actor.id }
    }
    return { allowed: false, status: 'waiting', reason: 'The target account must be established before this change can be applied.' }
  }
  const selfChange = payload.actorSyncId === payload.syncId
  if (selfChange && ['password', 'username', 'admin-recovery', 'password-reset'].includes(payload.action)) {
    if (target.is_active !== 1) {
      return { allowed: false, status: 'conflict', reason: 'A disabled account cannot authorize its own account change.' }
    }
    if (payload.action !== 'password' && target.app_role !== 'admin') {
      return { allowed: false, status: 'conflict', reason: 'Only an active administrator can perform this account action.' }
    }
    return { allowed: true, actorId: target.id }
  }
  const actor = readActor(db, payload.actorSyncId)
  if (!actor) {
    return { allowed: false, status: 'waiting', reason: 'The administrator account authorizing this change has not synchronized yet.' }
  }
  if (actor.is_active !== 1 || actor.app_role !== 'admin') {
    return { allowed: false, status: 'conflict', reason: 'The account change was not authorized by an active administrator.' }
  }
  return { allowed: true, actorId: actor.id }
}

function tryLinkRecoveredAdministrator(
  db: Database.Database,
  payload: AccountUserSyncPayload,
  payloadDigest: string,
  senderDeviceId: string
): number | null {
  if (!payload.snapshot || payload.action !== 'snapshot' || payload.role !== 'admin' || !payload.isActive ||
      payload.actorSyncId !== payload.syncId) return null
  const marker = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_admin_account_link_pending'"
  ).get() as { setting_value: string } | undefined
  if (marker?.setting_value !== 'true') return null
  const admins = db.prepare(`
    SELECT id, username, password_hash FROM users
    WHERE app_role = 'admin' AND is_active = 1
    ORDER BY id
  `).all() as Array<{ id: number; username: string; password_hash: string }>
  if (admins.length !== 1) throw new Error('Administrator account linking requires exactly one active local administrator.')
  const localAdmin = admins[0]
  const conflict = db.prepare(
    'SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id <> ? LIMIT 1'
  ).get(payload.username, localAdmin.id)
  if (conflict) throw new Error('The synchronized administrator username is already used by another local account.')
  db.prepare(`
    UPDATE users SET sync_id = ?, username = ?, role = 'admin', app_role = 'admin', is_active = 1, created_at = ?,
      sync_revision = ?, sync_payload_digest = ?, sync_origin_device_id = ?,
      sync_updated_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `).run(payload.syncId, payload.username, payload.createdAt, payload.revision, payloadDigest, senderDeviceId, localAdmin.id)
  db.prepare("DELETE FROM app_settings WHERE setting_key = 'google_drive_auto_admin_account_link_pending'").run()
  db.prepare(`
    INSERT INTO app_settings (setting_key, setting_value)
    VALUES ('google_drive_auto_admin_account_link_complete', 'true')
    ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'true'
  `).run()
  // Keep the locally recovered password. Preserve the remote baseline for relay,
  // then queue it as the next revision based on that shared identity.
  recordUpdatedLocalAccountUserChange(db, localAdmin.id, localAdmin.id, 'admin-recovery')
  db.prepare(`
    INSERT INTO audit_logs (user_id, action, entity, entity_id, details)
    VALUES (?, 'account-sync-admin-link', 'users', ?, 'Linked the recovered local administrator to the shared account identity')
  `).run(localAdmin.id, localAdmin.id)
  return localAdmin.id
}

export function applyIncomingAccountUserPayload(input: {
  db: Database.Database
  workspaceId: string
  senderDeviceId: string
  senderRegistrationGeneration: number
  eventId: string
  eventDigestSha256: string
  payload: unknown
}): AccountUserEventApplyResult {
  const payload = validateAccountUserSyncPayload(input.payload)
  const payloadDigest = digestAccountUserSyncPayload(payload)
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
  if (!/^[a-f0-9]{64}$/i.test(input.eventDigestSha256) ||
      !uuidPattern.test(input.eventId) || !uuidPattern.test(input.workspaceId) ||
      !uuidPattern.test(input.senderDeviceId) || !Number.isSafeInteger(input.senderRegistrationGeneration) || input.senderRegistrationGeneration < 1) {
    throw new Error('Incoming account user event identity is invalid.')
  }
  return input.db.transaction((): AccountUserEventApplyResult => {
    const localDevice = input.db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!localDevice?.setting_value) {
      throw new Error('The local synchronization device identity is unavailable.')
    }
    input.db.prepare(`
      INSERT OR IGNORE INTO sync_account_user_event_inbox (
        event_id, workspace_id, sender_device_id, sender_registration_generation, recipient_device_id, account_sync_id, revision, account_role, action, event_digest_sha256
      ) VALUES (?, ?, ?, ?, (SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'), ?, ?, ?, ?, ?, ?)
    `).run(input.eventId, input.workspaceId, input.senderDeviceId, input.senderRegistrationGeneration, payload.syncId, payload.revision, payload.role, payload.action, input.eventDigestSha256)
    const inbox = input.db.prepare(
      `SELECT workspace_id, sender_device_id, sender_registration_generation, recipient_device_id, account_sync_id, revision,
        account_role, action, event_digest_sha256, status FROM sync_account_user_event_inbox WHERE event_id = ?`
    ).get(input.eventId) as {
      workspace_id: string; sender_device_id: string; sender_registration_generation: number; recipient_device_id: string;
      account_sync_id: string; revision: number; account_role: string; action: string;
      event_digest_sha256: string; status: string
    } | undefined
    if (!inbox || inbox.workspace_id !== input.workspaceId || inbox.sender_device_id !== input.senderDeviceId ||
        inbox.sender_registration_generation !== input.senderRegistrationGeneration || inbox.recipient_device_id !== localDevice.setting_value || inbox.account_sync_id !== payload.syncId ||
        inbox.revision !== payload.revision || inbox.account_role !== payload.role || inbox.action !== payload.action ||
        inbox.event_digest_sha256 !== input.eventDigestSha256) {
      return recordConflict(input.db, input.eventId, 'The event identity was reused with different content or device context.')
    }
    if (inbox.status === 'applied' || inbox.status === 'stale') {
      return { status: inbox.status }
    }
    const existing = readExistingUser(input.db, payload.syncId)
    if (!existing && payload.snapshot && payload.action === 'snapshot' && payload.role === 'admin') {
      const recoveryRequired = input.db.prepare(
        "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_admin_recovery_required'"
      ).get() as { setting_value: string } | undefined
      if (recoveryRequired?.setting_value === 'true') {
        const reason = 'Complete local administrator recovery before linking the shared administrator account.'
        updateInboxStatus(input.db, input.eventId, 'waiting', reason)
        return { status: 'waiting', reason }
      }
    }
    if (!existing) {
      const linkRecoveredAdmin = input.db.transaction(() =>
        tryLinkRecoveredAdministrator(input.db, payload, payloadDigest, input.senderDeviceId)
      )
      try {
        const linkedAdminId = linkRecoveredAdmin()
        if (linkedAdminId !== null) {
          updateInboxStatus(input.db, input.eventId, 'applied')
          return { status: 'applied', userId: linkedAdminId }
        }
      } catch (error) {
        return recordConflict(input.db, input.eventId, error instanceof Error ? error.message : 'Administrator account linking failed safely.')
      }
      if (!payload.snapshot && payload.parentRevision !== 0) {
        return recordConflict(input.db, input.eventId, 'The account change is missing its initial account snapshot.')
      }
      if (payload.snapshot && payload.role === 'admin') {
        const activeAdmins = input.db.prepare(
          "SELECT COUNT(*) AS count FROM users WHERE app_role = 'admin' AND is_active = 1"
        ).get() as { count: number }
        if (activeAdmins.count > 0) {
          return recordConflict(input.db, input.eventId, 'Administrator identity linking is required before importing a separate administrator snapshot.')
        }
      }
      const duplicateName = input.db.prepare(
        'SELECT id FROM users WHERE username = ? COLLATE NOCASE LIMIT 1'
      ).get(payload.username)
      if (duplicateName) {
        return recordConflict(input.db, input.eventId, 'A different local account already uses this username.')
      }
      const authorization = authorizeAccountChange(input.db, payload, undefined)
      if (!authorization.allowed && authorization.status === 'waiting') {
        updateInboxStatus(input.db, input.eventId, 'waiting', authorization.reason)
        return { status: 'waiting', reason: authorization.reason }
      }
      if (!authorization.allowed) return recordConflict(input.db, input.eventId, authorization.reason)
      const result = input.db.prepare(`
        INSERT INTO users (
          username, password_hash, role, app_role, is_active, created_at, updated_at,
          sync_id, sync_revision, sync_updated_at, sync_origin_device_id, sync_payload_digest
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, ?)
      `).run(
        payload.username, payload.passwordHash, payload.role === 'admin' ? 'admin' : 'staff', payload.role,
        payload.isActive ? 1 : 0, payload.createdAt, payload.updatedAt, payload.syncId, payload.revision,
        input.senderDeviceId, payloadDigest
      )
      const userId = Number(result.lastInsertRowid)
      recordRelayedLocalAccountUserChange(input.db, payload)
      input.db.prepare(`
        INSERT INTO audit_logs (user_id, action, entity, entity_id, details)
        VALUES (?, 'account-sync-create', 'users', ?, ?)
      `).run(authorization.actorId ?? userId, userId, 'Synchronized account revision ' + payload.revision + ' from a paired computer')
      updateInboxStatus(input.db, input.eventId, 'applied')
      return { status: 'applied', userId }
    }

    if (payload.revision < existing.sync_revision) {
      updateInboxStatus(input.db, input.eventId, 'stale')
      return { status: 'stale', userId: existing.id }
    }
    if (payload.revision === existing.sync_revision) {
      if (payloadDigest === existing.sync_payload_digest) {
        if (payload.snapshot && payload.action === 'snapshot' && payload.role === 'admin') {
          input.db.prepare("DELETE FROM app_settings WHERE setting_key = 'google_drive_auto_admin_account_link_pending'").run()
          input.db.prepare(`
            INSERT INTO app_settings (setting_key, setting_value)
            VALUES ('google_drive_auto_admin_account_link_complete', 'true')
            ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'true'
          `).run()
        }
        recordRelayedLocalAccountUserChange(input.db, payload)
        updateInboxStatus(input.db, input.eventId, 'applied')
        return { status: 'applied', userId: existing.id }
      }
      return recordConflict(input.db, input.eventId, 'Two different account states use the same revision. Manual recovery is required.')
    }
    if (payload.snapshot) {
      return recordConflict(input.db, input.eventId, 'A bootstrap snapshot cannot overwrite an existing shared account.')
    }
    if (payload.parentRevision > existing.sync_revision) {
      const reason = 'The account event is waiting for its parent revision.'
      updateInboxStatus(input.db, input.eventId, 'waiting', reason)
      return { status: 'waiting', userId: existing.id, reason }
    }
    if (payload.parentRevision !== existing.sync_revision || payload.parentDigestSha256 !== existing.sync_payload_digest ||
        payload.revision !== existing.sync_revision + 1) {
      return recordConflict(input.db, input.eventId, 'The account revision does not descend from the locally applied account state.')
    }
    const authorization = authorizeAccountChange(input.db, payload, existing)
    if (!authorization.allowed && authorization.status === 'waiting') {
      updateInboxStatus(input.db, input.eventId, 'waiting', authorization.reason)
      return { status: 'waiting', userId: existing.id, reason: authorization.reason }
    }
    if (!authorization.allowed) return recordConflict(input.db, input.eventId, authorization.reason)
    const duplicateName = input.db.prepare(
      'SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id <> ? LIMIT 1'
    ).get(payload.username, existing.id)
    if (duplicateName) return recordConflict(input.db, input.eventId, 'A different local account already uses the synchronized username.')
    if (existing.app_role === 'admin' && existing.is_active === 1 &&
        (payload.role !== 'admin' || !payload.isActive)) {
      const activeOthers = input.db.prepare(
        "SELECT COUNT(*) AS count FROM users WHERE app_role = 'admin' AND is_active = 1 AND id <> ?"
      ).get(existing.id) as { count: number }
      if (activeOthers.count === 0) return recordConflict(input.db, input.eventId, 'The account change would disable the last active administrator.')
    }
    input.db.prepare(`
      UPDATE users SET username = ?, password_hash = ?, role = ?, app_role = ?, is_active = ?,
        updated_at = ?, sync_revision = ?, sync_payload_digest = ?, sync_updated_at = CURRENT_TIMESTAMP,
        sync_origin_device_id = ?
      WHERE id = ?
    `).run(
      payload.username, payload.passwordHash, payload.role === 'admin' ? 'admin' : 'staff', payload.role,
      payload.isActive ? 1 : 0, payload.updatedAt, payload.revision, payloadDigest, input.senderDeviceId, existing.id
    )
    recordRelayedLocalAccountUserChange(input.db, payload)
    if (payload.action === 'admin-recovery' && payload.role === 'admin') {
      input.db.prepare(`
        UPDATE sync_account_user_event_inbox
        SET status = 'stale', last_error = 'Superseded by the linked workspace administrator identity.',
          applied_at = CURRENT_TIMESTAMP
        WHERE workspace_id = ? AND sender_device_id = ? AND account_sync_id <> ?
          AND account_role = 'admin' AND action = 'snapshot' AND status = 'conflict'
      `).run(input.workspaceId, input.senderDeviceId, payload.syncId)
    }
    input.db.prepare(`
      INSERT INTO audit_logs (user_id, action, entity, entity_id, details)
      VALUES (?, 'account-sync-update', 'users', ?, ?)
    `).run(authorization.actorId ?? existing.id, existing.id, 'Synchronized account revision ' + payload.revision + ' from a paired computer')
    updateInboxStatus(input.db, input.eventId, 'applied')
    return { status: 'applied', userId: existing.id }
  })()
}