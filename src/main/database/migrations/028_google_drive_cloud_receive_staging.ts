import type Database from 'better-sqlite3'
import type { Migration } from './index'

/**
 * Durable local staging for Google Drive change-feed windows.
 *
 * A feed page is recorded before its continuation token is advanced. The
 * receiver can therefore resume pagination after a crash, then apply staged
 * journal references in bounded batches without losing the original window.
 */
export const googleDriveCloudReceiveStagingMigration: Migration = {
  version: 28,
  name: 'google_drive_cloud_receive_staging',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_cloud_receive_feed_windows (
        workspace_id TEXT PRIMARY KEY,
        scan_kind TEXT NOT NULL CHECK (scan_kind IN ('initial_journal', 'change_feed')),
        start_page_token TEXT NOT NULL,
        next_page_token TEXT NOT NULL,
        final_page_token TEXT,
        phase TEXT NOT NULL CHECK (phase IN ('collecting', 'applying')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS sync_cloud_receive_feed_staging (
        workspace_id TEXT NOT NULL,
        file_id TEXT NOT NULL,
        change_id TEXT NOT NULL,
        origin_device_id TEXT NOT NULL,
        device_sequence INTEGER NOT NULL CHECK (device_sequence > 0),
        content_digest TEXT NOT NULL CHECK (length(content_digest) = 64),
        staged_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (workspace_id, origin_device_id, device_sequence),
        UNIQUE (workspace_id, file_id),
        FOREIGN KEY (workspace_id)
          REFERENCES sync_cloud_receive_feed_windows(workspace_id)
          ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_sync_cloud_receive_feed_staging_order
        ON sync_cloud_receive_feed_staging(workspace_id, origin_device_id, device_sequence);
    `)
  }
}
