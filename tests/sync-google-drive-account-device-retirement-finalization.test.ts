import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import test from 'node:test'
import {
  createGoogleDriveAccountDeviceCredentialBinding,
  type GoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'
import {
  createGoogleDriveAccountDeviceRetirementFinalization,
  verifyGoogleDriveAccountDeviceRetirementFinalization
} from '../src/main/database/sync-google-drive-account-device-retirement-finalization.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const deviceId = '22222222-2222-4222-8222-222222222222'
const registration: GoogleDriveAccountDeviceRegistration = {
  protocolVersion: 1,
  workspaceId,
  deviceId,
  registrationGeneration: 1,
  deviceName: 'Main Computer',
  supportedEntityTypes: ['business_day', 'transaction'],
  registeredAt: '2026-12-26T10:00:00.000Z'
}
const SIGNATURE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')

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

async function credentialFixture(): Promise<{
  binding: GoogleDriveAccountDeviceCredentialBinding
  signMessage: (message: Uint8Array) => Promise<string>
}> {
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const signMessage = async (message: Uint8Array) =>
    cryptoSign(null, Buffer.concat([SIGNATURE_CONTEXT, Buffer.from(message)]), pair.privateKey).toString('base64url')
  const binding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration,
    publicKeyDerBase64,
    createdAt: registration.registeredAt,
    signMessage
  })
  return { binding, signMessage }
}

test('creates and verifies a device-signed retirement finalization bound to its registration', async () => {
  const { binding, signMessage } = await credentialFixture()
  const input = {
    registration,
    credentialBinding: binding,
    priorCheckpointSequence: 12,
    finalSequence: 19,
    journalDigest: 'a'.repeat(64),
    finalizedAt: '2026-12-27T10:00:00.000Z',
    signMessage
  }
  const first = await createGoogleDriveAccountDeviceRetirementFinalization(input)
  const retry = await createGoogleDriveAccountDeviceRetirementFinalization(input)
  assert.deepEqual(first, retry)
  assert.equal(verifyGoogleDriveAccountDeviceRetirementFinalization({
    registration, credentialBinding: binding, finalization: first
  }), true)
})

test('rejects a finalization whose sequence moves behind its checkpoint baseline', async () => {
  const { binding, signMessage } = await credentialFixture()
  await assert.rejects(createGoogleDriveAccountDeviceRetirementFinalization({
    registration,
    credentialBinding: binding,
    priorCheckpointSequence: 13,
    finalSequence: 12,
    journalDigest: 'a'.repeat(64),
    finalizedAt: '2026-12-27T10:00:00.000Z',
    signMessage
  }), /sequence range is invalid/)
})

test('rejects a finalization without a valid registered signing credential', async () => {
  const { binding, signMessage } = await credentialFixture()
  const invalidBinding = { ...binding, signatureBase64Url: 'A'.repeat(86) }
  await assert.rejects(createGoogleDriveAccountDeviceRetirementFinalization({
    registration,
    credentialBinding: invalidBinding,
    priorCheckpointSequence: 0,
    finalSequence: 0,
    journalDigest: 'a'.repeat(64),
    finalizedAt: '2026-12-27T10:00:00.000Z',
    signMessage
  }), /verified signed device credential/)
})

test('rejects tampered final sequence, journal digest, and signature', async () => {
  const { binding, signMessage } = await credentialFixture()
  const finalization = await createGoogleDriveAccountDeviceRetirementFinalization({
    registration,
    credentialBinding: binding,
    priorCheckpointSequence: 0,
    finalSequence: 3,
    journalDigest: 'b'.repeat(64),
    finalizedAt: '2026-12-27T10:00:00.000Z',
    signMessage
  })
  for (const altered of [
    { ...finalization, finalSequence: 4 },
    { ...finalization, journalDigest: 'c'.repeat(64) },
    { ...finalization, signatureBase64Url: 'A'.repeat(86) }
  ]) {
    assert.equal(verifyGoogleDriveAccountDeviceRetirementFinalization({
      registration, credentialBinding: binding, finalization: altered
    }), false)
  }
})

test('rejects finalization replayed against another registration generation', async () => {
  const { binding, signMessage } = await credentialFixture()
  const finalization = await createGoogleDriveAccountDeviceRetirementFinalization({
    registration,
    credentialBinding: binding,
    priorCheckpointSequence: 0,
    finalSequence: 1,
    journalDigest: 'd'.repeat(64),
    finalizedAt: '2026-12-27T10:00:00.000Z',
    signMessage
  })
  const otherGeneration = { ...registration, registrationGeneration: 2 }
  assert.equal(verifyGoogleDriveAccountDeviceRetirementFinalization({
    registration: otherGeneration, credentialBinding: binding, finalization
  }), false)
})
