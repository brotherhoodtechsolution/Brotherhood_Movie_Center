
import type Database from 'better-sqlite3'
import { syncFoundationMigration } from './001_sync_foundation.ts'
import { unpaidBillsMigration } from './002_unpaid_bills.ts'
import { userRolesMigration } from './003_user_roles.ts'
import { localSyncJournalMigration } from './004_local_sync_journal.ts'
import { immutableBillPaymentsMigration } from './005_immutable_bill_payments.ts'
import { durableSyncTombstonesMigration } from './006_durable_sync_tombstones.ts'
import { syncApplyContextMigration } from './007_sync_apply_context.ts'
import { genericSyncConflictsMigration } from './008_generic_sync_conflicts.ts'
import { syncInboxFingerprintMigration } from './009_sync_inbox_fingerprint.ts'
import { openingPaidBalanceMigration } from './010_opening_paid_balance.ts'
import { syncBootstrapManifestMigration } from './011_sync_bootstrap_manifest.ts'
import { deviceCredentialsMigration } from './012_device_credentials.ts'
import { manualOrdersMigration } from './013_manual_orders.ts'
import { lanTlsCaTrustMigration } from './014_lan_tls_ca_trust.ts'
import { syncPeerDeliveryMigration } from './015_sync_peer_delivery.ts'
import { lanPeerEndpointMigration } from './016_lan_peer_endpoints.ts'
import { syncBootstrapReviewLedgerMigration } from './017_sync_bootstrap_review_ledger.ts'
import { syncBootstrapReceiverReviewMigration } from './018_sync_bootstrap_receiver_review.ts'
import { syncBootstrapSourceCredentialMigration } from './019_sync_bootstrap_source_credential.ts'
import { syncBootstrapFinalizationLedgerMigration } from './020_sync_bootstrap_finalization_ledger.ts'
import { syncBootstrapFinalizationReadyAckMigration } from './021_sync_bootstrap_finalization_ready_ack.ts'
import { syncBootstrapExportRecoveryMigration } from './022_sync_bootstrap_export_recovery.ts'
import { syncBootstrapFinalizationDeliveryMigration } from './023_sync_bootstrap_finalization_delivery.ts'
import { googleDriveCloudPublicationLedgerMigration } from './024_google_drive_cloud_publication_ledger.ts'
import { googleDriveCloudSnapshotImportMigration } from './025_google_drive_cloud_snapshot_import.ts'
import { googleDriveAccountDeviceRegistryMigration } from './026_google_drive_account_device_registry.ts'
import { googleDriveAccountDeviceRegistryEventsMigration } from './027_google_drive_account_device_registry_events.ts'
import { googleDriveCloudReceiveStagingMigration } from './028_google_drive_cloud_receive_staging.ts'
import { syncConflictResolutionAuditMigration } from './029_sync_conflict_resolution_audit.ts'
import { googleDriveAccountDeviceRetirementCoverageMigration } from './030_google_drive_account_device_retirement_coverage.ts'
import { rfc4122EntitySyncIdsMigration } from './031_rfc4122_entity_sync_ids.ts'
import { orderCloudSyncMigration } from './032_orders_cloud_sync.ts'
import { orderDeletionSyncMigration } from './033_order_deletion_sync.ts'
import { accountEncryptionKeyStateMigration } from './034_account_encryption_key_state.ts'
import { userAccountSyncIdentityMigration } from './035_user_account_sync_identity.ts'
import { accountUserEventLedgerMigration } from './036_account_user_event_ledger.ts'
import { sharedWorkspaceResetContextMigration } from './037_shared_workspace_reset_context.ts'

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
  googleDriveCloudSnapshotImportMigration,
  googleDriveAccountDeviceRegistryMigration,
  googleDriveAccountDeviceRegistryEventsMigration,
  googleDriveCloudReceiveStagingMigration,
  syncConflictResolutionAuditMigration,
  googleDriveAccountDeviceRetirementCoverageMigration,
  rfc4122EntitySyncIdsMigration,
  orderCloudSyncMigration,
  orderDeletionSyncMigration,
  accountEncryptionKeyStateMigration,
  userAccountSyncIdentityMigration,
  accountUserEventLedgerMigration,
  sharedWorkspaceResetContextMigration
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
