import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { signLocalDeviceMessage } from './sync-device-key-storage.ts'
import {
  createAccountUserSyncEvent, digestAccountUserSyncEvent, digestAccountUserSyncPayload,
  validateAccountUserSyncPayload, verifyAccountUserSyncEvent,
  type AccountUserSyncEvent, type AccountUserSyncPayload
} from './sync-account-user-event.ts'
import { discoverGoogleDriveAccountEncryptionRecipients } from './sync-google-drive-account-encryption-recipients.ts'
import { publishGoogleDriveAccountUserSyncEvent } from './sync-google-drive-account-user-event-transport.ts'
import type { publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding } from './sync-google-drive-account-device-encryption-key-binding-service.ts'

interface AccountUserChangeRow {
  change_id: string; account_sync_id: string; revision: number; parent_revision: number;
  parent_digest_sha256: string | null; payload_digest_sha256: string; payload_json: string;
  origin_device_id: string | null; created_at: string
}
interface CurrentAccountUserRow {
  sync_id: string; sync_revision: number; sync_payload_digest: string; username: string;
  app_role: 'admin' | 'manager' | 'cashier'; is_active: number; password_hash: string;
  created_at: string; updated_at: string
}
export interface PublishAccountUserChangesResult {
  changesScanned: number; recipients: number; eventsPublished: number; eventsPending: number
}

async function ensureAndPublishDelivery(input: {
  db: Database.Database; safeStorage: SecureStorageAdapter; storageDirectory: string;
  accessToken: string; workspaceId: string;
  localSecurity: Awaited<ReturnType<typeof publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding>>;
  recipient: Awaited<ReturnType<typeof discoverGoogleDriveAccountEncryptionRecipients>>[number];
  change: AccountUserChangeRow; payload: AccountUserSyncPayload; deliveryKind: 'revision' | 'snapshot'; platform: NodeJS.Platform;
  fetcher?: typeof fetch
}): Promise<boolean> {
  const existing = input.db.prepare(`
    SELECT event_id, event_json, event_digest_sha256, delivery_kind, status FROM sync_account_user_event_deliveries
    WHERE change_id = ? AND recipient_device_id = ? AND recipient_registration_generation = ?
  `).get(input.change.change_id, input.recipient.deviceId, input.recipient.registrationGeneration) as {
    event_id: string; event_json: string; event_digest_sha256: string; delivery_kind: string; status: string
  } | undefined
  let event: AccountUserSyncEvent
  if (existing) {
    event = JSON.parse(existing.event_json) as AccountUserSyncEvent
    const verified = verifyAccountUserSyncEvent({
      event, senderRegistration: input.localSecurity.registration,
      senderSigningBinding: input.localSecurity.signingBinding,
      recipientRegistration: input.recipient.registration,
      recipientSigningBinding: input.recipient.signingBinding,
      recipientEncryptionBinding: input.recipient.encryptionBinding
    })
    if (existing.delivery_kind !== input.deliveryKind || verified.eventId !== existing.event_id || verified.accountSyncId !== input.payload.syncId ||
        verified.revision !== input.payload.revision || digestAccountUserSyncEvent(verified) !== existing.event_digest_sha256) {
      throw new Error('A persisted encrypted account delivery failed its signature, revision, or digest check.')
    }
    if (existing.status === 'published') return false
    if (existing.status !== 'pending') throw new Error('A persisted account delivery has an unsupported state.')
  } else {
    event = await createAccountUserSyncEvent({
      workspaceId: input.workspaceId, senderRegistration: input.localSecurity.registration,
      senderSigningBinding: input.localSecurity.signingBinding,
      recipientRegistration: input.recipient.registration,
      recipientSigningBinding: input.recipient.signingBinding,
      recipientEncryptionBinding: input.recipient.encryptionBinding, payload: input.payload,
      createdAt: input.change.created_at,
      signMessage: message => signLocalDeviceMessage(
        input.db, input.safeStorage, input.storageDirectory, message, input.platform,
        'BMC-ACCOUNT-USER-EVENT-V1:'
      )
    })
    verifyAccountUserSyncEvent({
      event, senderRegistration: input.localSecurity.registration,
      senderSigningBinding: input.localSecurity.signingBinding,
      recipientRegistration: input.recipient.registration,
      recipientSigningBinding: input.recipient.signingBinding,
      recipientEncryptionBinding: input.recipient.encryptionBinding
    })
    input.db.prepare(`
      INSERT INTO sync_account_user_event_deliveries (
        delivery_id, change_id, recipient_device_id, recipient_registration_generation,
        delivery_kind, event_id, event_json, event_digest_sha256, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending')
    `).run(
      randomUUID(), input.change.change_id, input.recipient.deviceId, input.recipient.registrationGeneration,
      input.deliveryKind, event.eventId, JSON.stringify(event), digestAccountUserSyncEvent(event)
    )
  }
  const reference = await publishGoogleDriveAccountUserSyncEvent({
    accessToken: input.accessToken, event, ...(input.fetcher ? { fetcher: input.fetcher } : {})
  })
  const updated = input.db.prepare(`
    UPDATE sync_account_user_event_deliveries SET status = 'published', remote_file_id = ?,
      published_at = CURRENT_TIMESTAMP WHERE event_id = ? AND status = 'pending'
  `).run(reference.fileId, event.eventId)
  if (updated.changes !== 1) throw new Error('The encrypted account delivery changed state during publication.')
  return true
}

/** Sends a current snapshot to new devices and ordered revisions to established recipients. */
export async function publishPendingGoogleDriveAccountUserChanges(input: {
  db: Database.Database; safeStorage: SecureStorageAdapter; storageDirectory: string;
  recoveryDirectory?: string; accessToken: string; workspaceId: string;
  localSecurity: Awaited<ReturnType<typeof publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding>>;
  platform?: NodeJS.Platform; fetcher?: typeof fetch
}): Promise<PublishAccountUserChangesResult> {
  const localDeviceId = input.localSecurity.registration.deviceId
  if (input.localSecurity.registration.workspaceId !== input.workspaceId) {
    throw new Error('Local account encryption identity belongs to a different sync workspace.')
  }
  const recipients = await discoverGoogleDriveAccountEncryptionRecipients({
    db: input.db, accessToken: input.accessToken, workspaceId: input.workspaceId,
    ...(input.fetcher ? { fetcher: input.fetcher } : {})
  })
  const changes = input.db.prepare(`
    SELECT change_id, account_sync_id, revision, parent_revision, parent_digest_sha256,
      payload_digest_sha256, payload_json, origin_device_id, created_at
    FROM sync_account_user_changes
    WHERE (origin_device_id IS NULL OR origin_device_id = ?)
      AND EXISTS (SELECT 1 FROM users u WHERE u.sync_id = sync_account_user_changes.account_sync_id)
      AND NOT (
        EXISTS (
          SELECT 1 FROM app_settings s
          WHERE s.setting_key = 'google_drive_auto_admin_account_link_pending' AND s.setting_value = 'true'
        )
        AND EXISTS (
          SELECT 1 FROM users admin_user
          WHERE admin_user.sync_id = sync_account_user_changes.account_sync_id AND admin_user.app_role = 'admin'
        )
      )
    ORDER BY account_sync_id, revision
  `).all(localDeviceId) as AccountUserChangeRow[]
  const grouped = new Map<string, AccountUserChangeRow[]>()
  for (const change of changes) {
    if (change.origin_device_id && change.origin_device_id !== localDeviceId) {
      throw new Error('An account user snapshot was created by a different device identity. Account delivery is paused.')
    }
    const payload = validateAccountUserSyncPayload(JSON.parse(change.payload_json))
    if (payload.syncId !== change.account_sync_id || payload.revision !== change.revision ||
        payload.parentRevision !== change.parent_revision || payload.parentDigestSha256 !== change.parent_digest_sha256 ||
        digestAccountUserSyncPayload(payload) !== change.payload_digest_sha256) {
      throw new Error('A queued account user snapshot failed its immutable revision or content integrity check.')
    }
    const rows = grouped.get(change.account_sync_id) ?? []
    rows.push(change)
    grouped.set(change.account_sync_id, rows)
  }
  let eventsPublished = 0
  for (const [accountSyncId, accountChanges] of grouped) {
    const latestChange = accountChanges[accountChanges.length - 1]
    const current = input.db.prepare(`
      SELECT sync_id, sync_revision, sync_payload_digest, username, app_role, is_active,
        password_hash, created_at, updated_at FROM users WHERE sync_id = ?
    `).get(accountSyncId) as CurrentAccountUserRow | undefined
    if (!current || current.sync_revision !== latestChange.revision) {
      throw new Error('The current account state does not match its latest immutable outbox revision.')
    }
    for (const recipient of recipients) {
      const snapshotDelivery = input.db.prepare(`
        SELECT d.change_id, c.revision
        FROM sync_account_user_event_deliveries d
        INNER JOIN sync_account_user_changes c ON c.change_id = d.change_id
        WHERE c.account_sync_id = ? AND d.recipient_device_id = ?
          AND d.recipient_registration_generation = ? AND d.delivery_kind = 'snapshot'
        LIMIT 1
      `).get(accountSyncId, recipient.deviceId, recipient.registrationGeneration) as {
        change_id: string; revision: number
      } | undefined
      if (snapshotDelivery) {
        const snapshotChange = accountChanges.find(change => change.change_id === snapshotDelivery.change_id)
        if (!snapshotChange) throw new Error('A persisted account snapshot delivery has no matching immutable outbox row.')
        const snapshotChangePayload = validateAccountUserSyncPayload(JSON.parse(snapshotChange.payload_json))
        if (await ensureAndPublishDelivery({
          db: input.db, safeStorage: input.safeStorage, storageDirectory: input.storageDirectory,
          accessToken: input.accessToken, workspaceId: input.workspaceId, localSecurity: input.localSecurity,
          recipient, change: snapshotChange, payload: snapshotChangePayload, deliveryKind: 'snapshot',
          platform: input.platform ?? process.platform, ...(input.fetcher ? { fetcher: input.fetcher } : {})
        })) eventsPublished += 1
      }
      const lastPublished = input.db.prepare(`
        SELECT MAX(c.revision) AS revision
        FROM sync_account_user_event_deliveries d
        INNER JOIN sync_account_user_changes c ON c.change_id = d.change_id
        WHERE c.account_sync_id = ? AND d.recipient_device_id = ?
          AND d.recipient_registration_generation = ? AND d.status = 'published'
      `).get(accountSyncId, recipient.deviceId, recipient.registrationGeneration) as { revision: number | null }
      const lastReceived = input.db.prepare(`
        SELECT MAX(revision) AS revision
        FROM sync_account_user_event_inbox
        WHERE workspace_id = ? AND sender_device_id = ? AND sender_registration_generation = ? AND account_sync_id = ?
          AND status IN ('applied', 'stale')
      `).get(input.workspaceId, recipient.deviceId, recipient.registrationGeneration, accountSyncId) as { revision: number | null }
      const baselineRevision = Math.max(
        snapshotDelivery?.revision ?? 0,
        lastPublished.revision ?? 0,
        lastReceived.revision ?? 0
      )
      const pendingDeliveries = input.db.prepare(`
        SELECT change_id FROM sync_account_user_event_deliveries
        WHERE recipient_device_id = ? AND recipient_registration_generation = ? AND status = 'pending'
      `).all(recipient.deviceId, recipient.registrationGeneration) as Array<{ change_id: string }>
      const pendingChangeIds = new Set(pendingDeliveries.map(row => row.change_id))
      if (baselineRevision === 0 && pendingChangeIds.size === 0) {
        const snapshot = validateAccountUserSyncPayload({
          syncId: current.sync_id, revision: current.sync_revision, parentRevision: 0,
          parentDigestSha256: null, snapshot: true, actorSyncId: current.sync_id, action: 'snapshot',
          username: current.username, role: current.app_role, isActive: current.is_active === 1,
          passwordHash: current.password_hash, createdAt: current.created_at, updatedAt: current.updated_at
        })
        if (digestAccountUserSyncPayload(snapshot) !== current.sync_payload_digest) {
          throw new Error('The current account snapshot does not match its recorded state digest.')
        }
        if (await ensureAndPublishDelivery({
          db: input.db, safeStorage: input.safeStorage, storageDirectory: input.storageDirectory,
          accessToken: input.accessToken, workspaceId: input.workspaceId, localSecurity: input.localSecurity,
          recipient, change: latestChange, payload: snapshot, deliveryKind: 'snapshot',
          platform: input.platform ?? process.platform, ...(input.fetcher ? { fetcher: input.fetcher } : {})
        })) eventsPublished += 1
        continue
      }
      for (const change of accountChanges.filter(item =>
        item.revision > baselineRevision || pendingChangeIds.has(item.change_id)
      )) {
        const payload = validateAccountUserSyncPayload(JSON.parse(change.payload_json))
        if (await ensureAndPublishDelivery({
          db: input.db, safeStorage: input.safeStorage, storageDirectory: input.storageDirectory,
          accessToken: input.accessToken, workspaceId: input.workspaceId, localSecurity: input.localSecurity,
          recipient, change, payload, deliveryKind: 'revision', platform: input.platform ?? process.platform,
          ...(input.fetcher ? { fetcher: input.fetcher } : {})
        })) eventsPublished += 1
      }
    }
  }
  const pending = input.db.prepare("SELECT COUNT(*) AS count FROM sync_account_user_event_deliveries WHERE status = 'pending'").get() as { count: number }
  const eventsPending = pending.count + (recipients.length === 0 ? changes.length : 0)
  return { changesScanned: changes.length, recipients: recipients.length, eventsPublished, eventsPending }
}