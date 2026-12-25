import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const syncBootstrapReviewLedgerMigration: Migration = {
  version: 17,
  name: 'authenticated_sync_bootstrap_export_and_review_ledger',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_bootstrap_exports (
        snapshot_id TEXT PRIMARY KEY,
        source_device_id TEXT NOT NULL,
        recipient_device_id TEXT NOT NULL,
        recipient_credential_id TEXT NOT NULL,
        source_last_sequence INTEGER NOT NULL CHECK (source_last_sequence >= 0),
        snapshot_content_sha256 TEXT NOT NULL CHECK (length(snapshot_content_sha256) = 64),
        encrypted_package_sha256 TEXT NOT NULL CHECK (length(encrypted_package_sha256) = 64),
        transfer_sha256 TEXT NOT NULL CHECK (length(transfer_sha256) = 64),
        business_days INTEGER NOT NULL CHECK (business_days >= 0),
        transactions INTEGER NOT NULL CHECK (transactions >= 0),
        expenses INTEGER NOT NULL CHECK (expenses >= 0),
        payments INTEGER NOT NULL CHECK (payments >= 0),
        tombstones INTEGER NOT NULL CHECK (tombstones >= 0),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        status TEXT NOT NULL DEFAULT 'uploaded'
          CHECK (status IN ('uploaded', 'accepted', 'cancelled')),
        accepted_receipt_digest TEXT,
        accepted_at TEXT,
        CHECK (source_device_id <> recipient_device_id),
        CHECK (
          (status = 'accepted' AND accepted_receipt_digest IS NOT NULL AND accepted_at IS NOT NULL)
          OR (status <> 'accepted' AND accepted_receipt_digest IS NULL AND accepted_at IS NULL)
        ),
        FOREIGN KEY (recipient_device_id) REFERENCES devices(id) ON DELETE RESTRICT,
        FOREIGN KEY (recipient_credential_id) REFERENCES device_credentials(credential_id) ON DELETE RESTRICT
      );

      CREATE INDEX IF NOT EXISTS idx_sync_bootstrap_exports_recipient
        ON sync_bootstrap_exports(recipient_device_id, status, created_at);

      CREATE TABLE IF NOT EXISTS sync_bootstrap_review_receipts (
        snapshot_id TEXT PRIMARY KEY,
        receipt_digest TEXT NOT NULL UNIQUE CHECK (length(receipt_digest) = 64),
        recipient_credential_id TEXT NOT NULL,
        reviewed_at TEXT NOT NULL,
        received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        business_days INTEGER NOT NULL CHECK (business_days >= 0),
        transactions INTEGER NOT NULL CHECK (transactions >= 0),
        expenses INTEGER NOT NULL CHECK (expenses >= 0),
        payments INTEGER NOT NULL CHECK (payments >= 0),
        tombstones INTEGER NOT NULL CHECK (tombstones >= 0),
        FOREIGN KEY (snapshot_id) REFERENCES sync_bootstrap_exports(snapshot_id) ON DELETE RESTRICT,
        FOREIGN KEY (recipient_credential_id) REFERENCES device_credentials(credential_id) ON DELETE RESTRICT
      );
    `)
  }
}
