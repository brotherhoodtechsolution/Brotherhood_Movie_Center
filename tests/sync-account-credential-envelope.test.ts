import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createAccountEncryptionKeyPair,
  openAccountCredentialEnvelope,
  sealAccountCredentialEnvelope,
  type AccountCredentialEnvelopeContext
} from '../src/main/database/sync-account-credential-envelope.ts'

const context: AccountCredentialEnvelopeContext = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  senderDeviceId: '22222222-2222-4222-8222-222222222222',
  recipientDeviceId: '33333333-3333-4333-8333-333333333333',
  accountSyncId: '44444444-4444-4444-8444-444444444444',
  revision: 1
}

test('encrypts account credentials to one exact X25519 recipient', () => {
  const recipient = createAccountEncryptionKeyPair()
  const plaintext = Buffer.from(JSON.stringify({
    username: 'cashier-one',
    passwordVerifier: 'scrypt$test-verifier',
    role: 'cashier',
    isActive: true
  }), 'utf8')
  const envelope = sealAccountCredentialEnvelope({
    plaintext,
    recipientPublicKeyDerBase64: recipient.publicKeyDerBase64,
    context
  })

  const opened = openAccountCredentialEnvelope({
    envelopeBytes: envelope,
    recipientPrivateKey: recipient.privateKey,
    expectedContext: context
  })
  try {
    assert.deepEqual(opened, plaintext)
  } finally {
    opened.fill(0)
    plaintext.fill(0)
    envelope.fill(0)
  }
})

test('rejects an account credential envelope opened by another device', () => {
  const recipient = createAccountEncryptionKeyPair()
  const other = createAccountEncryptionKeyPair()
  const envelope = sealAccountCredentialEnvelope({
    plaintext: Buffer.from('credential payload'),
    recipientPublicKeyDerBase64: recipient.publicKeyDerBase64,
    context
  })
  assert.throws(() => openAccountCredentialEnvelope({
    envelopeBytes: envelope,
    recipientPrivateKey: other.privateKey,
    expectedContext: context
  }), /authentication failed/)
  envelope.fill(0)
})

test('rejects replay under another workspace, sender, recipient, account, or revision', () => {
  const recipient = createAccountEncryptionKeyPair()
  const envelope = sealAccountCredentialEnvelope({
    plaintext: Buffer.from('credential payload'),
    recipientPublicKeyDerBase64: recipient.publicKeyDerBase64,
    context
  })
  const mismatches: AccountCredentialEnvelopeContext[] = [
    { ...context, workspaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    { ...context, senderDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' },
    { ...context, recipientDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
    { ...context, accountSyncId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' },
    { ...context, revision: 2 }
  ]
  for (const expectedContext of mismatches) {
    assert.throws(() => openAccountCredentialEnvelope({
      envelopeBytes: envelope,
      recipientPrivateKey: recipient.privateKey,
      expectedContext
    }), /does not match/)
  }
  envelope.fill(0)
})

test('rejects altered ciphertext and invalid encryption context', () => {
  const recipient = createAccountEncryptionKeyPair()
  const envelope = sealAccountCredentialEnvelope({
    plaintext: Buffer.from('credential payload'),
    recipientPublicKeyDerBase64: recipient.publicKeyDerBase64,
    context
  })
  const parsed = JSON.parse(envelope.toString('utf8')) as { ciphertextBase64: string }
  const ciphertext = Buffer.from(parsed.ciphertextBase64, 'base64')
  ciphertext[0] ^= 1
  parsed.ciphertextBase64 = ciphertext.toString('base64')
  const altered = Buffer.from(JSON.stringify(parsed), 'utf8')
  assert.throws(() => openAccountCredentialEnvelope({
    envelopeBytes: altered,
    recipientPrivateKey: recipient.privateKey,
    expectedContext: context
  }), /authentication failed/)
  assert.throws(() => sealAccountCredentialEnvelope({
    plaintext: Buffer.from('credential payload'),
    recipientPublicKeyDerBase64: recipient.publicKeyDerBase64,
    context: { ...context, revision: 0 }
  }), /context is invalid/)
  envelope.fill(0)
  altered.fill(0)
  ciphertext.fill(0)
})
