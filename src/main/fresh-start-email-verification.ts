import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

const CODE_DIGITS = 6
const CODE_TTL_MS = 10 * 60 * 1000
const MAX_SENDS = 3
const SEND_WINDOW_MS = 15 * 60 * 1000
const MAX_VERIFY_ATTEMPTS = 5
const RESET_AUTHORIZATION_TTL_MS = 3 * 60 * 1000

export function fingerprintFreshStartDatabase(database: { serialize: () => Uint8Array }): string {
  return createHash('sha256').update(database.serialize()).digest('hex')
}

export interface FreshStartChallengeScope {
  operation: 'clear-local-database' | 'start-shared-workspace-reset'
  databaseFingerprint: string
}

interface Challenge {
  sessionId: string
  email: string
  operation: FreshStartChallengeScope['operation']
  databaseFingerprint: string
  digest: Buffer
  expiresAt: number
  attemptsRemaining: number
}

interface SendWindow {
  timestamps: number[]
}

interface ResetAuthorization {
  sessionId: string
  operation: FreshStartChallengeScope['operation']
  databaseFingerprint: string
  expiresAt: number
}

/**
 * Process-local, single-use email challenges for destructive administrator
 * operations. A restart invalidates every outstanding code by design.
 *
 * Challenges are bound to the authenticated session, destination, operation,
 * and exact database fingerprint. The caller must still independently verify
 * the current administrator password and session before changing any data.
 */
export class FreshStartEmailVerification {
  private readonly key = randomBytes(32)
  private readonly challenges = new Map<string, Challenge>()
  private readonly sendWindows = new Map<string, SendWindow>()
  private readonly authorizations = new Map<string, ResetAuthorization>()

  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  async issue(
    sessionId: string,
    email: string,
    scope: FreshStartChallengeScope,
    sendCode: (recipient: string, code: string) => Promise<void>
  ): Promise<void> {
    if (!sessionId.trim()) throw new Error('An authenticated administrator session is required.')
    const recipient = email.trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
      throw new Error('A valid administrator email address is required.')
    }
    if (scope?.operation !== 'clear-local-database' ||
        typeof scope.databaseFingerprint !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(scope.databaseFingerprint)) {
      throw new Error('The database reset verification scope is invalid.')
    }

    const currentTime = this.now()
    const window = this.sendWindows.get(sessionId) ?? { timestamps: [] }
    window.timestamps = window.timestamps.filter((timestamp) => currentTime - timestamp < SEND_WINDOW_MS)
    if (window.timestamps.length >= MAX_SENDS) {
      throw new Error('Too many verification emails. Try again later.')
    }

    // Count attempts before delivery to prevent SMTP failures being abused.
    window.timestamps.push(currentTime)
    this.sendWindows.set(sessionId, window)

    // A failed resend must not leave an older code usable.
    this.challenges.delete(sessionId)
    const code = randomInt(0, 10 ** CODE_DIGITS).toString().padStart(CODE_DIGITS, '0')
    await sendCode(recipient, code)

    this.authorizations.delete(sessionId)
    this.challenges.set(sessionId, {
      sessionId,
      email: recipient,
      operation: scope.operation,
      databaseFingerprint: scope.databaseFingerprint.toLowerCase(),
      digest: this.digest(sessionId, recipient, scope, code),
      expiresAt: currentTime + CODE_TTL_MS,
      attemptsRemaining: MAX_VERIFY_ATTEMPTS
    })
  }

  verify(
    sessionId: string,
    email: string,
    scope: FreshStartChallengeScope,
    code: string
  ): boolean {
    const challenge = this.challenges.get(sessionId)
    if (!challenge) return false
    if (this.now() >= challenge.expiresAt) {
      this.challenges.delete(sessionId)
      return false
    }

    challenge.attemptsRemaining -= 1
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : ''
    const validScope = scope?.operation === 'clear-local-database' &&
      typeof scope.databaseFingerprint === 'string' &&
      /^[a-f0-9]{64}$/i.test(scope.databaseFingerprint)
    const candidate = typeof code === 'string' && /^\d{6}$/.test(code) && validScope
      ? this.digest(sessionId, normalizedEmail, scope, code)
      : Buffer.alloc(32)
    const matches = candidate.length === challenge.digest.length &&
      timingSafeEqual(candidate, challenge.digest) &&
      challenge.email === normalizedEmail &&
      challenge.operation === scope?.operation &&
      challenge.databaseFingerprint === scope?.databaseFingerprint?.toLowerCase()

    if (matches) {
      this.challenges.delete(sessionId)
      return true
    }
    if (challenge.attemptsRemaining <= 0) this.challenges.delete(sessionId)
    return false
  }

  verifyAndAuthorize(sessionId: string, email: string, scope: FreshStartChallengeScope, code: string): boolean {
    this.authorizations.delete(sessionId)
    if (!this.verify(sessionId, email, scope, code)) return false
    this.authorizations.set(sessionId, {
      sessionId,
      operation: scope.operation,
      databaseFingerprint: scope.databaseFingerprint.toLowerCase(),
      expiresAt: this.now() + RESET_AUTHORIZATION_TTL_MS
    })
    return true
  }

  consumeAuthorization(sessionId: string, scope: FreshStartChallengeScope): boolean {
    const authorization = this.authorizations.get(sessionId)
    if (!authorization) return false
    this.authorizations.delete(sessionId)
    return authorization.sessionId === sessionId &&
      this.now() < authorization.expiresAt &&
      authorization.operation === scope?.operation &&
      authorization.databaseFingerprint === scope?.databaseFingerprint?.toLowerCase()
  }

  invalidate(sessionId: string): void {
    this.challenges.delete(sessionId)
    this.authorizations.delete(sessionId)
  }

  private digest(
    sessionId: string,
    email: string,
    scope: FreshStartChallengeScope,
    code: string
  ): Buffer {
    return createHmac('sha256', this.key)
      .update(sessionId)
      .update('\0')
      .update(email)
      .update('\0')
      .update(scope.operation)
      .update('\0')
      .update(scope.databaseFingerprint.toLowerCase())
      .update('\0')
      .update(code)
      .digest()
  }
}
