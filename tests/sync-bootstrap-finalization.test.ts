import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getSyncBootstrapFinalizationMessageDigest,
  verifySyncBootstrapFinalizationMessage,
  type SyncBootstrapFinalizationMessage
} from '../src/main/database/sync-bootstrap-finalization.ts'
import type { SyncBootstrapReviewContext } from '../src/main/database/sync-bootstrap-review.ts'

const context: SyncBootstrapReviewContext = {
  snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  recipientDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  sourceLastSequence: 17,
  snapshotContentSha256: '1'.repeat(64),
  encryptedPackageSha256: '2'.repeat(64)
}

const message: SyncBootstrapFinalizationMessage = {
  protocolVersion: 1,
  messageType: 'source_confirmation',
  ...context,
  receiptDigest: '3'.repeat(64),
  previousMessageDigest: '3'.repeat(64),
  signerDeviceId: context.sourceDeviceId,
  signerCredentialId: 'source-credential',
  createdAt: '2026-12-25T10:00:00.000Z',
  signature: 'A'.repeat(86)
}

test('bootstrap finalization digest is stable and excludes the signature', () => {
  const digest = getSyncBootstrapFinalizationMessageDigest(message)
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal(
    getSyncBootstrapFinalizationMessageDigest({ ...message, signature: 'B'.repeat(86) }),
    digest
  )
  assert.notEqual(
    getSyncBootstrapFinalizationMessageDigest({ ...message, previousMessageDigest: '4'.repeat(64) }),
    digest
  )
})

test('bootstrap finalization message rejects unknown fields and wrong signer role', () => {
  assert.throws(
    () => getSyncBootstrapFinalizationMessageDigest({ ...message, ready: true }),
    /invalid shape/
  )
  assert.throws(
    () => getSyncBootstrapFinalizationMessageDigest({
      ...message, signerDeviceId: context.recipientDeviceId
    }),
    /wrong peer/
  )
  assert.throws(
    () => getSyncBootstrapFinalizationMessageDigest({
      ...message, signerCredentialId: 'credential' + String.fromCharCode(0) + 'injection'
    }),
    /credential is invalid/
  )
})

test('bootstrap finalization verification requires a database transaction', () => {
  const db = {
    inTransaction: false,
    prepare: () => { throw new Error('database should not be queried') }
  } as never
  assert.throws(() => verifySyncBootstrapFinalizationMessage({
    db,
    message,
    expectedContext: context,
    expectedMessageType: 'source_confirmation',
    expectedSignerCredentialId: 'source-credential',
    expectedReceiptDigest: '3'.repeat(64),
    expectedPreviousMessageDigest: '3'.repeat(64)
  }), /inside a database transaction/)
})

test('bootstrap finalization verification rejects a mismatched chain before database access', () => {
  const db = {
    inTransaction: true,
    prepare: () => { throw new Error('database should not be queried for a mismatched chain') }
  } as never
  assert.throws(() => verifySyncBootstrapFinalizationMessage({
    db,
    message,
    expectedContext: context,
    expectedMessageType: 'source_confirmation',
    expectedSignerCredentialId: 'source-credential',
    expectedReceiptDigest: '3'.repeat(64),
    expectedPreviousMessageDigest: '4'.repeat(64)
  }), /does not match the expected peer, snapshot, receipt, or chain step/)
})
