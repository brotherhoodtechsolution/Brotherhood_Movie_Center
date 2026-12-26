import { createHash } from 'node:crypto'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceRegistryEvent } from './sync-google-drive-account-device-registry-events-transport.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH = /^[a-f0-9]{64}$/

export interface VerifiedAccountDevice {
  registration: GoogleDriveAccountDeviceRegistration
  status: 'active' | 'retired'
  retiredAt: string | null
}
export interface VerifiedAccountDeviceRegistry {
  workspaceId: string
  devices: VerifiedAccountDevice[]
  activeDeviceIds: ReadonlySet<string>
  registryDigest: string
}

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
function digest(value: unknown): string { return createHash('sha256').update(canonical(value), 'utf8').digest('hex') }
function registrationDigest(value: GoogleDriveAccountDeviceRegistration): string { return digest(value) }

/**
 * Validates the full registration/event history. It does not claim Google Drive
 * can prove that a privileged client never deleted historical files; callers
 * must treat appDataFolder records as append-only and stop on incomplete reads.
 */
export function verifyGoogleDriveAccountDeviceRegistry(input: {
  workspaceId: string
  registrations: readonly GoogleDriveAccountDeviceRegistration[]
  events: readonly GoogleDriveAccountDeviceRegistryEvent[]
}): VerifiedAccountDeviceRegistry {
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const registrationByKey = new Map<string, GoogleDriveAccountDeviceRegistration>()
  const eventIds = new Set<string>()
  for (const registration of input.registrations) {
    if (!registration || registration.protocolVersion !== 1 ||
        registration.workspaceId !== input.workspaceId || !UUID.test(registration.deviceId) ||
        !Number.isSafeInteger(registration.registrationGeneration) || registration.registrationGeneration < 1 ||
        typeof registration.deviceName !== 'string' || !registration.deviceName.trim() ||
        registration.deviceName.length > 120 ||
        !Array.isArray(registration.supportedEntityTypes) ||
        typeof registration.registeredAt !== 'string' || !Number.isFinite(Date.parse(registration.registeredAt))) {
      throw new Error('Account device registration failed registry validation.')
    }
    const key = registration.deviceId + ':' + registration.registrationGeneration
    if (registrationByKey.has(key)) throw new Error('Duplicate account device registration generation exists.')
    registrationByKey.set(key, registration)
  }
  if (registrationByKey.size === 0) throw new Error('Account device registry is empty; membership cannot be verified.')
  const eventsByKey = new Map<string, { registered?: GoogleDriveAccountDeviceRegistryEvent; retired?: GoogleDriveAccountDeviceRegistryEvent }>()
  for (const event of input.events) {
    if (!event || event.protocolVersion !== 1 || event.workspaceId !== input.workspaceId ||
        !UUID.test(event.eventId) || !UUID.test(event.deviceId) ||
        !Number.isSafeInteger(event.registrationGeneration) || event.registrationGeneration < 1 ||
        !['device_registered', 'device_retired'].includes(event.eventType) ||
        !HASH.test(event.registrationDigest) || typeof event.occurredAt !== 'string' ||
        !Number.isFinite(Date.parse(event.occurredAt))) {
      throw new Error('Account device registry event failed registry validation.')
    }
    if (eventIds.has(event.eventId)) throw new Error('Duplicate account device registry event identity exists.')
    eventIds.add(event.eventId)
    const key = event.deviceId + ':' + event.registrationGeneration
    const registration = registrationByKey.get(key)
    if (!registration) throw new Error('Account device registry event refers to an unknown registration generation.')
    if (event.registrationDigest !== registrationDigest(registration)) {
      throw new Error('Account device registry event does not authenticate its matching registration record.')
    }
    const pair = eventsByKey.get(key) ?? {}
    if (event.eventType === 'device_registered') {
      if (pair.registered) throw new Error('Duplicate device registration events exist for one generation.')
      pair.registered = event
    } else {
      if (pair.retired) throw new Error('Duplicate device retirement events exist for one generation.')
      pair.retired = event
    }
    eventsByKey.set(key, pair)
  }

  const devices: VerifiedAccountDevice[] = []
  const generationsByDevice = new Map<string, GoogleDriveAccountDeviceRegistration[]>()
  for (const registration of registrationByKey.values()) {
    const generations = generationsByDevice.get(registration.deviceId) ?? []
    generations.push(registration)
    generationsByDevice.set(registration.deviceId, generations)
    const pair = eventsByKey.get(registration.deviceId + ':' + registration.registrationGeneration)
    if (!pair?.registered) throw new Error('Account device registration is missing its immutable registration event.')
    if (Date.parse(pair.registered.occurredAt) < Date.parse(registration.registeredAt)) {
      throw new Error('Account registration event predates its registration record.')
    }
    if (pair.retired && Date.parse(pair.retired.occurredAt) < Date.parse(pair.registered.occurredAt)) {
      throw new Error('Account device retirement event predates its registration event.')
    }
    devices.push({
      registration,
      status: pair.retired ? 'retired' : 'active',
      retiredAt: pair.retired?.occurredAt ?? null
    })
  }

  for (const [deviceId, generations] of generationsByDevice) {
    generations.sort((a, b) => a.registrationGeneration - b.registrationGeneration)
    for (let index = 0; index < generations.length; index += 1) {
      const current = generations[index]
      if (current.registrationGeneration !== index + 1) {
        throw new Error('Account device registration generations contain a gap.')
      }
      if (index > 0) {
        const previous = eventsByKey.get(deviceId + ':' + generations[index - 1].registrationGeneration)
        const currentEvents = eventsByKey.get(deviceId + ':' + current.registrationGeneration)
        if (!previous?.retired || !currentEvents?.registered ||
            Date.parse(currentEvents.registered.occurredAt) < Date.parse(previous.retired.occurredAt)) {
          throw new Error('A new account device generation requires a preceding retirement event.')
        }
      }
    }
    const latest = generations[generations.length - 1]
    const latestEvents = eventsByKey.get(deviceId + ':' + latest.registrationGeneration)
    if (latestEvents?.retired && latest.registrationGeneration === generations.length) {
      // Retired latest generations remain in history but are not active origins.
    }
  }

  devices.sort((a, b) =>
    a.registration.deviceId.localeCompare(b.registration.deviceId) ||
    a.registration.registrationGeneration - b.registration.registrationGeneration)
  const digestRows = devices.map(({ registration, status }) => ({
    workspaceId: input.workspaceId,
    deviceId: registration.deviceId,
    registrationGeneration: registration.registrationGeneration,
    protocolVersion: registration.protocolVersion,
    deviceName: registration.deviceName,
    supportedEntityTypes: JSON.stringify(registration.supportedEntityTypes),
    registeredAt: registration.registeredAt,
    status
  }))
  return {
    workspaceId: input.workspaceId,
    devices,
    activeDeviceIds: new Set(devices.filter(device => device.status === 'active').map(device => device.registration.deviceId)),
    registryDigest: digest(digestRows)
  }
}
