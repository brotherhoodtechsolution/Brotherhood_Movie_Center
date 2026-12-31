import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'

const CODE_DIGITS = 6
const CODE_TTL_MS = 10 * 60 * 1000
const MAX_SENDS = 3
const SEND_WINDOW_MS = 15 * 60 * 1000
const MAX_VERIFY_ATTEMPTS = 5

interface Challenge {
  sessionId: string
  email: string
  digest: Buffer
  expiresAt: number
  attemptsRemaining: number
}

interface SendWindow {
  timestamps: number[]
}

/**
 * Process-local, single-use email challenges for destructive administrator
 * operations. A restart invalidates every outstanding code by design.
 *
 * The caller must authenticate the administrator before issue(), send the
 * code only to a verified destination, and independently re-check the admin
 * session and password before performing the destructive operation.
 */
export class FreshStartEmailVerification {
  private readonly key = randomBytes(32)
  private readonly challenges = new Map<string, Challenge>()
  private readonly sendWindows = new Map<string, SendWindow>()

  constructor(private readonly now: () => number = Date.now) {}

  async issue(
    sessionId: string,
    email: string,
    sendCode: (recipient: string, code: string) => Promise<void>
  ): Promise<void> {
    if (!sessionId.trim()) throw new Error('An authenticated administrator session is required.')
    const recipient = email.trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
      throw new Error('A valid administrator email address is required.')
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

    this.challenges.set(sessionId, {
      sessionId,
      email: recipient,
      digest: this.digest(sessionId, recipient, code),
      expiresAt: currentTime + CODE_TTL_MS,
      attemptsRemaining: MAX_VERIFY_ATTEMPTS
    })
  }

  verify(sessionId: string, email: string, code: string): boolean {
    const challenge = this.challenges.get(sessionId)
    if (!challenge) return false
    if (this.now() >= challenge.expiresAt) {
      this.challenges.delete(sessionId)
      return false
    }

    challenge.attemptsRemaining -= 1
    const candidate = typeof code === 'string' && /^\d{6}$/.test(code)
      ? this.digest(sessionId, email.trim().toLowerCase(), code)
      : Buffer.alloc(32)
    const matches = candidate.length === challenge.digest.length &&
      timingSafeEqual(candidate, challenge.digest) &&
      challenge.email === email.trim().toLowerCase()

    if (matches) {
      this.challenges.delete(sessionId)
      return true
    }
    if (challenge.attemptsRemaining <= 0) this.challenges.delete(sessionId)
    return false
  }

  invalidate(sessionId: string): void {
    this.challenges.delete(sessionId)
  }

  private digest(sessionId: string, email: string, code: string): Buffer {
    return createHmac('sha256', this.key)
      .update(sessionId)
      .update('\0')
      .update(email)
      .update('\0')
      .update(code)
      .digest()
  }
}
