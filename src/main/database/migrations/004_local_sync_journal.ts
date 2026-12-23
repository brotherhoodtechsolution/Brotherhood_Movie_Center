import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import type { Migration } from './index'

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]
  return columns.some((item) => item.name === column)
}

function addColumn(
  db: Database.Database,
  table: string,
  column: string,
  definition: string
): void {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE "${table}" ADD COLUMN "${column}" ${definition}`)
  }
}

function enqueueSql(
  entityType: string,
  entitySyncId: string,
  operation: 'INSERT' | 'UPDATE' | 'DELETE',
  entityVersion: string,
  payload: string
): string {
  return `
    INSERT INTO sync_device_counters (device_id, next_sequence)
    VALUES ((SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'), 1)
    ON CONFLICT(device_id) DO UPDATE
      SET next_sequence = sync_device_counters.next_sequence + 1;

    INSERT INTO sync_queue (
      id, device_id, entity_type, entity_sync_id, operation, payload,
      sync_status, retry_count, protocol_version, device_sequence,
      entity_version, origin_device_id
    )
    SELECT
      lower(hex(randomblob(16))),
      setting_value,
      '${entityType}',
      ${entitySyncId},
      '${operation}',
      ${payload},
      'pending',
      0,
      1,
      (SELECT next_sequence FROM sync_device_counters WHERE device_id = setting_value),
      ${entityVersion},
      setting_value
    FROM app_settings
    WHERE setting_key = 'sync_device_id';
  `
}

function addInsertTrigger(
  db: Database.Database,
  table: string,
  entityType: string,
  version: string,
  payload: string
): void {
  const generatedUuid = `lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-' ||
    lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(2))) || '-' ||
    lower(hex(randomblob(6)))`
  const stableId = `(SELECT sync_id FROM "${table}" WHERE id = NEW.id)`
  const stablePayload = payload.replaceAll('NEW.sync_id', stableId)

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS "trg_sync_${table}_insert"
    AFTER INSERT ON "${table}"
    BEGIN
      UPDATE "${table}"
      SET sync_id = COALESCE(sync_id, ${generatedUuid}),
          updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)
      WHERE id = NEW.id;

      ${enqueueSql(entityType, stableId, 'INSERT', version, stablePayload)}
    END;
  `)
}

function addUpdateTrigger(
  db: Database.Database,
  table: string,
  entityType: string,
  syncId: string,
  payload: string
): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS "trg_sync_${table}_update"
    AFTER UPDATE ON "${table}"
    WHEN NEW.version = OLD.version AND OLD.sync_id IS NOT NULL
    BEGIN
      UPDATE "${table}"
      SET version = OLD.version + 1, updated_at = CURRENT_TIMESTAMP
      WHERE id = NEW.id;

      ${enqueueSql(entityType, syncId, 'UPDATE', 'OLD.version + 1', payload)}
    END;
  `)
}

function addDeleteTrigger(
  db: Database.Database,
  table: string,
  entityType: string,
  syncId: string,
  payload: string
): void {
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS "trg_sync_${table}_delete"
    AFTER DELETE ON "${table}"
    BEGIN
      ${enqueueSql(entityType, syncId, 'DELETE', 'OLD.version + 1', payload)}
    END;
  `)
}

export const localSyncJournalMigration: Migration = {
  version: 4,
  name: 'local_sync_journal_and_inbox',
  up(db): void {
    // Add stable identities and version metadata to immutable payment events.
    addColumn(db, 'bill_payments', 'sync_id', 'TEXT')
    addColumn(db, 'bill_payments', 'version', 'INTEGER NOT NULL DEFAULT 1')
    addColumn(db, 'bill_payments', 'updated_at', 'TEXT')

    const missingPaymentIds = db.prepare(
      'SELECT id FROM bill_payments WHERE sync_id IS NULL'
    ).all() as { id: number }[]
    const updatePaymentId = db.prepare(
      'UPDATE bill_payments SET sync_id = ?, updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP) WHERE id = ?'
    )
    for (const payment of missingPaymentIds) {
      updatePaymentId.run(randomUUID(), payment.id)
    }

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bill_payments_sync_id
        ON bill_payments(sync_id);

      CREATE TABLE IF NOT EXISTS sync_device_counters (
        device_id TEXT PRIMARY KEY,
        next_sequence INTEGER NOT NULL DEFAULT 0 CHECK (next_sequence >= 0)
      );

      CREATE TABLE IF NOT EXISTS sync_inbox (
        change_id TEXT PRIMARY KEY,
        origin_device_id TEXT NOT NULL,
        device_sequence INTEGER NOT NULL,
        protocol_version INTEGER NOT NULL,
        received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        applied_at TEXT,
        apply_status TEXT NOT NULL DEFAULT 'received'
          CHECK (apply_status IN ('received', 'applied', 'failed', 'conflict')),
        last_error TEXT,
        UNIQUE (origin_device_id, device_sequence)
      );

      CREATE INDEX IF NOT EXISTS idx_sync_inbox_status
        ON sync_inbox(apply_status, received_at);

      CREATE TABLE IF NOT EXISTS sync_acknowledgements (
        peer_device_id TEXT NOT NULL,
        change_id TEXT NOT NULL,
        acknowledged_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (peer_device_id, change_id)
      );
    `)

    addColumn(db, 'sync_queue', 'protocol_version', 'INTEGER NOT NULL DEFAULT 1')
    addColumn(db, 'sync_queue', 'device_sequence', 'INTEGER NOT NULL DEFAULT 0')
    addColumn(db, 'sync_queue', 'entity_version', 'INTEGER NOT NULL DEFAULT 1')
    addColumn(db, 'sync_queue', 'origin_device_id', 'TEXT')

    const device = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!device?.setting_value) {
      throw new Error('Cannot initialize sync journal without a persistent device identity')
    }

    db.prepare(`
      INSERT OR IGNORE INTO sync_device_counters(device_id, next_sequence)
      VALUES (?, 0)
    `).run(device.setting_value)

    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sync_queue_device_sequence
        ON sync_queue(device_id, device_sequence);
      CREATE INDEX IF NOT EXISTS idx_sync_queue_pending_device
        ON sync_queue(sync_status, device_id, device_sequence);
    `)

    // Business-day changes are captured for stable parent references.
    addInsertTrigger(
      db, 'business_days', 'business_day', 'NEW.version',
      `json_object('syncId', NEW.sync_id, 'ethiopianYear', NEW.ethiopian_year,
        'ethiopianMonth', NEW.ethiopian_month, 'ethiopianDay', NEW.ethiopian_day,
        'gregorianDate', NEW.gregorian_date, 'version', NEW.version)`
    )
    addUpdateTrigger(
      db, 'business_days', 'business_day', 'NEW.sync_id',
      `json_object('syncId', NEW.sync_id, 'ethiopianYear', NEW.ethiopian_year,
        'ethiopianMonth', NEW.ethiopian_month, 'ethiopianDay', NEW.ethiopian_day,
        'gregorianDate', NEW.gregorian_date, 'version', OLD.version + 1)`
    )
    addDeleteTrigger(
      db, 'business_days', 'business_day', 'OLD.sync_id',
      `json_object('syncId', OLD.sync_id, 'ethiopianYear', OLD.ethiopian_year,
        'ethiopianMonth', OLD.ethiopian_month, 'ethiopianDay', OLD.ethiopian_day,
        'deletedAt', CURRENT_TIMESTAMP, 'version', OLD.version + 1)`
    )

    // Income records reference their business day by UUID, never by local row ID.
    addInsertTrigger(
      db, 'daily_transactions', 'transaction', 'NEW.version',
      `json_object('syncId', NEW.sync_id,
        'businessDaySyncId', (SELECT sync_id FROM business_days WHERE id = NEW.business_day_id),
        'entryOrder', NEW.entry_order, 'category', NEW.category, 'unit', NEW.unit,
        'price', NEW.price, 'customerName', NEW.customer_name,
        'amountPaid', NEW.amount_paid, 'version', NEW.version)`
    )
    addUpdateTrigger(
      db, 'daily_transactions', 'transaction', 'NEW.sync_id',
      `json_object('syncId', NEW.sync_id,
        'businessDaySyncId', (SELECT sync_id FROM business_days WHERE id = NEW.business_day_id),
        'entryOrder', NEW.entry_order, 'category', NEW.category, 'unit', NEW.unit,
        'price', NEW.price, 'customerName', NEW.customer_name,
        'amountPaid', NEW.amount_paid, 'version', OLD.version + 1)`
    )
    addDeleteTrigger(
      db, 'daily_transactions', 'transaction', 'OLD.sync_id',
      `json_object('syncId', OLD.sync_id,
        'businessDaySyncId', (SELECT sync_id FROM business_days WHERE id = OLD.business_day_id),
        'deletedAt', CURRENT_TIMESTAMP, 'version', OLD.version + 1)`
    )

    // Expenses use the same UUID-based parent relationship and tombstone protocol.
    addInsertTrigger(
      db, 'daily_expenses', 'expense', 'NEW.version',
      `json_object('syncId', NEW.sync_id,
        'businessDaySyncId', (SELECT sync_id FROM business_days WHERE id = NEW.business_day_id),
        'entryOrder', NEW.entry_order, 'usedFor', NEW.used_for,
        'cost', NEW.cost, 'version', NEW.version)`
    )
    addUpdateTrigger(
      db, 'daily_expenses', 'expense', 'NEW.sync_id',
      `json_object('syncId', NEW.sync_id,
        'businessDaySyncId', (SELECT sync_id FROM business_days WHERE id = NEW.business_day_id),
        'entryOrder', NEW.entry_order, 'usedFor', NEW.used_for,
        'cost', NEW.cost, 'version', OLD.version + 1)`
    )
    addDeleteTrigger(
      db, 'daily_expenses', 'expense', 'OLD.sync_id',
      `json_object('syncId', OLD.sync_id,
        'businessDaySyncId', (SELECT sync_id FROM business_days WHERE id = OLD.business_day_id),
        'deletedAt', CURRENT_TIMESTAMP, 'version', OLD.version + 1)`
    )

    // Only business profile fields are shared. A local logo path is deliberately excluded.
    addUpdateTrigger(
      db, 'business_profile', 'business_profile', 'NEW.sync_id',
      `json_object('syncId', NEW.sync_id, 'businessName', NEW.business_name,
        'phone', NEW.phone, 'email', NEW.email, 'address', NEW.address,
        'registrationNumber', NEW.registration_number, 'version', OLD.version + 1)`
    )

    // Payment events are append-only. The trigger assigns a UUID for legacy callers
    // and captures the parent transaction UUID rather than its local integer ID.
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_sync_bill_payments_insert
      AFTER INSERT ON bill_payments
      BEGIN
        UPDATE bill_payments
        SET sync_id = COALESCE(sync_id,
              lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-' ||
              lower(hex(randomblob(2))) || '-' || lower(hex(randomblob(2))) || '-' ||
              lower(hex(randomblob(6)))),
            updated_at = COALESCE(updated_at, CURRENT_TIMESTAMP)
        WHERE id = NEW.id;

        ${enqueueSql(
          'bill_payment',
          '(SELECT sync_id FROM bill_payments WHERE id = NEW.id)',
          'INSERT',
          'NEW.version',
          `json_object('syncId', (SELECT sync_id FROM bill_payments WHERE id = NEW.id),
            'transactionSyncId', (SELECT sync_id FROM daily_transactions WHERE id = NEW.transaction_id),
            'amount', NEW.amount, 'paidAt', NEW.paid_at, 'version', NEW.version)`
        )}
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_bill_payments_delete
      AFTER DELETE ON bill_payments
      BEGIN
        ${enqueueSql(
          'bill_payment',
          'OLD.sync_id',
          'DELETE',
          'OLD.version + 1',
          `json_object('syncId', OLD.sync_id,
            'transactionSyncId', (SELECT sync_id FROM daily_transactions WHERE id = OLD.transaction_id),
            'deletedAt', CURRENT_TIMESTAMP, 'version', OLD.version + 1)`
        )}
      END;
    `)

    // Preserve payment history as immutable financial events. Corrections must be
    // represented by new compensating events, never edits or cascading deletes.
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_protect_bill_payment_update
      BEFORE UPDATE ON bill_payments
      WHEN NEW.transaction_id IS NOT OLD.transaction_id
        OR NEW.amount IS NOT OLD.amount
        OR NEW.paid_at IS NOT OLD.paid_at
        OR (OLD.sync_id IS NOT NULL AND NEW.sync_id IS NOT OLD.sync_id)
      BEGIN
        SELECT RAISE(ABORT, 'Bill payment events are immutable; record a compensating event instead.');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_protect_bill_payment_delete
      BEFORE DELETE ON bill_payments
      BEGIN
        SELECT RAISE(ABORT, 'Bill payment events are immutable; record a compensating event instead.');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_protect_transaction_payment_history
      BEFORE DELETE ON daily_transactions
      WHEN EXISTS (
        SELECT 1 FROM bill_payments WHERE transaction_id = OLD.id
      )
      BEGIN
        SELECT RAISE(ABORT, 'Cannot delete a transaction with payment history.');
      END;
    `)
  }
}
