import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

export type AuthRole = 'admin' | 'manager' | 'cashier'

export function normalizeUsername(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Enter a valid username')
  const username = value.trim().toLowerCase()
  if (!/^[a-z0-9._-]{3,32}$/.test(username)) {
    throw new Error('Username must be 3–32 characters and use letters, numbers, dots, underscores, or hyphens')
  }
  return username
}

export function assertRecoveryLoginAllowed(
  username: string,
  recoveryRequired: boolean,
  temporaryAdminUsername: string | null | undefined
): void {
  if (recoveryRequired && (!temporaryAdminUsername || username !== temporaryAdminUsername)) {
    throw new Error('This computer is completing administrator recovery. Sign in with the temporary administrator account created during setup.')
  }
}

export function validatePassword(value: unknown): string {
  if (typeof value !== 'string' || value.length < 6 || value.length > 128) {
    throw new Error('Password must be between 6 and 128 characters')
  }
  return value
}

export function validateRole(value: unknown): AuthRole {
  if (value !== 'admin' && value !== 'manager' && value !== 'cashier') {
    throw new Error('Select a valid user role')
  }
  return value
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16)
  const derived = scryptSync(password, salt, 64)
  return `scrypt:${salt.toString('hex')}:${derived.toString('hex')}`
}

export function verifyPassword(password: string, stored: string): boolean {
  const [algorithm, saltHex, hashHex] = stored.split(':')
  if (
    algorithm !== 'scrypt' ||
    !saltHex ||
    !hashHex ||
    !/^[a-f0-9]{32}$/i.test(saltHex) ||
    !/^[a-f0-9]{128}$/i.test(hashHex)
  ) return false

  try {
    const expected = Buffer.from(hashHex, 'hex')
    const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length)
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  } catch {
    return false
  }
}

export function assertCanUpdateUser(input: {
  actorId: number
  targetId: number
  targetRole: AuthRole
  newRole: AuthRole
  isActive: boolean
  activeAdminCount: number
}): void {
  if (input.targetId === input.actorId && (!input.isActive || input.newRole !== 'admin')) {
    throw new Error('You cannot disable or change the role of your own administrator account')
  }
  if (input.targetRole === 'admin' && (input.newRole !== 'admin' || !input.isActive) && input.activeAdminCount <= 1) {
    throw new Error('The last active administrator cannot be removed or downgraded')
  }
}

export class LoginAttemptLimiter {
  private readonly attempts = new Map<string, number[]>()
  private readonly maxAttempts: number
  private readonly windowMs: number
  private readonly maxTrackedAccounts: number
  private readonly now: () => number

  constructor(
    maxAttempts = 10,
    windowMs = 15 * 60 * 1000,
    maxTrackedAccounts = 1000,
    now: () => number = Date.now
  ) {
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 ||
      !Number.isSafeInteger(windowMs) || windowMs < 1 ||
      !Number.isSafeInteger(maxTrackedAccounts) || maxTrackedAccounts < 1) {
      throw new Error('Invalid login attempt limiter configuration')
    }
    this.maxAttempts = maxAttempts
    this.windowMs = windowMs
    this.maxTrackedAccounts = maxTrackedAccounts
    this.now = now
  }

  private recentAttempts(accountKey: string): number[] {
    const cutoff = this.now() - this.windowMs
    const recent = (this.attempts.get(accountKey) ?? []).filter((time) => time > cutoff)
    this.attempts.delete(accountKey)
    if (recent.length) this.attempts.set(accountKey, recent)
    return recent
  }

  assertAllowed(accountKey: string): void {
    if (this.recentAttempts(accountKey).length >= this.maxAttempts) {
      throw new Error('Too many sign-in attempts. Please wait 15 minutes and try again.')
    }
  }

  recordFailure(accountKey: string): void {
    const recent = this.recentAttempts(accountKey)
    recent.push(this.now())
    this.attempts.delete(accountKey)
    this.attempts.set(accountKey, recent)
    while (this.attempts.size > this.maxTrackedAccounts) {
      const oldest = this.attempts.keys().next().value
      if (oldest === undefined) break
      this.attempts.delete(oldest)
    }
  }

  reset(accountKey: string): void {
    this.attempts.delete(accountKey)
  }
}
