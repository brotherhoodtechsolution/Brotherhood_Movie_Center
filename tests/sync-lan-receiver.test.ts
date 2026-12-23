import assert from 'node:assert/strict'
import test from 'node:test'
import { decodeLanSyncChangePayload } from '../src/main/database/sync-lan-receiver.ts'
import type { LanSyncFrameHeader } from '../src/main/database/sync-lan-protocol.ts'

const SENDER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const RECIPIENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CHANGE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ENTITY = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function header(sequence = 7): LanSyncFrameHeader {
  return {
    format: 'BMC-LAN-SYNC',
    version: 1,
    senderDeviceId: SENDER,
    recipientDeviceId: RECIPIENT,
    messageId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    sequence,
    createdAt: 1_800_000_000_000,
    nonce: Buffer.alloc(12).toString('base64')
  }
}

function change(overrides: Record<string, unknown> = {}): Buffer {
  return Buffer.from(JSON.stringify({
    changeId: CHANGE,
    originDeviceId: SENDER,
    deviceSequence: 7,
    protocolVersion: 1,
    entityType: 'expense',
    entitySyncId: ENTITY,
    operation: 'INSERT',
    entityVersion: 1,
    payload: { syncId: ENTITY, version: 1 },
    ...overrides
  }), 'utf8')
}

test('LAN receiver binds decrypted change identity and sequence to the authenticated frame', () => {
  const decoded = decodeLanSyncChangePayload(change(), header())
  assert.equal(decoded.originDeviceId, SENDER)
  assert.equal(decoded.deviceSequence, 7)
  assert.equal(decoded.entitySyncId, ENTITY)
})

test('LAN receiver rejects a change claiming a different sender or sequence', () => {
  assert.throws(
    () => decodeLanSyncChangePayload(change({ originDeviceId: RECIPIENT }), header()),
    /sender does not match/
  )
  assert.throws(
    () => decodeLanSyncChangePayload(change({ deviceSequence: 8 }), header()),
    /sequence does not match/
  )
  assert.throws(
    () => decodeLanSyncChangePayload(change(), header(8)),
    /sequence does not match/
  )
})

test('LAN receiver rejects malformed JSON, invalid UTF-8 and unexpected fields', () => {
  assert.throws(() => decodeLanSyncChangePayload(Buffer.from('{bad'), header()), /valid JSON/)
  assert.throws(() => decodeLanSyncChangePayload(Buffer.from([0xff, 0xfe]), header()), /valid UTF-8/)
  assert.throws(
    () => decodeLanSyncChangePayload(change({ extra: true }), header()),
    /invalid shape/
  )
})

test('LAN receiver rejects unsupported protocol and mismatched entity identity', () => {
  assert.throws(
    () => decodeLanSyncChangePayload(change({ protocolVersion: 2 }), header()),
    /unsupported protocol/
  )
  assert.throws(
    () => decodeLanSyncChangePayload(change({
      payload: { syncId: CHANGE, version: 1 }
    }), header()),
    /identity or version/
  )
})
