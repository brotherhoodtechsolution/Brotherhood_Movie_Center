import assert from 'node:assert/strict'
import test from 'node:test'
import { createLanSyncFrame } from '../src/main/database/sync-lan-protocol.ts'
import { createGoogleDriveIncomingPackageProcessor } from '../src/main/database/sync-google-drive-incoming-processor.ts'
import type { GoogleDriveSyncPackageMetadata } from '../src/main/database/sync-google-drive-api.ts'

const LOCAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PEER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CHANGE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ENTITY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const key = Buffer.alloc(32, 17)

function packageMetadata(overrides: Partial<GoogleDriveSyncPackageMetadata> = {}): GoogleDriveSyncPackageMetadata {
  return {
    id: 'drive_file_123456789',
    packageType: 'change',
    name: 'bmc-sync-v1-' + CHANGE_ID + '.bmc',
    size: 1,
    senderDeviceId: PEER_ID,
    recipientDeviceId: LOCAL_ID,
    changeId: CHANGE_ID,
    sequence: 1,
    ...overrides
  }
}

async function makePackage(sequence = 1, createdAt = Date.now() - 60 * 60 * 1000): Promise<Buffer> {
  const change = {
    changeId: CHANGE_ID,
    originDeviceId: PEER_ID,
    deviceSequence: sequence,
    protocolVersion: 1,
    entityType: 'business_day',
    entitySyncId: ENTITY_ID,
    operation: 'INSERT',
    entityVersion: 1,
    payload: {
      syncId: ENTITY_ID,
      version: 1,
      ethiopianYear: 2018,
      ethiopianMonth: 1,
      ethiopianDay: 1,
      gregorianDate: null
    }
  }
  const payload = Buffer.from(JSON.stringify(change))
  try {
    const frame = await createLanSyncFrame(
      payload,
      key,
      PEER_ID,
      LOCAL_ID,
      sequence,
      async () => 'A'.repeat(86),
      createdAt
    )
    return Buffer.from(JSON.stringify(frame))
  } finally {
    payload.fill(0)
  }
}

test('Google Drive incoming processor accepts delayed authenticated packages and applies once', async () => {
  const bytes = await makePackage()
  let applied = 0
  const processor = createGoogleDriveIncomingPackageProcessor({
    localDeviceId: LOCAL_ID,
    loadIncomingKey: async (sender) => {
      assert.equal(sender, PEER_ID)
      return Buffer.from(key)
    },
    verifySignature: (sender) => sender === PEER_ID,
    applyChange: (change) => {
      applied += 1
      assert.equal(change.changeId, CHANGE_ID)
      return { status: 'applied', changeId: CHANGE_ID, lastSequence: 1 }
    }
  })
  const result = await processor(packageMetadata({ size: bytes.length }), bytes)
  assert.deepEqual(result, { status: 'applied', changeId: CHANGE_ID, lastSequence: 1 })
  assert.equal(applied, 1)
  bytes.fill(0)
})

test('Google Drive incoming change processor refuses acknowledgement packages', async () => {
  const bytes = await makePackage()
  let loadedKey = false
  const processor = createGoogleDriveIncomingPackageProcessor({
    localDeviceId: LOCAL_ID,
    loadIncomingKey: async () => {
      loadedKey = true
      return Buffer.from(key)
    },
    verifySignature: () => true,
    applyChange: () => { throw new Error('must not apply') }
  })
  await assert.rejects(
    processor(packageMetadata({ packageType: 'ack', size: bytes.length }), bytes),
    /routing metadata is invalid/
  )
  assert.equal(loadedKey, false)
  bytes.fill(0)
})

test('Google Drive incoming processor rejects routing metadata tampering before apply', async () => {
  const bytes = await makePackage()
  let applied = false
  const processor = createGoogleDriveIncomingPackageProcessor({
    localDeviceId: LOCAL_ID,
    loadIncomingKey: async () => Buffer.from(key),
    verifySignature: () => true,
    applyChange: () => {
      applied = true
      throw new Error('must not apply')
    }
  })
  await assert.rejects(
    processor(packageMetadata({ sequence: 2, size: bytes.length }), bytes),
    /metadata does not match its authenticated frame/
  )
  assert.equal(applied, false)
  bytes.fill(0)
})

test('Google Drive incoming processor rejects invalid sender signatures and wrong recipient', async () => {
  const bytes = await makePackage()
  const processor = createGoogleDriveIncomingPackageProcessor({
    localDeviceId: LOCAL_ID,
    loadIncomingKey: async () => Buffer.from(key),
    verifySignature: () => false,
    applyChange: () => { throw new Error('must not apply') }
  })
  await assert.rejects(
    processor(packageMetadata({ size: bytes.length }), bytes),
    /signature is invalid/
  )
  await assert.rejects(
    processor(packageMetadata({ recipientDeviceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' }), bytes),
    /routing metadata is invalid/
  )
  await assert.rejects(
    processor(packageMetadata({ size: bytes.length + 1 }), bytes),
    /package size is invalid/
  )
  bytes.fill(0)
})
