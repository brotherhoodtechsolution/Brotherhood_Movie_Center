import {
  createHash,
  createPublicKey,
  verify as cryptoVerify,
} from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  signLocalDeviceMessage,
  verifyDeviceMessage,
  type SecureStorageAdapter
} from './sync-device-key-storage.ts'

const IDENTITY_PROOF_VERSION = 1 as const
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/
const MAX_TRANSCRIPT_BYTES = 1024 * 1024
const SIGNATURE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')

export type PairingIdentityStage = 'offer' | 'response' | 'confirmation' | 'acknowledgement'

export interface PairingIdentityProof {
  version: typeof IDENTITY_PROOF_VERSION
  stage: PairingIdentityStage
  deviceId: string
  publicKeyDerBase64: string
  keyFingerprint: string
  transcriptSha256: string
  signature: string
}

function canonicalMessage(
  stage: PairingIdentityStage,
  deviceId: string,
  keyFingerprint: string,
  transcriptSha256: string
): Buffer {
  return Buffer.from(JSON.stringify([
    'BMC-SYNC-PAIRING-IDENTITY',
    IDENTITY_PROOF_VERSION,
    stage,
    deviceId,
    keyFingerprint,
    transcriptSha256
  ]), 'utf8')
}

function validateTranscript(transcript: Uint8Array): Buffer {
  if (!(transcript instanceof Uint8Array) || transcript.byteLength === 0 ||
      transcript.byteLength > MAX_TRANSCRIPT_BYTES) {
    throw new Error('Pairing identity transcript must contain between 1 byte and 1 MiB.')
  }
  return Buffer.from(transcript)
}

function parseProof(value: unknown): PairingIdentityProof | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const proof = value as Record<string, unknown>
  if (proof.version !== IDENTITY_PROOF_VERSION ||
      !['offer', 'response', 'confirmation', 'acknowledgement'].includes(String(proof.stage)) ||
      typeof proof.deviceId !== 'string' || !DEVICE_ID_PATTERN.test(proof.deviceId) ||
      typeof proof.publicKeyDerBase64 !== 'string' ||
      typeof proof.keyFingerprint !== 'string' || !FINGERPRINT_PATTERN.test(proof.keyFingerprint) ||
      typeof proof.transcriptSha256 !== 'string' || !FINGERPRINT_PATTERN.test(proof.transcriptSha256) ||
      typeof proof.signature !== 'string' || !SIGNATURE_PATTERN.test(proof.signature)) {
    return null
  }
  return proof as unknown as PairingIdentityProof
}

/**
 * Creates a stage-specific proof over the exact pairing transcript using the
 * installation's long-term Ed25519 key. The private key remains in safeStorage.
 */
export async function createPairingIdentityProof(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  stage: PairingIdentityStage,
  transcript: Uint8Array,
  platform: NodeJS.Platform = process.platform
): Promise<PairingIdentityProof> {
  if (!['offer', 'response', 'confirmation', 'acknowledgement'].includes(stage)) {
    throw new Error('Pairing identity stage is invalid.')
  }
  const transcriptBytes = validateTranscript(transcript)
  try {
    const device = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!device?.setting_value || !DEVICE_ID_PATTERN.test(device.setting_value)) {
      throw new Error('Local device identity is missing or invalid.')
    }
    const credential = db.prepare(`
      SELECT public_key_der_base64, key_fingerprint_sha256
      FROM device_credentials
      WHERE device_id = ? AND status = 'active'
    `).get(device.setting_value) as {
      public_key_der_base64: string
      key_fingerprint_sha256: string
    } | undefined
    if (!credential) throw new Error('Local active signing credential is missing.')
    const digest = createHash('sha256').update(transcriptBytes).digest('hex')
    const message = canonicalMessage(stage, device.setting_value, credential.key_fingerprint_sha256, digest)
    const signature = await signLocalDeviceMessage(
      db, safeStorage, storageDirectory, message, platform
    )
    return {
      version: IDENTITY_PROOF_VERSION,
      stage,
      deviceId: device.setting_value,
      publicKeyDerBase64: credential.public_key_der_base64,
      keyFingerprint: credential.key_fingerprint_sha256,
      transcriptSha256: digest,
      signature
    }
  } finally {
    transcriptBytes.fill(0)
  }
}

/**
 * Verifies proof-of-possession against the public key carried in the proof.
 * For first-time pairing this authenticates key possession, not trust: the
 * caller must still require explicit approval before registering the peer.
 */
export function verifyPairingIdentityProof(
  value: unknown,
  expectedStage: PairingIdentityStage,
  transcript: Uint8Array,
  expectedDeviceId: string
): boolean {
  if (typeof expectedDeviceId !== 'string' || !DEVICE_ID_PATTERN.test(expectedDeviceId)) return false
  const proof = parseProof(value)
  if (!proof || proof.stage !== expectedStage || proof.deviceId !== expectedDeviceId) return false
  let transcriptBytes: Buffer
  try {
    transcriptBytes = validateTranscript(transcript)
  } catch {
    return false
  }
  let message: Buffer | undefined
  let signedPayload: Buffer | undefined
  try {
    const digest = createHash('sha256').update(transcriptBytes).digest('hex')
    if (digest !== proof.transcriptSha256) return false
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(proof.publicKeyDerBase64)) return false
    const der = Buffer.from(proof.publicKeyDerBase64, 'base64')
    if (!der.length || der.toString('base64') !== proof.publicKeyDerBase64) return false
    const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' })
    if (publicKey.asymmetricKeyType !== 'ed25519') return false
    const fingerprint = createHash('sha256').update(der).digest('hex')
    if (fingerprint !== proof.keyFingerprint) return false
    message = canonicalMessage(proof.stage, proof.deviceId, proof.keyFingerprint, digest)
    signedPayload = Buffer.concat([SIGNATURE_CONTEXT, message])
    const signature = Buffer.from(proof.signature, 'base64url')
    if (signature.toString('base64url') !== proof.signature || signature.length !== 64) return false
    try {
      return cryptoVerify(null, signedPayload, publicKey, signature)
    } finally {
      signature.fill(0)
    }
  } catch {
    return false
  } finally {
    transcriptBytes.fill(0)
    message?.fill(0)
    signedPayload?.fill(0)
  }
}

/** Verifies a pairing proof and confirms that its identity is already trusted in this database. */
export function verifyRegisteredPairingIdentityProof(
  db: Database.Database,
  value: unknown,
  expectedStage: PairingIdentityStage,
  transcript: Uint8Array
): boolean {
  const proof = parseProof(value)
  if (!proof || !verifyPairingIdentityProof(value, expectedStage, transcript, proof.deviceId)) return false
  const credential = db.prepare(`
    SELECT key_fingerprint_sha256
    FROM device_credentials
    WHERE device_id = ? AND status = 'active'
  `).get(proof.deviceId) as { key_fingerprint_sha256: string } | undefined
  if (!credential || credential.key_fingerprint_sha256 !== proof.keyFingerprint) return false
  const transcriptBytes = validateTranscript(transcript)
  try {
    const message = canonicalMessage(
      proof.stage,
      proof.deviceId,
      proof.keyFingerprint,
      proof.transcriptSha256
    )
    return verifyDeviceMessage(db, proof.deviceId, message, proof.signature)
  } finally {
    transcriptBytes.fill(0)
  }
}
