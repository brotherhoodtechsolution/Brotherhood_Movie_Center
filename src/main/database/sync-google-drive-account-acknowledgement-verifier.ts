import type Database from 'better-sqlite3'
import {
  downloadGoogleDriveAccountDeviceAcknowledgement,
  listGoogleDriveAccountDeviceAcknowledgements,
  type GoogleDriveAccountAcknowledgementReference
} from './sync-google-drive-account-acknowledgement-transport.ts'
import type { GoogleDriveAccountDeviceAcknowledgement } from './sync-google-drive-account-acknowledgement.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/

type Dependencies = {
  list: typeof listGoogleDriveAccountDeviceAcknowledgements
  download: typeof downloadGoogleDriveAccountDeviceAcknowledgement
}

export interface VerifiedGoogleDriveAccountAcknowledgement {
  acknowledgingDeviceId: string
  originDeviceId: string
  highestContiguousSequence: number
  fileId: string
  digest: string
}

function readLocalDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) {
    throw new Error('Local synchronization device identity is unavailable.')
  }
  return row.setting_value
}

function readSnapshotBaseline(db: Database.Database, workspaceId: string, originDeviceId: string): number {
  const row = db.prepare(`
    SELECT last_sequence FROM sync_cloud_snapshot_source_baselines
    WHERE workspace_id = ? AND origin_device_id = ?
  `).get(workspaceId, originDeviceId) as { last_sequence: number } | undefined
  if (!row) return 0
  if (!Number.isSafeInteger(row.last_sequence) || row.last_sequence < 0) {
    throw new Error('The saved cloud snapshot publication baseline is invalid. Acknowledgement verification is paused.')
  }
  return row.last_sequence
}

function assertContiguousPublishedHistory(
  db: Database.Database,
  originDeviceId: string,
  baseline: number,
  acknowledgedSequence: number
): void {
  const row = db.prepare(`
    SELECT COUNT(*) AS count, MIN(device_sequence) AS minimum, MAX(device_sequence) AS maximum
    FROM sync_cloud_publications
    WHERE origin_device_id = ? AND device_sequence > ? AND device_sequence <= ?
  `).get(originDeviceId, baseline, acknowledgedSequence) as {
    count: number
    minimum: number | null
    maximum: number | null
  }
  const expectedCount = acknowledgedSequence - baseline
  if (!Number.isSafeInteger(row.count) || row.count !== expectedCount ||
      row.minimum !== baseline + 1 || row.maximum !== acknowledgedSequence) {
    throw new Error('A Google Drive acknowledgement exceeds the locally verified contiguous publication history. Retention is paused.')
  }
}

/**
 * Verifies the latest acknowledgement from each registered computer for this
 * installation's own journal. Acknowledgements never authorize deletion here:
 * they are accepted only when every sequence after the immutable snapshot
 * baseline is present in the local, post-upload-verified publication ledger.
 */
export async function verifyGoogleDriveAccountAcknowledgements(input: {
  db: Database.Database
  accessToken: string
  workspaceId: string
  registeredDeviceIds: ReadonlySet<string>
  fetcher?: typeof fetch
  dependencies?: Partial<Dependencies>
}): Promise<VerifiedGoogleDriveAccountAcknowledgement[]> {
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const localId = readLocalDeviceId(input.db)
  if (!input.registeredDeviceIds.has(localId)) {
    throw new Error('This computer is not present in the verified account device registry. Acknowledgement verification is paused.')
  }

  const fetcher = input.fetcher ?? fetch
  const list = input.dependencies?.list ?? listGoogleDriveAccountDeviceAcknowledgements
  const download = input.dependencies?.download ?? downloadGoogleDriveAccountDeviceAcknowledgement
  const references: GoogleDriveAccountAcknowledgementReference[] = await list({
    accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher
  })
  const latestByDevice = new Map<string, GoogleDriveAccountAcknowledgementReference>()
  for (const reference of references) {
    if (reference.workspaceId !== input.workspaceId ||
        !UUID.test(reference.acknowledgingDeviceId) ||
        !UUID.test(reference.originDeviceId) ||
        reference.acknowledgingDeviceId === reference.originDeviceId ||
        !DRIVE_ID.test(reference.fileId) ||
        !/^[a-f0-9]{64}$/.test(reference.digest) ||
        !Number.isSafeInteger(reference.highestContiguousSequence) ||
        reference.highestContiguousSequence < 1) {
      throw new Error('Google Drive acknowledgement listing contains an invalid reference. Retention is paused.')
    }
    if (!input.registeredDeviceIds.has(reference.acknowledgingDeviceId) ||
        !input.registeredDeviceIds.has(reference.originDeviceId)) {
      throw new Error('An acknowledgement references a computer outside the verified account registry. Retention is paused for account recovery.')
    }
    if (reference.originDeviceId !== localId) continue
    if (reference.acknowledgingDeviceId === localId) {
      throw new Error('This computer cannot acknowledge its own journal. Retention is paused.')
    }
    const prior = latestByDevice.get(reference.acknowledgingDeviceId)
    if (!prior || reference.highestContiguousSequence > prior.highestContiguousSequence) {
      latestByDevice.set(reference.acknowledgingDeviceId, reference)
    }
  }

  const baseline = readSnapshotBaseline(input.db, input.workspaceId, localId)
  const verified: VerifiedGoogleDriveAccountAcknowledgement[] = []
  for (const reference of latestByDevice.values()) {
    const acknowledgement: GoogleDriveAccountDeviceAcknowledgement = await download({
      accessToken: input.accessToken, reference, fetcher
    })
    if (acknowledgement.protocolVersion !== 1 ||
        acknowledgement.workspaceId !== input.workspaceId ||
        acknowledgement.acknowledgingDeviceId !== reference.acknowledgingDeviceId ||
        acknowledgement.originDeviceId !== localId ||
        acknowledgement.highestContiguousSequence !== reference.highestContiguousSequence ||
        !Number.isFinite(Date.parse(acknowledgement.createdAt))) {
      throw new Error('Downloaded account acknowledgement does not match its registered device or journal origin. Retention is paused.')
    }
    if (acknowledgement.highestContiguousSequence <= baseline) continue
    assertContiguousPublishedHistory(
      input.db, localId, baseline, acknowledgement.highestContiguousSequence
    )
    verified.push({
      acknowledgingDeviceId: acknowledgement.acknowledgingDeviceId,
      originDeviceId: acknowledgement.originDeviceId,
      highestContiguousSequence: acknowledgement.highestContiguousSequence,
      fileId: reference.fileId,
      digest: reference.digest
    })
  }
  return verified.sort((a, b) => a.acknowledgingDeviceId.localeCompare(b.acknowledgingDeviceId))
}
