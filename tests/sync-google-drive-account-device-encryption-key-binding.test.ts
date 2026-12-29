import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto'
import { test } from 'node:test'
import {
  createGoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import {
  createGoogleDriveAccountDeviceEncryptionKeyBinding,
  verifyGoogleDriveAccountDeviceEncryptionKeyBinding
} from '../src/main/database/sync-google-drive-account-device-encryption-key-binding.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'

const registration: GoogleDriveAccountDeviceRegistration = {
  protocolVersion: 1,
  workspaceId: 'dbdbaea1-0a64-4c56-94c8-2ec6d29c6f80',
  deviceId: '95f78a37-5041-43c1-80a3-99b7729e58fd',
  registrationGeneration: 1,
  deviceName: 'Test computer',
  supportedEntityTypes: ['business_day', 'transaction'],
  registeredAt: '2026-12-29T10:00:00.000Z'
}

async function createBindings(): Promise<{
  signing: { publicKey: KeyObject; privateKey: KeyObject }
  signingBinding: Awaited<ReturnType<typeof createGoogleDriveAccountDeviceCredentialBinding>>
  encryption: { publicKey: KeyObject; privateKey: KeyObject }
  binding: Awaited<ReturnType<typeof createGoogleDriveAccountDeviceEncryptionKeyBinding>>
}> {
  const signing = generateKeyPairSync('ed25519')
  const encryption = generateKeyPairSync('x25519')
  const signingPublicKeyDerBase64 = signing.publicKey
    .export({ format: 'der', type: 'spki' }).toString('base64')
  const signingBinding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration,
    publicKeyDerBase64: signingPublicKeyDerBase64,
    createdAt: registration.registeredAt,
    signMessage: async message => cryptoSign(
      null,
      Buffer.concat([Buffer.from('BMC-DEVICE-SIGNATURE-V1:'), Buffer.from(message)]),
      signing.privateKey
    ).toString('base64url')
  })
  const encryptionPublicKeyDerBase64 = encryption.publicKey
    .export({ format: 'der', type: 'spki' }).toString('base64')
  const binding = await createGoogleDriveAccountDeviceEncryptionKeyBinding({
    registration,
    signingBinding,
    encryptionPublicKeyDerBase64,
    createdAt: registration.registeredAt,
    signMessage: async message => cryptoSign(null, Buffer.concat([Buffer.from('BMC-ACCOUNT-ENCRYPTION-KEY-BINDING-V1:'), Buffer.from(message)]), signing.privateKey).toString('base64url')
  })
  return { signing, signingBinding, encryption, binding }
}

test('account encryption public key is signed by the registered device identity', async () => {
  const { signingBinding, binding } = await createBindings()
  assert.equal(verifyGoogleDriveAccountDeviceEncryptionKeyBinding({
    registration, signingBinding, binding
  }), true)
})

test('account encryption key binding rejects modified public keys and signatures', async () => {
  const { signingBinding, binding } = await createBindings()
  const modified = {
    ...binding,
    encryptionKeyFingerprintSha256: '0'.repeat(64)
  }
  assert.equal(verifyGoogleDriveAccountDeviceEncryptionKeyBinding({
    registration, signingBinding, binding: modified
  }), false)
  const alteredSignature = {
    ...binding,
    signatureBase64Url: 'A'.repeat(86)
  }
  assert.equal(verifyGoogleDriveAccountDeviceEncryptionKeyBinding({
    registration, signingBinding, binding: alteredSignature
  }), false)
})

test('account encryption key binding rejects a different registration or signing credential', async () => {
  const { signingBinding, binding } = await createBindings()
  const otherRegistration = { ...registration, deviceName: 'Different computer' }
  assert.equal(verifyGoogleDriveAccountDeviceEncryptionKeyBinding({
    registration: otherRegistration, signingBinding, binding
  }), false)
  const other = await createBindings()
  assert.equal(verifyGoogleDriveAccountDeviceEncryptionKeyBinding({
    registration, signingBinding: other.signingBinding, binding
  }), false)
})

test('account encryption key binding rejects a non-X25519 public key', async () => {
  const signing = generateKeyPairSync('ed25519')
  const signingBinding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration,
    publicKeyDerBase64: signing.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    createdAt: registration.registeredAt,
    signMessage: async message => cryptoSign(
      null,
      Buffer.concat([Buffer.from('BMC-DEVICE-SIGNATURE-V1:'), Buffer.from(message)]),
      signing.privateKey
    ).toString('base64url')
  })
  const wrongKey = generateKeyPairSync('ed25519').publicKey
    .export({ format: 'der', type: 'spki' }).toString('base64')
  await assert.rejects(
    createGoogleDriveAccountDeviceEncryptionKeyBinding({
      registration,
      signingBinding,
      encryptionPublicKeyDerBase64: wrongKey,
      createdAt: registration.registeredAt,
      signMessage: async message => cryptoSign(null, Buffer.concat([Buffer.from('BMC-ACCOUNT-ENCRYPTION-KEY-BINDING-V1:'), Buffer.from(message)]), signing.privateKey).toString('base64url')
    }),
    /must be a valid X25519/
  )
})
