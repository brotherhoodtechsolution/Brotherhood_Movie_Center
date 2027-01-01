import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import {
  publishGoogleDriveAccountCheckpointV2Candidate,
  downloadGoogleDriveAccountCheckpointV2Candidate,
  discoverGoogleDriveAccountCheckpointV2Candidates
} from '../src/main/database/sync-google-drive-account-checkpoint-v2-transport.ts'
import type { AccountCloudCheckpointV2 } from '../src/main/database/sync-google-drive-account-checkpoint-v2.ts'
import type { SyncBootstrapSnapshot } from '../src/main/database/sync-bootstrap.ts'

const token = 'google_access_token_value_long_enough_for_validation'
const workspaceId = '33333333-3333-4333-8333-333333333333'
const sourceDeviceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const checkpointId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const snapshotBody: Omit<SyncBootstrapSnapshot, 'contentSha256'> = {
  protocolVersion: 1,
  snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceDeviceId,
  sourceLastSequence: 13,
  createdAt: '2026-12-26T10:00:00.000Z',
  profile: {
    syncId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    businessName: 'Brotherhood Movie Center',
    phone: '', email: '', address: '', registrationNumber: '',
    version: 1, updatedAt: null
  },
  businessDays: [], transactions: [], expenses: [], payments: [], tombstones: []
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    const item = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, canonical(item[key])]))
  }
  return value
}
function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}
const snapshot = { ...snapshotBody, contentSha256: hash(snapshotBody) }
const checkpointBody: Omit<AccountCloudCheckpointV2, 'contentSha256'> = {
  protocolVersion: 2, checkpointId, workspaceId,
  registryDigest: 'f'.repeat(64),
  resetGeneration:0,
  resetId:null,
  createdAt: '2026-12-26T10:05:00.000Z',
  snapshot,
  originBaselines: [{
    originDeviceId: sourceDeviceId,
    registrationGeneration: 1,
    highestContiguousSequence: 13
  }],
  schemaCompatibility: { minimum: 1, maximum: 1 },
  supportedEntityTypes: ['bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'],
  recordCounts: { businessDays: 0, transactions: 0, expenses: 0, payments: 0, tombstones: 0 }
}
const checkpoint: AccountCloudCheckpointV2 = { ...checkpointBody, contentSha256: hash(checkpointBody) }
function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } })
}
const fileId = 'drive_checkpoint_123456789'
let file: Record<string, unknown> | null = null
let bytes = Buffer.alloc(0)
let uploadCount = 0
function fetcher(): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input))
    if (url.pathname.endsWith('/files') && !init?.method) {
      return response({ files: file ? [file] : [] })
    }
    if (url.pathname.endsWith('/files') && init?.method === 'POST') {
      uploadCount += 1
      const multipart = Buffer.from(init.body as Uint8Array).toString('utf8')
      const marker = 'Content-Type: application/json; charset=UTF-8\r\n\r\n'
      const first = multipart.indexOf(marker) + marker.length
      const firstEnd = multipart.indexOf('\r\n--', first)
      const metadata = JSON.parse(multipart.slice(first, firstEnd)) as Record<string, unknown>
      const second = multipart.indexOf(marker, firstEnd) + marker.length
      const secondEnd = multipart.lastIndexOf('\r\n--')
      bytes = Buffer.from(multipart.slice(second, secondEnd))
      file = {
        id: fileId, name: metadata.name, mimeType: metadata.mimeType,
        size: String(bytes.length), appProperties: metadata.appProperties, trashed: false
      }
      return response(file)
    }
    if (url.pathname.endsWith('/' + fileId) && url.searchParams.get('alt') === 'media') {
      return new Response(bytes)
    }
    throw new Error('Unexpected Drive request: ' + url)
  }
}
function reset(): void {
  file = null
  bytes = Buffer.alloc(0)
  uploadCount = 0
}

test('publishes an immutable v2 candidate and verifies the downloaded checkpoint', async () => {
  reset()
  const reference = await publishGoogleDriveAccountCheckpointV2Candidate({
    accessToken: token, checkpoint, fetcher: fetcher()
  })
  assert.equal(reference.checkpointId, checkpointId)
  assert.equal(reference.contentSha256, checkpoint.contentSha256)
  assert.equal(reference.resetGeneration, 0)
  assert.equal(reference.resetId, null)
  assert.equal(uploadCount, 1)
  const restored = await downloadGoogleDriveAccountCheckpointV2Candidate({
    accessToken: token, reference, fetcher: fetcher()
  })
  assert.equal(restored.checkpointId, checkpointId)
  assert.deepEqual(restored.originBaselines, checkpoint.originBaselines)
})

test('retries the same candidate idempotently without uploading a duplicate', async () => {
  reset()
  const first = await publishGoogleDriveAccountCheckpointV2Candidate({
    accessToken: token, checkpoint, fetcher: fetcher()
  })
  const second = await publishGoogleDriveAccountCheckpointV2Candidate({
    accessToken: token, checkpoint, fetcher: fetcher()
  })
  assert.equal(second.fileId, first.fileId)
  assert.equal(uploadCount, 1)
})

test('rejects a candidate whose downloaded bytes fail the transport digest', async () => {
  reset()
  const reference = await publishGoogleDriveAccountCheckpointV2Candidate({
    accessToken: token, checkpoint, fetcher: fetcher()
  })
  bytes[bytes.length - 2] ^= 1
  await assert.rejects(downloadGoogleDriveAccountCheckpointV2Candidate({
    accessToken: token, reference, fetcher: fetcher()
  }), /integrity check/)
})

test('does not accept a candidate ID already stored with different content', async () => {
  reset()
  const reference = await publishGoogleDriveAccountCheckpointV2Candidate({
    accessToken: token, checkpoint, fetcher: fetcher()
  })
  const altered = { ...checkpoint, createdAt: '2026-12-26T11:00:00.000Z' }
  const alteredBody = { ...altered } as Record<string, unknown>
  delete alteredBody.contentSha256
  const changed = { ...altered, contentSha256: hash(alteredBody) }
  await assert.rejects(publishGoogleDriveAccountCheckpointV2Candidate({
    accessToken: token, checkpoint: changed, fetcher: fetcher()
  }), /already exists with different content/)
  assert.equal(uploadCount, 1)
  assert.equal(reference.checkpointId, checkpointId)
})

function checkpointReference(id: string, candidateId: string): Record<string, unknown> {
  return {
    id,
    name: 'bmc-account-checkpoint-v2-' + workspaceId + '-' + candidateId + '.json',
    mimeType: 'application/json',
    size: '1024',
    trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center',
      protocolVersion: '2',
      recordType: 'account_checkpoint_candidate',
      workspaceId,
      checkpointId: candidateId,
      registryDigest: 'f'.repeat(64),
      contentSha256: 'e'.repeat(64),
      fileSha256: 'd'.repeat(64)
    }
  }
}

test('discovers checkpoint candidates across every bounded Drive page', async () => {
  const firstId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const secondId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const requestedTokens: string[] = []
  const pagedFetcher: typeof fetch = async (input): Promise<Response> => {
    const url = new URL(String(input))
    requestedTokens.push(url.searchParams.get('pageToken') ?? '')
    if (!url.searchParams.has('pageToken')) {
      return response({ files: [checkpointReference('drive_checkpoint_page_0001', firstId)], nextPageToken: 'next-page-token' })
    }
    assert.equal(url.searchParams.get('pageToken'), 'next-page-token')
    return response({ files: [checkpointReference('drive_checkpoint_page_0002', secondId)] })
  }

  const references = await discoverGoogleDriveAccountCheckpointV2Candidates({
    accessToken: token, workspaceId, fetcher: pagedFetcher
  })

  assert.deepEqual(requestedTokens, ['', 'next-page-token'])
  assert.deepEqual(references.map(reference => reference.checkpointId), [firstId, secondId])
})

test('rejects duplicate checkpoint identities across Drive pages', async () => {
  const candidateId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
  const duplicateFetcher: typeof fetch = async (input): Promise<Response> => {
    const url = new URL(String(input))
    return url.searchParams.has('pageToken')
      ? response({ files: [checkpointReference('drive_checkpoint_page_0002', candidateId)] })
      : response({ files: [checkpointReference('drive_checkpoint_page_0001', candidateId)], nextPageToken: 'next-page-token' })
  }

  await assert.rejects(discoverGoogleDriveAccountCheckpointV2Candidates({
    accessToken: token, workspaceId, fetcher: duplicateFetcher
  }), /Duplicate Google Drive checkpoint candidate identity/)
})

test('rejects a repeated Drive checkpoint pagination token', async () => {
  let requests = 0
  const repeatedTokenFetcher: typeof fetch = async (): Promise<Response> => {
    requests += 1
    return response({ files: [], nextPageToken: 'repeat-token' })
  }

  await assert.rejects(discoverGoogleDriveAccountCheckpointV2Candidates({
    accessToken: token, workspaceId, fetcher: repeatedTokenFetcher
  }), /pagination token is invalid or repeated/)
  assert.equal(requests, 2)
})
