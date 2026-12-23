import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const deviceCredentialsMigration: Migration = {
  version: 12,
  name: 'paired_device_credentials_and_revocation',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS device_credentials (
        credential_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        algorithm TEXT NOT NULL CHECK (algorithm = 'Ed25519'),
        public_key_der_base64 TEXT NOT NULL,
        key_fingerprint_sha256 TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'active', 'revoked')),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        activated_at TEXT,
        revoked_at TEXT,
        last_authenticated_at TEXT,
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE RESTRICT,
        CHECK (
          (status = 'pending' AND activated_at IS NULL AND revoked_at IS NULL)
          OR (status = 'active' AND activated_at IS NOT NULL AND revoked_at IS NULL)
          OR (status = 'revoked' AND revoked_at IS NOT NULL)
        )
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_device_credentials_one_active
        ON device_credentials(device_id)
        WHERE status = 'active';

      CREATE INDEX IF NOT EXISTS idx_device_credentials_device_status
        ON device_credentials(device_id, status);

      CREATE TABLE IF NOT EXISTS device_revocation_events (
        id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        credential_id TEXT,
        reason TEXT NOT NULL,
        revoked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE RESTRICT,
        FOREIGN KEY (credential_id) REFERENCES device_credentials(credential_id) ON DELETE RESTRICT
      );

      CREATE INDEX IF NOT EXISTS idx_device_revocations_device
        ON device_revocation_events(device_id, revoked_at);
    `)
  }
}
