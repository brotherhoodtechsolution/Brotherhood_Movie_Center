import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import {
  assertValidGoogleDriveWorkspaceResetAppliedAcknowledgement,
  getGoogleDriveWorkspaceResetAppliedDeviceIds
} from '../src/main/database/sync-google-drive-workspace-reset-applied-acknowledgement.ts'
import {
  getVerifiedGoogleDriveWorkspaceResetAppliedDeviceIds,
  signGoogleDriveWorkspaceResetAppliedAcknowledgement,
  verifyGoogleDriveWorkspaceResetAppliedAcknowledgementSignature,
  verifyGoogleDriveWorkspaceResetAppliedAcknowledgementWithDeviceRegistry
} from '../src/main/database/sync-google-drive-workspace-reset-applied-acknowledgement-signature.ts'
import type { GoogleDriveWorkspaceResetRecord } from '../src/main/database/sync-google-drive-workspace-reset-generation.ts'

const deviceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const workspaceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const resetId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const reset: GoogleDriveWorkspaceResetRecord = {
  protocolVersion: 1, workspaceId, resetId, generation: 1, previousGeneration: 0,
  registryDigest: 'a'.repeat(64), initiatorDeviceId: deviceId,
  requiredDeviceIds: [deviceId], createdAt: '2027-01-01T08:00:00.000Z', signature: 's'.repeat(86)
}

test('signs and verifies an applied acknowledgement against the exact reset identity', () => {
  const pair = generateKeyPairSync('ed25519')
  const item = signGoogleDriveWorkspaceResetAppliedAcknowledgement({
    protocolVersion: 1, workspaceId, resetId, generation: 1,
    deviceId, appliedAt: '2027-01-01T08:05:00.000Z'
  }, pair.privateKey)
  assertValidGoogleDriveWorkspaceResetAppliedAcknowledgement(item, reset)
  assert.equal(verifyGoogleDriveWorkspaceResetAppliedAcknowledgementSignature(item, pair.publicKey), true)
  assert.equal(verifyGoogleDriveWorkspaceResetAppliedAcknowledgementSignature({
    ...item, appliedAt: '2027-01-01T08:06:00.000Z'
  }, pair.publicKey), false)
  assert.throws(() => assertValidGoogleDriveWorkspaceResetAppliedAcknowledgement({
    ...item, resetId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  }, reset), /failed validation/)
})

test('accepts only unique acknowledgements signed by the exact active registered device key', () => {
  const db = new Database(':memory:')
  try {
    db.exec(`
      CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE device_credentials(
        credential_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, public_key_der_base64 TEXT NOT NULL,
        key_fingerprint_sha256 TEXT NOT NULL, status TEXT NOT NULL
      );
    `)
    const pair = generateKeyPairSync('ed25519')
    const publicDer = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer
    db.prepare('INSERT INTO devices(id,status) VALUES (?,?)').run(deviceId, 'active')
    db.prepare('INSERT INTO device_credentials(credential_id,device_id,public_key_der_base64,key_fingerprint_sha256,status) VALUES (?,?,?,?,?)')
      .run(randomUUID(), deviceId, publicDer.toString('base64'), createHash('sha256').update(publicDer).digest('hex'), 'active')
    const item = signGoogleDriveWorkspaceResetAppliedAcknowledgement({
      protocolVersion: 1, workspaceId, resetId, generation: 1,
      deviceId, appliedAt: '2027-01-01T08:05:00.000Z'
    }, pair.privateKey)
    assert.equal(verifyGoogleDriveWorkspaceResetAppliedAcknowledgementWithDeviceRegistry(db, item), true)
    assert.deepEqual(getVerifiedGoogleDriveWorkspaceResetAppliedDeviceIds(db, reset, [item]), [deviceId])
    assert.deepEqual(getGoogleDriveWorkspaceResetAppliedDeviceIds(reset, [item]), [deviceId])
    assert.throws(() => getVerifiedGoogleDriveWorkspaceResetAppliedDeviceIds(db, reset, [item, item]), /duplicated/)
    assert.throws(() => getVerifiedGoogleDriveWorkspaceResetAppliedDeviceIds(db, reset, [{
      ...item, appliedAt: '2027-01-01T08:06:00.000Z'
    }]), /lacks a valid active-device signature/)
  } finally {
    db.close()
  }
})

test('rejects an acknowledgement from a device outside the frozen reset membership', () => {
  assert.throws(() => assertValidGoogleDriveWorkspaceResetAppliedAcknowledgement({
    protocolVersion: 1, workspaceId, resetId, generation: 1,
    deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    appliedAt: '2027-01-01T08:05:00.000Z', signature: 'a'.repeat(86)
  }, reset), /failed validation/)
})
