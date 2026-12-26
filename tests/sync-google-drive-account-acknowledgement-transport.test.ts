import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { downloadGoogleDriveAccountDeviceAcknowledgement, listGoogleDriveAccountDeviceAcknowledgements, publishGoogleDriveAccountDeviceAcknowledgement } from '../src/main/database/sync-google-drive-account-acknowledgement-transport.ts'
import type { GoogleDriveAccountDeviceAcknowledgement } from '../src/main/database/sync-google-drive-account-acknowledgement.ts'

const token = 'google_access_token_value_long_enough_for_validation'
const item: GoogleDriveAccountDeviceAcknowledgement = {
  protocolVersion: 1,
  workspaceId: '33333333-3333-4333-8333-333333333333',
  acknowledgingDeviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  originDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  highestContiguousSequence: 8,
  createdAt: '2026-12-26T12:00:00.000Z'
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const row = value as Record<string, unknown>
  return '{' + Object.keys(row).sort().map(k => JSON.stringify(k) + ':' + canonical(row[k])).join(',') + '}'
}
const digest = createHash('sha256').update(canonical(item)).digest('hex')
const fileId = 'drive_ack_file_123456789'
function response(value: unknown, status = 200): Response { return new Response(JSON.stringify(value), { status }) }
function metadata(): Record<string, unknown> {
  return {
    id: fileId,
    name: 'bmc-ack-v1-' + item.acknowledgingDeviceId + '-' + item.originDeviceId + '-8.json',
    mimeType: 'application/json', trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center', workspaceId: item.workspaceId,
      recordType: 'acknowledgement', acknowledgingDeviceId: item.acknowledgingDeviceId,
      originDeviceId: item.originDeviceId, highestContiguousSequence: '8', digest
    }
  }
}

test('publishes and verifies an immutable account acknowledgement', async () => {
  let listings = 0
  const result = await publishGoogleDriveAccountDeviceAcknowledgement({
    accessToken: token, acknowledgement: item, fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(item)
      if (init?.method === 'POST') return response(metadata())
      listings += 1
      return response({ files: listings === 1 ? [] : [metadata()] })
    }
  })
  assert.deepEqual(result, { fileId, digest })
  assert.equal(listings, 2)
})

test('retries an identical acknowledgement without creating another file', async () => {
  let uploads = 0
  const result = await publishGoogleDriveAccountDeviceAcknowledgement({
    accessToken: token, acknowledgement: item, fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(item)
      if (init?.method === 'POST') uploads += 1
      return response({ files: [metadata()] })
    }
  })
  assert.equal(result.fileId, fileId)
  assert.equal(uploads, 0)
})

test('rejects an acknowledgement for the same device as its origin before Drive access', async () => {
  let calls = 0
  await assert.rejects(publishGoogleDriveAccountDeviceAcknowledgement({
    accessToken: token, acknowledgement: { ...item, originDeviceId: item.acknowledgingDeviceId },
    fetcher: async () => { calls += 1; return response({ files: [] }) }
  }), /protocol validation/)
  assert.equal(calls, 0)
})

test('rejects conflicting existing sequence metadata', async () => {
  await assert.rejects(publishGoogleDriveAccountDeviceAcknowledgement({
    accessToken: token, acknowledgement: item, fetcher: async () =>
      response({ files: [{ ...metadata(), appProperties: { ...metadata().appProperties as object, digest: 'f'.repeat(64) } }] })
  }), /metadata failed validation/)
})

test('rejects a downloaded acknowledgement with a modified sequence', async () => {
  await assert.rejects(publishGoogleDriveAccountDeviceAcknowledgement({
    accessToken: token, acknowledgement: item, fetcher: async (input) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response({ ...item, highestContiguousSequence: 9 })
      return response({ files: [metadata()] })
    }
  }), /identity or integrity check/)
})

test('lists acknowledgement references from the account workspace', async () => {
  const result = await listGoogleDriveAccountDeviceAcknowledgements({
    accessToken: token,
    workspaceId: item.workspaceId,
    fetcher: async input => {
      const url = new URL(String(input))
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder')
      assert.match(url.searchParams.get('q') ?? '', /recordType.*acknowledgement/)
      return response({ files: [metadata()] })
    }
  })
  assert.deepEqual(result, [{
    fileId, workspaceId: item.workspaceId,
    acknowledgingDeviceId: item.acknowledgingDeviceId,
    originDeviceId: item.originDeviceId,
    highestContiguousSequence: 8, digest
  }])
})

test('downloads and verifies a listed acknowledgement body', async () => {
  const result = await downloadGoogleDriveAccountDeviceAcknowledgement({
    accessToken: token,
    reference: {
      fileId, workspaceId: item.workspaceId,
      acknowledgingDeviceId: item.acknowledgingDeviceId,
      originDeviceId: item.originDeviceId,
      highestContiguousSequence: 8, digest
    },
    fetcher: async input => {
      assert.equal(new URL(String(input)).searchParams.get('alt'), 'media')
      return response(item)
    }
  })
  assert.deepEqual(result, item)
})

test('rejects duplicate acknowledgement references for one device sequence', async () => {
  await assert.rejects(listGoogleDriveAccountDeviceAcknowledgements({
    accessToken: token, workspaceId: item.workspaceId,
    fetcher: async () => response({ files: [metadata(), { ...metadata(), id: 'drive_ack_file_987654321' }] })
  }), /duplicate acknowledgement records/)
})
