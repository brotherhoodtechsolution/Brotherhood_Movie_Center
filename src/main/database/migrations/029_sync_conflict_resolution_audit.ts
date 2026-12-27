import type Database from 'better-sqlite3'
import type { Migration } from './index'

/**
 * Append-only audit trail for future conflict-resolution decisions.
 *
 * This migration intentionally adds no resolver and changes no existing
 * conflict status. A decision can only be recorded once per conflict, and
 * neither the decision nor its referenced conflict can be silently erased.
 */
export const syncConflictResolutionAuditMigration: Migration = {
  version: 29,
  name: 'sync_conflict_resolution_audit',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_conflict_resolution_audit (
        decision_id TEXT PRIMARY KEY,
        conflict_id TEXT NOT NULL UNIQUE,
        actor_user_id TEXT NOT NULL CHECK (length(trim(actor_user_id)) > 0),
        policy TEXT NOT NULL CHECK (
          policy IN ('keep_local', 'accept_incoming', 'manual_reconciliation')
        ),
        resulting_change_ids_json TEXT NOT NULL
          CHECK (json_valid(resulting_change_ids_json)
            AND json_type(resulting_change_ids_json) = 'array'),
        decision_digest TEXT NOT NULL CHECK (
          length(decision_digest) = 64
          AND decision_digest NOT GLOB '*[^0-9a-f]*'
        ),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (conflict_id)
          REFERENCES sync_conflict_records(id)
          ON DELETE RESTRICT
      );

      CREATE INDEX IF NOT EXISTS idx_sync_conflict_resolution_audit_actor
        ON sync_conflict_resolution_audit(actor_user_id, created_at);

      CREATE TRIGGER IF NOT EXISTS trg_sync_conflict_resolution_audit_no_update
      BEFORE UPDATE ON sync_conflict_resolution_audit
      BEGIN
        SELECT RAISE(ABORT, 'conflict resolution audit is immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_conflict_resolution_audit_no_delete
      BEFORE DELETE ON sync_conflict_resolution_audit
      BEGIN
        SELECT RAISE(ABORT, 'conflict resolution audit is append-only');
      END;
    `)
  }
}
