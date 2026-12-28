import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  downloadGoogleDriveAccountDeviceRegistryEvent,
  listGoogleDriveAccountDeviceRegistryEvents,
  publishGoogleDriveAccountDeviceRegistryEvent
} from '../src/main/database/sync-google-drive-account-device-registry-events-transport.ts'
import type { GoogleDriveAccountDeviceRegistryEvent } from '../src/main/database/sync-google-drive-account-device-registry-events-transport.ts'

const token = 'google_access_token_value_long_enough_for_validation'
const event: GoogleDriveAccountDeviceRegistryEvent = {
  protocolVersion: 1,
  workspaceId: '33333333-3333-4333-8333-333333333333',
  eventId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  registrationGeneration: 1,
  eventType: 'device_registered',
  registrationDigest: 'a'.repeat(64),
  occurredAt: '2026-12-26T12:00:00.000Z'
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const row = value as Record<string, unknown>
  return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
}
const digest = createHash('sha256').update(canonical(event)).digest('hex')
const fileId = 'drive_registry_event_123456789'
function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status })
}
function metadata(): Record<string, unknown> {
  return {
    id: fileId,
    name: 'bmc-registry-event-v1-' + event.eventId + '.json',
    mimeType: 'application/json',
    trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center',
      workspaceId: event.workspaceId,
      recordType: 'device-registry-event',
      eventId: event.eventId,
      deviceId: event.deviceId,
      registrationGeneration: '1',
      eventType: event.eventType,
      digest
    }
  }
}

test('publishes and verifies immutable account registry events', async () => {
  let listings = 0
  const result = await publishGoogleDriveAccountDeviceRegistryEvent({
    accessToken: token, event, fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(event)
      if (init?.method === 'POST') return response(metadata())
      listings += 1
      return response({ files: listings === 1 ? [] : [metadata()] })
    }
  })
  assert.deepEqual(result, {
    fileId, workspaceId: event.workspaceId, eventId: event.eventId,
    deviceId: event.deviceId, registrationGeneration: 1,
    eventType: 'device_registered', digest
  })
  assert.equal(listings, 2)
})

test('retries an identical registry event without creating another file', async () => {
  let uploads = 0
  const result = await publishGoogleDriveAccountDeviceRegistryEvent({
    accessToken: token, event, fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(event)
      if (init?.method === 'POST') uploads += 1
      return response({ files: [metadata()] })
    }
  })
  assert.equal(result.fileId, fileId)
  assert.equal(uploads, 0)
})

test('publishes against identical duplicate references using a deterministic verified file', async () => {
  const duplicate = { ...metadata(), id: 'drive_registry_event_987654321' }
  let uploads = 0
  const result = await publishGoogleDriveAccountDeviceRegistryEvent({
    accessToken: token, event, fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(event)
      if (init?.method === 'POST') uploads += 1
      return response({ files: [duplicate, metadata()] })
    }
  })
  assert.equal(uploads, 0)
  assert.equal(result.fileId, fileId)
})

test('continues to reject conflicting duplicate references during publication', async () => {
  const conflicting = {
    ...metadata(),
    id: 'drive_registry_event_987654321',
    appProperties: { ...metadata().appProperties, digest: 'b'.repeat(64) }
  }
  let uploads = 0
  await assert.rejects(publishGoogleDriveAccountDeviceRegistryEvent({
    accessToken: token, event, fetcher: async (_input, init) => {
      if (init?.method === 'POST') uploads += 1
      return response({ files: [metadata(), conflicting] })
    }
  }), /Conflicting duplicate account registry event identities/)
  assert.equal(uploads, 0)
})

test('reports safe conflicting metadata fields without exposing event payloads', async () => {
  const conflicting = {
    ...metadata(),
    id: 'drive_registry_event_987654321',
    appProperties: { ...metadata().appProperties, digest: 'b'.repeat(64), deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }
  }
  await assert.rejects(listGoogleDriveAccountDeviceRegistryEvents({
    accessToken: token, workspaceId: event.workspaceId,
    fetcher: async () => response({ files: [metadata(), conflicting] })
  }), (error: unknown) => {
    assert.ok(error instanceof Error)
    assert.match(error.message, /conflicting metadata fields: deviceId, digest/)
    assert.match(error.message, /No cloud records were changed/)
    assert.doesNotMatch(error.message, /registrationDigest|occurredAt|access_token/)
    return true
  })
})

test('rejects invalid registry event before contacting Drive', async () => {
  let calls = 0
  await assert.rejects(publishGoogleDriveAccountDeviceRegistryEvent({
    accessToken: token,
    event: { ...event, registrationDigest: 'invalid' },
    fetcher: async () => { calls += 1; return response({ files: [] }) }
  }), /protocol validation/)
  assert.equal(calls, 0)
})

test('lists unique registry event references with workspace filtering', async () => {
  const result = await listGoogleDriveAccountDeviceRegistryEvents({
    accessToken: token, workspaceId: event.workspaceId,
    fetcher: async input => {
      const url = new URL(String(input))
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder')
      assert.match(url.searchParams.get('q') ?? '', /device-registry-event/)
      return response({ files: [metadata()] })
    }
  })
  assert.equal(result.length, 1)
  assert.equal(result[0].eventId, event.eventId)
  assert.equal(result[0].digest, digest)
})

test('downloads and verifies registry event identity and digest', async () => {
  const result = await downloadGoogleDriveAccountDeviceRegistryEvent({
    accessToken: token,
    reference: {
      fileId, workspaceId: event.workspaceId, eventId: event.eventId,
      deviceId: event.deviceId, registrationGeneration: 1,
      eventType: 'device_registered', digest
    },
    fetcher: async input => {
      assert.equal(new URL(String(input)).searchParams.get('alt'), 'media')
      return response(event)
    }
  })
  assert.deepEqual(result, event)
})

test('deduplicates identical immutable registry event references deterministically', async () => {
  const duplicate = { ...metadata(), id: 'drive_registry_event_987654321' }
  const result = await listGoogleDriveAccountDeviceRegistryEvents({
    accessToken: token, workspaceId: event.workspaceId,
    fetcher: async () => response({ files: [duplicate, metadata()] })
  })
  assert.equal(result.length, 1)
  assert.equal(result[0].eventId, event.eventId)
  assert.equal(result[0].digest, digest)
  assert.equal(result[0].fileId, fileId)
})

test('rejects conflicting duplicate registry event identities and tampered content', async () => {
  const conflicting = {
    ...metadata(),
    id: 'drive_registry_event_987654321',
    appProperties: { ...metadata().appProperties, digest: 'b'.repeat(64) }
  }
  await assert.rejects(listGoogleDriveAccountDeviceRegistryEvents({
    accessToken: token, workspaceId: event.workspaceId,
    fetcher: async () => response({ files: [metadata(), conflicting] })
  }), /Conflicting duplicate account registry event identities/)
  await assert.rejects(downloadGoogleDriveAccountDeviceRegistryEvent({
    accessToken: token,
    reference: {
      fileId, workspaceId: event.workspaceId, eventId: event.eventId,
      deviceId: event.deviceId, registrationGeneration: 1,
      eventType: 'device_registered', digest
    },
    fetcher: async () => response({ ...event, occurredAt: '2026-12-27T12:00:00.000Z' })
  }), /listing reference or digest/)
})
