import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { signLocalDeviceMessage, verifyDeviceMessage } from './sync-device-key-storage.ts'
import type { GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation.ts'

const RESET_SIGNATURE_CONTEXT = 'BMC-WORKSPACE-RESET-RECORD-V1:' as const

export type UnsignedGoogleDriveWorkspaceResetRecord =
  Omit<GoogleDriveWorkspaceResetRecord, 'signature'>

/** Canonical JSON for the signed fields; object-key order is fixed explicitly. */
export function serializeGoogleDriveWorkspaceResetPayload(
  record: UnsignedGoogleDriveWorkspaceResetRecord
): string {
  return JSON.stringify({
    protocolVersion: record.protocolVersion,
    workspaceId: record.workspaceId,
    resetId: record.resetId,
    generation: record.generation,
    previousGeneration: record.previousGeneration,
    registryDigest: record.registryDigest,
    initiatorDeviceId: record.initiatorDeviceId,
    requiredDeviceIds: [...record.requiredDeviceIds].sort(),
    createdAt: record.createdAt
  })
}

/** Digest of the frozen active-device membership used by the reset record. */
export function createGoogleDriveWorkspaceResetRegistryDigest(activeDeviceIds: readonly string[]): string {
  if (!Array.isArray(activeDeviceIds) || activeDeviceIds.length === 0 ||
      activeDeviceIds.some(id => typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) ||
      new Set(activeDeviceIds).size !== activeDeviceIds.length) {
    throw new Error('Cannot digest an invalid or duplicate reset device registry.')
  }
  return createHash('sha256')
    .update(JSON.stringify([...activeDeviceIds].sort()), 'utf8')
    .digest('hex')
}

/** Signs a reset payload using the initiating device's Ed25519 private key. */
export function signGoogleDriveWorkspaceResetRecord(
  record: UnsignedGoogleDriveWorkspaceResetRecord,
  privateKey: KeyObject
): GoogleDriveWorkspaceResetRecord {
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Shared-workspace reset records require an Ed25519 signing key.')
  }
  const signature = sign(null, Buffer.from(serializeGoogleDriveWorkspaceResetPayload(record), 'utf8'), privateKey)
    .toString('base64url')
  return { ...record, requiredDeviceIds: [...record.requiredDeviceIds].sort(), signature }
}

/** Verifies a reset record against the registered initiating-device public key. */
export function verifyGoogleDriveWorkspaceResetRecordSignature(
  record: GoogleDriveWorkspaceResetRecord,
  publicKey: KeyObject
): boolean {
  if (publicKey.asymmetricKeyType !== 'ed25519' ||
      typeof record.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(record.signature)) {
    return false
  }
  try {
    const { signature, ...payload } = record
    return verify(
      null,
      Buffer.from(serializeGoogleDriveWorkspaceResetPayload(payload), 'utf8'),
      publicKey,
      Buffer.from(signature, 'base64url')
    )
  } catch {
    return false
  }
}


/** Signs a workspace reset record with the installation's protected device key. */
export async function signLocalGoogleDriveWorkspaceResetRecord(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  record: UnsignedGoogleDriveWorkspaceResetRecord
  platform?: NodeJS.Platform
}): Promise<GoogleDriveWorkspaceResetRecord> {
  const payload = Buffer.from(serializeGoogleDriveWorkspaceResetPayload(input.record), 'utf8')
  try {
    const signature = await signLocalDeviceMessage(
      input.db, input.safeStorage, input.storageDirectory, payload,
      input.platform ?? process.platform, RESET_SIGNATURE_CONTEXT
    )
    return { ...input.record, requiredDeviceIds: [...input.record.requiredDeviceIds].sort(), signature }
  } finally {
    payload.fill(0)
  }
}

/** Verifies a reset record using the registered active credential for its initiator. */
export function verifyGoogleDriveWorkspaceResetRecordWithDeviceRegistry(
  db: Database.Database,
  record: GoogleDriveWorkspaceResetRecord,
  now = new Date().toISOString()
): boolean {
  if (!record || typeof record.initiatorDeviceId !== 'string' ||
      typeof record.signature !== 'string') return false
  try {
    const { signature, ...payloadRecord } = record
    const payload = Buffer.from(serializeGoogleDriveWorkspaceResetPayload(payloadRecord), 'utf8')
    try {
      return verifyDeviceMessage(
        db, record.initiatorDeviceId, payload, signature, now, RESET_SIGNATURE_CONTEXT
      )
    } finally {
      payload.fill(0)
    }
  } catch {
    return false
  }
}


/**
 * Read-only verification against the active registered initiator credential.
 * Unlike the legacy verifier above, this does not update last_authenticated_at,
 * so reset authorization fingerprints remain stable while records are checked.
 */
export function verifyGoogleDriveWorkspaceResetRecordWithDeviceRegistryReadOnly(
  db: Database.Database,
  record: GoogleDriveWorkspaceResetRecord
): boolean {
  if (!record || typeof record.initiatorDeviceId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(record.initiatorDeviceId) ||
      typeof record.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(record.signature)) {
    return false
  }
  try {
    const row = db.prepare(`
      SELECT c.public_key_der_base64, c.key_fingerprint_sha256
      FROM device_credentials c
      INNER JOIN devices d ON d.id = c.device_id
      WHERE c.device_id = ? AND c.status = 'active' AND d.status = 'active'
      LIMIT 1
    `).get(record.initiatorDeviceId) as
      { public_key_der_base64: string; key_fingerprint_sha256: string } | undefined
    if (!row || typeof row.public_key_der_base64 !== 'string' ||
        typeof row.key_fingerprint_sha256 !== 'string') return false
    const der = Buffer.from(row.public_key_der_base64, 'base64')
    if (!der.length || der.toString('base64') !== row.public_key_der_base64 ||
        createHash('sha256').update(der).digest('hex') !== row.key_fingerprint_sha256) return false
    const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' })
    return verifyGoogleDriveWorkspaceResetRecordSignature(record, publicKey)
  } catch {
    return false
  }
}
