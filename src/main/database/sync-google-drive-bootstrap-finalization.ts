import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import {
  createSyncBootstrapReviewReceipt,
  type SyncBootstrapReviewContext
} from './sync-bootstrap-review.ts'
import {
  acceptSyncBootstrapReviewReceipt,
  type SyncBootstrapExportManifestInput
} from './sync-bootstrap-review-ledger.ts'
import {
  createSyncBootstrapFinalizationMessage,
  getSyncBootstrapFinalizationMessageDigest,
  type SyncBootstrapFinalizationMessage,
  type SyncBootstrapFinalizationMessageType
} from './sync-bootstrap-finalization.ts'
import {
  acceptSyncBootstrapFinalizationMessage,
  getSyncBootstrapFinalizationMessage,
  recordSyncBootstrapFinalizationMessage
} from './sync-bootstrap-finalization-ledger.ts'
import { markSyncPeerBootstrapReady } from './sync-delivery.ts'
import { getGoogleDriveAccessToken } from './sync-google-drive-token-provider.ts'
import {
  downloadGoogleDriveBootstrapReviewReceipt,
  listGoogleDriveBootstrapReviewReceipts,
  uploadGoogleDriveBootstrapReviewReceipt
} from './sync-google-drive-bootstrap-receipt-api.ts'
import {
  downloadGoogleDriveBootstrapControlMessage,
  listGoogleDriveBootstrapControlMessages,
  uploadGoogleDriveBootstrapControlMessage
} from './sync-google-drive-bootstrap-control-api.ts'

interface ExportRow {
  snapshot_id: string
  source_device_id: string
  recipient_device_id: string
  recipient_credential_id: string
  source_last_sequence: number
  snapshot_content_sha256: string
  encrypted_package_sha256: string
  status: string
  accepted_receipt_digest: string | null
}

interface ImportRow {
  snapshot_id: string
  source_device_id: string
  source_credential_id: string | null
  source_last_sequence: number
  content_sha256: string
  recipient_device_id: string | null
  encrypted_package_sha256: string | null
  recipient_credential_id: string | null
  review_status: string
  receipt_digest: string | null
}

function readSetting(db: Database.Database, key: string): string {
  const row = db.prepare(
    'SELECT setting_value FROM app_settings WHERE setting_key = ?'
  ).get(key) as { setting_value: string } | undefined
  if (!row?.setting_value) throw new Error('Required synchronization setting is missing: ' + key)
  return row.setting_value
}

function localDeviceId(db: Database.Database): string {
  return readSetting(db, 'sync_device_id')
}

function googleDriveFolderId(db: Database.Database): string {
  return readSetting(db, 'google_drive_sync_folder_id')
}

function readExport(db: Database.Database, snapshotId: string): ExportRow {
  const row = db.prepare(`
    SELECT snapshot_id, source_device_id, recipient_device_id, recipient_credential_id,
      source_last_sequence, snapshot_content_sha256, encrypted_package_sha256,
      status, accepted_receipt_digest
    FROM sync_bootstrap_exports WHERE snapshot_id = ?
  `).get(snapshotId) as ExportRow | undefined
  if (!row) throw new Error('The source bootstrap export manifest was not found.')
  if (localDeviceId(db) !== row.source_device_id) {
    throw new Error('This computer is not the source of the requested bootstrap export.')
  }
  return row
}

function readImport(db: Database.Database, snapshotId: string): ImportRow {
  const row = db.prepare(`
    SELECT snapshot_id, source_device_id, source_credential_id, source_last_sequence,
      content_sha256, recipient_device_id, encrypted_package_sha256,
      recipient_credential_id, review_status, receipt_digest
    FROM sync_bootstrap_imports WHERE snapshot_id = ?
  `).get(snapshotId) as ImportRow | undefined
  if (!row) throw new Error('The receiver bootstrap import manifest was not found.')
  if (localDeviceId(db) !== row.recipient_device_id) {
    throw new Error('This computer is not the intended recipient of the requested bootstrap import.')
  }
  return row
}

function contextFromExport(row: ExportRow): SyncBootstrapReviewContext {
  return {
    snapshotId: row.snapshot_id,
    sourceDeviceId: row.source_device_id,
    recipientDeviceId: row.recipient_device_id,
    sourceLastSequence: row.source_last_sequence,
    snapshotContentSha256: row.snapshot_content_sha256,
    encryptedPackageSha256: row.encrypted_package_sha256
  }
}

function contextFromImport(row: ImportRow): SyncBootstrapReviewContext {
  if (!row.recipient_device_id || !row.encrypted_package_sha256) {
    throw new Error('The imported bootstrap manifest is missing its authenticated recipient or package binding.')
  }
  return {
    snapshotId: row.snapshot_id,
    sourceDeviceId: row.source_device_id,
    recipientDeviceId: row.recipient_device_id,
    sourceLastSequence: row.source_last_sequence,
    snapshotContentSha256: row.content_sha256,
    encryptedPackageSha256: row.encrypted_package_sha256
  }
}

function activeCredentialId(db: Database.Database, deviceId: string): string {
  const rows = db.prepare(`
    SELECT c.credential_id
    FROM device_credentials c
    JOIN devices d ON d.id = c.device_id
    WHERE c.device_id = ? AND c.status = 'active' AND d.status = 'active'
    ORDER BY c.activated_at DESC, c.credential_id DESC
  `).all(deviceId) as { credential_id: string }[]
  if (rows.length !== 1) {
    throw new Error('The bootstrap signing credential is missing or ambiguous; recovery review is required.')
  }
  return rows[0].credential_id
}

async function access(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<{ token: string; folderId: string }> {
  const token = await getGoogleDriveAccessToken(
    input.db, input.safeStorage, input.platform, input.fetcher
  )
  return { token, folderId: googleDriveFolderId(input.db) }
}

async function findControlMessage(input: {
  token: string
  folderId: string
  context: SyncBootstrapReviewContext
  messageType: SyncBootstrapFinalizationMessageType
  fetcher?: typeof fetch
}): Promise<SyncBootstrapFinalizationMessage | null> {
  const files = await listGoogleDriveBootstrapControlMessages({
    accessToken: input.token,
    folderId: input.folderId,
    recipientDeviceId: input.context.recipientDeviceId,
    sourceDeviceId: input.context.sourceDeviceId,
    snapshotId: input.context.snapshotId,
    fetcher: input.fetcher
  })
  const matching = files.filter((file) => file.messageType === input.messageType)
  if (matching.length === 0) return null
  if (matching.length !== 1) {
    throw new Error('Multiple Google Drive messages exist for the same bootstrap handshake step; manual review is required.')
  }
  return downloadGoogleDriveBootstrapControlMessage({
    accessToken: input.token,
    file: matching[0],
    expectedSourceDeviceId: input.context.sourceDeviceId,
    expectedRecipientDeviceId: input.context.recipientDeviceId,
    fetcher: input.fetcher
  })
}

async function ensureOutboundMessage(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  context: SyncBootstrapReviewContext
  messageType: SyncBootstrapFinalizationMessageType
  receiptDigest: string
  previousMessageDigest: string
  signerCredentialId: string
  token: string
  folderId: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<SyncBootstrapFinalizationMessage> {
  let message = getSyncBootstrapFinalizationMessage(
    input.db, input.context.snapshotId, input.messageType
  )
  if (!message) {
    message = await createSyncBootstrapFinalizationMessage({
      db: input.db,
      safeStorage: input.safeStorage,
      storageDirectory: input.storageDirectory,
      platform: input.platform,
      context: input.context,
      messageType: input.messageType,
      receiptDigest: input.receiptDigest,
      previousMessageDigest: input.previousMessageDigest,
      signerCredentialId: input.signerCredentialId
    })
    recordSyncBootstrapFinalizationMessage(input.db, message)
  }
  if (message.receiptDigest !== input.receiptDigest ||
      message.previousMessageDigest !== input.previousMessageDigest ||
      message.messageType !== input.messageType ||
      message.sourceDeviceId !== input.context.sourceDeviceId ||
      message.recipientDeviceId !== input.context.recipientDeviceId ||
      getSyncBootstrapFinalizationMessageDigest(message) !==
        getSyncBootstrapFinalizationMessageDigest({
          ...message,
          signature: message.signature
        })) {
    throw new Error('Persisted bootstrap finalization message does not match the expected retry context.')
  }
  await uploadGoogleDriveBootstrapControlMessage({
    accessToken: input.token,
    folderId: input.folderId,
    message,
    fetcher: input.fetcher
  })
  return message
}

function acceptInbound(input: {
  db: Database.Database
  message: SyncBootstrapFinalizationMessage
  context: SyncBootstrapReviewContext
  messageType: SyncBootstrapFinalizationMessageType
  signerCredentialId: string
  receiptDigest: string
}): { messageDigest: string; alreadyAccepted: boolean } {
  const result = acceptSyncBootstrapFinalizationMessage({
    db: input.db,
    message: input.message,
    expectedContext: input.context,
    expectedMessageType: input.messageType,
    expectedSignerCredentialId: input.signerCredentialId,
    expectedReceiptDigest: input.receiptDigest
  })
  return { messageDigest: result.messageDigest, alreadyAccepted: result.alreadyAccepted }
}

function markPeerReadyIdempotently(
  db: Database.Database,
  peerDeviceId: string,
  baselineSequence: number
): void {
  const state = db.prepare(`
    SELECT bootstrap_status, baseline_sequence
    FROM sync_peer_delivery_state WHERE peer_device_id = ?
  `).get(peerDeviceId) as { bootstrap_status: string; baseline_sequence: number | null } | undefined
  if (state?.bootstrap_status === 'ready') {
    if (state.baseline_sequence !== baselineSequence) {
      throw new Error('The peer is already ready with a different bootstrap baseline; recovery review is required.')
    }
    return
  }
  if (!state || state.bootstrap_status !== 'pending') {
    throw new Error('The peer is not in the expected pending bootstrap state.')
  }
  markSyncPeerBootstrapReady(db, peerDeviceId, baselineSequence)
}

/** Administrator-confirmed review receipt creation and upload on the receiver. */
export async function confirmAndUploadGoogleDriveBootstrapReview(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  snapshotId: string
  adminConfirmed: boolean
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<{ snapshotId: string; receiptDigest: string; uploaded: true }> {
  if (input.adminConfirmed !== true) {
    throw new Error('An administrator must explicitly confirm the imported bootstrap review.')
  }
  const manifest = readImport(input.db, input.snapshotId)
  if (!manifest.source_credential_id || !manifest.recipient_credential_id) {
    throw new Error('The imported bootstrap is missing its exact source or recipient signing credential.')
  }
  const context = contextFromImport(manifest)
  const receipt = await createSyncBootstrapReviewReceipt({
    db: input.db,
    safeStorage: input.safeStorage,
    storageDirectory: input.storageDirectory,
    platform: input.platform,
    context,
    adminConfirmed: true
  })
  const { token, folderId } = await access(input)
  await uploadGoogleDriveBootstrapReviewReceipt({
    accessToken: token,
    folderId,
    receipt,
    fetcher: input.fetcher
  })
  const { signature: _signature, ...payload } = receipt
  void _signature
  return {
    snapshotId: input.snapshotId,
    receiptDigest: getSyncBootstrapFinalizationMessageDigest({
      protocolVersion: 1,
      messageType: 'source_confirmation',
      ...context,
      receiptDigest: receipt.signature.length > 0
        ? input.db.prepare('SELECT receipt_digest FROM sync_bootstrap_imports WHERE snapshot_id = ?')
          .get(input.snapshotId) && (input.db.prepare(
            'SELECT receipt_digest FROM sync_bootstrap_imports WHERE snapshot_id = ?'
          ).get(input.snapshotId) as { receipt_digest: string }).receipt_digest
        : '',
      previousMessageDigest: '0'.repeat(64),
      signerDeviceId: context.sourceDeviceId,
      signerCredentialId: manifest.source_credential_id,
      createdAt: receipt.reviewedAt,
      signature: 'A'.repeat(86)
    }),
    uploaded: true
  }
}

/** Advances the source side through receipt verification and both source-signed steps. */
export async function advanceGoogleDriveBootstrapSourceFinalization(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  snapshotId: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<{ snapshotId: string; stage: 'awaiting_review' | 'awaiting_recipient_acknowledgement' | 'awaiting_final_acknowledgement' | 'ready' }> {
  const manifest = readExport(input.db, input.snapshotId)
  if (manifest.status === 'cancelled') throw new Error('This bootstrap export was cancelled.')
  const context = contextFromExport(manifest)
  const { token, folderId } = await access(input)
  let receiptDigest = manifest.accepted_receipt_digest

  if (manifest.status === 'uploaded') {
    const receipts = await listGoogleDriveBootstrapReviewReceipts({
      accessToken: token,
      folderId,
      sourceDeviceId: context.sourceDeviceId,
      recipientDeviceId: context.recipientDeviceId,
      fetcher: input.fetcher
    })
    const matching = receipts.filter((file) => file.snapshotId === context.snapshotId)
    if (matching.length === 0) return { snapshotId: input.snapshotId, stage: 'awaiting_review' }
    if (matching.length !== 1) {
      throw new Error('Multiple review receipts exist for this bootstrap snapshot; manual review is required.')
    }
    const bytes = await downloadGoogleDriveBootstrapReviewReceipt({
      accessToken: token,
      file: matching[0],
      expectedSourceDeviceId: context.sourceDeviceId,
      expectedRecipientDeviceId: context.recipientDeviceId,
      expectedRecipientCredentialId: manifest.recipient_credential_id,
      fetcher: input.fetcher
    })
    let receipt: unknown
    try { receipt = JSON.parse(bytes.toString('utf8')) as unknown }
    catch { throw new Error('Downloaded bootstrap review receipt is not valid JSON.') }
    finally { bytes.fill(0) }
    const accepted = acceptSyncBootstrapReviewReceipt(input.db, receipt)
    receiptDigest = accepted.receiptDigest
  }
  if (!receiptDigest || !/^[0-9a-f]{64}$/.test(receiptDigest)) {
    throw new Error('The source has no authenticated administrator review receipt for this bootstrap.')
  }

  const sourceCredentialId = activeCredentialId(input.db, context.sourceDeviceId)
  const confirmation = await ensureOutboundMessage({
    ...input, context, messageType: 'source_confirmation', receiptDigest,
    previousMessageDigest: receiptDigest, signerCredentialId: sourceCredentialId,
    token, folderId
  })

  const acknowledgement = await findControlMessage({
    token, folderId, context, messageType: 'recipient_acknowledgement', fetcher: input.fetcher
  })
  if (!acknowledgement) {
    return { snapshotId: input.snapshotId, stage: 'awaiting_recipient_acknowledgement' }
  }
  const acceptedAck = acceptInbound({
    db: input.db, message: acknowledgement, context,
    messageType: 'recipient_acknowledgement',
    signerCredentialId: manifest.recipient_credential_id,
    receiptDigest
  })
  await ensureOutboundMessage({
    ...input, context, messageType: 'source_finalization', receiptDigest,
    previousMessageDigest: acceptedAck.messageDigest,
    signerCredentialId: sourceCredentialId, token, folderId
  })

  const finalAcknowledgement = await findControlMessage({
    token, folderId, context, messageType: 'recipient_final_acknowledgement', fetcher: input.fetcher
  })
  if (!finalAcknowledgement) {
    return { snapshotId: input.snapshotId, stage: 'awaiting_final_acknowledgement' }
  }

  const finalize = input.db.transaction(() => {
    acceptInbound({
      db: input.db, message: finalAcknowledgement, context,
      messageType: 'recipient_final_acknowledgement',
      signerCredentialId: manifest.recipient_credential_id,
      receiptDigest
    })
    markPeerReadyIdempotently(input.db, context.recipientDeviceId, context.sourceLastSequence)
  })
  finalize()
  void confirmation
  return { snapshotId: input.snapshotId, stage: 'ready' }
}

/** Advances the receiver after its administrator has approved the exact imported snapshot. */
export async function advanceGoogleDriveBootstrapReceiverFinalization(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  snapshotId: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<{ snapshotId: string; stage: 'awaiting_review' | 'awaiting_source_confirmation' | 'awaiting_source_finalization' | 'awaiting_source_final_acknowledgement' }> {
  const manifest = readImport(input.db, input.snapshotId)
  if (!manifest.source_credential_id || !manifest.recipient_credential_id ||
      !manifest.receipt_digest || !['receipt_created', 'accepted'].includes(manifest.review_status)) {
    return { snapshotId: input.snapshotId, stage: 'awaiting_review' }
  }
  const context = contextFromImport(manifest)
  const { token, folderId } = await access(input)
  const sourceConfirmation = await findControlMessage({
    token, folderId, context, messageType: 'source_confirmation', fetcher: input.fetcher
  })
  if (!sourceConfirmation) {
    return { snapshotId: input.snapshotId, stage: 'awaiting_source_confirmation' }
  }
  const acceptedConfirmation = acceptInbound({
    db: input.db, message: sourceConfirmation, context,
    messageType: 'source_confirmation',
    signerCredentialId: manifest.source_credential_id,
    receiptDigest: manifest.receipt_digest
  })
  const recipientAcknowledgement = await ensureOutboundMessage({
    ...input, context, messageType: 'recipient_acknowledgement',
    receiptDigest: manifest.receipt_digest,
    previousMessageDigest: acceptedConfirmation.messageDigest,
    signerCredentialId: manifest.recipient_credential_id,
    token, folderId
  })

  const sourceFinalization = await findControlMessage({
    token, folderId, context, messageType: 'source_finalization', fetcher: input.fetcher
  })
  if (!sourceFinalization) {
    return { snapshotId: input.snapshotId, stage: 'awaiting_source_finalization' }
  }

  const finalize = input.db.transaction(() => {
    acceptInbound({
      db: input.db, message: sourceFinalization, context,
      messageType: 'source_finalization',
      signerCredentialId: manifest.source_credential_id as string,
      receiptDigest: manifest.receipt_digest as string
    })
    const localId = localDeviceId(input.db)
    const states = input.db.prepare(`
      SELECT device_id, sync_status FROM sync_state WHERE device_id IN (?, ?)
    `).all(localId, context.sourceDeviceId) as { device_id: string; sync_status: string }[]
    const statuses = new Map(states.map((row) => [row.device_id, row.sync_status]))
    const delivery = input.db.prepare(`
      SELECT bootstrap_status, baseline_sequence FROM sync_peer_delivery_state
      WHERE peer_device_id = ?
    `).get(context.sourceDeviceId) as { bootstrap_status: string; baseline_sequence: number | null } | undefined
    if (statuses.get(localId) === 'idle' && statuses.get(context.sourceDeviceId) === 'idle' &&
        delivery?.bootstrap_status === 'ready' && delivery.baseline_sequence === 0) {
      return
    }
    if (statuses.get(localId) !== 'bootstrap_review_required' ||
        statuses.get(context.sourceDeviceId) !== 'bootstrap_review_required') {
      throw new Error('Receiver bootstrap review state changed unexpectedly; normal synchronization remains paused.')
    }
    input.db.prepare(`
      UPDATE sync_state SET sync_status = 'idle'
      WHERE device_id IN (?, ?) AND sync_status = 'bootstrap_review_required'
    `).run(localId, context.sourceDeviceId)
    if (!input.db.inTransaction) throw new Error('Bootstrap finalization must remain inside its database transaction.')
    markPeerReadyIdempotently(input.db, context.sourceDeviceId, 0)
  })
  finalize()

  await ensureOutboundMessage({
    ...input, context, messageType: 'recipient_final_acknowledgement',
    receiptDigest: manifest.receipt_digest,
    previousMessageDigest: getSyncBootstrapFinalizationMessageDigest(sourceFinalization),
    signerCredentialId: manifest.recipient_credential_id,
    token, folderId
  })
  void recipientAcknowledgement
  return { snapshotId: input.snapshotId, stage: 'awaiting_source_final_acknowledgement' }
}
