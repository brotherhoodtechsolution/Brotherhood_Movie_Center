import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import test from 'node:test'
import {
  createGoogleDriveAccountDeviceCredentialBinding,
  type GoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'
import {
  createGoogleDriveAccountDeviceRetirementFinalization,
  type GoogleDriveAccountDeviceRetirementFinalization
} from '../src/main/database/sync-google-drive-account-device-retirement-finalization.ts'
import {
  listGoogleDriveAccountDeviceRetirementFinalizations,
  publishGoogleDriveAccountDeviceRetirementFinalization
} from '../src/main/database/sync-google-drive-account-device-retirement-finalization-transport.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const deviceId = '22222222-2222-4222-8222-222222222222'
const fileId = 'AbCdEfGhIjKlMnOpQrStUv'
const registration: GoogleDriveAccountDeviceRegistration = {
  protocolVersion: 1,
  workspaceId,
  deviceId,
  registrationGeneration: 1,
  deviceName: 'Main Computer',
  supportedEntityTypes: ['business_day', 'transaction'],
  registeredAt: '2026-12-26T10:00:00.000Z'
}
const DEVICE_SIGNATURE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const FINALIZATION_CONTEXT = Buffer.from('BMC-ACCOUNT-DEVICE-RETIREMENT-FINALIZATION-V1:', 'utf8')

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
  finalization: GoogleDriveAccountDeviceRetirementFinalization
}> {
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const signBindingMessage = async (message: Uint8Array): Promise<string> =>
    cryptoSign(null, Buffer.concat([DEVICE_SIGNATURE_CONTEXT, Buffer.from(message)]), pair.privateKey).toString('base64url')
  const signFinalizationMessage = async (message: Uint8Array): Promise<string> =>
    cryptoSign(null, Buffer.concat([FINALIZATION_CONTEXT, Buffer.from(message)]), pair.privateKey).toString('base64url')
  const binding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration, publicKeyDerBase64, createdAt: registration.registeredAt, signMessage: signBindingMessage
  })
  const finalization = await createGoogleDriveAccountDeviceRetirementFinalization({
    registration, credentialBinding: binding, priorCheckpointSequence: 0,
    finalSequence: 4, journalDigest: 'a'.repeat(64),
    finalizedAt: '2026-12-27T10:00:00.000Z', signMessage: signFinalizationMessage
  })
  return { binding, finalization }
}

function metadata(finalization: GoogleDriveAccountDeviceRetirementFinalization): Record<string, unknown> {
  const digest = hash(finalization)
  return {
    id: fileId,
    name: 'bmc-device-retirement-finalization-v1-' + deviceId + '-g1-' + finalization.finalizationId + '.json',
    mimeType: 'application/json',
    trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center',
      workspaceId,
      recordType: 'device-retirement-finalization',
      deviceId,
      registrationGeneration: '1',
      finalizationId: finalization.finalizationId,
      digest
    }
  }
}

function createFetcher(finalization: GoogleDriveAccountDeviceRetirementFinalization, existing: boolean): { fetcher: typeof fetch; calls: string[] } {
  const file = metadata(finalization)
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
      return new Response(JSON.stringify(finalization), { status: 200 })
    }
    return new Response(JSON.stringify({ error: 'unexpected request' }), { status: 500 })
  }
  return { fetcher, calls }
}

test('publishes a signed retirement finalization and verifies the uploaded cloud record', async () => {
  const { binding, finalization } = await fixture()
  const { fetcher, calls } = createFetcher(finalization, false)
  const reference = await publishGoogleDriveAccountDeviceRetirementFinalization({
    accessToken: 'x'.repeat(32), registration, credentialBinding: binding, finalization, fetcher
  })
  assert.equal(reference.fileId, fileId)
  assert.equal(reference.finalizationId, finalization.finalizationId)
  assert.equal(reference.digest, hash(finalization))
  assert.equal(calls.filter(call => call.startsWith('POST ')).length, 1)
  assert.equal(calls.filter(call => call.includes('/' + fileId)).length, 1)
})

test('retries an existing identical finalization without creating a duplicate cloud record', async () => {
  const { binding, finalization } = await fixture()
  const { fetcher, calls } = createFetcher(finalization, true)
  const reference = await publishGoogleDriveAccountDeviceRetirementFinalization({
    accessToken: 'x'.repeat(32), registration, credentialBinding: binding, finalization, fetcher
  })
  assert.equal(reference.finalizationId, finalization.finalizationId)
  assert.equal(calls.filter(call => call.startsWith('POST ')).length, 0)
  assert.equal(calls.filter(call => call.includes('/' + fileId)).length, 1)
})

test('lists immutable retirement finalizations and rejects duplicate device generations', async () => {
  const { finalization } = await fixture()
  const file = metadata(finalization)
  const fetcher: typeof fetch = async () =>
    new Response(JSON.stringify({ files: [file, { ...file, id: 'ZyXwVuTsRqPoNmLkJiHgFe' }] }), { status: 200 })
  await assert.rejects(listGoogleDriveAccountDeviceRetirementFinalizations({
    accessToken: 'x'.repeat(32), workspaceId, fetcher
  }), /Duplicate account retirement finalizations/)
})
