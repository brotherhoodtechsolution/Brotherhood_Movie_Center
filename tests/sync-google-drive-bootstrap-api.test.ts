import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  downloadGoogleDriveBootstrapPackage,
  listGoogleDriveBootstrapPackages,
  uploadGoogleDriveBootstrapPackage,
  type GoogleDriveBootstrapDescriptor,
  type GoogleDriveBootstrapFile
} from '../src/main/database/sync-google-drive-bootstrap-api.ts'

const accessToken = 'google_access_token_value_long_enough_for_validation'
const folderId = 'folder_123456789'
const descriptor: GoogleDriveBootstrapDescriptor = {
  snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  recipientDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  sourceLastSequence: 12
}
const fileId = 'drive_file_123456789'

function fileMetadata(bytes: Uint8Array): Record<string, unknown> {
  return {
    id: fileId,
    name: 'bmc-bootstrap-v1-' + descriptor.snapshotId + '.bmc',
    mimeType: 'application/octet-stream',
    size: String(bytes.byteLength),
    createdTime: '2026-12-25T10:00:00.000Z',
    appProperties: {
      protocolVersion: '1',
      packageType: 'bootstrap',
      snapshotId: descriptor.snapshotId,
      sourceDeviceId: descriptor.sourceDeviceId,
      recipientDeviceId: descriptor.recipientDeviceId,
      sourceLastSequence: String(descriptor.sourceLastSequence),
      contentSha256: createHash('sha256').update(bytes).digest('hex')
    }
  }
}
function jsonResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}
function normalizedFile(bytes: Uint8Array): GoogleDriveBootstrapFile {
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
    contentSha256: props.contentSha256,
    createdTime: value.createdTime as string
  }
}

test('bootstrap upload uses a separate resumable Drive session and chunked byte ranges', async () => {
  const bytes = Buffer.alloc(8 * 1024 * 1024 + 17, 0x5a)
  const calls: Array<{ url: string; method: string; range: string | null; length: number }> = []
  try {
    const uploaded = await uploadGoogleDriveBootstrapPackage({
      accessToken, folderId, descriptor, encryptedPackage: bytes,
      fetcher: async (input, init) => {
        const url = String(input)
        const method = init?.method ?? 'GET'
        const body = init?.body
        calls.push({
          url, method,
          range: new Headers(init?.headers).get('content-range'),
          length: body ? Buffer.from(body as ArrayBuffer).byteLength : 0
        })
        if (method === 'GET') return jsonResponse({ files: [] })
        if (method === 'POST') {
          assert.match(url, /uploadType=resumable/)
          assert.equal(new Headers(init?.headers).get('x-upload-content-length'), String(bytes.length))
          return new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=private-session-token' } })
        }
        if (calls.filter((call) => call.method === 'PUT').length === 1) {
          assert.equal(new Headers(init?.headers).get('content-range'), 'bytes 0-8388607/' + bytes.length)
          return new Response(null, { status: 308, headers: { range: 'bytes=0-8388607' } })
        }
        assert.equal(new Headers(init?.headers).get('content-range'), 'bytes 8388608-' + (bytes.length - 1) + '/' + bytes.length)
        return jsonResponse(fileMetadata(bytes))
      }
    })
    assert.equal(uploaded.size, bytes.length)
    assert.equal(uploaded.recipientDeviceId, descriptor.recipientDeviceId)
    assert.equal(calls.filter((call) => call.method === 'PUT').length, 2)
    assert.equal(calls.some((call) => call.url.includes('private-session-token') && call.method !== 'PUT'), false)
  } finally {
    bytes.fill(0)
  }
})

test('bootstrap upload retries from byte zero when Drive probe has no Range header', async () => {
  const bytes = Buffer.from('encrypted bootstrap envelope')
  let chunkAttempts = 0
  let probes = 0
  try {
    const uploaded = await uploadGoogleDriveBootstrapPackage({
      accessToken, folderId, descriptor, encryptedPackage: bytes,
      fetcher: async (_input, init) => {
        if (!init?.method) return jsonResponse({ files: [] })
        if (init.method === 'POST') {
          return new Response(null, {
            status: 200,
            headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=private-session-token' }
          })
        }
        const range = new Headers(init.headers).get('content-range')
        if (range === 'bytes */' + bytes.length) {
          probes += 1
          return new Response(null, { status: 308 })
        }
        chunkAttempts += 1
        if (chunkAttempts === 1) throw new TypeError('simulated network interruption before Drive receives bytes')
        assert.equal(range, 'bytes 0-' + (bytes.length - 1) + '/' + bytes.length)
        return jsonResponse(fileMetadata(bytes))
      }
    })
    assert.equal(uploaded.size, bytes.length)
    assert.equal(probes, 1)
    assert.equal(chunkAttempts, 2)
  } finally {
    bytes.fill(0)
  }
})


test('bootstrap upload resets retry budget after Drive confirms forward progress', async () => {
  const bytes = Buffer.alloc(4 * 8 * 1024 * 1024 + 17, 0x6b)
  let currentRange = ''
  let interruptedChunks = 0
  let completed = false
  try {
    const uploaded = await uploadGoogleDriveBootstrapPackage({
      accessToken, folderId, descriptor, encryptedPackage: bytes,
      fetcher: async (_input, init) => {
        if (!init?.method) return jsonResponse({ files: [] })
        if (init.method === 'POST') {
          return new Response(null, {
            status: 200,
            headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=private-session-token' }
          })
        }
        const range = new Headers(init.headers).get('content-range') ?? ''
        if (range.startsWith('bytes */')) {
          const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(currentRange)
          assert.ok(match)
          interruptedChunks += 1
          return new Response(null, {
            status: 308,
            headers: { range: 'bytes=0-' + match[2] }
          })
        }
        currentRange = range
        if (interruptedChunks < 4) {
          throw new TypeError('simulated interruption after Drive receives the chunk')
        }
        assert.equal(range, 'bytes 33554432-' + (bytes.length - 1) + '/' + bytes.length)
        completed = true
        return jsonResponse(fileMetadata(bytes))
      }
    })
    assert.equal(uploaded.size, bytes.length)
    assert.equal(interruptedChunks, 4)
    assert.equal(completed, true)
  } finally {
    bytes.fill(0)
  }
})

test('bootstrap upload retry reuses the exact existing file and rejects a digest conflict', async () => {
  const bytes = Buffer.from('encrypted bootstrap envelope')
  const existing = fileMetadata(bytes)
  const reused = await uploadGoogleDriveBootstrapPackage({
    accessToken, folderId, descriptor, encryptedPackage: bytes,
    fetcher: async (_input, init) => {
      assert.equal(init?.method, undefined)
      return jsonResponse({ files: [existing] })
    }
  })
  assert.equal(reused.id, fileId)
  const conflicting = {
    ...existing,
    appProperties: {
      ...(existing.appProperties as Record<string, string>),
      contentSha256: 'f'.repeat(64)
    }
  }
  await assert.rejects(uploadGoogleDriveBootstrapPackage({
    accessToken, folderId, descriptor, encryptedPackage: bytes,
    fetcher: async () => jsonResponse({ files: [conflicting] })
  }), /conflicts with this snapshot/)
  bytes.fill(0)
})

test('bootstrap listing filters by the exact recipient and optional source', async () => {
  const bytes = Buffer.from('encrypted bootstrap envelope')
  let requested = ''
  const files = await listGoogleDriveBootstrapPackages({
    accessToken, folderId,
    recipientDeviceId: descriptor.recipientDeviceId,
    sourceDeviceId: descriptor.sourceDeviceId,
    fetcher: async (input) => {
      requested = String(input)
      return jsonResponse({ files: [fileMetadata(bytes)] })
    }
  })
  assert.match(new URL(requested).searchParams.get('q') ?? '', /packageType/)
  assert.match(new URL(requested).searchParams.get('q') ?? '', new RegExp(descriptor.recipientDeviceId))
  assert.equal(files.length, 1)
  assert.equal(files[0].sourceDeviceId, descriptor.sourceDeviceId)
  bytes.fill(0)
})

test('bootstrap download verifies peer identities, exact size, and SHA-256', async () => {
  const bytes = Buffer.from('encrypted bootstrap envelope')
  const file = normalizedFile(bytes)
  const downloaded = await downloadGoogleDriveBootstrapPackage({
    accessToken, file,
    expectedSourceDeviceId: descriptor.sourceDeviceId,
    expectedRecipientDeviceId: descriptor.recipientDeviceId,
    fetcher: async () => new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } })
  })
  assert.deepEqual(downloaded, bytes)
  downloaded.fill(0)
  await assert.rejects(downloadGoogleDriveBootstrapPackage({
    accessToken, file,
    expectedSourceDeviceId: descriptor.recipientDeviceId,
    expectedRecipientDeviceId: descriptor.recipientDeviceId,
    fetcher: async () => new Response(bytes)
  }), /does not match the approved source/)
  const altered = Buffer.from(bytes)
  altered[0] ^= 0xff
  await assert.rejects(downloadGoogleDriveBootstrapPackage({
    accessToken, file,
    expectedSourceDeviceId: descriptor.sourceDeviceId,
    expectedRecipientDeviceId: descriptor.recipientDeviceId,
    fetcher: async () => new Response(altered)
  }), /size or SHA-256 integrity check/)
  bytes.fill(0)
  altered.fill(0)
})

test('bootstrap transport rejects a resumable session URL outside Google APIs', async () => {
  const bytes = Buffer.from('encrypted bootstrap envelope')
  await assert.rejects(uploadGoogleDriveBootstrapPackage({
    accessToken, folderId, descriptor, encryptedPackage: bytes,
    fetcher: async (_input, init) => {
      if (init?.method === 'POST') {
        return new Response(null, { status: 200, headers: { location: 'https://attacker.example/upload/session' } })
      }
      return jsonResponse({ files: [] })
    }
  }), /unsafe resumable upload session/)
  bytes.fill(0)
})


test('bootstrap upload resumes a persisted session from Drive-confirmed offset', async () => {
  const bytes = Buffer.alloc(2 * 256 * 1024 + 9, 0x3c)
  const savedUrl = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=restored-session'
  const calls: Array<{ method: string; range: string | null; url: string }> = []
  let completedCallback = false
  try {
    const uploaded = await uploadGoogleDriveBootstrapPackage({
      accessToken, folderId, descriptor, encryptedPackage: bytes,
      resumeSessionUrl: savedUrl,
      onSessionCompleted: () => { completedCallback = true },
      fetcher: async (input, init) => {
        const method = init?.method ?? 'GET'
        const url = String(input)
        const range = new Headers(init?.headers).get('content-range')
        calls.push({ method, range, url })
        if (method === 'GET') return jsonResponse({ files: [] })
        if (method === 'PUT' && range === 'bytes */' + bytes.length) {
          assert.equal(url, savedUrl)
          return new Response(null, { status: 308, headers: { range: 'bytes=0-262143' } })
        }
        assert.equal(method, 'PUT')
        assert.equal(url, savedUrl)
        assert.equal(range, 'bytes 262144-' + (bytes.length - 1) + '/' + bytes.length)
        return jsonResponse(fileMetadata(bytes))
      }
    })
    assert.equal(uploaded.size, bytes.length)
    assert.equal(calls.some(call => call.method === 'POST'), false)
    assert.equal(calls.filter(call => call.method === 'PUT').length, 2)
    assert.equal(completedCallback, true)
  } finally { bytes.fill(0) }
})

test('expired persisted upload session is replaced only after Drive reports it expired', async () => {
  const bytes = Buffer.from('encrypted bootstrap envelope')
  const savedUrl = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=expired-session'
  let createdUrl = ''
  let createdCount = 0
  try {
    const uploaded = await uploadGoogleDriveBootstrapPackage({
      accessToken, folderId, descriptor, encryptedPackage: bytes,
      resumeSessionUrl: savedUrl,
      onSessionCreated: url => { createdUrl = url; createdCount += 1 },
      fetcher: async (input, init) => {
        const url = String(input)
        if (!init?.method) return jsonResponse({ files: [] })
        if (url === savedUrl) return new Response(null, { status: 410 })
        if (init.method === 'POST') {
          return new Response(null, {
            status: 200,
            headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fresh-session' }
          })
        }
        return jsonResponse(fileMetadata(bytes))
      }
    })
    assert.equal(uploaded.size, bytes.length)
    assert.equal(createdUrl, 'https://www.googleapis.com/upload/drive/v3/files?upload_id=fresh-session')
    assert.equal(createdCount, 1)
  } finally { bytes.fill(0) }
})
