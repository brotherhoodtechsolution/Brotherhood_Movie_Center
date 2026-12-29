import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { publishLocalGoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding-service.ts'
import { publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding } from './sync-google-drive-account-device-encryption-key-binding-service.ts'
import { getGoogleDriveAutomaticAccessToken } from './sync-google-drive-token-provider.ts'
import {
  buildGoogleDriveAccountDeviceRegistration,
  type GoogleDriveAccountDeviceRegistration
} from './sync-google-drive-account-device-registration.ts'
import {
  publishGoogleDriveAccountDeviceRegistration
} from './sync-google-drive-account-device-registration-transport.ts'
import { buildGoogleDriveAccountDeviceRegisteredEvent } from './sync-google-drive-account-device-registry-event-builder.ts'
import { publishGoogleDriveAccountDeviceRegistryEvent } from './sync-google-drive-account-device-registry-events-transport.ts'

type RegistrationDependencies = {
  getAccessToken?: typeof getGoogleDriveAutomaticAccessToken
  publishRegistration?: typeof publishGoogleDriveAccountDeviceRegistration
  publishRegistryEvent?: typeof publishGoogleDriveAccountDeviceRegistryEvent
  publishCredentialBinding?: typeof publishLocalGoogleDriveAccountDeviceCredentialBinding
  publishEncryptionKeyBinding?: typeof publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding
}

/**
 * Ensures this installation has an immutable registration, matching history
 * event, and signing-key binding. Each publication is independently
 * idempotent, so a retry after any partial failure safely verifies/reuses
 * completed cloud records before continuing with the missing stage.
 */
export async function registerGoogleDriveAccountDevice(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  workspaceId: string
  storageDirectory: string
  recoveryDirectory?: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
  dependencies?: RegistrationDependencies
}): Promise<{ registration: GoogleDriveAccountDeviceRegistration; fileId: string; digest: string }> {
  const savedWorkspace = input.db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_workspace_id'"
  ).get() as { setting_value: string } | undefined
  if (!savedWorkspace || savedWorkspace.setting_value !== input.workspaceId) {
    throw new Error('The connected Google account workspace does not match the workspace saved on this computer.')
  }
  const registration = buildGoogleDriveAccountDeviceRegistration({
    db: input.db,
    workspaceId: input.workspaceId
  })
  const accessToken = await (input.dependencies?.getAccessToken ?? getGoogleDriveAutomaticAccessToken)(
    input.db, input.safeStorage, input.platform, input.fetcher
  )
  const published = await (input.dependencies?.publishRegistration ?? publishGoogleDriveAccountDeviceRegistration)({
    accessToken,
    registration,
    ...(input.fetcher ? { fetcher: input.fetcher } : {})
  })
  const event = buildGoogleDriveAccountDeviceRegisteredEvent({ registration })
  await (input.dependencies?.publishRegistryEvent ?? publishGoogleDriveAccountDeviceRegistryEvent)({
    accessToken, event, ...(input.fetcher ? { fetcher: input.fetcher } : {})
  })
  await (input.dependencies?.publishCredentialBinding ?? publishLocalGoogleDriveAccountDeviceCredentialBinding)({
    db: input.db,
    safeStorage: input.safeStorage,
    storageDirectory: input.storageDirectory,
    ...(input.recoveryDirectory ? { recoveryDirectory: input.recoveryDirectory } : {}),
    accessToken,
    registration,
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.fetcher ? { fetcher: input.fetcher } : {})
  })
  await (input.dependencies?.publishEncryptionKeyBinding ?? publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding)({
    db: input.db,
    safeStorage: input.safeStorage,
    storageDirectory: input.storageDirectory,
    ...(input.recoveryDirectory ? { recoveryDirectory: input.recoveryDirectory } : {}),
    accessToken,
    registration,
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.fetcher ? { fetcher: input.fetcher } : {})
  })
  return { registration, ...published }
}
