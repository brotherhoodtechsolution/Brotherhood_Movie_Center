import type Database from 'better-sqlite3'
import type { Migration } from './index'

export const lanPeerEndpointMigration: Migration = {
  version: 16,
  name: 'explicit_lan_peer_endpoints',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_lan_peer_endpoints (
        peer_device_id TEXT PRIMARY KEY,
        address TEXT NOT NULL,
        port INTEGER NOT NULL CHECK (port BETWEEN 1024 AND 65535),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (peer_device_id) REFERENCES devices(id) ON DELETE RESTRICT
      );
    `)
  }
}
