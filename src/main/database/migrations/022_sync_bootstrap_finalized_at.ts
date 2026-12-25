import type Database from 'better-sqlite3'
import type { Migration } from './index'

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]
  return columns.some((item) => item.name === column)
}

export const syncBootstrapFinalizedAtMigration: Migration = {
  version: 22,
  name: 'persist_source_and_receiver_bootstrap_finalization_time',
  up(db: Database.Database): void {
    if (!hasColumn(db, 'sync_bootstrap_exports', 'finalized_at')) {
      db.exec('ALTER TABLE sync_bootstrap_exports ADD COLUMN finalized_at TEXT')
    }
    if (!hasColumn(db, 'sync_bootstrap_imports', 'finalized_at')) {
      db.exec('ALTER TABLE sync_bootstrap_imports ADD COLUMN finalized_at TEXT')
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sync_bootstrap_exports_pending
        ON sync_bootstrap_exports(recipient_device_id, finalized_at, status);
      CREATE INDEX IF NOT EXISTS idx_sync_bootstrap_imports_pending
        ON sync_bootstrap_imports(source_device_id, finalized_at, review_status);
    `)
  }
}
