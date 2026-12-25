import type Database from 'better-sqlite3'
import type { Migration } from './index'

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]
  return columns.some((item) => item.name === column)
}

export const syncBootstrapExportRecoveryMigration: Migration = {
  version: 22,
  name: 'persist_prepared_sync_bootstrap_exports_before_drive_upload',
  up(db: Database.Database): void {
    if (!hasColumn(db, 'sync_bootstrap_exports', 'upload_state')) {
      db.exec(`ALTER TABLE sync_bootstrap_exports
        ADD COLUMN upload_state TEXT NOT NULL DEFAULT 'uploaded'
        CHECK (upload_state IN ('prepared', 'uploaded', 'cancelled'))`)
    }
  }
}
