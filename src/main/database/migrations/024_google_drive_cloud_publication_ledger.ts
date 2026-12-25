import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const googleDriveCloudPublicationLedgerMigration: Migration = {
  version: 24,
  name: 'google_drive_cloud_publication_ledger',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_cloud_publications (
        change_id TEXT PRIMARY KEY,
        origin_device_id TEXT NOT NULL,
        device_sequence INTEGER NOT NULL CHECK (device_sequence > 0),
        drive_file_id TEXT NOT NULL,
        content_digest TEXT NOT NULL CHECK (length(content_digest) = 64),
        published_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (origin_device_id, device_sequence)
      );

      CREATE INDEX IF NOT EXISTS idx_sync_cloud_publications_sequence
        ON sync_cloud_publications(origin_device_id, device_sequence);
    `)
  }
}
