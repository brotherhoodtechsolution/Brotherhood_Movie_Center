import { registerSecureIpcHandler } from './ipc-security'
import { BrowserWindow } from 'electron'
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { getDatabase } from './database/connection'
import { approvePairedDevice } from './database/sync-pairing-approval'
import { revokeDevice } from './database/sync-device-credentials'
import type { SecureStorageAdapter } from './database/sync-device-key-storage'
import { SyncPairingSessionManager } from './database/sync-pairing-session'
import { LanKeyExchangeSessionManager } from './database/sync-lan-key-exchange-session'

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
const failedLoginTimes: number[] = []
const MAX_LOGIN_ATTEMPTS = 10
const LOGIN_WINDOW_MS = 15 * 60 * 1000

function normalizeUsername(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Enter a valid username')
  const username = value.trim().toLowerCase()
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    throw new Error('Username must be 3–32 characters and use letters, numbers, dots, underscores, or hyphens')
  }
  return username
}

function validatePassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 6 || value.length > 128) {
    throw new Error('Password must be between 6 and 128 characters')
  }
  return value
}

function hashPassword(password: string): string {
  const salt = randomBytes(16)
  const derived = scryptSync(password, salt, 64)
  return `scrypt:${salt.toString('hex')}:${derived.toString('hex')}`
}

function verifyPassword(password: string, stored: string): boolean {
  const [algorithm, saltHex, hashHex] = stored.split(':')
  if (algorithm !== 'scrypt' || !saltHex || !hashHex) return false
  try {
    const expected = Buffer.from(hashHex, 'hex')
    const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length)
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  } catch {
    return false
  }
}

function recordFailedLogin(): void {
  const now = Date.now()
  while (failedLoginTimes.length && failedLoginTimes[0] < now - LOGIN_WINDOW_MS) {
    failedLoginTimes.shift()
  }
  failedLoginTimes.push(now)
}

function enforceLoginLimit(): void {
  const now = Date.now()
  while (failedLoginTimes.length && failedLoginTimes[0] < now - LOGIN_WINDOW_MS) {
    failedLoginTimes.shift()
  }
  if (failedLoginTimes.length >= MAX_LOGIN_ATTEMPTS) {
    throw new Error('Too many sign-in attempts. Please wait 15 minutes and try again.')
  }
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

function validateRole(value: unknown): UserRole {
  if (value !== 'admin' && value !== 'manager' && value !== 'cashier') {
    throw new Error('Select a valid user role')
  }
  return value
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
    enforceLoginLimit()
    const data = raw as Record<string, unknown>
    const password = validatePassword(data?.password)
    const account = db.prepare('SELECT password_hash AS passwordHash FROM users WHERE id = ?').get(session.id) as { passwordHash: string } | undefined
    if (!account || !verifyPassword(password, account.passwordHash)) {
      recordFailedLogin()
      enforceLoginLimit()
      throw new Error('Incorrect password. Please try again.')
    }
    failedLoginTimes.length = 0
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
    enforceLoginLimit()
    const data = raw as Record<string, unknown>
    const username = normalizeUsername(data?.username)
    const password = validatePassword(data?.password)
    const user = db.prepare(`
      SELECT id, username, password_hash AS passwordHash, app_role AS role, is_active AS isActive
      FROM users WHERE username = ?
    `).get(username) as {
      id: number; username: string; passwordHash: string; role: UserRole; isActive: number
    } | undefined

    if (!user || user.isActive !== 1 || !verifyPassword(password, user.passwordHash)) {
      recordFailedLogin()
      throw new Error('Incorrect username or password, or this account is disabled')
    }

    failedLoginTimes.length = 0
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

  registerSecureIpcHandler('sync-pairing:complete-acknowledgement', (_event, raw: unknown) => {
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
    if (id === actor.id && (!isActive || role !== 'admin')) {
      throw new Error('You cannot disable or change the role of your own administrator account')
    }
    const target = db.prepare('SELECT id, app_role AS role, is_active AS isActive FROM users WHERE id = ?')
      .get(id) as { id: number; role: UserRole; isActive: number } | undefined
    if (!target) throw new Error('User account was not found')
    if (target.role === 'admin' && (role !== 'admin' || !isActive)) {
      const activeAdmins = db.prepare("SELECT COUNT(*) AS count FROM users WHERE app_role = 'admin' AND is_active = 1").get() as { count: number }
      if (activeAdmins.count <= 1) throw new Error('The last active administrator cannot be removed or downgraded')
    }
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
