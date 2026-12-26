import type Database from 'better-sqlite3'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SUPPORTED_ENTITY_TYPES = [
  'bill_payment',
  'business_day',
  'business_profile',
  'expense',
  'transaction'
] as const

export interface GoogleDriveAccountDeviceRegistration {
  protocolVersion: 1
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  deviceName: string
  supportedEntityTypes: readonly string[]
  registeredAt: string
}

interface RegistrationRow extends GoogleDriveAccountDeviceRegistration {
  status: string
}

function localDevice(db: Database.Database): { id: string; device_name: string; status: string } {
  const setting = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!setting?.setting_value || !UUID.test(setting.setting_value)) {
    throw new Error('Local synchronization device identity is unavailable.')
  }
  const device = db.prepare(
    'SELECT id, device_name, status FROM devices WHERE id = ?'
  ).get(setting.setting_value) as { id: string; device_name: string; status: string } | undefined
  if (!device || typeof device.device_name !== 'string' ||
      device.device_name.trim().length < 1 || device.device_name.length > 120) {
    throw new Error('Local synchronization device record is missing or invalid.')
  }
  if (device.status !== 'active') {
    throw new Error('This computer is not active in the account sync workspace. Registration is paused.')
  }
  return device
}

/**
 * Creates a stable local registration record for this installation and workspace.
 * The returned registration is immutable and can be safely republished after a
 * restart. It never reactivates a retired registration or changes its identity.
 */
export function buildGoogleDriveAccountDeviceRegistration(input: {
  db: Database.Database
  workspaceId: string
  registeredAt?: string
}): GoogleDriveAccountDeviceRegistration {
  if (!UUID.test(input.workspaceId)) {
    throw new Error('Automatic sync workspace identity is invalid.')
  }
  const device = localDevice(input.db)
  const requestedTime = input.registeredAt ?? new Date().toISOString()
  if (!Number.isFinite(Date.parse(requestedTime))) {
    throw new Error('Account device registration timestamp is invalid.')
  }
  const supportedEntityTypes = JSON.stringify(SUPPORTED_ENTITY_TYPES)
  const insert = input.db.transaction(() => {
    input.db.prepare(`
      INSERT OR IGNORE INTO sync_cloud_account_device_registrations (
        workspace_id, device_id, registration_generation, device_name,
        protocol_version, supported_entity_types, registered_at, last_seen_at, status
      ) VALUES (?, ?, 1, ?, 1, ?, ?, ?, 'active')
    `).run(
      input.workspaceId, device.id, device.device_name.trim(),
      supportedEntityTypes, new Date(requestedTime).toISOString(),
      new Date(requestedTime).toISOString()
    )
    const stored = input.db.prepare(`
      SELECT workspace_id AS workspaceId, device_id AS deviceId,
        registration_generation AS registrationGeneration, device_name AS deviceName,
        protocol_version AS protocolVersion, supported_entity_types AS supportedEntityTypesJson,
        registered_at AS registeredAt, status
      FROM sync_cloud_account_device_registrations
      WHERE workspace_id = ? AND device_id = ? AND registration_generation = 1
    `).get(input.workspaceId, device.id) as (Omit<RegistrationRow, 'supportedEntityTypes'> & {
      supportedEntityTypesJson: string
    }) | undefined
    if (!stored || stored.status !== 'active' ||
        stored.deviceName !== device.device_name.trim() ||
        stored.protocolVersion !== 1 ||
        stored.supportedEntityTypesJson !== supportedEntityTypes ||
        !Number.isFinite(Date.parse(stored.registeredAt))) {
      throw new Error('The saved account device registration conflicts with this computer identity. Registration is paused.')
    }
    return {
      protocolVersion: 1 as const,
      workspaceId: stored.workspaceId,
      deviceId: stored.deviceId,
      registrationGeneration: stored.registrationGeneration,
      deviceName: stored.deviceName,
      supportedEntityTypes: JSON.parse(stored.supportedEntityTypesJson) as string[],
      registeredAt: stored.registeredAt
    }
  })
  return insert()
}
