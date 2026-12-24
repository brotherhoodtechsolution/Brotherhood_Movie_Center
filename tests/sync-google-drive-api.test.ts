import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  downloadGoogleDriveSyncPackage,
  deleteGoogleDriveSyncPackage,
  listGoogleDriveSyncPackages,
  uploadGoogleDriveSyncPackage,
  verifyGoogleDriveSyncFolder,
  type GoogleDriveSyncPackageMetadata
} from '../src/main/database/sync-google-drive-api.ts'

const accessToken = 'google_access_token_value_long_enough_for_validation'
const folderId = 'folder_123456789'
const sender = '11111111-1111-4111-8111-111111111111'
const recipient = '22222222-2222-4222-8222-222222222222'
const changeId = '33333333-3333-4333-8333-333333333333'
const packageBytes = Buffer.from('BMC encrypted test package bytes')

function driveFile(size = packageBytes.length, packageType: 'change' | 'ack' = 'change'): Record<string, unknown> {
  return {
    id: 'drive_file_123456789',
    name: 'bmc-sync-v1-' + changeId + (packageType === 'ack' ? '-ack' : '') + '.bmc',
    mimeType: 'application/octet-stream',
    size: String(size),
    createdTime: '2026-12-24T10:00:00.000Z',
    appProperties: {
      protocolVersion: '1',
      packageType,
      senderDeviceId: sender,
      recipientDeviceId: recipient,
      changeId,
      sequence: '7',
      contentSha256: createHash('sha256').update(packageBytes).digest('hex')
    }
  }
}
function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json' }
  })
}
function fileMetadata(): GoogleDriveSyncPackageMetadata {
  return {
    id: 'drive_file_123456789',
    packageType: 'change',
    name: 'bmc-sync-v1-' + changeId + '.bmc',
    size: packageBytes.length,
    senderDeviceId: sender,
    recipientDeviceId: recipient,
    changeId,
    sequence: 7,
    contentSha256: createHash('sha256').update(packageBytes).digest('hex'),
    createdTime: '2026-12-24T10:00:00.000Z'
  }
}

test('Google Drive folder verification accepts only the selected live folder', async () => {
  const folder = await verifyGoogleDriveSyncFolder({
    accessToken, folderId,
    fetcher: async (input) => {
      assert.match(String(input), /fields=id%2Cname%2CmimeType%2Ctrashed/)
      return jsonResponse({ id: folderId, name: 'Brotherhood Shared Sync', mimeType: 'application/vnd.google-apps.folder', trashed: false })
    }
  })
  assert.equal(folder.name, 'Brotherhood Shared Sync')
  await assert.rejects(verifyGoogleDriveSyncFolder({
    accessToken, folderId,
    fetcher: async () => jsonResponse({ id: folderId, name: 'not a folder', mimeType: 'application/pdf', trashed: false })
  }), /Choose an existing/)
  await assert.rejects(verifyGoogleDriveSyncFolder({
    accessToken, folderId,
    fetcher: async () => jsonResponse({ id: folderId, name: 'trashed folder', mimeType: 'application/vnd.google-apps.folder', trashed: true })
  }), /Choose an existing/)
})

test('Google Drive package listing scopes results to the selected folder and recipient', async () => {
  let requestedUrl = ''
  const page = await listGoogleDriveSyncPackages({
    accessToken, folderId, recipientDeviceId: recipient,
    fetcher: async (input, init) => {
      requestedUrl = String(input)
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ' + accessToken)
      return jsonResponse({ files: [driveFile()] })
    }
  })
  const url = new URL(requestedUrl)
  assert.equal(url.pathname, '/drive/v3/files')
  assert.match(url.searchParams.get('q') ?? '', /folder_123456789/)
  assert.match(url.searchParams.get('q') ?? '', new RegExp(recipient))
  assert.equal(page.files.length, 1)
  assert.equal(page.files[0].sequence, 7)
})


test('Google Drive package listing filters by sender and follows page tokens', async () => {
  const requested: URL[] = []
  const page = await listGoogleDriveSyncPackages({
    accessToken, folderId, recipientDeviceId: recipient, senderDeviceId: sender,
    fetcher: async (input) => {
      const url = new URL(String(input))
      requested.push(url)
      if (requested.length === 1) return jsonResponse({ files: [driveFile()], nextPageToken: 'next-page-token' })
      return jsonResponse({ files: [{ ...driveFile(), id: 'drive_file_987654321' }] })
    }
  })
  assert.equal(requested.length, 1)
  assert.match(requested[0].searchParams.get('q') ?? '', new RegExp(sender))
  assert.equal(page.nextPageToken, 'next-page-token')
  const second = await listGoogleDriveSyncPackages({
    accessToken, folderId, recipientDeviceId: recipient, senderDeviceId: sender,
    pageToken: page.nextPageToken,
    fetcher: async (input) => {
      const url = new URL(String(input))
      requested.push(url)
      return jsonResponse({ files: [{ ...driveFile(), id: 'drive_file_987654321' }] })
    }
  })
  assert.equal(requested.length, 2)
  assert.equal(requested[1].searchParams.get('pageToken'), 'next-page-token')
  assert.equal(second.files[0].id, 'drive_file_987654321')
})

test('Google Drive package metadata requires the filename to match its change identity', async () => {
  await assert.rejects(listGoogleDriveSyncPackages({
    accessToken, folderId, recipientDeviceId: recipient,
    fetcher: async () => jsonResponse({
      files: [{ ...driveFile(), name: 'bmc-sync-v1-44444444-4444-4444-8444-444444444444.bmc' }]
    })
  }), /metadata failed validation/)
})

test('Google Drive package metadata treats pre-type packages as change packages', async () => {
  const legacyFile = driveFile()
  delete (legacyFile.appProperties as Record<string, unknown>).packageType
  const page = await listGoogleDriveSyncPackages({
    accessToken, folderId, recipientDeviceId: recipient,
    fetcher: async () => jsonResponse({ files: [legacyFile] })
  })
  assert.equal(page.files[0].packageType, 'change')
})

test('Google Drive package listing rejects malformed package metadata', async () => {
  await assert.rejects(listGoogleDriveSyncPackages({
    accessToken, folderId, recipientDeviceId: recipient,
    fetcher: async () => jsonResponse({ files: [{ ...driveFile(), name: '../private.db' }] })
  }), /metadata failed validation/)
})

test('Google Drive package upload sends bounded multipart encrypted bytes and validates returned identity', async () => {
  let requestUrl = ''
  let requestBody = ''
  const uploaded = await uploadGoogleDriveSyncPackage({
    accessToken, folderId,
    descriptor: { senderDeviceId: sender, recipientDeviceId: recipient, changeId, sequence: 7 },
    encryptedPackage: packageBytes,
    fetcher: async (input, init) => {
      if (!init?.method) return jsonResponse({ files: [] })
      requestUrl = String(input)
      requestBody = Buffer.from(init.body as ArrayBuffer).toString('utf8')
      assert.equal(init.method, 'POST')
      assert.match(new Headers(init?.headers).get('content-type') ?? '', /^multipart\/related; boundary=bmc_/)
      return jsonResponse(driveFile())
    }
  })
  assert.match(requestUrl, /uploadType=multipart/)
  assert.match(requestBody, /BMC encrypted test package bytes/)
  assert.equal(uploaded.changeId, changeId)
  assert.equal(uploaded.recipientDeviceId, recipient)
})

test('Google Drive upload retry reuses the exact existing package instead of creating a duplicate', async () => {
  let calls = 0
  const uploaded = await uploadGoogleDriveSyncPackage({
    accessToken, folderId,
    descriptor: { senderDeviceId: sender, recipientDeviceId: recipient, changeId, sequence: 7 },
    encryptedPackage: packageBytes,
    fetcher: async (input, init) => {
      calls += 1
      assert.equal(init?.method, undefined)
      assert.match(new URL(String(input)).searchParams.get('q') ?? '', /changeId/)
      return jsonResponse({ files: [driveFile()] })
    }
  })
  assert.equal(calls, 1)
  assert.equal(uploaded.id, 'drive_file_123456789')
})

test('Google Drive upload retry refuses an existing package with conflicting routing metadata', async () => {
  await assert.rejects(uploadGoogleDriveSyncPackage({
    accessToken, folderId,
    descriptor: {
      senderDeviceId: sender,
      recipientDeviceId: '44444444-4444-4444-8444-444444444444',
      changeId,
      sequence: 7
    },
    encryptedPackage: packageBytes,
    fetcher: async () => jsonResponse({ files: [driveFile()] })
  }), /conflicts with this synchronization change/)
})

test('Google Drive upload retry rejects same-size content that differs from the stored package', async () => {
  const altered = Buffer.from(packageBytes)
  altered[0] ^= 0xff
  await assert.rejects(uploadGoogleDriveSyncPackage({
    accessToken, folderId,
    descriptor: { senderDeviceId: sender, recipientDeviceId: recipient, changeId, sequence: 7 },
    encryptedPackage: altered,
    fetcher: async () => jsonResponse({ files: [driveFile()] })
  }), /conflicts with this synchronization change/)
})

test('Google Drive package download checks recipient and exact byte length', async () => {
  const downloaded = await downloadGoogleDriveSyncPackage({
    accessToken, file: fileMetadata(), expectedRecipientDeviceId: recipient,
    fetcher: async (input) => {
      const url = new URL(String(input))
      assert.equal(url.searchParams.get('alt'), 'media')
      return new Response(packageBytes, { status: 200, headers: { 'content-length': String(packageBytes.length) } })
    }
  })
  assert.deepEqual(downloaded, packageBytes)
  downloaded.fill(0)
  await assert.rejects(downloadGoogleDriveSyncPackage({
    accessToken, file: fileMetadata(), expectedRecipientDeviceId: sender,
    fetcher: async () => new Response(packageBytes)
  }), /not addressed to this device/)
})

test('Google Drive package download rejects bytes whose digest differs from Drive metadata', async () => {
  const altered = Buffer.from(packageBytes)
  altered[0] ^= 0xff
  await assert.rejects(downloadGoogleDriveSyncPackage({
    accessToken, file: fileMetadata(), expectedRecipientDeviceId: recipient,
    fetcher: async () => new Response(altered, { status: 200 })
  }), /content digest does not match/)
})

test('Google Drive package cleanup deletes only a package addressed to this device', async () => {
  let requestUrl = ''
  const file = fileMetadata()
  await deleteGoogleDriveSyncPackage({
    accessToken,
    file,
    expectedRecipientDeviceId: recipient,
    fetcher: async (input, init) => {
      requestUrl = String(input)
      assert.equal(init?.method, 'DELETE')
      return new Response(null, { status: 204 })
    }
  })
  assert.match(requestUrl, /drive_file_123456789$/)
  await assert.rejects(deleteGoogleDriveSyncPackage({
    accessToken,
    file,
    expectedRecipientDeviceId: sender,
    fetcher: async () => new Response(null, { status: 204 })
  }), /not addressed to this device/)
})

test('Google Drive API errors do not leak response bodies or tokens', async () => {
  await assert.rejects(listGoogleDriveSyncPackages({
    accessToken, folderId, recipientDeviceId: recipient,
    fetcher: async () => new Response('sensitive google error payload', { status: 401 })
  }), /authorization expired or was revoked/)
})


test('Google Drive acknowledgement upload ignores a same-change change package during retry lookup', async () => {
  let posted = false
  const uploaded = await uploadGoogleDriveSyncPackage({
    accessToken, folderId,
    descriptor: { senderDeviceId: sender, recipientDeviceId: recipient, changeId, sequence: 7, packageType: 'ack' },
    encryptedPackage: packageBytes,
    fetcher: async (_input, init) => {
      if (!init?.method) return jsonResponse({ files: [driveFile()] })
      posted = true
      return jsonResponse(driveFile(packageBytes.length, 'ack'))
    }
  })
  assert.equal(posted, true)
  assert.equal(uploaded.packageType, 'ack')
})

test('Google Drive acknowledgement packages have a distinct type and filename', async () => {
  const ackFile = driveFile(packageBytes.length, 'ack')
  const page = await listGoogleDriveSyncPackages({
    accessToken, folderId, recipientDeviceId: recipient,
    fetcher: async () => jsonResponse({ files: [ackFile] })
  })
  assert.equal(page.files[0].packageType, 'ack')
  assert.match(page.files[0].name, /-ack\.bmc$/)
  let uploadedBody = ''
  let uploadCalls = 0
  const uploaded = await uploadGoogleDriveSyncPackage({
    accessToken, folderId,
    descriptor: { senderDeviceId: sender, recipientDeviceId: recipient, changeId, sequence: 7, packageType: 'ack' },
    encryptedPackage: packageBytes,
    fetcher: async (_input, init) => {
      uploadCalls += 1
      if (!init?.method) return jsonResponse({ files: [] })
      uploadedBody = Buffer.from(init.body as ArrayBuffer).toString('utf8')
      return jsonResponse(ackFile)
    }
  })
  assert.equal(uploadCalls, 2)
  assert.equal(uploaded.packageType, 'ack')
  assert.match(uploaded.name, /-ack\.bmc$/)
  assert.match(uploadedBody, /"packageType":"ack"/)
})
