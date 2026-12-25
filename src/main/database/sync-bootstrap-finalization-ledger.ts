import type Database from 'better-sqlite3'
import {
  getSyncBootstrapFinalizationMessageDigest,
  verifySyncBootstrapFinalizationMessage,
  type SyncBootstrapFinalizationMessage,
  type SyncBootstrapFinalizationMessageType
} from './sync-bootstrap-finalization.ts'
import type { SyncBootstrapReviewContext } from './sync-bootstrap-review.ts'

const MESSAGE_ORDER: readonly SyncBootstrapFinalizationMessageType[] = [
  'source_confirmation',
  'recipient_acknowledgement',
  'source_finalization',
  'recipient_final_acknowledgement',
  'source_ready_acknowledgement'
]

interface LedgerRow {
  message_digest: string
  message_json: string
}

function localDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value) throw new Error('Local synchronization identity is unavailable.')
  return row.setting_value
}

function expectedPreviousDigest(
  db: Database.Database,
  message: SyncBootstrapFinalizationMessage
): string {
  const index = MESSAGE_ORDER.indexOf(message.messageType)
  if (index < 0) throw new Error('Bootstrap finalization message type is unsupported.')
  if (index === 0) return message.receiptDigest

  const previousType = MESSAGE_ORDER[index - 1]
  const previous = db.prepare(`
    SELECT message_digest, message_json
    FROM sync_bootstrap_finalization_messages
    WHERE snapshot_id = ? AND message_type = ?
  `).get(message.snapshotId, previousType) as LedgerRow | undefined
  if (!previous) {
    throw new Error('Bootstrap finalization message arrived before its required preceding step.')
  }
  let previousMessage: unknown
  try { previousMessage = JSON.parse(previous.message_json) } catch {
    throw new Error('Stored bootstrap finalization history is corrupt.')
  }
  const previousRecord = previousMessage as Record<string, unknown>
  if (!previousRecord || previousRecord.snapshotId !== message.snapshotId ||
      previousRecord.sourceDeviceId !== message.sourceDeviceId ||
      previousRecord.recipientDeviceId !== message.recipientDeviceId ||
      previousRecord.sourceLastSequence !== message.sourceLastSequence ||
      previousRecord.snapshotContentSha256 !== message.snapshotContentSha256 ||
      previousRecord.encryptedPackageSha256 !== message.encryptedPackageSha256 ||
      previousRecord.receiptDigest !== message.receiptDigest ||
      getSyncBootstrapFinalizationMessageDigest(previousMessage) !== previous.message_digest) {
    throw new Error('Stored bootstrap finalization chain does not match this snapshot context.')
  }
  return previous.message_digest
}

function expectedInboundPreviousDigest(
  db: Database.Database,
  context: SyncBootstrapReviewContext,
  messageType: SyncBootstrapFinalizationMessageType,
  receiptDigest: string
): string {
  const index = MESSAGE_ORDER.indexOf(messageType)
  if (index < 0) throw new Error('Bootstrap finalization message type is unsupported.')
  if (index === 0) return receiptDigest

  const previousType = MESSAGE_ORDER[index - 1]
  const previous = db.prepare(`
    SELECT message_digest, message_json
    FROM sync_bootstrap_finalization_messages
    WHERE snapshot_id = ? AND message_type = ?
  `).get(context.snapshotId, previousType) as LedgerRow | undefined
  if (!previous) {
    throw new Error('Bootstrap finalization message arrived before its required preceding step.')
  }
  let previousMessage: unknown
  try { previousMessage = JSON.parse(previous.message_json) } catch {
    throw new Error('Stored bootstrap finalization history is corrupt.')
  }
  if (!previousMessage || typeof previousMessage !== 'object' || Array.isArray(previousMessage)) {
    throw new Error('Stored bootstrap finalization history is corrupt.')
  }
  const previousRecord = previousMessage as Record<string, unknown>
  if (previousRecord.snapshotId !== context.snapshotId ||
      previousRecord.sourceDeviceId !== context.sourceDeviceId ||
      previousRecord.recipientDeviceId !== context.recipientDeviceId ||
      previousRecord.sourceLastSequence !== context.sourceLastSequence ||
      previousRecord.snapshotContentSha256 !== context.snapshotContentSha256 ||
      previousRecord.encryptedPackageSha256 !== context.encryptedPackageSha256 ||
      previousRecord.receiptDigest !== receiptDigest ||
      getSyncBootstrapFinalizationMessageDigest(previousMessage) !== previous.message_digest) {
    throw new Error('Stored bootstrap finalization chain does not match this snapshot context.')
  }
  return previous.message_digest
}

function persistMessage(
  db: Database.Database,
  message: SyncBootstrapFinalizationMessage,
  direction: 'sent' | 'received'
): { messageDigest: string; alreadyRecorded: boolean } {
  const messageDigest = getSyncBootstrapFinalizationMessageDigest(message)
  const serialized = JSON.stringify(message)
  if (Buffer.byteLength(serialized, 'utf8') > 16 * 1024) {
    throw new Error('Bootstrap finalization message exceeds its transport size limit.')
  }
  const existing = db.prepare(`
    SELECT message_digest FROM sync_bootstrap_finalization_messages
    WHERE snapshot_id = ? AND message_type = ?
  `).get(message.snapshotId, message.messageType) as { message_digest: string } | undefined
  if (existing) {
    if (existing.message_digest === messageDigest) {
      return { messageDigest, alreadyRecorded: true }
    }
    throw new Error('A different message was already recorded for this bootstrap finalization step.')
  }

  db.prepare(`
    INSERT INTO sync_bootstrap_finalization_messages(
      snapshot_id, message_type, message_digest, previous_message_digest,
      signer_device_id, signer_credential_id, message_json, direction
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    message.snapshotId, message.messageType, messageDigest, message.previousMessageDigest,
    message.signerDeviceId, message.signerCredentialId, serialized, direction
  )
  return { messageDigest, alreadyRecorded: false }
}

/**
 * Binds an outbound signed message to the local durable export/import record.
 * A valid local key must never authorize a different bootstrap session.
 */
function verifyOutboundBootstrapRecord(
  db: Database.Database,
  message: SyncBootstrapFinalizationMessage
): void {
  if (message.messageType === 'source_confirmation' || message.messageType === 'source_finalization' ||
      message.messageType === 'source_ready_acknowledgement') {
    const row = db.prepare(`
      SELECT e.snapshot_id, e.source_device_id, e.recipient_device_id,
        e.source_last_sequence, e.snapshot_content_sha256, e.encrypted_package_sha256,
        e.status, e.accepted_receipt_digest, e.recipient_credential_id,
        r.receipt_digest, r.recipient_credential_id AS receipt_credential_id
      FROM sync_bootstrap_exports e
      LEFT JOIN sync_bootstrap_review_receipts r ON r.snapshot_id = e.snapshot_id
      WHERE e.snapshot_id = ?
    `).get(message.snapshotId) as {
      snapshot_id: string
      source_device_id: string
      recipient_device_id: string
      source_last_sequence: number
      snapshot_content_sha256: string
      encrypted_package_sha256: string
      status: string
      accepted_receipt_digest: string | null
      recipient_credential_id: string
      receipt_digest: string | null
      receipt_credential_id: string | null
    } | undefined
    if (!row || row.source_device_id !== message.sourceDeviceId ||
        row.recipient_device_id !== message.recipientDeviceId ||
        row.source_last_sequence !== message.sourceLastSequence ||
        row.snapshot_content_sha256 !== message.snapshotContentSha256 ||
        row.encrypted_package_sha256 !== message.encryptedPackageSha256 ||
        row.status !== 'accepted' || row.accepted_receipt_digest !== message.receiptDigest ||
        row.receipt_digest !== message.receiptDigest ||
        row.receipt_credential_id !== row.recipient_credential_id) {
      throw new Error('Outbound bootstrap finalization does not match the locally accepted export and review receipt.')
    }
    return
  }

  const row = db.prepare(`
    SELECT snapshot_id, source_device_id, recipient_device_id, source_last_sequence,
      content_sha256, encrypted_package_sha256, recipient_credential_id,
      review_status, receipt_digest
    FROM sync_bootstrap_imports
    WHERE snapshot_id = ?
  `).get(message.snapshotId) as {
    snapshot_id: string
    source_device_id: string
    recipient_device_id: string | null
    source_last_sequence: number
    content_sha256: string
    encrypted_package_sha256: string | null
    recipient_credential_id: string | null
    review_status: string
    receipt_digest: string | null
  } | undefined
  if (!row || row.source_device_id !== message.sourceDeviceId ||
      row.recipient_device_id !== message.recipientDeviceId ||
      row.source_last_sequence !== message.sourceLastSequence ||
      row.content_sha256 !== message.snapshotContentSha256 ||
      row.encrypted_package_sha256 !== message.encryptedPackageSha256 ||
      row.review_status !== 'receipt_created' ||
      row.receipt_digest !== message.receiptDigest ||
      row.recipient_credential_id !== message.signerCredentialId) {
    throw new Error('Outbound bootstrap finalization does not match the locally imported snapshot and review receipt.')
  }
}

/**
 * Stores a locally signed handshake message before it is uploaded. This makes
 * retries deterministic across app restarts and prevents a second message
 * from replacing an already-created link in the chain.
 */
export function recordSyncBootstrapFinalizationMessage(
  db: Database.Database,
  message: SyncBootstrapFinalizationMessage
): { messageDigest: string; alreadyRecorded: boolean } {
  const record = db.transaction(() => {
    if (localDeviceId(db) !== message.signerDeviceId) {
      throw new Error('Only the signing device can record an outbound bootstrap finalization message.')
    }
    verifyOutboundBootstrapRecord(db, message)
    const expectedPrevious = expectedPreviousDigest(db, message)
    if (message.previousMessageDigest !== expectedPrevious) {
      throw new Error('Outbound bootstrap finalization message does not continue the persisted message chain.')
    }
    const credential = db.prepare(`
      SELECT c.credential_id FROM device_credentials c
      JOIN devices d ON d.id = c.device_id
      WHERE c.device_id = ? AND c.credential_id = ?
        AND c.status = 'active' AND d.status = 'active'
    `).get(message.signerDeviceId, message.signerCredentialId)
    if (!credential) throw new Error('Outbound bootstrap finalization credential is not active.')
    verifySyncBootstrapFinalizationMessage({
      db,
      message,
      expectedContext: {
        snapshotId: message.snapshotId,
        sourceDeviceId: message.sourceDeviceId,
        recipientDeviceId: message.recipientDeviceId,
        sourceLastSequence: message.sourceLastSequence,
        snapshotContentSha256: message.snapshotContentSha256,
        encryptedPackageSha256: message.encryptedPackageSha256
      },
      expectedMessageType: message.messageType,
      expectedSignerCredentialId: message.signerCredentialId,
      expectedReceiptDigest: message.receiptDigest,
      expectedPreviousMessageDigest: expectedPrevious
    })
    return persistMessage(db, message, 'sent')
  })
  return record()
}

/**
 * Verifies and stores one inbound handshake message in a single transaction.
 * Signature authentication timestamps and replay-protection state therefore
 * commit or roll back together. An identical, still-valid retry is idempotent.
 */
export function acceptSyncBootstrapFinalizationMessage(input: {
  db: Database.Database
  message: unknown
  expectedContext: SyncBootstrapReviewContext
  expectedMessageType: SyncBootstrapFinalizationMessageType
  expectedSignerCredentialId: string
  expectedReceiptDigest: string
}): { message: SyncBootstrapFinalizationMessage; messageDigest: string; alreadyAccepted: boolean } {
  const accept = input.db.transaction(() => {
    const expectedPrevious = expectedInboundPreviousDigest(
      input.db, input.expectedContext, input.expectedMessageType, input.expectedReceiptDigest
    )
    const message = verifySyncBootstrapFinalizationMessage({
      db: input.db,
      message: input.message,
      expectedContext: input.expectedContext,
      expectedMessageType: input.expectedMessageType,
      expectedSignerCredentialId: input.expectedSignerCredentialId,
      expectedReceiptDigest: input.expectedReceiptDigest,
      expectedPreviousMessageDigest: expectedPrevious
    })
    if (localDeviceId(input.db) === message.signerDeviceId) {
      throw new Error('A bootstrap finalization message cannot be accepted from the local signer.')
    }
    const result = persistMessage(input.db, message, 'received')
    return {
      message,
      messageDigest: result.messageDigest,
      alreadyAccepted: result.alreadyRecorded
    }
  })
  return accept()
}

/** Reads a previously persisted step for safe transport retry. */
export function getSyncBootstrapFinalizationMessage(
  db: Database.Database,
  snapshotId: string,
  messageType: SyncBootstrapFinalizationMessageType
): SyncBootstrapFinalizationMessage | null {
  const row = db.prepare(`
    SELECT message_json FROM sync_bootstrap_finalization_messages
    WHERE snapshot_id = ? AND message_type = ?
  `).get(snapshotId, messageType) as { message_json: string } | undefined
  if (!row) return null
  let parsed: unknown
  try { parsed = JSON.parse(row.message_json) } catch {
    throw new Error('Stored bootstrap finalization message is corrupt.')
  }
  const digest = getSyncBootstrapFinalizationMessageDigest(parsed)
  const storedDigest = db.prepare(`
    SELECT message_digest FROM sync_bootstrap_finalization_messages
    WHERE snapshot_id = ? AND message_type = ?
  `).get(snapshotId, messageType) as { message_digest: string }
  if (digest !== storedDigest.message_digest) {
    throw new Error('Stored bootstrap finalization message failed its integrity check.')
  }
  return parsed as SyncBootstrapFinalizationMessage
}
