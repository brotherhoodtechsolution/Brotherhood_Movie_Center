import type Database from 'better-sqlite3'
import type { Migration } from './index'

/** Restricts immutable-payment deletion to the atomic shared reset engine. */
export const sharedWorkspaceResetContextMigration: Migration = {
  version: 37,
  name: 'shared_workspace_reset_context_for_immutable_payment_cleanup',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_workspace_reset_context (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1))
      );
      INSERT OR IGNORE INTO sync_workspace_reset_context(id, active) VALUES (1, 0);

      DROP TRIGGER IF EXISTS trg_protect_bill_payment_delete;
      CREATE TRIGGER trg_protect_bill_payment_delete
      BEFORE DELETE ON bill_payments
      WHEN NOT EXISTS (
        SELECT 1 FROM sync_workspace_reset_context WHERE id = 1 AND active = 1
      )
      BEGIN
        SELECT RAISE(ABORT, 'Bill payment events are immutable; record a compensating event instead.');
      END;
    `)
  }
}
