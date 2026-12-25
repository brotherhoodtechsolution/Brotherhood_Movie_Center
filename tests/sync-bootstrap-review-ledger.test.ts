import assert from 'node:assert/strict'
import test from 'node:test'
import {
  acceptSyncBootstrapReviewReceipt,
  getSyncBootstrapTransferDigest,
  recordSyncBootstrapExportManifest,
  type SyncBootstrapExportManifestInput
} from '../src/main/database/sync-bootstrap-review-ledger.ts'

const valid: SyncBootstrapExportManifestInput = {
  snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  sourceCredentialId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  recipientDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  recipientCredentialId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  sourceLastSequence: 17,
  snapshotContentSha256: '1'.repeat(64),
  encryptedPackageSha256: '2'.repeat(64),
  transferSha256: '3'.repeat(64),
  imported: {
    businessDays: 2,
    transactions: 7,
    expenses: 3,
    payments: 4,
    tombstones: 1
  }
}

test('bootstrap export manifest rejects invalid source credential before database access', () => {
  const db = {
    prepare: () => { throw new Error('database must not be queried for invalid manifest input') }
  } as never
  assert.throws(() => recordSyncBootstrapExportManifest(db, {
    ...valid,
    sourceCredentialId: 'not-a-credential-id'
  }), /source credential identifier is invalid/)
})

test('bootstrap export manifest rejects invalid recipient credential before database access', () => {
  const db = {
    prepare: () => { throw new Error('database must not be queried for invalid manifest input') }
  } as never
  assert.throws(() => recordSyncBootstrapExportManifest(db, {
    ...valid,
    recipientCredentialId: 'not-a-credential-id'
  }), /credential identifier is invalid/)
})

test('bootstrap export manifest rejects invalid transfer digest before database access', () => {
  const db = {
    prepare: () => { throw new Error('database must not be queried for invalid manifest input') }
  } as never
  assert.throws(() => recordSyncBootstrapExportManifest(db, {
    ...valid,
    transferSha256: 'invalid'
  }), /transfer digest is invalid/)
})

test('bootstrap review receipt rejects malformed snapshot identity before database access', () => {
  const db = {
    transaction: () => { throw new Error('database must not be opened for invalid receipt identity') }
  } as never
  assert.throws(() => acceptSyncBootstrapReviewReceipt(db, {
    snapshotId: '../unexpected'
  }), /snapshot identifier is invalid/)
})

test('binary bootstrap transfer digest is stable and covers the complete container bytes', () => {
  const bytes = Buffer.from([1, 2, 3, 4, 5])
  const digest = getSyncBootstrapTransferDigest(bytes)
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal(getSyncBootstrapTransferDigest(Buffer.from(bytes)), digest)
  assert.notEqual(getSyncBootstrapTransferDigest(Buffer.from([1, 2, 3, 4, 6])), digest)
  assert.throws(() => getSyncBootstrapTransferDigest(Buffer.alloc(0)), /bytes are invalid/)
})
