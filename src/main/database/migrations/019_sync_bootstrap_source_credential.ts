import type Database from 'better-sqlite3'
import type { Migration } from './index'

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]
  return columns.some((item) => item.name === column)
}

export const syncBootstrapSourceCredentialMigration: Migration = {
  version: 19,
  name: 'bind_receiver_bootstrap_import_to_source_credential',
  up(db: Database.Database): void {
    if (!hasColumn(db, 'sync_bootstrap_imports', 'source_credential_id')) {
      db.exec('ALTER TABLE sync_bootstrap_imports ADD COLUMN source_credential_id TEXT')
    }
  }
}
