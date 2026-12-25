
import type Database from 'better-sqlite3'
import { syncFoundationMigration } from './001_sync_foundation'
import { unpaidBillsMigration } from './002_unpaid_bills'
import { userRolesMigration } from './003_user_roles'
import { localSyncJournalMigration } from './004_local_sync_journal'
import { immutableBillPaymentsMigration } from './005_immutable_bill_payments'
import { durableSyncTombstonesMigration } from './006_durable_sync_tombstones'
import { syncApplyContextMigration } from './007_sync_apply_context'
import { genericSyncConflictsMigration } from './008_generic_sync_conflicts'
import { syncInboxFingerprintMigration } from './009_sync_inbox_fingerprint'
import { openingPaidBalanceMigration } from './010_opening_paid_balance'
import { syncBootstrapManifestMigration } from './011_sync_bootstrap_manifest'
import { deviceCredentialsMigration } from './012_device_credentials'
import { manualOrdersMigration } from './013_manual_orders'
import { lanTlsCaTrustMigration } from './014_lan_tls_ca_trust'
import { syncPeerDeliveryMigration } from './015_sync_peer_delivery'
import { lanPeerEndpointMigration } from './016_lan_peer_endpoints'
import { syncBootstrapReviewLedgerMigration } from './017_sync_bootstrap_review_ledger'
import { syncBootstrapReceiverReviewMigration } from './018_sync_bootstrap_receiver_review'
import { syncBootstrapSourceCredentialMigration } from './019_sync_bootstrap_source_credential'
import { syncBootstrapFinalizationLedgerMigration } from './020_sync_bootstrap_finalization_ledger'
import { syncBootstrapFinalizationReadyAckMigration } from './021_sync_bootstrap_finalization_ready_ack'
import { syncBootstrapExportRecoveryMigration } from './022_sync_bootstrap_export_recovery'
import { syncBootstrapFinalizationDeliveryMigration } from './023_sync_bootstrap_finalization_delivery'
import { googleDriveCloudPublicationLedgerMigration } from './024_google_drive_cloud_publication_ledger'
import { googleDriveCloudSnapshotImportMigration } from './025_google_drive_cloud_snapshot_import'

export interface Migration {
  version: number
  name: string
  up: (db: Database.Database) => void
}

const migrations: Migration[] = [
  syncFoundationMigration,
  unpaidBillsMigration,
  userRolesMigration,
  localSyncJournalMigration,
  immutableBillPaymentsMigration,
  durableSyncTombstonesMigration,
  syncApplyContextMigration,
  genericSyncConflictsMigration,
  syncInboxFingerprintMigration,
  openingPaidBalanceMigration,
  syncBootstrapManifestMigration,
  deviceCredentialsMigration,
  manualOrdersMigration,
  lanTlsCaTrustMigration,
  syncPeerDeliveryMigration,
  lanPeerEndpointMigration,
  syncBootstrapReviewLedgerMigration,
  syncBootstrapReceiverReviewMigration,
  syncBootstrapSourceCredentialMigration,
  syncBootstrapFinalizationLedgerMigration,
  syncBootstrapFinalizationReadyAckMigration,
  syncBootstrapExportRecoveryMigration,
  syncBootstrapFinalizationDeliveryMigration,
  googleDriveCloudPublicationLedgerMigration,
  googleDriveCloudSnapshotImportMigration
]

export function runMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `)

  const appliedRows = db.prepare(
    'SELECT version FROM schema_migrations'
  ).all() as { version: number }[]

  const appliedVersions = new Set(
    appliedRows.map((row) => row.version)
  )

  for (const migration of migrations) {
    if (appliedVersions.has(migration.version)) continue

    const applyMigration = db.transaction(() => {
      migration.up(db)

      db.prepare(`
        INSERT INTO schema_migrations (version, name)
        VALUES (?, ?)
      `).run(migration.version, migration.name)
    })

    applyMigration()
  }
}
