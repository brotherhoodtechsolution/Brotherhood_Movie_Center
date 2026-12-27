import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import {
  resumeGoogleDriveAutomaticWorkspace,
} from './sync-google-drive-account-resume.ts'
import { initializeGoogleDriveAccountWorkspace } from './sync-google-drive-account-workspace-bootstrap.ts'
import { completeGoogleDriveAccountSetup } from './sync-google-drive-account-setup.ts'
import { registerGoogleDriveAccountDevice } from './sync-google-drive-account-device-registration-service.ts'
import type { GoogleDriveAutomaticWorkspace } from './sync-google-drive-automatic-workspace.ts'

export interface ResumeGoogleDriveStartupSetupDependencies {
  resumeWorkspace: typeof resumeGoogleDriveAutomaticWorkspace
  initializeWorkspace: typeof initializeGoogleDriveAccountWorkspace
  registerDevice: typeof registerGoogleDriveAccountDevice
  completeSetup: typeof completeGoogleDriveAccountSetup
}

export type ResumeGoogleDriveStartupSetupResult =
  | { status: 'already-ready' }
  | { status: 'skipped'; reason: 'credentials-incomplete' }
  | { status: 'resumed'; workspaceId: string }

/**
 * Recovers an interrupted account connection during application startup.
 * It only uses the exact saved Google subject and workspace; it never starts
 * OAuth, creates a replacement workspace, or changes existing business data.
 */
export async function resumeGoogleDriveAccountSetupAtStartup(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  recoveryDirectory?: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
  dependencies?: Partial<ResumeGoogleDriveStartupSetupDependencies>
}): Promise<ResumeGoogleDriveStartupSetupResult> {
  const rows = input.db.prepare(`
    SELECT setting_key AS key, setting_value AS value FROM app_settings
    WHERE setting_key IN (
      'google_drive_auto_refresh_token_encrypted',
      'google_drive_auto_workspace_file_id',
      'google_drive_auto_workspace_id',
      'google_drive_auto_google_subject',
      'google_drive_auto_sync_ready'
    )
  `).all() as { key: string; value: string }[]
  const settings = new Map(rows.map(row => [row.key, row.value]))
  if (settings.get('google_drive_auto_sync_ready') === 'true') {
    return { status: 'already-ready' }
  }

  const workspaceId = settings.get('google_drive_auto_workspace_id')
  const workspaceFileId = settings.get('google_drive_auto_workspace_file_id')
  const googleSubject = settings.get('google_drive_auto_google_subject')
  const encryptedToken = settings.get('google_drive_auto_refresh_token_encrypted')
  if (!workspaceId || !workspaceFileId || !googleSubject || !encryptedToken) {
    return { status: 'skipped', reason: 'credentials-incomplete' }
  }

  const resumeWorkspace = input.dependencies?.resumeWorkspace ?? resumeGoogleDriveAutomaticWorkspace
  const workspace: GoogleDriveAutomaticWorkspace = await resumeWorkspace({
    db: input.db,
    safeStorage: input.safeStorage,
    workspaceId,
    googleSubject,
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.fetcher ? { fetcher: input.fetcher } : {})
  })
  if (workspace.workspaceId !== workspaceId || workspace.fileId !== workspaceFileId) {
    throw new Error('The saved Google Drive workspace identity changed. Automatic setup is paused to protect this computer\'s existing data.')
  }

  const completeSetup = input.dependencies?.completeSetup ?? completeGoogleDriveAccountSetup
  await completeSetup({
    db: input.db,
    workspaceId,
    initializeWorkspace: () => (input.dependencies?.initializeWorkspace ?? initializeGoogleDriveAccountWorkspace)({
      db: input.db,
      safeStorage: input.safeStorage,
      workspaceId,
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.fetcher ? { fetcher: input.fetcher } : {})
    }),
    registerDevice: () => (input.dependencies?.registerDevice ?? registerGoogleDriveAccountDevice)({
      db: input.db,
      safeStorage: input.safeStorage,
      storageDirectory: input.storageDirectory,
      ...(input.recoveryDirectory ? { recoveryDirectory: input.recoveryDirectory } : {}),
      workspaceId,
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.fetcher ? { fetcher: input.fetcher } : {})
    })
  })
  return { status: 'resumed', workspaceId }
}
