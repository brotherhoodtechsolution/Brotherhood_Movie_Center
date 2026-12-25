import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { createSyncBootstrapSnapshot, importSyncBootstrapSnapshot } from './sync-bootstrap.ts'
import {
  discoverGoogleDriveCloudSnapshot,
  downloadGoogleDriveCloudSnapshot,
  publishGoogleDriveCloudSnapshot
} from './sync-google-drive-cloud-snapshot.ts'
import { getGoogleDriveAutomaticAccessToken } from './sync-google-drive-token-provider.ts'

export type GoogleDriveAccountWorkspaceBootstrapResult =
  | { status: 'published'; snapshotId: string; sourceLastSequence: number }
  | { status: 'restored'; snapshotId: string; sourceLastSequence: number; imported: {
      businessDays: number; transactions: number; expenses: number; payments: number; tombstones: number
    } }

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

  const snapshot = createSyncBootstrapSnapshot(input.db)
  const published = await publishGoogleDriveCloudSnapshot({
    accessToken, workspaceId: input.workspaceId, snapshot, fetcher
  })
  return {
    status: 'published',
    snapshotId: published.snapshotId,
    sourceLastSequence: published.sourceLastSequence
  }
}
