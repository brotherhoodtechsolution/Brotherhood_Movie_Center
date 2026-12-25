import type Database from 'better-sqlite3'
import {
  getSyncBootstrapFinalizationMessageDigest,
  verifySyncBootstrapFinalizationMessage,
  type SyncBootstrapFinalizationMessage,
  type SyncBootstrapFinalizationMessageType
} from './sync-bootstrap-finalization.ts'
import type { SyncBootstrapReviewContext } from './sync-bootstrap-review.ts'
import { markSyncPeerBootstrapReady } from './sync-delivery.ts'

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
      signer_device_id, signer_credential_id, message_json, direction, delivery_state
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    message.snapshotId, message.messageType, messageDigest, message.previousMessageDigest,
    message.signerDeviceId, message.signerCredentialId, serialized, direction,
    direction === 'sent' ? 'prepared' : 'received'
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


/** Marks a persisted outbound message delivered only after Drive confirms upload. */
export function markSyncBootstrapFinalizationMessageUploaded(
  db: Database.Database,
  snapshotId: string,
  messageType: SyncBootstrapFinalizationMessageType,
  messageDigest: string
): boolean {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(snapshotId) ||
      !/^[0-9a-f]{64}$/.test(messageDigest)) {
    throw new Error('Bootstrap finalization delivery identity or digest is invalid.')
  }
  const update = db.transaction(() => {
    const row = db.prepare(`
      SELECT message_json, message_digest, signer_device_id, direction, delivery_state
      FROM sync_bootstrap_finalization_messages
      WHERE snapshot_id = ? AND message_type = ?
    `).get(snapshotId, messageType) as {
      message_json: string
      message_digest: string
      signer_device_id: string
      direction: string
      delivery_state: string
    } | undefined
    if (!row || row.direction !== 'sent' || row.signer_device_id !== localDeviceId(db) ||
        row.message_digest !== messageDigest) {
      throw new Error('Google Drive delivery confirmation does not match a locally signed finalization message.')
    }
    let parsed: unknown
    try { parsed = JSON.parse(row.message_json) } catch {
      throw new Error('Stored bootstrap finalization message is corrupt.')
    }
    if (getSyncBootstrapFinalizationMessageDigest(parsed) !== messageDigest) {
      throw new Error('Stored bootstrap finalization message failed its integrity check.')
    }
    if (row.delivery_state === 'uploaded') return false
    if (row.delivery_state !== 'prepared') {
      throw new Error('Bootstrap finalization message is not awaiting upload confirmation.')
    }
    db.prepare(`
      UPDATE sync_bootstrap_finalization_messages
      SET delivery_state = 'uploaded'
      WHERE snapshot_id = ? AND message_type = ? AND message_digest = ?
        AND direction = 'sent' AND delivery_state = 'prepared'
    `).run(snapshotId, messageType, messageDigest)
    return true
  })
  return update()
}

/** Releases the source peer only after the terminal source acknowledgement is on Drive. */
export function markSyncBootstrapSourcePeerReady(
  db: Database.Database,
  snapshotId: string
): boolean {
  const markReady = db.transaction(() => {
    const row = db.prepare(`
      SELECT m.message_json, m.message_digest, m.direction, m.delivery_state,
        e.source_device_id, e.recipient_device_id, e.source_last_sequence,
        e.snapshot_content_sha256, e.encrypted_package_sha256,
        e.accepted_receipt_digest, e.status
      FROM sync_bootstrap_finalization_messages m
      JOIN sync_bootstrap_exports e ON e.snapshot_id = m.snapshot_id
      WHERE m.snapshot_id = ? AND m.message_type = 'source_ready_acknowledgement'
    `).get(snapshotId) as {
      message_json: string
      message_digest: string
      direction: string
      delivery_state: string
      source_device_id: string
      recipient_device_id: string
      source_last_sequence: number
      snapshot_content_sha256: string
      encrypted_package_sha256: string
      accepted_receipt_digest: string | null
      status: string
    } | undefined
    if (!row || row.direction !== 'sent' || row.delivery_state !== 'uploaded' ||
        row.status !== 'accepted' || localDeviceId(db) !== row.source_device_id) {
      throw new Error('Source bootstrap cannot become ready before its terminal acknowledgement is confirmed uploaded.')
    }
    let parsed: unknown
    try { parsed = JSON.parse(row.message_json) } catch {
      throw new Error('Stored source-ready acknowledgement is corrupt.')
    }
    const message = parsed as SyncBootstrapFinalizationMessage
    if (getSyncBootstrapFinalizationMessageDigest(message) !== row.message_digest ||
        message.messageType !== 'source_ready_acknowledgement' ||
        message.sourceDeviceId !== row.source_device_id ||
        message.recipientDeviceId !== row.recipient_device_id ||
        message.sourceLastSequence !== row.source_last_sequence ||
        message.snapshotContentSha256 !== row.snapshot_content_sha256 ||
        message.encryptedPackageSha256 !== row.encrypted_package_sha256 ||
        message.receiptDigest !== row.accepted_receipt_digest) {
      throw new Error('Source-ready acknowledgement does not match the accepted bootstrap export.')
    }
    const recipientFinalAck = db.prepare(`
      SELECT message_json, message_digest, direction, signer_device_id, signer_credential_id
      FROM sync_bootstrap_finalization_messages
      WHERE snapshot_id = ? AND message_type = 'recipient_final_acknowledgement'
    `).get(snapshotId) as {
      message_json: string
      message_digest: string
      direction: string
      signer_device_id: string
      signer_credential_id: string
    } | undefined
    if (!recipientFinalAck || recipientFinalAck.direction !== 'received' ||
        recipientFinalAck.signer_device_id !== row.recipient_device_id ||
        message.previousMessageDigest !== recipientFinalAck.message_digest) {
      throw new Error('Source bootstrap cannot become ready until the recipient final acknowledgement is durably verified.')
    }
    let recipientFinalMessage: unknown
    try { recipientFinalMessage = JSON.parse(recipientFinalAck.message_json) } catch {
      throw new Error('Stored recipient final acknowledgement is corrupt.')
    }
    if (getSyncBootstrapFinalizationMessageDigest(recipientFinalMessage) !== recipientFinalAck.message_digest ||
        !recipientFinalMessage || typeof recipientFinalMessage !== 'object' ||
        (recipientFinalMessage as SyncBootstrapFinalizationMessage).messageType !== 'recipient_final_acknowledgement' ||
        (recipientFinalMessage as SyncBootstrapFinalizationMessage).sourceDeviceId !== row.source_device_id ||
        (recipientFinalMessage as SyncBootstrapFinalizationMessage).recipientDeviceId !== row.recipient_device_id ||
        (recipientFinalMessage as SyncBootstrapFinalizationMessage).sourceLastSequence !== row.source_last_sequence ||
        (recipientFinalMessage as SyncBootstrapFinalizationMessage).snapshotContentSha256 !== row.snapshot_content_sha256 ||
        (recipientFinalMessage as SyncBootstrapFinalizationMessage).encryptedPackageSha256 !== row.encrypted_package_sha256 ||
        (recipientFinalMessage as SyncBootstrapFinalizationMessage).receiptDigest !== row.accepted_receipt_digest ||
        (recipientFinalMessage as SyncBootstrapFinalizationMessage).signerDeviceId !== row.recipient_device_id ||
        (recipientFinalMessage as SyncBootstrapFinalizationMessage).signerCredentialId !== recipientFinalAck.signer_credential_id) {
      throw new Error('Recipient final acknowledgement does not match the accepted bootstrap export.')
    }
    const recipientCredential = db.prepare(`
      SELECT credential_id FROM device_credentials
      WHERE device_id = ? AND credential_id = ? AND status = 'active'
    `).get(row.recipient_device_id, recipientFinalAck.signer_credential_id) as
      { credential_id: string } | undefined
    if (!recipientCredential) {
      throw new Error('The recipient signing credential must remain active before source delivery is enabled.')
    }
    const peer = db.prepare('SELECT status FROM devices WHERE id = ?').get(row.recipient_device_id) as
      { status: string } | undefined
    const peerSync = db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?').get(row.recipient_device_id) as
      { sync_status: string } | undefined
    if (!peer || peer.status !== 'active' || !peerSync || peerSync.sync_status !== 'idle') {
      throw new Error('The approved recipient must remain active and reviewed before source delivery is enabled.')
    }
    const delivery = db.prepare(`
      SELECT bootstrap_status, baseline_sequence FROM sync_peer_delivery_state
      WHERE peer_device_id = ?
    `).get(row.recipient_device_id) as {
      bootstrap_status: string
      baseline_sequence: number
    } | undefined
    if (delivery?.bootstrap_status === 'ready') {
      if (delivery.baseline_sequence !== row.source_last_sequence) {
        throw new Error('The ready peer baseline conflicts with the accepted bootstrap snapshot.')
      }
      return false
    }
    if (!delivery || delivery.bootstrap_status !== 'pending') {
      throw new Error('Source peer delivery state is not awaiting initial bootstrap.')
    }
    markSyncPeerBootstrapReady(db, row.recipient_device_id, row.source_last_sequence)
    return true
  })
  return markReady()
}

/** Atomically accepts the terminal source message and enables the reviewed receiver. */
export function acceptSyncBootstrapReadyAcknowledgement(input: {
  db: Database.Database
  message: unknown
  expectedContext: SyncBootstrapReviewContext
  expectedSignerCredentialId: string
  expectedReceiptDigest: string
}): { message: SyncBootstrapFinalizationMessage; messageDigest: string; alreadyAccepted: boolean; becameReady: boolean } {
  const complete = input.db.transaction(() => {
    const imported = input.db.prepare(`
      SELECT source_device_id, recipient_device_id, source_last_sequence,
        content_sha256, encrypted_package_sha256, source_credential_id,
        review_status, receipt_digest
      FROM sync_bootstrap_imports WHERE snapshot_id = ?
    `).get(input.expectedContext.snapshotId) as {
      source_device_id: string
      recipient_device_id: string | null
      source_last_sequence: number
      content_sha256: string
      encrypted_package_sha256: string | null
      source_credential_id: string | null
      review_status: string
      receipt_digest: string | null
    } | undefined
    if (!imported || localDeviceId(input.db) !== input.expectedContext.recipientDeviceId ||
        imported.source_device_id !== input.expectedContext.sourceDeviceId ||
        imported.recipient_device_id !== input.expectedContext.recipientDeviceId ||
        imported.source_last_sequence !== input.expectedContext.sourceLastSequence ||
        imported.content_sha256 !== input.expectedContext.snapshotContentSha256 ||
        imported.encrypted_package_sha256 !== input.expectedContext.encryptedPackageSha256 ||
        !['receipt_created', 'accepted'].includes(imported.review_status) ||
        imported.receipt_digest !== input.expectedReceiptDigest ||
        imported.source_credential_id !== input.expectedSignerCredentialId) {
      throw new Error('Terminal bootstrap acknowledgement does not match the locally reviewed import.')
    }

    const accepted = acceptSyncBootstrapFinalizationMessage({
      db: input.db,
      message: input.message,
      expectedContext: input.expectedContext,
      expectedMessageType: 'source_ready_acknowledgement',
      expectedSignerCredentialId: input.expectedSignerCredentialId,
      expectedReceiptDigest: input.expectedReceiptDigest
    })
    const peer = input.db.prepare('SELECT status FROM devices WHERE id = ?')
      .get(input.expectedContext.sourceDeviceId) as { status: string } | undefined
    if (!peer || peer.status !== 'active') {
      throw new Error('The source must remain an active approved peer during bootstrap finalization.')
    }
    const localSync = input.db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?')
      .get(input.expectedContext.recipientDeviceId) as { sync_status: string } | undefined
    const peerSync = input.db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?')
      .get(input.expectedContext.sourceDeviceId) as { sync_status: string } | undefined
    const delivery = input.db.prepare(`
      SELECT bootstrap_status, baseline_sequence FROM sync_peer_delivery_state
      WHERE peer_device_id = ?
    `).get(input.expectedContext.sourceDeviceId) as {
      bootstrap_status: string
      baseline_sequence: number
    } | undefined

    if (delivery?.bootstrap_status === 'ready') {
      if (imported.review_status !== 'accepted' || localSync?.sync_status !== 'idle' ||
          peerSync?.sync_status !== 'idle' || delivery.baseline_sequence !== 0) {
        throw new Error('The completed receiver bootstrap state is inconsistent and requires recovery review.')
      }
      return { ...accepted, becameReady: false }
    }
    if (!delivery || delivery.bootstrap_status !== 'pending' ||
        imported.review_status !== 'receipt_created' ||
        localSync?.sync_status !== 'bootstrap_review_required' ||
        peerSync?.sync_status !== 'bootstrap_review_required') {
      throw new Error('Both receiver and source must remain in bootstrap review until the terminal acknowledgement.')
    }
    const localCounter = input.db.prepare(
      'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
    ).get(input.expectedContext.recipientDeviceId) as { next_sequence: number } | undefined
    if (!localCounter || localCounter.next_sequence < 0) {
      throw new Error('Receiver synchronization sequence is unavailable.')
    }
    input.db.prepare(`
      UPDATE sync_state SET sync_status = 'idle'
      WHERE device_id IN (?, ?) AND sync_status = 'bootstrap_review_required'
    `).run(input.expectedContext.recipientDeviceId, input.expectedContext.sourceDeviceId)
    markSyncPeerBootstrapReady(input.db, input.expectedContext.sourceDeviceId, 0)
    input.db.prepare(`
      UPDATE sync_bootstrap_imports SET review_status = 'accepted'
      WHERE snapshot_id = ? AND review_status = 'receipt_created' AND receipt_digest = ?
    `).run(input.expectedContext.snapshotId, input.expectedReceiptDigest)
    return { ...accepted, becameReady: true }
  })
  return complete()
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
