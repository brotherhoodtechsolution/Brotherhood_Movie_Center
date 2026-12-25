import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import {
  acceptSyncBootstrapReviewReceipt,
  getSyncBootstrapTransferDigest,
  recordSyncBootstrapExportManifest,
  type SyncBootstrapExportManifestInput
} from '../src/main/database/sync-bootstrap-review-ledger.ts'
import { syncBootstrapReviewLedgerMigration } from '../src/main/database/migrations/017_sync_bootstrap_review_ledger.ts'
import { syncBootstrapSourceCredentialManifestMigration } from '../src/main/database/migrations/021_sync_bootstrap_source_credential_manifest.ts'
import { syncBootstrapFinalizedAtMigration } from '../src/main/database/migrations/022_sync_bootstrap_finalized_at.ts'

function createManifestDatabase(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE device_credentials(credential_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE sync_state(device_id TEXT PRIMARY KEY, sync_status TEXT NOT NULL);
    CREATE TABLE sync_peer_delivery_state(peer_device_id TEXT PRIMARY KEY, bootstrap_status TEXT NOT NULL);
    CREATE TABLE sync_device_counters(device_id TEXT PRIMARY KEY, next_sequence INTEGER NOT NULL);
    CREATE TABLE sync_bootstrap_imports(
      snapshot_id TEXT PRIMARY KEY, source_device_id TEXT NOT NULL,
      review_status TEXT NOT NULL DEFAULT 'pending',
      imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `)
  syncBootstrapReviewLedgerMigration.up(db)
  syncBootstrapSourceCredentialManifestMigration.up(db)
  syncBootstrapFinalizedAtMigration.up(db)
  db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run('sync_device_id', valid.sourceDeviceId)
  db.prepare('INSERT INTO devices(id, status) VALUES (?, ?), (?, ?)').run(
    valid.sourceDeviceId, 'active', valid.recipientDeviceId, 'active'
  )
  db.prepare('INSERT INTO device_credentials(credential_id, device_id, status) VALUES (?, ?, ?), (?, ?, ?)').run(
    valid.sourceCredentialId, valid.sourceDeviceId, 'active',
    valid.recipientCredentialId, valid.recipientDeviceId, 'active'
  )
  db.prepare('INSERT INTO sync_state(device_id, sync_status) VALUES (?, ?)').run(valid.recipientDeviceId, 'idle')
  db.prepare('INSERT INTO sync_peer_delivery_state(peer_device_id, bootstrap_status) VALUES (?, ?)').run(valid.recipientDeviceId, 'pending')
  db.prepare('INSERT INTO sync_device_counters(device_id, next_sequence) VALUES (?, ?)').run(valid.sourceDeviceId, valid.sourceLastSequence)
  return db
}

const valid: SyncBootstrapExportManifestInput = {
  snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  sourceCredentialId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
  recipientDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  recipientCredentialId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  sourceLastSequence: 17,
  snapshotContentSha256: '1'.repeat(64),
  encryptedPackageSha256: '2'.repeat(64),
  transferSha256: '3'.repeat(64),
  imported: {
    businessDays: 2,
    transactions: 7,
    expenses: 3,
    payments: 4,
    tombstones: 1
  }
}

test('bootstrap export binds both signing credentials and blocks overlapping snapshots until finalization', () => {
  const db = createManifestDatabase()
  try {
    recordSyncBootstrapExportManifest(db, valid)
    const stored = db.prepare(`
      SELECT source_credential_id, recipient_credential_id, finalized_at
      FROM sync_bootstrap_exports WHERE snapshot_id = ?
    `).get(valid.snapshotId) as {
      source_credential_id: string
      recipient_credential_id: string
      finalized_at: string | null
    }
    assert.equal(stored.source_credential_id, valid.sourceCredentialId)
    assert.equal(stored.recipient_credential_id, valid.recipientCredentialId)
    assert.equal(stored.finalized_at, null)

    assert.throws(() => recordSyncBootstrapExportManifest(db, {
      ...valid,
      snapshotId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      snapshotContentSha256: '4'.repeat(64),
      encryptedPackageSha256: '5'.repeat(64),
      transferSha256: '6'.repeat(64)
    }), /unfinished bootstrap export/)

    db.prepare('UPDATE sync_bootstrap_exports SET finalized_at = CURRENT_TIMESTAMP WHERE snapshot_id = ?')
      .run(valid.snapshotId)
    recordSyncBootstrapExportManifest(db, {
      ...valid,
      snapshotId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      snapshotContentSha256: '4'.repeat(64),
      encryptedPackageSha256: '5'.repeat(64),
      transferSha256: '6'.repeat(64)
    })
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_bootstrap_exports').get() as { count: number }).count, 2)
  } finally {
    db.close()
  }
})

test('bootstrap export manifest rejects invalid source credential before database access', () => {
  const db = {
    prepare: () => { throw new Error('database must not be queried for invalid manifest input') }
  } as never
  assert.throws(() => recordSyncBootstrapExportManifest(db, {
    ...valid,
    sourceCredentialId: 'not-a-credential-id'
  }), /source credential identifier is invalid/)
})

test('bootstrap export manifest rejects invalid recipient credential before database access', () => {
  const db = {
    prepare: () => { throw new Error('database must not be queried for invalid manifest input') }
  } as never
  assert.throws(() => recordSyncBootstrapExportManifest(db, {
    ...valid,
    recipientCredentialId: 'not-a-credential-id'
  }), /credential identifier is invalid/)
})

test('bootstrap export manifest rejects invalid transfer digest before database access', () => {
  const db = {
    prepare: () => { throw new Error('database must not be queried for invalid manifest input') }
  } as never
  assert.throws(() => recordSyncBootstrapExportManifest(db, {
    ...valid,
    transferSha256: 'invalid'
  }), /transfer digest is invalid/)
})

test('bootstrap review receipt rejects malformed snapshot identity before database access', () => {
  const db = {
    transaction: () => { throw new Error('database must not be opened for invalid receipt identity') }
  } as never
  assert.throws(() => acceptSyncBootstrapReviewReceipt(db, {
    snapshotId: '../unexpected'
  }), /snapshot identifier is invalid/)
})

test('binary bootstrap transfer digest is stable and covers the complete container bytes', () => {
  const bytes = Buffer.from([1, 2, 3, 4, 5])
  const digest = getSyncBootstrapTransferDigest(bytes)
  assert.match(digest, /^[0-9a-f]{64}$/)
  assert.equal(getSyncBootstrapTransferDigest(Buffer.from(bytes)), digest)
  assert.notEqual(getSyncBootstrapTransferDigest(Buffer.from([1, 2, 3, 4, 6])), digest)
  assert.throws(() => getSyncBootstrapTransferDigest(Buffer.alloc(0)), /bytes are invalid/)
})
