import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import {
  assertValidSyncBootstrapSnapshot,
  type SyncBootstrapSnapshot
} from './sync-bootstrap.ts'

const FORMAT = 'BMC-SYNC-BOOTSTRAP'
const VERSION = 1
const ALGORITHM = 'aes-256-gcm'
const NONCE_BYTES = 12
const TAG_BYTES = 16
const KEY_BYTES = 32
const MAX_PLAINTEXT_BYTES = 256 * 1024 * 1024
const MAX_PACKAGE_BYTES = 352 * 1024 * 1024
const AAD = Buffer.from(FORMAT + ':' + VERSION + ':' + ALGORITHM, 'utf8')

interface EncryptedPackageEnvelope {
  format: typeof FORMAT
  version: typeof VERSION
  algorithm: typeof ALGORITHM
  nonce: string
  authTag: string
  ciphertext: string
}

function assertKey(key: Uint8Array): Buffer {
  if (!(key instanceof Uint8Array) || key.byteLength !== KEY_BYTES) {
    throw new Error('Bootstrap encryption key must be exactly 32 bytes.')
  }
  return Buffer.from(key)
}

function decodeBase64(value: unknown, expectedBytes: number | null, label: string): Buffer {
  if (typeof value !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    throw new Error('Encrypted bootstrap package has an invalid ' + label + '.')
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.toString('base64') !== value || (expectedBytes !== null && decoded.length !== expectedBytes)) {
    throw new Error('Encrypted bootstrap package has an invalid ' + label + '.')
  }
  return decoded
}

function parseEnvelope(packageBytes: Uint8Array): EncryptedPackageEnvelope {
  if (!(packageBytes instanceof Uint8Array) || packageBytes.byteLength === 0 ||
      packageBytes.byteLength > MAX_PACKAGE_BYTES) {
    throw new Error('Encrypted bootstrap package size is invalid.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(packageBytes).toString('utf8'))
  } catch {
    throw new Error('Encrypted bootstrap package is not a valid package file.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Encrypted bootstrap package header is invalid.')
  }
  const value = parsed as Record<string, unknown>
  const expectedKeys = ['format', 'version', 'algorithm', 'nonce', 'authTag', 'ciphertext']
  if (Object.keys(value).sort().join(',') !== expectedKeys.sort().join(',') ||
      value.format !== FORMAT || value.version !== VERSION || value.algorithm !== ALGORITHM) {
    throw new Error('Encrypted bootstrap package format or version is unsupported.')
  }
  decodeBase64(value.nonce, NONCE_BYTES, 'nonce')
  decodeBase64(value.authTag, TAG_BYTES, 'authentication tag')
  const ciphertext = decodeBase64(value.ciphertext, null, 'encrypted content')
  if (ciphertext.length === 0 || ciphertext.length > MAX_PLAINTEXT_BYTES) {
    throw new Error('Encrypted bootstrap package content size is invalid.')
  }
  return value as unknown as EncryptedPackageEnvelope
}

/** Generates a high-entropy 256-bit key. Keep it separate from the encrypted package. */
export function createSyncBootstrapEncryptionKey(): Buffer {
  return randomBytes(KEY_BYTES)
}

/**
 * Encrypts a validated snapshot. The returned bytes contain no plaintext business
 * records; the caller must transfer/store the key through a separate trusted channel.
 */
export function encryptSyncBootstrapPackage(
  snapshot: SyncBootstrapSnapshot,
  encryptionKey: Uint8Array
): Buffer {
  assertValidSyncBootstrapSnapshot(snapshot)
  const key = assertKey(encryptionKey)
  try {
    const plaintext = Buffer.from(JSON.stringify(snapshot), 'utf8')
    try {
      if (plaintext.length === 0 || plaintext.length > MAX_PLAINTEXT_BYTES) {
        throw new Error('Bootstrap snapshot exceeds the supported encrypted package size.')
      }
      const nonce = randomBytes(NONCE_BYTES)
      const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES })
      cipher.setAAD(AAD)
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
      const envelope: EncryptedPackageEnvelope = {
        format: FORMAT,
        version: VERSION,
        algorithm: ALGORITHM,
        nonce: nonce.toString('base64'),
        authTag: cipher.getAuthTag().toString('base64'),
        ciphertext: ciphertext.toString('base64')
      }
      return Buffer.from(JSON.stringify(envelope), 'utf8')
    } finally {
      plaintext.fill(0)
    }
  } finally {
    key.fill(0)
  }
}

/** Decrypts and validates an authenticated package before it can reach the importer. */
export function decryptSyncBootstrapPackage(
  packageBytes: Uint8Array,
  encryptionKey: Uint8Array
): SyncBootstrapSnapshot {
  const envelope = parseEnvelope(packageBytes)
  const key = assertKey(encryptionKey)
  try {
    const nonce = decodeBase64(envelope.nonce, NONCE_BYTES, 'nonce')
    const authTag = decodeBase64(envelope.authTag, TAG_BYTES, 'authentication tag')
    const ciphertext = decodeBase64(envelope.ciphertext, null, 'encrypted content')
    let plaintext: Buffer
    try {
      const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES })
      decipher.setAAD(AAD)
      decipher.setAuthTag(authTag)
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
    } catch {
      throw new Error('Bootstrap package authentication failed. The key is incorrect or the package was altered.')
    }
    if (plaintext.length === 0 || plaintext.length > MAX_PLAINTEXT_BYTES) {
      plaintext.fill(0)
      throw new Error('Decrypted bootstrap snapshot size is invalid.')
    }
    let snapshot: unknown
    try {
      snapshot = JSON.parse(plaintext.toString('utf8'))
    } catch {
      throw new Error('Decrypted bootstrap snapshot is not valid JSON.')
    } finally {
      plaintext.fill(0)
    }
    assertValidSyncBootstrapSnapshot(snapshot)
    return snapshot
  } finally {
    key.fill(0)
  }
}
