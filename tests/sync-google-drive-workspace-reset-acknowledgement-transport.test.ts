import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import {
  downloadGoogleDriveWorkspaceResetAcknowledgement,
  listGoogleDriveWorkspaceResetAcknowledgements,
  publishGoogleDriveWorkspaceResetAcknowledgement
} from '../src/main/database/sync-google-drive-workspace-reset-acknowledgement-transport.ts'
import type { GoogleDriveWorkspaceResetAcknowledgement } from '../src/main/database/sync-google-drive-workspace-reset-acknowledgement.ts'
import type { GoogleDriveWorkspaceResetRecord } from '../src/main/database/sync-google-drive-workspace-reset-generation.ts'
import { getVerifiedGoogleDriveWorkspaceResetAcknowledgedDeviceIds, signGoogleDriveWorkspaceResetAcknowledgement, verifyGoogleDriveWorkspaceResetAcknowledgementWithDeviceRegistry } from '../src/main/database/sync-google-drive-workspace-reset-acknowledgement-signature.ts'
import { signGoogleDriveWorkspaceResetRecord, verifyGoogleDriveWorkspaceResetRecordWithDeviceRegistryReadOnly } from '../src/main/database/sync-google-drive-workspace-reset-signature.ts'

const token = 'google_access_token_value_long_enough_for_validation'
const reset: GoogleDriveWorkspaceResetRecord = {
  protocolVersion: 1, workspaceId: '33333333-3333-4333-8333-333333333333',
  resetId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', generation: 1, previousGeneration: 0,
  registryDigest: 'a'.repeat(64), initiatorDeviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  requiredDeviceIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
  createdAt: '2027-01-01T08:00:00.000Z', signature: 's'.repeat(86)
}
const acknowledgement: GoogleDriveWorkspaceResetAcknowledgement = {
  protocolVersion: 1, workspaceId: reset.workspaceId, resetId: reset.resetId, generation: 1,
  finalSequence: 17, deviceId: reset.requiredDeviceIds[1]!, createdAt: '2027-01-01T08:01:00.000Z', signature: 'a'.repeat(86)
}
function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  const row = value as Record<string, unknown>
  return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
}
const digest = createHash('sha256').update(canonical(acknowledgement)).digest('hex')
const fileId = 'drive_reset_ack_123456789'
function response(value: unknown, status = 200): Response { return new Response(JSON.stringify(value), { status }) }
function metadata(): Record<string, unknown> {
  return {
    id: fileId, name: 'bmc-workspace-reset-ack-v1-' + reset.resetId + '-' + acknowledgement.deviceId + '.json',
    mimeType: 'application/json', trashed: false,
    appProperties: { productId: 'brotherhood-movie-center', recordType: 'workspace-reset-ack',
      workspaceId: reset.workspaceId, resetId: reset.resetId, generation: '1', finalSequence: String(acknowledgement.finalSequence),
      deviceId: acknowledgement.deviceId, digest }
  }
}

test('publishes immutable device acknowledgement and confirms downloaded bytes', async () => {
  let listings = 0
  const result = await publishGoogleDriveWorkspaceResetAcknowledgement({
    accessToken: token, reset, acknowledgement,
    fetcher: async (input, init) => {
      const url = new URL(String(input))
      if (url.searchParams.get('alt') === 'media') return response(acknowledgement)
      if (init?.method === 'POST') return response(metadata())
      listings += 1
      return response({ files: listings === 1 ? [] : [metadata()] })
    }
  })
  assert.equal(result.digest, digest)
  assert.equal(result.deviceId, acknowledgement.deviceId)
  assert.equal(listings, 2)
})

test('retries an identical acknowledgement without uploading a duplicate', async () => {
  let uploads = 0
  const result = await publishGoogleDriveWorkspaceResetAcknowledgement({
    accessToken: token, reset, acknowledgement,
    fetcher: async (input, init) => {
      if (new URL(String(input)).searchParams.get('alt') === 'media') return response(acknowledgement)
      if (init?.method === 'POST') uploads += 1
      return response({ files: [metadata()] })
    }
  })
  assert.equal(result.fileId, fileId)
  assert.equal(uploads, 0)
})

test('rejects conflicting duplicate acknowledgement identities without upload', async () => {
  let uploads = 0
  const conflict = { ...metadata(), id: 'drive_reset_ack_987654321',
    appProperties: { ...metadata().appProperties, digest: 'b'.repeat(64) } }
  await assert.rejects(publishGoogleDriveWorkspaceResetAcknowledgement({
    accessToken: token, reset, acknowledgement,
    fetcher: async (_input, init) => {
      if (init?.method === 'POST') uploads += 1
      return response({ files: [metadata(), conflict] })
    }
  }), /Duplicate workspace reset acknowledgement identities/)
  assert.equal(uploads, 0)
})

test('lists acknowledgements scoped to the exact reset and generation', async () => {
  const result = await listGoogleDriveWorkspaceResetAcknowledgements({
    accessToken: token, reset,
    fetcher: async input => {
      const query = new URL(String(input)).searchParams.get('q') ?? ''
      assert.match(query, /workspaceId/)
      assert.match(query, /resetId/)
      return response({ files: [metadata()] })
    }
  })
  assert.equal(result.length, 1)
  assert.equal(result[0].deviceId, acknowledgement.deviceId)
})

test('downloads and checks acknowledgement content digest', async () => {
  const reference = { fileId, workspaceId: reset.workspaceId, resetId: reset.resetId,
    generation: 1, finalSequence: acknowledgement.finalSequence, deviceId: acknowledgement.deviceId, digest }
  const result = await downloadGoogleDriveWorkspaceResetAcknowledgement({
    accessToken: token, reset, reference, fetcher: async () => response(acknowledgement)
  })
  assert.deepEqual(result, acknowledgement)
  await assert.rejects(downloadGoogleDriveWorkspaceResetAcknowledgement({
    accessToken: token, reset, reference,
    fetcher: async () => response({ ...acknowledgement, createdAt: '2027-01-01T08:02:00.000Z' })
  }), /listing reference or digest/)
})

test('rejects a downloaded reference for a device outside frozen membership before Drive access', async () => {
  let calls = 0
  await assert.rejects(downloadGoogleDriveWorkspaceResetAcknowledgement({
    accessToken: token, reset,
    reference: {
      fileId, workspaceId: reset.workspaceId, resetId: reset.resetId, generation: 1,
      finalSequence: 17, deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', digest
    },
    fetcher: async () => { calls += 1; return response(acknowledgement) }
  }), /reference is invalid/)
  assert.equal(calls, 0)
})

test('rejects acknowledgements from devices outside frozen membership before Drive access', async () => {
  let calls = 0
  await assert.rejects(publishGoogleDriveWorkspaceResetAcknowledgement({
    accessToken: token, reset,
    acknowledgement: { ...acknowledgement, deviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
    fetcher: async () => { calls += 1; return response({ files: [] }) }
  }), /transport validation/)
  assert.equal(calls, 0)
})


test('accepts only signatures from the exact active registered device credential without mutating it', () => {
  const pair = generateKeyPairSync('ed25519')
  const publicDer = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const fingerprint = createHash('sha256').update(Buffer.from(publicDer, 'base64')).digest('hex')
  const signed = signGoogleDriveWorkspaceResetAcknowledgement(
    {
      protocolVersion: acknowledgement.protocolVersion,
      workspaceId: acknowledgement.workspaceId,
      resetId: acknowledgement.resetId,
      generation: acknowledgement.generation,
      finalSequence: acknowledgement.finalSequence,
      deviceId: acknowledgement.deviceId,
      createdAt: acknowledgement.createdAt
    },
    pair.privateKey
  )
  const db = {
    prepare: (sql: string) => {
      assert.match(sql, /device_credentials/)
      assert.match(sql, /d\.status = 'active'/)
      return { get: (deviceId: string) => deviceId === acknowledgement.deviceId
        ? { public_key_der_base64: publicDer, key_fingerprint_sha256: fingerprint }
        : undefined }
    }
  } as unknown as import('better-sqlite3').Database
  assert.equal(verifyGoogleDriveWorkspaceResetAcknowledgementWithDeviceRegistry(db, signed), true)
  assert.equal(verifyGoogleDriveWorkspaceResetAcknowledgementWithDeviceRegistry(db, {
    ...signed, deviceId: reset.requiredDeviceIds[0]!
  }), false)
})

test('rejects reset acknowledgement signatures from revoked or unknown devices', () => {
  const pair = generateKeyPairSync('ed25519')
  const signed = signGoogleDriveWorkspaceResetAcknowledgement(
    {
      protocolVersion: acknowledgement.protocolVersion,
      workspaceId: acknowledgement.workspaceId,
      resetId: acknowledgement.resetId,
      generation: acknowledgement.generation,
      finalSequence: acknowledgement.finalSequence,
      deviceId: acknowledgement.deviceId,
      createdAt: acknowledgement.createdAt
    },
    pair.privateKey
  )
  const db = { prepare: () => ({ get: () => undefined }) } as unknown as import('better-sqlite3').Database
  assert.equal(verifyGoogleDriveWorkspaceResetAcknowledgementWithDeviceRegistry(db, signed), false)
})


test('returns only verified acknowledgements for the exact reset and active device registry', () => {
  const pair = generateKeyPairSync('ed25519')
  const publicDer = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const fingerprint = createHash('sha256').update(Buffer.from(publicDer, 'base64')).digest('hex')
  const unsigned = {
    protocolVersion: acknowledgement.protocolVersion,
    workspaceId: acknowledgement.workspaceId,
    resetId: acknowledgement.resetId,
    generation: acknowledgement.generation,
    finalSequence: acknowledgement.finalSequence,
    deviceId: acknowledgement.deviceId,
    createdAt: acknowledgement.createdAt
  } as const
  const signed = signGoogleDriveWorkspaceResetAcknowledgement(unsigned, pair.privateKey)
  const db = {
    prepare: () => ({
      get: () => ({ public_key_der_base64: publicDer, key_fingerprint_sha256: fingerprint })
    })
  } as unknown as import('better-sqlite3').Database
  assert.deepEqual(
    getVerifiedGoogleDriveWorkspaceResetAcknowledgedDeviceIds(db, reset, [signed]),
    [acknowledgement.deviceId]
  )
  assert.throws(
    () => getVerifiedGoogleDriveWorkspaceResetAcknowledgedDeviceIds(
      db, reset, [{ ...signed, createdAt: '2027-01-01T08:02:00.000Z' }]
    ),
    /lacks a valid active-device signature/
  )
})


test('verifies reset-record signatures against active device credentials without mutating the database', () => {
  const pair = generateKeyPairSync('ed25519')
  const publicDer = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const fingerprint = createHash('sha256').update(Buffer.from(publicDer, 'base64')).digest('hex')
  const { signature, ...unsignedRecord } = reset
  assert.equal(signature, reset.signature)
  const signedRecord = signGoogleDriveWorkspaceResetRecord(unsignedRecord, pair.privateKey)
  let reads = 0
  const db = {
    prepare: (sql: string) => {
      assert.match(sql, /device_credentials/)
      assert.match(sql, /d\.status = 'active'/)
      return { get: (deviceId: string) => {
        reads += 1
        return deviceId === reset.initiatorDeviceId
          ? { public_key_der_base64: publicDer, key_fingerprint_sha256: fingerprint }
          : undefined
      } }
    }
  } as unknown as import('better-sqlite3').Database
  assert.equal(verifyGoogleDriveWorkspaceResetRecordWithDeviceRegistryReadOnly(db, signedRecord), true)
  assert.equal(reads, 1)
  assert.equal(verifyGoogleDriveWorkspaceResetRecordWithDeviceRegistryReadOnly(db, {
    ...signedRecord, generation: signedRecord.generation + 1
  }), false)
  assert.equal(reads, 2)
})


test('rejects malformed Google Drive pagination tokens for reset acknowledgement listings', async () => {
  await assert.rejects(listGoogleDriveWorkspaceResetAcknowledgements({ accessToken: token, reset, fetcher: async () => response({ files: [], nextPageToken: { unexpected: true } }) }), /invalid workspace reset pagination token/)
  await assert.rejects(listGoogleDriveWorkspaceResetAcknowledgements({ accessToken: token, reset, fetcher: async () => response({ files: [], nextPageToken: '' }) }), /invalid workspace reset pagination token/)
})
