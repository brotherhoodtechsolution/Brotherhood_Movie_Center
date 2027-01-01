import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import type { GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation.ts'
import { signLocalGoogleDriveWorkspaceResetAcknowledgement } from './sync-google-drive-workspace-reset-acknowledgement-signature.ts'
import type { GoogleDriveWorkspaceResetAcknowledgement } from './sync-google-drive-workspace-reset-acknowledgement.ts'
import { readLocalGoogleDriveWorkspaceResetPending, getActiveLocalGoogleDriveBusinessWriteCount } from './sync-google-drive-workspace-reset-local-state.ts'
import { assertValidGoogleDriveWorkspaceResetAcknowledgement } from './sync-google-drive-workspace-reset-acknowledgement.ts'
import { verifyGoogleDriveWorkspaceResetAcknowledgementWithDeviceRegistry } from './sync-google-drive-workspace-reset-acknowledgement-signature.ts'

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
  if (getActiveLocalGoogleDriveBusinessWriteCount() !== 0) throw new Error('A business write is still finishing on this computer. Reset acknowledgement will retry after it completes.')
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
  // The acknowledgement freezes this device's final sequence. Do not sign it
  // until every locally queued event through that sequence is verified in Drive.
  const priorBaseline = input.db.prepare(`
    SELECT last_sequence FROM sync_cloud_snapshot_source_baselines
    WHERE workspace_id = ? AND origin_device_id = ?
  `).get(input.reset.workspaceId, local.setting_value) as { last_sequence: number } | undefined
  const baseline = priorBaseline?.last_sequence ?? 0
  const coverage = input.db.prepare(`
    SELECT COUNT(*) AS count, MIN(device_sequence) AS minimum, MAX(device_sequence) AS maximum
    FROM sync_cloud_publications
    WHERE origin_device_id = ? AND device_sequence > ? AND device_sequence <= ?
  `).get(local.setting_value, baseline, counter.next_sequence) as {
    count: number; minimum: number | null; maximum: number | null
  }
  const expectedCount = counter.next_sequence - baseline
  if (!Number.isSafeInteger(baseline) || baseline < 0 || baseline > counter.next_sequence ||
      coverage.count !== expectedCount ||
      (expectedCount > 0 && (coverage.minimum !== baseline + 1 || coverage.maximum !== counter.next_sequence))) {
    throw new Error('This computer must publish and verify every local journal event before it can acknowledge the shared reset.')
  }
  const settingKey = 'google_drive_workspace_reset_ack:' + input.reset.resetId
  const readStored = (): GoogleDriveWorkspaceResetAcknowledgement | null => {
    const row = input.db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?')
      .get(settingKey) as { setting_value: string } | undefined
    if (!row) return null
    let stored: GoogleDriveWorkspaceResetAcknowledgement
    try { stored = JSON.parse(row.setting_value) as GoogleDriveWorkspaceResetAcknowledgement } catch {
      throw new Error('The locally saved reset acknowledgement is malformed. Reset is paused.')
    }
    assertValidGoogleDriveWorkspaceResetAcknowledgement(stored, input.reset)
    if (stored.deviceId !== local.setting_value || stored.finalSequence !== counter.next_sequence ||
        !verifyGoogleDriveWorkspaceResetAcknowledgementWithDeviceRegistry(input.db, stored)) {
      throw new Error('The locally saved reset acknowledgement no longer matches this device state.')
    }
    return stored
  }
  const existing = readStored()
  if (existing) return existing
  const signed = await signLocalGoogleDriveWorkspaceResetAcknowledgement({
    db: input.db, safeStorage: input.safeStorage, storageDirectory: input.storageDirectory,
    ...(input.platform ? { platform: input.platform } : {}),
    acknowledgement: {
      protocolVersion: 1, workspaceId: input.reset.workspaceId, resetId: input.reset.resetId,
      generation: input.reset.generation, finalSequence: counter.next_sequence,
      deviceId: local.setting_value, createdAt: new Date().toISOString()
    }
  })
  input.db.prepare(`
    INSERT OR IGNORE INTO app_settings(setting_key, setting_value, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
  `).run(settingKey, JSON.stringify(signed))
  const persisted = readStored()
  if (!persisted) throw new Error('The signed reset acknowledgement could not be persisted for safe retry.')
  return persisted
}
