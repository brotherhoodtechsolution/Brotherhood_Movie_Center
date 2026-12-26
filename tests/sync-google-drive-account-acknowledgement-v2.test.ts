import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'
import {
  createGoogleDriveAccountDeviceCredentialBinding,
  type GoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import {
  buildGoogleDriveAccountDeviceAcknowledgementV2Body,
  createGoogleDriveAccountDeviceAcknowledgementV2,
  verifyGoogleDriveAccountDeviceAcknowledgementV2
} from '../src/main/database/sync-google-drive-account-acknowledgement-v2.ts'

const registration: GoogleDriveAccountDeviceRegistration = {
  protocolVersion: 1,
  workspaceId: '33333333-3333-4333-8333-333333333333',
  deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  registrationGeneration: 1,
  deviceName: 'Main Computer',
  supportedEntityTypes: ['bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'],
  registeredAt: '2026-12-26T12:00:00.000Z'
}
const originDeviceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const DEVICE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const ACK_CONTEXT = Buffer.from('BMC-ACCOUNT-ACKNOWLEDGEMENT-V2:', 'utf8')

function makeKeyPair(): { privateKey: KeyObject; publicKeyDerBase64: string } {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey,
    publicKeyDerBase64: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  }
}

async function setup(): Promise<{
  keys: ReturnType<typeof makeKeyPair>
  binding: GoogleDriveAccountDeviceCredentialBinding
}> {
  const keys = makeKeyPair()
  const binding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration,
    publicKeyDerBase64: keys.publicKeyDerBase64,
    createdAt: '2026-12-26T12:05:00.000Z',
    signMessage: async message => cryptoSign(
      null, Buffer.concat([DEVICE_CONTEXT, Buffer.from(message)]), keys.privateKey
    ).toString('base64url')
  })
  return { keys, binding }
}

test('creates and verifies a signed v2 acknowledgement bound to the exact registration credential', async () => {
  const { keys, binding } = await setup()
  const acknowledgement = await createGoogleDriveAccountDeviceAcknowledgementV2({
    registration, credentialBinding: binding, originDeviceId,
    highestContiguousSequence: 12, createdAt: '2026-12-26T12:10:00.000Z',
    signMessage: async message => cryptoSign(
      null, Buffer.concat([ACK_CONTEXT, Buffer.from(message)]), keys.privateKey
    ).toString('base64url')
  })
  assert.equal(acknowledgement.protocolVersion, 2)
  assert.equal(acknowledgement.registrationGeneration, registration.registrationGeneration)
  assert.equal(acknowledgement.credentialBindingId, binding.bindingId)
  assert.equal(acknowledgement.credentialFingerprintSha256, binding.keyFingerprintSha256)
  assert.equal(verifyGoogleDriveAccountDeviceAcknowledgementV2({
    registration, credentialBinding: binding, acknowledgement
  }), true)
})

test('rejects changes to every signed identity, origin, sequence, timestamp, and signature field', async () => {
  const { keys, binding } = await setup()
  const acknowledgement = await createGoogleDriveAccountDeviceAcknowledgementV2({
    registration, credentialBinding: binding, originDeviceId,
    highestContiguousSequence: 12, createdAt: '2026-12-26T12:10:00.000Z',
    signMessage: async message => cryptoSign(
      null, Buffer.concat([ACK_CONTEXT, Buffer.from(message)]), keys.privateKey
    ).toString('base64url')
  })
  const mutations = [
    { workspaceId: '44444444-4444-4444-8444-444444444444' },
    { acknowledgingDeviceId: originDeviceId },
    { registrationGeneration: 2 },
    { credentialBindingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
    { credentialFingerprintSha256: 'f'.repeat(64) },
    { originDeviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
    { highestContiguousSequence: 13 },
    { createdAt: '2026-12-26T12:11:00.000Z' },
    { signatureBase64Url: 'A'.repeat(86) }
  ]
  for (const mutation of mutations) {
    assert.equal(verifyGoogleDriveAccountDeviceAcknowledgementV2({
      registration, credentialBinding: binding,
      acknowledgement: { ...acknowledgement, ...mutation }
    }), false)
  }
})

test('rejects a credential binding from another registration and a pre-registration timestamp', async () => {
  const { binding } = await setup()
  const otherRegistration = { ...registration, deviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }
  assert.throws(() => buildGoogleDriveAccountDeviceAcknowledgementV2Body({
    registration: otherRegistration, credentialBinding: binding,
    originDeviceId, highestContiguousSequence: 1, createdAt: '2026-12-26T12:10:00.000Z'
  }), /invalid account device registration or signed credential/)
  assert.throws(() => buildGoogleDriveAccountDeviceAcknowledgementV2Body({
    registration, credentialBinding: binding,
    originDeviceId, highestContiguousSequence: 1, createdAt: '2026-12-26T11:59:59.000Z'
  }), /cannot predate/)
})

test('rejects self-acknowledgement, invalid sequence, and invalid origin', async () => {
  const { binding } = await setup()
  assert.throws(() => buildGoogleDriveAccountDeviceAcknowledgementV2Body({
    registration, credentialBinding: binding, originDeviceId: registration.deviceId,
    highestContiguousSequence: 1, createdAt: '2026-12-26T12:10:00.000Z'
  }), /origin or sequence is invalid/)
  assert.throws(() => buildGoogleDriveAccountDeviceAcknowledgementV2Body({
    registration, credentialBinding: binding, originDeviceId,
    highestContiguousSequence: 0, createdAt: '2026-12-26T12:10:00.000Z'
  }), /origin or sequence is invalid/)
})
