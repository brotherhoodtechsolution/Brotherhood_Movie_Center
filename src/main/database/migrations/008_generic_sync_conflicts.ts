import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const genericSyncConflictsMigration: Migration = {
  version: 8,
  name: 'generic_sync_conflict_records',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_conflict_records (
        id TEXT PRIMARY KEY,
        origin_device_id TEXT NOT NULL,
        change_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_sync_id TEXT NOT NULL,
        operation TEXT NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
        local_version INTEGER,
        incoming_version INTEGER NOT NULL,
        local_payload TEXT,
        incoming_payload TEXT NOT NULL,
        reason TEXT NOT NULL,
        detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        resolution_status TEXT NOT NULL DEFAULT 'pending'
          CHECK (resolution_status IN ('pending', 'resolved', 'dismissed')),
        resolved_by TEXT,
        resolved_at TEXT,
        UNIQUE (change_id)
      );

      CREATE INDEX IF NOT EXISTS idx_sync_conflict_records_status
        ON sync_conflict_records(resolution_status, detected_at);

      CREATE INDEX IF NOT EXISTS idx_sync_conflict_records_entity
        ON sync_conflict_records(entity_type, entity_sync_id, resolution_status);
    `)
  }
}
