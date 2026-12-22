import type Database from 'better-sqlite3'
import type { Migration } from './index'

function hasColumn(db: Database.Database, column: string): boolean {
  const columns = db.prepare('PRAGMA table_info(daily_transactions)').all() as { name: string }[]
  return columns.some((item) => item.name === column)
}

export const unpaidBillsMigration: Migration = {
  version: 2,
  name: 'unpaid_bills_and_customer_payments',
  up(db): void {
    if (!hasColumn(db, 'customer_name')) {
      db.exec("ALTER TABLE daily_transactions ADD COLUMN customer_name TEXT NOT NULL DEFAULT ''")
    }
    if (!hasColumn(db, 'amount_paid')) {
      db.exec('ALTER TABLE daily_transactions ADD COLUMN amount_paid REAL NOT NULL DEFAULT 0')
    }

    // Keep all existing income records marked as paid during upgrade.
    db.exec(`
      UPDATE daily_transactions
      SET amount_paid = price
      WHERE amount_paid = 0 AND TRIM(customer_name) = '';

      CREATE TABLE IF NOT EXISTS bill_payments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        transaction_id INTEGER NOT NULL,
        amount REAL NOT NULL CHECK (amount > 0),
        paid_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (transaction_id) REFERENCES daily_transactions(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_bill_payments_transaction
        ON bill_payments(transaction_id);

      CREATE TRIGGER IF NOT EXISTS trg_existing_style_income_as_paid
      AFTER INSERT ON daily_transactions
      WHEN NEW.customer_name = '' AND NEW.amount_paid = 0
      BEGIN
        UPDATE daily_transactions SET amount_paid = NEW.price WHERE id = NEW.id;
      END;
    `)
  }
}
