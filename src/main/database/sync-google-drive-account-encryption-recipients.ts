import type Database from 'better-sqlite3'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding.ts'
import type { GoogleDriveAccountDeviceEncryptionKeyBinding } from './sync-google-drive-account-device-encryption-key-binding.ts'
import {
  listGoogleDriveAccountDeviceRegistrations,
  downloadGoogleDriveAccountDeviceRegistration,
  type GoogleDriveAccountDeviceRegistrationReference
} from './sync-google-drive-account-device-registration-transport.ts'
import {
  listGoogleDriveAccountDeviceCredentialBindings,
  downloadGoogleDriveAccountDeviceCredentialBinding,
  type GoogleDriveAccountDeviceCredentialBindingReference
} from './sync-google-drive-account-device-credential-binding-transport.ts'
import {
  listGoogleDriveAccountDeviceEncryptionKeyBindings,
  downloadGoogleDriveAccountDeviceEncryptionKeyBinding,
  type GoogleDriveAccountDeviceEncryptionKeyBindingReference
} from './sync-google-drive-account-device-encryption-key-binding-transport.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface GoogleDriveAccountEncryptionRecipient {
  registration: GoogleDriveAccountDeviceRegistration
  signingBinding: GoogleDriveAccountDeviceCredentialBinding
  encryptionBinding: GoogleDriveAccountDeviceEncryptionKeyBinding
  deviceId: string
  deviceName: string
  registrationGeneration: number
  encryptionPublicKeyDerBase64: string
  encryptionKeyFingerprintSha256: string
  signingKeyFingerprintSha256: string
}

type RegistrationList = (input: { accessToken: string; workspaceId: string; fetcher?: typeof fetch }) => Promise<GoogleDriveAccountDeviceRegistrationReference[]>
type RegistrationDownload = (input: { accessToken: string; reference: GoogleDriveAccountDeviceRegistrationReference; fetcher?: typeof fetch }) => Promise<GoogleDriveAccountDeviceRegistration>
type CredentialList = (input: { accessToken: string; workspaceId: string; fetcher?: typeof fetch }) => Promise<GoogleDriveAccountDeviceCredentialBindingReference[]>
type CredentialDownload = (input: { accessToken: string; reference: GoogleDriveAccountDeviceCredentialBindingReference; registration: GoogleDriveAccountDeviceRegistration; fetcher?: typeof fetch }) => Promise<GoogleDriveAccountDeviceCredentialBinding>
type EncryptionList = (input: { accessToken: string; workspaceId: string; fetcher?: typeof fetch }) => Promise<GoogleDriveAccountDeviceEncryptionKeyBindingReference[]>
type EncryptionDownload = (input: { accessToken: string; reference: GoogleDriveAccountDeviceEncryptionKeyBindingReference; registration: GoogleDriveAccountDeviceRegistration; signingBinding: GoogleDriveAccountDeviceCredentialBinding; fetcher?: typeof fetch }) => Promise<GoogleDriveAccountDeviceEncryptionKeyBinding>

function key(deviceId: string, generation: number): string {
  return deviceId + ':' + generation
}

/**
 * Resolves every active account device to its registration-bound Ed25519
 * identity and X25519 encryption key. Missing or unrecognized active devices
 * block account delivery; no partial-recipient fanout is permitted.
 */
export async function discoverGoogleDriveAccountEncryptionRecipients(input: {
  db: Database.Database
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
  dependencies?: {
    listRegistrations?: RegistrationList
    downloadRegistration?: RegistrationDownload
    listCredentialBindings?: CredentialList
    downloadCredentialBinding?: CredentialDownload
    listEncryptionBindings?: EncryptionList
    downloadEncryptionBinding?: EncryptionDownload
  }
}): Promise<GoogleDriveAccountEncryptionRecipient[]> {
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const local = input.db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!local?.setting_value || !UUID.test(local.setting_value)) {
    throw new Error('Local synchronization device identity is unavailable.')
  }
  const rows = input.db.prepare(`
    SELECT device_id, registration_generation, status
    FROM sync_cloud_account_device_registrations
    WHERE workspace_id = ?
    ORDER BY device_id, registration_generation
  `).all(input.workspaceId) as Array<{ device_id: string; registration_generation: number; status: string }>
  if (rows.length === 0) throw new Error('Account device registry is empty. Encryption recipients cannot be determined.')
  const registry = new Map<string, { status: string }>()
  for (const row of rows) {
    if (!UUID.test(row.device_id) || !Number.isSafeInteger(row.registration_generation) || row.registration_generation < 1 ||
        !['active', 'retired', 'recovery-required'].includes(row.status)) {
      throw new Error('Account device registry contains an invalid registration. Account delivery is paused.')
    }
    const identity = key(row.device_id, row.registration_generation)
    if (registry.has(identity)) throw new Error('Account device registry contains duplicate registration identities.')
    registry.set(identity, { status: row.status })
  }
  const fetcher = input.fetcher
  const [registrationRefs, credentialRefs, encryptionRefs] = await Promise.all([
    (input.dependencies?.listRegistrations ?? listGoogleDriveAccountDeviceRegistrations)({
      accessToken: input.accessToken, workspaceId: input.workspaceId, ...(fetcher ? { fetcher } : {})
    }),
    (input.dependencies?.listCredentialBindings ?? listGoogleDriveAccountDeviceCredentialBindings)({
      accessToken: input.accessToken, workspaceId: input.workspaceId, ...(fetcher ? { fetcher } : {})
    }),
    (input.dependencies?.listEncryptionBindings ?? listGoogleDriveAccountDeviceEncryptionKeyBindings)({
      accessToken: input.accessToken, workspaceId: input.workspaceId, ...(fetcher ? { fetcher } : {})
    })
  ])
  const registrationMap = new Map(registrationRefs.map(ref => [key(ref.deviceId, ref.registrationGeneration), ref]))
  const credentialMap = new Map(credentialRefs.map(ref => [key(ref.deviceId, ref.registrationGeneration), ref]))
  const encryptionMap = new Map(encryptionRefs.map(ref => [key(ref.deviceId, ref.registrationGeneration), ref]))
  if (registrationMap.size !== registry.size || [...registrationMap.keys()].some(identity => !registry.has(identity))) {
    throw new Error('Google Drive device registrations do not match the reconciled local registry. Account delivery is paused.')
  }
  const activeRows = rows.filter(row => row.status === 'active')
  if (!activeRows.some(row => row.device_id === local.setting_value)) {
    throw new Error('This computer is not an active account device. Account delivery is blocked.')
  }
  const recipients: GoogleDriveAccountEncryptionRecipient[] = []
  for (const row of activeRows) {
    const identity = key(row.device_id, row.registration_generation)
    const registrationRef = registrationMap.get(identity)
    const credentialRef = credentialMap.get(identity)
    const encryptionRef = encryptionMap.get(identity)
    if (!registrationRef || !credentialRef || !encryptionRef) {
      throw new Error('An active account device has not published all required signed encryption credentials. Account delivery is paused.')
    }
    const registration = await (input.dependencies?.downloadRegistration ?? downloadGoogleDriveAccountDeviceRegistration)({
      accessToken: input.accessToken, reference: registrationRef, ...(fetcher ? { fetcher } : {})
    })
    const signingBinding = await (input.dependencies?.downloadCredentialBinding ?? downloadGoogleDriveAccountDeviceCredentialBinding)({
      accessToken: input.accessToken, reference: credentialRef, registration, ...(fetcher ? { fetcher } : {})
    })
    const encryptionBinding = await (input.dependencies?.downloadEncryptionBinding ?? downloadGoogleDriveAccountDeviceEncryptionKeyBinding)({
      accessToken: input.accessToken, reference: encryptionRef, registration, signingBinding, ...(fetcher ? { fetcher } : {})
    })
    if (registration.deviceId !== row.device_id || registration.registrationGeneration !== row.registration_generation ||
        encryptionBinding.deviceId !== row.device_id || encryptionBinding.registrationGeneration !== row.registration_generation) {
      throw new Error('A downloaded encryption recipient does not match the reconciled device identity.')
    }
    if (row.device_id !== local.setting_value) {
      recipients.push({
        registration,
        signingBinding,
        encryptionBinding,
        deviceId: row.device_id,
        deviceName: registration.deviceName,
        registrationGeneration: row.registration_generation,
        encryptionPublicKeyDerBase64: encryptionBinding.encryptionPublicKeyDerBase64,
        encryptionKeyFingerprintSha256: encryptionBinding.encryptionKeyFingerprintSha256,
        signingKeyFingerprintSha256: signingBinding.keyFingerprintSha256
      })
    }
  }
  return recipients.sort((a, b) => a.deviceId.localeCompare(b.deviceId))
}