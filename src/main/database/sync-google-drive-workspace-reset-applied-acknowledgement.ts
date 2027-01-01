import type { GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface GoogleDriveWorkspaceResetAppliedAcknowledgement {
  protocolVersion: 1
  workspaceId: string
  resetId: string
  generation: number
  deviceId: string
  appliedAt: string
  signature: string
}

export function assertValidGoogleDriveWorkspaceResetAppliedAcknowledgement(
  value: unknown,
  reset: GoogleDriveWorkspaceResetRecord
): asserts value is GoogleDriveWorkspaceResetAppliedAcknowledgement {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Workspace reset applied acknowledgement is invalid.')
  }
  const row = value as Record<string, unknown>
  if (row.protocolVersion !== 1 || row.workspaceId !== reset.workspaceId ||
      row.resetId !== reset.resetId || row.generation !== reset.generation ||
      typeof row.deviceId !== 'string' || !UUID.test(row.deviceId) ||
      !reset.requiredDeviceIds.includes(row.deviceId) ||
      typeof row.appliedAt !== 'string' || !Number.isFinite(Date.parse(row.appliedAt)) ||
      typeof row.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(row.signature)) {
    throw new Error('Workspace reset applied acknowledgement failed validation.')
  }
}

export function getGoogleDriveWorkspaceResetAppliedDeviceIds(
  reset: GoogleDriveWorkspaceResetRecord,
  acknowledgements: readonly GoogleDriveWorkspaceResetAppliedAcknowledgement[]
): string[] {
  if (!Array.isArray(acknowledgements)) throw new Error('Workspace reset applied acknowledgement collection is invalid.')
  const seen = new Set<string>()
  for (const item of acknowledgements) {
    assertValidGoogleDriveWorkspaceResetAppliedAcknowledgement(item, reset)
    if (seen.has(item.deviceId)) throw new Error('Duplicate workspace reset applied acknowledgements exist. Reset is paused.')
    seen.add(item.deviceId)
  }
  return [...seen].sort()
}
