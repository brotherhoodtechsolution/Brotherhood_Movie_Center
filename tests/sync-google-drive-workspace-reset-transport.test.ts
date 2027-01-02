import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  downloadGoogleDriveWorkspaceResetRecord,
  listGoogleDriveWorkspaceResetRecords,
  publishGoogleDriveWorkspaceResetRecord
} from '../src/main/database/sync-google-drive-workspace-reset-transport.ts'
import type { GoogleDriveWorkspaceResetRecord } from '../src/main/database/sync-google-drive-workspace-reset-generation.ts'

const token = 'google_access_token_value_long_enough_for_validation'
const record: GoogleDriveWorkspaceResetRecord = {
  protocolVersion: 1,
  workspaceId: '33333333-3333-4333-8333-333333333333',
  resetId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  generation: 1,
  previousGeneration: 0,
  registryDigest: 'a'.repeat(64),
  initiatorDeviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  requiredDeviceIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
  createdAt: '2027-01-01T08:00:00.000Z',
  signature: 's'.repeat(86)
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const row = value as Record<string, unknown>
  return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
}
const digest = createHash('sha256').update(canonical(record)).digest('hex')
const fileId = 'drive_workspace_reset_123456789'
function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status })
}
function metadata(): Record<string, unknown> {
  return {
    id: fileId,
    name: 'bmc-workspace-reset-v1-' + record.resetId + '.json',
    mimeType: 'application/json',
    trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center',
      workspaceId: record.workspaceId,
      recordType: 'workspace-reset',
      resetId: record.resetId,
      generation: '1',
      digest
    }
  }
}

test('publishes an immutable reset record and downloads it for confirmation', async () => {
  let listings = 0
  const result = await publishGoogleDriveWorkspaceResetRecord({
    accessToken: token, record, fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(record)
      if (init?.method === 'POST') return response(metadata())
      listings += 1
      return response({ files: listings === 1 ? [] : [metadata()] })
    }
  })
  assert.deepEqual(result, {
    fileId, workspaceId: record.workspaceId, resetId: record.resetId, generation: 1, digest
  })
  assert.equal(listings, 2)
})

test('retries an identical reset record without uploading a duplicate', async () => {
  let uploads = 0
  const result = await publishGoogleDriveWorkspaceResetRecord({
    accessToken: token, record, fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(record)
      if (init?.method === 'POST') uploads += 1
      return response({ files: [metadata()] })
    }
  })
  assert.equal(result.fileId, fileId)
  assert.equal(uploads, 0)
})

test('rejects conflicting duplicate reset identities without changing Drive', async () => {
  const conflicting = {
    ...metadata(), id: 'drive_workspace_reset_987654321',
    appProperties: { ...metadata().appProperties, digest: 'b'.repeat(64) }
  }
  let uploads = 0
  await assert.rejects(publishGoogleDriveWorkspaceResetRecord({
    accessToken: token, record, fetcher: async (_input, init) => {
      if (init?.method === 'POST') uploads += 1
      return response({ files: [metadata(), conflicting] })
    }
  }), /Conflicting duplicate workspace reset identities/)
  assert.equal(uploads, 0)
})

test('lists unique reset records scoped to the current workspace', async () => {
  const result = await listGoogleDriveWorkspaceResetRecords({
    accessToken: token, workspaceId: record.workspaceId,
    fetcher: async input => {
      const url = new URL(String(input))
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder')
      assert.match(url.searchParams.get('q') ?? '', /workspace-reset/)
      return response({ files: [metadata()] })
    }
  })
  assert.equal(result.length, 1)
  assert.equal(result[0].resetId, record.resetId)
  assert.equal(result[0].digest, digest)
})

test('downloads and verifies reset identity and content digest', async () => {
  const result = await downloadGoogleDriveWorkspaceResetRecord({
    accessToken: token,
    reference: { fileId, workspaceId: record.workspaceId, resetId: record.resetId, generation: 1, digest },
    fetcher: async input => {
      assert.equal(new URL(String(input)).searchParams.get('alt'), 'media')
      return response(record)
    }
  })
  assert.deepEqual(result, record)
  await assert.rejects(downloadGoogleDriveWorkspaceResetRecord({
    accessToken: token,
    reference: { fileId, workspaceId: record.workspaceId, resetId: record.resetId, generation: 1, digest },
    fetcher: async () => response({ ...record, createdAt: '2027-01-01T08:01:00.000Z' })
  }), /listing reference or digest/)
})

test('rejects malformed reset records before contacting Google Drive', async () => {
  let calls = 0
  await assert.rejects(publishGoogleDriveWorkspaceResetRecord({
    accessToken: token, record: { ...record, requiredDeviceIds: [] },
    fetcher: async () => { calls += 1; return response({ files: [] }) }
  }), /transport validation/)
  assert.equal(calls, 0)
})


test('rejects malformed Google Drive pagination tokens for reset record listings', async () => {
  await assert.rejects(listGoogleDriveWorkspaceResetRecords({ accessToken: token, workspaceId: record.workspaceId, fetcher: async () => response({ files: [], nextPageToken: { unexpected: true } }) }), /invalid workspace reset pagination token/)
  await assert.rejects(listGoogleDriveWorkspaceResetRecords({ accessToken: token, workspaceId: record.workspaceId, fetcher: async () => response({ files: [], nextPageToken: '' }) }), /invalid workspace reset pagination token/)
})
