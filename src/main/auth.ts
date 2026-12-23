import { ipcMain } from 'electron'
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
  if (typeof value !== 'string' || value.length < 10 || value.length > 128) {
    throw new Error('Password must be between 10 and 128 characters')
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

export function getCurrentSession(): AuthSession | null {
  return currentSession
}

export function registerAuthHandlers(): void {
  const db = getDatabase()

  ipcMain.handle('auth:get-status', () => {
    const result = db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }
    return { setupRequired: result.count === 0, session: currentSession }
  })

  ipcMain.handle('auth:setup-admin', (_event, raw: unknown) => {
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

  ipcMain.handle('auth:login', (_event, raw: unknown) => {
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

  ipcMain.handle('auth:logout', () => {
    if (currentSession) {
      db.prepare("INSERT INTO audit_logs (user_id, action, entity, entity_id) VALUES (?, 'logout', 'users', ?)").run(currentSession.id, currentSession.id)
    }
    currentSession = null
    return { success: true }
  })
}
