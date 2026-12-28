import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertGoogleDriveAccountOwnerMatches,
  assertValidGoogleDriveAccountOwnerRecord,
  createGoogleDriveAccountOwnerRecord,
  digestGoogleDriveAccountOwnerRecord,
  selectGoogleDriveAccountOwnerRecord
} from '../src/main/database/sync-google-drive-account-owner.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const googleSubject = 'google-stable-subject-123'
const createdAt = '2026-12-28T00:00:00.000Z'

function record(username = 'original-admin'): ReturnType<typeof createGoogleDriveAccountOwnerRecord> {
  return createGoogleDriveAccountOwnerRecord({
    workspaceId, googleSubject, administratorUsername: username, createdAt
  })
}
function candidate(fileId: string, owner = record()): { fileId: string; record: ReturnType<typeof createGoogleDriveAccountOwnerRecord>; contentSha256: string } {
  return {
    fileId,
    record: owner,
    contentSha256: digestGoogleDriveAccountOwnerRecord(owner)
  }
}

test('creates a strict workspace owner record without storing local credentials', () => {
  const owner = record()
  assert.equal(owner.workspaceId, workspaceId)
  assert.equal(owner.googleSubject, googleSubject)
  assert.equal(owner.administratorUsername, 'original-admin')
  assert.equal('password' in owner, false)
  assert.equal('passwordHash' in owner, false)
  assert.doesNotThrow(() => assertValidGoogleDriveAccountOwnerRecord(owner))
})

test('rejects malformed owner identity, workspace, username, timestamps, and extra credential fields', () => {
  const valid = record()
  for (const patch of [
    { workspaceId: 'not-a-uuid' },
    { googleSubject: '' },
    { googleSubject: 'bad subject' },
    { administratorUsername: 'x' },
    { createdAt: 'not-a-date' },
    { passwordHash: 'must-not-be-persisted' }
  ]) {
    assert.throws(() => assertValidGoogleDriveAccountOwnerRecord({ ...valid, ...patch }))
  }
})

test('matches only the exact Google subject and workspace identity', () => {
  const owner = record()
  assert.doesNotThrow(() => assertGoogleDriveAccountOwnerMatches({
    record: owner, workspaceId, googleSubject
  }))
  assert.throws(() => assertGoogleDriveAccountOwnerMatches({
    record: owner, workspaceId, googleSubject: 'another-google-account'
  }), /not the registered owner/)
  assert.throws(() => assertGoogleDriveAccountOwnerMatches({
    record: owner, workspaceId: '22222222-2222-4222-8222-222222222222', googleSubject
  }), /different workspace/)
})

test('selects identical duplicate owner records deterministically', () => {
  const selected = selectGoogleDriveAccountOwnerRecord([
    candidate('zzzzzzzzzzzzzzzzzzzz'),
    candidate('aaaaaaaaaaaaaaaaaaaa')
  ])
  assert.equal(selected?.fileId, 'aaaaaaaaaaaaaaaaaaaa')
})

test('rejects conflicting duplicate owner records instead of choosing one', () => {
  assert.throws(() => selectGoogleDriveAccountOwnerRecord([
    candidate('aaaaaaaaaaaaaaaaaaaa', record('admin-one')),
    candidate('bbbbbbbbbbbbbbbbbbbb', record('admin-two'))
  ]), /Conflicting Google Drive workspace owner records/)
})

test('rejects a candidate whose content digest does not match its owner record', () => {
  const value = candidate('aaaaaaaaaaaaaaaaaaaa')
  assert.throws(() => selectGoogleDriveAccountOwnerRecord([
    { ...value, contentSha256: '0'.repeat(64) }
  ]), /digest verification/)
})

test('returns null when no owner record exists and bounds duplicate candidates', () => {
  assert.equal(selectGoogleDriveAccountOwnerRecord([]), null)
  assert.throws(() => selectGoogleDriveAccountOwnerRecord(
    Array.from({ length: 11 }, (_, index) => candidate(String(index).padEnd(20, 'a')))
  ), /too many/)
})
