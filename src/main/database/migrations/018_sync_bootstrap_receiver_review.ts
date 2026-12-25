import type Database from 'better-sqlite3'
import type { Migration } from './index'

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]
  return columns.some((item) => item.name === column)
}

export const syncBootstrapReceiverReviewMigration: Migration = {
  version: 18,
  name: 'bind_receiver_bootstrap_review_to_encrypted_transfer',
  up(db: Database.Database): void {
    if (!hasColumn(db, 'sync_bootstrap_imports', 'recipient_device_id')) {
      db.exec('ALTER TABLE sync_bootstrap_imports ADD COLUMN recipient_device_id TEXT')
    }
    if (!hasColumn(db, 'sync_bootstrap_imports', 'encrypted_package_sha256')) {
      db.exec('ALTER TABLE sync_bootstrap_imports ADD COLUMN encrypted_package_sha256 TEXT')
    }
    if (!hasColumn(db, 'sync_bootstrap_imports', 'transfer_sha256')) {
      db.exec('ALTER TABLE sync_bootstrap_imports ADD COLUMN transfer_sha256 TEXT')
    }
    if (!hasColumn(db, 'sync_bootstrap_imports', 'recipient_credential_id')) {
      db.exec('ALTER TABLE sync_bootstrap_imports ADD COLUMN recipient_credential_id TEXT')
    }
    if (!hasColumn(db, 'sync_bootstrap_imports', 'review_status')) {
      db.exec(`ALTER TABLE sync_bootstrap_imports ADD COLUMN review_status TEXT NOT NULL DEFAULT 'legacy'
        CHECK (review_status IN ('legacy', 'pending', 'receipt_created', 'accepted'))`)
    }
    if (!hasColumn(db, 'sync_bootstrap_imports', 'receipt_digest')) {
      db.exec('ALTER TABLE sync_bootstrap_imports ADD COLUMN receipt_digest TEXT')
    }
    if (!hasColumn(db, 'sync_bootstrap_imports', 'reviewed_at')) {
      db.exec('ALTER TABLE sync_bootstrap_imports ADD COLUMN reviewed_at TEXT')
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sync_bootstrap_imports_review
        ON sync_bootstrap_imports(review_status, source_device_id, imported_at);
    `)
  }
}
