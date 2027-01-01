import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import type { GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation.ts'
import { signLocalGoogleDriveWorkspaceResetAcknowledgement } from './sync-google-drive-workspace-reset-acknowledgement-signature.ts'
import type { GoogleDriveWorkspaceResetAcknowledgement } from './sync-google-drive-workspace-reset-acknowledgement.ts'
import { readLocalGoogleDriveWorkspaceResetPending } from './sync-google-drive-workspace-reset-local-state.ts'

/** Signs this device's final journal sequence after business writes have been frozen. */
export async function createLocalGoogleDriveWorkspaceResetAcknowledgement(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  reset: GoogleDriveWorkspaceResetRecord
  platform?: NodeJS.Platform
}): Promise<GoogleDriveWorkspaceResetAcknowledgement> {
  const local = input.db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!local?.setting_value || !input.reset.requiredDeviceIds.includes(local.setting_value)) {
    throw new Error('This computer is not a member of the frozen workspace reset registry.')
  }
  const pending = readLocalGoogleDriveWorkspaceResetPending(input.db)
  if (!pending || pending.resetId !== input.reset.resetId || pending.generation !== input.reset.generation) {
    throw new Error('Business writes must be frozen for this reset before the device can acknowledge it.')
  }
  const device = input.db.prepare('SELECT status FROM devices WHERE id = ?')
    .get(local.setting_value) as { status: string } | undefined
  const counter = input.db.prepare('SELECT next_sequence FROM sync_device_counters WHERE device_id = ?')
    .get(local.setting_value) as { next_sequence: number } | undefined
  if (!device || device.status !== 'active' || !counter ||
      !Number.isSafeInteger(counter.next_sequence) || counter.next_sequence < 0) {
    throw new Error('This computer has incomplete device sequence state and cannot acknowledge the reset.')
  }
  return signLocalGoogleDriveWorkspaceResetAcknowledgement({
    db: input.db, safeStorage: input.safeStorage, storageDirectory: input.storageDirectory,
    ...(input.platform ? { platform: input.platform } : {}),
    acknowledgement: {
      protocolVersion: 1, workspaceId: input.reset.workspaceId, resetId: input.reset.resetId,
      generation: input.reset.generation, finalSequence: counter.next_sequence,
      deviceId: local.setting_value, createdAt: new Date().toISOString()
    }
  })
}
