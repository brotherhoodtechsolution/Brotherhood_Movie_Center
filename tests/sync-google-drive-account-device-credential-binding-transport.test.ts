import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import test from 'node:test'
import {
  createGoogleDriveAccountDeviceCredentialBinding,
  type GoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import {
  downloadGoogleDriveAccountDeviceCredentialBinding,
  listGoogleDriveAccountDeviceCredentialBindings,
  publishGoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding-transport.ts'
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
const CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const pair = generateKeyPairSync('ed25519')
const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const row = value as Record<string, unknown>
  return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
}

async function makeBinding(): Promise<GoogleDriveAccountDeviceCredentialBinding> {
  return createGoogleDriveAccountDeviceCredentialBinding({
    registration, publicKeyDerBase64, createdAt: '2026-12-26T12:05:00.000Z',
    signMessage: async message => cryptoSign(
      null, Buffer.concat([CONTEXT, Buffer.from(message)]), pair.privateKey
    ).toString('base64url')
  })
}

function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status })
}

function makeMetadata(binding: GoogleDriveAccountDeviceCredentialBinding): Record<string, unknown> {
  const digest = createHash('sha256').update(canonical(binding)).digest('hex')
  return {
    id: 'drive_credential_file_123456789',
    name: 'bmc-device-credential-v1-' + binding.deviceId + '-g' +
      binding.registrationGeneration + '-' + binding.bindingId + '.json',
    mimeType: 'application/json',
    trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center',
      workspaceId: binding.workspaceId,
      recordType: 'device-credential-binding',
      deviceId: binding.deviceId,
      registrationGeneration: String(binding.registrationGeneration),
      bindingId: binding.bindingId,
      digest
    }
  }
}

test('publishes and downloads a signed immutable device credential binding', async () => {
  const binding = await makeBinding()
  const metadata = makeMetadata(binding)
  let listings = 0
  const result = await publishGoogleDriveAccountDeviceCredentialBinding({
    accessToken: token, registration, binding,
    fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(binding)
      if (init?.method === 'POST') return response(metadata)
      listings += 1
      return response({ files: listings === 1 ? [] : [metadata] })
    }
  })
  assert.equal(result.bindingId, binding.bindingId)
  assert.equal(result.digest, (metadata.appProperties as Record<string, string>).digest)
  assert.equal(listings, 2)
})

test('retries an identical binding without uploading another file', async () => {
  const binding = await makeBinding()
  const metadata = makeMetadata(binding)
  let uploads = 0
  const result = await publishGoogleDriveAccountDeviceCredentialBinding({
    accessToken: token, registration, binding,
    fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(binding)
      if (init?.method === 'POST') uploads += 1
      return response({ files: [metadata] })
    }
  })
  assert.equal(result.bindingId, binding.bindingId)
  assert.equal(uploads, 0)
})

test('rejects a different key already bound to the same registration', async () => {
  const first = await makeBinding()
  const otherPair = generateKeyPairSync('ed25519')
  const otherPublicKey = otherPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const other = await createGoogleDriveAccountDeviceCredentialBinding({
    registration, publicKeyDerBase64: otherPublicKey,
    createdAt: '2026-12-26T12:06:00.000Z',
    signMessage: async message => cryptoSign(
      null, Buffer.concat([CONTEXT, Buffer.from(message)]), otherPair.privateKey
    ).toString('base64url')
  })
  const metadata = makeMetadata(first)
  await assert.rejects(publishGoogleDriveAccountDeviceCredentialBinding({
    accessToken: token, registration, binding: other,
    fetcher: async () => response({ files: [metadata] })
  }), /different immutable credential/)
})

test('lists unique credential bindings with account metadata', async () => {
  const binding = await makeBinding()
  const metadata = makeMetadata(binding)
  const result = await listGoogleDriveAccountDeviceCredentialBindings({
    accessToken: token, workspaceId: registration.workspaceId,
    fetcher: async input => {
      const url = new URL(String(input))
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder')
      assert.match(url.searchParams.get('q') ?? '', /bmc-device-credential-v1-/)
      return response({ files: [metadata] })
    }
  })
  assert.equal(result.length, 1)
  assert.equal(result[0].bindingId, binding.bindingId)
})

test('rejects duplicate credentials for one device generation', async () => {
  const binding = await makeBinding()
  const metadata = makeMetadata(binding)
  await assert.rejects(listGoogleDriveAccountDeviceCredentialBindings({
    accessToken: token, workspaceId: registration.workspaceId,
    fetcher: async () => response({
      files: [metadata, { ...metadata, id: 'drive_credential_file_987654321' }]
    })
  }), /Duplicate account device credential bindings/)
})

test('rejects invalid signature and tampered downloaded content', async () => {
  const binding = await makeBinding()
  const metadata = makeMetadata(binding)
  const reference = {
    fileId: 'drive_credential_file_123456789',
    workspaceId: registration.workspaceId,
    deviceId: registration.deviceId,
    registrationGeneration: 1,
    bindingId: binding.bindingId,
    digest: (metadata.appProperties as Record<string, string>).digest
  }
  const invalidSignatureBinding = {
    ...binding,
    signatureBase64Url: 'A'.repeat(86)
  }
  const invalidSignatureReference = {
    ...reference,
    digest: createHash('sha256').update(canonical(invalidSignatureBinding)).digest('hex')
  }
  await assert.rejects(downloadGoogleDriveAccountDeviceCredentialBinding({
    accessToken: token, reference: invalidSignatureReference, registration,
    fetcher: async () => response(invalidSignatureBinding)
  }), /signature or registration identity/)
  await assert.rejects(downloadGoogleDriveAccountDeviceCredentialBinding({
    accessToken: token, reference, registration,
    fetcher: async () => response({ ...binding, deviceName: 'tampered' })
  }), /identity or content integrity/)
})
