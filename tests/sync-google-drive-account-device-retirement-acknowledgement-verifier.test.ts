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
  createGoogleDriveAccountDeviceRetirementAcknowledgement,
  type GoogleDriveAccountDeviceRetirementAcknowledgement
} from '../src/main/database/sync-google-drive-account-device-retirement-acknowledgement.ts'
import {
  verifyGoogleDriveAccountDeviceRetirementAcknowledgementCoverage
} from '../src/main/database/sync-google-drive-account-device-retirement-acknowledgement-verifier.ts'
import type {
  GoogleDriveAccountDeviceRetirementAcknowledgementReference
} from '../src/main/database/sync-google-drive-account-device-retirement-acknowledgement-transport.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const retiredDeviceId = '22222222-2222-4222-8222-222222222222'
const activeDeviceId = '33333333-3333-4333-8333-333333333333'
const DEVICE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const FINALIZATION_CONTEXT = Buffer.from('BMC-ACCOUNT-DEVICE-RETIREMENT-FINALIZATION-V1:', 'utf8')
const ACK_CONTEXT = Buffer.from('BMC-ACCOUNT-DEVICE-RETIREMENT-ACKNOWLEDGEMENT-V1:', 'utf8')

function registration(deviceId: string, deviceName: string): GoogleDriveAccountDeviceRegistration {
  return {
    protocolVersion: 1, workspaceId, deviceId, registrationGeneration: 1,
    deviceName, supportedEntityTypes: ['business_day', 'transaction'],
    registeredAt: '2026-12-26T10:00:00.000Z'
  }
}
function signer(pair: ReturnType<typeof generateKeyPairSync>, context: Buffer): (message: Uint8Array) => Promise<string> {
  return async (message: Uint8Array): Promise<string> =>
    cryptoSign(null, Buffer.concat([context, Buffer.from(message)]), pair.privateKey).toString('base64url')
}
function digest(value: unknown): string {
  const canonical = (item: unknown): string => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return JSON.stringify(item)
    if (typeof item === 'number' && Number.isFinite(item)) return JSON.stringify(item)
    if (Array.isArray(item)) return '[' + item.map(canonical).join(',') + ']'
    const row = item as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}
async function signedBinding(reg: GoogleDriveAccountDeviceRegistration): Promise<{ pair: ReturnType<typeof generateKeyPairSync>; binding: GoogleDriveAccountDeviceCredentialBinding }> {
  const pair = generateKeyPairSync('ed25519')
  const binding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration: reg,
    publicKeyDerBase64: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    createdAt: reg.registeredAt,
    signMessage: signer(pair, DEVICE_CONTEXT)
  })
  return { pair, binding }
}
async function fixture(): Promise<{
  retired: GoogleDriveAccountDeviceRegistration
  active: GoogleDriveAccountDeviceRegistration
  retiredBinding: GoogleDriveAccountDeviceCredentialBinding
  activeBinding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
  acknowledgement: GoogleDriveAccountDeviceRetirementAcknowledgement
  reference: GoogleDriveAccountDeviceRetirementAcknowledgementReference
}> {
  const retired = registration(retiredDeviceId, 'Retired Computer')
  const active = registration(activeDeviceId, 'Active Computer')
  const retiredKeys = await signedBinding(retired)
  const activeKeys = await signedBinding(active)
  const finalization = await createGoogleDriveAccountDeviceRetirementFinalization({
    registration: retired, credentialBinding: retiredKeys.binding,
    priorCheckpointSequence: 0, finalSequence: 5, journalDigest: 'a'.repeat(64),
    finalizedAt: '2026-12-27T10:00:00.000Z',
    signMessage: signer(retiredKeys.pair, FINALIZATION_CONTEXT)
  })
  const acknowledgement = await createGoogleDriveAccountDeviceRetirementAcknowledgement({
    acknowledgingRegistration: active, credentialBinding: activeKeys.binding,
    retiredDeviceId, retiredRegistrationGeneration: 1,
    finalizationId: finalization.finalizationId,
    finalizationDigest: digest(finalization), finalSequence: finalization.finalSequence,
    createdAt: '2026-12-27T11:00:00.000Z',
    signMessage: signer(activeKeys.pair, ACK_CONTEXT)
  })
  const reference: GoogleDriveAccountDeviceRetirementAcknowledgementReference = {
    fileId: 'AbCdEfGhIjKlMnOpQrStUv', workspaceId,
    acknowledgementId: acknowledgement.acknowledgementId,
    acknowledgingDeviceId: activeDeviceId, acknowledgingRegistrationGeneration: 1,
    retiredDeviceId, retiredRegistrationGeneration: 1,
    finalizationId: finalization.finalizationId, digest: digest(acknowledgement)
  }
  return {
    retired, active, retiredBinding: retiredKeys.binding, activeBinding: activeKeys.binding,
    finalization, acknowledgement, reference
  }
}

test('requires and verifies a signed acknowledgement from every active computer except the retiring one', async () => {
  const f = await fixture()
  const result = await verifyGoogleDriveAccountDeviceRetirementAcknowledgementCoverage({
    accessToken: 'x'.repeat(32), workspaceId,
    retiredRegistration: f.retired, retiredCredentialBinding: f.retiredBinding,
    finalization: f.finalization, activeRegistrations: [f.retired, f.active],
    credentialBindings: [
      { registration: f.retired, binding: f.retiredBinding },
      { registration: f.active, binding: f.activeBinding }
    ],
    dependencies: {
      list: async () => [f.reference],
      download: async () => f.acknowledgement
    }
  })
  assert.deepEqual([...result.acknowledgedDeviceIds], [activeDeviceId])
  assert.equal(result.acknowledgementDigests.get(activeDeviceId), f.reference.digest)
})

test('keeps retirement blocked while any active computer has not acknowledged', async () => {
  const f = await fixture()
  await assert.rejects(verifyGoogleDriveAccountDeviceRetirementAcknowledgementCoverage({
    accessToken: 'x'.repeat(32), workspaceId,
    retiredRegistration: f.retired, retiredCredentialBinding: f.retiredBinding,
    finalization: f.finalization, activeRegistrations: [f.retired, f.active],
    credentialBindings: [
      { registration: f.retired, binding: f.retiredBinding },
      { registration: f.active, binding: f.activeBinding }
    ],
    dependencies: { list: async () => [], download: async () => f.acknowledgement }
  }), /waiting for an acknowledgement/)
})

test('rejects an acknowledgement for a different finalization digest or sequence', async () => {
  const f = await fixture()
  const altered = { ...f.acknowledgement, finalizationDigest: 'f'.repeat(64) }
  await assert.rejects(verifyGoogleDriveAccountDeviceRetirementAcknowledgementCoverage({
    accessToken: 'x'.repeat(32), workspaceId,
    retiredRegistration: f.retired, retiredCredentialBinding: f.retiredBinding,
    finalization: f.finalization, activeRegistrations: [f.retired, f.active],
    credentialBindings: [
      { registration: f.retired, binding: f.retiredBinding },
      { registration: f.active, binding: f.activeBinding }
    ],
    dependencies: {
      list: async () => [f.reference],
      download: async () => altered
    }
  }), /does not cover the exact signed finalization sequence/)
})

test('rejects a receipt that refers to another finalization for the same retired generation', async () => {
  const f = await fixture()
  const conflictingReference = {
    ...f.reference,
    finalizationId: '55555555-5555-4555-8555-555555555555'
  }
  await assert.rejects(verifyGoogleDriveAccountDeviceRetirementAcknowledgementCoverage({
    accessToken: 'x'.repeat(32), workspaceId,
    retiredRegistration: f.retired, retiredCredentialBinding: f.retiredBinding,
    finalization: f.finalization, activeRegistrations: [f.retired, f.active],
    credentialBindings: [
      { registration: f.retired, binding: f.retiredBinding },
      { registration: f.active, binding: f.activeBinding }
    ],
    dependencies: {
      list: async () => [conflictingReference],
      download: async () => f.acknowledgement
    }
  }), /different finalization/)
})
