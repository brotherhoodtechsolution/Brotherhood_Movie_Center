import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  type KeyObject
} from 'node:crypto'

const FORMAT = 'BMC-ACCOUNT-CREDENTIAL-ENVELOPE'
const VERSION = 1
const ALGORITHM = 'X25519-HKDF-SHA256-AES-256-GCM'
const KEY_BYTES = 32
const SALT_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
const MAX_PLAINTEXT_BYTES = 256 * 1024
const MAX_ENVELOPE_BYTES = 384 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const INFO_PREFIX = Buffer.from('BMC-ACCOUNT-CREDENTIAL-ENVELOPE-V1:', 'utf8')

export interface AccountCredentialEnvelopeContext {
  workspaceId: string
  senderDeviceId: string
  recipientDeviceId: string
  accountSyncId: string
  revision: number
}

interface AccountCredentialEnvelope extends AccountCredentialEnvelopeContext {
  format: typeof FORMAT
  version: typeof VERSION
  algorithm: typeof ALGORITHM
  ephemeralPublicKeyDerBase64: string
  saltBase64: string
  nonceBase64: string
  authTagBase64: string
  ciphertextBase64: string
}

export interface AccountEncryptionKeyPair {
  publicKeyDerBase64: string
  privateKey: KeyObject
}

/** Creates an X25519 recipient key pair. Persist the private key only through OS-backed secure storage. */
export function createAccountEncryptionKeyPair(): AccountEncryptionKeyPair {
  const pair = generateKeyPairSync('x25519')
  return {
    publicKeyDerBase64: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    privateKey: pair.privateKey
  }
}

function validateContext(value: AccountCredentialEnvelopeContext): void {
  if (!value || typeof value !== 'object' ||
      !UUID.test(value.workspaceId) ||
      !UUID.test(value.senderDeviceId) ||
      !UUID.test(value.recipientDeviceId) ||
      value.senderDeviceId === value.recipientDeviceId ||
      !UUID.test(value.accountSyncId) ||
      !Number.isSafeInteger(value.revision) || value.revision < 1) {
    throw new Error('Account credential encryption context is invalid.')
  }
}

function decodeBase64(value: unknown, expectedBytes: number | null, label: string): Buffer {
  if (typeof value !== 'string' ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('Account credential envelope ' + label + ' is invalid.')
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.toString('base64') !== value ||
      (expectedBytes !== null && decoded.length !== expectedBytes)) {
    decoded.fill(0)
    throw new Error('Account credential envelope ' + label + ' is invalid.')
  }
  return decoded
}

function parseX25519PublicKey(encoded: string): KeyObject {
  const der = decodeBase64(encoded, null, 'recipient public key')
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'x25519') {
      throw new Error('Recipient encryption key must use X25519.')
    }
    return key
  } finally {
    der.fill(0)
  }
}

function contextBytes(context: AccountCredentialEnvelopeContext): Buffer {
  return Buffer.from(JSON.stringify([
    FORMAT,
    VERSION,
    ALGORITHM,
    context.workspaceId,
    context.senderDeviceId,
    context.recipientDeviceId,
    context.accountSyncId,
    context.revision
  ]), 'utf8')
}

function deriveAeadKey(sharedSecret: Buffer, salt: Buffer, context: AccountCredentialEnvelopeContext): Buffer {
  const contextInfo = Buffer.concat([INFO_PREFIX, contextBytes(context)])
  try {
    return Buffer.from(hkdfSync('sha256', sharedSecret, salt, contextInfo, KEY_BYTES))
  } finally {
    contextInfo.fill(0)
  }
}

function encodeEnvelope(value: AccountCredentialEnvelope): Buffer {
  const encoded = Buffer.from(JSON.stringify(value), 'utf8')
  if (encoded.length > MAX_ENVELOPE_BYTES) {
    encoded.fill(0)
    throw new Error('Account credential envelope exceeds the supported size.')
  }
  return encoded
}

/**
 * Encrypts an account credential payload to one exact recipient. The caller must
 * authenticate the sender and recipient public-key binding separately; this
 * envelope provides confidentiality and context integrity, not sender identity.
 */
export function sealAccountCredentialEnvelope(input: {
  plaintext: Uint8Array
  recipientPublicKeyDerBase64: string
  context: AccountCredentialEnvelopeContext
}): Buffer {
  validateContext(input.context)
  if (!(input.plaintext instanceof Uint8Array) ||
      input.plaintext.byteLength < 1 || input.plaintext.byteLength > MAX_PLAINTEXT_BYTES) {
    throw new Error('Account credential payload size is invalid.')
  }

  const recipientPublicKey = parseX25519PublicKey(input.recipientPublicKeyDerBase64)
  const ephemeral = generateKeyPairSync('x25519')
  const sharedSecret = diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: recipientPublicKey
  })
  const salt = randomBytes(SALT_BYTES)
  const nonce = randomBytes(NONCE_BYTES)
  const aad = contextBytes(input.context)
  let aeadKey: Buffer | undefined
  let ciphertext: Buffer | undefined

  try {
    aeadKey = deriveAeadKey(sharedSecret, salt, input.context)
    const cipher = createCipheriv('aes-256-gcm', aeadKey, nonce, { authTagLength: TAG_BYTES })
    cipher.setAAD(aad)
    ciphertext = Buffer.concat([cipher.update(input.plaintext), cipher.final()])

    return encodeEnvelope({
      format: FORMAT,
      version: VERSION,
      algorithm: ALGORITHM,
      ...input.context,
      ephemeralPublicKeyDerBase64: ephemeral.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      saltBase64: salt.toString('base64'),
      nonceBase64: nonce.toString('base64'),
      authTagBase64: cipher.getAuthTag().toString('base64'),
      ciphertextBase64: ciphertext.toString('base64')
    })
  } finally {
    sharedSecret.fill(0)
    salt.fill(0)
    nonce.fill(0)
    aad.fill(0)
    aeadKey?.fill(0)
    ciphertext?.fill(0)
  }
}

function parseEnvelope(bytes: Uint8Array, expected: AccountCredentialEnvelopeContext): AccountCredentialEnvelope {
  validateContext(expected)
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > MAX_ENVELOPE_BYTES) {
    throw new Error('Account credential envelope size is invalid.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    throw new Error('Account credential envelope is not valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Account credential envelope header is invalid.')
  }
  const value = parsed as Record<string, unknown>
  const expectedKeys = [
    'format', 'version', 'algorithm', 'workspaceId', 'senderDeviceId',
    'recipientDeviceId', 'accountSyncId', 'revision', 'ephemeralPublicKeyDerBase64',
    'saltBase64', 'nonceBase64', 'authTagBase64', 'ciphertextBase64'
  ].sort()
  if (Object.keys(value).sort().join(',') !== expectedKeys.join(',') ||
      value.format !== FORMAT || value.version !== VERSION || value.algorithm !== ALGORITHM ||
      value.workspaceId !== expected.workspaceId ||
      value.senderDeviceId !== expected.senderDeviceId ||
      value.recipientDeviceId !== expected.recipientDeviceId ||
      value.accountSyncId !== expected.accountSyncId ||
      value.revision !== expected.revision) {
    throw new Error('Account credential envelope does not match the expected workspace, devices, account, or revision.')
  }
  return value as unknown as AccountCredentialEnvelope
}

/** Opens an envelope only with the private key belonging to the expected recipient. */
export function openAccountCredentialEnvelope(input: {
  envelopeBytes: Uint8Array
  recipientPrivateKey: KeyObject
  expectedContext: AccountCredentialEnvelopeContext
}): Buffer {
  const envelope = parseEnvelope(input.envelopeBytes, input.expectedContext)
  if (!input.recipientPrivateKey || input.recipientPrivateKey.asymmetricKeyType !== 'x25519') {
    throw new Error('Account credential recipient private key must use X25519.')
  }

  let ephemeralPublicKey: KeyObject
  try {
    const der = decodeBase64(envelope.ephemeralPublicKeyDerBase64, null, 'ephemeral public key')
    try {
      ephemeralPublicKey = createPublicKey({ key: der, format: 'der', type: 'spki' })
    } finally {
      der.fill(0)
    }
  } catch {
    throw new Error('Account credential envelope ephemeral public key is invalid.')
  }
  if (ephemeralPublicKey.asymmetricKeyType !== 'x25519') {
    throw new Error('Account credential envelope ephemeral key must use X25519.')
  }

  const salt = decodeBase64(envelope.saltBase64, SALT_BYTES, 'salt')
  const nonce = decodeBase64(envelope.nonceBase64, NONCE_BYTES, 'nonce')
  const authTag = decodeBase64(envelope.authTagBase64, TAG_BYTES, 'authentication tag')
  const ciphertext = decodeBase64(envelope.ciphertextBase64, null, 'ciphertext')
  if (ciphertext.length < 1 || ciphertext.length > MAX_PLAINTEXT_BYTES) {
    throw new Error('Account credential envelope ciphertext size is invalid.')
  }

  const sharedSecret = diffieHellman({
    privateKey: input.recipientPrivateKey,
    publicKey: ephemeralPublicKey
  })
  const aad = contextBytes(input.expectedContext)
  let aeadKey: Buffer | undefined
  try {
    aeadKey = deriveAeadKey(sharedSecret, salt, input.expectedContext)
    const decipher = createDecipheriv('aes-256-gcm', aeadKey, nonce, { authTagLength: TAG_BYTES })
    decipher.setAAD(aad)
    decipher.setAuthTag(authTag)
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    if (plaintext.length < 1 || plaintext.length > MAX_PLAINTEXT_BYTES) {
      plaintext.fill(0)
      throw new Error('Decrypted account credential payload size is invalid.')
    }
    return plaintext
  } catch {
    throw new Error('Account credential envelope authentication failed. The recipient key is incorrect or the envelope was altered.')
  } finally {
    sharedSecret.fill(0)
    salt.fill(0)
    nonce.fill(0)
    authTag.fill(0)
    ciphertext.fill(0)
    aad.fill(0)
    aeadKey?.fill(0)
  }
}
