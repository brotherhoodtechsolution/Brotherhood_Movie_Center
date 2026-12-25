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
  getSyncBootstrapTransferDigest,
  recordSyncBootstrapExportManifest
} from './sync-bootstrap-review-ledger.ts'
import { getGoogleDriveAccessToken } from './sync-google-drive-token-provider.ts'
import {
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
 * durable export manifest is committed only after Drive confirms the complete
 * object. The peer remains pending until its signed review receipt is verified.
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
  const sourceCredentials = input.db.prepare(`
    SELECT credential_id FROM device_credentials
    WHERE device_id = ? AND status = 'active'
    ORDER BY activated_at DESC, credential_id DESC
  `).all(sourceDeviceId) as { credential_id: string }[]
  if (sourceCredentials.length !== 1) {
    throw new Error('The source signing credential is missing or ambiguous; recovery review is required.')
  }
  const sourceCredentialId = sourceCredentials[0].credential_id
  if (!UUID.test(input.recipientDeviceId) || input.recipientDeviceId === sourceDeviceId) {
    throw new Error('Bootstrap recipient identity is invalid.')
  }
  const peer = input.db.prepare('SELECT status FROM devices WHERE id = ?')
    .get(input.recipientDeviceId) as { status: string } | undefined
  const peerSync = input.db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?')
    .get(input.recipientDeviceId) as { sync_status: string } | undefined
  const recipientCredential = input.db.prepare(`
    SELECT credential_id FROM device_credentials
    WHERE device_id = ? AND status = 'active'
    ORDER BY activated_at DESC, credential_id DESC LIMIT 1
  `).get(input.recipientDeviceId) as { credential_id: string } | undefined
  const delivery = input.db.prepare(
    'SELECT bootstrap_status FROM sync_peer_delivery_state WHERE peer_device_id = ?'
  ).get(input.recipientDeviceId) as { bootstrap_status: string } | undefined
  if (!peer || peer.status !== 'active' || !peerSync || peerSync.sync_status !== 'idle' ||
      !recipientCredential || !delivery || delivery.bootstrap_status !== 'pending') {
    throw new Error('Bootstrap recipient must be an active, approved peer awaiting its initial bootstrap.')
  }
  const unfinishedExport = input.db.prepare(`
    SELECT snapshot_id FROM sync_bootstrap_exports
    WHERE recipient_device_id = ? AND status IN ('uploaded', 'accepted')
      AND finalized_at IS NULL
    LIMIT 1
  `).get(input.recipientDeviceId)
  if (unfinishedExport) {
    throw new Error('This peer already has an unfinished bootstrap export. Continue its finalization before creating another snapshot.')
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
      sourceCredentialId,
      recipientDeviceId: input.recipientDeviceId,
      sourceLastSequence: snapshot.sourceLastSequence,
      encryptedPackageSha256
    })
    transfer = createSyncBootstrapTransfer({
      context: {
        snapshotId: snapshot.snapshotId,
        sourceDeviceId,
        sourceCredentialId,
        recipientDeviceId: input.recipientDeviceId,
        sourceLastSequence: snapshot.sourceLastSequence
      },
      encryptedPackage,
      keyEnvelope
    })
    const transferSha256 = getSyncBootstrapTransferDigest(transfer)
    const accessToken = await getGoogleDriveAccessToken(
      input.db, input.safeStorage, input.platform, input.fetcher
    )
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

    recordSyncBootstrapExportManifest(input.db, {
      snapshotId: snapshot.snapshotId,
      sourceDeviceId,
      recipientDeviceId: input.recipientDeviceId,
      sourceCredentialId,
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
