import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { signLocalDeviceMessage } from './sync-device-key-storage.ts'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding.ts'
import {
  createGoogleDriveAccountDeviceAcknowledgementV2,
  type GoogleDriveAccountDeviceAcknowledgementV2
} from './sync-google-drive-account-acknowledgement-v2.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

function databaseTimestamp(value: string): string {
  const normalized = value.includes('T') ? value : value.replace(' ', 'T') + 'Z'
  const date = new Date(normalized)
  if (!Number.isFinite(date.getTime())) throw new Error('A durable account receive cursor has an invalid timestamp.')
  return date.toISOString()
}

/**
 * Creates signed acknowledgements for the local computer's durable receive
 * cursors. The registry and every signing credential must already have been
 * reconciled and verified by the caller.
 */
export async function buildLocalGoogleDriveAccountDeviceAcknowledgementsV2(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  workspaceId: string
  registrations: GoogleDriveAccountDeviceRegistration[]
  credentialBindings: Array<{
    registration: GoogleDriveAccountDeviceRegistration
    binding: GoogleDriveAccountDeviceCredentialBinding
  }>
  platform?: NodeJS.Platform
}): Promise<GoogleDriveAccountDeviceAcknowledgementV2[]> {
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const localRow = input.db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  const localDeviceId = localRow?.setting_value
  if (!localDeviceId || !UUID.test(localDeviceId)) {
    throw new Error('Local synchronization device identity is unavailable.')
  }

  const registrationByDevice = new Map(input.registrations.map(registration => [
    registration.deviceId, registration
  ]))
  const bindingByDevice = new Map(input.credentialBindings.map(item => [
    item.registration.deviceId, item.binding
  ]))
  const localRegistration = registrationByDevice.get(localDeviceId)
  const localBinding = bindingByDevice.get(localDeviceId)
  if (!localRegistration || !localBinding ||
      localRegistration.workspaceId !== input.workspaceId ||
      localRegistration.registrationGeneration !== 1) {
    throw new Error('This computer has no verified active signing credential in the account registry.')
  }

  const localState = input.db.prepare(
    'SELECT sync_status FROM sync_state WHERE device_id = ?'
  ).get(localDeviceId) as { sync_status: string } | undefined
  if (!localState || localState.sync_status !== 'idle') {
    throw new Error('Signed acknowledgements are paused while this computer has pending synchronization or recovery.')
  }

  const rows = input.db.prepare(`
    SELECT cursor.origin_device_id, cursor.last_applied_sequence, cursor.updated_at,
           state.last_server_sequence, state.sync_status, device.status
    FROM sync_cloud_receive_cursors AS cursor
    INNER JOIN sync_state AS state ON state.device_id = cursor.origin_device_id
    INNER JOIN devices AS device ON device.id = cursor.origin_device_id
    WHERE cursor.workspace_id = ?
    ORDER BY cursor.origin_device_id
  `).all(input.workspaceId) as Array<{
    origin_device_id: string
    last_applied_sequence: number
    updated_at: string
    last_server_sequence: number
    sync_status: string
    status: string
  }>

  const pendingConflict = input.db.prepare(`
    SELECT 1 AS present FROM sync_conflict_records
    WHERE origin_device_id = ? AND resolution_status = 'pending' LIMIT 1
  `)
  const acknowledgements: GoogleDriveAccountDeviceAcknowledgementV2[] = []
  for (const row of rows) {
    if (!UUID.test(row.origin_device_id) || row.origin_device_id === localDeviceId) continue
    const registration = registrationByDevice.get(row.origin_device_id)
    if (!registration || registration.workspaceId !== input.workspaceId ||
        registration.registrationGeneration !== 1) {
      throw new Error('A receive cursor belongs to an origin outside the verified account registry.')
    }
    if (row.status !== 'cloud' || row.sync_status !== 'idle') continue
    if (!Number.isSafeInteger(row.last_applied_sequence) || row.last_applied_sequence < 1 ||
        !Number.isSafeInteger(row.last_server_sequence) ||
        row.last_server_sequence !== row.last_applied_sequence) continue
    if (pendingConflict.get(row.origin_device_id)) continue

    const binding = bindingByDevice.get(localDeviceId)
    if (!binding) throw new Error('The local signed device credential is unavailable.')
    const cursorTime = databaseTimestamp(row.updated_at)
    const createdAt = new Date(Math.max(
      Date.parse(cursorTime),
      Date.parse(localRegistration.registeredAt)
    )).toISOString()
    const acknowledgement = await createGoogleDriveAccountDeviceAcknowledgementV2({
      registration: localRegistration,
      credentialBinding: localBinding,
      originDeviceId: row.origin_device_id,
      highestContiguousSequence: row.last_applied_sequence,
      createdAt,
      signMessage: message => signLocalDeviceMessage(
        input.db,
        input.safeStorage,
        input.storageDirectory,
        message,
        input.platform ?? process.platform,
        'BMC-ACCOUNT-ACKNOWLEDGEMENT-V2:'
      )
    })
    acknowledgements.push(acknowledgement)
  }
  return acknowledgements
}
