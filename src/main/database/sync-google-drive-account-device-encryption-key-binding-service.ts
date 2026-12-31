import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import {
  ensureLocalDeviceSigningKey,
  signLocalDeviceMessage
} from './sync-device-key-storage.ts'
import { ensureLocalAccountEncryptionKey } from './sync-account-encryption-key-storage.ts'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import {
  createGoogleDriveAccountDeviceCredentialBinding
} from './sync-google-drive-account-device-credential-binding.ts'
import {
  createGoogleDriveAccountDeviceEncryptionKeyBinding
} from './sync-google-drive-account-device-encryption-key-binding.ts'
import {
  publishGoogleDriveAccountDeviceEncryptionKeyBinding
} from './sync-google-drive-account-device-encryption-key-binding-transport.ts'

/** Publishes the X25519 public key signed by this device's existing Ed25519 identity. */
export async function publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  recoveryDirectory?: string
  accessToken: string
  registration: GoogleDriveAccountDeviceRegistration
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<{
  registration: GoogleDriveAccountDeviceRegistration
  signingBinding: Awaited<ReturnType<typeof createGoogleDriveAccountDeviceCredentialBinding>>
  encryptionBinding: Awaited<ReturnType<typeof createGoogleDriveAccountDeviceEncryptionKeyBinding>>
}> {
  const platform = input.platform ?? process.platform
  const signingKey = await ensureLocalDeviceSigningKey(
    input.db, input.safeStorage, input.storageDirectory, platform, input.recoveryDirectory
  )
  if (signingKey.deviceId !== input.registration.deviceId) {
    throw new Error('This computer signing key does not match its account device registration.')
  }
  const encryptionKey = await ensureLocalAccountEncryptionKey({
    db: input.db,
    safeStorage: input.safeStorage,
    storageDirectory: input.storageDirectory,
    ...(input.recoveryDirectory ? { recoveryDirectory: input.recoveryDirectory } : {}),
    platform
  })
  if (encryptionKey.deviceId !== input.registration.deviceId) {
    throw new Error('This computer encryption key does not match its account device registration.')
  }

  // Rebuild the immutable v1 signing binding locally. Its deterministic body
  // is identical to the already-published record and is the trust anchor for v2.
  const signingBinding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration: input.registration,
    publicKeyDerBase64: signingKey.publicKeyDerBase64,
    createdAt: input.registration.registeredAt,
    signMessage: message => signLocalDeviceMessage(
      input.db, input.safeStorage, input.storageDirectory, message, platform
    )
  })
  const binding = await createGoogleDriveAccountDeviceEncryptionKeyBinding({
    registration: input.registration,
    signingBinding,
    encryptionPublicKeyDerBase64: encryptionKey.publicKeyDerBase64,
    createdAt: input.registration.registeredAt,
    signMessage: message => signLocalDeviceMessage(
      input.db,
      input.safeStorage,
      input.storageDirectory,
      message,
      platform,
      'BMC-ACCOUNT-ENCRYPTION-KEY-BINDING-V1:'
    )
  })
  await publishGoogleDriveAccountDeviceEncryptionKeyBinding({
    accessToken: input.accessToken,
    registration: input.registration,
    signingBinding,
    binding,
    ...(input.fetcher ? { fetcher: input.fetcher } : {})
  })
  return { registration: input.registration, signingBinding, encryptionBinding: binding }
}
