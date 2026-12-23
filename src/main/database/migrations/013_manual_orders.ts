import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const manualOrdersMigration: Migration = {
  version: 13,
  name: 'manual_orders',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS orders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_name TEXT NOT NULL,
        customer_phone TEXT NOT NULL DEFAULT '',
        item_description TEXT NOT NULL,
        quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 999),
        notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'accepted', 'cancelled')),
        created_by INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        accepted_by INTEGER,
        accepted_at TEXT,
        FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE RESTRICT,
        FOREIGN KEY (accepted_by) REFERENCES users(id) ON DELETE RESTRICT,
        CHECK (
          (status = 'accepted' AND accepted_by IS NOT NULL AND accepted_at IS NOT NULL)
          OR (status <> 'accepted' AND accepted_by IS NULL AND accepted_at IS NULL)
        )
      );

      CREATE INDEX IF NOT EXISTS idx_orders_status_created
        ON orders(status, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_orders_accepted_at
        ON orders(accepted_at DESC);
    `)
  }
}
