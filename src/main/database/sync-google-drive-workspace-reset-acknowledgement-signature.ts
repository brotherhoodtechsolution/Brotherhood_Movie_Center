import { sign, verify, type KeyObject } from 'node:crypto'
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
