import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const syncBootstrapFinalizationLedgerMigration: Migration = {
  version: 20,
  name: 'persist_replay_protected_sync_bootstrap_finalization_messages',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_bootstrap_finalization_messages (
        snapshot_id TEXT NOT NULL,
        message_type TEXT NOT NULL CHECK (message_type IN (
          'source_confirmation',
          'recipient_acknowledgement',
          'source_finalization',
          'recipient_final_acknowledgement'
        )),
        message_digest TEXT NOT NULL CHECK (length(message_digest) = 64),
        previous_message_digest TEXT NOT NULL CHECK (length(previous_message_digest) = 64),
        signer_device_id TEXT NOT NULL,
        signer_credential_id TEXT NOT NULL,
        message_json TEXT NOT NULL CHECK (length(message_json) <= 16384),
        direction TEXT NOT NULL CHECK (direction IN ('sent', 'received')),
        recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (snapshot_id, message_type),
        UNIQUE (snapshot_id, message_digest)
      );

      CREATE INDEX IF NOT EXISTS idx_sync_bootstrap_finalization_signer
        ON sync_bootstrap_finalization_messages(signer_device_id, signer_credential_id, recorded_at);
    `)
  }
}
