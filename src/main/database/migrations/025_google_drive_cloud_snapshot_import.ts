import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const googleDriveCloudSnapshotImportMigration: Migration = {
  version: 25,
  name: 'google_drive_account_workspace_snapshot_import_and_receive_cursors',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_cloud_snapshot_imports (
        snapshot_id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        drive_file_id TEXT NOT NULL,
        source_device_id TEXT NOT NULL,
        source_last_sequence INTEGER NOT NULL CHECK (source_last_sequence >= 0),
        content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
        file_sha256 TEXT NOT NULL CHECK (length(file_sha256) = 64),
        imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE (workspace_id, snapshot_id),
        UNIQUE (workspace_id, drive_file_id)
      );

      CREATE INDEX IF NOT EXISTS idx_sync_cloud_snapshot_imports_source
        ON sync_cloud_snapshot_imports(workspace_id, source_device_id, imported_at);

      CREATE TABLE IF NOT EXISTS sync_cloud_snapshot_source_baselines (
        workspace_id TEXT NOT NULL,
        origin_device_id TEXT NOT NULL,
        snapshot_id TEXT NOT NULL,
        last_sequence INTEGER NOT NULL CHECK (last_sequence >= 0),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (workspace_id, origin_device_id),
        UNIQUE (workspace_id, snapshot_id)
      );

      CREATE TABLE IF NOT EXISTS sync_cloud_receive_cursors (
        workspace_id TEXT NOT NULL,
        origin_device_id TEXT NOT NULL,
        last_applied_sequence INTEGER NOT NULL DEFAULT 0
          CHECK (last_applied_sequence >= 0),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (workspace_id, origin_device_id)
      );
    `)
  }
}
