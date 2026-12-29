import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { loadLocalAccountEncryptionPrivateKey } from './sync-account-encryption-key-storage.ts'
import {
  decryptAccountUserSyncEvent, digestAccountUserSyncEvent, verifyAccountUserSyncEvent,
  type AccountUserSyncEvent, type AccountUserSyncPayload
} from './sync-account-user-event.ts'
import { applyIncomingAccountUserPayload, type AccountUserEventApplyStatus } from './sync-account-user-event-apply.ts'
import { discoverGoogleDriveAccountEncryptionRecipients } from './sync-google-drive-account-encryption-recipients.ts'
import { downloadGoogleDriveAccountUserSyncEvent, listGoogleDriveAccountUserSyncEvents } from './sync-google-drive-account-user-event-transport.ts'
import type { publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding } from './sync-google-drive-account-device-encryption-key-binding-service.ts'

export interface ReceiveAccountUserEventsResult {
  received: number; applied: number; stale: number; waiting: number; conflicts: number
}
interface DecryptedIncomingEvent {
  event: AccountUserSyncEvent; payload: AccountUserSyncPayload;
  senderDeviceId: string; eventDigestSha256: string
}

export async function receiveGoogleDriveAccountUserEvents(input: {
  db: Database.Database; safeStorage: SecureStorageAdapter; storageDirectory: string;
  accessToken: string; workspaceId: string;
  localSecurity: Awaited<ReturnType<typeof publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding>>;
  platform?: NodeJS.Platform; fetcher?: typeof fetch
}): Promise<ReceiveAccountUserEventsResult> {
  const localDeviceId = input.localSecurity.registration.deviceId
  if (input.localSecurity.registration.workspaceId !== input.workspaceId) {
    throw new Error('Local account encryption identity belongs to a different sync workspace.')
  }
  const [recipients, references] = await Promise.all([
    discoverGoogleDriveAccountEncryptionRecipients({
      db: input.db, accessToken: input.accessToken, workspaceId: input.workspaceId,
      ...(input.fetcher ? { fetcher: input.fetcher } : {})
    }),
    listGoogleDriveAccountUserSyncEvents({
      accessToken: input.accessToken, workspaceId: input.workspaceId, recipientDeviceId: localDeviceId,
      ...(input.fetcher ? { fetcher: input.fetcher } : {})
    })
  ])
  const senders = new Map<string, (typeof recipients)[number]>()
  for (const device of recipients) senders.set(device.deviceId, device)
  const privateKey = await loadLocalAccountEncryptionPrivateKey({
    db: input.db, safeStorage: input.safeStorage, storageDirectory: input.storageDirectory,
    ...(input.platform ? { platform: input.platform } : {})
  })
  const incoming: DecryptedIncomingEvent[] = []
  let persistedStale = 0
  for (const reference of references) {
    const priorInbox = input.db.prepare(
      'SELECT event_digest_sha256, status FROM sync_account_user_event_inbox WHERE event_id = ?'
    ).get(reference.eventId) as { event_digest_sha256: string; status: string } | undefined
    if (priorInbox) {
      if (priorInbox.event_digest_sha256 !== reference.digestSha256) {
        throw new Error('A previously received account event changed its immutable Drive content digest.')
      }
      if (priorInbox.status === 'applied') continue
      if (priorInbox.status === 'stale') { persistedStale += 1; continue }
    }
    const sender = senders.get(reference.senderDeviceId)
    if (!sender) {
      throw new Error('An account user event was published by a device that is not an active verified member of this workspace.')
    }
    const event = await downloadGoogleDriveAccountUserSyncEvent({
      accessToken: input.accessToken, reference, ...(input.fetcher ? { fetcher: input.fetcher } : {})
    })
    if (event.recipientRegistrationGeneration !== input.localSecurity.registration.registrationGeneration) {
      // Events addressed to a previous registration generation are superseded.
      // The sender creates a fresh encrypted snapshot for the current generation.
      continue
    }
    const verified = verifyAccountUserSyncEvent({
      event, senderRegistration: sender.registration, senderSigningBinding: sender.signingBinding,
      recipientRegistration: input.localSecurity.registration,
      recipientSigningBinding: input.localSecurity.signingBinding,
      recipientEncryptionBinding: input.localSecurity.encryptionBinding
    })
    const payload = decryptAccountUserSyncEvent({
      event: verified, recipientPrivateKey: privateKey, expectedRecipientDeviceId: localDeviceId
    })
    incoming.push({
      event: verified, payload, senderDeviceId: reference.senderDeviceId,
      eventDigestSha256: digestAccountUserSyncEvent(verified)
    })
  }
  incoming.sort((a, b) => {
    const aAdminSnapshot = a.payload.snapshot && a.payload.action === 'snapshot' && a.payload.role === 'admin' ? 0 : 1
    const bAdminSnapshot = b.payload.snapshot && b.payload.action === 'snapshot' && b.payload.role === 'admin' ? 0 : 1
    const accountOrder = a.payload.syncId.localeCompare(b.payload.syncId)
    const revisionOrder = a.payload.snapshot && b.payload.snapshot
      ? b.payload.revision - a.payload.revision
      : a.payload.snapshot ? -1 : b.payload.snapshot ? 1
      : a.payload.revision - b.payload.revision
    return aAdminSnapshot - bAdminSnapshot || accountOrder || revisionOrder ||
      a.event.eventId.localeCompare(b.event.eventId)
  })
  let applied = 0
  let stale = persistedStale
  let conflicts = 0
  const unresolved: DecryptedIncomingEvent[] = []
  const applyOne = (item: DecryptedIncomingEvent): AccountUserEventApplyStatus => {
    const result = applyIncomingAccountUserPayload({
      db: input.db, workspaceId: input.workspaceId, senderDeviceId: item.senderDeviceId,
      senderRegistrationGeneration: item.event.senderRegistrationGeneration, eventId: item.event.eventId, eventDigestSha256: item.eventDigestSha256, payload: item.payload
    })
    if (result.status === 'applied') applied += 1
    else if (result.status === 'stale') stale += 1
    else if (result.status === 'conflict') conflicts += 1
    return result.status
  }
  for (const item of incoming) {
    if (applyOne(item) === 'waiting') unresolved.push(item)
  }
  for (let pass = 0; pass < 2 && unresolved.length > 0; pass += 1) {
    const retry = unresolved.splice(0, unresolved.length)
    for (const item of retry) {
      if (applyOne(item) === 'waiting') unresolved.push(item)
    }
  }
  return { received: incoming.length, applied, stale, waiting: unresolved.length, conflicts }
}