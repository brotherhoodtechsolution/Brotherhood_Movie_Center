import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import {
  verifyGoogleDriveAccountAcknowledgements
} from '../src/main/database/sync-google-drive-account-acknowledgement-verifier.ts'
import type { GoogleDriveAccountAcknowledgementReference } from '../src/main/database/sync-google-drive-account-acknowledgement-transport.ts'
import type { GoogleDriveAccountDeviceAcknowledgement } from '../src/main/database/sync-google-drive-account-acknowledgement.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const otherId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const otherOriginId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const token = 'google_access_token_long_enough_for_test'
const digest = 'a'.repeat(64)

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE sync_cloud_snapshot_source_baselines (
      workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL,
      snapshot_id TEXT NOT NULL, last_sequence INTEGER NOT NULL,
      PRIMARY KEY(workspace_id, origin_device_id)
    );
    CREATE TABLE sync_cloud_publications (
      change_id TEXT PRIMARY KEY, origin_device_id TEXT NOT NULL,
      device_sequence INTEGER NOT NULL, drive_file_id TEXT NOT NULL,
      content_digest TEXT NOT NULL, published_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(origin_device_id, device_sequence)
    );
  `)
  db.prepare("INSERT INTO app_settings VALUES ('sync_device_id', ?)").run(localId)
  return db
}

function reference(
  acknowledgingDeviceId: string,
  originDeviceId: string,
  sequence: number,
  suffix: string
): GoogleDriveAccountAcknowledgementReference {
  return {
    fileId: 'drive_ack_file_' + suffix.padStart(10, '0'),
    workspaceId, acknowledgingDeviceId, originDeviceId,
    highestContiguousSequence: sequence, digest
  }
}

function acknowledgement(ref: GoogleDriveAccountAcknowledgementReference): GoogleDriveAccountDeviceAcknowledgement {
  return {
    protocolVersion: 1,
    workspaceId,
    acknowledgingDeviceId: ref.acknowledgingDeviceId,
    originDeviceId: ref.originDeviceId,
    highestContiguousSequence: ref.highestContiguousSequence,
    createdAt: '2026-12-26T12:00:00.000Z'
  }
}

function addPublication(db: Database.Database, sequence: number): void {
  db.prepare(`
    INSERT INTO sync_cloud_publications(
      change_id, origin_device_id, device_sequence, drive_file_id, content_digest
    ) VALUES (?, ?, ?, ?, ?)
  `).run(sequence.toString(16).padStart(32, '0'), localId, sequence,
    'drive_change_file_' + sequence.toString().padStart(10, '0'), digest)
}

test('verifies the latest registered device acknowledgement against contiguous published history', async () => {
  const db = fixture()
  db.prepare(`
    INSERT INTO sync_cloud_snapshot_source_baselines(
      workspace_id, origin_device_id, snapshot_id, last_sequence
    ) VALUES (?, ?, ?, 2)
  `).run(workspaceId, localId, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')
  addPublication(db, 3)
  addPublication(db, 4)
  const older = reference(remoteId, localId, 3, '1')
  const latest = reference(remoteId, localId, 4, '2')
  let downloads = 0
  try {
    const result = await verifyGoogleDriveAccountAcknowledgements({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([localId, remoteId, otherId, otherOriginId]),
      dependencies: {
        list: async () => [older, latest, reference(otherId, otherOriginId, 9, '3')],
        download: async ({ reference: ref }) => {
          downloads += 1
          assert.deepEqual(ref, latest)
          return acknowledgement(ref)
        }
      }
    })
    assert.equal(downloads, 1)
    assert.deepEqual(result, [{
      acknowledgingDeviceId: remoteId,
      originDeviceId: localId,
      highestContiguousSequence: 4,
      fileId: latest.fileId,
      digest
    }])
  } finally {
    db.close()
  }
})

test('rejects acknowledgements from computers outside the verified account registry', async () => {
  const db = fixture()
  const ref = reference(remoteId, localId, 1, '4')
  let downloads = 0
  try {
    await assert.rejects(verifyGoogleDriveAccountAcknowledgements({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([localId]),
      dependencies: {
        list: async () => [ref],
        download: async () => {
          downloads += 1
          return acknowledgement(ref)
        }
      }
    }), /outside the verified account registry/)
    assert.equal(downloads, 0)
  } finally {
    db.close()
  }
})

test('rejects an acknowledgement that skips a publication sequence', async () => {
  const db = fixture()
  addPublication(db, 1)
  addPublication(db, 3)
  const ref = reference(remoteId, localId, 3, '5')
  try {
    await assert.rejects(verifyGoogleDriveAccountAcknowledgements({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([localId, remoteId]),
      dependencies: {
        list: async () => [ref],
        download: async () => acknowledgement(ref)
      }
    }), /contiguous publication history/)
  } finally {
    db.close()
  }
})

test('rejects an acknowledgement beyond the locally verified publication ledger', async () => {
  const db = fixture()
  addPublication(db, 1)
  const ref = reference(remoteId, localId, 2, '6')
  try {
    await assert.rejects(verifyGoogleDriveAccountAcknowledgements({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([localId, remoteId]),
      dependencies: {
        list: async () => [ref],
        download: async () => acknowledgement(ref)
      }
    }), /contiguous publication history/)
  } finally {
    db.close()
  }
})

test('does not count an old acknowledgement that predates the snapshot baseline', async () => {
  const db = fixture()
  db.prepare(`
    INSERT INTO sync_cloud_snapshot_source_baselines(
      workspace_id, origin_device_id, snapshot_id, last_sequence
    ) VALUES (?, ?, ?, 5)
  `).run(workspaceId, localId, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')
  const ref = reference(remoteId, localId, 3, '7')
  try {
    const result = await verifyGoogleDriveAccountAcknowledgements({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([localId, remoteId]),
      dependencies: {
        list: async () => [ref],
        download: async () => acknowledgement(ref)
      }
    })
    assert.deepEqual(result, [])
  } finally {
    db.close()
  }
})

test('rejects a downloaded acknowledgement whose origin differs from the local journal', async () => {
  const db = fixture()
  addPublication(db, 1)
  const ref = reference(remoteId, localId, 1, '8')
  try {
    await assert.rejects(verifyGoogleDriveAccountAcknowledgements({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([localId, remoteId]),
      dependencies: {
        list: async () => [ref],
        download: async () => ({
          ...acknowledgement(ref), originDeviceId: otherId
        })
      }
    }), /does not match its registered device or journal origin/)
  } finally {
    db.close()
  }
})

test('requires this computer to be present in the verified registry', async () => {
  const db = fixture()
  try {
    await assert.rejects(verifyGoogleDriveAccountAcknowledgements({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId]),
      dependencies: { list: async () => [], download: async () => { throw new Error('unused') } }
    }), /not present in the verified account device registry/)
  } finally {
    db.close()
  }
})
