import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  downloadGoogleDriveBootstrapControlMessage,
  listGoogleDriveBootstrapControlMessages,
  uploadGoogleDriveBootstrapControlMessage,
  type GoogleDriveBootstrapControlFile
} from '../src/main/database/sync-google-drive-bootstrap-control-api.ts'
import {
  getSyncBootstrapFinalizationMessageDigest,
  type SyncBootstrapFinalizationMessage
} from '../src/main/database/sync-bootstrap-finalization.ts'

const accessToken = 'google_access_token_value_long_enough_for_validation'
const folderId = 'folder_123456789'
const context = {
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
const fileId = 'drive_control_123456789'

function metadata(bytes: Uint8Array): Record<string, unknown> {
  const digest = getSyncBootstrapFinalizationMessageDigest(message)
  return {
    id: fileId,
    name: 'bmc-bootstrap-control-v1-' + context.snapshotId + '-source_confirmation-' + digest + '.json',
    mimeType: 'application/json',
    size: String(bytes.byteLength),
    createdTime: '2026-12-25T10:00:00.000Z',
    appProperties: {
      protocolVersion: '1',
      packageType: 'bootstrap-control',
      snapshotId: context.snapshotId,
      sourceDeviceId: context.sourceDeviceId,
      recipientDeviceId: context.recipientDeviceId,
      messageType: message.messageType,
      messageDigest: digest,
      contentSha256: createHash('sha256').update(bytes).digest('hex')
    }
  }
}
function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}
function normalizedFile(bytes: Uint8Array): GoogleDriveBootstrapControlFile {
  const value = metadata(bytes)
  const props = value.appProperties as Record<string, string>
  return {
    id: value.id as string,
    name: value.name as string,
    size: bytes.byteLength,
    snapshotId: props.snapshotId,
    sourceDeviceId: props.sourceDeviceId,
    recipientDeviceId: props.recipientDeviceId,
    messageType: props.messageType as GoogleDriveBootstrapControlFile['messageType'],
    messageDigest: props.messageDigest,
    contentSha256: props.contentSha256,
    createdTime: value.createdTime as string
  }
}

test('bootstrap control upload uses bounded multipart JSON and exact peer metadata', async () => {
  const bytes = Buffer.from(JSON.stringify(message))
  let uploadBody = ''
  const uploaded = await uploadGoogleDriveBootstrapControlMessage({
    accessToken, folderId, message,
    fetcher: async (input, init) => {
      const url = String(input)
      if (init?.method === 'POST') {
        assert.match(url, /uploadType=multipart/)
        assert.ok((new Headers(init.headers).get('content-type') ?? '').includes('multipart/related'))
        uploadBody = Buffer.from(init.body as ArrayBuffer).toString('utf8')
        assert.match(uploadBody, /packageType/)
        assert.match(uploadBody, /source_confirmation/)
        return jsonResponse(metadata(bytes))
      }
      return jsonResponse({ files: [] })
    }
  })
  assert.equal(uploaded.messageDigest, getSyncBootstrapFinalizationMessageDigest(message))
  assert.ok(uploadBody.includes(JSON.stringify(message)))
  bytes.fill(0)
})

test('bootstrap control upload reuses an exact duplicate and rejects conflicting content', async () => {
  const bytes = Buffer.from(JSON.stringify(message))
  const existing = metadata(bytes)
  const reused = await uploadGoogleDriveBootstrapControlMessage({
    accessToken, folderId, message,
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
  await assert.rejects(uploadGoogleDriveBootstrapControlMessage({
    accessToken, folderId, message,
    fetcher: async () => jsonResponse({ files: [conflict] })
  }), /conflicts with this message/)
  bytes.fill(0)
})

test('bootstrap control listing filters to exact source, recipient, and optional snapshot', async () => {
  const bytes = Buffer.from(JSON.stringify(message))
  let requested = ''
  const files = await listGoogleDriveBootstrapControlMessages({
    accessToken, folderId,
    sourceDeviceId: context.sourceDeviceId,
    recipientDeviceId: context.recipientDeviceId,
    snapshotId: context.snapshotId,
    fetcher: async (input) => {
      requested = String(input)
      return jsonResponse({ files: [metadata(bytes)] })
    }
  })
  const query = new URL(requested).searchParams.get('q') ?? ''
  assert.match(query, /bootstrap-control/)
  assert.match(query, new RegExp(context.sourceDeviceId))
  assert.match(query, new RegExp(context.recipientDeviceId))
  assert.equal(files.length, 1)
  bytes.fill(0)
})

test('bootstrap control download verifies digest, context, and exact JSON size', async () => {
  const bytes = Buffer.from(JSON.stringify(message))
  const file = normalizedFile(bytes)
  const downloaded = await downloadGoogleDriveBootstrapControlMessage({
    accessToken, file,
    expectedSourceDeviceId: context.sourceDeviceId,
    expectedRecipientDeviceId: context.recipientDeviceId,
    fetcher: async () => new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } })
  })
  assert.deepEqual(downloaded, message)
  await assert.rejects(downloadGoogleDriveBootstrapControlMessage({
    accessToken, file,
    expectedSourceDeviceId: context.recipientDeviceId,
    expectedRecipientDeviceId: context.recipientDeviceId,
    fetcher: async () => new Response(bytes)
  }), /different peer/)
  const altered = Buffer.from(bytes)
  altered[0] ^= 0xff
  await assert.rejects(downloadGoogleDriveBootstrapControlMessage({
    accessToken, file,
    expectedSourceDeviceId: context.sourceDeviceId,
    expectedRecipientDeviceId: context.recipientDeviceId,
    fetcher: async () => new Response(altered)
  }), /size or digest check/)
  bytes.fill(0)
  altered.fill(0)
})


test('bootstrap control transport accepts the terminal source-ready acknowledgement type', async () => {
  const terminal: SyncBootstrapFinalizationMessage = {
    ...message,
    messageType: 'source_ready_acknowledgement',
    previousMessageDigest: '4'.repeat(64)
  }
  const bytes = Buffer.from(JSON.stringify(terminal))
  const digest = getSyncBootstrapFinalizationMessageDigest(terminal)
  const descriptor = metadata(bytes) as Record<string, unknown>
  const properties = descriptor.appProperties as Record<string, string>
  descriptor.name = 'bmc-bootstrap-control-v1-' + context.snapshotId + '-source_ready_acknowledgement-' + digest + '.json'
  properties.messageType = 'source_ready_acknowledgement'
  properties.messageDigest = digest
  properties.contentSha256 = createHash('sha256').update(bytes).digest('hex')
  const uploaded = await uploadGoogleDriveBootstrapControlMessage({
    accessToken, folderId, message: terminal,
    fetcher: async (input, init) => init?.method === 'POST'
      ? jsonResponse(descriptor)
      : jsonResponse({ files: [] })
  })
  assert.equal(uploaded.messageType, 'source_ready_acknowledgement')
  bytes.fill(0)
})

test('bootstrap control transport uploads and downloads signed review receipts', async () => {
  const receipt = {
    protocolVersion: 1 as const,
    reviewStatus: 'accepted' as const,
    ...context,
    recipientCredentialId: 'recipient-credential',
    reviewedAt: '2026-12-25T10:05:00.000Z',
    imported: { businessDays: 2, transactions: 3, expenses: 1, payments: 4, tombstones: 0 },
    signature: 'B'.repeat(86)
  }
  const { getSyncBootstrapReviewReceiptDigest } = await import('../src/main/database/sync-bootstrap-review.ts')
  const digest = getSyncBootstrapReviewReceiptDigest(receipt)
  const bytes = Buffer.from(JSON.stringify(receipt))
  const descriptor = {
    id: fileId,
    name: 'bmc-bootstrap-control-v1-' + context.snapshotId + '-review_receipt-' + digest + '.json',
    mimeType: 'application/json',
    size: String(bytes.length),
    appProperties: {
      protocolVersion: '1', packageType: 'bootstrap-control',
      snapshotId: context.snapshotId, sourceDeviceId: context.sourceDeviceId,
      recipientDeviceId: context.recipientDeviceId, messageType: 'review_receipt',
      messageDigest: digest, contentSha256: createHash('sha256').update(bytes).digest('hex')
    }
  }
  const uploaded = await uploadGoogleDriveBootstrapControlMessage({
    accessToken, folderId, message: receipt,
    fetcher: async (_input, init) => init?.method === 'POST' ? jsonResponse(descriptor) : jsonResponse({ files: [] })
  })
  assert.equal(uploaded.messageType, 'review_receipt')
  const file = normalizedFileForReceipt(descriptor, bytes.length)
  const downloaded = await downloadGoogleDriveBootstrapControlMessage({
    accessToken, file, expectedSourceDeviceId: context.sourceDeviceId,
    expectedRecipientDeviceId: context.recipientDeviceId,
    fetcher: async () => new Response(bytes, { status: 200 })
  })
  assert.deepEqual(downloaded, receipt)
  bytes.fill(0)
})

function normalizedFileForReceipt(value: Record<string, unknown>, size: number): GoogleDriveBootstrapControlFile {
  const props = value.appProperties as Record<string, string>
  return {
    id: value.id as string, name: value.name as string, size,
    snapshotId: props.snapshotId, sourceDeviceId: props.sourceDeviceId,
    recipientDeviceId: props.recipientDeviceId,
    messageType: 'review_receipt', messageDigest: props.messageDigest,
    contentSha256: props.contentSha256
  }
}
