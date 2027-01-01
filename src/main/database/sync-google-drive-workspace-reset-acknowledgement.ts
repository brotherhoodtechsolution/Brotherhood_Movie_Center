import type { GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Immutable proof that one frozen workspace member accepted one reset generation. */
export interface GoogleDriveWorkspaceResetAcknowledgement {
  protocolVersion: 1
  workspaceId: string
  resetId: string
  generation: number
  finalSequence: number
  deviceId: string
  createdAt: string
  signature: string
}

export function assertValidGoogleDriveWorkspaceResetAcknowledgement(
  acknowledgement: GoogleDriveWorkspaceResetAcknowledgement,
  reset: GoogleDriveWorkspaceResetRecord
): void {
  if (!acknowledgement || acknowledgement.protocolVersion !== 1 ||
      !UUID.test(acknowledgement.workspaceId) || acknowledgement.workspaceId !== reset.workspaceId ||
      !UUID.test(acknowledgement.resetId) || acknowledgement.resetId !== reset.resetId ||
      !Number.isSafeInteger(acknowledgement.generation) || acknowledgement.generation !== reset.generation ||
      !Number.isSafeInteger(acknowledgement.finalSequence) || acknowledgement.finalSequence < 0 ||
      !UUID.test(acknowledgement.deviceId) || !reset.requiredDeviceIds.includes(acknowledgement.deviceId) ||
      typeof acknowledgement.createdAt !== 'string' || !Number.isFinite(Date.parse(acknowledgement.createdAt)) ||
      typeof acknowledgement.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(acknowledgement.signature)) {
    throw new Error('Workspace reset acknowledgement does not match the signed reset and frozen device membership.')
  }
}

export function getGoogleDriveWorkspaceResetAcknowledgedDeviceIds(
  reset: GoogleDriveWorkspaceResetRecord,
  acknowledgements: readonly GoogleDriveWorkspaceResetAcknowledgement[]
): string[] {
  if (!Array.isArray(acknowledgements)) throw new Error('Workspace reset acknowledgements are invalid.')
  const seen = new Set<string>()
  for (const acknowledgement of acknowledgements) {
    assertValidGoogleDriveWorkspaceResetAcknowledgement(acknowledgement, reset)
    if (seen.has(acknowledgement.deviceId)) {
      throw new Error('Conflicting or duplicate workspace reset acknowledgements exist; reset is paused.')
    }
    seen.add(acknowledgement.deviceId)
  }
  return [...seen].sort()
}
