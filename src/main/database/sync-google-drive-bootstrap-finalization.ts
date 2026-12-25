import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import {
  createSyncBootstrapFinalizationMessage,
  getSyncBootstrapFinalizationMessageDigest,
  type SyncBootstrapFinalizationMessage,
  type SyncBootstrapFinalizationMessageType
} from './sync-bootstrap-finalization.ts'
import {
  acceptSyncBootstrapFinalizationMessage,
  acceptSyncBootstrapReadyAcknowledgement,
  getSyncBootstrapFinalizationMessage,
  markSyncBootstrapFinalizationMessageUploaded,
  markSyncBootstrapSourcePeerReady,
  recordSyncBootstrapFinalizationMessage
} from './sync-bootstrap-finalization-ledger.ts'
import {
  acceptSyncBootstrapReviewReceipt,
  getActiveSyncBootstrapExportForRecipient
} from './sync-bootstrap-review-ledger.ts'
import {
  createSyncBootstrapReviewReceipt,
  type SyncBootstrapReviewContext
} from './sync-bootstrap-review.ts'
import { getGoogleDriveAccessToken } from './sync-google-drive-token-provider.ts'
import {
  downloadGoogleDriveBootstrapReviewReceipt,
  listGoogleDriveBootstrapReviewReceipts,
  uploadGoogleDriveBootstrapReviewReceipt
} from './sync-google-drive-bootstrap-receipt-api.ts'
import {
  downloadGoogleDriveBootstrapControlMessage,
  listGoogleDriveBootstrapControlMessages,
  uploadGoogleDriveBootstrapControlMessage,
  type GoogleDriveBootstrapControlFile
} from './sync-google-drive-bootstrap-control-api.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function localDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) {
    throw new Error('Local synchronization identity is unavailable.')
  }
  return row.setting_value
}

function activeCredentialId(db: Database.Database, deviceId: string): string {
  const rows = db.prepare(`
    SELECT credential_id FROM device_credentials
    WHERE device_id = ? AND status = 'active'
    ORDER BY activated_at DESC, credential_id DESC
  `).all(deviceId) as { credential_id: string }[]
  if (rows.length !== 1 || !UUID.test(rows[0].credential_id)) {
    throw new Error('The active device signing credential is missing or ambiguous.')
  }
  return rows[0].credential_id
}

function getStoredDirection(
  db: Database.Database,
  snapshotId: string,
  messageType: SyncBootstrapFinalizationMessageType
): 'sent' | 'received' | null {
  const row = db.prepare(`
    SELECT direction FROM sync_bootstrap_finalization_messages
    WHERE snapshot_id = ? AND message_type = ?
  `).get(snapshotId, messageType) as { direction: 'sent' | 'received' } | undefined
  return row?.direction ?? null
}

async function deliverOutbound(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  folderId: string
  context: SyncBootstrapReviewContext
  messageType: SyncBootstrapFinalizationMessageType
  receiptDigest: string
  previousMessageDigest: string
  signerCredentialId: string
  accessToken: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<string> {
  let message = getSyncBootstrapFinalizationMessage(
    input.db, input.context.snapshotId, input.messageType
  )
  if (message) {
    if (getStoredDirection(input.db, input.context.snapshotId, input.messageType) !== 'sent' ||
        message.messageType !== input.messageType ||
        message.snapshotId !== input.context.snapshotId ||
        message.sourceDeviceId !== input.context.sourceDeviceId ||
        message.recipientDeviceId !== input.context.recipientDeviceId ||
        message.sourceLastSequence !== input.context.sourceLastSequence ||
        message.snapshotContentSha256 !== input.context.snapshotContentSha256 ||
        message.encryptedPackageSha256 !== input.context.encryptedPackageSha256 ||
        message.receiptDigest !== input.receiptDigest ||
        message.previousMessageDigest !== input.previousMessageDigest ||
        message.signerDeviceId !== localDeviceId(input.db) ||
        message.signerCredentialId !== input.signerCredentialId) {
      throw new Error('The persisted outbound bootstrap message does not match the current peer, snapshot, signer, or chain step.')
    }
  } else {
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
  const messageDigest = getSyncBootstrapFinalizationMessageDigest(message)
  await uploadGoogleDriveBootstrapControlMessage({
    accessToken: input.accessToken,
    folderId: input.folderId,
    message,
    fetcher: input.fetcher
  })
  markSyncBootstrapFinalizationMessageUploaded(
    input.db, input.context.snapshotId, input.messageType, messageDigest
  )
  return messageDigest
}

async function acceptInbound(input: {
  db: Database.Database
  accessToken: string
  folderId: string
  context: SyncBootstrapReviewContext
  messageType: SyncBootstrapFinalizationMessageType
  signerCredentialId: string
  receiptDigest: string
  fetcher?: typeof fetch
}): Promise<SyncBootstrapFinalizationMessage | null> {
  const stored = getSyncBootstrapFinalizationMessage(
    input.db, input.context.snapshotId, input.messageType
  )
  if (stored) {
    if (getStoredDirection(input.db, input.context.snapshotId, input.messageType) !== 'received') {
      throw new Error('The expected inbound bootstrap message is already recorded as an outbound message.')
    }
    return stored
  }
  const files = await listGoogleDriveBootstrapControlMessages({
    accessToken: input.accessToken,
    folderId: input.folderId,
    sourceDeviceId: input.context.sourceDeviceId,
    recipientDeviceId: input.context.recipientDeviceId,
    snapshotId: input.context.snapshotId,
    fetcher: input.fetcher
  })
  const matches = files.filter((file) => file.messageType === input.messageType)
  if (matches.length === 0) return null
  if (matches.length !== 1) {
    throw new Error('Multiple Google Drive control messages exist for one bootstrap step; manual review is required.')
  }
  const message = await downloadGoogleDriveBootstrapControlMessage({
    accessToken: input.accessToken,
    file: matches[0],
    expectedSourceDeviceId: input.context.sourceDeviceId,
    expectedRecipientDeviceId: input.context.recipientDeviceId,
    fetcher: input.fetcher
  })
  return acceptSyncBootstrapFinalizationMessage({
    db: input.db,
    message,
    expectedContext: input.context,
    expectedMessageType: input.messageType,
    expectedSignerCredentialId: input.signerCredentialId,
    expectedReceiptDigest: input.receiptDigest
  }).message
}

function readReceiverReviewContext(
  db: Database.Database,
  sourceDeviceId: string
): { context: SyncBootstrapReviewContext; receiptDigest: string | null; sourceCredentialId: string; recipientCredentialId: string; reviewStatus: string } | null {
  const recipientDeviceId = localDeviceId(db)
  const rows = db.prepare(`
    SELECT snapshot_id, source_device_id, recipient_device_id, source_last_sequence,
      content_sha256, encrypted_package_sha256, source_credential_id,
      recipient_credential_id, review_status, receipt_digest
    FROM sync_bootstrap_imports
    WHERE source_device_id = ? AND recipient_device_id = ?
      AND review_status IN ('pending', 'receipt_created', 'accepted')
    ORDER BY rowid DESC LIMIT 2
  `).all(sourceDeviceId, recipientDeviceId) as Array<{
    snapshot_id: string
    source_device_id: string
    recipient_device_id: string | null
    source_last_sequence: number
    content_sha256: string
    encrypted_package_sha256: string | null
    source_credential_id: string | null
    recipient_credential_id: string | null
    review_status: string
    receipt_digest: string | null
  }>
  if (rows.length > 1) throw new Error('Multiple reviewed bootstrap imports exist for this source; manual recovery review is required.')
  const row = rows[0]
  if (!row) return null
  if (!row.recipient_device_id || !row.encrypted_package_sha256 ||
      !row.source_credential_id || !row.recipient_credential_id ||
      (row.review_status !== 'pending' && !row.receipt_digest) || !UUID.test(row.source_credential_id) ||
      !UUID.test(row.recipient_credential_id)) {
    throw new Error('The imported bootstrap review manifest is incomplete.')
  }
  return {
    context: {
      snapshotId: row.snapshot_id,
      sourceDeviceId: row.source_device_id,
      recipientDeviceId: row.recipient_device_id,
      sourceLastSequence: row.source_last_sequence,
      snapshotContentSha256: row.content_sha256,
      encryptedPackageSha256: row.encrypted_package_sha256
    },
    receiptDigest: row.receipt_digest,
    sourceCredentialId: row.source_credential_id,
    recipientCredentialId: row.recipient_credential_id,
    reviewStatus: row.review_status
  }
}

export interface BootstrapFinalizationAdvanceResult {
  status: 'no_bootstrap' | 'awaiting_review' | 'awaiting_peer' | 'ready' | 'already_ready'
  snapshotId?: string
  completedSteps: string[]
}

/**
 * Advances the source side of the signed bootstrap handshake. Every outbound
 * message is persisted before upload and reused byte-for-byte after restarts.
 */
export async function advanceGoogleDriveBootstrapSourceFinalization(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  folderId: string
  recipientDeviceId: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<BootstrapFinalizationAdvanceResult> {
  const sourceDeviceId = localDeviceId(input.db)
  const accessToken = await getGoogleDriveAccessToken(
    input.db, input.safeStorage, input.platform, input.fetcher
  )
  const manifest = getActiveSyncBootstrapExportForRecipient(input.db, input.recipientDeviceId)
  if (!manifest) return { status: 'no_bootstrap', completedSteps: [] }
  const context: SyncBootstrapReviewContext = {
    snapshotId: manifest.snapshotId,
    sourceDeviceId: manifest.sourceDeviceId,
    recipientDeviceId: manifest.recipientDeviceId,
    sourceLastSequence: manifest.sourceLastSequence,
    snapshotContentSha256: manifest.snapshotContentSha256,
    encryptedPackageSha256: manifest.encryptedPackageSha256
  }
  if (context.sourceDeviceId !== sourceDeviceId) {
    throw new Error('The active bootstrap export belongs to a different source device.')
  }
  if (manifest.status !== 'accepted') {
    const receipts = await listGoogleDriveBootstrapReviewReceipts({
      accessToken, folderId: input.folderId, sourceDeviceId,
      recipientDeviceId: input.recipientDeviceId, fetcher: input.fetcher
    })
    const matches = receipts.filter((file) => file.snapshotId === context.snapshotId)
    if (matches.length === 0) return { status: 'awaiting_review', snapshotId: context.snapshotId, completedSteps: [] }
    if (matches.length !== 1) throw new Error('Multiple review receipts exist for this bootstrap snapshot; manual review is required.')
    const bytes = await downloadGoogleDriveBootstrapReviewReceipt({
      accessToken,
      file: matches[0],
      expectedSourceDeviceId: sourceDeviceId,
      expectedRecipientDeviceId: input.recipientDeviceId,
      expectedRecipientCredentialId: manifest.recipientCredentialId,
      fetcher: input.fetcher
    })
    let receipt: unknown
    try { receipt = JSON.parse(bytes.toString('utf8')) as unknown }
    catch { throw new Error('Downloaded bootstrap review receipt is not valid JSON.') }
    finally { bytes.fill(0) }
    acceptSyncBootstrapReviewReceipt(input.db, receipt)
  }

  const acceptedReceipt = input.db.prepare(`
    SELECT receipt_digest FROM sync_bootstrap_review_receipts WHERE snapshot_id = ?
  `).get(context.snapshotId) as { receipt_digest: string } | undefined
  if (!acceptedReceipt) throw new Error('The accepted bootstrap review receipt is missing from the source ledger.')
  const receiptDigest = acceptedReceipt.receipt_digest
  const completedSteps: string[] = []
  const sourceCredentialId = activeCredentialId(input.db, sourceDeviceId)
  let previousDigest = receiptDigest

  previousDigest = await deliverOutbound({
    ...input, accessToken, context, receiptDigest,
    messageType: 'source_confirmation',
    previousMessageDigest: previousDigest,
    signerCredentialId: sourceCredentialId
  })
  completedSteps.push('source_confirmation')

  const recipientAck = await acceptInbound({
    db: input.db, accessToken, folderId: input.folderId, context,
    messageType: 'recipient_acknowledgement',
    signerCredentialId: manifest.recipientCredentialId,
    receiptDigest, fetcher: input.fetcher
  })
  if (!recipientAck) return { status: 'awaiting_peer', snapshotId: context.snapshotId, completedSteps }
  previousDigest = getSyncBootstrapFinalizationMessageDigest(recipientAck)

  previousDigest = await deliverOutbound({
    ...input, accessToken, context, receiptDigest,
    messageType: 'source_finalization',
    previousMessageDigest: previousDigest,
    signerCredentialId: sourceCredentialId
  })
  completedSteps.push('source_finalization')

  const recipientFinalAck = await acceptInbound({
    db: input.db, accessToken, folderId: input.folderId, context,
    messageType: 'recipient_final_acknowledgement',
    signerCredentialId: manifest.recipientCredentialId,
    receiptDigest, fetcher: input.fetcher
  })
  if (!recipientFinalAck) return { status: 'awaiting_peer', snapshotId: context.snapshotId, completedSteps }
  previousDigest = getSyncBootstrapFinalizationMessageDigest(recipientFinalAck)

  previousDigest = await deliverOutbound({
    ...input, accessToken, context, receiptDigest,
    messageType: 'source_ready_acknowledgement',
    previousMessageDigest: previousDigest,
    signerCredentialId: sourceCredentialId
  })
  completedSteps.push('source_ready_acknowledgement')
  const becameReady = markSyncBootstrapSourcePeerReady(input.db, context.snapshotId)
  return {
    status: becameReady ? 'ready' : 'already_ready',
    snapshotId: context.snapshotId,
    completedSteps
  }
}

/**
 * Advances the receiver side after an administrator has created a review
 * receipt. It never imports data or creates the receipt on its own.
 */
export async function advanceGoogleDriveBootstrapReceiverFinalization(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  folderId: string
  sourceDeviceId: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<BootstrapFinalizationAdvanceResult> {
  const recipientDeviceId = localDeviceId(input.db)
  if (!UUID.test(input.sourceDeviceId) || input.sourceDeviceId === recipientDeviceId) {
    throw new Error('Bootstrap source identity is invalid.')
  }
  const manifest = readReceiverReviewContext(input.db, input.sourceDeviceId)
  if (!manifest) return { status: 'awaiting_review', completedSteps: [] }
  if (manifest.reviewStatus === 'accepted') {
    return { status: 'already_ready', snapshotId: manifest.context.snapshotId, completedSteps: [] }
  }
  if (manifest.reviewStatus === 'pending' || !manifest.receiptDigest) {
    return { status: 'awaiting_review', snapshotId: manifest.context.snapshotId, completedSteps: [] }
  }
  const accessToken = await getGoogleDriveAccessToken(
    input.db, input.safeStorage, input.platform, input.fetcher
  )
  const context = manifest.context
  const completedSteps: string[] = []
  const recipientCredentialId = activeCredentialId(input.db, recipientDeviceId)

  const receipt = await createSyncBootstrapReviewReceipt({
    db: input.db,
    safeStorage: input.safeStorage,
    storageDirectory: input.storageDirectory,
    platform: input.platform,
    context,
    adminConfirmed: true
  })
  const receiptFile = await uploadGoogleDriveBootstrapReviewReceipt({
    accessToken, folderId: input.folderId, receipt, fetcher: input.fetcher
  })
  if (receiptFile.snapshotId !== context.snapshotId) {
    throw new Error('Google Drive review receipt upload returned a different bootstrap snapshot.')
  }
  completedSteps.push('review_receipt')

  const sourceConfirmation = await acceptInbound({
    db: input.db, accessToken, folderId: input.folderId, context,
    messageType: 'source_confirmation',
    signerCredentialId: manifest.sourceCredentialId,
    receiptDigest: manifest.receiptDigest,
    fetcher: input.fetcher
  })
  if (!sourceConfirmation) return { status: 'awaiting_peer', snapshotId: context.snapshotId, completedSteps }
  let previousDigest = getSyncBootstrapFinalizationMessageDigest(sourceConfirmation)

  previousDigest = await deliverOutbound({
    ...input, accessToken, context, receiptDigest: manifest.receiptDigest,
    messageType: 'recipient_acknowledgement',
    previousMessageDigest: previousDigest,
    signerCredentialId: recipientCredentialId
  })
  completedSteps.push('recipient_acknowledgement')

  const sourceFinalization = await acceptInbound({
    db: input.db, accessToken, folderId: input.folderId, context,
    messageType: 'source_finalization',
    signerCredentialId: manifest.sourceCredentialId,
    receiptDigest: manifest.receiptDigest,
    fetcher: input.fetcher
  })
  if (!sourceFinalization) return { status: 'awaiting_peer', snapshotId: context.snapshotId, completedSteps }
  previousDigest = getSyncBootstrapFinalizationMessageDigest(sourceFinalization)

  previousDigest = await deliverOutbound({
    ...input, accessToken, context, receiptDigest: manifest.receiptDigest,
    messageType: 'recipient_final_acknowledgement',
    previousMessageDigest: previousDigest,
    signerCredentialId: recipientCredentialId
  })
  completedSteps.push('recipient_final_acknowledgement')

  const sourceReady = await acceptInbound({
    db: input.db, accessToken, folderId: input.folderId, context,
    messageType: 'source_ready_acknowledgement',
    signerCredentialId: manifest.sourceCredentialId,
    receiptDigest: manifest.receiptDigest,
    fetcher: input.fetcher
  })
  if (!sourceReady) return { status: 'awaiting_peer', snapshotId: context.snapshotId, completedSteps }

  const accepted = acceptSyncBootstrapReadyAcknowledgement({
    db: input.db,
    message: sourceReady,
    expectedContext: context,
    expectedSignerCredentialId: manifest.sourceCredentialId,
    expectedReceiptDigest: manifest.receiptDigest
  })
  completedSteps.push('source_ready_acknowledgement')
  return {
    status: accepted.becameReady ? 'ready' : 'already_ready',
    snapshotId: context.snapshotId,
    completedSteps
  }
}


/** Records an explicit administrator decision before publishing the receiver's signed review receipt. */
export async function confirmGoogleDriveBootstrapImportReview(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  folderId: string
  sourceDeviceId: string
  adminConfirmed: boolean
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<BootstrapFinalizationAdvanceResult> {
  if (input.adminConfirmed !== true) {
    throw new Error('An administrator must explicitly confirm the imported bootstrap records before synchronization can continue.')
  }
  const manifest = readReceiverReviewContext(input.db, input.sourceDeviceId)
  if (!manifest) throw new Error('There is no imported bootstrap snapshot awaiting administrator review.')
  if (manifest.reviewStatus === 'accepted') {
    return { status: 'already_ready', snapshotId: manifest.context.snapshotId, completedSteps: [] }
  }
  if (manifest.reviewStatus === 'pending') {
    await createSyncBootstrapReviewReceipt({
      db: input.db,
      safeStorage: input.safeStorage,
      storageDirectory: input.storageDirectory,
      platform: input.platform,
      context: manifest.context,
      adminConfirmed: true
    })
  }
  return advanceGoogleDriveBootstrapReceiverFinalization(input)
}
