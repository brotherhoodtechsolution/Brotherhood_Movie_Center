import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const immutableBillPaymentsMigration: Migration = {
  version: 5,
  name: 'immutable_bill_payment_history',
  up(db: Database.Database): void {
    // Payment history is append-only. Internal sync metadata assignment after
    // INSERT is allowed, but financial values and identity cannot be rewritten.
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
