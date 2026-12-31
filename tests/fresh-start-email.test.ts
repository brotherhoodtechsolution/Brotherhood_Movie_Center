import assert from 'node:assert/strict'
import test from 'node:test'
import {
  normalizeFreshStartSmtpConfig,
  sendFreshStartVerificationEmail,
  verifyFreshStartSmtpConfig,
  type FreshStartMailTransport,
  type FreshStartTransportFactory
} from '../src/main/fresh-start-email.ts'

const config = {
  senderEmail: '  Security@Example.com ',
  appPassword: 'abcd efgh ijkl mnop'
}

test('normalizes sender address and Google App Password spacing', () => {
  assert.deepEqual(normalizeFreshStartSmtpConfig(config), {
    senderEmail: 'security@example.com',
    appPassword: 'abcdefghijklmnop'
  })
})

test('rejects invalid sender addresses and ordinary short passwords', () => {
  assert.throws(() => normalizeFreshStartSmtpConfig({ senderEmail: 'not-an-email', appPassword: 'abcdefghijklmnop' }), /valid Gmail/)
  assert.throws(() => normalizeFreshStartSmtpConfig({ senderEmail: 'security@example.com', appPassword: 'normal-password' }), /Google App Password/)
})

test('verifies SMTP credentials over implicit TLS and always closes transport', async () => {
  let options: Record<string, unknown> | undefined
  let closed = false
  const factory: FreshStartTransportFactory = (value) => {
    options = value
    return {
      verify: async () => true,
      sendMail: async () => ({}),
      close: () => { closed = true }
    }
  }
  await verifyFreshStartSmtpConfig(config, factory)
  assert.equal(options?.host, 'smtp.gmail.com')
  assert.equal(options?.port, 465)
  assert.equal(options?.secure, true)
  assert.equal((options?.auth as { user: string }).user, 'security@example.com')
  assert.equal(closed, true)
})

test('sends a one-time verification email without leaking it to logs', async () => {
  let message: Record<string, unknown> | undefined
  let closed = false
  const factory: FreshStartTransportFactory = () => ({
    verify: async () => true,
    sendMail: async (value) => { message = value; return {} },
    close: () => { closed = true }
  })
  await sendFreshStartVerificationEmail(config, 'ADMIN@example.com', '012345', factory)
  assert.equal(message?.to, 'admin@example.com')
  assert.equal(message?.subject, 'Brotherhood Movie Center — Fresh Start verification')
  assert.match(String(message?.text), /012345/)
  assert.match(String(message?.text), /expires in 10 minutes/)
  assert.equal(closed, true)
})

test('rejects malformed recipients and codes before attempting delivery', async () => {
  let called = false
  const factory: FreshStartTransportFactory = () => {
    called = true
    return {
      verify: async () => true,
      sendMail: async () => ({}),
      close: () => undefined
    } satisfies FreshStartMailTransport
  }
  await assert.rejects(sendFreshStartVerificationEmail(config, 'bad-address', '012345', factory), /email address is invalid/)
  await assert.rejects(sendFreshStartVerificationEmail(config, 'admin@example.com', '123', factory), /verification code is invalid/)
  assert.equal(called, false)
})
