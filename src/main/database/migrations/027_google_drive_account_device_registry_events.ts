import type Database from 'better-sqlite3'
import type { Migration } from './index'

/**
 * Local durable mirror of immutable Google Drive account registry events.
 * Rows are append-only: normal application code cannot rewrite or erase
 * membership history once it has been verified and persisted.
 */
export const googleDriveAccountDeviceRegistryEventsMigration: Migration = {
  version: 27,
  name: 'google_drive_account_device_registry_events',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_cloud_account_device_registry_events (
        workspace_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        registration_generation INTEGER NOT NULL
          CHECK (registration_generation > 0),
        event_type TEXT NOT NULL
          CHECK (event_type IN ('device_registered', 'device_retired')),
        event_digest TEXT NOT NULL
          CHECK (length(event_digest) = 64),
        event_payload_json TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        verified_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, event_id),
        UNIQUE (workspace_id, device_id, registration_generation, event_type)
      );

      CREATE INDEX IF NOT EXISTS idx_sync_cloud_registry_events_device
        ON sync_cloud_account_device_registry_events(
          workspace_id, device_id, registration_generation, occurred_at
        );

      CREATE TRIGGER IF NOT EXISTS trg_sync_cloud_registry_events_no_update
      BEFORE UPDATE ON sync_cloud_account_device_registry_events
      BEGIN
        SELECT RAISE(ABORT, 'Account device registry events are immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_cloud_registry_events_no_delete
      BEFORE DELETE ON sync_cloud_account_device_registry_events
      BEGIN
        SELECT RAISE(ABORT, 'Account device registry events are append-only');
      END;
    `)
  }
}
