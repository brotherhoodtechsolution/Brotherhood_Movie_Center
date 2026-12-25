import type Database from 'better-sqlite3'
import type { Migration } from './index'

const tombstoneTriggers = [
  {
    table: 'business_days',
    entityType: 'business_day'
  },
  {
    table: 'daily_transactions',
    entityType: 'transaction'
  },
  {
    table: 'daily_expenses',
    entityType: 'expense'
  }
] as const

export const durableSyncTombstonesMigration: Migration = {
  version: 6,
  name: 'durable_sync_delete_tombstones',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_tombstones (
        entity_type TEXT NOT NULL,
        entity_sync_id TEXT NOT NULL,
        origin_device_id TEXT NOT NULL,
        entity_version INTEGER NOT NULL CHECK (entity_version >= 1),
        deleted_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (entity_type, entity_sync_id)
      );

      CREATE INDEX IF NOT EXISTS idx_sync_tombstones_deleted_at
        ON sync_tombstones(deleted_at);
    `)

    for (const { table, entityType } of tombstoneTriggers) {
      const triggerName = `trg_sync_${table}_tombstone`
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS "${triggerName}"
        BEFORE DELETE ON "${table}"
        WHEN OLD.sync_id IS NOT NULL
        BEGIN
          INSERT INTO sync_tombstones (
            entity_type, entity_sync_id, origin_device_id, entity_version, deleted_at
          )
          SELECT
            '${entityType}',
            OLD.sync_id,
            setting_value,
            OLD.version + 1,
            CURRENT_TIMESTAMP
          FROM app_settings
          WHERE setting_key = 'sync_device_id'
          ON CONFLICT(entity_type, entity_sync_id) DO UPDATE SET
            origin_device_id = excluded.origin_device_id,
            entity_version = MAX(sync_tombstones.entity_version, excluded.entity_version),
            deleted_at = excluded.deleted_at;
        END;
      `)
    }
  }
}
