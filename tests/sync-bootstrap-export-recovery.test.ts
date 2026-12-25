import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import test from 'node:test'
import {
  acceptSyncBootstrapReviewReceipt,
  cancelPreparedSyncBootstrapExport,
  getActiveSyncBootstrapExportForRecipient,
  markSyncBootstrapExportUploaded,
  recordSyncBootstrapExportManifest
} from '../src/main/database/sync-bootstrap-review-ledger.ts'
import { syncBootstrapExportRecoveryMigration } from '../src/main/database/migrations/022_sync_bootstrap_export_recovery.ts'

const source = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const recipient = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const credential = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function createDatabase(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE device_credentials(credential_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE sync_state(device_id TEXT PRIMARY KEY, sync_status TEXT NOT NULL);
    CREATE TABLE sync_peer_delivery_state(peer_device_id TEXT PRIMARY KEY, bootstrap_status TEXT NOT NULL);
    CREATE TABLE sync_device_counters(device_id TEXT PRIMARY KEY, next_sequence INTEGER NOT NULL);
    CREATE TABLE sync_bootstrap_exports(
      snapshot_id TEXT PRIMARY KEY, source_device_id TEXT NOT NULL,
      recipient_device_id TEXT NOT NULL, recipient_credential_id TEXT NOT NULL,
      source_last_sequence INTEGER NOT NULL, snapshot_content_sha256 TEXT NOT NULL,
      encrypted_package_sha256 TEXT NOT NULL, transfer_sha256 TEXT NOT NULL,
      business_days INTEGER NOT NULL, transactions INTEGER NOT NULL,
      expenses INTEGER NOT NULL, payments INTEGER NOT NULL, tombstones INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, status TEXT NOT NULL DEFAULT 'uploaded',
      accepted_receipt_digest TEXT, accepted_at TEXT
    );
  `)
  db.prepare('INSERT INTO app_settings VALUES (?, ?)').run('sync_device_id', source)
  db.prepare('INSERT INTO devices VALUES (?, ?)').run(recipient, 'active')
  db.prepare('INSERT INTO device_credentials VALUES (?, ?, ?)').run(credential, recipient, 'active')
  db.prepare('INSERT INTO sync_state VALUES (?, ?)').run(recipient, 'idle')
  db.prepare('INSERT INTO sync_peer_delivery_state VALUES (?, ?)').run(recipient, 'pending')
  db.prepare('INSERT INTO sync_device_counters VALUES (?, ?)').run(source, 17)
  syncBootstrapExportRecoveryMigration.up(db)
  return db
}

function manifest(snapshotId: string, transferSha256: string): {
  snapshotId: string
  sourceDeviceId: string
  recipientDeviceId: string
  recipientCredentialId: string
  sourceLastSequence: number
  snapshotContentSha256: string
  encryptedPackageSha256: string
  transferSha256: string
  imported: { businessDays: number; transactions: number; expenses: number; payments: number; tombstones: number }
} {
  return {
    snapshotId, sourceDeviceId: source, recipientDeviceId: recipient,
    recipientCredentialId: credential, sourceLastSequence: 17,
    snapshotContentSha256: '1'.repeat(64), encryptedPackageSha256: '2'.repeat(64),
    transferSha256,
    imported: { businessDays: 2, transactions: 7, expenses: 3, payments: 4, tombstones: 1 }
  }
}

test('migration preserves legacy exports and treats their existing Drive uploads as confirmed', () => {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE sync_bootstrap_exports(
      snapshot_id TEXT PRIMARY KEY, source_device_id TEXT NOT NULL,
      recipient_device_id TEXT NOT NULL, recipient_credential_id TEXT NOT NULL,
      source_last_sequence INTEGER NOT NULL, snapshot_content_sha256 TEXT NOT NULL,
      encrypted_package_sha256 TEXT NOT NULL, transfer_sha256 TEXT NOT NULL,
      business_days INTEGER NOT NULL, transactions INTEGER NOT NULL,
      expenses INTEGER NOT NULL, payments INTEGER NOT NULL, tombstones INTEGER NOT NULL,
      created_at TEXT NOT NULL, status TEXT NOT NULL,
      accepted_receipt_digest TEXT, accepted_at TEXT
    );
  `)
  db.prepare(`INSERT INTO sync_bootstrap_exports VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploaded', NULL, NULL
  )`).run('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', source, recipient, credential, 17,
    '1'.repeat(64), '2'.repeat(64), '3'.repeat(64), 2, 7, 3, 4, 1, '2026-12-25T00:00:00.000Z')
  try {
    syncBootstrapExportRecoveryMigration.up(db)
    const row = db.prepare('SELECT status, upload_state FROM sync_bootstrap_exports').get() as {
      status: string; upload_state: string
    }
    assert.deepEqual(row, { status: 'uploaded', upload_state: 'uploaded' })
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_bootstrap_exports').get() as {count:number}).count, 1)
  } finally { db.close() }
})

test('review receipt is rejected until the exact prepared export is confirmed uploaded', () => {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE sync_bootstrap_exports(
      snapshot_id TEXT PRIMARY KEY, source_device_id TEXT NOT NULL, recipient_device_id TEXT NOT NULL,
      recipient_credential_id TEXT NOT NULL, source_last_sequence INTEGER NOT NULL,
      snapshot_content_sha256 TEXT NOT NULL, encrypted_package_sha256 TEXT NOT NULL,
      transfer_sha256 TEXT NOT NULL, business_days INTEGER NOT NULL, transactions INTEGER NOT NULL,
      expenses INTEGER NOT NULL, payments INTEGER NOT NULL, tombstones INTEGER NOT NULL,
      status TEXT NOT NULL, upload_state TEXT NOT NULL, accepted_receipt_digest TEXT
    );
    CREATE TABLE sync_bootstrap_review_receipts(snapshot_id TEXT PRIMARY KEY, receipt_digest TEXT NOT NULL);
  `)
  const snapshotId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  db.prepare(`INSERT INTO sync_bootstrap_exports VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploaded', 'prepared', NULL)`)
    .run(snapshotId, source, recipient, credential, 17, '1'.repeat(64), '2'.repeat(64), '3'.repeat(64), 2, 7, 3, 4, 1)
  try {
    assert.throws(() => acceptSyncBootstrapReviewReceipt(db, { snapshotId }),
      /not been confirmed as uploaded/)
  } finally { db.close() }
})

test('prepared export is promoted only after exact Drive confirmation', () => {
  const db = createDatabase()
  const item = manifest('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '3'.repeat(64))
  try {
    recordSyncBootstrapExportManifest(db, item)
    const prepared = getActiveSyncBootstrapExportForRecipient(db, recipient)
    assert.equal(prepared?.snapshotId, item.snapshotId)
    assert.equal(prepared?.status, 'uploaded')
    assert.equal(prepared?.uploadState, 'prepared')
    assert.throws(() => markSyncBootstrapExportUploaded(db, item.snapshotId, '5'.repeat(64)),
      /does not match its prepared local export/)
    markSyncBootstrapExportUploaded(db, item.snapshotId, item.transferSha256)
    assert.equal(getActiveSyncBootstrapExportForRecipient(db, recipient)?.uploadState, 'uploaded')
  } finally { db.close() }
})

test('prepared export cancellation is persisted and excluded from active recovery', () => {
  const db = createDatabase()
  const item = manifest('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', '4'.repeat(64))
  try {
    recordSyncBootstrapExportManifest(db, item)
    cancelPreparedSyncBootstrapExport(db, item.snapshotId, item.transferSha256)
    assert.equal(getActiveSyncBootstrapExportForRecipient(db, recipient), null)
    const cancelled = db.prepare('SELECT status, upload_state FROM sync_bootstrap_exports WHERE snapshot_id = ?')
      .get(item.snapshotId) as {status:string;upload_state:string}
    assert.deepEqual(cancelled, { status: 'cancelled', upload_state: 'cancelled' })
  } finally { db.close() }
})
