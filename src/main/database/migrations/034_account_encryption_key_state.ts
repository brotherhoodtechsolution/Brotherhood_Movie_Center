import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const accountEncryptionKeyStateMigration: Migration = {
  version: 34,
  name: 'account_encryption_key_identity_state',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_account_encryption_key_state (
        device_id TEXT PRIMARY KEY,
        protocol_version INTEGER NOT NULL CHECK (protocol_version = 1),
        public_key_fingerprint_sha256 TEXT NOT NULL
          CHECK (length(public_key_fingerprint_sha256) = 64),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
    `)
  }
}
