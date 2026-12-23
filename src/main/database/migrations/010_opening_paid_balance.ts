import type Database from 'better-sqlite3'
import type { Migration } from './index'

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]
  return columns.some((item) => item.name === column)
}

function extendTransactionSyncTrigger(db: Database.Database, name: string): void {
  const trigger = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?"
  ).get(name) as { sql: string } | undefined
  if (!trigger?.sql) throw new Error('Missing sync trigger required by migration 010: ' + name)

  const payloadFields = name === 'trg_sync_daily_transactions_insert'
    ? "'amountPaid', CASE WHEN NEW.customer_name = '' AND NEW.amount_paid = 0 THEN NEW.price ELSE NEW.amount_paid END, 'openingPaidBalance', CASE WHEN NEW.customer_name = '' AND NEW.amount_paid = 0 THEN NEW.price ELSE NEW.opening_paid_balance END, 'version'"
    : "'amountPaid', NEW.amount_paid, 'openingPaidBalance', NEW.opening_paid_balance, 'version'"
  const updatedSql = trigger.sql.replace(
    "'amountPaid', NEW.amount_paid, 'version'",
    payloadFields
  )
  if (updatedSql === trigger.sql) {
    throw new Error('Could not extend transaction sync payload in trigger: ' + name)
  }
  db.exec('DROP TRIGGER "' + name + '"')
  db.exec(updatedSql)
}


function extendLegacyPaidTrigger(db: Database.Database): void {
  const name = 'trg_existing_style_income_as_paid'
  const trigger = db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?"
  ).get(name) as { sql: string } | undefined
  if (!trigger?.sql) throw new Error('Missing legacy paid-income trigger required by migration 010.')

  const updatedSql = trigger.sql.replace(
    'SET amount_paid = NEW.price WHERE id = NEW.id',
    'SET amount_paid = NEW.price, opening_paid_balance = NEW.price WHERE id = NEW.id'
  )
  if (updatedSql === trigger.sql) {
    throw new Error('Could not extend the legacy paid-income trigger for opening balances.')
  }
  db.exec('DROP TRIGGER "' + name + '"')
  db.exec(updatedSql)
}

export const openingPaidBalanceMigration: Migration = {
  version: 10,
  name: 'legacy_opening_paid_balance',
  up(db: Database.Database): void {
    if (!hasColumn(db, 'daily_transactions', 'opening_paid_balance')) {
      db.exec(
        'ALTER TABLE daily_transactions ADD COLUMN opening_paid_balance REAL NOT NULL DEFAULT 0 CHECK (opening_paid_balance >= 0)'
      )
    }

    // Older fully-paid records may predate the individual payment-event ledger.
    // Preserve that amount as an opening balance, excluding payments already
    // represented by immutable bill_payment rows.
    // This is a schema backfill, not a user edit. Suppress outbox triggers
    // so upgrading an existing database does not emit synthetic sync changes.
    db.prepare('UPDATE sync_apply_context SET active = 1 WHERE id = 1').run()
    try {
      db.exec(`
        UPDATE daily_transactions
        SET opening_paid_balance = MAX(
          amount_paid - COALESCE((
            SELECT SUM(p.amount)
            FROM bill_payments p
            WHERE p.transaction_id = daily_transactions.id
          ), 0),
          0
        )
      `)
    } finally {
      db.prepare('UPDATE sync_apply_context SET active = 0 WHERE id = 1').run()
    }

    extendTransactionSyncTrigger(db, 'trg_sync_daily_transactions_insert')
    extendTransactionSyncTrigger(db, 'trg_sync_daily_transactions_update')
    extendLegacyPaidTrigger(db)
  }
}
