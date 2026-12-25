import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSyncBootstrapTransfer,
  openSyncBootstrapTransfer,
  type SyncBootstrapTransferContext
} from '../src/main/database/sync-bootstrap-transfer.ts'

const context: SyncBootstrapTransferContext = {
  snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  recipientDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  sourceLastSequence: 23
}

test('bootstrap transfer bundles the encrypted package and recipient-bound key envelope', () => {
  const packageBytes = Buffer.from('encrypted snapshot bytes')
  const keyEnvelope = Buffer.from(JSON.stringify({ wrappedKey: 'recipient-bound-envelope' }))
  const transfer = createSyncBootstrapTransfer({
    context,
    encryptedPackage: packageBytes,
    keyEnvelope
  })
  const opened = openSyncBootstrapTransfer(transfer, context)
  assert.deepEqual(opened.encryptedPackage, packageBytes)
  assert.deepEqual(opened.keyEnvelope, keyEnvelope)
  assert.equal(opened.encryptedPackageSha256.length, 64)
  opened.encryptedPackage.fill(0)
  opened.keyEnvelope.fill(0)
  transfer.fill(0)
})

test('bootstrap transfer reads a bounded view without mutating or copying the caller-owned range', () => {
  const transfer = createSyncBootstrapTransfer({
    context,
    encryptedPackage: Buffer.from('large encrypted payload fixture'),
    keyEnvelope: Buffer.from('wrapped key fixture')
  })
  const padded = Buffer.concat([Buffer.from('prefix'), transfer, Buffer.from('suffix')])
  const view = padded.subarray(6, 6 + transfer.length)
  const original = Buffer.from(view)
  const opened = openSyncBootstrapTransfer(view, context)

  assert.deepEqual(view, original)
  assert.deepEqual(opened.encryptedPackage, Buffer.from('large encrypted payload fixture'))
  opened.encryptedPackage.fill(0)
  opened.keyEnvelope.fill(0)
  padded.fill(0)
  transfer.fill(0)
})

test('bootstrap transfer rejects a different peer before returning package bytes', () => {
  const transfer = createSyncBootstrapTransfer({
    context,
    encryptedPackage: Buffer.from('encrypted snapshot bytes'),
    keyEnvelope: Buffer.from('wrapped key')
  })
  assert.throws(() => openSyncBootstrapTransfer(transfer, {
    ...context,
    recipientDeviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  }), /does not match the expected snapshot and peer/)
})

test('bootstrap transfer rejects truncated, altered, and trailing package bytes', () => {
  const transfer = createSyncBootstrapTransfer({
    context,
    encryptedPackage: Buffer.from('encrypted snapshot bytes'),
    keyEnvelope: Buffer.from('wrapped key')
  })
  assert.throws(() => openSyncBootstrapTransfer(transfer.subarray(0, transfer.length - 1), context),
    /length does not match/)
  const altered = Buffer.from(transfer)
  altered[altered.length - 1] ^= 1
  assert.throws(() => openSyncBootstrapTransfer(altered, context), /digest does not match/)
  const trailing = Buffer.concat([transfer, Buffer.from([0])])
  assert.throws(() => openSyncBootstrapTransfer(trailing, context), /length does not match/)
  transfer.fill(0)
  altered.fill(0)
  trailing.fill(0)
})

test('bootstrap transfer rejects an invalid key envelope size and invalid context', () => {
  assert.throws(() => createSyncBootstrapTransfer({
    context,
    encryptedPackage: Buffer.from('package'),
    keyEnvelope: Buffer.alloc(16 * 1024 + 1)
  }), /size is invalid/)
  assert.throws(() => createSyncBootstrapTransfer({
    context: { ...context, sourceDeviceId: context.recipientDeviceId },
    encryptedPackage: Buffer.from('package'),
    keyEnvelope: Buffer.from('key')
  }), /context is invalid/)
})
