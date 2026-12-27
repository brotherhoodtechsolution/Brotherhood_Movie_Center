import type Database from 'better-sqlite3'
import type { Migration } from './index'

/** Durable local proof that a retired origin's final journal sequence is covered. */
export const googleDriveAccountDeviceRetirementCoverageMigration: Migration = {
  version: 30,
  name: 'google_drive_account_device_retirement_coverage',
  up(db: Database.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_cloud_account_device_retirement_coverage (
        workspace_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        registration_generation INTEGER NOT NULL CHECK (registration_generation > 0),
        finalization_id TEXT NOT NULL,
        finalization_digest TEXT NOT NULL CHECK (length(finalization_digest) = 64),
        prior_checkpoint_sequence INTEGER NOT NULL CHECK (prior_checkpoint_sequence >= 0),
        final_sequence INTEGER NOT NULL CHECK (final_sequence >= prior_checkpoint_sequence),
        retirement_event_id TEXT NOT NULL,
        retirement_event_digest TEXT NOT NULL CHECK (length(retirement_event_digest) = 64),
        acknowledgement_count INTEGER NOT NULL CHECK (acknowledgement_count >= 0),
        acknowledgement_coverage_digest TEXT NOT NULL CHECK (length(acknowledgement_coverage_digest) = 64),
        retired_at TEXT NOT NULL,
        verified_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, device_id, registration_generation),
        UNIQUE (workspace_id, finalization_id),
        UNIQUE (workspace_id, retirement_event_id)
      );

      CREATE TRIGGER IF NOT EXISTS trg_sync_cloud_retirement_coverage_no_update
      BEFORE UPDATE ON sync_cloud_account_device_retirement_coverage
      BEGIN
        SELECT RAISE(ABORT, 'Account device retirement coverage is immutable');
      END;

      CREATE TRIGGER IF NOT EXISTS trg_sync_cloud_retirement_coverage_no_delete
      BEFORE DELETE ON sync_cloud_account_device_retirement_coverage
      BEGIN
        SELECT RAISE(ABORT, 'Account device retirement coverage is append-only');
      END;
    `)
  }
}
