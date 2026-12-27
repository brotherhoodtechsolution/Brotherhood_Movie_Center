import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import {
  ensureLocalDeviceSigningKey,
  signLocalDeviceMessage
} from './sync-device-key-storage.ts'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import {
  createGoogleDriveAccountDeviceCredentialBinding
} from './sync-google-drive-account-device-credential-binding.ts'
import {
  publishGoogleDriveAccountDeviceCredentialBinding
} from './sync-google-drive-account-device-credential-binding-transport.ts'

/**
 * Publishes this installation's own immutable signing-key binding.
 * The registration timestamp is reused as the binding timestamp so a retry
 * recreates the exact same signed body and deterministic Ed25519 signature.
 */
export async function publishLocalGoogleDriveAccountDeviceCredentialBinding(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  recoveryDirectory?: string
  accessToken: string
  registration: GoogleDriveAccountDeviceRegistration
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<void> {
  const platform = input.platform ?? process.platform
  const localKey = await ensureLocalDeviceSigningKey(
    input.db,
    input.safeStorage,
    input.storageDirectory,
    platform,
    input.recoveryDirectory
  )
  if (localKey.deviceId !== input.registration.deviceId) {
    throw new Error('This computer signing key does not match its account device registration.')
  }
  const binding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration: input.registration,
    publicKeyDerBase64: localKey.publicKeyDerBase64,
    createdAt: input.registration.registeredAt,
    signMessage: message => signLocalDeviceMessage(
      input.db,
      input.safeStorage,
      input.storageDirectory,
      message,
      platform
    )
  })
  await publishGoogleDriveAccountDeviceCredentialBinding({
    accessToken: input.accessToken,
    registration: input.registration,
    binding,
    ...(input.fetcher ? { fetcher: input.fetcher } : {})
  })
}
