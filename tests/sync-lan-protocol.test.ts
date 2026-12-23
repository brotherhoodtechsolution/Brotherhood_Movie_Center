import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify, randomBytes } from 'node:crypto'
import {
  createLanSyncFrame,
  deriveLanTransportKey,
  openLanSyncFrame
} from '../src/main/database/sync-lan-protocol.ts'

const DEVICE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const DEVICE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

test('LAN sync frames encrypt payloads and authenticate sender and recipient', async () => {
  const pair = generateKeyPairSync('ed25519')
  const sharedSecret = randomBytes(32)
  const keyAB = deriveLanTransportKey(sharedSecret, DEVICE_A, DEVICE_B)
  const keyBA = deriveLanTransportKey(sharedSecret, DEVICE_B, DEVICE_A)
  const payload = Buffer.from(JSON.stringify({
    changeId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    originDeviceId: DEVICE_A,
    deviceSequence: 7,
    protocolVersion: 1,
    entityType: 'expense',
    entitySyncId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    operation: 'INSERT',
    entityVersion: 1,
    payload: { syncId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', version: 1 }
  }), 'utf8')
  try {
    const frame = await createLanSyncFrame(
      payload,
      keyAB,
      DEVICE_A,
      DEVICE_B,
      7,
      async (message) => cryptoSign(null, Buffer.from(message), pair.privateKey).toString('base64url'),
      1_800_000_000_000
    )
    assert.equal(JSON.stringify(frame).includes(payload.toString('utf8')), false)
    const opened = openLanSyncFrame(
      frame,
      keyAB,
      DEVICE_B,
      (sender, message, signature) =>
        sender === DEVICE_A && cryptoVerify(
          null, Buffer.from(message), pair.publicKey, Buffer.from(signature, 'base64url')
        ),
      1_800_000_000_000
    )
    assert.equal(opened.header.senderDeviceId, DEVICE_A)
    assert.equal(opened.header.recipientDeviceId, DEVICE_B)
    assert.equal(opened.header.sequence, 7)
    assert.deepEqual(opened.payload, payload)
    opened.payload.fill(0)
    assert.notDeepEqual(keyAB, keyBA)
  } finally {
    sharedSecret.fill(0)
    keyAB.fill(0)
    keyBA.fill(0)
    payload.fill(0)
  }
})

test('LAN directional keys are stable for a peer pair and differ by direction', () => {
  const secret = randomBytes(32)
  const first = deriveLanTransportKey(secret, DEVICE_A, DEVICE_B)
  const repeated = deriveLanTransportKey(secret, DEVICE_A, DEVICE_B)
  const reverse = deriveLanTransportKey(secret, DEVICE_B, DEVICE_A)
  try {
    assert.deepEqual(first, repeated)
    assert.notDeepEqual(first, reverse)
    assert.throws(() => deriveLanTransportKey(secret, DEVICE_A, DEVICE_A), /different devices/)
    assert.throws(() => deriveLanTransportKey(Buffer.alloc(31), DEVICE_A, DEVICE_B), /exactly 32 bytes/)
  } finally {
    secret.fill(0)
    first.fill(0)
    repeated.fill(0)
    reverse.fill(0)
  }
})

test('LAN sync frames reject tampering, wrong recipients and incorrect transport keys', async () => {
  const pair = generateKeyPairSync('ed25519')
  const key = randomBytes(32)
  const wrongKey = randomBytes(32)
  const payload = Buffer.from('financial change payload', 'utf8')
  const signer = async (message: Uint8Array): Promise<string> =>
    cryptoSign(null, Buffer.from(message), pair.privateKey).toString('base64url')
  const verify = (sender: string, message: Uint8Array, signature: string): boolean =>
    sender === DEVICE_A && cryptoVerify(
      null, Buffer.from(message), pair.publicKey, Buffer.from(signature, 'base64url')
    )
  try {
    const frame = await createLanSyncFrame(payload, key, DEVICE_A, DEVICE_B, 1, signer, 1_800_000_000_000)
    const alteredCiphertext = {
      ...frame,
      ciphertext: Buffer.from('altered ciphertext').toString('base64')
    }
    assert.throws(
      () => openLanSyncFrame(alteredCiphertext, key, DEVICE_B, verify, 1_800_000_000_000),
      /signature is invalid/
    )
    assert.throws(
      () => openLanSyncFrame(frame, key, DEVICE_A, verify, 1_800_000_000_000),
      /different device/
    )
    assert.throws(
      () => openLanSyncFrame(frame, wrongKey, DEVICE_B, verify, 1_800_000_000_000),
      /authentication failed/
    )
    assert.throws(
      () => openLanSyncFrame(frame, key, DEVICE_B, () => false, 1_800_000_000_000),
      /signature is invalid/
    )
  } finally {
    key.fill(0)
    wrongKey.fill(0)
    payload.fill(0)
  }
})

test('LAN sync frames enforce freshness and strict envelope shape', async () => {
  const pair = generateKeyPairSync('ed25519')
  const key = randomBytes(32)
  const payload = Buffer.from('fresh message', 'utf8')
  try {
    const frame = await createLanSyncFrame(
      payload, key, DEVICE_A, DEVICE_B, 3,
      async (message) => cryptoSign(null, Buffer.from(message), pair.privateKey).toString('base64url'),
      1_800_000_000_000
    )
    const verify = (sender: string, message: Uint8Array, signature: string): boolean =>
      sender === DEVICE_A && cryptoVerify(
        null, Buffer.from(message), pair.publicKey, Buffer.from(signature, 'base64url')
      )
    assert.throws(
      () => openLanSyncFrame(frame, key, DEVICE_B, verify, 1_800_000_200_000),
      /clock window/
    )
    assert.throws(
      () => openLanSyncFrame({ ...frame, unexpected: true }, key, DEVICE_B, verify, 1_800_000_000_000),
      /invalid shape/
    )
    assert.throws(
      () => openLanSyncFrame({ ...frame, recipientDeviceId: DEVICE_A }, key, DEVICE_A, verify, 1_800_000_000_000),
      /two different devices/
    )
    await assert.rejects(
      () => createLanSyncFrame(payload, key, DEVICE_A, DEVICE_B, 4, async () => 'bad-signature'),
      /invalid Ed25519 signature/
    )
  } finally {
    key.fill(0)
    payload.fill(0)
  }
})
