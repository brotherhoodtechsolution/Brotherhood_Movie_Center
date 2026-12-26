import assert from 'node:assert/strict'
import test from 'node:test'
import {
  verifyGoogleDriveAccountDeviceRegistry
} from '../src/main/database/sync-google-drive-account-device-registry-verifier.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceRegistryEvent } from '../src/main/database/sync-google-drive-account-device-registry-events-transport.ts'
import { createHash } from 'node:crypto'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const deviceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const registration: GoogleDriveAccountDeviceRegistration = {
  protocolVersion: 1, workspaceId, deviceId, registrationGeneration: 1,
  deviceName: 'Main Computer',
  supportedEntityTypes: ['bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'],
  registeredAt: '2026-12-26T12:00:00.000Z'
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const row = value as Record<string, unknown>
  return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
}
const registrationDigest = createHash('sha256').update(canonical(registration)).digest('hex')
const registered: GoogleDriveAccountDeviceRegistryEvent = {
  protocolVersion: 1, workspaceId, eventId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  deviceId, registrationGeneration: 1, eventType: 'device_registered',
  registrationDigest, occurredAt: '2026-12-26T12:01:00.000Z'
}
const retired: GoogleDriveAccountDeviceRegistryEvent = {
  ...registered, eventId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  eventType: 'device_retired', occurredAt: '2026-12-27T12:00:00.000Z'
}

test('verifies a registered device and produces a stable registry digest', () => {
  const first = verifyGoogleDriveAccountDeviceRegistry({ workspaceId, registrations: [registration], events: [registered] })
  const second = verifyGoogleDriveAccountDeviceRegistry({ workspaceId, registrations: [registration], events: [registered] })
  assert.deepEqual([...first.activeDeviceIds], [deviceId])
  assert.equal(first.devices[0].status, 'active')
  assert.equal(first.registryDigest, second.registryDigest)
  assert.match(first.registryDigest, /^[a-f0-9]{64}$/)
})

test('accepts a valid retirement and excludes that device from active origins', () => {
  const result = verifyGoogleDriveAccountDeviceRegistry({
    workspaceId, registrations: [registration], events: [registered, retired]
  })
  assert.equal(result.devices[0].status, 'retired')
  assert.deepEqual([...result.activeDeviceIds], [])
})

test('rejects a registration with no corresponding immutable event', () => {
  assert.throws(() => verifyGoogleDriveAccountDeviceRegistry({
    workspaceId, registrations: [registration], events: []
  }), /missing its immutable registration event/)
})

test('rejects event digest mismatch and duplicate event identity', () => {
  assert.throws(() => verifyGoogleDriveAccountDeviceRegistry({
    workspaceId, registrations: [registration],
    events: [{ ...registered, registrationDigest: 'f'.repeat(64) }]
  }), /does not authenticate/)
  assert.throws(() => verifyGoogleDriveAccountDeviceRegistry({
    workspaceId, registrations: [registration], events: [registered, registered]
  }), /Duplicate account device registry event identity/)
})

test('rejects retirement before registration and event for unknown generation', () => {
  assert.throws(() => verifyGoogleDriveAccountDeviceRegistry({
    workspaceId, registrations: [registration],
    events: [registered, { ...retired, occurredAt: '2026-12-26T11:00:00.000Z' }]
  }), /predates its registration/)
  assert.throws(() => verifyGoogleDriveAccountDeviceRegistry({
    workspaceId, registrations: [registration],
    events: [{ ...registered, registrationGeneration: 2 }]
  }), /unknown registration generation/)
})

test('requires sequential generations and retirement before re-registration', () => {
  const secondGeneration: GoogleDriveAccountDeviceRegistration = {
    ...registration, registrationGeneration: 2, registeredAt: '2026-12-28T12:00:00.000Z'
  }
  const secondEvent: GoogleDriveAccountDeviceRegistryEvent = {
    ...registered, eventId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    registrationGeneration: 2, registrationDigest: createHash('sha256').update(canonical(secondGeneration)).digest('hex'), occurredAt: '2026-12-28T12:01:00.000Z'
  }
  assert.throws(() => verifyGoogleDriveAccountDeviceRegistry({
    workspaceId, registrations: [registration, secondGeneration],
    events: [registered, secondEvent]
  }), /requires a preceding retirement/)
  const thirdGeneration = { ...secondGeneration, registrationGeneration: 3 }
  const thirdEvent = {
    ...secondEvent,
    eventId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    registrationGeneration: 3,
    registrationDigest: createHash('sha256').update(canonical(thirdGeneration)).digest('hex')
  }
  assert.throws(() => verifyGoogleDriveAccountDeviceRegistry({
    workspaceId, registrations: [thirdGeneration], events: [thirdEvent]
  }), /generations contain a gap/)
  const valid = verifyGoogleDriveAccountDeviceRegistry({
    workspaceId, registrations: [registration, secondGeneration],
    events: [registered, retired, secondEvent]
  })
  assert.deepEqual([...valid.activeDeviceIds], [deviceId])
  assert.equal(valid.devices[1].registration.registrationGeneration, 2)
})
