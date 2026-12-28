import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { Migration } from './index'

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[])
    .some(item => item.name === column)
}

function addColumn(db: Database.Database, column: string, definition: string): void {
  if (!hasColumn(db, 'orders', column)) {
    db.exec(`ALTER TABLE orders ADD COLUMN "${column}" ${definition}`)
  }
}

export const orderCloudSyncMigration: Migration = {
  version: 32,
  name: 'orders_cloud_sync_and_checkpoint_restore',
  up(db: Database.Database): void {
    addColumn(db, 'sync_id', 'TEXT')
    addColumn(db, 'version', 'INTEGER NOT NULL DEFAULT 1')
    addColumn(db, 'updated_at', 'TEXT')
    addColumn(db, 'created_by_name', "TEXT NOT NULL DEFAULT ''")
    addColumn(db, 'accepted_by_name', 'TEXT')

    const legacy = db.prepare('SELECT id, created_by, accepted_by FROM orders WHERE sync_id IS NULL OR created_by_name = ?')
      .all('') as { id: number; created_by: number; accepted_by: number | null }[]
    const updateLegacy = db.prepare(`
      UPDATE orders SET sync_id = COALESCE(sync_id, ?),
        created_by_name = CASE WHEN created_by_name = '' THEN
          COALESCE((SELECT username FROM users WHERE id = ?), 'Unknown user')
          ELSE created_by_name END,
        accepted_by_name = CASE WHEN accepted_by IS NULL THEN NULL
          ELSE COALESCE(accepted_by_name, (SELECT username FROM users WHERE id = accepted_by), 'Unknown user') END,
        updated_at = COALESCE(updated_at, created_at)
      WHERE id = ?
    `)
    for (const order of legacy) updateLegacy.run(randomUUID(), order.created_by, order.id)

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_sync_id ON orders(sync_id);
      CREATE INDEX IF NOT EXISTS idx_orders_updated_at ON orders(updated_at);

      ALTER TABLE sync_bootstrap_imports
        ADD COLUMN imported_orders INTEGER NOT NULL DEFAULT 0;
    `)

    const generatedUuid = `lower(hex(randomblob(4))) || '-' ||
      lower(hex(randomblob(2))) || '-4' ||
      substr(lower(hex(randomblob(2))), 2) || '-' ||
      substr('89ab', (random() & 3) + 1, 1) ||
      substr(lower(hex(randomblob(2))), 2) || '-' ||
      lower(hex(randomblob(6)))`

    const payload = (rowId: string): string => `json_object(
      'syncId', (SELECT sync_id FROM orders WHERE id = ${rowId}),
      'customerName', (SELECT customer_name FROM orders WHERE id = ${rowId}),
      'customerPhone', (SELECT customer_phone FROM orders WHERE id = ${rowId}),
      'itemDescription', (SELECT item_description FROM orders WHERE id = ${rowId}),
      'quantity', (SELECT quantity FROM orders WHERE id = ${rowId}),
      'notes', (SELECT notes FROM orders WHERE id = ${rowId}),
      'status', (SELECT status FROM orders WHERE id = ${rowId}),
      'createdByName', (SELECT created_by_name FROM orders WHERE id = ${rowId}),
      'createdAt', (SELECT created_at FROM orders WHERE id = ${rowId}),
      'acceptedByName', (SELECT accepted_by_name FROM orders WHERE id = ${rowId}),
      'acceptedAt', (SELECT accepted_at FROM orders WHERE id = ${rowId}),
      'version', (SELECT version FROM orders WHERE id = ${rowId})
    )`

    const enqueue = (operation: 'INSERT' | 'UPDATE', rowId: string, version: string): string => `
      INSERT INTO sync_device_counters (device_id, next_sequence)
      VALUES ((SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'), 1)
      ON CONFLICT(device_id) DO UPDATE
        SET next_sequence = sync_device_counters.next_sequence + 1;

      INSERT INTO sync_queue (
        id, device_id, entity_type, entity_sync_id, operation, payload,
        sync_status, retry_count, protocol_version, device_sequence,
        entity_version, origin_device_id
      )
      SELECT lower(hex(randomblob(16))), setting_value, 'order',
        (SELECT sync_id FROM orders WHERE id = ${rowId}), '${operation}',
        ${payload(rowId)}, 'pending', 0, 1,
        (SELECT next_sequence FROM sync_device_counters WHERE device_id = setting_value),
        ${version}, setting_value
      FROM app_settings WHERE setting_key = 'sync_device_id';
    `

    db.exec(`
      DROP TRIGGER IF EXISTS trg_sync_orders_insert;
      CREATE TRIGGER trg_sync_orders_insert
      AFTER INSERT ON orders
      WHEN NOT EXISTS (SELECT 1 FROM sync_apply_context WHERE id = 1 AND active = 1)
      BEGIN
        UPDATE orders
        SET sync_id = COALESCE(sync_id, ${generatedUuid}),
            created_by_name = CASE WHEN created_by_name = '' THEN
              COALESCE((SELECT username FROM users WHERE id = created_by), 'Unknown user')
              ELSE created_by_name END,
            updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)
        WHERE id = NEW.id;

        ${enqueue('INSERT', 'NEW.id', 'NEW.version')}
      END;

      DROP TRIGGER IF EXISTS trg_sync_orders_update;
      CREATE TRIGGER trg_sync_orders_update
      AFTER UPDATE ON orders
      WHEN NEW.version = OLD.version AND OLD.sync_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sync_apply_context WHERE id = 1 AND active = 1)
      BEGIN
        UPDATE orders
        SET version = OLD.version + 1, updated_at = CURRENT_TIMESTAMP
        WHERE id = NEW.id;

        ${enqueue('UPDATE', 'NEW.id', 'OLD.version + 1')}
      END;
    `)
  }
}
