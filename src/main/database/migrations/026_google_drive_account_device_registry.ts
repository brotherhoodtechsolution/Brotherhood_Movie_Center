import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const googleDriveAccountDeviceRegistryMigration: Migration = {
  version: 26,
  name: 'google_drive_account_device_registry',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_cloud_account_device_registrations (
        workspace_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        registration_generation INTEGER NOT NULL DEFAULT 1
          CHECK (registration_generation > 0),
        device_name TEXT NOT NULL,
        protocol_version INTEGER NOT NULL DEFAULT 1
          CHECK (protocol_version = 1),
        supported_entity_types TEXT NOT NULL,
        registered_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('active', 'retired', 'recovery-required')),
        PRIMARY KEY (workspace_id, device_id, registration_generation)
      );

      CREATE INDEX IF NOT EXISTS idx_sync_cloud_account_device_registry_status
        ON sync_cloud_account_device_registrations(workspace_id, status, device_id);
    `)
  }
}
