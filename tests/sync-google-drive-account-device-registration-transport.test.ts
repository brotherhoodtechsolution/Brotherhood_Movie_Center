import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  downloadGoogleDriveAccountDeviceRegistration,
  listGoogleDriveAccountDeviceRegistrations,
  publishGoogleDriveAccountDeviceRegistration
} from '../src/main/database/sync-google-drive-account-device-registration-transport.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'

const token = 'google_access_token_value_long_enough_for_validation'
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
const digest = createHash('sha256').update(canonical(registration)).digest('hex')
const fileId = 'drive_device_file_123456789'
function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status })
}
function metadata(): Record<string, unknown> {
  return {
    id: fileId,
    name: 'bmc-device-v1-' + registration.deviceId + '-g1.json',
    mimeType: 'application/json',
    trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center',
      workspaceId: registration.workspaceId,
      recordType: 'device-registration',
      deviceId: registration.deviceId,
      registrationGeneration: '1',
      digest
    }
  }
}

test('publishes and verifies an immutable account device registration', async () => {
  let listings = 0
  const result = await publishGoogleDriveAccountDeviceRegistration({
    accessToken: token, registration, fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(registration)
      if (init?.method === 'POST') return response(metadata())
      listings += 1
      return response({ files: listings === 1 ? [] : [metadata()] })
    }
  })
  assert.deepEqual(result, { fileId, digest })
  assert.equal(listings, 2)
})

test('retries an identical device registration without creating another file', async () => {
  let uploads = 0
  const result = await publishGoogleDriveAccountDeviceRegistration({
    accessToken: token, registration, fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(registration)
      if (init?.method === 'POST') uploads += 1
      return response({ files: [metadata()] })
    }
  })
  assert.equal(result.fileId, fileId)
  assert.equal(uploads, 0)
})

test('rejects unsupported protocol entities before contacting Drive', async () => {
  let calls = 0
  await assert.rejects(publishGoogleDriveAccountDeviceRegistration({
    accessToken: token,
    registration: { ...registration, supportedEntityTypes: ['unknown'] },
    fetcher: async () => { calls += 1; return response({ files: [] }) }
  }), /protocol validation/)
  assert.equal(calls, 0)
})

test('rejects conflicting existing registration metadata', async () => {
  await assert.rejects(publishGoogleDriveAccountDeviceRegistration({
    accessToken: token, registration, fetcher: async () => response({
      files: [{ ...metadata(), appProperties: {
        ...metadata().appProperties as object, digest: 'f'.repeat(64)
      } }]
    })
  }), /metadata failed validation/)
})

test('lists unique account device registrations', async () => {
  const result = await listGoogleDriveAccountDeviceRegistrations({
    accessToken: token, workspaceId: registration.workspaceId,
    fetcher: async input => {
      const url = new URL(String(input))
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder')
      const query = url.searchParams.get('q') ?? ''
      assert.match(query, /appDataFolder/)
      assert.match(query, /appProperties has \\{ key='productId' and value='brotherhood-movie-center' \\}/)
      assert.match(query, /appProperties has \\{ key='workspaceId' and value='33333333-3333-4333-8333-333333333333' \\}/)
      assert.match(query, /appProperties has \\{ key='recordType' and value='device-registration' \\}/)
      return response({ files: [metadata()] })
    }
  })
  assert.deepEqual(result, [{
    fileId, workspaceId: registration.workspaceId,
    deviceId: registration.deviceId, registrationGeneration: 1, digest
  }])
})

test('identifies invalid cloud registration metadata without logging its values', async () => {
  const invalid = metadata()
  const appProperties = invalid.appProperties as Record<string, unknown>
  delete appProperties.productId
  await assert.rejects(listGoogleDriveAccountDeviceRegistrations({
    accessToken: token, workspaceId: registration.workspaceId,
    fetcher: async () => response({ files: [invalid] })
  }), /invalid fields: appProperties\.productId/)
})

test('downloads and verifies a listed device registration', async () => {
  const result = await downloadGoogleDriveAccountDeviceRegistration({
    accessToken: token,
    reference: {
      fileId, workspaceId: registration.workspaceId, deviceId: registration.deviceId,
      registrationGeneration: 1, digest
    },
    fetcher: async input => {
      assert.equal(new URL(String(input)).searchParams.get('alt'), 'media')
      return response(registration)
    }
  })
  assert.deepEqual(result, registration)
})

test('rejects duplicate registration references for the same generation', async () => {
  await assert.rejects(listGoogleDriveAccountDeviceRegistrations({
    accessToken: token, workspaceId: registration.workspaceId,
    fetcher: async () => response({
      files: [metadata(), { ...metadata(), id: 'drive_device_file_987654321' }]
    })
  }), /Duplicate account device registrations/)
})

test('rejects a downloaded registration with a different workspace identity', async () => {
  await assert.rejects(downloadGoogleDriveAccountDeviceRegistration({
    accessToken: token,
    reference: {
      fileId, workspaceId: registration.workspaceId, deviceId: registration.deviceId,
      registrationGeneration: 1, digest
    },
    fetcher: async () => response({ ...registration, workspaceId: '44444444-4444-4444-8444-444444444444' })
  }), /does not match its listing reference/)
})
