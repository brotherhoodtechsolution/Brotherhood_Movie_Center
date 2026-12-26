import assert from 'node:assert/strict'
import test from 'node:test'
import {
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject
} from 'node:crypto'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'
import {
  type GoogleDriveAccountDeviceCredentialBinding,
  buildGoogleDriveAccountDeviceCredentialBindingBody,
  createGoogleDriveAccountDeviceCredentialBinding,
  verifyGoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'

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

function makeKeyPair(): { privateKey: KeyObject; publicKeyDerBase64: string } {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey,
    publicKeyDerBase64: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  }
}

async function createBinding(
  source = registration,
  keys = makeKeyPair(),
  createdAt = '2026-12-26T12:05:00.000Z'
): Promise<{ binding: GoogleDriveAccountDeviceCredentialBinding; keys: ReturnType<typeof makeKeyPair> }> {
  const binding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration: source,
    publicKeyDerBase64: keys.publicKeyDerBase64,
    createdAt,
    signMessage: async message => cryptoSign(
      null, Buffer.concat([CONTEXT, Buffer.from(message)]), keys.privateKey
    ).toString('base64url')
  })
  return { binding, keys }
}

test('creates a deterministic identity body bound to registration and Ed25519 fingerprint', () => {
  const keys = makeKeyPair()
  const first = buildGoogleDriveAccountDeviceCredentialBindingBody({
    registration, publicKeyDerBase64: keys.publicKeyDerBase64,
    createdAt: '2026-12-26T12:05:00.000Z'
  })
  const second = buildGoogleDriveAccountDeviceCredentialBindingBody({
    registration, publicKeyDerBase64: keys.publicKeyDerBase64,
    createdAt: '2026-12-26T12:05:00.000Z'
  })
  assert.deepEqual(first, second)
  assert.match(first.bindingId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.match(first.keyFingerprintSha256, /^[a-f0-9]{64}$/)
  assert.match(first.registrationDigest, /^[a-f0-9]{64}$/)
})

test('creates and verifies a signed binding for the exact registration', async () => {
  const { binding } = await createBinding()
  assert.equal(verifyGoogleDriveAccountDeviceCredentialBinding({ registration, binding }), true)
})

test('rejects a binding replayed against another device registration', async () => {
  const { binding } = await createBinding()
  const otherRegistration = { ...registration, deviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }
  assert.equal(verifyGoogleDriveAccountDeviceCredentialBinding({
    registration: otherRegistration, binding
  }), false)
})

test('rejects a modified public key, fingerprint, signature, or registration digest', async () => {
  const { binding, keys } = await createBinding()
  const otherKeys = makeKeyPair()
  assert.equal(verifyGoogleDriveAccountDeviceCredentialBinding({
    registration, binding: { ...binding, publicKeyDerBase64: otherKeys.publicKeyDerBase64 }
  }), false)
  assert.equal(verifyGoogleDriveAccountDeviceCredentialBinding({
    registration, binding: { ...binding, keyFingerprintSha256: 'f'.repeat(64) }
  }), false)
  assert.equal(verifyGoogleDriveAccountDeviceCredentialBinding({
    registration, binding: { ...binding, signatureBase64Url: 'A'.repeat(86) }
  }), false)
  assert.equal(verifyGoogleDriveAccountDeviceCredentialBinding({
    registration, binding: { ...binding, registrationDigest: 'f'.repeat(64) }
  }), false)
  assert.ok(keys.privateKey)
})

test('rejects invalid key material and a binding timestamp before registration', async () => {
  const keys = makeKeyPair()
  assert.throws(() => buildGoogleDriveAccountDeviceCredentialBindingBody({
    registration, publicKeyDerBase64: 'not-a-key',
    createdAt: '2026-12-26T12:05:00.000Z'
  }), /public key encoding is invalid/)
  assert.throws(() => buildGoogleDriveAccountDeviceCredentialBindingBody({
    registration, publicKeyDerBase64: keys.publicKeyDerBase64,
    createdAt: '2026-12-26T11:59:59.000Z'
  }), /cannot predate/)
})
