import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const lanTlsCaTrustMigration: Migration = {
  version: 14,
  name: 'approved_lan_tls_ca_trust',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS device_tls_ca_trust (
        certificate_sha256 TEXT PRIMARY KEY CHECK (length(certificate_sha256) = 64),
        device_id TEXT NOT NULL,
        credential_id TEXT NOT NULL,
        certificate_pem TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
        approved_by_user_id INTEGER NOT NULL,
        approved_at TEXT NOT NULL,
        revoked_at TEXT,
        FOREIGN KEY (device_id) REFERENCES devices(id) ON DELETE RESTRICT,
        FOREIGN KEY (credential_id) REFERENCES device_credentials(credential_id) ON DELETE RESTRICT,
        FOREIGN KEY (approved_by_user_id) REFERENCES users(id) ON DELETE RESTRICT,
        CHECK ((status = 'active' AND revoked_at IS NULL) OR (status = 'revoked' AND revoked_at IS NOT NULL))
      );
      CREATE INDEX IF NOT EXISTS idx_device_tls_ca_trust_device_status
        ON device_tls_ca_trust(device_id, status);
    `)
  }
}
