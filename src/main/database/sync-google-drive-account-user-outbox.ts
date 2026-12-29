import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { signLocalDeviceMessage } from './sync-device-key-storage.ts'
import {
  createAccountUserSyncEvent,
  type AccountUserSyncEvent,
  digestAccountUserSyncEvent,
  digestAccountUserSyncPayload,
  validateAccountUserSyncPayload,
  verifyAccountUserSyncEvent
} from './sync-account-user-event.ts'
import { discoverGoogleDriveAccountEncryptionRecipients } from './sync-google-drive-account-encryption-recipients.ts'
import { publishGoogleDriveAccountUserSyncEvent } from './sync-google-drive-account-user-event-transport.ts'
import type { publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding } from './sync-google-drive-account-device-encryption-key-binding-service.ts'

interface AccountUserChangeRow {
  change_id: string
  account_sync_id: string
  revision: number
  parent_revision: number
  parent_digest_sha256: string | null
  payload_digest_sha256: string
  payload_json: string
  origin_device_id: string | null
  created_at: string
}

export interface PublishAccountUserChangesResult {
  changesScanned: number
  recipients: number
  eventsPublished: number
  eventsPending: number
}

/**
 * Fans each immutable local account snapshot out to every active registered
 * recipient. Each delivery is encrypted to that recipient and persisted before
 * upload so retries reuse the same event ID, ciphertext and device signature.
 */
export async function publishPendingGoogleDriveAccountUserChanges(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  recoveryDirectory?: string
  accessToken: string
  workspaceId: string
  localSecurity: Awaited<ReturnType<typeof publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding>>
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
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
    ORDER BY account_sync_id, revision
  `).all(localDeviceId) as AccountUserChangeRow[]
  let eventsPublished = 0
  let eventsPending = 0
  for (const change of changes) {
    const payload = validateAccountUserSyncPayload(JSON.parse(change.payload_json))
    if (payload.syncId !== change.account_sync_id || payload.revision !== change.revision ||
        payload.parentRevision !== change.parent_revision || payload.parentDigestSha256 !== change.parent_digest_sha256 ||
        digestAccountUserSyncPayload(payload) !== change.payload_digest_sha256) {
      throw new Error('A queued account user snapshot failed its immutable revision or content integrity check.')
    }
    if (change.origin_device_id && change.origin_device_id !== localDeviceId) {
      throw new Error('An account user snapshot was created by a different device identity. Account delivery is paused.')
    }
    for (const recipient of recipients) {
      const existing = input.db.prepare(`
        SELECT delivery_id, event_id, event_json, event_digest_sha256, status
        FROM sync_account_user_event_deliveries
        WHERE change_id = ? AND recipient_device_id = ? AND recipient_registration_generation = ?
      `).get(change.change_id, recipient.deviceId, recipient.registrationGeneration) as {
        delivery_id: string; event_id: string; event_json: string; event_digest_sha256: string; status: string
      } | undefined
      let event: AccountUserSyncEvent
      if (existing) {
        event = JSON.parse(existing.event_json)
        const verified = verifyAccountUserSyncEvent({
          event,
          senderRegistration: input.localSecurity.registration,
          senderSigningBinding: input.localSecurity.signingBinding,
          recipientRegistration: recipient.registration,
          recipientSigningBinding: recipient.signingBinding,
          recipientEncryptionBinding: recipient.encryptionBinding
        })
        if (verified.eventId !== existing.event_id || digestAccountUserSyncEvent(verified) !== existing.event_digest_sha256) {
          throw new Error('A persisted encrypted account delivery failed its signature or digest check.')
        }
        if (existing.status === 'published') continue
      } else {
        event = await createAccountUserSyncEvent({
          workspaceId: input.workspaceId,
          senderRegistration: input.localSecurity.registration,
          senderSigningBinding: input.localSecurity.signingBinding,
          recipientRegistration: recipient.registration,
          recipientSigningBinding: recipient.signingBinding,
          recipientEncryptionBinding: recipient.encryptionBinding,
          payload,
          createdAt: change.created_at,
          signMessage: message => signLocalDeviceMessage(
            input.db, input.safeStorage, input.storageDirectory, message,
            input.platform ?? process.platform, 'BMC-ACCOUNT-USER-EVENT-V1:'
          )
        })
        const eventDigest = digestAccountUserSyncEvent(event)
        const deliveryId = randomUUID()
        input.db.prepare(`
          INSERT INTO sync_account_user_event_deliveries (
            delivery_id, change_id, recipient_device_id, recipient_registration_generation,
            event_id, event_json, event_digest_sha256, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending')
        `).run(
          deliveryId, change.change_id, recipient.deviceId, recipient.registrationGeneration,
          event.eventId, JSON.stringify(event), eventDigest
        )
      }
      const reference = await publishGoogleDriveAccountUserSyncEvent({
        accessToken: input.accessToken, event, ...(input.fetcher ? { fetcher: input.fetcher } : {})
      })
      input.db.prepare(`
        UPDATE sync_account_user_event_deliveries
        SET status = 'published', remote_file_id = ?, published_at = CURRENT_TIMESTAMP
        WHERE event_id = ? AND status = 'pending'
      `).run(reference.fileId, event.eventId)
      eventsPublished += 1
    }
  }
  const pending = input.db.prepare(
    "SELECT COUNT(*) AS count FROM sync_account_user_event_deliveries WHERE status = 'pending'"
  ).get() as { count: number }
  eventsPending = pending.count + (recipients.length === 0 ? changes.length : 0)
  return { changesScanned: changes.length, recipients: recipients.length, eventsPublished, eventsPending }
}