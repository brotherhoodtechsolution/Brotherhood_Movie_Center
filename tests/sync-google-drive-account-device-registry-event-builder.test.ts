import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { buildGoogleDriveAccountDeviceRegisteredEvent } from '../src/main/database/sync-google-drive-account-device-registry-event-builder.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'

const registration: GoogleDriveAccountDeviceRegistration = {
  protocolVersion: 1,
  workspaceId: '33333333-3333-4333-8333-333333333333',
  deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  registrationGeneration: 1,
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

test('builds a deterministic registration event bound to its registration digest', () => {
  const first = buildGoogleDriveAccountDeviceRegisteredEvent({ registration })
  const second = buildGoogleDriveAccountDeviceRegisteredEvent({ registration })
  assert.deepEqual(first, second)
  assert.match(first.eventId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(first.eventType, 'device_registered')
  assert.equal(first.registrationDigest, createHash('sha256').update(canonical(registration)).digest('hex'))
  assert.equal(first.occurredAt, registration.registeredAt)
})

test('rejects invalid registration timestamps before creating a registry event', () => {
  assert.throws(() => buildGoogleDriveAccountDeviceRegisteredEvent({
    registration: { ...registration, registeredAt: 'not-a-date' }
  }), /invalid device registration/)
})
