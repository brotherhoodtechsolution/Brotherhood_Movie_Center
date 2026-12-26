import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { googleDriveCloudReceiveStagingMigration } from '../src/main/database/migrations/028_google_drive_cloud_receive_staging.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const originId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  googleDriveCloudReceiveStagingMigration.up(db)
  db.prepare(`
    INSERT INTO sync_cloud_receive_feed_windows (
      workspace_id, scan_kind, start_page_token, next_page_token, phase
    ) VALUES (?, 'change_feed', 'start-token', 'next-token', 'collecting')
  `).run(workspaceId)
  return db
}

test('feed staging migration stores a resumable window and immutable identity tuple', () => {
  const db = fixture()
  try {
    db.prepare(`
      INSERT INTO sync_cloud_receive_feed_staging (
        workspace_id, file_id, change_id, origin_device_id,
        device_sequence, content_digest
      ) VALUES (?, 'drive-file-0001', 'change-0001', ?, 1, ?)
    `).run(workspaceId, originId, 'a'.repeat(64))
    assert.deepEqual(
      db.prepare('SELECT phase, next_page_token FROM sync_cloud_receive_feed_windows WHERE workspace_id = ?')
        .get(workspaceId),
      { phase: 'collecting', next_page_token: 'next-token' }
    )
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_feed_staging WHERE workspace_id = ?')
        .get(workspaceId) as { count: number }).count,
      1
    )
  } finally {
    db.close()
  }
})

test('feed staging rejects duplicate origin sequences and duplicate Drive file identities', () => {
  const db = fixture()
  try {
    const insert = db.prepare(`
      INSERT INTO sync_cloud_receive_feed_staging (
        workspace_id, file_id, change_id, origin_device_id,
        device_sequence, content_digest
      ) VALUES (?, ?, ?, ?, ?, ?)
    `)
    insert.run(workspaceId, 'drive-file-0001', 'change-0001', originId, 1, 'a'.repeat(64))
    assert.throws(
      () => insert.run(workspaceId, 'drive-file-0002', 'change-0002', originId, 1, 'b'.repeat(64)),
      /UNIQUE constraint/
    )
    assert.throws(
      () => insert.run(workspaceId, 'drive-file-0001', 'change-0003', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 1, 'c'.repeat(64)),
      /UNIQUE constraint/
    )
  } finally {
    db.close()
  }
})

test('deleting a completed feed window clears only its temporary staged references', () => {
  const db = fixture()
  try {
    db.prepare(`
      INSERT INTO sync_cloud_receive_feed_staging (
        workspace_id, file_id, change_id, origin_device_id,
        device_sequence, content_digest
      ) VALUES (?, 'drive-file-0001', 'change-0001', ?, 1, ?)
    `).run(workspaceId, originId, 'a'.repeat(64))
    db.prepare('DELETE FROM sync_cloud_receive_feed_windows WHERE workspace_id = ?').run(workspaceId)
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_feed_staging').get() as { count: number }).count,
      0
    )
  } finally {
    db.close()
  }
})
