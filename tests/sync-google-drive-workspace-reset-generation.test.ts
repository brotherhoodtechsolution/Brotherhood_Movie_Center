import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertValidGoogleDriveWorkspaceResetRecord,
  getGoogleDriveWorkspaceResetMissingAcknowledgements,
  getLatestGoogleDriveWorkspaceResetGeneration,
  isGoogleDriveWorkspaceResetAcknowledged,
  type GoogleDriveWorkspaceResetRecord
} from '../src/main/database/sync-google-drive-workspace-reset-generation.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const resetId = '22222222-2222-4222-8222-222222222222'
const deviceA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const deviceB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const signature = 's'.repeat(86)

function record(overrides: Partial<GoogleDriveWorkspaceResetRecord> = {}): GoogleDriveWorkspaceResetRecord {
  return {
    protocolVersion: 1,
    workspaceId,
    resetId,
    generation: 1,
    previousGeneration: 0,
    registryDigest: 'a'.repeat(64),
    initiatorDeviceId: deviceA,
    requiredDeviceIds: [deviceA, deviceB],
    createdAt: '2026-12-31T12:00:00.000Z',
    signature,
    ...overrides
  }
}

test('accepts only the exact next reset generation for the verified active device set', () => {
  assert.doesNotThrow(() => assertValidGoogleDriveWorkspaceResetRecord(record(), {
    workspaceId, currentGeneration: 0, activeDeviceIds: [deviceA, deviceB]
  }))
  assert.throws(() => assertValidGoogleDriveWorkspaceResetRecord(record(), {
    workspaceId, currentGeneration: 1, activeDeviceIds: [deviceA, deviceB]
  }), /current generation/)
  assert.throws(() => assertValidGoogleDriveWorkspaceResetRecord(record({ requiredDeviceIds: [deviceA] }), {
    workspaceId, currentGeneration: 0, activeDeviceIds: [deviceA, deviceB]
  }), /membership/)
})

test('rejects duplicate devices, missing initiator membership and malformed signatures', () => {
  const expected = { workspaceId, currentGeneration: 0, activeDeviceIds: [deviceA, deviceB] }
  assert.throws(() => assertValidGoogleDriveWorkspaceResetRecord(
    record({ requiredDeviceIds: [deviceA, deviceA] }), expected), /duplicate device/)
  assert.throws(() => assertValidGoogleDriveWorkspaceResetRecord(
    record({ initiatorDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }), expected), /initiator/)
  assert.throws(() => assertValidGoogleDriveWorkspaceResetRecord(
    record({ signature: 'bad' }), expected), /failed validation/)
})

test('reports missing acknowledgements until every frozen member has acknowledged', () => {
  const reset = record()
  assert.deepEqual(getGoogleDriveWorkspaceResetMissingAcknowledgements(reset, []), [deviceA, deviceB].sort())
  assert.deepEqual(getGoogleDriveWorkspaceResetMissingAcknowledgements(reset, [deviceB]), [deviceA])
  assert.equal(isGoogleDriveWorkspaceResetAcknowledged(reset, [deviceA, deviceB]), true)
  assert.equal(isGoogleDriveWorkspaceResetAcknowledged(reset, [deviceA]), false)
})

test('rejects duplicate, unknown and malformed acknowledgements', () => {
  const reset = record()
  assert.throws(() => getGoogleDriveWorkspaceResetMissingAcknowledgements(reset, [deviceA, deviceA]), /duplicate/)
  assert.throws(() => getGoogleDriveWorkspaceResetMissingAcknowledgements(
    reset, ['cccccccc-cccc-4ccc-8ccc-cccccccccccc']), /unknown/)
  assert.throws(() => getGoogleDriveWorkspaceResetMissingAcknowledgements(reset, ['bad']), /unverified/)
})

test('allows post-reset computers to join only as additions to the frozen member set', () => {
  const reset = record()
  assert.throws(() => assertValidGoogleDriveWorkspaceResetRecord(reset, {
    workspaceId, currentGeneration: 0, activeDeviceIds: [deviceA, deviceB, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc']
  }), /membership/)
  assert.doesNotThrow(() => assertValidGoogleDriveWorkspaceResetRecord(reset, {
    workspaceId, currentGeneration: 0,
    activeDeviceIds: [deviceA, deviceB, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
    allowAdditionalActiveDeviceIds: true
  }))
})

test('accepts only a contiguous immutable reset-generation history', () => {
  const first = record()
  const second = record({
    resetId: '33333333-3333-4333-8333-333333333333',
    generation: 2,
    previousGeneration: 1
  })
  assert.equal(getLatestGoogleDriveWorkspaceResetGeneration([first, second], workspaceId), 2)
  assert.equal(getLatestGoogleDriveWorkspaceResetGeneration([], workspaceId), 0)
  assert.throws(() => getLatestGoogleDriveWorkspaceResetGeneration([second], workspaceId), /gap/)
  assert.throws(() => getLatestGoogleDriveWorkspaceResetGeneration([first, first], workspaceId), /duplicate/)
})

import { generateKeyPairSync } from 'node:crypto'
import {
  createGoogleDriveWorkspaceResetRegistryDigest,
  signGoogleDriveWorkspaceResetRecord,
  verifyGoogleDriveWorkspaceResetRecordSignature
} from '../src/main/database/sync-google-drive-workspace-reset-signature.ts'

test('signs and verifies a reset record with the registered Ed25519 identity', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const active = [deviceB, deviceA]
  const unsigned = {
    protocolVersion: 1 as const,
    workspaceId,
    resetId,
    generation: 1,
    previousGeneration: 0,
    registryDigest: createGoogleDriveWorkspaceResetRegistryDigest(active),
    initiatorDeviceId: deviceA,
    requiredDeviceIds: active,
    createdAt: '2026-12-31T12:00:00.000Z'
  }
  const signed = signGoogleDriveWorkspaceResetRecord(unsigned, privateKey)
  assert.equal(verifyGoogleDriveWorkspaceResetRecordSignature(signed, publicKey), true)
  assert.deepEqual(signed.requiredDeviceIds, [deviceA, deviceB])
  assert.equal(createGoogleDriveWorkspaceResetRegistryDigest(active),
    createGoogleDriveWorkspaceResetRegistryDigest([...active].reverse()))
})

test('rejects tampered reset payloads and signatures from another device', () => {
  const pair = generateKeyPairSync('ed25519')
  const otherPair = generateKeyPairSync('ed25519')
  const unsigned = {
    protocolVersion: 1 as const,
    workspaceId,
    resetId,
    generation: 1,
    previousGeneration: 0,
    registryDigest: 'a'.repeat(64),
    initiatorDeviceId: deviceA,
    requiredDeviceIds: [deviceA, deviceB],
    createdAt: '2026-12-31T12:00:00.000Z'
  }
  const signed = signGoogleDriveWorkspaceResetRecord(unsigned, pair.privateKey)
  assert.equal(verifyGoogleDriveWorkspaceResetRecordSignature(signed, pair.publicKey), true)
  assert.equal(verifyGoogleDriveWorkspaceResetRecordSignature(signed, otherPair.publicKey), false)
  assert.equal(verifyGoogleDriveWorkspaceResetRecordSignature(
    { ...signed, generation: 2 }, pair.publicKey), false)
})

test('rejects invalid reset registry membership when calculating its digest', () => {
  assert.throws(() => createGoogleDriveWorkspaceResetRegistryDigest([]), /invalid/)
  assert.throws(() => createGoogleDriveWorkspaceResetRegistryDigest([deviceA, deviceA]), /invalid/)
  assert.throws(() => createGoogleDriveWorkspaceResetRegistryDigest(['not-a-device-id']), /invalid/)
})
