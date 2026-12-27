import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { downloadGoogleDriveCloudChange, getGoogleDriveCloudChangesStartPageToken, listGoogleDriveCloudChanges, listGoogleDriveCloudChangesPage, publishGoogleDriveCloudChange, type GoogleDriveCloudChange } from '../src/main/database/sync-google-drive-cloud-journal.ts'

const token = 'google_access_token_value_long_enough_for_validation'
const workspaceId = '33333333-3333-4333-8333-333333333333'
const deviceId = '11111111-1111-4111-8111-111111111111'
const changeId = '0123456789abcdef0123456789abcdef'
const fileId = 'drive_change_file_123456789'
const change: GoogleDriveCloudChange = {
  protocolVersion: 1, workspaceId, changeId, originDeviceId: deviceId, deviceSequence: 7,
  entityType: 'transaction', entitySyncId: '22222222-2222-4222-8222-222222222222',
  operation: 'INSERT', entityVersion: 1,
  payload: { amountPaid: 25, customerName: 'Test Customer', category: 'Ticket' },
  createdAt: '2026-12-25T10:00:00.000Z'
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const item = value as Record<string, unknown>
  return '{' + Object.keys(item).sort().map((key) => JSON.stringify(key) + ':' + canonical(item[key])).join(',') + '}'
}
const digest = createHash('sha256').update(canonical(change)).digest('hex')
function response(value: unknown, status = 200): Response { return new Response(JSON.stringify(value), { status }) }
function reference(): Record<string, unknown> {
  return { id: fileId, name: 'bmc-change-v1-' + deviceId + '-7.json', mimeType: 'application/json', trashed: false,
    appProperties: { productId: 'brotherhood-movie-center', workspaceId, recordType: 'change', changeId,
      originDeviceId: deviceId, deviceSequence: '7', digest } }
}

test('uploads a cloud journal entry and verifies the returned record content', async () => {
  let lists = 0
  const result = await publishGoogleDriveCloudChange({ accessToken: token, change, fetcher: async (input, init) => {
    const url = new URL(String(input))
    if (url.searchParams.get('alt') === 'media') return response(change)
    if (init?.method === 'POST') {
      const body = Buffer.from(init.body as Uint8Array).toString('utf8')
      assert.match(body, /"recordType":"change"/)
      assert.match(body, new RegExp('"digest":"' + digest + '"'))
      return response(reference())
    }
    lists += 1
    return response({ files: lists === 1 ? [] : [reference()] })
  } })
  assert.equal(result.fileId, fileId)
  assert.equal(lists, 2)
})

test('retries an existing identical change idempotently after verifying its body', async () => {
  let calls = 0
  const result = await publishGoogleDriveCloudChange({ accessToken: token, change, fetcher: async (input) => {
    calls += 1
    return new URL(String(input)).searchParams.get('alt') === 'media' ? response(change) : response({ files: [reference()] })
  } })
  assert.equal(result.changeId, changeId)
  assert.equal(calls, 2)
})

test('accepts canonical legacy entity IDs in the cloud protocol', async () => {
  const legacyId = 'aaaaaaaa-bbbb-0000-0000-cccccccccccc'
  let reachedDrive = false
  await assert.rejects(publishGoogleDriveCloudChange({
    accessToken: token,
    change: { ...change, entitySyncId: legacyId },
    fetcher: async () => {
      reachedDrive = true
      throw new Error('reached Drive after protocol validation')
    }
  }), /reached Drive after protocol validation/)
  assert.equal(reachedDrive, true)
})

test('rejects invalid change sequence before any Drive request', async () => {
  let calls = 0
  await assert.rejects(publishGoogleDriveCloudChange({ accessToken: token, change: { ...change, deviceSequence: 0 },
    fetcher: async () => { calls += 1; return response({ files: [] }) } }), /protocol validation/)
  assert.equal(calls, 0)
})

test('lists validated references and returns pagination cursor', async () => {
  const result = await listGoogleDriveCloudChanges({ accessToken: token, workspaceId, fetcher: async (input) => {
    assert.equal(new URL(String(input)).searchParams.get('spaces'), 'appDataFolder')
    return response({ files: [reference()], nextPageToken: 'page-two' })
  } })
  assert.equal(result.changes[0].changeId, changeId)
  assert.equal(result.nextPageToken, 'page-two')
})

test('rejects downloaded content whose SHA-256 does not match its Drive metadata', async () => {
  await assert.rejects(downloadGoogleDriveCloudChange({ accessToken: token, workspaceId,
    reference: { fileId, changeId, originDeviceId: deviceId, deviceSequence: 7, digest: 'a'.repeat(64) },
    fetcher: async () => response(change) }), /integrity check/)
})

test('rejects a downloaded change from another workspace', async () => {
  await assert.rejects(downloadGoogleDriveCloudChange({ accessToken: token, workspaceId,
    reference: { fileId, changeId, originDeviceId: deviceId, deviceSequence: 7, digest },
    fetcher: async () => response({ ...change, workspaceId: '44444444-4444-4444-8444-444444444444' }) }), /protocol validation/)
})


test('captures an appDataFolder change-feed start token', async () => {
  const result = await getGoogleDriveCloudChangesStartPageToken({
    accessToken: token,
    fetcher: async (input) => {
      const url = new URL(String(input))
      assert.equal(url.pathname, '/drive/v3/changes/startPageToken')
      assert.equal(url.searchParams.has('spaces'), false)
      assert.equal(url.searchParams.get('fields'), 'startPageToken')
      return response({ startPageToken: 'opaque-start-token-123' })
    }
  })
  assert.equal(result, 'opaque-start-token-123')
})

test('reads one validated Drive changes page and exposes only this workspace journal records', async () => {
  const result = await listGoogleDriveCloudChangesPage({
    accessToken: token, workspaceId, pageToken: 'opaque-page-token',
    fetcher: async (input) => {
      const url = new URL(String(input))
      assert.equal(url.pathname, '/drive/v3/changes')
      assert.equal(url.searchParams.get('spaces'), 'appDataFolder')
      assert.equal(url.searchParams.get('pageToken'), 'opaque-page-token')
      assert.equal(url.searchParams.get('includeRemoved'), 'true')
      assert.equal(url.searchParams.get('pageSize'), '1000')
      return response({
        changes: [
          { fileId, removed: false, file: reference() },
          { fileId: 'unrelated_file_123456', removed: false, file: {
            id: 'unrelated_file_123456', name: 'other-app-record.json', mimeType: 'application/json',
            appProperties: { productId: 'another-app', workspaceId, recordType: 'change' }
          } }
        ],
        newStartPageToken: 'opaque-next-start-token'
      })
    }
  })
  assert.equal(result.changes.length, 1)
  assert.equal(result.changes[0].fileId, fileId)
  assert.equal(result.newStartPageToken, 'opaque-next-start-token')
  assert.equal(result.nextPageToken, undefined)
})

test('preserves Drive changes pagination token without advancing the final start token', async () => {
  const result = await listGoogleDriveCloudChangesPage({
    accessToken: token, workspaceId, pageToken: 'opaque-page-token',
    fetcher: async () => response({ changes: [], nextPageToken: 'opaque-page-two' })
  })
  assert.deepEqual(result.changes, [])
  assert.equal(result.nextPageToken, 'opaque-page-two')
  assert.equal(result.newStartPageToken, undefined)
})

test('fails closed when Drive reports a removed appDataFolder item', async () => {
  await assert.rejects(listGoogleDriveCloudChangesPage({
    accessToken: token, workspaceId, pageToken: 'opaque-page-token',
    fetcher: async () => response({ changes: [{ fileId, removed: true }] })
  }), /removed appDataFolder item/)
})

test('rejects malformed Drive changes pagination metadata', async () => {
  await assert.rejects(listGoogleDriveCloudChangesPage({
    accessToken: token, workspaceId, pageToken: 'opaque-page-token',
    fetcher: async () => response({ changes: [], nextPageToken: 'page-two', newStartPageToken: 'new-start' })
  }), /invalid or ambiguous/)
})
