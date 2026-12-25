import type Database from 'better-sqlite3'
import type { Migration } from './index'

/** Extends the persisted handshake ledger without discarding existing messages. */
export const syncBootstrapFinalizationReadyAckMigration: Migration = {
  version: 21,
  name: 'add_source_ready_acknowledgement_to_bootstrap_finalization',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE sync_bootstrap_finalization_messages_v21 (
        snapshot_id TEXT NOT NULL,
        message_type TEXT NOT NULL CHECK (message_type IN (
          'source_confirmation',
          'recipient_acknowledgement',
          'source_finalization',
          'recipient_final_acknowledgement',
          'source_ready_acknowledgement'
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
      INSERT INTO sync_bootstrap_finalization_messages_v21 (
        snapshot_id, message_type, message_digest, previous_message_digest,
        signer_device_id, signer_credential_id, message_json, direction, recorded_at
      ) SELECT snapshot_id, message_type, message_digest, previous_message_digest,
        signer_device_id, signer_credential_id, message_json, direction, recorded_at
        FROM sync_bootstrap_finalization_messages;
      DROP TABLE sync_bootstrap_finalization_messages;
      ALTER TABLE sync_bootstrap_finalization_messages_v21 RENAME TO sync_bootstrap_finalization_messages;
      CREATE INDEX idx_sync_bootstrap_finalization_signer
        ON sync_bootstrap_finalization_messages(signer_device_id, signer_credential_id, recorded_at);
    `)
  }
}
