import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import {
  assertValidGoogleDriveWorkspaceResetAcknowledgement,
  getGoogleDriveWorkspaceResetAcknowledgedDeviceIds,
} from '../src/main/database/sync-google-drive-workspace-reset-acknowledgement.ts'
import {
  signGoogleDriveWorkspaceResetAcknowledgement,
  verifyGoogleDriveWorkspaceResetAcknowledgementSignature
} from '../src/main/database/sync-google-drive-workspace-reset-acknowledgement-signature.ts'
import type { GoogleDriveWorkspaceResetRecord } from '../src/main/database/sync-google-drive-workspace-reset-generation.ts'
import type { GoogleDriveWorkspaceResetAcknowledgement } from '../src/main/database/sync-google-drive-workspace-reset-acknowledgement.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const resetId = '22222222-2222-4222-8222-222222222222'
const deviceA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const deviceB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function reset(): GoogleDriveWorkspaceResetRecord {
  return {
    protocolVersion: 1, workspaceId, resetId, generation: 3, previousGeneration: 2,
    registryDigest: 'a'.repeat(64), initiatorDeviceId: deviceA,
    requiredDeviceIds: [deviceA, deviceB], createdAt: '2027-01-01T09:00:00.000Z',
    signature: 'r'.repeat(86)
  }
}

function unsigned(deviceId: string): Omit<GoogleDriveWorkspaceResetAcknowledgement, 'signature'> {
  return {
    protocolVersion: 1 as const, workspaceId, resetId, generation: 3, finalSequence: 17, deviceId,
    createdAt: '2027-01-01T09:01:00.000Z'
  }
}

test('signs and verifies an acknowledgement with the acknowledging device identity', () => {
  const pair = generateKeyPairSync('ed25519')
  const acknowledgement = signGoogleDriveWorkspaceResetAcknowledgement(unsigned(deviceB), pair.privateKey)
  assert.equal(verifyGoogleDriveWorkspaceResetAcknowledgementSignature(acknowledgement, pair.publicKey), true)
  assert.doesNotThrow(() => assertValidGoogleDriveWorkspaceResetAcknowledgement(acknowledgement, reset()))
})

test('rejects acknowledgement tampering and signatures from another device', () => {
  const pair = generateKeyPairSync('ed25519')
  const other = generateKeyPairSync('ed25519')
  const acknowledgement = signGoogleDriveWorkspaceResetAcknowledgement(unsigned(deviceA), pair.privateKey)
  assert.equal(verifyGoogleDriveWorkspaceResetAcknowledgementSignature(acknowledgement, other.publicKey), false)
  assert.equal(verifyGoogleDriveWorkspaceResetAcknowledgementSignature(
    { ...acknowledgement, generation: 4 }, pair.publicKey), false)
  assert.throws(() => assertValidGoogleDriveWorkspaceResetAcknowledgement(
    { ...acknowledgement, deviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }, reset()), /membership/)
})

test('counts only one acknowledgement from each frozen reset member', () => {
  const pairA = generateKeyPairSync('ed25519')
  const pairB = generateKeyPairSync('ed25519')
  const ackA = signGoogleDriveWorkspaceResetAcknowledgement(unsigned(deviceA), pairA.privateKey)
  const ackB = signGoogleDriveWorkspaceResetAcknowledgement(unsigned(deviceB), pairB.privateKey)
  assert.deepEqual(getGoogleDriveWorkspaceResetAcknowledgedDeviceIds(reset(), [ackB, ackA]), [deviceA, deviceB])
  assert.throws(() => getGoogleDriveWorkspaceResetAcknowledgedDeviceIds(reset(), [ackA, ackA]),
    /duplicate workspace reset acknowledgements/)
})

test('rejects acknowledgements for another workspace or reset generation', () => {
  const pair = generateKeyPairSync('ed25519')
  const ack = signGoogleDriveWorkspaceResetAcknowledgement(unsigned(deviceA), pair.privateKey)
  assert.throws(() => assertValidGoogleDriveWorkspaceResetAcknowledgement(
    { ...ack, workspaceId: '33333333-3333-4333-8333-333333333333' }, reset()), /does not match/)
  assert.throws(() => assertValidGoogleDriveWorkspaceResetAcknowledgement(
    { ...ack, generation: 2 }, reset()), /does not match/)
})
