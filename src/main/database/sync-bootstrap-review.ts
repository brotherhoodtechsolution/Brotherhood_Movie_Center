import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  signLocalDeviceMessage,
  verifyDeviceMessageForCredential,
  type SecureStorageAdapter
} from './sync-device-key-storage.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/
const MAX_RECEIPT_BYTES = 16 * 1024

export interface SyncBootstrapReviewContext {
  snapshotId: string
  sourceDeviceId: string
  recipientDeviceId: string
  sourceLastSequence: number
  snapshotContentSha256: string
  encryptedPackageSha256: string
}

export interface SyncBootstrapReviewReceipt extends SyncBootstrapReviewContext {
  protocolVersion: 1
  reviewStatus: 'accepted'
  recipientCredentialId: string
  reviewedAt: string
  imported: {
    businessDays: number
    transactions: number
    expenses: number
    payments: number
    tombstones: number
  }
  signature: string
}

function assertContext(value: SyncBootstrapReviewContext): void {
  if (!value || typeof value !== 'object' ||
      !UUID.test(value.snapshotId) || !UUID.test(value.sourceDeviceId) ||
      !UUID.test(value.recipientDeviceId) || value.sourceDeviceId === value.recipientDeviceId ||
      !Number.isSafeInteger(value.sourceLastSequence) || value.sourceLastSequence < 0 ||
      !SHA256.test(value.snapshotContentSha256) || !SHA256.test(value.encryptedPackageSha256)) {
    throw new Error('Bootstrap review context is invalid.')
  }
}

function canonicalPayload(receipt: Omit<SyncBootstrapReviewReceipt, 'signature'>): Buffer {
  return Buffer.from(JSON.stringify({
    protocolVersion: receipt.protocolVersion,
    reviewStatus: receipt.reviewStatus,
    snapshotId: receipt.snapshotId,
    sourceDeviceId: receipt.sourceDeviceId,
    recipientDeviceId: receipt.recipientDeviceId,
    sourceLastSequence: receipt.sourceLastSequence,
    snapshotContentSha256: receipt.snapshotContentSha256,
    encryptedPackageSha256: receipt.encryptedPackageSha256,
    recipientCredentialId: receipt.recipientCredentialId,
    reviewedAt: receipt.reviewedAt,
    imported: {
      businessDays: receipt.imported.businessDays,
      transactions: receipt.imported.transactions,
      expenses: receipt.imported.expenses,
      payments: receipt.imported.payments,
      tombstones: receipt.imported.tombstones
    }
  }), 'utf8')
}

function assertCounts(value: unknown): asserts value is SyncBootstrapReviewReceipt['imported'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Bootstrap review counts are invalid.')
  const counts = value as Record<string, unknown>
  for (const key of ['businessDays', 'transactions', 'expenses', 'payments', 'tombstones']) {
    if (!Number.isSafeInteger(counts[key]) || (counts[key] as number) < 0) {
      throw new Error('Bootstrap review counts are invalid.')
    }
  }
  if (Object.keys(counts).sort().join(',') !==
      ['businessDays', 'transactions', 'expenses', 'payments', 'tombstones'].sort().join(',')) {
    throw new Error('Bootstrap review counts contain unexpected fields.')
  }
}

function localDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) throw new Error('Local device identity is unavailable.')
  return row.setting_value
}

/** Creates a signed acceptance receipt only after the exact snapshot is imported and awaiting admin review. */
export async function createSyncBootstrapReviewReceipt(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  platform?: NodeJS.Platform
  context: SyncBootstrapReviewContext
  adminConfirmed: boolean
  reviewedAt?: string
}): Promise<SyncBootstrapReviewReceipt> {
  const { db, context } = input
  assertContext(context)
  if (input.adminConfirmed !== true) {
    throw new Error('An administrator must explicitly approve the imported bootstrap before creating its acceptance receipt.')
  }
  if (localDeviceId(db) !== context.recipientDeviceId) {
    throw new Error('Bootstrap review receipt is not being created on the intended recipient device.')
  }
  const manifest = db.prepare(`
    SELECT source_device_id, source_last_sequence, content_sha256,
      imported_business_days, imported_transactions, imported_expenses,
      imported_payments, imported_tombstones, recipient_device_id,
      encrypted_package_sha256, transfer_sha256, recipient_credential_id, review_status, receipt_digest, reviewed_at
    FROM sync_bootstrap_imports WHERE snapshot_id = ?
  `).get(context.snapshotId) as {
    source_device_id: string
    source_last_sequence: number
    content_sha256: string
    imported_business_days: number
    imported_transactions: number
    imported_expenses: number
    imported_payments: number
    imported_tombstones: number
    recipient_device_id: string | null
    encrypted_package_sha256: string | null
    transfer_sha256: string | null
    recipient_credential_id: string | null
    review_status: string
    receipt_digest: string | null
    reviewed_at: string | null
  } | undefined
  if (!manifest || manifest.source_device_id !== context.sourceDeviceId ||
      manifest.source_last_sequence !== context.sourceLastSequence ||
      manifest.content_sha256 !== context.snapshotContentSha256 ||
      manifest.recipient_device_id !== context.recipientDeviceId ||
      manifest.encrypted_package_sha256 !== context.encryptedPackageSha256 ||
      !manifest.transfer_sha256 || !/^[0-9a-f]{64}$/.test(manifest.transfer_sha256) ||
      !manifest.recipient_credential_id ||
      !['pending', 'receipt_created'].includes(manifest.review_status) ||
      (manifest.review_status === 'receipt_created' && (!manifest.receipt_digest || !manifest.reviewed_at))) {
    throw new Error('The imported bootstrap manifest does not match the review receipt context.')
  }
  const reviewState = db.prepare(
    "SELECT sync_status FROM sync_state WHERE device_id = ?"
  ).get(context.sourceDeviceId) as { sync_status: string } | undefined
  if (!reviewState || reviewState.sync_status !== 'bootstrap_review_required') {
    throw new Error('Bootstrap review is not pending for this source device.')
  }
  const credential = db.prepare(`
    SELECT c.credential_id
    FROM device_credentials c
    INNER JOIN devices d ON d.id = c.device_id
    WHERE c.device_id = ? AND c.status = 'active' AND d.status = 'active'
  `).get(context.recipientDeviceId) as { credential_id: string } | undefined
  if (!credential || credential.credential_id !== manifest.recipient_credential_id) {
    throw new Error('The recipient signing credential changed after bootstrap import; recovery review is required.')
  }
  const reviewedAt = manifest.review_status === 'receipt_created'
    ? manifest.reviewed_at as string
    : input.reviewedAt ?? new Date().toISOString()
  if (manifest.review_status === 'receipt_created' && input.reviewedAt && input.reviewedAt !== reviewedAt) {
    throw new Error('The existing bootstrap review timestamp cannot be changed during receipt retry.')
  }
  if (typeof reviewedAt !== 'string' || reviewedAt.length > 64 || !Number.isFinite(Date.parse(reviewedAt))) {
    throw new Error('Bootstrap review timestamp is invalid.')
  }
  const payload: Omit<SyncBootstrapReviewReceipt, 'signature'> = {
    protocolVersion: 1,
    reviewStatus: 'accepted',
    ...context,
    recipientCredentialId: credential.credential_id,
    reviewedAt,
    imported: {
      businessDays: manifest.imported_business_days,
      transactions: manifest.imported_transactions,
      expenses: manifest.imported_expenses,
      payments: manifest.imported_payments,
      tombstones: manifest.imported_tombstones
    }
  }
  const message = canonicalPayload(payload)
  if (message.byteLength > MAX_RECEIPT_BYTES) {
    message.fill(0)
    throw new Error('Bootstrap review receipt exceeds its size limit.')
  }
  try {
    const signature = await signLocalDeviceMessage(
      db, input.safeStorage, input.storageDirectory, message, input.platform
    )
    const receipt = { ...payload, signature }
    const receiptDigest = getSyncBootstrapReviewReceiptDigest(receipt)
    if (manifest.review_status === 'receipt_created' && manifest.receipt_digest !== receiptDigest) {
      throw new Error('The recreated bootstrap receipt does not match the previously recorded acknowledgement.')
    }
    const update = db.prepare(`
      UPDATE sync_bootstrap_imports
      SET review_status = 'receipt_created', receipt_digest = ?, reviewed_at = ?
      WHERE snapshot_id = ? AND recipient_credential_id = ?
        AND (review_status = 'pending' OR
          (review_status = 'receipt_created' AND receipt_digest = ? AND reviewed_at = ?))
    `).run(receiptDigest, reviewedAt, context.snapshotId, credential.credential_id, receiptDigest, reviewedAt)
    if (update.changes !== 1) {
      throw new Error('Bootstrap review state changed while the acknowledgement was being created.')
    }
    return receipt
  } finally {
    message.fill(0)
  }
}

/**
 * Verifies an acceptance receipt against one exact active peer credential and
 * an independently expected snapshot context. This helper does not mark a peer
 * ready; the caller must persist replay protection and finalize atomically.
 */
export function verifySyncBootstrapReviewReceipt(input: {
  db: Database.Database
  receipt: unknown
  expected: SyncBootstrapReviewContext
  expectedRecipientCredentialId: string
}): SyncBootstrapReviewReceipt {
  const { db, expected, expectedRecipientCredentialId } = input
  assertContext(expected)
  if (!input.receipt || typeof input.receipt !== 'object' || Array.isArray(input.receipt)) {
    throw new Error('Bootstrap review receipt is invalid.')
  }
  const value = input.receipt as Record<string, unknown>
  const expectedKeys = [
    'protocolVersion', 'reviewStatus', 'snapshotId', 'sourceDeviceId', 'recipientDeviceId',
    'sourceLastSequence', 'snapshotContentSha256', 'encryptedPackageSha256',
    'recipientCredentialId', 'reviewedAt', 'imported', 'signature'
  ].sort()
  if (Object.keys(value).sort().join(',') !== expectedKeys.join(',') ||
      value.protocolVersion !== 1 || value.reviewStatus !== 'accepted' ||
      value.snapshotId !== expected.snapshotId || value.sourceDeviceId !== expected.sourceDeviceId ||
      value.recipientDeviceId !== expected.recipientDeviceId ||
      value.sourceLastSequence !== expected.sourceLastSequence ||
      value.snapshotContentSha256 !== expected.snapshotContentSha256 ||
      value.encryptedPackageSha256 !== expected.encryptedPackageSha256 ||
      value.recipientCredentialId !== expectedRecipientCredentialId || typeof value.recipientCredentialId !== 'string' || value.recipientCredentialId.length > 128 ||
      typeof value.reviewedAt !== 'string' || value.reviewedAt.length > 64 || !Number.isFinite(Date.parse(value.reviewedAt)) ||
      typeof value.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(value.signature)) {
    throw new Error('Bootstrap review receipt does not match the expected snapshot, peer, or credential.')
  }
  assertCounts(value.imported)
  if (localDeviceId(db) !== expected.sourceDeviceId) {
    throw new Error('Bootstrap review receipt was delivered to the wrong source device.')
  }
  const peer = db.prepare('SELECT status FROM devices WHERE id = ?').get(expected.recipientDeviceId) as
    { status: string } | undefined
  if (!peer || peer.status !== 'active') throw new Error('Bootstrap review sender is not an active approved peer.')
  const payload: Omit<SyncBootstrapReviewReceipt, 'signature'> = {
    protocolVersion: 1,
    reviewStatus: 'accepted',
    snapshotId: value.snapshotId as string,
    sourceDeviceId: value.sourceDeviceId as string,
    recipientDeviceId: value.recipientDeviceId as string,
    sourceLastSequence: value.sourceLastSequence as number,
    snapshotContentSha256: value.snapshotContentSha256 as string,
    encryptedPackageSha256: value.encryptedPackageSha256 as string,
    recipientCredentialId: value.recipientCredentialId as string,
    reviewedAt: value.reviewedAt as string,
    imported: value.imported as SyncBootstrapReviewReceipt['imported']
  }
  const message = canonicalPayload(payload)
  if (message.byteLength > MAX_RECEIPT_BYTES) {
    message.fill(0)
    throw new Error('Bootstrap review receipt exceeds its size limit.')
  }
  try {
    if (!verifyDeviceMessageForCredential(
      db, expected.recipientDeviceId, expectedRecipientCredentialId, message, value.signature as string
    )) {
      throw new Error('Bootstrap review receipt signature is invalid or its credential is no longer active.')
    }
  } finally {
    message.fill(0)
  }
  return { ...payload, signature: value.signature as string }
}

/** Stable digest for source-side replay/idempotency storage; it never contains the signature secret. */
export function getSyncBootstrapReviewReceiptDigest(receipt: SyncBootstrapReviewReceipt): string {
  const { signature, ...payload } = receipt
  if (!/^[A-Za-z0-9_-]{86}$/.test(signature)) {
    throw new Error('Bootstrap review receipt signature is invalid.')
  }
  const bytes = canonicalPayload(payload)
  try { return createHash('sha256').update(bytes).digest('hex') }
  finally { bytes.fill(0) }
}
