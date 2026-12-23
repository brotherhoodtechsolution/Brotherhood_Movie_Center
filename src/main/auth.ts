import { registerSecureIpcHandler } from './ipc-security'
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { getDatabase } from './database/connection'

export type UserRole = 'admin' | 'manager' | 'cashier'

export interface AuthSession {
  id: number
  username: string
  role: UserRole
}

let currentSession: AuthSession | null = null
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


function refreshCurrentSession(): AuthSession | null {
  if (!currentSession) return null
  const account = getDatabase().prepare(`
    SELECT app_role AS role, is_active AS isActive
    FROM users WHERE id = ?
  `).get(currentSession.id) as { role: UserRole; isActive: number } | undefined

  if (!account || account.isActive !== 1) {
    currentSession = null
    return null
  }

  currentSession = { ...currentSession, role: account.role }
  return currentSession
}

export function requireRole(...allowedRoles: UserRole[]): AuthSession {
  const session = refreshCurrentSession()
  if (!session) throw new Error('Your session has expired. Please sign in again.')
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

export function registerAuthHandlers(): void {
  const db = getDatabase()

  registerSecureIpcHandler('auth:get-status', () => {
    const result = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }
    return { setupRequired: result.count === 0, session: refreshCurrentSession() }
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
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id, details) VALUES (?, 'setup', 'users', ?, 'Initial administrator account created')").run(currentSession.id, currentSession.id)
    return { success: true, session: currentSession }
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
    if (currentSession) {
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id) VALUES (?, 'logout', 'users', ?)").run(currentSession.id, currentSession.id)
    }
    currentSession = null
    return { success: true }
  })
}
