import type Database from 'better-sqlite3'
import type { Migration } from './index'

/** Tracks whether an outbound signed finalization message has reached Drive. */
export const syncBootstrapFinalizationDeliveryMigration: Migration = {
  version: 23,
  name: 'track_google_drive_delivery_of_bootstrap_finalization_messages',
  up(db: Database.Database): void {
    const columns = db.prepare('PRAGMA table_info("sync_bootstrap_finalization_messages")')
      .all() as { name: string }[]
    if (!columns.some((column) => column.name === 'delivery_state')) {
      db.exec(`ALTER TABLE sync_bootstrap_finalization_messages
        ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'uploaded'
        CHECK (delivery_state IN ('prepared', 'uploaded', 'received'))`)
      db.exec(`UPDATE sync_bootstrap_finalization_messages
        SET delivery_state = 'received' WHERE direction = 'received'`)
    }
  }
}
