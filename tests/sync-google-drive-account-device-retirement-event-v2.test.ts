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
  type GoogleDriveAccountDeviceRetirementFinalization
} from '../src/main/database/sync-google-drive-account-device-retirement-finalization.ts'
import {
  createGoogleDriveAccountDeviceRetirementEventV2,
  verifyGoogleDriveAccountDeviceRetirementEventV2
} from '../src/main/database/sync-google-drive-account-device-retirement-event-v2.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const deviceId = '22222222-2222-4222-8222-222222222222'
const DEVICE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const FINALIZATION_CONTEXT = Buffer.from('BMC-ACCOUNT-DEVICE-RETIREMENT-FINALIZATION-V1:', 'utf8')
const EVENT_CONTEXT = Buffer.from('BMC-ACCOUNT-DEVICE-RETIREMENT-EVENT-V2:', 'utf8')
const registration: GoogleDriveAccountDeviceRegistration = {
  protocolVersion: 1, workspaceId, deviceId, registrationGeneration: 1,
  deviceName: 'Retiring Computer', supportedEntityTypes: ['business_day', 'transaction'],
  registeredAt: '2026-12-26T10:00:00.000Z'
}

async function fixture(): Promise<{
  binding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
  signEvent: (message: Uint8Array) => Promise<string>
}> {
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const signBinding = async (message: Uint8Array): Promise<string> =>
    cryptoSign(null, Buffer.concat([DEVICE_CONTEXT, Buffer.from(message)]), pair.privateKey).toString('base64url')
  const signFinalization = async (message: Uint8Array): Promise<string> =>
    cryptoSign(null, Buffer.concat([FINALIZATION_CONTEXT, Buffer.from(message)]), pair.privateKey).toString('base64url')
  const signEvent = async (message: Uint8Array): Promise<string> =>
    cryptoSign(null, Buffer.concat([EVENT_CONTEXT, Buffer.from(message)]), pair.privateKey).toString('base64url')
  const binding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration, publicKeyDerBase64, createdAt: registration.registeredAt, signMessage: signBinding
  })
  const finalization = await createGoogleDriveAccountDeviceRetirementFinalization({
    registration, credentialBinding: binding, priorCheckpointSequence: 2,
    finalSequence: 5, journalDigest: 'a'.repeat(64),
    finalizedAt: '2026-12-27T09:00:00.000Z', signMessage: signFinalization
  })
  return { binding, finalization, signEvent }
}

test('creates and verifies a signed v2 retirement event tied to its finalization', async () => {
  const { binding, finalization, signEvent } = await fixture()
  const input = {
    registration, credentialBinding: binding, finalization,
    occurredAt: '2026-12-27T10:00:00.000Z', signMessage: signEvent
  }
  const first = await createGoogleDriveAccountDeviceRetirementEventV2(input)
  const retry = await createGoogleDriveAccountDeviceRetirementEventV2(input)
  assert.deepEqual(first, retry)
  assert.equal(first.protocolVersion, 2)
  assert.equal(first.finalSequence, finalization.finalSequence)
  assert.equal(verifyGoogleDriveAccountDeviceRetirementEventV2({
    registration, credentialBinding: binding, finalization, event: first
  }), true)
})

test('rejects a retirement event that predates finalization', async () => {
  const { binding, finalization, signEvent } = await fixture()
  await assert.rejects(createGoogleDriveAccountDeviceRetirementEventV2({
    registration, credentialBinding: binding, finalization,
    occurredAt: '2026-12-27T08:00:00.000Z', signMessage: signEvent
  }), /cannot predate/)
})

test('rejects event replay or tampering against another finalization identity', async () => {
  const { binding, finalization, signEvent } = await fixture()
  const event = await createGoogleDriveAccountDeviceRetirementEventV2({
    registration, credentialBinding: binding, finalization,
    occurredAt: '2026-12-27T10:00:00.000Z', signMessage: signEvent
  })
  assert.equal(verifyGoogleDriveAccountDeviceRetirementEventV2({
    registration: { ...registration, registrationGeneration: 2 },
    credentialBinding: binding, finalization, event
  }), false)
  assert.equal(verifyGoogleDriveAccountDeviceRetirementEventV2({
    registration, credentialBinding: binding, finalization,
    event: { ...event, finalSequence: 6 }
  }), false)
})
