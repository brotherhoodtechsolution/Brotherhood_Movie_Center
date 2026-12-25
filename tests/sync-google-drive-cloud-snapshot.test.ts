import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { discoverGoogleDriveCloudSnapshot, publishGoogleDriveCloudSnapshot, downloadGoogleDriveCloudSnapshot } from '../src/main/database/sync-google-drive-cloud-snapshot.ts'
import type { SyncBootstrapSnapshot } from '../src/main/database/sync-bootstrap.ts'

const token = 'google_access_token_value_long_enough_for_validation'
const workspaceId = '33333333-3333-4333-8333-333333333333'
const snapshot: SyncBootstrapSnapshot = {
  protocolVersion: 1,
  snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  sourceLastSequence: 12,
  createdAt: '2026-12-26T10:00:00.000Z',
  profile: {
    syncId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    businessName: 'Brotherhood Movie Center',
    phone: '', email: '', address: '', registrationNumber: '',
    version: 1, updatedAt: null
  },
  businessDays: [], transactions: [], expenses: [], payments: [], tombstones: [],
  contentSha256: ''
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    const item = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, canonical(item[key])]))
  }
  return value
}
const { contentSha256: _ignored, ...body } = snapshot
snapshot.contentSha256 = createHash('sha256').update(JSON.stringify(canonical(body))).digest('hex')
function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}
const fileId = 'drive_snapshot_123456789'
let file: Record<string, unknown> | null = null
let bytes = Buffer.alloc(0)
function fileMetadata(): Record<string, unknown> {
  assert.ok(file)
  return file
}
function makeFetcher() {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/files') && !init?.method) {
      return response({ files: file ? [fileMetadata()] : [] })
    }
    if (url.pathname.endsWith('/files') && init?.method === 'POST') {
      const bodyBytes = Buffer.from(init.body as Uint8Array)
      const text = bodyBytes.toString('utf8')
      const jsonStart = text.indexOf('{')
      const jsonEnd = text.indexOf('\r\n--', jsonStart)
      const metadata = JSON.parse(text.slice(jsonStart, jsonEnd)) as Record<string, unknown>
      const props = metadata.appProperties as Record<string, unknown>
      bytes = Buffer.from(text.slice(text.indexOf('application/json; charset=UTF-8', jsonEnd) + 'application/json; charset=UTF-8\r\n\r\n'.length, text.lastIndexOf('\r\n--')))
      file = {
        id: fileId, name: metadata.name, mimeType: metadata.mimeType,
        size: String(bytes.length), appProperties: props, trashed: false
      }
      return response(file)
    }
    if (url.pathname.endsWith('/' + fileId) && url.searchParams.get('alt') === 'media') {
      return new Response(bytes)
    }
    throw new Error('Unexpected Drive request: ' + url)
  }
}

test('publishes an immutable initial snapshot to appDataFolder and verifies it by rediscovery', async () => {
  file = null
  bytes = Buffer.alloc(0)
  const result = await publishGoogleDriveCloudSnapshot({ accessToken: token, workspaceId, snapshot, fetcher: makeFetcher() })
  assert.equal(result.fileId, fileId)
  assert.equal(result.sourceLastSequence, 12)
  assert.match(String((file?.appProperties as Record<string, unknown>).recordType), /initial_snapshot/)
})

test('download verifies the full file digest and snapshot identity before returning data', async () => {
  const reference = await publishGoogleDriveCloudSnapshot({ accessToken: token, workspaceId, snapshot, fetcher: makeFetcher() })
  const restored = await downloadGoogleDriveCloudSnapshot({ accessToken: token, reference, fetcher: makeFetcher() })
  assert.equal(restored.snapshotId, snapshot.snapshotId)
  assert.equal(restored.sourceLastSequence, snapshot.sourceLastSequence)
})

test('refuses to overwrite a different initial snapshot already in the workspace', async () => {
  const { contentSha256: _oldDigest, ...changedBody } = { ...snapshot, snapshotId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }\n  const changed = { ...changedBody, contentSha256: createHash('sha256').update(JSON.stringify(canonical(changedBody))).digest('hex') }
  await assert.rejects(publishGoogleDriveCloudSnapshot({ accessToken: token, workspaceId, snapshot: changed, fetcher: makeFetcher() }), /already has a different initial snapshot/)
})

test('rejects corrupted downloaded snapshot bytes', async () => {
  const reference = await publishGoogleDriveCloudSnapshot({ accessToken: token, workspaceId, snapshot, fetcher: makeFetcher() })
  bytes[bytes.length - 2] ^= 1
  await assert.rejects(downloadGoogleDriveCloudSnapshot({ accessToken: token, reference, fetcher: makeFetcher() }), /integrity check/)
})

test('discovers the existing snapshot for a newly connected computer without creating another', async () => {
  const reference = await discoverGoogleDriveCloudSnapshot({ accessToken: token, workspaceId, fetcher: makeFetcher() })
  assert.equal(reference?.snapshotId, snapshot.snapshotId)
})

test('refuses ambiguous duplicate initial snapshots', async () => {
  const current = file
  file = current ? [current, { ...current, id: 'drive_snapshot_987654321' }] as unknown as Record<string, unknown> : null
  await assert.rejects(discoverGoogleDriveCloudSnapshot({ accessToken: token, workspaceId, fetcher: async () => response({ files: file as unknown[] }) }), /Multiple initial snapshots/)
  file = current
})
