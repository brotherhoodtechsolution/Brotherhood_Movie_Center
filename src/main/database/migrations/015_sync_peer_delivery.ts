import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const syncPeerDeliveryMigration: Migration = {
  version: 15,
  name: 'per_peer_sync_delivery_and_bootstrap_cursor',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_peer_delivery_state (
        peer_device_id TEXT PRIMARY KEY,
        bootstrap_status TEXT NOT NULL DEFAULT 'pending'
          CHECK (bootstrap_status IN ('pending', 'ready')),
        baseline_sequence INTEGER NOT NULL DEFAULT 0 CHECK (baseline_sequence >= 0),
        last_acknowledged_sequence INTEGER NOT NULL DEFAULT 0
          CHECK (last_acknowledged_sequence >= 0),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (peer_device_id) REFERENCES devices(id) ON DELETE RESTRICT,
        CHECK (last_acknowledged_sequence >= baseline_sequence)
      );
      CREATE TABLE IF NOT EXISTS sync_deliveries (
        peer_device_id TEXT NOT NULL,
        change_id TEXT NOT NULL,
        delivery_status TEXT NOT NULL DEFAULT 'pending'
          CHECK (delivery_status IN ('pending', 'processing', 'failed', 'acknowledged')),
        attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
        next_attempt_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        lease_expires_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        acknowledged_at TEXT,
        PRIMARY KEY (peer_device_id, change_id),
        FOREIGN KEY (peer_device_id) REFERENCES devices(id) ON DELETE RESTRICT,
        FOREIGN KEY (change_id) REFERENCES sync_queue(id) ON DELETE CASCADE,
        CHECK (
          (delivery_status = 'acknowledged' AND acknowledged_at IS NOT NULL AND lease_expires_at IS NULL)
          OR (delivery_status <> 'acknowledged' AND acknowledged_at IS NULL)
        )
      );
      CREATE INDEX IF NOT EXISTS idx_sync_deliveries_due
        ON sync_deliveries(peer_device_id, delivery_status, next_attempt_at);
      CREATE TRIGGER IF NOT EXISTS trg_sync_peer_delivery_state_insert
      AFTER INSERT ON devices
      WHEN NEW.id <> (SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id')
      BEGIN
        INSERT OR IGNORE INTO sync_peer_delivery_state(peer_device_id) VALUES (NEW.id);
      END;
      INSERT OR IGNORE INTO sync_peer_delivery_state(peer_device_id)
      SELECT id FROM devices
      WHERE id <> (SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id');
    `)
  }
}
