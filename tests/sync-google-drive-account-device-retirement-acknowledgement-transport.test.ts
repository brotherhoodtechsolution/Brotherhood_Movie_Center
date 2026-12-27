import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import test from 'node:test'
import {
  createGoogleDriveAccountDeviceCredentialBinding,
  type GoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'
import {
  createGoogleDriveAccountDeviceRetirementAcknowledgement,
  type GoogleDriveAccountDeviceRetirementAcknowledgement
} from '../src/main/database/sync-google-drive-account-device-retirement-acknowledgement.ts'
import {
  listGoogleDriveAccountDeviceRetirementAcknowledgements,
  publishGoogleDriveAccountDeviceRetirementAcknowledgement
} from '../src/main/database/sync-google-drive-account-device-retirement-acknowledgement-transport.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const acknowledgingDeviceId = '22222222-2222-4222-8222-222222222222'
const retiredDeviceId = '33333333-3333-4333-8333-333333333333'
const fileId = 'AbCdEfGhIjKlMnOpQrStUv'
const DEVICE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const ACK_CONTEXT = Buffer.from('BMC-ACCOUNT-DEVICE-RETIREMENT-ACKNOWLEDGEMENT-V1:', 'utf8')
const registration: GoogleDriveAccountDeviceRegistration = {
  protocolVersion: 1, workspaceId, deviceId: acknowledgingDeviceId,
  registrationGeneration: 1, deviceName: 'Receiver Computer',
  supportedEntityTypes: ['business_day', 'transaction'],
  registeredAt: '2026-12-26T10:00:00.000Z'
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('unsupported test value')
}
function hash(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}

async function fixture(): Promise<{
  binding: GoogleDriveAccountDeviceCredentialBinding
  acknowledgement: GoogleDriveAccountDeviceRetirementAcknowledgement
}> {
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const signBinding = async (message: Uint8Array): Promise<string> =>
    cryptoSign(null, Buffer.concat([DEVICE_CONTEXT, Buffer.from(message)]), pair.privateKey).toString('base64url')
  const signAcknowledgement = async (message: Uint8Array): Promise<string> =>
    cryptoSign(null, Buffer.concat([ACK_CONTEXT, Buffer.from(message)]), pair.privateKey).toString('base64url')
  const binding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration, publicKeyDerBase64, createdAt: registration.registeredAt, signMessage: signBinding
  })
  const acknowledgement = await createGoogleDriveAccountDeviceRetirementAcknowledgement({
    acknowledgingRegistration: registration, credentialBinding: binding,
    retiredDeviceId, retiredRegistrationGeneration: 1,
    finalizationId: '44444444-4444-4444-8444-444444444444',
    finalizationDigest: 'a'.repeat(64), finalSequence: 0,
    createdAt: '2026-12-27T10:00:00.000Z', signMessage: signAcknowledgement
  })
  return { binding, acknowledgement }
}

function metadata(acknowledgement: GoogleDriveAccountDeviceRetirementAcknowledgement): Record<string, unknown> {
  return {
    id: fileId,
    name: 'bmc-device-retirement-ack-v1-' + retiredDeviceId + '-g1-' +
      acknowledgingDeviceId + '-g1-' + acknowledgement.acknowledgementId + '.json',
    mimeType: 'application/json', trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center', workspaceId,
      recordType: 'device-retirement-acknowledgement',
      acknowledgementId: acknowledgement.acknowledgementId,
      acknowledgingDeviceId, acknowledgingRegistrationGeneration: '1',
      retiredDeviceId, retiredRegistrationGeneration: '1',
      finalizationId: acknowledgement.finalizationId, digest: hash(acknowledgement)
    }
  }
}

function mockFetcher(acknowledgement: GoogleDriveAccountDeviceRetirementAcknowledgement, existing: boolean): { fetcher: typeof fetch; calls: string[] } {
  const file = metadata(acknowledgement)
  const calls: string[] = []
  let published = existing
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'
    calls.push(method + ' ' + url.pathname)
    if (url.pathname.endsWith('/files') && method === 'GET') {
      return new Response(JSON.stringify({ files: published ? [file] : [] }), { status: 200 })
    }
    if (url.pathname.endsWith('/files') && method === 'POST') {
      published = true
      return new Response(JSON.stringify(file), { status: 200 })
    }
    if (url.pathname.endsWith('/' + fileId) && url.searchParams.get('alt') === 'media') {
      return new Response(JSON.stringify(acknowledgement), { status: 200 })
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500 })
  }
  return { fetcher, calls }
}

test('publishes and verifies an immutable retirement acknowledgement in Drive', async () => {
  const { binding, acknowledgement } = await fixture()
  const { fetcher, calls } = mockFetcher(acknowledgement, false)
  const reference = await publishGoogleDriveAccountDeviceRetirementAcknowledgement({
    accessToken: 'x'.repeat(32), acknowledgingRegistration: registration,
    credentialBinding: binding, acknowledgement, fetcher
  })
  assert.equal(reference.acknowledgementId, acknowledgement.acknowledgementId)
  assert.equal(reference.digest, hash(acknowledgement))
  assert.equal(calls.filter(call => call.startsWith('POST ')).length, 1)
  assert.equal(calls.filter(call => call.includes('/' + fileId)).length, 1)
})

test('reuses an existing identical retirement acknowledgement without another upload', async () => {
  const { binding, acknowledgement } = await fixture()
  const { fetcher, calls } = mockFetcher(acknowledgement, true)
  const reference = await publishGoogleDriveAccountDeviceRetirementAcknowledgement({
    accessToken: 'x'.repeat(32), acknowledgingRegistration: registration,
    credentialBinding: binding, acknowledgement, fetcher
  })
  assert.equal(reference.finalizationId, acknowledgement.finalizationId)
  assert.equal(calls.filter(call => call.startsWith('POST ')).length, 0)
})

test('rejects duplicate acknowledgements for one retired and acknowledging generation pair', async () => {
  const { acknowledgement } = await fixture()
  const file = metadata(acknowledgement)
  const fetcher: typeof fetch = async () => new Response(JSON.stringify({
    files: [file, { ...file, id: 'ZyXwVuTsRqPoNmLkJiHgFe' }]
  }), { status: 200 })
  await assert.rejects(listGoogleDriveAccountDeviceRetirementAcknowledgements({
    accessToken: 'x'.repeat(32), workspaceId, fetcher
  }), /Duplicate retirement acknowledgement identities/)
})
