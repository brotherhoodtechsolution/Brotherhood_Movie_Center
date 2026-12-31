import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto'
import test from 'node:test'
import { createGoogleDriveAccountDeviceCredentialBinding } from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import { createGoogleDriveAccountDeviceEncryptionKeyBinding } from '../src/main/database/sync-google-drive-account-device-encryption-key-binding.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'
import {
  createAccountUserSyncEvent,
  decryptAccountUserSyncEvent,
  verifyAccountUserSyncEvent,
  type AccountUserSyncPayload,
  type AccountUserSyncEvent
} from '../src/main/database/sync-account-user-event.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const senderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const recipientId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

async function makeDevice(deviceId: string, deviceName: string): Promise<{
  registration: GoogleDriveAccountDeviceRegistration
  signing: { publicKey: KeyObject; privateKey: KeyObject }
  encryption: { publicKey: KeyObject; privateKey: KeyObject }
  signingBinding: Awaited<ReturnType<typeof createGoogleDriveAccountDeviceCredentialBinding>>
  encryptionBinding: Awaited<ReturnType<typeof createGoogleDriveAccountDeviceEncryptionKeyBinding>>
}> {
  const registration: GoogleDriveAccountDeviceRegistration = {
    protocolVersion: 1, workspaceId, deviceId, registrationGeneration: 1, deviceName,
    supportedEntityTypes: ['business_day', 'transaction'], registeredAt: '2026-12-29T10:00:00.000Z'
  }
  const signing = generateKeyPairSync('ed25519')
  const encryption = generateKeyPairSync('x25519')
  const signingBinding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration,
    publicKeyDerBase64: signing.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    createdAt: registration.registeredAt,
    signMessage: async message => cryptoSign(null, Buffer.concat([Buffer.from('BMC-DEVICE-SIGNATURE-V1:'), Buffer.from(message)]), signing.privateKey).toString('base64url')
  })
  const encryptionBinding = await createGoogleDriveAccountDeviceEncryptionKeyBinding({
    registration, signingBinding,
    encryptionPublicKeyDerBase64: encryption.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    createdAt: registration.registeredAt,
    signMessage: async message => cryptoSign(null, Buffer.concat([Buffer.from('BMC-ACCOUNT-ENCRYPTION-KEY-BINDING-V1:'), Buffer.from(message)]), signing.privateKey).toString('base64url')
  })
  return { registration, signing, encryption, signingBinding, encryptionBinding }
}

const payload: AccountUserSyncPayload = {
  syncId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', revision: 3,
  parentRevision: 2, parentDigestSha256: 'a'.repeat(64), snapshot: false,
  actorSyncId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', action: 'create',
  username: 'cashier1', role: 'cashier', isActive: true,
  passwordHash: 'scrypt:' + '1'.repeat(32) + ':' + '2'.repeat(128),
  createdAt: '2026-12-28T09:00:00.000Z', updatedAt: '2026-12-29T10:00:00.000Z'
}

type DeviceFixture = Awaited<ReturnType<typeof makeDevice>>

async function createEvent(): Promise<{ sender: DeviceFixture; recipient: DeviceFixture; event: AccountUserSyncEvent }> {
  const sender = await makeDevice(senderId, 'Sender')
  const recipient = await makeDevice(recipientId, 'Recipient')
  const event = await createAccountUserSyncEvent({
    workspaceId, senderRegistration: sender.registration, senderSigningBinding: sender.signingBinding,
    recipientRegistration: recipient.registration, recipientSigningBinding: recipient.signingBinding,
    recipientEncryptionBinding: recipient.encryptionBinding, payload, createdAt: '2026-12-29T10:01:00.000Z',
    signMessage: async message => cryptoSign(null, Buffer.concat([Buffer.from('BMC-ACCOUNT-USER-EVENT-V1:'), Buffer.from(message)]), sender.signing.privateKey).toString('base64url')
  })
  return { sender, recipient, event }
}

test('account user event is signed, recipient-bound and decrypts to the exact account payload', async () => {
  const { sender, recipient, event } = await createEvent()
  const verified = verifyAccountUserSyncEvent({
    event, senderRegistration: sender.registration, senderSigningBinding: sender.signingBinding,
    recipientRegistration: recipient.registration, recipientSigningBinding: recipient.signingBinding,
    recipientEncryptionBinding: recipient.encryptionBinding
  })
  const opened = decryptAccountUserSyncEvent({
    event: verified, recipientPrivateKey: recipient.encryption.privateKey, expectedRecipientDeviceId: recipientId
  })
  assert.deepEqual(opened, payload)
})

test('account user event rejects ciphertext tampering and altered signatures', async () => {
  const { sender, recipient, event } = await createEvent()
  const changedCiphertext = { ...event, encryptedEnvelopeBase64: event.encryptedEnvelopeBase64.slice(0, -4) + 'AAAA' }
  assert.throws(() => verifyAccountUserSyncEvent({
    event: changedCiphertext, senderRegistration: sender.registration, senderSigningBinding: sender.signingBinding,
    recipientRegistration: recipient.registration, recipientSigningBinding: recipient.signingBinding,
    recipientEncryptionBinding: recipient.encryptionBinding
  }), /signature, recipient, or device registration is invalid/)
  const changedSignature = { ...event, signatureBase64Url: 'A'.repeat(86) }
  assert.throws(() => verifyAccountUserSyncEvent({
    event: changedSignature, senderRegistration: sender.registration, senderSigningBinding: sender.signingBinding,
    recipientRegistration: recipient.registration, recipientSigningBinding: recipient.signingBinding,
    recipientEncryptionBinding: recipient.encryptionBinding
  }), /signature is invalid/)
})

test('account user event cannot be decrypted on a different device', async () => {
  const { recipient, event } = await createEvent()
  const other = await makeDevice('dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'Other')
  assert.throws(() => decryptAccountUserSyncEvent({
    event, recipientPrivateKey: other.encryption.privateKey, expectedRecipientDeviceId: other.registration.deviceId
  }), /addressed to a different computer/)
  assert.throws(() => decryptAccountUserSyncEvent({
    event, recipientPrivateKey: recipient.encryption.privateKey, expectedRecipientDeviceId: senderId
  }), /addressed to a different computer/)
})

test('account user event rejects invalid password verifier payloads', async () => {
  const sender = await makeDevice(senderId, 'Sender')
  const recipient = await makeDevice(recipientId, 'Recipient')
  await assert.rejects(createAccountUserSyncEvent({
    workspaceId, senderRegistration: sender.registration, senderSigningBinding: sender.signingBinding,
    recipientRegistration: recipient.registration, recipientSigningBinding: recipient.signingBinding,
    recipientEncryptionBinding: recipient.encryptionBinding, payload: { ...payload, passwordHash: 'plaintext-password' },
    createdAt: '2026-12-29T10:01:00.000Z', signMessage: async () => 'A'.repeat(86)
  }), /payload failed protocol validation/)
})