import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  downloadGoogleDriveAccountDeviceAcknowledgementV2,
  listGoogleDriveAccountDeviceAcknowledgementsV2,
  publishGoogleDriveAccountDeviceAcknowledgementV2
} from '../src/main/database/sync-google-drive-account-acknowledgement-v2-transport.ts'
import type { GoogleDriveAccountDeviceAcknowledgementV2 } from '../src/main/database/sync-google-drive-account-acknowledgement-v2.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const acknowledgingDeviceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const originDeviceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const credentialBindingId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const fingerprint = 'a'.repeat(64)
const fileId = 'drive_ack_v2_file_123456'
const acknowledgement: GoogleDriveAccountDeviceAcknowledgementV2 = {
  protocolVersion: 2,
  workspaceId,
  acknowledgingDeviceId,
  registrationGeneration: 1,
  credentialBindingId,
  credentialFingerprintSha256: fingerprint,
  originDeviceId,
  highestContiguousSequence: 7,
  createdAt: '2026-12-26T12:00:00.000Z',
  signatureBase64Url: 'A'.repeat(86)
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const row = value as Record<string, unknown>
  return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
}
const digest = createHash('sha256').update(canonical(acknowledgement)).digest('hex')
function metadata(id = fileId): Record<string, unknown> {
  return {
    id,
    name: 'bmc-ack-v2-' + acknowledgingDeviceId + '-' + originDeviceId + '-7.json',
    mimeType: 'application/json',
    appProperties: {
      productId: 'brotherhood-movie-center',
      workspaceId,
      recordType: 'acknowledgement_v2',
      protocolVersion: '2',
      acknowledgingDeviceId,
      registrationGeneration: '1',
      credentialBindingId,
      credentialFingerprintSha256: fingerprint,
      originDeviceId,
      highestContiguousSequence: '7',
      digest
    },
    trashed: false
  }
}
function response(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}
function fetcherForPublish(): typeof fetch {
  let discoveries = 0
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.hostname === 'www.googleapis.com' && url.pathname === '/drive/v3/files') {
      discoveries += 1
      return response({ files: discoveries === 1 ? [] : [metadata()] })
    }
    if (url.hostname === 'www.googleapis.com' && url.pathname === '/upload/drive/v3/files' && init?.method === 'POST') {
      return response(metadata())
    }
    if (url.hostname === 'www.googleapis.com' && url.pathname === '/drive/v3/files/' + fileId) {
      return response(acknowledgement)
    }
    throw new Error('Unexpected mocked Google Drive request: ' + url.toString())
  }) as typeof fetch
}

test('publishes an immutable v2 acknowledgement and verifies its uploaded body', async () => {
  const result = await publishGoogleDriveAccountDeviceAcknowledgementV2({
    accessToken: 'google_access_token_long_enough_for_test',
    acknowledgement,
    fetcher: fetcherForPublish()
  })
  assert.deepEqual(result, { fileId, digest })
})

test('lists and downloads a v2 acknowledgement with its generation and credential binding', async () => {
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    if (url.pathname === '/drive/v3/files' && !url.pathname.endsWith('/' + fileId)) {
      return response({ files: [metadata()] })
    }
    if (url.pathname === '/drive/v3/files/' + fileId) return response(acknowledgement)
    throw new Error('Unexpected mocked Google Drive request: ' + url.toString())
  }) as typeof fetch
  const references = await listGoogleDriveAccountDeviceAcknowledgementsV2({
    accessToken: 'google_access_token_long_enough_for_test', workspaceId, fetcher
  })
  assert.equal(references.length, 1)
  assert.equal(references[0].registrationGeneration, 1)
  assert.equal(references[0].credentialBindingId, credentialBindingId)
  const downloaded = await downloadGoogleDriveAccountDeviceAcknowledgementV2({
    accessToken: 'google_access_token_long_enough_for_test',
    reference: references[0],
    fetcher
  })
  assert.deepEqual(downloaded, acknowledgement)
})

test('rejects duplicate v2 acknowledgement records for the same device sequence', async () => {
  const fetcher = (async () => response({ files: [metadata(), metadata('drive_ack_v2_file_654321')] })) as typeof fetch
  await assert.rejects(listGoogleDriveAccountDeviceAcknowledgementsV2({
    accessToken: 'google_access_token_long_enough_for_test', workspaceId, fetcher
  }), /duplicate signed acknowledgement records/)
})

test('rejects cloud metadata whose credential fingerprint differs from the record', async () => {
  const changed = metadata()
  ;(changed.appProperties as Record<string, unknown>).credentialFingerprintSha256 = 'b'.repeat(64)
  const fetcher = (async () => response({ files: [changed] })) as typeof fetch
  await assert.rejects(listGoogleDriveAccountDeviceAcknowledgementsV2({
    accessToken: 'google_access_token_long_enough_for_test', workspaceId, fetcher
  }), /metadata failed validation/)
})
