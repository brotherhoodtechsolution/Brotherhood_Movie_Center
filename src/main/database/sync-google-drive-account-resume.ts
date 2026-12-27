import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { fetchGoogleAccountSubject, assertGoogleAccountSubjectMatchesSaved } from './sync-google-drive-oauth.ts'
import { discoverOrCreateGoogleDriveAutomaticWorkspace, type GoogleDriveAutomaticWorkspace } from './sync-google-drive-automatic-workspace.ts'
import { getGoogleDriveAutomaticAccessToken } from './sync-google-drive-token-provider.ts'

export interface ResumeGoogleDriveAutomaticWorkspaceDependencies {
  getAccessToken: (db: Database.Database, safeStorage: SecureStorageAdapter, platform: NodeJS.Platform, fetcher: typeof fetch) => Promise<string>
  fetchAccountSubject: (accessToken: string, fetcher: typeof fetch) => Promise<string>
  discoverWorkspace: (input: { accessToken: string; expectedWorkspaceId: string; fetcher: typeof fetch }) => Promise<GoogleDriveAutomaticWorkspace>
}

/**
 * Resumes an interrupted setup using the already-saved Google account.
 * It never creates a replacement workspace: the saved Google subject and
 * workspace identity must both be re-verified before setup can continue.
 */
export async function resumeGoogleDriveAutomaticWorkspace(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  workspaceId: string
  googleSubject: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
  dependencies?: Partial<ResumeGoogleDriveAutomaticWorkspaceDependencies>
}): Promise<GoogleDriveAutomaticWorkspace> {
  if (typeof input.workspaceId !== 'string' || input.workspaceId.length < 1 ||
      typeof input.googleSubject !== 'string' || input.googleSubject.length < 1) {
    throw new Error('The saved Google account and workspace identity are incomplete. Reconnect the Google account to continue.')
  }
  const platform = input.platform ?? process.platform
  const fetcher = input.fetcher ?? fetch
  const dependencies = input.dependencies
  const accessToken = await (dependencies?.getAccessToken ?? getGoogleDriveAutomaticAccessToken)(
    input.db, input.safeStorage, platform, fetcher
  )
  const verifiedSubject = await (dependencies?.fetchAccountSubject ?? fetchGoogleAccountSubject)(
    accessToken, fetcher
  )
  assertGoogleAccountSubjectMatchesSaved(input.googleSubject, verifiedSubject)
  const workspace = await (dependencies?.discoverWorkspace ?? discoverOrCreateGoogleDriveAutomaticWorkspace)({
    accessToken,
    expectedWorkspaceId: input.workspaceId,
    fetcher
  })
  if (workspace.workspaceId !== input.workspaceId) {
    throw new Error('The verified Google Drive workspace does not match this computer\'s saved workspace. Automatic setup is paused.')
  }
  return workspace
}
