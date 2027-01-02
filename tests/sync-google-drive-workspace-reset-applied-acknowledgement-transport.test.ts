import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  downloadGoogleDriveWorkspaceResetAppliedAcknowledgement,
  listGoogleDriveWorkspaceResetAppliedAcknowledgements,
  publishGoogleDriveWorkspaceResetAppliedAcknowledgement
} from '../src/main/database/sync-google-drive-workspace-reset-applied-acknowledgement-transport.ts'
import type { GoogleDriveWorkspaceResetAppliedAcknowledgement } from '../src/main/database/sync-google-drive-workspace-reset-applied-acknowledgement.ts'
import type { GoogleDriveWorkspaceResetRecord } from '../src/main/database/sync-google-drive-workspace-reset-generation.ts'

const token = 'google_access_token_value_long_enough_for_validation'
const reset: GoogleDriveWorkspaceResetRecord = {
  protocolVersion: 1,
  workspaceId: '33333333-3333-4333-8333-333333333333',
  resetId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  generation: 1,
  previousGeneration: 0,
  registryDigest: 'a'.repeat(64),
  initiatorDeviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  requiredDeviceIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
  createdAt: '2027-01-01T08:00:00.000Z',
  signature: 's'.repeat(86)
}
const item: GoogleDriveWorkspaceResetAppliedAcknowledgement = {
  protocolVersion: 1,
  workspaceId: reset.workspaceId,
  resetId: reset.resetId,
  generation: 1,
  deviceId: reset.requiredDeviceIds[1]!,
  appliedAt: '2027-01-01T08:05:00.000Z',
  signature: 'a'.repeat(86)
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const row = value as Record<string, unknown>
  return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
}
const digest = createHash('sha256').update(canonical(item)).digest('hex')
const fileId = 'drive_reset_applied_123456789'
function metadata(): Record<string, unknown> {
  return {
    id: fileId,
    name: 'bmc-workspace-reset-applied-v1-' + reset.resetId + '-' + item.deviceId + '.json',
    mimeType: 'application/json',
    trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center',
      recordType: 'workspace-reset-applied-ack',
      workspaceId: reset.workspaceId,
      resetId: reset.resetId,
      generation: '1',
      deviceId: item.deviceId,
      digest
    }
  }
}
function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status })
}

test('publishes and confirms an immutable reset applied acknowledgement', async () => {
  let listings = 0
  const result = await publishGoogleDriveWorkspaceResetAppliedAcknowledgement({
    accessToken: token, reset, acknowledgement: item,
    fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(item)
      if (init?.method === 'POST') return response(metadata())
      listings += 1
      return response({ files: listings === 1 ? [] : [metadata()] })
    }
  })
  assert.equal(result.fileId, fileId)
  assert.equal(result.deviceId, item.deviceId)
  assert.equal(listings, 2)
})

test('lists only references matching the exact reset and frozen membership', async () => {
  const result = await listGoogleDriveWorkspaceResetAppliedAcknowledgements({
    accessToken: token, reset,
    fetcher: async input => {
      const url = new URL(String(input))
      assert.match(url.searchParams.get('q') ?? '', /recordType/)
      assert.match(url.searchParams.get('q') ?? '', /resetId/)
      return response({ files: [metadata()] })
    }
  })
  assert.equal(result.length, 1)
  assert.equal(result[0]!.deviceId, item.deviceId)
})

test('downloads and verifies applied acknowledgement digest and identity', async () => {
  const reference = {
    fileId, workspaceId: reset.workspaceId, resetId: reset.resetId,
    generation: 1, deviceId: item.deviceId, digest
  }
  assert.deepEqual(await downloadGoogleDriveWorkspaceResetAppliedAcknowledgement({
    accessToken: token, reset, reference, fetcher: async () => response(item)
  }), item)
  await assert.rejects(downloadGoogleDriveWorkspaceResetAppliedAcknowledgement({
    accessToken: token, reset, reference,
    fetcher: async () => response({ ...item, appliedAt: '2027-01-01T08:06:00.000Z' })
  }), /listing reference or digest/)
})

test('rejects a reference for a computer outside frozen membership before Drive access', async () => {
  let requests = 0
  await assert.rejects(downloadGoogleDriveWorkspaceResetAppliedAcknowledgement({
    accessToken: token, reset,
    reference: {
      fileId, workspaceId: reset.workspaceId, resetId: reset.resetId,
      generation: 1, deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', digest
    },
    fetcher: async () => {
      requests += 1
      return response(item)
    }
  }), /reference is invalid/)
  assert.equal(requests, 0)
})


test('rejects malformed and oversized reset applied acknowledgement pagination tokens', async () => {
  await assert.rejects(listGoogleDriveWorkspaceResetAppliedAcknowledgements({
    accessToken: token, reset,
    fetcher: async () => response({ files: [], nextPageToken: 'bad\\npage' })
  }), /pagination is invalid/)
  await assert.rejects(listGoogleDriveWorkspaceResetAppliedAcknowledgements({
    accessToken: token, reset,
    fetcher: async () => response({ files: [], nextPageToken: 'x'.repeat(4097) })
  }), /pagination is invalid/)
})
