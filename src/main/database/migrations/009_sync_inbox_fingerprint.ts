import type Database from 'better-sqlite3'
import type { Migration } from './index'

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]
  return columns.some((item) => item.name === column)
}

export const syncInboxFingerprintMigration: Migration = {
  version: 9,
  name: 'sync_inbox_payload_fingerprints',
  up(db: Database.Database): void {
    if (!hasColumn(db, 'sync_inbox', 'payload_fingerprint')) db.exec('ALTER TABLE sync_inbox ADD COLUMN payload_fingerprint TEXT')
  }
}
