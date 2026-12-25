import { registerSecureIpcHandler } from './ipc-security'
import { BrowserWindow, shell } from 'electron'
import { assertCanUpdateUser, hashPassword, LoginAttemptLimiter, normalizeUsername, validatePassword, validateRole, verifyPassword } from './auth-security'
import { getDatabase } from './database/connection'
import { approvePairedDevice } from './database/sync-pairing-approval'
import { revokeDevice } from './database/sync-device-credentials'
import type { SecureStorageAdapter } from './database/sync-device-key-storage'
import { SyncPairingSessionManager } from './database/sync-pairing-session'
import { LanKeyExchangeSessionManager } from './database/sync-lan-key-exchange-session'
import { createDatabaseLanHttpsServerOptions } from './database/sync-lan-https-server-adapter'
import { startLanMutualTlsServer } from './database/sync-lan-https-server'
import { createLanListenerController } from './database/sync-lan-listener-controller'
import { persistLanListenerEndpointSettings, readLanListenerEndpointSettings } from './database/sync-lan-listener-settings'
import { listLanPeerEndpoints, saveLanPeerEndpoint } from './database/sync-lan-peer-endpoints'
import { deliverNextLanSyncChange } from './database/sync-lan-https-client'
import { createLanDeliveryCoordinator } from './database/sync-lan-delivery-coordinator'
import { authorizeGoogleDriveAccount, authorizeGoogleDriveFolder } from './database/sync-google-drive-oauth-session'
import { discoverOrCreateGoogleDriveAutomaticWorkspace } from './database/sync-google-drive-automatic-workspace'
import { initializeGoogleDriveAccountWorkspace } from './database/sync-google-drive-account-workspace-bootstrap'
import { getGoogleDriveAutomaticAccessToken } from './database/sync-google-drive-token-provider'
import { publishNextGoogleDriveCloudChange } from './database/sync-google-drive-cloud-outbox'
import { receiveGoogleDriveAccountCloudChanges } from './database/sync-google-drive-account-cloud-receiver'
import { verifyGoogleDriveSyncFolder } from './database/sync-google-drive-api'
import { deliverNextGoogleDriveSyncChange } from './database/sync-google-drive-delivery'
import type { GoogleDriveDeliveryResult } from './database/sync-google-drive-delivery'
import { createAndUploadGoogleDriveBootstrapPackage } from './database/sync-google-drive-bootstrap-source'
import { importNextGoogleDriveBootstrapPackage } from './database/sync-google-drive-bootstrap-receiver'
import {
  advanceGoogleDriveBootstrapReceiverFinalization,
  advanceGoogleDriveBootstrapSourceFinalization,
  confirmGoogleDriveBootstrapImportReview
} from './database/sync-google-drive-bootstrap-finalization'

export type UserRole = 'admin' | 'manager' | 'cashier'

export interface AuthSession {
  id: number
  username: string
  role: UserRole
}

let currentSession: AuthSession | null = null
let sessionLocked = false
let inactivityTimer: ReturnType<typeof setTimeout> | null = null
const AUTO_LOCK_MINUTES = [1, 5, 10, 15, 30] as const
const loginAttemptLimiter = new LoginAttemptLimiter()

let activeLanListener: ReturnType<typeof createLanListenerController> | null = null

export async function stopAuthLanListener(): Promise<void> {
  await activeLanListener?.stop()
}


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
    currentSession = null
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
  if (!allowedRoles.includes(session.role)) {
    throw new Error('You do not have permission to perform this action')
  }
  return session
}

export function getCurrentSession(): AuthSession | null {
  return currentSession
}

export function registerAuthHandlers(options: { safeStorage: SecureStorageAdapter; syncStorageDirectory: string }): void {
  const db = getDatabase()
  const pairingSessions = new SyncPairingSessionManager(
    db, options.safeStorage, options.syncStorageDirectory
  )
  const lanKeyExchanges = new LanKeyExchangeSessionManager(
    db, options.safeStorage, options.syncStorageDirectory
  )
  let requestedLanEndpoint: { interfaceName: string; address: string; port: number } | undefined
  const lanListener = createLanListenerController(
    () => {
      if (!requestedLanEndpoint) throw new Error('Choose a LAN interface, IPv4 address, and port first.')
      return createDatabaseLanHttpsServerOptions(
        db, options.safeStorage, options.syncStorageDirectory, requestedLanEndpoint
      )
    },
    startLanMutualTlsServer
  )
  activeLanListener = lanListener
  const lanDeliveryCoordinator = createLanDeliveryCoordinator((peerDeviceId, endpoint) =>
    deliverNextLanSyncChange(db, options.safeStorage, options.syncStorageDirectory, peerDeviceId, endpoint)
  )

  registerSecureIpcHandler('sync-google-drive:status', () => {
    requireRole('admin')
    const rows = db.prepare(`
      SELECT setting_key AS key, setting_value AS value FROM app_settings
      WHERE setting_key IN ('google_drive_refresh_token_encrypted', 'google_drive_sync_folder_id', 'google_drive_auto_refresh_token_encrypted', 'google_drive_auto_workspace_file_id', 'google_drive_auto_workspace_id', 'google_drive_auto_sync_ready')
    `).all() as { key: string; value: string }[]
    const settings = new Map(rows.map((row) => [row.key, row.value]))
    return {
      connected: Boolean((settings.get('google_drive_refresh_token_encrypted') && settings.get('google_drive_sync_folder_id')) || settings.get('google_drive_auto_refresh_token_encrypted')),
      folderConfigured: Boolean(settings.get('google_drive_sync_folder_id')),
      accountConnected: Boolean(settings.get('google_drive_auto_refresh_token_encrypted')),
      automaticWorkspaceConfigured: Boolean(settings.get('google_drive_auto_workspace_file_id') && settings.get('google_drive_auto_workspace_id') && settings.get('google_drive_auto_sync_ready') === 'true'),
      automaticSyncReady: settings.get('google_drive_auto_sync_ready') === 'true',
      workspaceId: settings.get('google_drive_auto_workspace_id') ?? null
    }
  })

  registerSecureIpcHandler('sync-google-drive:connect-account', async () => {
    const actor = requireRole('admin')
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
    const authorization = await authorizeGoogleDriveAccount((url) => shell.openExternal(url))
    const currentActor = requireRole('admin')
    if (currentActor.id !== actor.id) throw new Error('The administrator session changed during Google authorization. Please try again.')
    const workspace = await discoverOrCreateGoogleDriveAutomaticWorkspace({
      accessToken: authorization.tokens.accessToken
    })
    const previousAutomaticSettings = db.prepare(`
      SELECT setting_key AS key, setting_value AS value FROM app_settings
      WHERE setting_key IN ('google_drive_auto_workspace_id', 'google_drive_auto_sync_ready')
    `).all() as { key: string; value: string }[]
    const previousAutomatic = new Map(previousAutomaticSettings.map((item) => [item.key, item.value]))
    const preserveReady = previousAutomatic.get('google_drive_auto_workspace_id') === workspace.workspaceId &&
      previousAutomatic.get('google_drive_auto_sync_ready') === 'true'
    const encryptedRefreshToken = await options.safeStorage.encryptStringAsync(authorization.tokens.refreshToken!)
    try {
      const save = db.transaction(() => {
        for (const [key, value] of [
          ['google_drive_auto_refresh_token_encrypted', encryptedRefreshToken.toString('base64')],
          ['google_drive_auto_workspace_file_id', workspace.fileId],
          ['google_drive_auto_workspace_id', workspace.workspaceId],
          ['google_drive_auto_sync_ready', preserveReady ? 'true' : 'false']
        ]) {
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
      encryptedRefreshToken.fill(0)
    }
    const initialSync = await initializeGoogleDriveAccountWorkspace({
      db,
      safeStorage: options.safeStorage,
      workspaceId: workspace.workspaceId
    })
    db.prepare(`
      INSERT INTO app_settings(setting_key, setting_value, updated_at)
      VALUES ('google_drive_auto_sync_ready', 'true', CURRENT_TIMESTAMP)
      ON CONFLICT(setting_key) DO UPDATE SET
        setting_value = 'true', updated_at = CURRENT_TIMESTAMP
    `).run()
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'initialize-account-sync', 'google-drive-sync', ?)")
      .run(actor.id, initialSync.status === 'published'
        ? 'Published the initial account workspace snapshot'
        : 'Restored the initial account workspace snapshot')
    return { success: true, connected: true, workspaceId: workspace.workspaceId, initialSync }
  })

  registerSecureIpcHandler('sync-google-drive:connect', async () => {
    const actor = requireRole('admin')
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
    const authorization = await authorizeGoogleDriveFolder((url) => shell.openExternal(url))
    const currentActor = requireRole('admin')
    if (currentActor.id !== actor.id) throw new Error('The administrator session changed during Google authorization. Please try again.')
    await verifyGoogleDriveSyncFolder({ accessToken: authorization.tokens.accessToken, folderId: authorization.folderId })
    const encryptedRefreshToken = await options.safeStorage.encryptStringAsync(authorization.tokens.refreshToken!)
    try {
      const save = db.transaction(() => {
        for (const [key, value] of [
          ['google_drive_refresh_token_encrypted', encryptedRefreshToken.toString('base64')],
          ['google_drive_sync_folder_id', authorization.folderId]
        ]) {
          db.prepare(`
            INSERT INTO app_settings (setting_key, setting_value, updated_at)
            VALUES (?, ?, CURRENT_TIMESTAMP)
            ON CONFLICT(setting_key) DO UPDATE SET
              setting_value = excluded.setting_value,
              updated_at = CURRENT_TIMESTAMP
          `).run(key, value)
        }
        db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'connect', 'google-drive-sync', 'Administrator connected a Google Drive sync folder')").run(actor.id)
      })
      save()
    } finally {
      encryptedRefreshToken.fill(0)
    }
    return { success: true, connected: true }
  })

  const getGoogleDriveBootstrapFolderId = (): string => {
    const row = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_sync_folder_id'"
    ).get() as { setting_value: string } | undefined
    if (!row?.setting_value) throw new Error('Connect a Google Drive sync folder before running initial bootstrap.')
    return row.setting_value
  }
  const assertBootstrapPeerId = (value: unknown, label: string): string => {
    if (typeof value !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
      throw new Error('Select a valid approved ' + label + ' device.')
    }
    return value
  }

  registerSecureIpcHandler('sync-google-drive:bootstrap-review-preview', (_event, raw: unknown) => {
    requireRole('admin')
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    const sourceDeviceId = assertBootstrapPeerId(data.sourceDeviceId, 'source')
    const local = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!local?.setting_value) throw new Error('Local synchronization identity is unavailable.')
    const rows = db.prepare(`
      SELECT snapshot_id, review_status, imported_business_days, imported_transactions,
        imported_expenses, imported_payments, imported_tombstones
      FROM sync_bootstrap_imports
      WHERE source_device_id = ? AND recipient_device_id = ?
        AND review_status IN ('pending', 'receipt_created', 'accepted')
      ORDER BY rowid DESC LIMIT 2
    `).all(sourceDeviceId, local.setting_value) as Array<{
      snapshot_id: string
      review_status: 'pending' | 'receipt_created' | 'accepted'
      imported_business_days: number
      imported_transactions: number
      imported_expenses: number
      imported_payments: number
      imported_tombstones: number
    }>
    if (rows.length > 1) throw new Error('Multiple imported snapshots require manual recovery review.')
    const row = rows[0]
    if (!row) return null
    return {
      snapshotId: row.snapshot_id,
      reviewStatus: row.review_status,
      businessDays: row.imported_business_days,
      transactions: row.imported_transactions,
      expenses: row.imported_expenses,
      payments: row.imported_payments,
      tombstones: row.imported_tombstones
    }
  })

  registerSecureIpcHandler('sync-google-drive:bootstrap-export', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    const recipientDeviceId = assertBootstrapPeerId(data.recipientDeviceId, 'recipient')
    const result = await createAndUploadGoogleDriveBootstrapPackage({
      db, safeStorage: options.safeStorage, storageDirectory: options.syncStorageDirectory,
      folderId: getGoogleDriveBootstrapFolderId(), recipientDeviceId
    })
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'bootstrap-export-uploaded', 'sync', ?)")
      .run(actor.id, JSON.stringify({ snapshotId: result.snapshotId, recipientDeviceId, imported: result.imported }))
    return { snapshotId: result.snapshotId, imported: result.imported, uploaded: true }
  })

  registerSecureIpcHandler('sync-google-drive:bootstrap-import', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    const sourceDeviceId = assertBootstrapPeerId(data.sourceDeviceId, 'source')
    const result = await importNextGoogleDriveBootstrapPackage({
      db, safeStorage: options.safeStorage, folderId: getGoogleDriveBootstrapFolderId(), sourceDeviceId
    })
    if (result) {
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'bootstrap-imported-review-required', 'sync', ?)")
        .run(actor.id, JSON.stringify({
          snapshotId: result.snapshotId, sourceDeviceId,
          businessDays: result.businessDays, transactions: result.transactions,
          expenses: result.expenses, payments: result.payments, tombstones: result.tombstones
        }))
    }
    return result
  })

  registerSecureIpcHandler('sync-google-drive:bootstrap-advance-source', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    const recipientDeviceId = assertBootstrapPeerId(data.recipientDeviceId, 'recipient')
    const result = await advanceGoogleDriveBootstrapSourceFinalization({
      db, safeStorage: options.safeStorage, storageDirectory: options.syncStorageDirectory,
      folderId: getGoogleDriveBootstrapFolderId(), recipientDeviceId
    })
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'bootstrap-source-finalization', 'sync', ?)")
      .run(actor.id, JSON.stringify({ recipientDeviceId, status: result.status, snapshotId: result.snapshotId, completedSteps: result.completedSteps }))
    return result
  })

  registerSecureIpcHandler('sync-google-drive:bootstrap-advance-receiver', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    const sourceDeviceId = assertBootstrapPeerId(data.sourceDeviceId, 'source')
    const result = await advanceGoogleDriveBootstrapReceiverFinalization({
      db, safeStorage: options.safeStorage, storageDirectory: options.syncStorageDirectory,
      folderId: getGoogleDriveBootstrapFolderId(), sourceDeviceId
    })
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'bootstrap-receiver-finalization', 'sync', ?)")
      .run(actor.id, JSON.stringify({ sourceDeviceId, status: result.status, snapshotId: result.snapshotId, completedSteps: result.completedSteps }))
    return result
  })

  registerSecureIpcHandler('sync-google-drive:bootstrap-confirm-review', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    const sourceDeviceId = assertBootstrapPeerId(data.sourceDeviceId, 'source')
    if (data.confirmed !== true) throw new Error('Confirm the imported record summary before approving initial synchronization.')
    const result = await confirmGoogleDriveBootstrapImportReview({
      db, safeStorage: options.safeStorage, storageDirectory: options.syncStorageDirectory,
      folderId: getGoogleDriveBootstrapFolderId(), sourceDeviceId, adminConfirmed: true
    })
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'bootstrap-review-confirmed', 'sync', ?)")
      .run(actor.id, JSON.stringify({ sourceDeviceId, status: result.status, snapshotId: result.snapshotId }))
    return result
  })

  registerSecureIpcHandler('sync-google-drive:run', async () => {
    const actor = requireRole('admin')
    const local = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!local?.setting_value) throw new Error('Local synchronization identity is unavailable.')

    const automatic = db.prepare(`
      SELECT setting_key AS key, setting_value AS value FROM app_settings
      WHERE setting_key IN ('google_drive_auto_refresh_token_encrypted', 'google_drive_auto_workspace_id', 'google_drive_auto_sync_ready')
    `).all() as { key: string; value: string }[]
    const settings = new Map(automatic.map((item) => [item.key, item.value]))
    const automaticWorkspaceId = settings.get('google_drive_auto_workspace_id')
    if (settings.get('google_drive_auto_refresh_token_encrypted') && automaticWorkspaceId) {
      if (settings.get('google_drive_auto_sync_ready') !== 'true') {
        throw new Error('Automatic Google account setup is not complete on this computer. Reconnect the Google account to finish safely.')
      }
      const accessToken = await getGoogleDriveAutomaticAccessToken(db, options.safeStorage)
      let publishedCount = 0
      for (let index = 0; index < 20; index += 1) {
        const publication = await publishNextGoogleDriveCloudChange({
          db, accessToken, workspaceId: automaticWorkspaceId
        })
        if (publication.status === 'idle') break
        publishedCount += 1
      }
      const received = await receiveGoogleDriveAccountCloudChanges({
        db, accessToken, workspaceId: automaticWorkspaceId
      })
      const summary = {
        mode: 'automatic' as const,
        publishedCount,
        receivedCount: received.applied,
        conflictCount: received.conflicts,
        waitingForSequence: received.waitingForSequence
      }
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'cloud-sync-cycle', 'sync', ?)")
        .run(actor.id, JSON.stringify(summary))
      return summary
    }

    const peers = db.prepare(`
      SELECT d.id
      FROM devices d
      JOIN sync_peer_delivery_state state ON state.peer_device_id = d.id
      JOIN sync_state peer_state ON peer_state.device_id = d.id
      WHERE d.status = 'active' AND state.bootstrap_status = 'ready'
        AND d.id <> ?
      ORDER BY d.id
      LIMIT 50
    `).all(local.setting_value) as { id: string }[]
    const results: GoogleDriveDeliveryResult[] = []
    for (const peer of peers) {
      results.push(await deliverNextGoogleDriveSyncChange(
        db, options.safeStorage, options.syncStorageDirectory, peer.id
      ))
    }
    const summary = {
      mode: 'legacy' as const,
      peerCount: results.length,
      uploadedCount: results.filter((item) => item.status === 'uploaded').length,
      acknowledgedCount: results.filter((item) => item.status === 'acknowledged').length,
      failedCount: results.filter((item) => item.status === 'failed').length,
      incomingProcessedCount: results.reduce((sum, item) => sum + item.incomingProcessed, 0)
    }
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'cloud-sync-cycle', 'sync', ?)")
      .run(actor.id, JSON.stringify(summary))
    return { ...summary, results }
  })

  registerSecureIpcHandler('sync-google-drive:disconnect', () => {
    const actor = requireRole('admin')
    const remove = db.transaction(() => {
      db.prepare("DELETE FROM app_settings WHERE setting_key IN ('google_drive_refresh_token_encrypted', 'google_drive_sync_folder_id', 'google_drive_auto_refresh_token_encrypted', 'google_drive_auto_workspace_file_id', 'google_drive_auto_workspace_id', 'google_drive_auto_sync_ready')").run()
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'disconnect', 'google-drive-sync', 'Administrator disconnected Google Drive sync')").run(actor.id)
    })
    remove()
    return { success: true, connected: false }
  })

  registerSecureIpcHandler('auth:get-status', () => {
    const result = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }
    const session = refreshCurrentSession()
    return { setupRequired: result.count === 0, session, locked: Boolean(session && sessionLocked) }
  })

  registerSecureIpcHandler('auth:setup-admin', (_event, raw: unknown) => {
    const data = raw as Record<string, unknown>
    const count = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }
    if (count.count !== 0) throw new Error('Administrator setup has already been completed')
    const username = normalizeUsername(data?.username)
    const password = validatePassword(data?.password)
    const result = db.prepare(`
      INSERT INTO users (username, password_hash, role, app_role, is_active)
      VALUES (?, ?, 'admin', 'admin', 1)
    `).run(username, hashPassword(password))
    currentSession = { id: Number(result.lastInsertRowid), username, role: 'admin' }
    sessionLocked = false
    resetInactivityTimer()
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'setup', 'users', ?, 'Initial administrator account created')").run(currentSession.id, currentSession.id)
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
    sessionLocked = false
    resetInactivityTimer()
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id) VALUES (?, 'login', 'users', ?)").run(user.id, user.id)
    return { success: true, session: currentSession }
  })


  registerSecureIpcHandler('sync-pairing:create-offer', () => {
    const actor = requireRole('admin')
    const offered = pairingSessions.createOffer()
    void offered.then((result) => {
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'pairing-offer-created', 'devices', ?)")
        .run(actor.id, JSON.stringify({ offerId: result.offer.offer.offerId, expiresAt: result.expiresAt }))
    }).catch(() => undefined)
    return offered
  })

  registerSecureIpcHandler('sync-pairing:create-response', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    const result = await pairingSessions.createResponse(data?.offer as never, data?.pairingCode as string)
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'pairing-response-created', 'devices', ?)")
      .run(actor.id, JSON.stringify({ offerId: (data?.offer as { offer?: { offerId?: string } })?.offer?.offerId, peerDeviceId: result.peer.deviceId, keyFingerprint: result.peer.keyFingerprint }))
    return result
  })

  registerSecureIpcHandler('sync-pairing:accept-response', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    const result = await pairingSessions.acceptResponse(data?.offerId as string, data?.response as never)
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'pairing-response-accepted', 'devices', ?)")
      .run(actor.id, JSON.stringify({ offerId: data?.offerId, peerDeviceId: result.peer.deviceId, keyFingerprint: result.peer.keyFingerprint }))
    return result
  })

  registerSecureIpcHandler('sync-pairing:confirm-peer-fingerprint', (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    const confirmation = pairingSessions.confirmResponseFingerprint(
      data?.offerId as string,
      data?.confirmedFingerprint as string
    )
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'pairing-fingerprint-confirmed', 'devices', ?)")
      .run(actor.id, JSON.stringify({ offerId: data?.offerId }))
    return confirmation
  })

  registerSecureIpcHandler('sync-pairing:verify-confirmation', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    return pairingSessions.verifyConfirmation(
      data?.offerId as string,
      data?.confirmation as never,
      data?.deviceName as string,
      data?.confirmedFingerprint as string,
      actor.id
    )
  })

  registerSecureIpcHandler('sync-pairing:complete-acknowledgement', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    return pairingSessions.completeAcknowledgement(
      data?.offerId as string,
      data?.acknowledgement as never,
      data?.deviceName as string,
      data?.confirmedFingerprint as string,
      actor.id
    )
  })

  registerSecureIpcHandler('sync-pairing:cancel', (_event, raw: unknown) => {
    requireRole('admin')
    const data = raw as Record<string, unknown>
    pairingSessions.cancel(data?.offerId as string)
    return { success: true }
  })

  registerSecureIpcHandler('sync-lan-key-exchange:create-offer', () => {
    requireRole('admin')
    return lanKeyExchanges.createOffer()
  })

  registerSecureIpcHandler('sync-lan-key-exchange:create-response', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    const result = await lanKeyExchanges.createResponse(data?.offer as never)
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'lan-key-exchange-response-created', 'devices', ?)")
      .run(actor.id, JSON.stringify({
        peerDeviceId: result.peerDeviceId,
        peerFingerprint: result.peerFingerprint
      }))
    return result
  })

  registerSecureIpcHandler('sync-lan-key-exchange:accept-response', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    const result = await lanKeyExchanges.acceptResponse(
      data?.exchangeId as string, data?.response as never
    )
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'lan-key-exchange-confirmation-created', 'devices', ?)")
      .run(actor.id, JSON.stringify({
        exchangeId: data?.exchangeId,
        peerDeviceId: result.peerDeviceId,
        peerFingerprint: result.peerFingerprint
      }))
    return result
  })

  registerSecureIpcHandler('sync-lan-key-exchange:complete-response', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    const result = await lanKeyExchanges.completeResponse(
      data?.exchangeId as string, data?.confirmation as never
    )
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'lan-transport-key-provisioned', 'devices', ?)")
      .run(actor.id, JSON.stringify({
        exchangeId: data?.exchangeId,
        peerDeviceId: result.stored.peerDeviceId,
        keyId: result.stored.keyId
      }))
    return result
  })

  registerSecureIpcHandler('sync-lan-key-exchange:verify-acknowledgement', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    const result = await lanKeyExchanges.verifyAcknowledgement(
      data?.exchangeId as string, data?.acknowledgement as never
    )
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'lan-transport-key-provisioned', 'devices', ?)")
      .run(actor.id, JSON.stringify({
        exchangeId: data?.exchangeId,
        peerDeviceId: result.peerDeviceId,
        keyId: result.keyId
      }))
    return result
  })

  registerSecureIpcHandler('sync-lan-key-exchange:cancel', (_event, raw: unknown) => {
    requireRole('admin')
    const data = raw as Record<string, unknown>
    lanKeyExchanges.cancel(data?.exchangeId as string)
    return { success: true }
  })

  registerSecureIpcHandler('sync-lan-listener:status', () => {
    requireRole('admin')
    return lanListener.status()
  })

  registerSecureIpcHandler('sync-lan-listener:settings', () => {
    requireRole('admin')
    return readLanListenerEndpointSettings(db)
  })

  registerSecureIpcHandler('sync-lan-peer-endpoints:list', () => {
    requireRole('admin')
    return listLanPeerEndpoints(db)
  })

  registerSecureIpcHandler('sync-lan-delivery:run', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {}
    const maxChangesPerPeer = data.maxChangesPerPeer === undefined ? 5 : Number(data.maxChangesPerPeer)
    if (!Number.isSafeInteger(maxChangesPerPeer) || maxChangesPerPeer < 1 || maxChangesPerPeer > 20) {
      throw new Error('Choose a LAN delivery limit between 1 and 20 changes per peer.')
    }
    const peers = listLanPeerEndpoints(db)
    if (peers.length === 0) throw new Error('No eligible trusted LAN peer endpoints are saved.')
    const result = await lanDeliveryCoordinator.run(
      peers.map(({ peerDeviceId, address, port }) => ({ peerDeviceId, endpoint: { address, port } })),
      maxChangesPerPeer
    )
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'lan-delivery-cycle', 'sync', ?)")
      .run(actor.id, JSON.stringify({ peerCount: result.peers.length, deliveredCount: result.deliveredCount, failedCount: result.failedCount, maxChangesPerPeer }))
    return result
  })

  registerSecureIpcHandler('sync-lan-peer-endpoints:save', (_event, raw: unknown) => {
    const actor = requireRole('admin')
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Provide a peer device and LAN endpoint.')
    }
    const data = raw as Record<string, unknown>
    if (typeof data.peerDeviceId !== 'string' || data.peerDeviceId.length > 64) {
      throw new Error('Select a valid paired peer device.')
    }
    if (typeof data.address !== 'string' || data.address.length > 45) {
      throw new Error('Enter the peer computer private IPv4 address.')
    }
    const port = Number(data.port)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error('Choose a peer port between 1024 and 65535.')
    }
    return saveLanPeerEndpoint(db, data.peerDeviceId, { address: data.address.trim(), port }, actor.id)
  })

  registerSecureIpcHandler('sync-lan-listener:start', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    if (typeof data?.interfaceName !== 'string' || !data.interfaceName.trim() || data.interfaceName.length > 128) {
      throw new Error('Enter the exact network interface name.')
    }
    if (typeof data?.address !== 'string' || data.address.length > 45) {
      throw new Error('Enter the IPv4 address assigned to that interface.')
    }
    const port = Number(data?.port)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      throw new Error('Choose a port between 1024 and 65535.')
    }
    const previousEndpoint = requestedLanEndpoint
    const nextEndpoint = {
      interfaceName: data.interfaceName.trim(),
      address: data.address.trim(),
      port
    }
    requestedLanEndpoint = nextEndpoint
    let started: Awaited<ReturnType<typeof lanListener.start>>
    try {
      started = await lanListener.start()
    } catch (error) {
      requestedLanEndpoint = previousEndpoint
      throw error
    }
    try {
      persistLanListenerEndpointSettings(db, nextEndpoint, actor.id, started)
    } catch (error) {
      try {
        await lanListener.stop()
        requestedLanEndpoint = previousEndpoint
      } catch (stopError) {
        throw new Error(
          'The listener started, but its settings could not be saved and the listener could not be stopped. ' +
          (stopError instanceof Error ? stopError.message : 'Unknown shutdown error'),
          { cause: stopError }
        )
      }
      throw error
    }
    return { success: true, ...started }
  })

  registerSecureIpcHandler('sync-lan-listener:stop', async () => {
    const actor = requireRole('admin')
    await lanListener.stop()
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'lan-listener-stopped', 'sync', 'Administrator stopped the LAN listener')")
      .run(actor.id)
    return { success: true }
  })

  registerSecureIpcHandler('sync-devices:list', () => {
    requireRole('admin')
    return db.prepare(`
      SELECT
        d.id AS deviceId,
        d.device_name AS deviceName,
        d.registered_at AS registeredAt,
        d.last_seen_at AS lastSeenAt,
        d.status AS deviceStatus,
        CASE WHEN d.id = (SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id') THEN 1 ELSE 0 END AS isLocalDevice,
        s.sync_status AS syncStatus,
        c.credential_id AS credentialId,
        c.status AS credentialStatus,
        c.key_fingerprint_sha256 AS keyFingerprint,
        c.last_authenticated_at AS lastAuthenticatedAt
      FROM devices d
      LEFT JOIN sync_state s ON s.device_id = d.id
      LEFT JOIN device_credentials c ON c.credential_id = (
        SELECT credential_id FROM device_credentials
        WHERE device_id = d.id
        ORDER BY created_at DESC, credential_id DESC LIMIT 1
      )
      ORDER BY
        CASE d.status WHEN 'pending_approval' THEN 0 WHEN 'bootstrap_pending' THEN 1 WHEN 'active' THEN 2 ELSE 3 END,
        d.registered_at DESC
    `).all()
  })

  registerSecureIpcHandler('sync-devices:approve', (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    if (typeof data?.credentialId !== 'string' || data.credentialId.length > 64) {
      throw new Error('Select a valid pending device credential.')
    }
    approvePairedDevice(db, data.credentialId, actor.id)
    return { success: true }
  })

  registerSecureIpcHandler('sync-devices:revoke', (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    if (typeof data?.deviceId !== 'string' || data.deviceId.length > 64) {
      throw new Error('Select a valid device.')
    }
    if (typeof data?.reason !== 'string' || !data.reason.trim() || data.reason.trim().length > 500) {
      throw new Error('Enter a reason for revoking this device.')
    }
    revokeDevice(db, data.deviceId, data.reason)
    db.prepare(
      "INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'device-revoked', 'devices', ?)"
    ).run(actor.id, JSON.stringify({ deviceId: data.deviceId, reason: data.reason.trim() }))
    return { success: true }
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
    const result = db.prepare(`
      INSERT INTO users (username, password_hash, role, app_role, is_active)
      VALUES (?, ?, ?, ?, 1)
    `).run(username, hashPassword(password), role === 'admin' ? 'admin' : 'staff', role)
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'create', 'users', ?, ?)")
      .run(actor.id, Number(result.lastInsertRowid), `Created ${role} account: ${username}`)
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
    db.prepare(`
      UPDATE users SET app_role = ?, role = ?, is_active = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(role, role === 'admin' ? 'admin' : 'staff', isActive ? 1 : 0, id)
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'update', 'users', ?, ?)")
      .run(actor.id, id, `Updated account role to ${role}; active: ${isActive}`)
    return { success: true }
  })

  registerSecureIpcHandler('users:reset-password', (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = raw as Record<string, unknown>
    const id = Number(data?.id)
    const password = validatePassword(data?.password)
    if (!Number.isSafeInteger(id) || id < 1) throw new Error('Select a valid user')
    const result = db.prepare('UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(hashPassword(password), id)
    if (result.changes !== 1) throw new Error('User account was not found')
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'password-reset', 'users', ?, 'Administrator reset account password')")
      .run(actor.id, id)
    return { success: true }
  })

    registerSecureIpcHandler('auth:change-password', (_event, raw: unknown) => {
    const session = requireRole('admin', 'manager', 'cashier')
    const data = raw as Record<string, unknown>
    const currentPassword = validatePassword(data?.currentPassword)
    const newPassword = validatePassword(data?.newPassword)
    if (currentPassword === newPassword) throw new Error('Your new password must be different from your current password')
    const account = db.prepare('SELECT password_hash AS passwordHash FROM users WHERE id = ?').get(session.id) as { passwordHash: string } | undefined
    if (!account || !verifyPassword(currentPassword, account.passwordHash)) throw new Error('Your current password is incorrect')
    db.prepare('UPDATE users SET password_hash = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(hashPassword(newPassword), session.id)
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'password-change', 'users', ?, 'User changed their own password')").run(session.id, session.id)
    return { success: true }
  })

registerSecureIpcHandler('auth:logout', () => {
    clearInactivityTimer()
    sessionLocked = false
    if (currentSession) {
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id) VALUES (?, 'logout', 'users', ?)").run(currentSession.id, currentSession.id)
    }
    currentSession = null
    return { success: true }
  })
}