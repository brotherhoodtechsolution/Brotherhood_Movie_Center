import { registerSecureIpcHandler } from './ipc-security'
import { randomUUID } from 'node:crypto'
import { app, BrowserWindow, shell } from 'electron'
import { assertCanUpdateUser, assertRecoveryLoginAllowed, hashPassword, LoginAttemptLimiter, normalizeUsername, validatePassword, validateRole, verifyPassword } from './auth-security'
import { getDatabase } from './database/connection'
import type { SecureStorageAdapter } from './database/sync-device-key-storage'
import { authorizeGoogleDriveAccount } from './database/sync-google-drive-oauth-session'
import { assertGoogleAccountSubjectMatchesSaved } from './database/sync-google-drive-oauth'
import { createGoogleDriveAccountOwnerRecord, assertGoogleDriveAccountOwnerMatches } from './database/sync-google-drive-account-owner'
import { discoverGoogleDriveAccountOwner, publishGoogleDriveAccountOwner } from './database/sync-google-drive-account-owner-transport'
import { getGoogleDriveAutomaticAccessToken } from './database/sync-google-drive-token-provider'
import { assertGoogleDriveAutomaticWorkspaceMatchesSaved, discoverOrCreateGoogleDriveAutomaticWorkspace, type GoogleDriveAutomaticWorkspace } from './database/sync-google-drive-automatic-workspace'
import { initializeGoogleDriveAccountWorkspace, type GoogleDriveAdminRecoveryContext } from './database/sync-google-drive-account-workspace-bootstrap'
import { completeGoogleDriveAccountSetup } from './database/sync-google-drive-account-setup'
import { registerGoogleDriveAccountDevice } from './database/sync-google-drive-account-device-registration-service'
import { pauseGoogleDriveAccountSync, runGoogleDriveAccountSync } from './database/sync-google-drive-account-sync'
import { countPendingGoogleDriveSyncConflicts, listPendingGoogleDriveSyncConflicts } from './database/sync-google-drive-conflict-summary'
import { resolveGoogleDriveSyncConflictKeepLocal } from './database/sync-google-drive-conflict-resolution'
import { resumeGoogleDriveAutomaticWorkspace } from './database/sync-google-drive-account-resume'
import { recordNewLocalAccountUserChange, recordUpdatedLocalAccountUserChange } from './database/sync-account-user-change-outbox'
import { invalidateFreshStartSession } from './fresh-start-email-verification-state'

export type UserRole = 'admin' | 'manager' | 'cashier'

export interface AuthSession {
  id: number
  username: string
  role: UserRole
}

let currentSession: AuthSession | null = null
let currentSessionChallengeId: string | null = null
let sessionLocked = false

export function getCurrentAuthSessionChallengeId(): string {
  if (!currentSession || sessionLocked || !currentSessionChallengeId) {
    throw new Error('Sign in as an administrator before requesting a fresh-start verification code.')
  }
  return currentSessionChallengeId
}
let inactivityTimer: ReturnType<typeof setTimeout> | null = null
const AUTO_LOCK_MINUTES = [1, 5, 10, 15, 30] as const
const loginAttemptLimiter = new LoginAttemptLimiter()


function getAutoLockSettings(): { enabled: boolean; minutes: number } {
  const rows = getDatabase().prepare(`
    SELECT setting_key AS key, setting_value AS value FROM app_settings
    WHERE setting_key IN ('auto_lock_enabled', 'auto_lock_minutes')
  `).all() as { key: string; value: string }[]
  const settings = new Map(rows.map((row) => [row.key, row.value]))
  const minutes = Number(settings.get('auto_lock_minutes') || 5)
  return { enabled: settings.get('auto_lock_enabled') !== 'false', minutes: AUTO_LOCK_MINUTES.includes(minutes as (typeof AUTO_LOCK_MINUTES)[number]) ? minutes : 5 }
}

function clearInactivityTimer(): void {
  if (inactivityTimer) clearTimeout(inactivityTimer)
  inactivityTimer = null
}

function lockCurrentSession(): void {
  if (!currentSession || sessionLocked) return
  clearInactivityTimer()
  invalidateFreshStartSession(currentSessionChallengeId)
  sessionLocked = true
  getDatabase().prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'auto-lock', 'users', ?, 'Application locked after inactivity')").run(currentSession.id, currentSession.id)
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send('auth:locked')
  }
}

function resetInactivityTimer(): void {
  clearInactivityTimer()
  if (!currentSession || sessionLocked) return
  const settings = getAutoLockSettings()
  if (settings.enabled) inactivityTimer = setTimeout(lockCurrentSession, settings.minutes * 60 * 1000)
}
function refreshCurrentSession(): AuthSession | null {
  if (!currentSession) return null
  const account = getDatabase().prepare(`
    SELECT app_role AS role, is_active AS isActive
    FROM users WHERE id = ?
  `).get(currentSession.id) as { role: UserRole; isActive: number } | undefined

  if (!account || account.isActive !== 1) {
    clearInactivityTimer()
    invalidateFreshStartSession(currentSessionChallengeId)
    currentSession = null
    currentSessionChallengeId = null
    sessionLocked = false
    return null
  }

  currentSession = { ...currentSession, role: account.role }
  return currentSession
}

export function requireRole(...allowedRoles: UserRole[]): AuthSession {
  const session = refreshCurrentSession()
  if (!session) throw new Error('Your session has expired. Please sign in again.')
  if (sessionLocked) throw new Error('The application is locked. Unlock it to continue.')
  const recoveryPending = getDatabase().prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_admin_recovery_required'"
  ).get() as { setting_value: string } | undefined
  if (recoveryPending?.setting_value === 'true') {
    throw new Error('Complete administrator recovery before using the application.')
  }
  if (!allowedRoles.includes(session.role)) {
    throw new Error('You do not have permission to perform this action')
  }
  return session
}

function requireAdminForRecoverySetup(): AuthSession {
  const session = refreshCurrentSession()
  if (!session) throw new Error('Your session has expired. Please sign in again.')
  if (sessionLocked) throw new Error('The application is locked. Unlock it to continue.')
  if (session.role !== 'admin') throw new Error('Only an administrator can finish Google account setup.')
  return session
}

export function getCurrentSession(): AuthSession | null {
  return currentSession
}

export function registerAuthHandlers(options: { safeStorage: SecureStorageAdapter; storageDirectory: string; recoveryDirectory?: string }): void {
  const db = getDatabase()

  registerSecureIpcHandler('sync-google-drive:status', () => {
    requireAdminForRecoverySetup()
    const rows = db.prepare(`
      SELECT setting_key AS key, setting_value AS value FROM app_settings
      WHERE setting_key IN ('google_drive_refresh_token_encrypted', 'google_drive_sync_folder_id', 'google_drive_auto_refresh_token_encrypted', 'google_drive_auto_workspace_file_id', 'google_drive_auto_workspace_id', 'google_drive_auto_google_subject', 'google_drive_auto_sync_ready',
        'google_drive_auto_sync_state', 'google_drive_auto_last_success_at', 'google_drive_auto_last_error',
        'google_drive_auto_last_published_count', 'google_drive_auto_last_received_count',
        'google_drive_auto_last_conflict_count', 'google_drive_auto_last_waiting_count',
        'google_drive_auto_last_pending_receive_count', 'google_drive_auto_last_pending_publish_count',
        'google_drive_auto_checkpoint_verified_at', 'google_drive_auto_checkpoint_business_days',
        'google_drive_auto_checkpoint_transactions', 'google_drive_auto_checkpoint_expenses',
        'google_drive_auto_checkpoint_payments', 'google_drive_auto_checkpoint_tombstones')
    `).all() as { key: string; value: string }[]
    const settings = new Map(rows.map((row) => [row.key, row.value]))
    return {
      connected: Boolean(settings.get('google_drive_auto_refresh_token_encrypted')),
      folderConfigured: Boolean(settings.get('google_drive_sync_folder_id')),
      accountConnected: Boolean(settings.get('google_drive_auto_refresh_token_encrypted')),
      automaticWorkspaceConfigured: Boolean(settings.get('google_drive_auto_workspace_file_id') && settings.get('google_drive_auto_workspace_id') && settings.get('google_drive_auto_sync_ready') === 'true'),
      automaticSyncReady: settings.get('google_drive_auto_sync_ready') === 'true',
      workspaceId: settings.get('google_drive_auto_workspace_id') ?? null,
      syncState: settings.get('google_drive_auto_sync_state') ?? 'idle',
      lastSuccessfulSyncAt: settings.get('google_drive_auto_last_success_at') ?? null,
      lastSyncError: settings.get('google_drive_auto_last_error') ?? null,
      lastPublishedCount: Number(settings.get('google_drive_auto_last_published_count') ?? 0),
      lastReceivedCount: Number(settings.get('google_drive_auto_last_received_count') ?? 0),
      checkpointVerifiedAt: settings.get('google_drive_auto_checkpoint_verified_at') || null,
      checkpointRecordCounts: {
        businessDays: Number(settings.get('google_drive_auto_checkpoint_business_days') ?? 0),
        transactions: Number(settings.get('google_drive_auto_checkpoint_transactions') ?? 0),
        expenses: Number(settings.get('google_drive_auto_checkpoint_expenses') ?? 0),
        payments: Number(settings.get('google_drive_auto_checkpoint_payments') ?? 0),
        tombstones: Number(settings.get('google_drive_auto_checkpoint_tombstones') ?? 0)
      },
      conflictCount: Number(settings.get('google_drive_auto_last_conflict_count') ?? 0),
      waitingForSequence: Number(settings.get('google_drive_auto_last_waiting_count') ?? 0),
      pendingReceiveCount: Number(settings.get('google_drive_auto_last_pending_receive_count') ?? 0),
      pendingPublishCount: Number(settings.get('google_drive_auto_last_pending_publish_count') ?? 0),
      pendingConflictCount: countPendingGoogleDriveSyncConflicts(db),
      pendingConflicts: listPendingGoogleDriveSyncConflicts(db)
    }
  })

  registerSecureIpcHandler('sync-google-drive:connect-account', async (_event, raw: unknown) => {
    if (raw !== undefined && typeof raw !== 'boolean') throw new Error('Google account reconnect option is invalid.')
    const forceReauthorization = raw === true
    const actor = requireAdminForRecoverySetup()
    if (!await options.safeStorage.isAsyncEncryptionAvailable()) {
      throw new Error('OS-backed secure storage is unavailable. Google Drive credentials cannot be stored safely.')
    }
    if (process.platform === 'linux' &&
        !['gnome_libsecret', 'gnome_keyring', 'gnome_any', 'kwallet', 'kwallet5', 'kwallet6'].includes(options.safeStorage.getSelectedStorageBackend())) {
      throw new Error('The selected Linux secure-storage backend is not sufficiently protected.')
    }
    if (!['win32', 'darwin', 'linux'].includes(process.platform)) {
      throw new Error('This operating system does not have a supported secure-storage provider.')
    }
    const savedWorkspace = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_workspace_id'"
    ).get() as { setting_value: string } | undefined
    const savedGoogleSubject = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_google_subject'"
    ).get() as { setting_value: string } | undefined
    const savedRefreshToken = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_refresh_token_encrypted'"
    ).get() as { setting_value: string } | undefined
    const savedReady = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_ready'"
    ).get() as { setting_value: string } | undefined
    if ((savedRefreshToken?.setting_value || savedGoogleSubject?.setting_value) &&
        !savedWorkspace?.setting_value) {
      throw new Error('This computer has saved Google account credentials but no saved workspace identity. Automatic setup is paused rather than creating a replacement workspace.')
    }

    let workspace: GoogleDriveAutomaticWorkspace
    let googleSubject: string
    let accessToken: string
    let encryptedRefreshToken: Buffer | null = null
    if (!forceReauthorization && savedRefreshToken?.setting_value && savedWorkspace?.setting_value &&
        savedGoogleSubject?.setting_value && savedReady?.setting_value !== 'true') {
      // A previous connection saved the credentials but setup was interrupted.
      // Resume with that same account; never open OAuth or create a replacement workspace.
      workspace = await resumeGoogleDriveAutomaticWorkspace({
        db,
        safeStorage: options.safeStorage,
        workspaceId: savedWorkspace.setting_value,
        googleSubject: savedGoogleSubject.setting_value
      })
      googleSubject = savedGoogleSubject.setting_value
      accessToken = await getGoogleDriveAutomaticAccessToken(db, options.safeStorage)
    } else {
      const authorization = await authorizeGoogleDriveAccount((url) => shell.openExternal(url))
      if (typeof authorization.tokens.refreshToken !== 'string' || authorization.tokens.refreshToken.length < 1) {
        throw new Error('Google did not return a refresh token. Reconnect and approve the requested Google Drive access.')
      }
      googleSubject = authorization.googleSubject
      accessToken = authorization.tokens.accessToken
      assertGoogleAccountSubjectMatchesSaved(savedGoogleSubject?.setting_value, googleSubject)
      workspace = await discoverOrCreateGoogleDriveAutomaticWorkspace({
        accessToken: authorization.tokens.accessToken,
        ...(savedWorkspace?.setting_value ? { expectedWorkspaceId: savedWorkspace.setting_value } : {})
      })
      encryptedRefreshToken = await options.safeStorage.encryptStringAsync(authorization.tokens.refreshToken)
    }
    // Verify the Google account against the immutable workspace owner before
    // saving credentials or allowing checkpoint initialization on this device.
    const owner = await discoverGoogleDriveAccountOwner({
      accessToken, workspaceId: workspace.workspaceId
    })
    let verifiedOwnerUsername: string | null = owner?.record.administratorUsername ?? null
    if (owner) {
      assertGoogleDriveAccountOwnerMatches({
        record: owner.record, workspaceId: workspace.workspaceId, googleSubject
      })
    } else {
      const pendingClaimRows = db.prepare(`
        SELECT setting_key AS key, setting_value AS value FROM app_settings
        WHERE setting_key IN (
          'google_drive_auto_owner_claim_pending_workspace_id',
          'google_drive_auto_owner_claim_pending_google_subject',
          'google_drive_auto_owner_claim_pending_username'
        )
      `).all() as { key: string; value: string }[]
      const pendingClaim = new Map(pendingClaimRows.map(row => [row.key, row.value]))
      const resumesPendingClaim =
        pendingClaim.get('google_drive_auto_owner_claim_pending_workspace_id') === workspace.workspaceId &&
        pendingClaim.get('google_drive_auto_owner_claim_pending_google_subject') === googleSubject &&
        pendingClaim.get('google_drive_auto_owner_claim_pending_username') === actor.username
      const mayInitializeOwner = workspace.created === true || resumesPendingClaim ||
        (savedWorkspace?.setting_value === workspace.workspaceId && savedReady?.setting_value === 'true')
      if (!mayInitializeOwner) {
        throw new Error('This existing Brotherhood workspace has no verified Google owner record. Reconnect from the original initialized computer to establish ownership before adding another computer. No cloud or local business data was changed.')
      }
      // Persist a narrow, non-secret recovery marker before the Drive write.
      // If the app closes after creating the workspace but before publishing
      // its owner record, only this same local administrator and Google subject
      // may resume the interrupted first-owner claim.
      if (workspace.created === true || resumesPendingClaim) {
        const savePendingClaim = db.transaction(() => {
          const save = db.prepare(`
            INSERT INTO app_settings (setting_key, setting_value, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(setting_key) DO UPDATE SET
              setting_value = excluded.setting_value, updated_at = CURRENT_TIMESTAMP
          `)
          save.run('google_drive_auto_owner_claim_pending_workspace_id', workspace.workspaceId)
          save.run('google_drive_auto_owner_claim_pending_google_subject', googleSubject)
          save.run('google_drive_auto_owner_claim_pending_username', actor.username)
        })
        savePendingClaim()
      }
      const ownerRecord = createGoogleDriveAccountOwnerRecord({
        workspaceId: workspace.workspaceId, googleSubject,
        administratorUsername: actor.username, createdAt: new Date().toISOString()
      })
      await publishGoogleDriveAccountOwner({ accessToken, record: ownerRecord })
      verifiedOwnerUsername = ownerRecord.administratorUsername
    }
    db.prepare(`
      DELETE FROM app_settings
      WHERE setting_key IN (
        'google_drive_auto_owner_claim_pending_workspace_id',
        'google_drive_auto_owner_claim_pending_google_subject',
        'google_drive_auto_owner_claim_pending_username'
      )
    `).run()

    const currentActor = requireAdminForRecoverySetup()
    if (currentActor.id !== actor.id) throw new Error('The administrator session changed during Google authorization. Please try again.')
    assertGoogleDriveAutomaticWorkspaceMatchesSaved(savedWorkspace?.setting_value, workspace.workspaceId)
    const resumeSync = await pauseGoogleDriveAccountSync(db)
    try {
    // Recheck after acquiring the sync gate: another overlapping account
    // connection may have completed while this request was authorizing Google.
    const latestSettings = db.prepare(`
      SELECT setting_key AS key, setting_value AS value FROM app_settings
      WHERE setting_key IN (
        'google_drive_auto_workspace_id',
        'google_drive_auto_google_subject',
        'google_drive_auto_refresh_token_encrypted',
        'google_drive_auto_sync_ready'
      )
    `).all() as { key: string; value: string }[]
    const latest = new Map(latestSettings.map(item => [item.key, item.value]))
    // Account settings may have been disconnected or changed while OAuth/token
    // verification was in flight. Never resurrect or overwrite a newer connection.
    if (latest.get('google_drive_auto_workspace_id') !== savedWorkspace?.setting_value ||
        latest.get('google_drive_auto_google_subject') !== savedGoogleSubject?.setting_value ||
        latest.get('google_drive_auto_refresh_token_encrypted') !== savedRefreshToken?.setting_value ||
        latest.get('google_drive_auto_sync_ready') !== savedReady?.setting_value) {
      throw new Error('Google account settings changed while connection setup was in progress. Refresh the status and try again.')
    }
    assertGoogleDriveAutomaticWorkspaceMatchesSaved(savedWorkspace?.setting_value, workspace.workspaceId)
    assertGoogleAccountSubjectMatchesSaved(savedGoogleSubject?.setting_value, googleSubject)
    const finalActor = requireAdminForRecoverySetup()
    if (finalActor.id !== actor.id) throw new Error('The administrator session changed before Google account settings could be saved. Please try again.')
    try {
      const save = db.transaction(() => {
        const settings: [string, string][] = [
          ...(encryptedRefreshToken
            ? [['google_drive_auto_refresh_token_encrypted', encryptedRefreshToken.toString('base64')] as [string, string]]
            : []),
          ['google_drive_auto_workspace_file_id', workspace.fileId],
          ['google_drive_auto_workspace_id', workspace.workspaceId],
          ['google_drive_auto_google_subject', googleSubject],
          ['google_drive_auto_sync_ready', 'false']
        ]
        for (const [key, value] of settings) {
          db.prepare(`
            INSERT INTO app_settings (setting_key, setting_value, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(setting_key) DO UPDATE SET
              setting_value = excluded.setting_value,
              updated_at = CURRENT_TIMESTAMP
          `).run(key, value)
        }
        db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'connect-account', 'google-drive-sync', 'Administrator connected a Google account to the automatic cloud workspace')").run(actor.id)
      })
      save()
    } finally {
      encryptedRefreshToken?.fill(0)
    }
    const { initialSync, deviceRegistration } = await completeGoogleDriveAccountSetup({
      db,
      workspaceId: workspace.workspaceId,
      initializeWorkspace: async () => {
        const result = await initializeGoogleDriveAccountWorkspace({
          db,
          safeStorage: options.safeStorage,
          workspaceId: workspace.workspaceId,
          ...(verifiedOwnerUsername ? {
            recovery: {
              temporaryAdminId: actor.id,
              temporaryAdminUsername: actor.username,
              originalAdminUsername: verifiedOwnerUsername
            } satisfies GoogleDriveAdminRecoveryContext
          } : {})
        })
        return result
      },
      registerDevice: () => registerGoogleDriveAccountDevice({
        db,
        safeStorage: options.safeStorage,
        storageDirectory: options.storageDirectory,
        ...(options.recoveryDirectory ? { recoveryDirectory: options.recoveryDirectory } : {}),
        workspaceId: workspace.workspaceId
      })
    })
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'register-account-device', 'google-drive-sync', ?)").run(
      actor.id, 'Registered this computer in the account workspace as ' + deviceRegistration.registration.deviceName
    )
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'initialize-account-sync', 'google-drive-sync', ?)")
      .run(actor.id, initialSync.status === 'published'
        ? 'Published the initial account workspace snapshot'
        : initialSync.status === 'restored'
          ? 'Restored the initial account workspace snapshot'
          : 'Preserved existing local data; account workspace was already initialized')

    // Release the account-change gate before starting the first incremental
    // cycle. The scheduler may race this call, but the shared coordinator
    // guarantees both entry points join the same single-flight operation.
    resumeSync()
    try {
      await runGoogleDriveAccountSync({
        db,
        safeStorage: options.safeStorage,
        storageDirectory: options.storageDirectory,
        ...(options.recoveryDirectory ? { recoveryDirectory: options.recoveryDirectory } : {}),
        workspaceId: workspace.workspaceId
      })
    } catch {
      // The shared coordinator persists the error state. Keep the account
      // connection successful; the background scheduler will retry.
    }
    return { success: true, connected: true, workspaceId: workspace.workspaceId, initialSync }
    } finally {
      encryptedRefreshToken?.fill(0)
      resumeSync()
      const recoveryPending = db.prepare(
        "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_admin_recovery_required'"
      ).get() as { setting_value: string } | undefined
      if (recoveryPending?.setting_value === 'true') {
        const recoveryUsername = db.prepare(
          "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_admin_recovery_original_username'"
        ).get() as { setting_value: string } | undefined
        for (const window of BrowserWindow.getAllWindows()) {
          if (!window.isDestroyed()) window.webContents.send('auth:admin-recovery-required', recoveryUsername?.setting_value ?? '')
        }
      }
    }
  })

  registerSecureIpcHandler('sync-google-drive:resolve-conflict-keep-local', (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as { conflictId?: unknown }
    if (typeof data?.conflictId !== 'string' || data.conflictId.length < 1 || data.conflictId.length > 128) {
      throw new Error('A valid synchronization conflict identity is required.')
    }
    const workspace = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_workspace_id'"
    ).get() as { setting_value: string } | undefined
    if (!workspace?.setting_value) {
      throw new Error('Connect the Google account before resolving account synchronization conflicts.')
    }
    return resolveGoogleDriveSyncConflictKeepLocal(db, {
      conflictId: data.conflictId,
      actorUserId: actor.id,
      workspaceId: workspace.setting_value
    })
  })

  registerSecureIpcHandler('sync-google-drive:run', async () => {
    const actor = requireRole('admin')
    const automatic = db.prepare(`
      SELECT setting_key AS key, setting_value AS value FROM app_settings
      WHERE setting_key IN ('google_drive_auto_refresh_token_encrypted', 'google_drive_auto_workspace_id', 'google_drive_auto_sync_ready')
    `).all() as { key: string; value: string }[]
    const settings = new Map(automatic.map((item) => [item.key, item.value]))
    const encryptedToken = settings.get('google_drive_auto_refresh_token_encrypted')
    const workspaceId = settings.get('google_drive_auto_workspace_id')
    if (!encryptedToken || !workspaceId) {
      throw new Error('Connect the Google account to enable automatic cloud synchronization.')
    }
    if (settings.get('google_drive_auto_sync_ready') !== 'true') {
      throw new Error('Automatic Google account setup is not complete on this computer. Reconnect the Google account to finish safely.')
    }
    const summary = await runGoogleDriveAccountSync({
      db,
      safeStorage: options.safeStorage,
      storageDirectory: options.storageDirectory,
      ...(options.recoveryDirectory ? { recoveryDirectory: options.recoveryDirectory } : {}),
      workspaceId
    })
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'cloud-sync-cycle', 'sync', ?)")
      .run(actor.id, JSON.stringify(summary))
    return summary
  })

  registerSecureIpcHandler('sync-google-drive:disconnect', async () => {
    const actor = requireRole('admin')
    const resumeSync = await pauseGoogleDriveAccountSync(db)
    try {
    const currentActor = requireRole('admin')
    if (currentActor.id !== actor.id) throw new Error('The administrator session changed before Google account settings could be removed. Please try again.')
    const remove = db.transaction(() => {
      db.prepare("DELETE FROM app_settings WHERE setting_key IN ('google_drive_refresh_token_encrypted', 'google_drive_sync_folder_id', 'google_drive_auto_refresh_token_encrypted', 'google_drive_auto_workspace_file_id', 'google_drive_auto_workspace_id', 'google_drive_auto_google_subject', 'google_drive_auto_sync_ready', 'google_drive_auto_sync_state', 'google_drive_auto_last_success_at', 'google_drive_auto_last_error', 'google_drive_auto_last_published_count', 'google_drive_auto_last_received_count', 'google_drive_auto_last_pending_receive_count', 'google_drive_auto_last_pending_publish_count', 'google_drive_auto_last_conflict_count', 'google_drive_auto_last_waiting_count', 'google_drive_auto_last_acknowledgement_count', 'google_drive_auto_checkpoint_verified_at', 'google_drive_auto_checkpoint_business_days', 'google_drive_auto_checkpoint_transactions', 'google_drive_auto_checkpoint_expenses', 'google_drive_auto_checkpoint_payments', 'google_drive_auto_checkpoint_tombstones', 'google_drive_auto_last_verified_acknowledgement_count', 'google_drive_auto_last_retirement_acknowledgement_count', 'google_drive_auto_retry_failure_count', 'google_drive_auto_retry_after')").run()
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'disconnect', 'google-drive-sync', 'Administrator disconnected Google Drive sync')").run(actor.id)
    })
    remove()
    return { success: true, connected: false }
    } finally {
      resumeSync()
    }
  })

  registerSecureIpcHandler('auth:get-status', () => {
    const result = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }
    const session = refreshCurrentSession()
    const recovery = db.prepare(`
      SELECT setting_value AS value FROM app_settings
      WHERE setting_key = 'google_drive_auto_admin_recovery_required'
    `).get() as { value: string } | undefined
    const recoveryUser = db.prepare(`
      SELECT setting_value AS value FROM app_settings
      WHERE setting_key = 'google_drive_auto_admin_recovery_original_username'
    `).get() as { value: string } | undefined
    const recoveryLogin = db.prepare(`
      SELECT setting_value AS value FROM app_settings
      WHERE setting_key = 'google_drive_auto_admin_recovery_temporary_username'
    `).get() as { value: string } | undefined
    return {
      setupRequired: result.count === 0,
      session,
      locked: Boolean(session && sessionLocked),
      adminRecoveryRequired: recovery?.value === 'true',
      adminRecoveryUsername: recovery?.value === 'true' ? recoveryUser?.value ?? null : null,
      adminRecoveryLoginUsername: recovery?.value === 'true' ? recoveryLogin?.value ?? null : null
    }
  })

  registerSecureIpcHandler('auth:complete-admin-recovery', (_event, raw: unknown) => {
    const data = raw as Record<string, unknown>
    if (!currentSession || sessionLocked) throw new Error('Sign in with the temporary local administrator account before recovery.')
    const password = validatePassword(data?.password)
    const markerRows = db.prepare(`
      SELECT setting_key AS key, setting_value AS value FROM app_settings
      WHERE setting_key IN (
        'google_drive_auto_admin_recovery_required',
        'google_drive_auto_admin_recovery_workspace_id',
        'google_drive_auto_admin_recovery_user_id',
        'google_drive_auto_admin_recovery_temporary_username',
        'google_drive_auto_admin_recovery_original_username'
      )
    `).all() as { key: string; value: string }[]
    const marker = new Map(markerRows.map(row => [row.key, row.value]))
    const userId = Number(marker.get('google_drive_auto_admin_recovery_user_id'))
    const temporaryUsername = marker.get('google_drive_auto_admin_recovery_temporary_username')
    const originalUsername = normalizeUsername(marker.get('google_drive_auto_admin_recovery_original_username'))
    const workspaceId = marker.get('google_drive_auto_admin_recovery_workspace_id')
    if (marker.get('google_drive_auto_admin_recovery_required') !== 'true' ||
        !Number.isSafeInteger(userId) || userId !== currentSession.id ||
        !temporaryUsername || temporaryUsername !== currentSession.username ||
        !workspaceId || workspaceId.length < 1) {
      throw new Error('The pending administrator recovery does not match this signed-in account and workspace.')
    }
    const save = db.transaction(() => {
      const account = db.prepare(`
        SELECT id, app_role AS role, is_active AS isActive
        FROM users WHERE id = ? AND username = ? COLLATE NOCASE
      `).get(userId, temporaryUsername) as { id: number; role: UserRole; isActive: number } | undefined
      if (!account || account.role !== 'admin' || account.isActive !== 1) {
        throw new Error('The temporary administrator account is no longer active. Recovery was not completed.')
      }
      const conflict = db.prepare(
        'SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id <> ? LIMIT 1'
      ).get(originalUsername, userId)
      if (conflict) throw new Error('The original administrator username is already used by another local account. No account was changed.')
      const currentWorkspace = db.prepare(
        "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_workspace_id'"
      ).get() as { setting_value: string } | undefined
      if (currentWorkspace?.setting_value !== workspaceId) {
        throw new Error('The connected Google Drive workspace changed. Administrator recovery was stopped safely.')
      }
      db.prepare(`
        UPDATE users SET username = ?, password_hash = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(originalUsername, hashPassword(password), userId)
      recordUpdatedLocalAccountUserChange(db, userId, userId, 'admin-recovery')
      db.prepare(`
        INSERT INTO audit_logs(user_id, action, entity, entity_id, details)
        VALUES (?, 'admin-recovery', 'users', ?, 'Restored the original local administrator username and established a new device password')
      `).run(userId, userId)
      db.prepare(`
        DELETE FROM app_settings WHERE setting_key IN (
          'google_drive_auto_admin_recovery_required',
          'google_drive_auto_admin_recovery_workspace_id',
          'google_drive_auto_admin_recovery_user_id',
          'google_drive_auto_admin_recovery_temporary_username',
          'google_drive_auto_admin_recovery_original_username'
        )
      `).run()
      db.prepare(`
        INSERT INTO app_settings (setting_key, setting_value)
        VALUES ('google_drive_auto_admin_account_link_pending', 'true')
        ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value
      `).run()
      db.prepare("DELETE FROM app_settings WHERE setting_key = 'google_drive_auto_admin_account_link_complete'").run()
    })
    save()
    currentSession = { id: userId, username: originalUsername, role: 'admin' }
    currentSessionChallengeId = randomUUID()
    loginAttemptLimiter.reset(originalUsername)
    clearInactivityTimer()
    resetInactivityTimer()
    setTimeout(() => {
      app.relaunch()
      app.exit(0)
    }, 250)
    return { success: true, restarting: true }
  })

  registerSecureIpcHandler('auth:setup-admin', (_event, raw: unknown) => {
    const data = raw as Record<string, unknown>
    const count = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }
    if (count.count !== 0) throw new Error('Administrator setup has already been completed')
    const username = normalizeUsername(data?.username)
    const password = validatePassword(data?.password)
    const userId = db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO users (username, password_hash, role, app_role, is_active)
        VALUES (?, ?, 'admin', 'admin', 1)
      `).run(username, hashPassword(password))
      const createdId = Number(result.lastInsertRowid)
      recordNewLocalAccountUserChange(db, createdId, createdId, 'snapshot')
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'setup', 'users', ?, 'Initial administrator account created')").run(createdId, createdId)
      return createdId
    })()
    currentSession = { id: userId, username, role: 'admin' }
    currentSessionChallengeId = randomUUID()
    sessionLocked = false
    resetInactivityTimer()
    return { success: true, session: currentSession }
  })

  registerSecureIpcHandler('auth:activity', () => {
    const session = refreshCurrentSession()
    if (session && !sessionLocked) resetInactivityTimer()
    return { success: true, locked: Boolean(session && sessionLocked) }
  })

  registerSecureIpcHandler('auth:unlock', (_event, raw: unknown) => {
    const session = refreshCurrentSession()
    if (!session) throw new Error('Your session has expired. Please sign in again.')
    loginAttemptLimiter.assertAllowed(session.username)
    const data = raw as Record<string, unknown>
    const password = validatePassword(data?.password)
    const account = db.prepare('SELECT password_hash AS passwordHash FROM users WHERE id = ?').get(session.id) as { passwordHash: string } | undefined
    if (!account || !verifyPassword(password, account.passwordHash)) {
      loginAttemptLimiter.recordFailure(session.username)
      throw new Error('Incorrect password. Please try again.')
    }
    loginAttemptLimiter.reset(session.username)
    sessionLocked = false
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'unlock', 'users', ?, 'User unlocked the application')").run(session.id, session.id)
    resetInactivityTimer()
    return { success: true }
  })

  registerSecureIpcHandler('auth:get-lock-settings', () => {
    requireRole('admin')
    return getAutoLockSettings()
  })

  registerSecureIpcHandler('auth:save-lock-settings', (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    if (typeof data?.enabled !== 'boolean') throw new Error('Choose whether automatic locking is enabled')
    const minutes = Number(data?.minutes)
    if (!AUTO_LOCK_MINUTES.includes(minutes as (typeof AUTO_LOCK_MINUTES)[number])) throw new Error('Choose a valid inactivity period')
    const save = db.prepare(`
      INSERT INTO app_settings (setting_key, setting_value, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value, updated_at = CURRENT_TIMESTAMP
    `)
    save.run('auto_lock_enabled', String(data.enabled))
    save.run('auto_lock_minutes', String(minutes))
    const details = 'Automatic lock ' + (data.enabled ? 'enabled' : 'disabled') + '; timeout: ' + minutes + ' minutes'
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'security-settings', 'app_settings', NULL, ?)").run(actor.id, details)
    resetInactivityTimer()
    return { success: true, enabled: data.enabled, minutes }
  })

  registerSecureIpcHandler('auth:login', (_event, raw: unknown) => {
    const data = raw as Record<string, unknown>
    const username = normalizeUsername(data?.username)
    const pendingRecovery = db.prepare(`
      SELECT setting_value AS username FROM app_settings
      WHERE setting_key = 'google_drive_auto_admin_recovery_temporary_username'
    `).get() as { username: string } | undefined
    const recoveryRequired = db.prepare(`
      SELECT setting_value AS value FROM app_settings
      WHERE setting_key = 'google_drive_auto_admin_recovery_required'
    `).get() as { value: string } | undefined
    assertRecoveryLoginAllowed(username, recoveryRequired?.value === 'true', pendingRecovery?.username)
    loginAttemptLimiter.assertAllowed(username)
    const password = validatePassword(data?.password)
    const user = db.prepare(`
      SELECT id, username, password_hash AS passwordHash, app_role AS role, is_active AS isActive
      FROM users WHERE username = ?
    `).get(username) as {
      id: number; username: string; passwordHash: string; role: UserRole; isActive: number
    } | undefined

    if (!user || user.isActive !== 1 || !verifyPassword(password, user.passwordHash)) {
      loginAttemptLimiter.recordFailure(username)
      throw new Error('Incorrect username or password, or this account is disabled')
    }

    loginAttemptLimiter.reset(username)
    currentSession = { id: user.id, username: user.username, role: user.role }
    currentSessionChallengeId = randomUUID()
    sessionLocked = false
    resetInactivityTimer()
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id) VALUES (?, 'login', 'users', ?)").run(user.id, user.id)
    return { success: true, session: currentSession }
  })


  registerSecureIpcHandler('users:list', () => {
    requireRole('admin')
    return db.prepare(`
      SELECT id, username, app_role AS role, is_active AS isActive, created_at AS createdAt
      FROM users ORDER BY username COLLATE NOCASE
    `).all()
  })

  registerSecureIpcHandler('users:create', (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    const username = normalizeUsername(data?.username)
    const password = validatePassword(data?.password)
    const role = validateRole(data?.role)
    db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO users (username, password_hash, role, app_role, is_active)
        VALUES (?, ?, ?, ?, 1)
      `).run(username, hashPassword(password), role === 'admin' ? 'admin' : 'staff', role)
      const userId = Number(result.lastInsertRowid)
      recordNewLocalAccountUserChange(db, userId, actor.id, 'create')
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'create', 'users', ?, ?)")
        .run(actor.id, userId, `Created ${role} account: ${username}`)
    })()
    return { success: true }
  })

  registerSecureIpcHandler('users:update', (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    const id = Number(data?.id)
    const role = validateRole(data?.role)
    const isActive = data?.isActive === true
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Select a valid user')
    const target = db.prepare('SELECT id, app_role AS role, is_active AS isActive FROM users WHERE id = ?')
      .get(id) as { id: number; role: UserRole; isActive: number } | undefined
    if (!target) throw new Error('User account was not found')
    const activeAdmins = target.role === 'admin' && (role !== 'admin' || !isActive)
      ? (db.prepare("SELECT COUNT(*) AS count FROM users WHERE app_role = 'admin' AND is_active = 1").get() as { count: number }).count
      : 0
    assertCanUpdateUser({
      actorId: actor.id, targetId: id, targetRole: target.role,
      newRole: role, isActive, activeAdminCount: activeAdmins
    })
    db.transaction(() => {
      db.prepare(`
        UPDATE users SET app_role = ?, role = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(role, role === 'admin' ? 'admin' : 'staff', isActive ? 1 : 0, id)
      recordUpdatedLocalAccountUserChange(db, id, actor.id, 'update')
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'update', 'users', ?, ?)")
        .run(actor.id, id, `Updated account role to ${role}; active: ${isActive}`)
    })()
    return { success: true }
  })

  registerSecureIpcHandler('users:reset-password', (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    const id = Number(data?.id)
    const password = validatePassword(data?.password)
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Select a valid user')
    db.transaction(() => {
      const result = db.prepare('UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(hashPassword(password), id)
      if (result.changes !== 1) throw new Error('User account was not found')
      recordUpdatedLocalAccountUserChange(db, id, actor.id, 'password-reset')
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'password-reset', 'users', ?, 'Administrator reset account password')")
        .run(actor.id, id)
    })()
    return { success: true }
  })

    registerSecureIpcHandler('auth:update-username', (_event, raw: unknown) => {
    const session = requireRole('admin')
    const data = raw as Record<string, unknown>
    const username = normalizeUsername(data?.username)
    const currentPassword = validatePassword(data?.currentPassword)
    const account = db.prepare('SELECT password_hash AS passwordHash FROM users WHERE id = ?')
      .get(session.id) as { passwordHash: string } | undefined
    if (!account || !verifyPassword(currentPassword, account.passwordHash)) {
      throw new Error('Your current password is incorrect')
    }
    const duplicate = db.prepare('SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id <> ?')
      .get(username, session.id)
    if (duplicate) throw new Error('That username is already in use')
    db.transaction(() => {
      db.prepare('UPDATE users SET username = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(username, session.id)
      recordUpdatedLocalAccountUserChange(db, session.id, session.id, 'username')
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'username-change', 'users', ?, ?)")
        .run(session.id, session.id, 'Administrator changed their username')
    })()
    const updatedSession = { ...session, username }
    currentSession = updatedSession
    return { success: true, session: updatedSession }
  })

    registerSecureIpcHandler('auth:change-password', (_event, raw: unknown) => {
    const session = requireRole('admin', 'manager', 'cashier')
    const data = raw as Record<string, unknown>
    const currentPassword = validatePassword(data?.currentPassword)
    const newPassword = validatePassword(data?.newPassword)
    if (currentPassword === newPassword) throw new Error('Your new password must be different from your current password')
    const account = db.prepare('SELECT password_hash AS passwordHash FROM users WHERE id = ?').get(session.id) as { passwordHash: string } | undefined
    if (!account || !verifyPassword(currentPassword, account.passwordHash)) throw new Error('Your current password is incorrect')
    db.transaction(() => {
      db.prepare('UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(hashPassword(newPassword), session.id)
      recordUpdatedLocalAccountUserChange(db, session.id, session.id, 'password')
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'password-change', 'users', ?, 'User changed their own password')").run(session.id, session.id)
    })()
    return { success: true }
  })

registerSecureIpcHandler('auth:logout', () => {
    clearInactivityTimer()
    invalidateFreshStartSession(currentSessionChallengeId)
    sessionLocked = false
    if (currentSession) {
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id) VALUES (?, 'logout', 'users', ?)").run(currentSession.id, currentSession.id)
    }
    currentSession = null
    currentSessionChallengeId = null
    return { success: true }
  })
}