import assert from 'node:assert/strict'
import test from 'node:test'
import { fingerprintFreshStartDatabase, FreshStartEmailVerification, type FreshStartChallengeScope } from '../src/main/fresh-start-email-verification.ts'
import { freshStartEmailVerification, invalidateFreshStartSession } from '../src/main/fresh-start-email-verification-state.ts'

const scope: FreshStartChallengeScope = {
  operation: 'clear-local-database',
  databaseFingerprint: 'a'.repeat(64)
}

test('fingerprints the serialized database snapshot deterministically', () => {
  const first = { serialize: () => Buffer.from('database snapshot A') }
  const same = { serialize: () => Buffer.from('database snapshot A') }
  const changed = { serialize: () => Buffer.from('database snapshot B') }

  assert.equal(fingerprintFreshStartDatabase(first), fingerprintFreshStartDatabase(same))
  assert.notEqual(fingerprintFreshStartDatabase(first), fingerprintFreshStartDatabase(changed))
  assert.match(fingerprintFreshStartDatabase(first), /^[a-f0-9]{64}$/)
})

test('issues a six-digit code and accepts it only once for its session, email and database', async () => {
  const verification = new FreshStartEmailVerification(() => 1_000)
  let delivered = ''
  await verification.issue('admin-session', 'admin@example.com', scope, async (recipient, code) => {
    assert.equal(recipient, 'admin@example.com')
    delivered = code
  })

  assert.match(delivered, /^\d{6}$/)
  assert.equal(verification.verify('other-session', 'admin@example.com', scope, delivered), false)
  assert.equal(verification.verify('admin-session', 'other@example.com', scope, delivered), false)
  assert.equal(verification.verify('admin-session', 'admin@example.com', { ...scope, databaseFingerprint: 'b'.repeat(64) }, delivered), false)
  assert.equal(verification.verify('admin-session', 'admin@example.com', { ...scope, operation: 'other' as never }, delivered), false)
  assert.equal(verification.verify('admin-session', 'admin@example.com', scope, delivered), true)
  assert.equal(verification.verify('admin-session', 'admin@example.com', scope, delivered), false)
})

test('expires codes after ten minutes', async () => {
  let now = 10_000
  const verification = new FreshStartEmailVerification(() => now)
  let delivered = ''
  await verification.issue('admin-session', 'admin@example.com', scope, async (_recipient, code) => {
    delivered = code
  })
  now += 10 * 60 * 1000
  assert.equal(verification.verify('admin-session', 'admin@example.com', scope, delivered), false)
})

test('limits verification attempts and invalidates the challenge after five failures', async () => {
  const verification = new FreshStartEmailVerification(() => 1_000)
  let delivered = ''
  await verification.issue('admin-session', 'admin@example.com', scope, async (_recipient, code) => {
    delivered = code
  })
  for (let attempt = 0; attempt < 5; attempt += 1) {
    assert.equal(verification.verify('admin-session', 'admin@example.com', scope, 'not-a-code'), false)
  }
  assert.equal(verification.verify('admin-session', 'admin@example.com', scope, delivered), false)
})

test('limits email sends per administrator session', async () => {
  const verification = new FreshStartEmailVerification(() => 1_000)
  const deliver = async (): Promise<void> => undefined
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await verification.issue('admin-session', 'admin@example.com', scope, deliver)
  }
  await assert.rejects(
    verification.issue('admin-session', 'admin@example.com', scope, deliver),
    /Too many verification emails/
  )
  await assert.doesNotReject(verification.issue('another-session', 'admin@example.com', scope, deliver))
})

test('does not install a new challenge when email delivery fails', async () => {
  const verification = new FreshStartEmailVerification(() => 1_000)
  await assert.rejects(
    verification.issue('admin-session', 'admin@example.com', scope, async () => {
      throw new Error('SMTP unavailable')
    }),
    /SMTP unavailable/
  )
  assert.equal(verification.verify('admin-session', 'admin@example.com', scope, '123456'), false)
})

test('a failed resend invalidates the previously delivered code', async () => {
  const verification = new FreshStartEmailVerification(() => 1_000)
  let firstCode = ''
  await verification.issue('admin-session', 'admin@example.com', scope, async (_recipient, code) => {
    firstCode = code
  })
  await assert.rejects(
    verification.issue('admin-session', 'admin@example.com', scope, async () => {
      throw new Error('SMTP unavailable')
    }),
    /SMTP unavailable/
  )
  assert.equal(verification.verify('admin-session', 'admin@example.com', scope, firstCode), false)
})

test('invalidates outstanding challenges on request', async () => {
  const verification = new FreshStartEmailVerification(() => 1_000)
  let delivered = ''
  await verification.issue('admin-session', 'admin@example.com', scope, async (_recipient, code) => {
    delivered = code
  })
  verification.invalidate('admin-session')
  assert.equal(verification.verify('admin-session', 'admin@example.com', scope, delivered), false)
})

test('rejects invalid email addresses, missing sessions and invalid database fingerprints', async () => {
  const verification = new FreshStartEmailVerification(() => 1_000)
  const deliver = async (): Promise<void> => undefined
  await assert.rejects(verification.issue('', 'admin@example.com', scope, deliver), /authenticated administrator/)
  await assert.rejects(verification.issue('admin-session', 'not-an-email', scope, deliver), /valid administrator email/)
  await assert.rejects(verification.issue('admin-session', 'admin@example.com', { ...scope, databaseFingerprint: 'bad' }, deliver), /verification scope/)
})


test('email verification grants a short-lived single-use authorization bound to the same session and database', async () => {
  const now = 50_000
  const verification = new FreshStartEmailVerification(() => now)
  let delivered = ''
  await verification.issue('admin-session', 'admin@example.com', scope, async (_recipient, code) => {
    delivered = code
  })

  assert.equal(verification.verifyAndAuthorize('other-session', 'admin@example.com', scope, delivered), false)
  assert.equal(verification.verifyAndAuthorize('admin-session', 'admin@example.com', { ...scope, databaseFingerprint: 'b'.repeat(64) }, delivered), false)
  assert.equal(verification.verifyAndAuthorize('admin-session', 'admin@example.com', scope, delivered), true)
  assert.equal(verification.consumeAuthorization('other-session', scope), false)
  assert.equal(verification.consumeAuthorization('admin-session', { ...scope, databaseFingerprint: 'b'.repeat(64) }), false)
  assert.equal(verification.consumeAuthorization('admin-session', scope), false, 'a mismatched attempt consumes the authorization')
})

test('reset authorization expires after three minutes and can be consumed only once', async () => {
  let now = 70_000
  const verification = new FreshStartEmailVerification(() => now)
  let delivered = ''
  await verification.issue('admin-session', 'admin@example.com', scope, async (_recipient, code) => {
    delivered = code
  })
  assert.equal(verification.verifyAndAuthorize('admin-session', 'admin@example.com', scope, delivered), true)
  assert.equal(verification.consumeAuthorization('admin-session', scope), true)
  assert.equal(verification.consumeAuthorization('admin-session', scope), false)

  await verification.issue('admin-session', 'admin@example.com', scope, async (_recipient, code) => {
    delivered = code
  })
  assert.equal(verification.verifyAndAuthorize('admin-session', 'admin@example.com', scope, delivered), true)
  now += 3 * 60 * 1000
  assert.equal(verification.consumeAuthorization('admin-session', scope), false)
})

test('a new verification email and explicit invalidation revoke prior reset authorization', async () => {
  const verification = new FreshStartEmailVerification(() => 90_000)
  let delivered = ''
  const deliver = async (_recipient: string, code: string): Promise<void> => { delivered = code }
  await verification.issue('admin-session', 'admin@example.com', scope, deliver)
  assert.equal(verification.verifyAndAuthorize('admin-session', 'admin@example.com', scope, delivered), true)
  await verification.issue('admin-session', 'admin@example.com', scope, deliver)
  assert.equal(verification.consumeAuthorization('admin-session', scope), false)
  assert.equal(verification.verifyAndAuthorize('admin-session', 'admin@example.com', scope, delivered), true)
  verification.invalidate('admin-session')
  assert.equal(verification.consumeAuthorization('admin-session', scope), false)
})


test('ending an administrator session revokes its pending fresh-start authorization', async () => {
  const sessionId = 'fresh-start-session-revocation-test'
  let delivered = ''
  await freshStartEmailVerification.issue(sessionId, 'admin@example.com', scope, async (_recipient, code) => {
    delivered = code
  })
  assert.equal(freshStartEmailVerification.verifyAndAuthorize(sessionId, 'admin@example.com', scope, delivered), true)
  invalidateFreshStartSession(sessionId)
  assert.equal(freshStartEmailVerification.consumeAuthorization(sessionId, scope), false)
})

test('fingerprints shared reset authorization against business state, not volatile sync state', () => {
  const state: Record<string, unknown[]> = {
    users: [{ id: 1, username: 'admin', password_hash: 'hash' }],
    business_profile: [{ id: 1, email: 'admin@example.com' }],
    business_days: [],
    daily_transactions: [],
    daily_expenses: [],
    bill_payments: [],
    orders: []
  }
  let syncRevision = 1
  const database = {
    serialize: () => Buffer.from(String(syncRevision)),
    prepare: (sql: string) => ({
      all: (..._parameters: unknown[]) => {
        if (sql.includes('FROM app_settings')) return [{ setting_key: 'sync_device_id', setting_value: 'device-a' }]
        const table = Object.keys(state).find(name => sql.includes('FROM ' + name))
        return table ? state[table] : []
      }
    })
  }
  const before = fingerprintFreshStartDatabase(database)
  syncRevision += 1
  assert.equal(fingerprintFreshStartDatabase(database), before)
  state.business_days.push({ id: 1, ethiopian_year: 2019, ethiopian_month: 1, ethiopian_day: 1 })
  assert.notEqual(fingerprintFreshStartDatabase(database), before)
})

test('issues and verifies an email challenge for the shared-workspace reset operation', async () => {
  const verification = new FreshStartEmailVerification(() => 2_000)
  const sharedScope: FreshStartChallengeScope = {
    operation: 'start-shared-workspace-reset',
    databaseFingerprint: 'b'.repeat(64)
  }
  let delivered = ''
  await verification.issue('admin-session', 'admin@example.com', sharedScope, async (_recipient, code) => {
    delivered = code
  })
  assert.equal(verification.verify('admin-session', 'admin@example.com', sharedScope, delivered), true)
})
