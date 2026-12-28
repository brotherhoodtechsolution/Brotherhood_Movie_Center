import assert from 'node:assert/strict'
import testRunner from 'node:test'
import {
  createGoogleDriveAccountOwnerRecord,
  digestGoogleDriveAccountOwnerRecord
} from '../src/main/database/sync-google-drive-account-owner.ts'
import {
  discoverGoogleDriveAccountOwner,
  publishGoogleDriveAccountOwner
} from '../src/main/database/sync-google-drive-account-owner-transport.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const record = createGoogleDriveAccountOwnerRecord({
  workspaceId, googleSubject: 'stable-google-subject',
  administratorUsername: 'original-admin', createdAt: '2026-12-28T00:00:00.000Z'
})
const token = 'x'.repeat(40)
const digest = digestGoogleDriveAccountOwnerRecord(record)
const metadata = (id: string): { id: string; name: string; mimeType: string; trashed: boolean; appProperties: { productId: string; protocolVersion: string; recordType: string; workspaceId: string; digest: string } } => ({
  id, name: 'bmc-workspace-owner-v1-' + workspaceId + '.json',
  mimeType: 'application/json', trashed: false,
  appProperties: {
    productId: 'brotherhood-movie-center', protocolVersion: '1',
    recordType: 'workspace-owner', workspaceId, digest
  }
})
function json(value: unknown): Response {
  const body = JSON.stringify(value)
  return new Response(body, { status: 200, headers: {
    'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body))
  } })
}
function media(value: unknown): Response {
  const body = JSON.stringify(value)
  return new Response(body, { status: 200, headers: {
    'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body))
  } })
}

testRunner('discovers and verifies the registered Google workspace owner', async () => {
  const fetcher: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('/files?')) return json({ files: [metadata('ownerfile1234567890')] })
    return media(record)
  }
  const result = await discoverGoogleDriveAccountOwner({ accessToken: token, workspaceId, fetcher })
  assert.equal(result?.record.googleSubject, 'stable-google-subject')
  assert.equal(result?.record.administratorUsername, 'original-admin')
})

testRunner('returns null when no owner record exists', async () => {
  const fetcher: typeof fetch = async () => json({ files: [] })
  assert.equal(await discoverGoogleDriveAccountOwner({ accessToken: token, workspaceId, fetcher }), null)
})

testRunner('rejects a genuinely oversized workspace owner response using its numeric content length', async () => {
  const fetcher: typeof fetch = async () => new Response('{}', {
    status: 200, headers: { 'content-type': 'application/json', 'content-length': String(16 * 1024 + 1) }
  })
  await assert.rejects(
    discoverGoogleDriveAccountOwner({ accessToken: token, workspaceId, fetcher }),
    /response exceeds the size limit/
  )
})

testRunner('rejects owner metadata bound to another workspace', async () => {
  const fetcher: typeof fetch = async () => json({ files: [{
    ...metadata('ownerfile1234567890'),
    appProperties: { ...metadata('ownerfile1234567890').appProperties, workspaceId: '22222222-2222-4222-8222-222222222222' }
  }] })
  await assert.rejects(discoverGoogleDriveAccountOwner({ accessToken: token, workspaceId, fetcher }), /metadata failed validation/)
})

testRunner('rejects a downloaded owner record with a changed digest', async () => {
  const fetcher: typeof fetch = async (input) => {
    if (String(input).includes('/files?')) return json({ files: [metadata('ownerfile1234567890')] })
    return media({ ...record, administratorUsername: 'changed-admin' })
  }
  await assert.rejects(discoverGoogleDriveAccountOwner({ accessToken: token, workspaceId, fetcher }), /integrity verification/)
})

testRunner('publishes only when no owner exists and verifies the uploaded immutable record', async () => {
  let uploaded = false
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.includes('/upload/drive/v3/files')) {
      uploaded = true
      assert.equal(init?.method, 'POST')
      // Upload responses can contain expanded Drive metadata. The client
      // must ignore this body and verify the stored owner through bounded reads.
      return new Response('x'.repeat(20 * 1024), {
        status: 200, headers: { 'content-length': String(20 * 1024) }
      })
    }
    if (url.includes('/files?')) return json({ files: uploaded ? [metadata('ownerfile1234567890')] : [] })
    return media(record)
  }
  const result = await publishGoogleDriveAccountOwner({ accessToken: token, record, fetcher })
  assert.equal(result.record.googleSubject, 'stable-google-subject')
  assert.equal(uploaded, true)
})

testRunner('refuses to overwrite an existing different owner', async () => {
  const other = createGoogleDriveAccountOwnerRecord({
    workspaceId, googleSubject: 'another-google-subject',
    administratorUsername: 'original-admin', createdAt: '2026-12-28T00:00:00.000Z'
  })
  const otherDigest = digestGoogleDriveAccountOwnerRecord(other)
  const fetcher: typeof fetch = async (input) => {
    const url = String(input)
    if (url.includes('/files?')) return json({ files: [{
      ...metadata('ownerfile1234567890'),
      appProperties: { ...metadata('ownerfile1234567890').appProperties, digest: otherDigest }
    }] })
    return media(other)
  }
  await assert.rejects(publishGoogleDriveAccountOwner({ accessToken: token, record, fetcher }), /different Google Drive workspace owner/)
})
