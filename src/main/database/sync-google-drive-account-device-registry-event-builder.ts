import { createHash } from 'node:crypto'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceRegistryEvent } from './sync-google-drive-account-device-registry-events-transport.ts'

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('Account device registry contains an unsupported value.')
}
function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}
function stableEventId(registration: GoogleDriveAccountDeviceRegistration, eventType: 'device_registered' | 'device_retired'): string {
  const raw = createHash('sha256').update([
    'brotherhood-movie-center/account-device-registry-event/v1',
    registration.workspaceId, registration.deviceId,
    String(registration.registrationGeneration), eventType
  ].join(':'), 'utf8').digest('hex').slice(0, 32).split('')
  raw[12] = '5'
  raw[16] = ((Number.parseInt(raw[16], 16) & 0x3) | 0x8).toString(16)
  const hex = raw.join('')
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20)
}

/** Builds a retry-stable registration event bound to the exact immutable registration. */
export function buildGoogleDriveAccountDeviceRegisteredEvent(input: {
  registration: GoogleDriveAccountDeviceRegistration
}): GoogleDriveAccountDeviceRegistryEvent {
  const registration = input.registration
  if (!registration || registration.protocolVersion !== 1 ||
      !Number.isFinite(Date.parse(registration.registeredAt))) {
    throw new Error('Cannot create a registry event from an invalid device registration.')
  }
  return {
    protocolVersion: 1,
    workspaceId: registration.workspaceId,
    eventId: stableEventId(registration, 'device_registered'),
    deviceId: registration.deviceId,
    registrationGeneration: registration.registrationGeneration,
    eventType: 'device_registered',
    registrationDigest: digest(registration),
    occurredAt: registration.registeredAt
  }
}
