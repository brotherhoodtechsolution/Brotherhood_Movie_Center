import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'

const FORMAT = 'BMC-SYNC-BOOTSTRAP-KEY'
const VERSION = 2
const ALGORITHM = 'aes-256-gcm'
const KEY_BYTES = 32
const NONCE_BYTES = 12
const SALT_BYTES = 32
const TAG_BYTES = 16
const MAX_ENVELOPE_BYTES = 16 * 1024
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const INFO_PREFIX = Buffer.from('BMC-SYNC-BOOTSTRAP-KEY-WRAP-V2:', 'utf8')

export interface SyncBootstrapKeyContext {
  snapshotId: string
  sourceDeviceId: string
  sourceCredentialId: string
  recipientDeviceId: string
  sourceLastSequence: number
  encryptedPackageSha256: string
}

interface SyncBootstrapKeyEnvelope extends SyncBootstrapKeyContext {
  format: typeof FORMAT
  version: typeof VERSION
  algorithm: typeof ALGORITHM
  salt: string
  nonce: string
  authTag: string
  wrappedKey: string
}

function validateContext(value: SyncBootstrapKeyContext): void {
  if (!value || typeof value !== 'object' ||
      !UUID_PATTERN.test(value.snapshotId) ||
      !UUID_PATTERN.test(value.sourceDeviceId) ||
      !UUID_PATTERN.test(value.sourceCredentialId) ||
      !UUID_PATTERN.test(value.recipientDeviceId) ||
      value.sourceDeviceId === value.recipientDeviceId ||
      !Number.isSafeInteger(value.sourceLastSequence) || value.sourceLastSequence < 0 ||
      !SHA256_PATTERN.test(value.encryptedPackageSha256)) {
    throw new Error('Bootstrap key handoff context is invalid.')
  }
}

function decodeBase64(value: unknown, expectedBytes: number, label: string): Buffer {
  if (typeof value !== 'string' ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('Bootstrap key envelope ' + label + ' is invalid.')
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.length !== expectedBytes || decoded.toString('base64') !== value) {
    decoded.fill(0)
    throw new Error('Bootstrap key envelope ' + label + ' is invalid.')
  }
  return decoded
}

function associatedData(context: SyncBootstrapKeyContext): Buffer {
  return Buffer.from(JSON.stringify([
    FORMAT, VERSION, ALGORITHM, context.snapshotId, context.sourceDeviceId,
    context.sourceCredentialId, context.recipientDeviceId, context.sourceLastSequence, context.encryptedPackageSha256
  ]), 'utf8')
}

function deriveWrappingKey(pairingSecret: Buffer, salt: Buffer, context: SyncBootstrapKeyContext): Buffer {
  const info = Buffer.concat([INFO_PREFIX, associatedData(context)])
  try {
    return Buffer.from(hkdfSync('sha256', pairingSecret, salt, info, KEY_BYTES))
  } finally {
    info.fill(0)
  }
}

/**
 * Wraps the random AES-256-GCM snapshot key using the authenticated pairing
 * secret. The context is authenticated as AEAD associated data so a key cannot
 * be replayed for another peer, snapshot, baseline sequence, or package digest.
 * Callers must obtain pairingSecret through getApprovedBootstrapPairingSecret.
 */
export function createSyncBootstrapKeyEnvelope(
  snapshotKey: Uint8Array,
  pairingSecret: Uint8Array,
  context: SyncBootstrapKeyContext
): Buffer {
  validateContext(context)
  if (!(snapshotKey instanceof Uint8Array) || snapshotKey.byteLength !== KEY_BYTES ||
      !(pairingSecret instanceof Uint8Array) || pairingSecret.byteLength !== KEY_BYTES) {
    throw new Error('Bootstrap snapshot key and pairing secret must each be exactly 32 bytes.')
  }
  const secret = Buffer.from(pairingSecret)
  const key = Buffer.from(snapshotKey)
  const salt = randomBytes(SALT_BYTES)
  const nonce = randomBytes(NONCE_BYTES)
  const aad = associatedData(context)
  let wrappingKey: Buffer | undefined
  let wrapped: Buffer | undefined
  try {
    wrappingKey = deriveWrappingKey(secret, salt, context)
    const cipher = createCipheriv(ALGORITHM, wrappingKey, nonce, { authTagLength: TAG_BYTES })
    cipher.setAAD(aad)
    wrapped = Buffer.concat([cipher.update(key), cipher.final()])
    const envelope: SyncBootstrapKeyEnvelope = {
      format: FORMAT,
      version: VERSION,
      algorithm: ALGORITHM,
      ...context,
      salt: salt.toString('base64'),
      nonce: nonce.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
      wrappedKey: wrapped.toString('base64')
    }
    return Buffer.from(JSON.stringify(envelope), 'utf8')
  } finally {
    secret.fill(0)
    key.fill(0)
    salt.fill(0)
    nonce.fill(0)
    aad.fill(0)
    wrappingKey?.fill(0)
    wrapped?.fill(0)
  }
}

/**
 * Opens a key envelope only when the caller has already authorized the peer
 * and retrieved its peer-bound pairing secret from OS secure storage.
 */
export function openSyncBootstrapKeyEnvelope(
  envelopeBytes: Uint8Array,
  pairingSecret: Uint8Array,
  expectedContext: SyncBootstrapKeyContext
): Buffer {
  validateContext(expectedContext)
  if (!(envelopeBytes instanceof Uint8Array) || envelopeBytes.byteLength < 1 ||
      envelopeBytes.byteLength > MAX_ENVELOPE_BYTES ||
      !(pairingSecret instanceof Uint8Array) || pairingSecret.byteLength !== KEY_BYTES) {
    throw new Error('Bootstrap key envelope input is invalid.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(envelopeBytes).toString('utf8'))
  } catch {
    throw new Error('Bootstrap key envelope is not valid JSON.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Bootstrap key envelope header is invalid.')
  }
  const value = parsed as Record<string, unknown>
  const expectedKeys = [
    'format', 'version', 'algorithm', 'snapshotId', 'sourceDeviceId',
    'sourceCredentialId', 'recipientDeviceId', 'sourceLastSequence', 'encryptedPackageSha256',
    'salt', 'nonce', 'authTag', 'wrappedKey'
  ]
  if (Object.keys(value).sort().join(',') !== expectedKeys.sort().join(',') ||
      value.format !== FORMAT || value.version !== VERSION || value.algorithm !== ALGORITHM ||
      value.snapshotId !== expectedContext.snapshotId ||
      value.sourceDeviceId !== expectedContext.sourceDeviceId ||
      value.sourceCredentialId !== expectedContext.sourceCredentialId ||
      value.recipientDeviceId !== expectedContext.recipientDeviceId ||
      value.sourceLastSequence !== expectedContext.sourceLastSequence ||
      value.encryptedPackageSha256 !== expectedContext.encryptedPackageSha256) {
    throw new Error('Bootstrap key envelope does not match the expected snapshot and peer.')
  }
  let salt: Buffer | undefined
  let nonce: Buffer | undefined
  let authTag: Buffer | undefined
  let wrappedKey: Buffer | undefined
  const secret = Buffer.from(pairingSecret)
  const aad = associatedData(expectedContext)
  let wrappingKey: Buffer | undefined
  try {
    salt = decodeBase64(value.salt, SALT_BYTES, 'salt')
    nonce = decodeBase64(value.nonce, NONCE_BYTES, 'nonce')
    authTag = decodeBase64(value.authTag, TAG_BYTES, 'authentication tag')
    wrappedKey = decodeBase64(value.wrappedKey, KEY_BYTES, 'wrapped key')
    wrappingKey = deriveWrappingKey(secret, salt, expectedContext)
    const decipher = createDecipheriv(ALGORITHM, wrappingKey, nonce, { authTagLength: TAG_BYTES })
    decipher.setAAD(aad)
    decipher.setAuthTag(authTag)
    const snapshotKey = Buffer.concat([decipher.update(wrappedKey), decipher.final()])
    if (snapshotKey.length !== KEY_BYTES) {
      snapshotKey.fill(0)
      throw new Error('Unwrapped bootstrap snapshot key has an invalid length.')
    }
    return snapshotKey
  } catch {
    throw new Error('Bootstrap key envelope authentication failed. The pairing secret is incorrect or the envelope was altered.')
  } finally {
    salt?.fill(0)
    nonce?.fill(0)
    authTag?.fill(0)
    wrappedKey?.fill(0)
    secret.fill(0)
    aad.fill(0)
    wrappingKey?.fill(0)
  }
}
