import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { signLocalDeviceMessage } from './sync-device-key-storage.ts'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding.ts'
import {
  verifyGoogleDriveAccountDeviceRetirementFinalization,
  type GoogleDriveAccountDeviceRetirementFinalization
} from './sync-google-drive-account-device-retirement-finalization.ts'
import {
  createGoogleDriveAccountDeviceRetirementAcknowledgement,
  type GoogleDriveAccountDeviceRetirementAcknowledgement
} from './sync-google-drive-account-device-retirement-acknowledgement.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('Retirement finalization contains an unsupported value.')
}

function readLocalDeviceId(db: Database.Database): string {
  const row = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'")
    .get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) {
    throw new Error('Local synchronization device identity is unavailable.')
  }
  return row.setting_value
}

/**
 * Creates a signed retirement receipt only after this computer has durably
 * applied exactly the retired origin's declared final sequence. The caller
 * must first verify the complete account registry and finalization record.
 */
export async function createLocalGoogleDriveAccountDeviceRetirementAcknowledgement(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  workspaceId: string
  activeDeviceIds: ReadonlySet<string>
  acknowledgingRegistration: GoogleDriveAccountDeviceRegistration
  acknowledgingCredentialBinding: GoogleDriveAccountDeviceCredentialBinding
  retiredRegistration: GoogleDriveAccountDeviceRegistration
  retiredCredentialBinding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
  platform?: NodeJS.Platform
  now?: () => Date
}): Promise<GoogleDriveAccountDeviceRetirementAcknowledgement> {
  if (!UUID.test(input.workspaceId) ||
      input.acknowledgingRegistration.workspaceId !== input.workspaceId ||
      input.retiredRegistration.workspaceId !== input.workspaceId ||
      input.finalization.workspaceId !== input.workspaceId ||
      input.finalization.deviceId !== input.retiredRegistration.deviceId ||
      input.finalization.registrationGeneration !== input.retiredRegistration.registrationGeneration ||
      input.finalization.finalSequence < 0 ||
      !verifyGoogleDriveAccountDeviceRetirementFinalization({
        registration: input.retiredRegistration,
        credentialBinding: input.retiredCredentialBinding,
        finalization: input.finalization
      })) {
    throw new Error('Cannot acknowledge an invalid or unrelated retirement finalization.')
  }

  const localDeviceId = readLocalDeviceId(input.db)
  if (!input.activeDeviceIds.has(localDeviceId) ||
      localDeviceId !== input.acknowledgingRegistration.deviceId ||
      localDeviceId === input.retiredRegistration.deviceId) {
    throw new Error('Only another registered computer can acknowledge this retirement.')
  }
  const localDevice = input.db.prepare('SELECT status FROM devices WHERE id = ?')
    .get(localDeviceId) as { status: string } | undefined
  const localState = input.db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?')
    .get(localDeviceId) as { sync_status: string } | undefined
  if (!localDevice || localDevice.status !== 'active' ||
      !localState || localState.sync_status !== 'idle') {
    throw new Error('Retirement acknowledgement is paused until this computer is active and fully synchronized.')
  }

  const cursor = input.db.prepare(
    'SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?'
  ).get(input.workspaceId, input.retiredRegistration.deviceId) as {
    last_applied_sequence: number
  } | undefined
  const originState = input.db.prepare(
    'SELECT last_server_sequence, sync_status FROM sync_state WHERE device_id = ?'
  ).get(input.retiredRegistration.deviceId) as {
    last_server_sequence: number
    sync_status: string
  } | undefined
  const originDevice = input.db.prepare('SELECT status FROM devices WHERE id = ?')
    .get(input.retiredRegistration.deviceId) as { status: string } | undefined
  if (!cursor || !originState || !originDevice || originDevice.status !== 'cloud' ||
      !Number.isSafeInteger(cursor.last_applied_sequence) ||
      cursor.last_applied_sequence !== input.finalization.finalSequence ||
      originState.last_server_sequence !== input.finalization.finalSequence ||
      originState.sync_status !== 'idle') {
    throw new Error('This computer has not applied exactly the retired computer’s final journal sequence. Retirement acknowledgement is blocked.')
  }

  const unresolvedInbox = input.db.prepare(
    "SELECT 1 AS present FROM sync_inbox WHERE origin_device_id = ? AND apply_status <> 'applied' LIMIT 1"
  ).get(input.retiredRegistration.deviceId)
  if (unresolvedInbox) {
    throw new Error('Retirement acknowledgement is blocked by unapplied or conflicted journal entries.')
  }
  const unresolvedConflict = input.db.prepare(
    "SELECT 1 AS present FROM sync_conflict_records WHERE origin_device_id = ? AND resolution_status = 'pending' LIMIT 1"
  ).get(input.retiredRegistration.deviceId)
  if (unresolvedConflict) {
    throw new Error('Retirement acknowledgement is blocked by an unresolved synchronization conflict.')
  }

  const createdAt = (input.now?.() ?? new Date()).toISOString()
  const finalizationDigest = createHash('sha256')
    .update(canonical(input.finalization), 'utf8').digest('hex')
  return createGoogleDriveAccountDeviceRetirementAcknowledgement({
    acknowledgingRegistration: input.acknowledgingRegistration,
    credentialBinding: input.acknowledgingCredentialBinding,
    retiredDeviceId: input.retiredRegistration.deviceId,
    retiredRegistrationGeneration: input.retiredRegistration.registrationGeneration,
    finalizationId: input.finalization.finalizationId,
    finalizationDigest,
    finalSequence: input.finalization.finalSequence,
    createdAt,
    signMessage: message => signLocalDeviceMessage(
      input.db,
      input.safeStorage,
      input.storageDirectory,
      message,
      input.platform ?? process.platform,
      'BMC-ACCOUNT-DEVICE-RETIREMENT-ACKNOWLEDGEMENT-V1:'
    )
  })
}
