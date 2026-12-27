import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import test from 'node:test'
import {
  createGoogleDriveAccountDeviceCredentialBinding,
  type GoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'
import {
  createGoogleDriveAccountDeviceRetirementAcknowledgement,
  verifyGoogleDriveAccountDeviceRetirementAcknowledgement
} from '../src/main/database/sync-google-drive-account-device-retirement-acknowledgement.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const acknowledgingDeviceId = '22222222-2222-4222-8222-222222222222'
const retiredDeviceId = '33333333-3333-4333-8333-333333333333'
const DEVICE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const ACK_CONTEXT = Buffer.from('BMC-ACCOUNT-DEVICE-RETIREMENT-ACKNOWLEDGEMENT-V1:', 'utf8')
const registration: GoogleDriveAccountDeviceRegistration = {
  protocolVersion: 1, workspaceId, deviceId: acknowledgingDeviceId,
  registrationGeneration: 1, deviceName: 'Receiver Computer',
  supportedEntityTypes: ['business_day', 'transaction'],
  registeredAt: '2026-12-26T10:00:00.000Z'
}

async function fixture(): Promise<{
  binding: GoogleDriveAccountDeviceCredentialBinding
  signAcknowledgement: (message: Uint8Array) => Promise<string>
}> {
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const signBinding = async (message: Uint8Array): Promise<string> =>
    cryptoSign(null, Buffer.concat([DEVICE_CONTEXT, Buffer.from(message)]), pair.privateKey).toString('base64url')
  const signAcknowledgement = async (message: Uint8Array): Promise<string> =>
    cryptoSign(null, Buffer.concat([ACK_CONTEXT, Buffer.from(message)]), pair.privateKey).toString('base64url')
  const binding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration, publicKeyDerBase64, createdAt: registration.registeredAt,
    signMessage: signBinding
  })
  return { binding, signAcknowledgement }
}

test('creates and verifies a signed retirement acknowledgement for sequence zero', async () => {
  const { binding, signAcknowledgement } = await fixture()
  const input = {
    acknowledgingRegistration: registration,
    credentialBinding: binding,
    retiredDeviceId,
    retiredRegistrationGeneration: 1,
    finalizationId: '44444444-4444-4444-8444-444444444444',
    finalizationDigest: 'a'.repeat(64),
    finalSequence: 0,
    createdAt: '2026-12-27T10:00:00.000Z',
    signMessage: signAcknowledgement
  }
  const first = await createGoogleDriveAccountDeviceRetirementAcknowledgement(input)
  const retry = await createGoogleDriveAccountDeviceRetirementAcknowledgement(input)
  assert.deepEqual(first, retry)
  assert.equal(verifyGoogleDriveAccountDeviceRetirementAcknowledgement({
    acknowledgingRegistration: registration, credentialBinding: binding, acknowledgement: first
  }), true)
})

test('binds acknowledgement identity to the retired generation and finalization digest', async () => {
  const { binding, signAcknowledgement } = await fixture()
  const acknowledgement = await createGoogleDriveAccountDeviceRetirementAcknowledgement({
    acknowledgingRegistration: registration, credentialBinding: binding,
    retiredDeviceId, retiredRegistrationGeneration: 1,
    finalizationId: '44444444-4444-4444-8444-444444444444',
    finalizationDigest: 'b'.repeat(64), finalSequence: 9,
    createdAt: '2026-12-27T10:00:00.000Z', signMessage: signAcknowledgement
  })
  for (const altered of [
    { ...acknowledgement, retiredRegistrationGeneration: 2 },
    { ...acknowledgement, finalizationDigest: 'c'.repeat(64) },
    { ...acknowledgement, finalSequence: 10 },
    { ...acknowledgement, signatureBase64Url: 'A'.repeat(86) }
  ]) {
    assert.equal(verifyGoogleDriveAccountDeviceRetirementAcknowledgement({
      acknowledgingRegistration: registration, credentialBinding: binding, acknowledgement: altered
    }), false)
  }
})

test('rejects self-acknowledgement and invalid finalization identity', async () => {
  const { binding, signAcknowledgement } = await fixture()
  const base = {
    acknowledgingRegistration: registration, credentialBinding: binding,
    retiredDeviceId, retiredRegistrationGeneration: 1,
    finalizationId: '44444444-4444-4444-8444-444444444444',
    finalizationDigest: 'd'.repeat(64), finalSequence: 1,
    createdAt: '2026-12-27T10:00:00.000Z', signMessage: signAcknowledgement
  }
  await assert.rejects(createGoogleDriveAccountDeviceRetirementAcknowledgement({
    ...base, retiredDeviceId: acknowledgingDeviceId
  }), /target or finalization identity is invalid/)
  await assert.rejects(createGoogleDriveAccountDeviceRetirementAcknowledgement({
    ...base, finalizationDigest: 'not-a-digest'
  }), /target or finalization identity is invalid/)
})
