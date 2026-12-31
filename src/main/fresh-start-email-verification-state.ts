import { FreshStartEmailVerification } from './fresh-start-email-verification.ts'

export const freshStartEmailVerification = new FreshStartEmailVerification()

/** Revokes any pending code and reset authorization when its admin session ends. */
export function invalidateFreshStartSession(sessionId: string | null): void {
  if (sessionId) freshStartEmailVerification.invalidate(sessionId)
}
