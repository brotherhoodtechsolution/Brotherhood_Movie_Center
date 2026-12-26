import type Database from 'better-sqlite3'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding.ts'
import {
  verifyGoogleDriveAccountDeviceAcknowledgementV2,
  type GoogleDriveAccountDeviceAcknowledgementV2
} from './sync-google-drive-account-acknowledgement-v2.ts'
import {
  downloadGoogleDriveAccountDeviceAcknowledgementV2,
  listGoogleDriveAccountDeviceAcknowledgementsV2,
  type GoogleDriveAccountAcknowledgementV2Reference
} from './sync-google-drive-account-acknowledgement-v2-transport.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const HASH = /^[a-f0-9]{64}$/

type Dependencies = {
  list: typeof listGoogleDriveAccountDeviceAcknowledgementsV2
  download: typeof downloadGoogleDriveAccountDeviceAcknowledgementV2
}

export interface VerifiedGoogleDriveAccountAcknowledgementV2 {
  acknowledgingDeviceId: string
  registrationGeneration: number
  credentialBindingId: string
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
    throw new Error('The saved cloud snapshot publication baseline is invalid. Signed acknowledgement verification is paused.')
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
    throw new Error('A signed acknowledgement exceeds the locally verified contiguous publication history. Retention remains paused.')
  }
}

/** Verifies signed v2 acknowledgements against the exact reconciled registry credentials. */
export async function verifyGoogleDriveAccountAcknowledgementsV2(input: {
  db: Database.Database
  accessToken: string
  workspaceId: string
  registrations: GoogleDriveAccountDeviceRegistration[]
  credentialBindings: Array<{
    registration: GoogleDriveAccountDeviceRegistration
    binding: GoogleDriveAccountDeviceCredentialBinding
  }>
  fetcher?: typeof fetch
  dependencies?: Partial<Dependencies>
}): Promise<VerifiedGoogleDriveAccountAcknowledgementV2[]> {
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const localId = readLocalDeviceId(input.db)
  const registrationByDevice = new Map(input.registrations.map(registration => [
    registration.deviceId, registration
  ]))
  const bindingByDevice = new Map(input.credentialBindings.map(item => [
    item.registration.deviceId, item.binding
  ]))
  if (!registrationByDevice.has(localId) || !bindingByDevice.has(localId)) {
    throw new Error('This computer is not present with a verified signing credential in the account registry. Signed acknowledgement verification is paused.')
  }

  const list = input.dependencies?.list ?? listGoogleDriveAccountDeviceAcknowledgementsV2
  const download = input.dependencies?.download ?? downloadGoogleDriveAccountDeviceAcknowledgementV2
  const references: GoogleDriveAccountAcknowledgementV2Reference[] = await list({
    accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher: input.fetcher
  })
  const latestByDevice = new Map<string, GoogleDriveAccountAcknowledgementV2Reference>()
  for (const reference of references) {
    if (reference.workspaceId !== input.workspaceId ||
        !UUID.test(reference.acknowledgingDeviceId) || !UUID.test(reference.originDeviceId) ||
        reference.acknowledgingDeviceId === reference.originDeviceId ||
        !DRIVE_ID.test(reference.fileId) ||
        !Number.isSafeInteger(reference.registrationGeneration) || reference.registrationGeneration < 1 ||
        !UUID.test(reference.credentialBindingId) || !HASH.test(reference.credentialFingerprintSha256) ||
        !HASH.test(reference.digest) ||
        !Number.isSafeInteger(reference.highestContiguousSequence) || reference.highestContiguousSequence < 1) {
      throw new Error('Google Drive signed acknowledgement listing contains an invalid reference. Verification is paused.')
    }
    const registration = registrationByDevice.get(reference.acknowledgingDeviceId)
    const binding = bindingByDevice.get(reference.acknowledgingDeviceId)
    const originRegistration = registrationByDevice.get(reference.originDeviceId)
    if (!registration || !binding || !originRegistration ||
        registration.registrationGeneration !== reference.registrationGeneration ||
        binding.bindingId !== reference.credentialBindingId ||
        binding.keyFingerprintSha256 !== reference.credentialFingerprintSha256) {
      throw new Error('A signed acknowledgement references a computer or credential outside the verified account registry. Verification is paused for recovery.')
    }
    if (reference.originDeviceId !== localId) continue
    if (reference.acknowledgingDeviceId === localId) {
      throw new Error('This computer cannot acknowledge its own journal. Verification is paused.')
    }
    const prior = latestByDevice.get(reference.acknowledgingDeviceId)
    if (!prior || reference.highestContiguousSequence > prior.highestContiguousSequence) {
      latestByDevice.set(reference.acknowledgingDeviceId, reference)
    }
  }

  const baseline = readSnapshotBaseline(input.db, input.workspaceId, localId)
  const verified: VerifiedGoogleDriveAccountAcknowledgementV2[] = []
  for (const reference of latestByDevice.values()) {
    const registration = registrationByDevice.get(reference.acknowledgingDeviceId)
    const binding = bindingByDevice.get(reference.acknowledgingDeviceId)
    if (!registration || !binding) throw new Error('Signed acknowledgement device credential disappeared from the verified registry.')
    const acknowledgement: GoogleDriveAccountDeviceAcknowledgementV2 = await download({
      accessToken: input.accessToken, reference, fetcher: input.fetcher
    })
    if (acknowledgement.protocolVersion !== 2 ||
        acknowledgement.workspaceId !== input.workspaceId ||
        acknowledgement.acknowledgingDeviceId !== reference.acknowledgingDeviceId ||
        acknowledgement.registrationGeneration !== reference.registrationGeneration ||
        acknowledgement.credentialBindingId !== reference.credentialBindingId ||
        acknowledgement.credentialFingerprintSha256 !== reference.credentialFingerprintSha256 ||
        acknowledgement.originDeviceId !== localId ||
        acknowledgement.highestContiguousSequence !== reference.highestContiguousSequence ||
        !verifyGoogleDriveAccountDeviceAcknowledgementV2({
          registration, credentialBinding: binding, acknowledgement
        })) {
      throw new Error('Downloaded signed account acknowledgement failed device-signature verification. Retention is paused for recovery.')
    }
    if (acknowledgement.highestContiguousSequence <= baseline) continue
    assertContiguousPublishedHistory(input.db, localId, baseline, acknowledgement.highestContiguousSequence)
    verified.push({
      acknowledgingDeviceId: acknowledgement.acknowledgingDeviceId,
      registrationGeneration: acknowledgement.registrationGeneration,
      credentialBindingId: acknowledgement.credentialBindingId,
      originDeviceId: acknowledgement.originDeviceId,
      highestContiguousSequence: acknowledgement.highestContiguousSequence,
      fileId: reference.fileId,
      digest: reference.digest
    })
  }
  return verified.sort((a, b) => a.acknowledgingDeviceId.localeCompare(b.acknowledgingDeviceId))
}
