import assert from 'node:assert/strict'
import test from 'node:test'
import { createLanIncomingFrameProcessor } from '../src/main/database/sync-lan-incoming-processor.ts'
import { createLanSyncFrame } from '../src/main/database/sync-lan-protocol.ts'

const LOCAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PEER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CHANGE_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ENTITY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function peerCertificate(deviceId: string): never {
  return { subject: { CN: 'Brotherhood Movie Center client ' + deviceId } } as never
}

test('incoming frame processor binds certificate identity, signature, sequence and durable apply', async () => {
  const key = Buffer.alloc(32, 7)
  const payload = Buffer.from(JSON.stringify({
    changeId: CHANGE_ID,
    originDeviceId: PEER_ID,
    deviceSequence: 1,
    protocolVersion: 1,
    entityType: 'business_day',
    entitySyncId: ENTITY_ID,
    operation: 'INSERT',
    entityVersion: 1,
    payload: { syncId: ENTITY_ID, version: 1, ethiopianYear: 2018, ethiopianMonth: 1, ethiopianDay: 1, gregorianDate: null }
  }))
  const frame = await createLanSyncFrame(payload, key, PEER_ID, LOCAL_ID, 1,
    async () => 'A'.repeat(86), Date.now())
  let applied = 0
  const processor = createLanIncomingFrameProcessor({
    localDeviceId: LOCAL_ID,
    loadIncomingKey: async (id) => {
      assert.equal(id, PEER_ID)
      return Buffer.from(key)
    },
    verifySignature: (id) => id === PEER_ID,
    applyChange: (change) => {
      applied += 1
      assert.equal(change.changeId, CHANGE_ID)
      return { status: 'applied', changeId: CHANGE_ID, lastSequence: 1 }
    }
  })
  const result = await processor(frame, peerCertificate(PEER_ID))
  assert.deepEqual(result, { status: 'applied', changeId: CHANGE_ID })
  assert.equal(applied, 1)
  key.fill(0)
  payload.fill(0)
})

test('incoming frame processor rejects a certificate/frame sender mismatch', async () => {
  const key = Buffer.alloc(32, 5)
  const payload = Buffer.from(JSON.stringify({
    changeId: CHANGE_ID,
    originDeviceId: PEER_ID,
    deviceSequence: 1,
    protocolVersion: 1,
    entityType: 'business_day',
    entitySyncId: ENTITY_ID,
    operation: 'INSERT',
    entityVersion: 1,
    payload: { syncId: ENTITY_ID, version: 1, ethiopianYear: 2018, ethiopianMonth: 1, ethiopianDay: 1, gregorianDate: null }
  }))
  const frame = await createLanSyncFrame(payload, key, PEER_ID, LOCAL_ID, 1,
    async () => 'A'.repeat(86), Date.now())
  let applied = false
  const processor = createLanIncomingFrameProcessor({
    localDeviceId: LOCAL_ID,
    loadIncomingKey: async () => Buffer.from(key),
    verifySignature: () => true,
    applyChange: () => { applied = true; throw new Error('must not apply') }
  })
  await assert.rejects(
    processor(frame, peerCertificate('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')),
    /sender signature is invalid/
  )
  assert.equal(applied, false)
  key.fill(0)
  payload.fill(0)
})

test('incoming frame processor rejects sequence mismatch and never applies it', async () => {
  const key = Buffer.alloc(32, 9)
  const payload = Buffer.from(JSON.stringify({
    changeId: CHANGE_ID,
    originDeviceId: PEER_ID,
    deviceSequence: 2,
    protocolVersion: 1,
    entityType: 'business_day',
    entitySyncId: ENTITY_ID,
    operation: 'INSERT',
    entityVersion: 1,
    payload: { syncId: ENTITY_ID, version: 1, ethiopianYear: 2018, ethiopianMonth: 1, ethiopianDay: 1, gregorianDate: null }
  }))
  const frame = await createLanSyncFrame(payload, key, PEER_ID, LOCAL_ID, 1,
    async () => 'A'.repeat(86), Date.now())
  let applied = false
  const processor = createLanIncomingFrameProcessor({
    localDeviceId: LOCAL_ID,
    loadIncomingKey: async () => Buffer.from(key),
    verifySignature: () => true,
    applyChange: () => { applied = true; throw new Error('must not apply') }
  })
  await assert.rejects(processor(frame, peerCertificate(PEER_ID)), /sender or sequence/)
  assert.equal(applied, false)
  key.fill(0)
  payload.fill(0)
})
