import type Database from 'better-sqlite3'
import type { Migration } from './index'

/**
 * Replaces the original insert triggers whose random UUID-shaped values did
 * not set RFC 4122 version/variant bits. Existing entity IDs and queued
 * journal events are deliberately left unchanged; the cloud protocol accepts
 * canonical UUID-shaped entity IDs for backward compatibility.
 */
export const rfc4122EntitySyncIdsMigration: Migration = {
  version: 31,
  name: 'rfc4122_entity_sync_ids',
  up(db: Database.Database): void {
    const generatedUuid = `lower(hex(randomblob(4))) || '-' ||
      lower(hex(randomblob(2))) || '-4' ||
      substr(lower(hex(randomblob(2))), 2) || '-' ||
      substr('89ab', (random() & 3) + 1, 1) ||
      substr(lower(hex(randomblob(2))), 2) || '-' ||
      lower(hex(randomblob(6)))`

    const enqueue = (
      entityType: string,
      entitySyncId: string,
      payload: string
    ): string => `
      INSERT INTO sync_device_counters (device_id, next_sequence)
      VALUES ((SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'), 1)
      ON CONFLICT(device_id) DO UPDATE
        SET next_sequence = sync_device_counters.next_sequence + 1;

      INSERT INTO sync_queue (
        id, device_id, entity_type, entity_sync_id, operation, payload,
        sync_status, retry_count, protocol_version, device_sequence,
        entity_version, origin_device_id
      )
      SELECT lower(hex(randomblob(16))), setting_value, '${entityType}',
        ${entitySyncId}, 'INSERT', ${payload}, 'pending', 0, 1,
        (SELECT next_sequence FROM sync_device_counters WHERE device_id = setting_value),
        NEW.version, setting_value
      FROM app_settings WHERE setting_key = 'sync_device_id';
    `

    const installInsertTrigger = (
      table: string,
      entityType: string,
      payload: string
    ): void => {
      const stableId = `(SELECT sync_id FROM "${table}" WHERE id = NEW.id)`
      const stablePayload = payload.replaceAll('NEW.sync_id', stableId)
      db.exec(`
        DROP TRIGGER IF EXISTS "trg_sync_${table}_insert";
        CREATE TRIGGER "trg_sync_${table}_insert"
        AFTER INSERT ON "${table}"
        WHEN NOT EXISTS (
          SELECT 1 FROM sync_apply_context WHERE id = 1 AND active = 1
        )
        BEGIN
          UPDATE "${table}"
          SET sync_id = COALESCE(sync_id, ${generatedUuid}),
              updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)
          WHERE id = NEW.id;

          ${enqueue(entityType, stableId, stablePayload)}
        END;
      `)
    }

    installInsertTrigger(
      'business_days',
      'business_day',
      `json_object('syncId', NEW.sync_id, 'ethiopianYear', NEW.ethiopian_year,
        'ethiopianMonth', NEW.ethiopian_month, 'ethiopianDay', NEW.ethiopian_day,
        'gregorianDate', NEW.gregorian_date, 'version', NEW.version)`
    )
    installInsertTrigger(
      'daily_transactions',
      'transaction',
      `json_object('syncId', NEW.sync_id,
        'businessDaySyncId', (SELECT sync_id FROM business_days WHERE id = NEW.business_day_id),
        'entryOrder', NEW.entry_order, 'category', NEW.category, 'unit', NEW.unit,
        'price', NEW.price, 'customerName', NEW.customer_name,
        'amountPaid', CASE
          WHEN NEW.customer_name = '' AND NEW.amount_paid = 0 THEN NEW.price
          ELSE NEW.amount_paid
        END,
        'openingPaidBalance', CASE
          WHEN NEW.customer_name = '' AND NEW.amount_paid = 0 THEN NEW.price
          ELSE NEW.opening_paid_balance
        END,
        'version', NEW.version)`
    )
    installInsertTrigger(
      'daily_expenses',
      'expense',
      `json_object('syncId', NEW.sync_id,
        'businessDaySyncId', (SELECT sync_id FROM business_days WHERE id = NEW.business_day_id),
        'entryOrder', NEW.entry_order, 'usedFor', NEW.used_for,
        'cost', NEW.cost, 'version', NEW.version)`
    )

    db.exec(`
      DROP TRIGGER IF EXISTS trg_sync_bill_payments_insert;
      CREATE TRIGGER trg_sync_bill_payments_insert
      AFTER INSERT ON bill_payments
      WHEN NOT EXISTS (
        SELECT 1 FROM sync_apply_context WHERE id = 1 AND active = 1
      )
      BEGIN
        UPDATE bill_payments
        SET sync_id = COALESCE(sync_id, ${generatedUuid}),
            updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)
        WHERE id = NEW.id;

        ${enqueue(
          'bill_payment',
          '(SELECT sync_id FROM bill_payments WHERE id = NEW.id)',
          `json_object('syncId', (SELECT sync_id FROM bill_payments WHERE id = NEW.id),
            'transactionSyncId', (SELECT sync_id FROM daily_transactions WHERE id = NEW.transaction_id),
            'amount', NEW.amount, 'paidAt', NEW.paid_at, 'version', NEW.version)`
        )}
      END;
    `)
  }
}
