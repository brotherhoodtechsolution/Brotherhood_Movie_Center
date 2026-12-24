import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { signLocalDeviceMessage } from './sync-device-key-storage.ts'
import { getLanPeerTransportKeys } from './sync-lan-key-storage.ts'
import { createLanSyncFrame } from './sync-lan-protocol.ts'
import {
  claimNextSyncDelivery,
  acknowledgeSyncDelivery,
  failSyncDelivery,
  deferSyncDeliveryUntilAcknowledgement
} from './sync-delivery.ts'
import {
  listGoogleDriveSyncPackages,
  downloadGoogleDriveSyncPackage,
  deleteGoogleDriveSyncPackage,
  uploadGoogleDriveSyncPackage,
  type GoogleDriveSyncPackageMetadata
} from './sync-google-drive-api.ts'
import { getGoogleDriveAccessToken } from './sync-google-drive-token-provider.ts'
import { createDatabaseGoogleDriveIncomingPackageProcessor } from './sync-google-drive-incoming-processor.ts'
import {
  createDatabaseGoogleDriveSyncAcknowledgementPackage,
  verifyDatabaseGoogleDriveSyncAcknowledgementPackage
} from './sync-google-drive-acknowledgement.ts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_INCOMING_PER_CYCLE = 10
const MAX_LIST_PAGES_PER_CYCLE = 10
const WAIT_FOR_ACK_RETRY_MS = 60_000

export type GoogleDriveDeliveryResult =
  | { status: 'idle'; peerDeviceId: string; incomingProcessed: number }
  | { status: 'uploaded'; peerDeviceId: string; changeId: string; incomingProcessed: number }
  | { status: 'acknowledged'; peerDeviceId: string; changeId: string; acknowledgement: 'applied' | 'duplicate' | 'conflict'; incomingProcessed: number }
  | { status: 'failed'; peerDeviceId: string; changeId: string | null; error: string; incomingProcessed: number }

function readFolderId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_sync_folder_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value) throw new Error('Choose and connect a Google Drive synchronization folder first.')
  return row.setting_value
}

function readLocalDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID_PATTERN.test(row.setting_value)) {
    throw new Error('Local synchronization device identity is unavailable.')
  }
  return row.setting_value
}

async function processIncomingChangePackages(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  platform: NodeJS.Platform
  accessToken: string
  folderId: string
  localDeviceId: string
  peerDeviceId: string
  files: GoogleDriveSyncPackageMetadata[]
  fetcher: typeof fetch
}): Promise<number> {
  const processor = createDatabaseGoogleDriveIncomingPackageProcessor(
    input.db, input.safeStorage, input.storageDirectory, input.platform
  )
  const changes = input.files
    .filter((file) => file.packageType === 'change' && file.senderDeviceId === input.peerDeviceId &&
      file.recipientDeviceId === input.localDeviceId)
    .sort((a, b) => a.sequence - b.sequence)
    .slice(0, MAX_INCOMING_PER_CYCLE)

  let processed = 0
  for (const file of changes) {
    let bytes: Buffer | undefined
    try {
      bytes = await downloadGoogleDriveSyncPackage({
        accessToken: input.accessToken,
        file,
        expectedRecipientDeviceId: input.localDeviceId,
        fetcher: input.fetcher
      })
      const result = await processor(file, bytes)
      const receipt = await createDatabaseGoogleDriveSyncAcknowledgementPackage({
        db: input.db,
        safeStorage: input.safeStorage,
        storageDirectory: input.storageDirectory,
        peerDeviceId: input.peerDeviceId,
        changeId: file.changeId,
        changeSequence: file.sequence,
        status: result.status,
        platform: input.platform
      })
      try {
        await uploadGoogleDriveSyncPackage({
          accessToken: input.accessToken,
          folderId: input.folderId,
          descriptor: {
            senderDeviceId: receipt.senderDeviceId,
            recipientDeviceId: receipt.recipientDeviceId,
            changeId: receipt.changeId,
            sequence: receipt.sequence,
            packageType: 'ack'
          },
          encryptedPackage: receipt.encryptedPackage,
          fetcher: input.fetcher
        })
      } finally {
        receipt.encryptedPackage.fill(0)
      }
      await deleteGoogleDriveSyncPackage({
        accessToken: input.accessToken,
        file,
        expectedRecipientDeviceId: input.localDeviceId,
        fetcher: input.fetcher
      })
      processed += 1
    } finally {
      bytes?.fill(0)
    }
  }
  return processed
}

/**
 * Processes inbound peer packages, verifies a receipt for the currently leased
 * outbound event, or uploads that event and schedules a later receipt poll.
 * Drive upload alone never marks a delivery acknowledged.
 */
export async function deliverNextGoogleDriveSyncChange(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  peerDeviceId: string,
  platform: NodeJS.Platform = process.platform,
  fetcher: typeof fetch = fetch
): Promise<GoogleDriveDeliveryResult> {
  if (typeof peerDeviceId !== 'string' || !UUID_PATTERN.test(peerDeviceId)) {
    throw new Error('Google Drive peer device identity is invalid.')
  }
  const localDeviceId = readLocalDeviceId(db)
  if (localDeviceId === peerDeviceId) throw new Error('Google Drive cannot synchronize a device with itself.')

  let change: ReturnType<typeof claimNextSyncDelivery> = null
  let claimError: string | null = null
  try {
    change = claimNextSyncDelivery(db, peerDeviceId)
  } catch (error) {
    claimError = error instanceof Error ? error.message : 'Peer delivery is currently paused.'
  }
  let incomingProcessed = 0
  if (!change) {
    // No outbound event is currently due; still accept inbound changes.
  }

  try {
    const accessToken = await getGoogleDriveAccessToken(db, safeStorage, platform, fetcher)
    const folderId = readFolderId(db)
    const listedFiles: GoogleDriveSyncPackageMetadata[] = []
    let pageToken: string | undefined
    for (let pageNumber = 0; pageNumber < MAX_LIST_PAGES_PER_CYCLE; pageNumber += 1) {
      const page = await listGoogleDriveSyncPackages({
        accessToken,
        folderId,
        recipientDeviceId: localDeviceId,
        senderDeviceId: peerDeviceId,
        ...(pageToken ? { pageToken } : {}),
        fetcher
      })
      listedFiles.push(...page.files)
      if (!page.nextPageToken) break
      pageToken = page.nextPageToken
    }

    incomingProcessed = await processIncomingChangePackages({
      db, safeStorage, storageDirectory, platform, accessToken, folderId,
      localDeviceId, peerDeviceId, files: listedFiles, fetcher
    })

    // Remove old acknowledgement packages whose durable sender-side receipt
    // was already committed. This also retries cleanup after transient Drive errors.
    const staleAcknowledgements = listedFiles.filter((file) =>
      file.packageType === 'ack' &&
      file.senderDeviceId === peerDeviceId &&
      file.recipientDeviceId === localDeviceId
    )
    for (const file of staleAcknowledgements) {
      const stored = db.prepare(
        'SELECT delivery_status FROM sync_deliveries WHERE peer_device_id = ? AND change_id = ?'
      ).get(peerDeviceId, file.changeId) as { delivery_status: string } | undefined
      if (stored?.delivery_status === 'acknowledged') {
        try {
          await deleteGoogleDriveSyncPackage({
            accessToken, file, expectedRecipientDeviceId: localDeviceId, fetcher
          })
        } catch {
          // Leave the receipt for a later cleanup pass; the durable ack is already recorded.
        }
      }
    }

    if (!change) {
      return claimError
        ? { status: 'failed', peerDeviceId, changeId: null, error: claimError, incomingProcessed }
        : { status: 'idle', peerDeviceId, incomingProcessed }
    }

    const receiptFile = listedFiles.find((file) =>
      file.packageType === 'ack' &&
      file.senderDeviceId === peerDeviceId &&
      file.recipientDeviceId === localDeviceId &&
      file.changeId === change.changeId &&
      file.sequence === change.deviceSequence
    )
    if (receiptFile) {
      let receiptBytes: Buffer | undefined
      try {
        receiptBytes = await downloadGoogleDriveSyncPackage({
          accessToken, file: receiptFile,
          expectedRecipientDeviceId: localDeviceId, fetcher
        })
        const receipt = await verifyDatabaseGoogleDriveSyncAcknowledgementPackage({
          db, safeStorage, storageDirectory,
          metadata: receiptFile,
          encryptedPackage: receiptBytes,
          peerDeviceId,
          expectedChangeId: change.changeId,
          expectedChangeSequence: change.deviceSequence,
          platform
        })
        acknowledgeSyncDelivery(db, peerDeviceId, change.changeId)
        try {
          await deleteGoogleDriveSyncPackage({
            accessToken,
            file: receiptFile,
            expectedRecipientDeviceId: localDeviceId,
            fetcher
          })
        } catch {
          // The receipt is durable locally; a later pass retries package cleanup.
        }
        if (receipt.status === 'conflict') {
          db.prepare("UPDATE sync_state SET sync_status = 'conflict' WHERE device_id = ?")
            .run(peerDeviceId)
        }
        return {
          status: 'acknowledged',
          peerDeviceId,
          changeId: change.changeId,
          acknowledgement: receipt.status,
          incomingProcessed
        }
      } finally {
        receiptBytes?.fill(0)
      }
    }

    let keys: Awaited<ReturnType<typeof getLanPeerTransportKeys>> | undefined
    let payload: Buffer | undefined
    try {
      keys = await getLanPeerTransportKeys(
        db, safeStorage, storageDirectory, peerDeviceId, platform
      )
      payload = Buffer.from(JSON.stringify(change), 'utf8')
      const frame = await createLanSyncFrame(
        payload,
        keys.outgoingKey,
        localDeviceId,
        peerDeviceId,
        change.deviceSequence,
        (message) => signLocalDeviceMessage(
          db, safeStorage, storageDirectory, message, platform
        )
      )
      const encryptedPackage = Buffer.from(JSON.stringify(frame), 'utf8')
      try {
        await uploadGoogleDriveSyncPackage({
          accessToken,
          folderId,
          descriptor: {
            senderDeviceId: localDeviceId,
            recipientDeviceId: peerDeviceId,
            changeId: change.changeId,
            sequence: change.deviceSequence,
            packageType: 'change'
          },
          encryptedPackage,
          fetcher
        })
      } finally {
        encryptedPackage.fill(0)
      }
    } finally {
      keys?.outgoingKey.fill(0)
      keys?.incomingKey.fill(0)
      payload?.fill(0)
    }

    deferSyncDeliveryUntilAcknowledgement(
      db, peerDeviceId, change.changeId, WAIT_FOR_ACK_RETRY_MS
    )
    return { status: 'uploaded', peerDeviceId, changeId: change.changeId, incomingProcessed }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown Google Drive synchronization failure.'
    if (change) {
      try { failSyncDelivery(db, peerDeviceId, change.changeId, message) } catch { /* preserve original failure */ }
      return { status: 'failed', peerDeviceId, changeId: change.changeId, error: message, incomingProcessed }
    }
    throw error
  }
}
