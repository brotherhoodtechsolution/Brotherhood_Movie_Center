import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createGoogleDriveSyncAcknowledgementPackage,
  verifyGoogleDriveSyncAcknowledgementPackage
} from '../src/main/database/sync-google-drive-acknowledgement.ts'
import type { GoogleDriveSyncPackageMetadata } from '../src/main/database/sync-google-drive-api.ts'

const LOCAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PEER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CHANGE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const key = Buffer.alloc(32, 29)
const sign = async (): Promise<string> => 'A'.repeat(86)
const verifySignature = (sender: string): boolean => sender === PEER_ID

function metadata(size: number, overrides: Partial<GoogleDriveSyncPackageMetadata> = {}): GoogleDriveSyncPackageMetadata {
  return {
    id: 'drive_file_123456789',
    packageType: 'ack',
    name: 'bmc-sync-v1-' + CHANGE_ID + '-ack.bmc',
    size,
    senderDeviceId: PEER_ID,
    recipientDeviceId: LOCAL_ID,
    changeId: CHANGE_ID,
    sequence: 9,
    ...overrides
  }
}

test('Google Drive acknowledgement package binds receipt to exact change and sequence', async () => {
  const bytes = await createGoogleDriveSyncAcknowledgementPackage({
    senderDeviceId: PEER_ID,
    recipientDeviceId: LOCAL_ID,
    changeId: CHANGE_ID,
    changeSequence: 9,
    status: 'applied',
    outgoingKey: key,
    sign,
    now: Date.now() - 60_000
  })
  const result = verifyGoogleDriveSyncAcknowledgementPackage({
    metadata: metadata(bytes.length),
    encryptedPackage: bytes,
    localDeviceId: LOCAL_ID,
    expectedPeerDeviceId: PEER_ID,
    expectedChangeId: CHANGE_ID,
    expectedChangeSequence: 9,
    incomingKey: key,
    verifySignature
  })
  assert.deepEqual(result, {
    protocolVersion: 1,
    messageType: 'ack',
    changeId: CHANGE_ID,
    changeSequence: 9,
    status: 'applied'
  })
  bytes.fill(0)
})

test('Google Drive acknowledgement records duplicate and conflict outcomes distinctly', async () => {
  for (const status of ['duplicate', 'conflict'] as const) {
    const bytes = await createGoogleDriveSyncAcknowledgementPackage({
      senderDeviceId: PEER_ID,
      recipientDeviceId: LOCAL_ID,
      changeId: CHANGE_ID,
      changeSequence: 9,
      status,
      outgoingKey: key,
      sign
    })
    const result = verifyGoogleDriveSyncAcknowledgementPackage({
      metadata: metadata(bytes.length),
      encryptedPackage: bytes,
      localDeviceId: LOCAL_ID,
      expectedPeerDeviceId: PEER_ID,
      expectedChangeId: CHANGE_ID,
      expectedChangeSequence: 9,
      incomingKey: key,
      verifySignature
    })
    assert.equal(result.status, status)
    bytes.fill(0)
  }
})

test('Google Drive acknowledgement rejects routing, sequence, size, and signature mismatches', async () => {
  const bytes = await createGoogleDriveSyncAcknowledgementPackage({
    senderDeviceId: PEER_ID,
    recipientDeviceId: LOCAL_ID,
    changeId: CHANGE_ID,
    changeSequence: 9,
    status: 'applied',
    outgoingKey: key,
    sign
  })
  const base = {
    metadata: metadata(bytes.length),
    encryptedPackage: bytes,
    localDeviceId: LOCAL_ID,
    expectedPeerDeviceId: PEER_ID,
    expectedChangeId: CHANGE_ID,
    expectedChangeSequence: 9,
    incomingKey: key,
    verifySignature
  }
  assert.throws(() => verifyGoogleDriveSyncAcknowledgementPackage({
    ...base, metadata: metadata(bytes.length, { sequence: 10 })
  }), /routing metadata is invalid/)
  assert.throws(() => verifyGoogleDriveSyncAcknowledgementPackage({
    ...base, metadata: metadata(bytes.length, { senderDeviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' })
  }), /routing metadata is invalid/)
  assert.throws(() => verifyGoogleDriveSyncAcknowledgementPackage({
    ...base, metadata: metadata(bytes.length + 1)
  }), /routing metadata is invalid/)
  assert.throws(() => verifyGoogleDriveSyncAcknowledgementPackage({
    ...base, verifySignature: () => false
  }), /signature is invalid/)
  bytes.fill(0)
})

test('Google Drive acknowledgement creation rejects invalid change identity and outcome', async () => {
  await assert.rejects(createGoogleDriveSyncAcknowledgementPackage({
    senderDeviceId: PEER_ID,
    recipientDeviceId: LOCAL_ID,
    changeId: 'not-a-uuid',
    changeSequence: 9,
    status: 'applied',
    outgoingKey: key,
    sign
  }), /identity or outcome is invalid/)
})
