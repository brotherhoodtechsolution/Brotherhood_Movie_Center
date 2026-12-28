import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const orderDeletionSyncMigration: Migration = {
  version: 33,
  name: 'synchronized_permanent_order_deletion',
  up(db: Database.Database): void {
    // Keep a durable tombstone and publish a DELETE journal event before the
    // order row disappears. The payload carries the accepted order identity so
    // receivers can validate that only finished orders are removed.
    db.exec(`
      DROP TRIGGER IF EXISTS trg_sync_orders_delete;
      CREATE TRIGGER trg_sync_orders_delete
      BEFORE DELETE ON orders
      WHEN OLD.sync_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM sync_apply_context WHERE id = 1 AND active = 1)
      BEGIN
        INSERT INTO sync_tombstones (
          entity_type, entity_sync_id, origin_device_id, entity_version, deleted_at
        )
        SELECT 'order', OLD.sync_id, setting_value, OLD.version + 1, CURRENT_TIMESTAMP
        FROM app_settings WHERE setting_key = 'sync_device_id'
        ON CONFLICT(entity_type, entity_sync_id) DO UPDATE SET
          origin_device_id = excluded.origin_device_id,
          entity_version = MAX(sync_tombstones.entity_version, excluded.entity_version),
          deleted_at = excluded.deleted_at;

        INSERT INTO sync_device_counters(device_id, next_sequence)
        SELECT setting_value, 1 FROM app_settings WHERE setting_key = 'sync_device_id'
        ON CONFLICT(device_id) DO UPDATE
          SET next_sequence = sync_device_counters.next_sequence + 1;

        INSERT INTO sync_queue (
          id, device_id, entity_type, entity_sync_id, operation, payload,
          sync_status, retry_count, protocol_version, device_sequence,
          entity_version, origin_device_id
        )
        SELECT lower(hex(randomblob(16))), setting_value, 'order', OLD.sync_id, 'DELETE',
          json_object(
            'syncId', OLD.sync_id,
            'customerName', OLD.customer_name,
            'customerPhone', OLD.customer_phone,
            'itemDescription', OLD.item_description,
            'quantity', OLD.quantity,
            'notes', OLD.notes,
            'status', OLD.status,
            'createdByName', OLD.created_by_name,
            'createdAt', OLD.created_at,
            'acceptedByName', OLD.accepted_by_name,
            'acceptedAt', OLD.accepted_at,
            'version', OLD.version + 1,
            'deletedAt', CURRENT_TIMESTAMP
          ),
          'pending', 0, 1,
          (SELECT next_sequence FROM sync_device_counters WHERE device_id = setting_value),
          OLD.version + 1, setting_value
        FROM app_settings WHERE setting_key = 'sync_device_id';
      END;
    `)
  }
}
