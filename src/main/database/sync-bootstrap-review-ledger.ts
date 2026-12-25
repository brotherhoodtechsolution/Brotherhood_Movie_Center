import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  getSyncBootstrapReviewReceiptDigest,
  verifySyncBootstrapReviewReceipt,
  type SyncBootstrapReviewContext,
  type SyncBootstrapReviewReceipt
} from './sync-bootstrap-review.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/

export interface SyncBootstrapExportManifestInput extends SyncBootstrapReviewContext {
  recipientCredentialId: string
  transferSha256: string
  imported: SyncBootstrapReviewReceipt['imported']
  createdAt?: string
}

interface ExportRow {
  source_device_id: string
  recipient_device_id: string
  recipient_credential_id: string
  source_last_sequence: number
  snapshot_content_sha256: string
  encrypted_package_sha256: string
  transfer_sha256: string
  business_days: number
  transactions: number
  expenses: number
  payments: number
  tombstones: number
  status: string
  upload_state: 'prepared' | 'uploaded' | 'cancelled'
  accepted_receipt_digest: string | null
}

function localDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) {
    throw new Error('Local synchronization identity is unavailable.')
  }
  return row.setting_value
}

function validateContext(context: SyncBootstrapReviewContext): void {
  if (!context || typeof context !== 'object' ||
      !UUID.test(context.snapshotId) || !UUID.test(context.sourceDeviceId) ||
      !UUID.test(context.recipientDeviceId) || context.sourceDeviceId === context.recipientDeviceId ||
      !Number.isSafeInteger(context.sourceLastSequence) || context.sourceLastSequence < 0 ||
      !SHA256.test(context.snapshotContentSha256) || !SHA256.test(context.encryptedPackageSha256)) {
    throw new Error('Bootstrap export context is invalid.')
  }
}

function validateCounts(counts: SyncBootstrapReviewReceipt['imported']): void {
  if (!counts || typeof counts !== 'object') throw new Error('Bootstrap export record counts are invalid.')
  for (const key of ['businessDays', 'transactions', 'expenses', 'payments', 'tombstones'] as const) {
    if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) {
      throw new Error('Bootstrap export record counts are invalid.')
    }
  }
}

function readExport(db: Database.Database, snapshotId: string): ExportRow | undefined {
  return db.prepare(`
    SELECT source_device_id, recipient_device_id, recipient_credential_id,
      source_last_sequence, snapshot_content_sha256, encrypted_package_sha256,
      transfer_sha256, business_days, transactions, expenses, payments, tombstones,
      status, upload_state, accepted_receipt_digest
    FROM sync_bootstrap_exports WHERE snapshot_id = ?
  `).get(snapshotId) as ExportRow | undefined
}

/**
 * Persists the exact peer, credential, snapshot and package digests before the
 * dedicated Drive upload. The upload_state remains prepared until Drive confirms
 * the complete object. Transfer bytes and pairing secrets are never stored.
 */
export function recordSyncBootstrapExportManifest(
  db: Database.Database,
  input: SyncBootstrapExportManifestInput
): void {
  validateContext(input)
  if (!UUID.test(input.recipientCredentialId)) throw new Error('Bootstrap recipient credential identifier is invalid.')
  validateCounts(input.imported)
  if (!SHA256.test(input.transferSha256)) throw new Error('Bootstrap transfer digest is invalid.')
  if (localDeviceId(db) !== input.sourceDeviceId) {
    throw new Error('Bootstrap export manifest must be recorded on its source device.')
  }
  const createdAt = input.createdAt ?? new Date().toISOString()
  if (typeof createdAt !== 'string' || createdAt.length > 64 || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error('Bootstrap export timestamp is invalid.')
  }

  const write = db.transaction(() => {
    const peer = db.prepare('SELECT status FROM devices WHERE id = ?').get(input.recipientDeviceId) as
      { status: string } | undefined
    if (!peer || peer.status !== 'active') throw new Error('Bootstrap recipient must be an active approved peer.')
    const credential = db.prepare(`
      SELECT credential_id FROM device_credentials
      WHERE credential_id = ? AND device_id = ? AND status = 'active'
    `).get(input.recipientCredentialId, input.recipientDeviceId)
    if (!credential) throw new Error('Bootstrap recipient signing credential is not active.')
    const syncState = db.prepare(
      'SELECT sync_status FROM sync_state WHERE device_id = ?'
    ).get(input.recipientDeviceId) as { sync_status: string } | undefined
    if (!syncState || syncState.sync_status !== 'idle') {
      throw new Error('Bootstrap recipient must finish approval and recovery review before export.')
    }
    const delivery = db.prepare(
      'SELECT bootstrap_status FROM sync_peer_delivery_state WHERE peer_device_id = ?'
    ).get(input.recipientDeviceId) as { bootstrap_status: string } | undefined
    if (!delivery || delivery.bootstrap_status !== 'pending') {
      throw new Error('Bootstrap export is allowed only for a peer that is not already ready.')
    }
    const counter = db.prepare(
      'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
    ).get(input.sourceDeviceId) as { next_sequence: number } | undefined
    if (!counter || input.sourceLastSequence > counter.next_sequence) {
      throw new Error('Bootstrap baseline is ahead of the source change history.')
    }

    const existing = readExport(db, input.snapshotId)
    if (existing) {
      const same = existing.source_device_id === input.sourceDeviceId &&
        existing.recipient_device_id === input.recipientDeviceId &&
        existing.recipient_credential_id === input.recipientCredentialId &&
        existing.source_last_sequence === input.sourceLastSequence &&
        existing.snapshot_content_sha256 === input.snapshotContentSha256 &&
        existing.encrypted_package_sha256 === input.encryptedPackageSha256 &&
        existing.transfer_sha256 === input.transferSha256 &&
        existing.business_days === input.imported.businessDays &&
        existing.transactions === input.imported.transactions &&
        existing.expenses === input.imported.expenses &&
        existing.payments === input.imported.payments &&
        existing.tombstones === input.imported.tombstones &&
        existing.status === 'uploaded' &&
        (existing.upload_state === 'prepared' || existing.upload_state === 'uploaded')
      if (!same) throw new Error('Bootstrap snapshot identifier is already bound to a different export.')
      return
    }

    db.prepare(`
      INSERT INTO sync_bootstrap_exports(
        snapshot_id, source_device_id, recipient_device_id, recipient_credential_id,
        source_last_sequence, snapshot_content_sha256, encrypted_package_sha256,
        transfer_sha256, business_days, transactions, expenses, payments, tombstones,
        created_at, status, upload_state
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploaded', 'prepared')
    `).run(
      input.snapshotId, input.sourceDeviceId, input.recipientDeviceId, input.recipientCredentialId,
      input.sourceLastSequence, input.snapshotContentSha256, input.encryptedPackageSha256,
      input.transferSha256, input.imported.businessDays, input.imported.transactions,
      input.imported.expenses, input.imported.payments, input.imported.tombstones, createdAt
    )
  })
  write()
}


export interface SyncBootstrapExportRecord {
  snapshotId: string
  sourceDeviceId: string
  recipientDeviceId: string
  recipientCredentialId: string
  sourceLastSequence: number
  snapshotContentSha256: string
  encryptedPackageSha256: string
  transferSha256: string
  imported: SyncBootstrapReviewReceipt['imported']
  status: 'uploaded' | 'accepted' | 'cancelled'
  uploadState: 'prepared' | 'uploaded' | 'cancelled'
}

/** Returns the single non-cancelled export for a recipient; ambiguity fails closed. */
export function getActiveSyncBootstrapExportForRecipient(
  db: Database.Database, recipientDeviceId: string
): SyncBootstrapExportRecord | null {
  if (!UUID.test(recipientDeviceId)) throw new Error('Bootstrap recipient identity is invalid.')
  const rows = db.prepare(`
    SELECT snapshot_id, source_device_id, recipient_device_id, recipient_credential_id,
      source_last_sequence, snapshot_content_sha256, encrypted_package_sha256, transfer_sha256,
      business_days, transactions, expenses, payments, tombstones, status, upload_state
    FROM sync_bootstrap_exports
    WHERE recipient_device_id = ? AND status <> 'cancelled'
    ORDER BY created_at DESC, snapshot_id DESC LIMIT 2
  `).all(recipientDeviceId) as Array<{
    snapshot_id: string; source_device_id: string; recipient_device_id: string
    recipient_credential_id: string; source_last_sequence: number
    snapshot_content_sha256: string; encrypted_package_sha256: string; transfer_sha256: string
    business_days: number; transactions: number; expenses: number; payments: number
    tombstones: number; status: 'uploaded' | 'accepted' | 'cancelled'
    upload_state: 'prepared' | 'uploaded' | 'cancelled'
  }>
  if (rows.length > 1) throw new Error('Multiple active bootstrap exports exist for this recipient; manual review is required.')
  const row = rows[0]
  if (!row) return null
  return {
    snapshotId: row.snapshot_id, sourceDeviceId: row.source_device_id,
    recipientDeviceId: row.recipient_device_id, recipientCredentialId: row.recipient_credential_id,
    sourceLastSequence: row.source_last_sequence, snapshotContentSha256: row.snapshot_content_sha256,
    encryptedPackageSha256: row.encrypted_package_sha256, transferSha256: row.transfer_sha256,
    imported: {
      businessDays: row.business_days, transactions: row.transactions,
      expenses: row.expenses, payments: row.payments, tombstones: row.tombstones
    },
    status: row.status, uploadState: row.upload_state
  }
}

/** Promotes a prepared manifest only after Drive confirms its exact file and digest. */
export function markSyncBootstrapExportUploaded(
  db: Database.Database, snapshotId: string, transferSha256: string
): void {
  if (!UUID.test(snapshotId) || !SHA256.test(transferSha256)) throw new Error('Bootstrap uploaded-export identity or digest is invalid.')
  const update = db.transaction(() => {
    const row = readExport(db, snapshotId)
    if (!row || localDeviceId(db) !== row.source_device_id || row.transfer_sha256 !== transferSha256) {
      throw new Error('Bootstrap uploaded object does not match its prepared local export.')
    }
    if (row.upload_state === 'uploaded') return
    if (row.upload_state !== 'prepared' || row.status !== 'uploaded') throw new Error('Bootstrap export is not in a prepared upload state.')
    db.prepare(`
      UPDATE sync_bootstrap_exports SET upload_state = 'uploaded'
      WHERE snapshot_id = ? AND status = 'uploaded' AND upload_state = 'prepared' AND transfer_sha256 = ?
    `).run(snapshotId, transferSha256)
  })
  update()
}

/** Cancels a prepared export only after recovery confirms no complete Drive object exists. */
export function cancelPreparedSyncBootstrapExport(
  db: Database.Database, snapshotId: string, transferSha256: string
): void {
  if (!UUID.test(snapshotId) || !SHA256.test(transferSha256)) throw new Error('Bootstrap prepared-export identity or digest is invalid.')
  const update = db.transaction(() => {
    const row = readExport(db, snapshotId)
    if (!row || localDeviceId(db) !== row.source_device_id || row.transfer_sha256 !== transferSha256) {
      throw new Error('Bootstrap cancellation does not match the prepared local export.')
    }
    if (row.upload_state === 'cancelled' && row.status === 'cancelled') return
    if (row.upload_state !== 'prepared' || row.status !== 'uploaded') throw new Error('Only a prepared, unaccepted export can be cancelled.')
    db.prepare(`
      UPDATE sync_bootstrap_exports SET upload_state = 'cancelled', status = 'cancelled'
      WHERE snapshot_id = ? AND status = 'uploaded' AND upload_state = 'prepared'
    `).run(snapshotId)
  })
  update()
}

/**
 * Atomically verifies a signed review acknowledgement and persists replay
 * protection. This is only the receiver's review stage: ordinary delivery
 * must remain disabled until the separate final-confirmation handshake ends.
 * Duplicate delivery of the identical accepted receipt is a no-op.
 */
export function acceptSyncBootstrapReviewReceipt(
  db: Database.Database,
  receiptValue: unknown
): { receiptDigest: string; alreadyAccepted: boolean } {
  if (!receiptValue || typeof receiptValue !== 'object' || Array.isArray(receiptValue)) {
    throw new Error('Bootstrap review receipt is invalid.')
  }
  const snapshotId = (receiptValue as Record<string, unknown>).snapshotId
  if (typeof snapshotId !== 'string' || !UUID.test(snapshotId)) {
    throw new Error('Bootstrap review receipt snapshot identifier is invalid.')
  }

  const accept = db.transaction(() => {
    const manifest = readExport(db, snapshotId)
    if (!manifest) throw new Error('No matching uploaded bootstrap export was found.')
    if (manifest.status === 'cancelled' || manifest.upload_state !== 'uploaded') {
      throw new Error('Bootstrap export has not been confirmed as uploaded to Google Drive.')
    }
    if (localDeviceId(db) !== manifest.source_device_id) {
      throw new Error('Bootstrap review receipt was delivered to the wrong source device.')
    }

    const expected: SyncBootstrapReviewContext = {
      snapshotId,
      sourceDeviceId: manifest.source_device_id,
      recipientDeviceId: manifest.recipient_device_id,
      sourceLastSequence: manifest.source_last_sequence,
      snapshotContentSha256: manifest.snapshot_content_sha256,
      encryptedPackageSha256: manifest.encrypted_package_sha256
    }
    const verified = verifySyncBootstrapReviewReceipt({
      db,
      receipt: receiptValue,
      expected,
      expectedRecipientCredentialId: manifest.recipient_credential_id
    })
    const expectedCounts = {
      businessDays: manifest.business_days,
      transactions: manifest.transactions,
      expenses: manifest.expenses,
      payments: manifest.payments,
      tombstones: manifest.tombstones
    }
    if (verified.imported.businessDays !== expectedCounts.businessDays ||
        verified.imported.transactions !== expectedCounts.transactions ||
        verified.imported.expenses !== expectedCounts.expenses ||
        verified.imported.payments !== expectedCounts.payments ||
        verified.imported.tombstones !== expectedCounts.tombstones) {
      throw new Error('Bootstrap review receipt counts do not match the source snapshot manifest.')
    }
    const receiptDigest = getSyncBootstrapReviewReceiptDigest(verified)
    const previous = db.prepare(`
      SELECT receipt_digest FROM sync_bootstrap_review_receipts WHERE snapshot_id = ?
    `).get(snapshotId) as { receipt_digest: string } | undefined
    if (previous) {
      if (previous.receipt_digest === receiptDigest && manifest.status === 'accepted' &&
          manifest.accepted_receipt_digest === receiptDigest) {
        return { receiptDigest, alreadyAccepted: true }
      }
      throw new Error('A different bootstrap review receipt was already recorded for this snapshot.')
    }
    if (manifest.status !== 'uploaded') {
      throw new Error('Bootstrap export is not awaiting its first review acknowledgement.')
    }

    db.prepare(`
      INSERT INTO sync_bootstrap_review_receipts(
        snapshot_id, receipt_digest, recipient_credential_id, reviewed_at,
        business_days, transactions, expenses, payments, tombstones
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      snapshotId, receiptDigest, verified.recipientCredentialId, verified.reviewedAt,
      verified.imported.businessDays, verified.imported.transactions,
      verified.imported.expenses, verified.imported.payments, verified.imported.tombstones
    )

    db.prepare(`
      UPDATE sync_bootstrap_exports
      SET status = 'accepted', accepted_receipt_digest = ?, accepted_at = CURRENT_TIMESTAMP
      WHERE snapshot_id = ? AND status = 'uploaded'
    `).run(receiptDigest, snapshotId)

    return { receiptDigest, alreadyAccepted: false }
  })
  return accept()
}

/** Digest of the binary transfer container; kept separate from the encrypted snapshot digest. */
export function getSyncBootstrapTransferDigest(bytes: Uint8Array): string {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1) {
    throw new Error('Bootstrap transfer bytes are invalid.')
  }
  return createHash('sha256').update(bytes).digest('hex')
}
