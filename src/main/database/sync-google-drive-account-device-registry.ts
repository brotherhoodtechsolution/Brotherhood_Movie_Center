import type Database from 'better-sqlite3'
import {
  downloadGoogleDriveAccountDeviceRegistration,
  listGoogleDriveAccountDeviceRegistrations,
  type GoogleDriveAccountDeviceRegistrationReference
} from './sync-google-drive-account-device-registration-transport.ts'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type RegistryDependencies = {
  list: typeof listGoogleDriveAccountDeviceRegistrations
  download: typeof downloadGoogleDriveAccountDeviceRegistration
}

function localDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) {
    throw new Error('Local synchronization device identity is unavailable.')
  }
  return row.setting_value
}

function sameRegistration(
  stored: {
    device_name: string
    protocol_version: number
    supported_entity_types: string
    registered_at: string
    status: string
  },
  incoming: GoogleDriveAccountDeviceRegistration
): boolean {
  return stored.device_name === incoming.deviceName &&
    stored.protocol_version === incoming.protocolVersion &&
    stored.supported_entity_types === JSON.stringify(incoming.supportedEntityTypes) &&
    stored.registered_at === incoming.registeredAt &&
    stored.status === 'active'
}

/**
 * Downloads and reconciles the complete account registration set before the
 * receiver is allowed to accept journal events from other installations.
 * Unknown generations and contradictory local records fail closed.
 */
export async function reconcileGoogleDriveAccountDeviceRegistry(input: {
  db: Database.Database
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
  dependencies?: Partial<RegistryDependencies>
}): Promise<{ registrations: GoogleDriveAccountDeviceRegistration[]; registeredDeviceIds: ReadonlySet<string> }> {
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const list = input.dependencies?.list ?? listGoogleDriveAccountDeviceRegistrations
  const download = input.dependencies?.download ?? downloadGoogleDriveAccountDeviceRegistration
  const references: GoogleDriveAccountDeviceRegistrationReference[] = await list({
    accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher
  })
  const registrations: GoogleDriveAccountDeviceRegistration[] = []
  const generations = new Map<string, number>()
  for (const reference of references) {
    const prior = generations.get(reference.deviceId)
    if (prior !== undefined) {
      throw new Error('Multiple account registration generations exist for one computer. Device recovery is required; sync is paused.')
    }
    generations.set(reference.deviceId, reference.registrationGeneration)
    if (reference.registrationGeneration !== 1) {
      throw new Error('This account device registration generation is not supported yet. Sync is paused for safe recovery.')
    }
    const registration = await download({
      accessToken: input.accessToken, reference, fetcher
    })
    if (registration.workspaceId !== input.workspaceId ||
        registration.deviceId !== reference.deviceId ||
        registration.registrationGeneration !== reference.registrationGeneration) {
      throw new Error('Downloaded account device registration does not match its cloud reference.')
    }
    registrations.push(registration)
  }

  const localId = localDeviceId(input.db)
  if (!generations.has(localId)) {
    throw new Error('This computer is not registered in the Google account workspace. Reconnect the account before syncing.')
  }
  const savedRegistrations = input.db.prepare(`
    SELECT device_id, registration_generation
    FROM sync_cloud_account_device_registrations
    WHERE workspace_id = ?
  `).all(input.workspaceId) as { device_id: string; registration_generation: number }[]
  for (const saved of savedRegistrations) {
    if (generations.get(saved.device_id) !== saved.registration_generation) {
      throw new Error('The cloud account registry is missing a previously known computer registration. Sync is paused for account recovery.')
    }
  }
  const now = new Date().toISOString()
  const persist = input.db.transaction(() => {
    const insert = input.db.prepare(`
      INSERT OR IGNORE INTO sync_cloud_account_device_registrations (
        workspace_id, device_id, registration_generation, device_name,
        protocol_version, supported_entity_types, registered_at, last_seen_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')
    `)
    const read = input.db.prepare(`
      SELECT device_name, protocol_version, supported_entity_types,
        registered_at, status
      FROM sync_cloud_account_device_registrations
      WHERE workspace_id = ? AND device_id = ? AND registration_generation = ?
    `)
    const touch = input.db.prepare(`
      UPDATE sync_cloud_account_device_registrations
      SET last_seen_at = ?
      WHERE workspace_id = ? AND device_id = ? AND registration_generation = ?
    `)
    for (const registration of registrations) {
      insert.run(
        input.workspaceId, registration.deviceId, registration.registrationGeneration,
        registration.deviceName, registration.protocolVersion,
        JSON.stringify(registration.supportedEntityTypes), registration.registeredAt, now
      )
      const stored = read.get(
        input.workspaceId, registration.deviceId, registration.registrationGeneration
      ) as {
        device_name: string
        protocol_version: number
        supported_entity_types: string
        registered_at: string
        status: string
      } | undefined
      if (!stored || !sameRegistration(stored, registration)) {
        throw new Error('A saved account device registration conflicts with the verified cloud registry. Sync is paused for recovery.')
      }
      touch.run(now, input.workspaceId, registration.deviceId, registration.registrationGeneration)
    }
  })
  persist()
  return {
    registrations,
    registeredDeviceIds: new Set(registrations.map(item => item.deviceId))
  }
}
