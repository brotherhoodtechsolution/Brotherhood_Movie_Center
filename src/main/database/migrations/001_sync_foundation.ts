
import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import type { Migration } from './index'

function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(
    db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name = ?
    `).get(table)
  )
}

function columnExists(
  db: Database.Database,
  table: string,
  column: string
): boolean {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as {
    name: string
  }[]

  return columns.some((item) => item.name === column)
}

function addColumn(
  db: Database.Database,
  table: string,
  column: string,
  definition: string
): void {
  if (!tableExists(db, table)) {
    throw new Error(`Required table does not exist: ${table}`)
  }

  if (!columnExists(db, table, column)) {
    db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`)
  }
}

function addSyncFields(
  db: Database.Database,
  table: string,
  includeDeletedAt = false
): void {
  addColumn(db, table, 'sync_id', 'TEXT')
  addColumn(db, table, 'version', 'INTEGER NOT NULL DEFAULT 1')
  addColumn(db, table, 'updated_at', 'TEXT')

  if (includeDeletedAt) {
    addColumn(db, table, 'deleted_at', 'TEXT')
  }

  const rows = db.prepare(
    `SELECT id FROM "${table}" WHERE sync_id IS NULL`
  ).all() as { id: number }[]

  const update = db.prepare(
    `UPDATE "${table}" SET sync_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
  )

  for (const row of rows) {
    update.run(randomUUID(), row.id)
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS
    "idx_${table}_sync_id" ON "${table}" (sync_id)
  `)
}

export const syncFoundationMigration: Migration = {
  version: 1,
  name: 'sync_foundation',

  up(db): void {
    // Add globally unique identifiers to existing financial records.
    addSyncFields(db, 'business_days')
    addSyncFields(db, 'daily_transactions', true)
    addSyncFields(db, 'daily_expenses', true)
    addSyncFields(db, 'business_profile')

    // Add synchronization metadata to audit history.
    addColumn(db, 'audit_logs', 'sync_id', 'TEXT')
    addColumn(db, 'audit_logs', 'device_id', 'TEXT')

    // Register computers.
    db.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        registered_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        last_seen_at TEXT,
        status TEXT NOT NULL DEFAULT 'active'
      );

      CREATE TABLE IF NOT EXISTS sync_queue (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_sync_id TEXT NOT NULL,
        operation TEXT NOT NULL
          CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        sync_status TEXT NOT NULL DEFAULT 'pending'
          CHECK (sync_status IN ('pending', 'processing', 'synced', 'failed')),
        retry_count INTEGER NOT NULL DEFAULT 0,
        last_error TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sync_queue_status
        ON sync_queue (sync_status, created_at);

      CREATE TABLE IF NOT EXISTS sync_state (
        device_id TEXT PRIMARY KEY,
        last_sync_at TEXT,
        last_server_sequence INTEGER NOT NULL DEFAULT 0,
        sync_status TEXT NOT NULL DEFAULT 'idle'
      );

      CREATE TABLE IF NOT EXISTS sync_conflicts (
        id TEXT PRIMARY KEY,
        business_day_sync_id TEXT NOT NULL,
        local_version INTEGER NOT NULL,
        server_version INTEGER NOT NULL,
        local_payload TEXT NOT NULL,
        server_payload TEXT NOT NULL,
        detected_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        resolution_status TEXT NOT NULL DEFAULT 'pending',
        resolved_by TEXT,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS record_versions (
        id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        entity_sync_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        device_id TEXT NOT NULL,
        changed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_record_versions_entity
        ON record_versions (entity_type, entity_sync_id, version);
    `)

    // Give this installation a persistent device identity.
    const deviceSetting = db.prepare(
  'SELECT setting_value FROM app_settings WHERE setting_key = ?'
).get('sync_device_id') as { setting_value: string } | undefined

    const deviceId = deviceSetting?.setting_value ?? randomUUID()

    if (!deviceSetting) {
      db.prepare(`
  INSERT INTO app_settings (setting_key, setting_value)
  VALUES (?, ?)
`).run('sync_device_id', deviceId)
    }

    db.prepare(`
      INSERT OR IGNORE INTO devices (id, device_name)
      VALUES (?, ?)
    `).run(deviceId, 'Local Computer')

    db.prepare(`
      UPDATE devices
      SET last_seen_at = CURRENT_TIMESTAMP, status = 'active'
      WHERE id = ?
    `).run(deviceId)

    db.prepare(`
      INSERT OR IGNORE INTO sync_state (device_id)
      VALUES (?)
    `).run(deviceId)
  }
}
