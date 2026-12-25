import type Database from 'better-sqlite3'
import type { Migration } from './index'

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]
  return columns.some((item) => item.name === column)
}

export const syncBootstrapSourceCredentialManifestMigration: Migration = {
  version: 21,
  name: 'bind_source_bootstrap_export_to_exact_signing_credential',
  up(db: Database.Database): void {
    if (!hasColumn(db, 'sync_bootstrap_exports', 'source_credential_id')) {
      db.exec('ALTER TABLE sync_bootstrap_exports ADD COLUMN source_credential_id TEXT')
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_sync_bootstrap_exports_source_credential
        ON sync_bootstrap_exports(source_device_id, source_credential_id);
    `)
  }
}
