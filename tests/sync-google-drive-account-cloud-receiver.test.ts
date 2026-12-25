import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { receiveGoogleDriveAccountCloudChanges } from '../src/main/database/sync-google-drive-account-cloud-receiver.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const token = 'google_access_token_value_long_enough_for_validation'
function dbFixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, device_name TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE sync_state(device_id TEXT PRIMARY KEY, last_server_sequence INTEGER NOT NULL DEFAULT 0, sync_status TEXT NOT NULL DEFAULT 'idle');
    CREATE TABLE sync_cloud_receive_cursors(workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_applied_sequence INTEGER NOT NULL, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(workspace_id, origin_device_id));
    CREATE TABLE sync_peer_delivery_state(peer_device_id TEXT PRIMARY KEY, bootstrap_status TEXT NOT NULL DEFAULT 'pending');
    CREATE TRIGGER cloud_peer AFTER INSERT ON devices WHEN NEW.id <> (SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id') BEGIN INSERT OR IGNORE INTO sync_peer_delivery_state(peer_device_id) VALUES (NEW.id); END;
  `)
  db.prepare("INSERT INTO app_settings VALUES ('sync_device_id', ?)").run(localId)
  return db
}
function driveResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}
function ref(id: string, sequence: number): Record<string, unknown> {
  return {
    id: 'drive_file_' + String(sequence).padStart(10, '0'),
    name: 'bmc-change-v1-' + id + '-' + sequence + '.json',
    mimeType: 'application/json',
    trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center', workspaceId, recordType: 'change',
      changeId: sequence.toString(16).padStart(32, '0'), originDeviceId: id,
      deviceSequence: String(sequence), digest: '1'.repeat(64)
    }
  }
}
test('does not enroll a new account device when its first sequence is missing', async () => {
  const db = dbFixture()
  try {
    await assert.rejects(receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      fetcher: async () => driveResponse({ files: [ref(remoteId, 2)] })
    }), /missing the first change/)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM devices').get() as { n: number }).n, 0)
  } finally { db.close() }
})
test('skips this computer own published changes and leaves account cursors unchanged', async () => {
  const db = dbFixture()
  try {
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      fetcher: async () => driveResponse({ files: [ref(localId, 1)] })
    })
    assert.equal(result.skippedOwnChanges, 1)
    assert.equal(result.applied, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sync_cloud_receive_cursors').get() as { n: number }).n, 0)
  } finally { db.close() }
})

test('pauses an account origin after a conflict instead of applying later changes', async () => {
  const db = dbFixture()
  try {
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'cloud source', 'cloud')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'conflict')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)").run(workspaceId, remoteId)
    let downloadAttempted = false
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/files')) return driveResponse({ files: [ref(remoteId, 1)] })
        downloadAttempted = true
        throw new Error('A conflicted origin must not be downloaded')
      }
    })
    assert.equal(result.conflicts, 1)
    assert.equal(result.applied, 0)
    assert.equal(downloadAttempted, false)
  } finally { db.close() }
})
