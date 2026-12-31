import { createHash, sign, verify, type KeyObject } from 'node:crypto'
import type { GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation.ts'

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
      activeDeviceIds.some(id => typeof id !== 'string' || id.length === 0) ||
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
