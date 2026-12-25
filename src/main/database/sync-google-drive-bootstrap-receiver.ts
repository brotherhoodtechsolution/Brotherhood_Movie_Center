import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { getApprovedBootstrapPairingSecret } from './sync-bootstrap-pairing-secret.ts'
import { openSyncBootstrapKeyEnvelope } from './sync-bootstrap-key-handoff.ts'
import { decryptSyncBootstrapPackage } from './sync-bootstrap-package.ts'
import { openSyncBootstrapTransfer } from './sync-bootstrap-transfer.ts'
import { getSyncBootstrapTransferDigest } from './sync-bootstrap-review-ledger.ts'
import { importSyncBootstrapSnapshot, type SyncBootstrapImportResult } from './sync-bootstrap.ts'
import { getGoogleDriveAccessToken } from './sync-google-drive-token-provider.ts'
import {
  downloadGoogleDriveBootstrapPackage,
  listGoogleDriveBootstrapPackages
} from './sync-google-drive-bootstrap-api.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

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
 * Imports exactly one authenticated bootstrap package addressed to this device.
 * The importer remains strict-empty and transactional; ordinary sync readiness
 * is not enabled here. The admin must review the imported counts separately.
 */
export async function importNextGoogleDriveBootstrapPackage(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  folderId: string
  sourceDeviceId: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<SyncBootstrapImportResult | null> {
  if (!UUID.test(input.sourceDeviceId)) throw new Error('Bootstrap source device identity is invalid.')
  const recipientDeviceId = localDeviceId(input.db)
  if (recipientDeviceId === input.sourceDeviceId) {
    throw new Error('A computer cannot receive its own bootstrap package.')
  }

  const peer = input.db.prepare('SELECT status FROM devices WHERE id = ?')
    .get(input.sourceDeviceId) as { status: string } | undefined
  const peerSync = input.db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?')
    .get(input.sourceDeviceId) as { sync_status: string } | undefined
  const credentials = input.db.prepare(`
    SELECT credential_id FROM device_credentials
    WHERE device_id = ? AND status = 'active'
    ORDER BY activated_at DESC, credential_id DESC
  `).all(input.sourceDeviceId) as { credential_id: string }[]
  const delivery = input.db.prepare(
    'SELECT bootstrap_status FROM sync_peer_delivery_state WHERE peer_device_id = ?'
  ).get(input.sourceDeviceId) as { bootstrap_status: string } | undefined
  if (!peer || peer.status !== 'active' || !peerSync || peerSync.sync_status !== 'idle' ||
      credentials.length !== 1 || !UUID.test(credentials[0].credential_id) ||
      !delivery || delivery.bootstrap_status !== 'pending') {
    throw new Error('Bootstrap source must be an active, approved peer with exactly one active signing credential and a pending initial bootstrap.')
  }
  const credential = credentials[0]

  const accessToken = await getGoogleDriveAccessToken(
    input.db, input.safeStorage, input.platform, input.fetcher
  )
  const fetcher = input.fetcher ?? fetch
  const files = await listGoogleDriveBootstrapPackages({
    accessToken,
    folderId: input.folderId,
    recipientDeviceId,
    sourceDeviceId: input.sourceDeviceId,
    fetcher
  })
  if (files.length === 0) return null
  if (files.length !== 1) {
    throw new Error('Multiple initial bootstrap packages are waiting for this peer. Resolve the duplicate packages before importing.')
  }

  const file = files[0]
  const downloaded = await downloadGoogleDriveBootstrapPackage({
    accessToken,
    file,
    expectedSourceDeviceId: input.sourceDeviceId,
    expectedRecipientDeviceId: recipientDeviceId,
    fetcher
  })
  let parts: ReturnType<typeof openSyncBootstrapTransfer> | undefined
  let pairingSecret: Buffer | undefined
  let snapshotKey: Buffer | undefined
  try {
    const transferSha256 = getSyncBootstrapTransferDigest(downloaded)
    parts = openSyncBootstrapTransfer(downloaded, {
      snapshotId: file.snapshotId,
      sourceDeviceId: input.sourceDeviceId,
      recipientDeviceId,
      sourceLastSequence: file.sourceLastSequence
    })
    pairingSecret = await getApprovedBootstrapPairingSecret(
      input.db, input.safeStorage, input.sourceDeviceId, input.platform
    )
    snapshotKey = openSyncBootstrapKeyEnvelope(
      parts.keyEnvelope,
      pairingSecret,
      {
        snapshotId: parts.snapshotId,
        sourceDeviceId: parts.sourceDeviceId,
        recipientDeviceId: parts.recipientDeviceId,
        sourceLastSequence: parts.sourceLastSequence,
        encryptedPackageSha256: parts.encryptedPackageSha256
      }
    )
    const snapshot = decryptSyncBootstrapPackage(parts.encryptedPackage, snapshotKey)
    if (snapshot.snapshotId !== parts.snapshotId ||
        snapshot.sourceDeviceId !== parts.sourceDeviceId ||
        snapshot.sourceLastSequence !== parts.sourceLastSequence) {
      throw new Error('Decrypted bootstrap snapshot does not match its authenticated transfer header.')
    }
    return importSyncBootstrapSnapshot(input.db, snapshot, {
      encryptedPackageSha256: parts.encryptedPackageSha256,
      transferSha256,
      sourceCredentialId: credential.credential_id
    })
  } finally {
    downloaded.fill(0)
    parts?.encryptedPackage.fill(0)
    parts?.keyEnvelope.fill(0)
    pairingSecret?.fill(0)
    snapshotKey?.fill(0)
  }
}
