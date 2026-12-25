import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { getApprovedBootstrapPairingSecret } from './sync-bootstrap-pairing-secret.ts'
import {
  createSyncBootstrapEncryptionKey,
  encryptSyncBootstrapPackage
} from './sync-bootstrap-package.ts'
import { createSyncBootstrapKeyEnvelope } from './sync-bootstrap-key-handoff.ts'
import { createSyncBootstrapSnapshot } from './sync-bootstrap.ts'
import { createSyncBootstrapTransfer } from './sync-bootstrap-transfer.ts'
import {
  getActiveSyncBootstrapExportForRecipient,
  getSyncBootstrapTransferDigest,
  markSyncBootstrapExportUploaded,
  recordSyncBootstrapExportManifest
} from './sync-bootstrap-review-ledger.ts'
import { getGoogleDriveAccessToken } from './sync-google-drive-token-provider.ts'
import {
  downloadGoogleDriveBootstrapPackage,
  listGoogleDriveBootstrapPackages,
  uploadGoogleDriveBootstrapPackage,
  type GoogleDriveBootstrapFile
} from './sync-google-drive-bootstrap-api.ts'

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

/**
 * Creates and uploads one encrypted, recipient-bound initial snapshot. The
 * durable prepared manifest is committed before upload, then promoted only
 * after Drive confirms the complete object. The peer remains pending until its
 * signed review receipt and finalization handshake are verified.
 */
export async function createAndUploadGoogleDriveBootstrapPackage(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  folderId: string
  recipientDeviceId: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<{ file: GoogleDriveBootstrapFile; snapshotId: string; imported: {
  businessDays: number
  transactions: number
  expenses: number
  payments: number
  tombstones: number
} }> {
  const sourceDeviceId = localDeviceId(input.db)
  if (!UUID.test(input.recipientDeviceId) || input.recipientDeviceId === sourceDeviceId) {
    throw new Error('Bootstrap recipient identity is invalid.')
  }
  const peer = input.db.prepare('SELECT status FROM devices WHERE id = ?')
    .get(input.recipientDeviceId) as { status: string } | undefined
  const peerSync = input.db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?')
    .get(input.recipientDeviceId) as { sync_status: string } | undefined
  const recipientCredentials = input.db.prepare(`
    SELECT credential_id FROM device_credentials
    WHERE device_id = ? AND status = 'active'
    ORDER BY activated_at DESC, credential_id DESC
  `).all(input.recipientDeviceId) as { credential_id: string }[]
  const recipientCredential = recipientCredentials.length === 1 &&
    UUID.test(recipientCredentials[0].credential_id)
    ? recipientCredentials[0]
    : undefined
  const delivery = input.db.prepare(
    'SELECT bootstrap_status FROM sync_peer_delivery_state WHERE peer_device_id = ?'
  ).get(input.recipientDeviceId) as { bootstrap_status: string } | undefined
  if (!peer || peer.status !== 'active' || !peerSync || peerSync.sync_status !== 'idle' ||
      !recipientCredential || !delivery || delivery.bootstrap_status !== 'pending') {
    throw new Error('Bootstrap recipient must be an active, approved peer with exactly one active signing credential awaiting its initial bootstrap.')
  }

  const accessToken = await getGoogleDriveAccessToken(
    input.db, input.safeStorage, input.platform, input.fetcher
  )
  const existingExport = getActiveSyncBootstrapExportForRecipient(input.db, input.recipientDeviceId)
  if (existingExport) {
    if (existingExport.status === 'accepted') {
      throw new Error('This bootstrap export has already been reviewed; resume its finalization instead of creating another snapshot.')
    }
    const driveFiles = await listGoogleDriveBootstrapPackages({
      accessToken, folderId: input.folderId,
      recipientDeviceId: input.recipientDeviceId, sourceDeviceId,
      fetcher: input.fetcher
    })
    const matches = driveFiles.filter((file) => file.snapshotId === existingExport.snapshotId)
    if (matches.length > 1) throw new Error('Multiple Google Drive files exist for the same bootstrap snapshot; manual review is required.')
    if (matches.length === 1) {
      const file = matches[0]
      if (file.sourceLastSequence !== existingExport.sourceLastSequence ||
          file.contentSha256 !== existingExport.transferSha256) {
        throw new Error('The existing Google Drive bootstrap file conflicts with its prepared local export.')
      }
      const recoveredBytes = await downloadGoogleDriveBootstrapPackage({
        accessToken,
        file,
        expectedSourceDeviceId: sourceDeviceId,
        expectedRecipientDeviceId: input.recipientDeviceId,
        fetcher: input.fetcher
      })
      try {
        if (getSyncBootstrapTransferDigest(recoveredBytes) !== existingExport.transferSha256) {
          throw new Error('The recovered Google Drive bootstrap file does not match the prepared transfer digest.')
        }
      } finally {
        recoveredBytes.fill(0)
      }
      if (existingExport.uploadState === 'prepared') {
        markSyncBootstrapExportUploaded(input.db, existingExport.snapshotId, existingExport.transferSha256)
      }
      return { file, snapshotId: existingExport.snapshotId, imported: existingExport.imported }
    }
    if (existingExport.uploadState === 'prepared') {
      // The exact encrypted transfer bytes are not yet durably recoverable after
      // a process restart. Keep the prepared manifest intact and fail closed:
      // generating a new snapshot would produce a different encryption key,
      // nonce, ciphertext and transfer digest for the same export identity.
      throw new Error(
        'An interrupted bootstrap export is still prepared, but its exact transfer is not available for safe recovery. ' +
        'The existing export was preserved; do not cancel it or create a replacement snapshot.'
      )
    }
    throw new Error('The previously confirmed Google Drive bootstrap file is missing; refusing to create a replacement snapshot automatically.')
  }

  const snapshot = createSyncBootstrapSnapshot(input.db)
  if (snapshot.sourceDeviceId !== sourceDeviceId) {
    throw new Error('Bootstrap snapshot source identity changed unexpectedly.')
  }

  let encryptionKey: Buffer | undefined
  let encryptedPackage: Buffer | undefined
  let pairingSecret: Buffer | undefined
  let keyEnvelope: Buffer | undefined
  let transfer: Buffer | undefined
  try {
    encryptionKey = createSyncBootstrapEncryptionKey()
    encryptedPackage = encryptSyncBootstrapPackage(snapshot, encryptionKey)
    const encryptedPackageSha256 = createHash('sha256').update(encryptedPackage).digest('hex')
    pairingSecret = await getApprovedBootstrapPairingSecret(
      input.db, input.safeStorage, input.recipientDeviceId, input.platform
    )
    keyEnvelope = createSyncBootstrapKeyEnvelope(encryptionKey, pairingSecret, {
      snapshotId: snapshot.snapshotId,
      sourceDeviceId,
      recipientDeviceId: input.recipientDeviceId,
      sourceLastSequence: snapshot.sourceLastSequence,
      encryptedPackageSha256
    })
    transfer = createSyncBootstrapTransfer({
      context: {
        snapshotId: snapshot.snapshotId,
        sourceDeviceId,
        recipientDeviceId: input.recipientDeviceId,
        sourceLastSequence: snapshot.sourceLastSequence
      },
      encryptedPackage,
      keyEnvelope
    })
    const transferSha256 = getSyncBootstrapTransferDigest(transfer)
    recordSyncBootstrapExportManifest(input.db, {
      snapshotId: snapshot.snapshotId,
      sourceDeviceId,
      recipientDeviceId: input.recipientDeviceId,
      recipientCredentialId: recipientCredential.credential_id,
      sourceLastSequence: snapshot.sourceLastSequence,
      snapshotContentSha256: snapshot.contentSha256,
      encryptedPackageSha256,
      transferSha256,
      imported: {
        businessDays: snapshot.businessDays.length,
        transactions: snapshot.transactions.length,
        expenses: snapshot.expenses.length,
        payments: snapshot.payments.length,
        tombstones: snapshot.tombstones.length
      },
      createdAt: snapshot.createdAt
    })
    const file = await uploadGoogleDriveBootstrapPackage({
      accessToken,
      folderId: input.folderId,
      descriptor: {
        snapshotId: snapshot.snapshotId,
        sourceDeviceId,
        recipientDeviceId: input.recipientDeviceId,
        sourceLastSequence: snapshot.sourceLastSequence
      },
      encryptedPackage: transfer,
      fetcher: input.fetcher
    })

    markSyncBootstrapExportUploaded(input.db, snapshot.snapshotId, transferSha256)
    return {
      file,
      snapshotId: snapshot.snapshotId,
      imported: {
        businessDays: snapshot.businessDays.length,
        transactions: snapshot.transactions.length,
        expenses: snapshot.expenses.length,
        payments: snapshot.payments.length,
        tombstones: snapshot.tombstones.length
      }
    }
  } finally {
    encryptionKey?.fill(0)
    encryptedPackage?.fill(0)
    pairingSecret?.fill(0)
    keyEnvelope?.fill(0)
    transfer?.fill(0)
  }
}
