import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { createSyncBootstrapSnapshot, importSyncBootstrapSnapshot } from './sync-bootstrap.ts'
import {
  discoverGoogleDriveCloudSnapshot,
  downloadGoogleDriveCloudSnapshot,
  publishGoogleDriveCloudSnapshot
} from './sync-google-drive-cloud-snapshot.ts'
import { getGoogleDriveAutomaticAccessToken } from './sync-google-drive-token-provider.ts'

function recordPublishedSnapshotBaseline(
  db: Database.Database, workspaceId: string, snapshotId: string, sourceDeviceId: string, lastSequence: number
): void {
  const save = db.transaction(() => {
    db.prepare(`
      INSERT OR IGNORE INTO sync_cloud_snapshot_source_baselines(
        workspace_id, origin_device_id, snapshot_id, last_sequence
      ) VALUES (?, ?, ?, ?)
    `).run(workspaceId, sourceDeviceId, snapshotId, lastSequence)
    const stored = db.prepare(`
      SELECT snapshot_id, last_sequence FROM sync_cloud_snapshot_source_baselines
      WHERE workspace_id = ? AND origin_device_id = ?
    `).get(workspaceId, sourceDeviceId) as { snapshot_id: string; last_sequence: number } | undefined
    if (!stored || stored.snapshot_id !== snapshotId || stored.last_sequence !== lastSequence) {
      throw new Error('The local cloud snapshot baseline conflicts with an earlier publication. Automatic sync is paused.')
    }
  })
  save()
}

export type GoogleDriveAccountWorkspaceBootstrapResult =
  | { status: 'published'; snapshotId: string; sourceLastSequence: number }
  | { status: 'restored'; snapshotId: string; sourceLastSequence: number; imported: {
      businessDays: number; transactions: number; expenses: number; payments: number; tombstones: number
    } }

export function hasGoogleDriveBootstrapBusinessHistory(db: Database.Database): boolean {
  const history = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM business_days) +
      (SELECT COUNT(*) FROM daily_transactions) +
      (SELECT COUNT(*) FROM daily_expenses) +
      (SELECT COUNT(*) FROM bill_payments) +
      (SELECT COUNT(*) FROM sync_tombstones) +
      COALESCE((
        SELECT CASE WHEN business_name <> 'Brother Hood Movie Center'
          OR phone <> '' OR email <> '' OR address <> '' OR registration_number <> ''
          THEN 1 ELSE 0 END
        FROM business_profile WHERE id = 1
      ), 0) AS record_count
  `).get() as { record_count: number }
  return Number.isSafeInteger(history.record_count) && history.record_count > 0
}


/**
 * First account connection publishes the current computer's consistent snapshot.
 * A later empty computer restores the account snapshot. Existing business data
 * is never overwritten: the importer rejects a non-empty receiver.
 */
export async function initializeGoogleDriveAccountWorkspace(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  workspaceId: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountWorkspaceBootstrapResult> {
  const workspace = input.db.prepare(`
    SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_workspace_id'
  `).get() as { setting_value: string } | undefined
  if (!workspace || workspace.setting_value !== input.workspaceId) {
    throw new Error('The connected Google account workspace does not match this computer\'s saved workspace.')
  }
  const accessToken = await getGoogleDriveAutomaticAccessToken(
    input.db, input.safeStorage, input.platform, input.fetcher
  )
  const fetcher = input.fetcher ?? fetch
  const existing = await discoverGoogleDriveCloudSnapshot({
    accessToken, workspaceId: input.workspaceId, fetcher
  })
  if (existing) {
    const snapshot = await downloadGoogleDriveCloudSnapshot({
      accessToken, reference: existing, fetcher
    })
    const priorImport = input.db.prepare(`
      SELECT drive_file_id, source_device_id, source_last_sequence, content_sha256, file_sha256
      FROM sync_cloud_snapshot_imports
      WHERE workspace_id = ? AND snapshot_id = ?
    `).get(input.workspaceId, snapshot.snapshotId) as {
      drive_file_id: string; source_device_id: string; source_last_sequence: number
      content_sha256: string; file_sha256: string
    } | undefined
    if (priorImport) {
      if (priorImport.drive_file_id !== existing.fileId ||
          priorImport.source_device_id !== snapshot.sourceDeviceId ||
          priorImport.source_last_sequence !== snapshot.sourceLastSequence ||
          priorImport.content_sha256 !== snapshot.contentSha256 ||
          priorImport.file_sha256 !== existing.fileSha256) {
        throw new Error('The saved account snapshot import receipt does not match the current cloud snapshot. Restore is paused.')
      }
      return {
        status: 'restored',
        snapshotId: snapshot.snapshotId,
        sourceLastSequence: snapshot.sourceLastSequence,
        imported: {
          businessDays: snapshot.businessDays.length,
          transactions: snapshot.transactions.length,
          expenses: snapshot.expenses.length,
          payments: snapshot.payments.length,
          tombstones: snapshot.tombstones.length
        }
      }
    }
    const local = input.db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!local?.setting_value) throw new Error('Local synchronization identity is unavailable.')
    if (snapshot.sourceDeviceId === local.setting_value) {
      recordPublishedSnapshotBaseline(input.db, input.workspaceId, snapshot.snapshotId,
        snapshot.sourceDeviceId, snapshot.sourceLastSequence)
      return { status: 'published', snapshotId: snapshot.snapshotId, sourceLastSequence: snapshot.sourceLastSequence }
    }
    const imported = importSyncBootstrapSnapshot(input.db, snapshot, undefined, {
      workspaceId: input.workspaceId,
      driveFileId: existing.fileId,
      fileSha256: existing.fileSha256
    })
    return {
      status: 'restored',
      snapshotId: imported.snapshotId,
      sourceLastSequence: snapshot.sourceLastSequence,
      imported: {
        businessDays: imported.businessDays,
        transactions: imported.transactions,
        expenses: imported.expenses,
        payments: imported.payments,
        tombstones: imported.tombstones
      }
    }
  }

  if (!hasGoogleDriveBootstrapBusinessHistory(input.db)) {
    throw new Error('No initial cloud snapshot exists yet. Connect the computer containing the existing business records first; an empty computer will not create an empty master snapshot.')
  }
  const snapshot = createSyncBootstrapSnapshot(input.db)
  const published = await publishGoogleDriveCloudSnapshot({
    accessToken, workspaceId: input.workspaceId, snapshot, fetcher
  })
  recordPublishedSnapshotBaseline(input.db, input.workspaceId, published.snapshotId,
    snapshot.sourceDeviceId, snapshot.sourceLastSequence)
  return {
    status: 'published',
    snapshotId: published.snapshotId,
    sourceLastSequence: published.sourceLastSequence
  }
}
