import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { signLocalDeviceMessage } from './sync-device-key-storage.ts'
import type { GoogleDriveWorkspaceResetAcknowledgement } from './sync-google-drive-workspace-reset-acknowledgement.ts'

const CONTEXT = 'BMC-WORKSPACE-RESET-ACK-V1:' as const
export type UnsignedGoogleDriveWorkspaceResetAcknowledgement =
  Omit<GoogleDriveWorkspaceResetAcknowledgement, 'signature'>

export function serializeGoogleDriveWorkspaceResetAcknowledgementPayload(
  acknowledgement: UnsignedGoogleDriveWorkspaceResetAcknowledgement
): string {
  return JSON.stringify({
    protocolVersion: acknowledgement.protocolVersion,
    workspaceId: acknowledgement.workspaceId,
    resetId: acknowledgement.resetId,
    generation: acknowledgement.generation,
    deviceId: acknowledgement.deviceId,
    createdAt: acknowledgement.createdAt
  })
}

export function signGoogleDriveWorkspaceResetAcknowledgement(
  acknowledgement: UnsignedGoogleDriveWorkspaceResetAcknowledgement,
  privateKey: KeyObject
): GoogleDriveWorkspaceResetAcknowledgement {
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Workspace reset acknowledgements require an Ed25519 device key.')
  }
  const payload = Buffer.from(CONTEXT + serializeGoogleDriveWorkspaceResetAcknowledgementPayload(acknowledgement), 'utf8')
  try {
    return { ...acknowledgement, signature: sign(null, payload, privateKey).toString('base64url') }
  } finally {
    payload.fill(0)
  }
}

export function verifyGoogleDriveWorkspaceResetAcknowledgementSignature(
  acknowledgement: GoogleDriveWorkspaceResetAcknowledgement,
  publicKey: KeyObject
): boolean {
  if (publicKey.asymmetricKeyType !== 'ed25519' ||
      typeof acknowledgement.signature !== 'string' ||
      !/^[A-Za-z0-9_-]{86}$/.test(acknowledgement.signature)) return false
  const { signature, ...unsigned } = acknowledgement
  const payload = Buffer.from(CONTEXT + serializeGoogleDriveWorkspaceResetAcknowledgementPayload(unsigned), 'utf8')
  const bytes = Buffer.from(signature, 'base64url')
  try {
    return bytes.length === 64 && bytes.toString('base64url') === signature &&
      verify(null, payload, publicKey, bytes)
  } catch {
    return false
  } finally {
    payload.fill(0)
    bytes.fill(0)
  }
}


/** Signs an acknowledgement using this installation's protected registered device key. */
export async function signLocalGoogleDriveWorkspaceResetAcknowledgement(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  acknowledgement: UnsignedGoogleDriveWorkspaceResetAcknowledgement
  platform?: NodeJS.Platform
}): Promise<GoogleDriveWorkspaceResetAcknowledgement> {
  const payload = Buffer.from(
    serializeGoogleDriveWorkspaceResetAcknowledgementPayload(input.acknowledgement), 'utf8'
  )
  try {
    const signature = await signLocalDeviceMessage(
      input.db, input.safeStorage, input.storageDirectory, payload,
      input.platform ?? process.platform, CONTEXT
    )
    return { ...input.acknowledgement, signature }
  } finally {
    payload.fill(0)
  }
}


/**
 * Verifies against the exact active credential registered for the acknowledgement's
 * device. This is deliberately read-only: accepting a reset acknowledgement must
 * not mutate the database fingerprint used by the email authorization challenge.
 */
export function verifyGoogleDriveWorkspaceResetAcknowledgementWithDeviceRegistry(
  db: Database.Database,
  acknowledgement: GoogleDriveWorkspaceResetAcknowledgement
): boolean {
  if (typeof acknowledgement.deviceId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(acknowledgement.deviceId)) {
    return false
  }
  let row: { public_key_der_base64: string; key_fingerprint_sha256: string } | undefined
  try {
    row = db.prepare(`
      SELECT c.public_key_der_base64, c.key_fingerprint_sha256
      FROM device_credentials c
      INNER JOIN devices d ON d.id = c.device_id
      WHERE c.device_id = ? AND c.status = 'active' AND d.status = 'active'
      LIMIT 1
    `).get(acknowledgement.deviceId) as typeof row
    if (!row || typeof row.public_key_der_base64 !== 'string' ||
        typeof row.key_fingerprint_sha256 !== 'string') return false
    const der = Buffer.from(row.public_key_der_base64, 'base64')
    if (!der.length || der.toString('base64') !== row.public_key_der_base64 ||
        createHash('sha256').update(der).digest('hex') !== row.key_fingerprint_sha256) return false
    const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' })
    return verifyGoogleDriveWorkspaceResetAcknowledgementSignature(acknowledgement, publicKey)
  } catch {
    return false
  }
}
