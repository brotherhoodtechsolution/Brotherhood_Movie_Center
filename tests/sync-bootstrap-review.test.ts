import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getSyncBootstrapReviewReceiptDigest,
  verifySyncBootstrapReviewReceipt,
  type SyncBootstrapReviewReceipt,
  type SyncBootstrapReviewContext
} from '../src/main/database/sync-bootstrap-review.ts'

const expected: SyncBootstrapReviewContext = {
  snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  recipientDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  sourceLastSequence: 17,
  snapshotContentSha256: '1'.repeat(64),
  encryptedPackageSha256: '2'.repeat(64)
}
const receipt: SyncBootstrapReviewReceipt = {
  protocolVersion: 1,
  reviewStatus: 'accepted',
  ...expected,
  recipientCredentialId: 'credential-123',
  reviewedAt: '2026-12-25T10:00:00.000Z',
  imported: {
    businessDays: 2,
    transactions: 7,
    expenses: 3,
    payments: 4,
    tombstones: 1
  },
  signature: 'A'.repeat(86)
}

test('bootstrap review receipt digest is deterministic and excludes the signature', () => {
  const first = getSyncBootstrapReviewReceiptDigest(receipt)
  const samePayload = { ...receipt, signature: 'B'.repeat(86) }
  assert.equal(getSyncBootstrapReviewReceiptDigest(samePayload), first)
  assert.match(first, /^[0-9a-f]{64}$/)
  assert.notEqual(
    getSyncBootstrapReviewReceiptDigest({ ...receipt, reviewedAt: '2026-12-25T10:01:00.000Z' }),
    first
  )
})

test('bootstrap review receipt rejects a different encrypted package before querying the database', () => {
  const db = {
    prepare: () => { throw new Error('database should not be queried for a mismatched receipt') }
  } as never
  assert.throws(() => verifySyncBootstrapReviewReceipt({
    db,
    receipt,
    expected: { ...expected, encryptedPackageSha256: '3'.repeat(64) },
    expectedRecipientCredentialId: 'credential-123'
  }), /does not match the expected snapshot/)
})

test('bootstrap review receipt rejects unknown fields and invalid count shapes', () => {
  const db = {
    prepare: () => { throw new Error('database should not be queried for malformed receipts') }
  } as never
  assert.throws(() => verifySyncBootstrapReviewReceipt({
    db,
    receipt: { ...receipt, adminOverride: true },
    expected,
    expectedRecipientCredentialId: 'credential-123'
  }), /does not match the expected snapshot/)
  assert.throws(() => verifySyncBootstrapReviewReceipt({
    db,
    receipt: { ...receipt, imported: { ...receipt.imported, transactions: -1 } },
    expected,
    expectedRecipientCredentialId: 'credential-123'
  }), /counts are invalid/)
})
