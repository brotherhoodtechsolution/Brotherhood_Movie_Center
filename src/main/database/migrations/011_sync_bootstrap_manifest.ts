import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const syncBootstrapManifestMigration: Migration = {
  version: 11,
  name: 'safe_initial_sync_bootstrap_manifests',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_bootstrap_imports (
        snapshot_id TEXT PRIMARY KEY,
        source_device_id TEXT NOT NULL,
        source_last_sequence INTEGER NOT NULL CHECK (source_last_sequence >= 0),
        content_sha256 TEXT NOT NULL,
        imported_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        imported_business_days INTEGER NOT NULL,
        imported_transactions INTEGER NOT NULL,
        imported_expenses INTEGER NOT NULL,
        imported_payments INTEGER NOT NULL,
        imported_tombstones INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sync_bootstrap_imports_source
        ON sync_bootstrap_imports(source_device_id, imported_at);
    `)
  }
}
