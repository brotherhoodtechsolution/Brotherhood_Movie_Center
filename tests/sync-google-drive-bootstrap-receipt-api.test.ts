import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  downloadGoogleDriveBootstrapReviewReceipt,
  listGoogleDriveBootstrapReviewReceipts,
  uploadGoogleDriveBootstrapReviewReceipt,
  type GoogleDriveBootstrapReviewReceiptFile
} from '../src/main/database/sync-google-drive-bootstrap-receipt-api.ts'
import type { SyncBootstrapReviewReceipt } from '../src/main/database/sync-bootstrap-review.ts'

const accessToken = 'google_access_token_value_long_enough_for_validation'
const folderId = 'folder_123456789'
const receipt: SyncBootstrapReviewReceipt = {
  protocolVersion: 1,
  reviewStatus: 'accepted',
  snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  recipientDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  sourceLastSequence: 17,
  snapshotContentSha256: '1'.repeat(64),
  encryptedPackageSha256: '2'.repeat(64),
  recipientCredentialId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  reviewedAt: '2026-12-25T10:00:00.000Z',
  imported: { businessDays: 2, transactions: 7, expenses: 3, payments: 4, tombstones: 1 },
  signature: 'A'.repeat(86)
}
const fileId = 'drive_receipt_123456789'

function bytesForReceipt(): Buffer {
  return Buffer.from(JSON.stringify(receipt), 'utf8')
}
function fileMetadata(bytes: Uint8Array): Record<string, unknown> {
  return {
    id: fileId,
    name: 'bmc-bootstrap-review-v1-' + receipt.snapshotId + '.json',
    mimeType: 'application/json',
    size: String(bytes.byteLength),
    createdTime: '2026-12-25T10:01:00.000Z',
    appProperties: {
      protocolVersion: '1',
      packageType: 'bootstrap-review',
      snapshotId: receipt.snapshotId,
      sourceDeviceId: receipt.sourceDeviceId,
      recipientDeviceId: receipt.recipientDeviceId,
      sourceLastSequence: String(receipt.sourceLastSequence),
      recipientCredentialId: receipt.recipientCredentialId,
      contentSha256: createHash('sha256').update(bytes).digest('hex')
    }
  }
}
function normalizedFile(bytes: Uint8Array): GoogleDriveBootstrapReviewReceiptFile {
  const value = fileMetadata(bytes)
  const props = value.appProperties as Record<string, string>
  return {
    id: value.id as string,
    name: value.name as string,
    size: bytes.byteLength,
    snapshotId: props.snapshotId,
    sourceDeviceId: props.sourceDeviceId,
    recipientDeviceId: props.recipientDeviceId,
    sourceLastSequence: Number(props.sourceLastSequence),
    recipientCredentialId: props.recipientCredentialId,
    contentSha256: props.contentSha256,
    createdTime: value.createdTime as string
  }
}
function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}

test('signed bootstrap review receipt uploads as a bounded dedicated Drive object', async () => {
  const bytes = bytesForReceipt()
  let postSeen = false
  const uploaded = await uploadGoogleDriveBootstrapReviewReceipt({
    accessToken, folderId, receipt,
    fetcher: async (_input, init) => {
      if (!init?.method) return jsonResponse({ files: [] })
      assert.equal(init.method, 'POST')
      const headers = new Headers(init.headers)
      assert.match(headers.get('content-type') ?? '', /^multipart\/related; boundary=/)
      const body = Buffer.from(init.body as Uint8Array)
      assert.ok(body.includes(Buffer.from(receipt.signature)))
      assert.ok(body.includes(Buffer.from('bootstrap-review')))
      body.fill(0)
      postSeen = true
      return jsonResponse(fileMetadata(bytes))
    }
  })
  assert.equal(postSeen, true)
  assert.equal(uploaded.snapshotId, receipt.snapshotId)
  assert.equal(uploaded.recipientCredentialId, receipt.recipientCredentialId)
  bytes.fill(0)
})

test('bootstrap review receipt listing binds both source and recipient identities', async () => {
  const bytes = bytesForReceipt()
  let requested = ''
  const files = await listGoogleDriveBootstrapReviewReceipts({
    accessToken, folderId,
    sourceDeviceId: receipt.sourceDeviceId,
    recipientDeviceId: receipt.recipientDeviceId,
    fetcher: async (input) => {
      requested = String(input)
      return jsonResponse({ files: [fileMetadata(bytes)] })
    }
  })
  const query = new URL(requested).searchParams.get('q') ?? ''
  assert.match(query, new RegExp(receipt.sourceDeviceId))
  assert.match(query, new RegExp(receipt.recipientDeviceId))
  assert.equal(files.length, 1)
  bytes.fill(0)
})

test('bootstrap review receipt download checks peer, credential, size, and digest', async () => {
  const bytes = bytesForReceipt()
  const file = normalizedFile(bytes)
  const downloaded = await downloadGoogleDriveBootstrapReviewReceipt({
    accessToken, file,
    expectedSourceDeviceId: receipt.sourceDeviceId,
    expectedRecipientDeviceId: receipt.recipientDeviceId,
    expectedRecipientCredentialId: receipt.recipientCredentialId,
    fetcher: async () => new Response(bytes, {
      status: 200, headers: { 'content-length': String(bytes.length) }
    })
  })
  assert.deepEqual(downloaded, bytes)
  downloaded.fill(0)
  await assert.rejects(downloadGoogleDriveBootstrapReviewReceipt({
    accessToken, file,
    expectedSourceDeviceId: receipt.sourceDeviceId,
    expectedRecipientDeviceId: receipt.recipientDeviceId,
    expectedRecipientCredentialId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    fetcher: async () => new Response(bytes)
  }), /expected peer and signing credential/)
  const altered = Buffer.from(bytes)
  altered[0] ^= 0xff
  await assert.rejects(downloadGoogleDriveBootstrapReviewReceipt({
    accessToken, file,
    expectedSourceDeviceId: receipt.sourceDeviceId,
    expectedRecipientDeviceId: receipt.recipientDeviceId,
    expectedRecipientCredentialId: receipt.recipientCredentialId,
    fetcher: async () => new Response(altered)
  }), /size or SHA-256 integrity check/)
  altered.fill(0)
  bytes.fill(0)
})

test('bootstrap review receipt upload retry reuses only the identical signed object', async () => {
  const bytes = bytesForReceipt()
  const existing = fileMetadata(bytes)
  const reused = await uploadGoogleDriveBootstrapReviewReceipt({
    accessToken, folderId, receipt,
    fetcher: async () => jsonResponse({ files: [existing] })
  })
  assert.equal(reused.id, fileId)
  const conflict = {
    ...existing,
    appProperties: {
      ...(existing.appProperties as Record<string, string>),
      contentSha256: 'f'.repeat(64)
    }
  }
  await assert.rejects(uploadGoogleDriveBootstrapReviewReceipt({
    accessToken, folderId, receipt,
    fetcher: async () => jsonResponse({ files: [conflict] })
  }), /conflicts with this acknowledgement/)
  bytes.fill(0)
})
