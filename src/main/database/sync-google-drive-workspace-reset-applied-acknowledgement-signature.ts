import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { signLocalDeviceMessage } from './sync-device-key-storage.ts'
import {
  assertValidGoogleDriveWorkspaceResetAppliedAcknowledgement,
  type GoogleDriveWorkspaceResetAppliedAcknowledgement
} from './sync-google-drive-workspace-reset-applied-acknowledgement.ts'
import type { GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation.ts'

const CONTEXT = 'BMC-WORKSPACE-RESET-APPLIED-ACK-V1:' as const
export type UnsignedGoogleDriveWorkspaceResetAppliedAcknowledgement =
  Omit<GoogleDriveWorkspaceResetAppliedAcknowledgement, 'signature'>

export function serializeGoogleDriveWorkspaceResetAppliedAcknowledgementPayload(
  item: UnsignedGoogleDriveWorkspaceResetAppliedAcknowledgement
): string {
  return JSON.stringify({
    protocolVersion: item.protocolVersion,
    workspaceId: item.workspaceId,
    resetId: item.resetId,
    generation: item.generation,
    deviceId: item.deviceId,
    appliedAt: item.appliedAt
  })
}

export function signGoogleDriveWorkspaceResetAppliedAcknowledgement(
  item: UnsignedGoogleDriveWorkspaceResetAppliedAcknowledgement,
  privateKey: KeyObject
): GoogleDriveWorkspaceResetAppliedAcknowledgement {
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Workspace reset applied acknowledgements require an Ed25519 device key.')
  }
  const payload = Buffer.from(CONTEXT + serializeGoogleDriveWorkspaceResetAppliedAcknowledgementPayload(item), 'utf8')
  try {
    return { ...item, signature: sign(null, payload, privateKey).toString('base64url') }
  } finally {
    payload.fill(0)
  }
}

export function verifyGoogleDriveWorkspaceResetAppliedAcknowledgementSignature(
  item: GoogleDriveWorkspaceResetAppliedAcknowledgement,
  publicKey: KeyObject
): boolean {
  if (publicKey.asymmetricKeyType !== 'ed25519' ||
      typeof item.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(item.signature)) return false
  const { signature, ...unsigned } = item
  const payload = Buffer.from(CONTEXT + serializeGoogleDriveWorkspaceResetAppliedAcknowledgementPayload(unsigned), 'utf8')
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

export async function signLocalGoogleDriveWorkspaceResetAppliedAcknowledgement(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  acknowledgement: UnsignedGoogleDriveWorkspaceResetAppliedAcknowledgement
  platform?: NodeJS.Platform
}): Promise<GoogleDriveWorkspaceResetAppliedAcknowledgement> {
  const payload = Buffer.from(
    serializeGoogleDriveWorkspaceResetAppliedAcknowledgementPayload(input.acknowledgement), 'utf8'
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

/** Read-only verification against the exact active device credential. */
export function verifyGoogleDriveWorkspaceResetAppliedAcknowledgementWithDeviceRegistry(
  db: Database.Database,
  item: GoogleDriveWorkspaceResetAppliedAcknowledgement
): boolean {
  try {
    let row: { public_key_der_base64: string; key_fingerprint_sha256: string } | undefined
    row = db.prepare(`
      SELECT c.public_key_der_base64, c.key_fingerprint_sha256
      FROM device_credentials c
      INNER JOIN devices d ON d.id = c.device_id
      WHERE c.device_id = ? AND c.status = 'active' AND d.status = 'active'
      LIMIT 1
    `).get(item.deviceId) as typeof row
    if (!row || typeof row.public_key_der_base64 !== 'string' ||
        typeof row.key_fingerprint_sha256 !== 'string') return false
    const der = Buffer.from(row.public_key_der_base64, 'base64')
    if (!der.length || der.toString('base64') !== row.public_key_der_base64 ||
        createHash('sha256').update(der).digest('hex') !== row.key_fingerprint_sha256) return false
    const publicKey = createPublicKey({ key: der, format: 'der', type: 'spki' })
    return verifyGoogleDriveWorkspaceResetAppliedAcknowledgementSignature(item, publicKey)
  } catch {
    return false
  }
}

export function getVerifiedGoogleDriveWorkspaceResetAppliedDeviceIds(
  db: Database.Database,
  reset: GoogleDriveWorkspaceResetRecord,
  acknowledgements: readonly GoogleDriveWorkspaceResetAppliedAcknowledgement[]
): string[] {
  const seen = new Set<string>()
  for (const item of acknowledgements) {
    assertValidGoogleDriveWorkspaceResetAppliedAcknowledgement(item, reset)
    if (seen.has(item.deviceId) ||
        !verifyGoogleDriveWorkspaceResetAppliedAcknowledgementWithDeviceRegistry(db, item)) {
      throw new Error('A workspace reset applied acknowledgement is duplicated or lacks a valid active-device signature. Reset is paused.')
    }
    seen.add(item.deviceId)
  }
  return [...seen].sort()
}
