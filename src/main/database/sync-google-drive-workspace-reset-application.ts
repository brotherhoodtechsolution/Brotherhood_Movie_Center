import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { assertValidGoogleDriveWorkspaceResetRecord, type GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation.ts'
import type { GoogleDriveWorkspaceResetAcknowledgement } from './sync-google-drive-workspace-reset-acknowledgement.ts'
import { getVerifiedGoogleDriveWorkspaceResetAcknowledgedDeviceIds } from './sync-google-drive-workspace-reset-acknowledgement-signature.ts'
import { createGoogleDriveWorkspaceResetRegistryDigest, verifyGoogleDriveWorkspaceResetRecordWithDeviceRegistryReadOnly } from './sync-google-drive-workspace-reset-signature.ts'
import {
  advanceLocalGoogleDriveWorkspaceResetState,
  getActiveLocalGoogleDriveBusinessWriteCount, readLocalGoogleDriveWorkspaceResetPending, readLocalGoogleDriveWorkspaceResetState
} from './sync-google-drive-workspace-reset-local-state.ts'

export type ApplyGoogleDriveWorkspaceResetResult = { status: 'applied' | 'already-applied'; generation: number; resetId: string }

/** Atomically removes business records, advances every receive cursor, and records the verified reset generation. */
export function applyGoogleDriveWorkspaceResetLocally(input: {
  db: Database.Database
  reset: GoogleDriveWorkspaceResetRecord
  acknowledgements: readonly GoogleDriveWorkspaceResetAcknowledgement[]
  activeDeviceIds: readonly string[]
}): ApplyGoogleDriveWorkspaceResetResult {
  const active = [...input.activeDeviceIds].sort()
  const current = readLocalGoogleDriveWorkspaceResetState(input.db, input.reset.workspaceId)
  if (current.generation > input.reset.generation ||
      (current.generation === input.reset.generation && current.resetId !== input.reset.resetId)) {
    throw new Error('The local workspace reset generation conflicts with the signed reset record.')
  }
  // Even an idempotent retry must revalidate the signed control record and
  // every device acknowledgement; local generation state is not a substitute
  // for cryptographic verification at this boundary.
  assertValidGoogleDriveWorkspaceResetRecord(input.reset, {
    workspaceId: input.reset.workspaceId,
    currentGeneration: input.reset.previousGeneration,
    activeDeviceIds: active,
    allowAdditionalActiveDeviceIds: false
  })
  if (createGoogleDriveWorkspaceResetRegistryDigest(input.reset.requiredDeviceIds) !== input.reset.registryDigest) {
    throw new Error('The shared-workspace reset registry digest is invalid. No local records were changed.')
  }
  if (!verifyGoogleDriveWorkspaceResetRecordWithDeviceRegistryReadOnly(input.db, input.reset)) {
    throw new Error('The shared-workspace reset record signature is invalid. No local records were changed.')
  }
  const acknowledged = getVerifiedGoogleDriveWorkspaceResetAcknowledgedDeviceIds(input.db, input.reset, input.acknowledgements)
  if (acknowledged.length !== input.reset.requiredDeviceIds.length ||
      input.reset.requiredDeviceIds.some(id => !acknowledged.includes(id))) {
    throw new Error('Every registered computer must sign its final sequence before the workspace can reset.')
  }
  if (current.generation === input.reset.generation && current.resetId === input.reset.resetId) {
    return { status: 'already-applied', generation: current.generation, resetId: input.reset.resetId }
  }
  if (current.generation !== input.reset.previousGeneration) {
    throw new Error('The local workspace reset generation does not match the signed reset predecessor.')
  }
  if (getActiveLocalGoogleDriveBusinessWriteCount() !== 0) {
    throw new Error('A business write is still in progress. Reset application is paused until it completes.')
  }
  const sequences = new Map(input.acknowledgements.map(item => [item.deviceId, item.finalSequence]))
  if (input.reset.requiredDeviceIds.some(id => {
    const sequence = sequences.get(id)
    return sequence === undefined || !Number.isSafeInteger(sequence) || sequence < 0
  })) throw new Error('The signed reset acknowledgement set has an invalid final sequence.')
  const pending = readLocalGoogleDriveWorkspaceResetPending(input.db)
  if (!pending || pending.resetId !== input.reset.resetId || pending.generation !== input.reset.generation) {
    throw new Error('This computer has not frozen business writes for the coordinated reset.')
  }
  const local = input.db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!local?.setting_value) throw new Error('Local synchronization device identity is unavailable.')
  const localSequence = sequences.get(local.setting_value)
  const counter = input.db.prepare('SELECT next_sequence FROM sync_device_counters WHERE device_id = ?')
    .get(local.setting_value) as { next_sequence: number } | undefined
  if (!counter || counter.next_sequence !== localSequence) {
    throw new Error('Local journal sequence changed after its signed reset acknowledgement. Reset application is paused.')
  }
  // Never advance a remote receive cursor past journal events this computer has
  // not durably applied. A signed final sequence proves the origin is frozen;
  // it does not prove every peer has received that origin's final events.
  for (const deviceId of input.reset.requiredDeviceIds) {
    if (deviceId === local.setting_value) continue
    const finalSequence = sequences.get(deviceId)!
    const cursor = input.db.prepare(`
      SELECT last_applied_sequence FROM sync_cloud_receive_cursors
      WHERE workspace_id = ? AND origin_device_id = ?
    `).get(input.reset.workspaceId, deviceId) as { last_applied_sequence: number } | undefined
    const syncState = input.db.prepare(
      'SELECT last_server_sequence, sync_status FROM sync_state WHERE device_id = ?'
    ).get(deviceId) as { last_server_sequence: number; sync_status: string } | undefined
    if (!cursor || !syncState || cursor.last_applied_sequence !== finalSequence ||
        syncState.last_server_sequence !== finalSequence || syncState.sync_status !== 'idle') {
      throw new Error('This computer has not applied every peer journal event covered by the signed reset acknowledgements. Reset application is paused without deleting data.')
    }
  }
  const apply = input.db.transaction(() => {
    input.db.prepare('UPDATE sync_apply_context SET active = 1 WHERE id = 1').run()
    input.db.prepare('UPDATE sync_workspace_reset_context SET active = 1 WHERE id = 1').run()
    try {
      input.db.exec(`
        DELETE FROM bill_payments;
        DELETE FROM daily_transactions;
        DELETE FROM daily_expenses;
        DELETE FROM business_days;
        DELETE FROM orders;
        DELETE FROM sync_tombstones;
        DELETE FROM sync_queue;
        DELETE FROM sync_inbox;
        DELETE FROM sync_conflicts;
        DELETE FROM record_versions;
      `)
      input.db.prepare(`
        DELETE FROM sync_conflict_records
        WHERE id NOT IN (SELECT conflict_id FROM sync_conflict_resolution_audit)
      `).run()
      input.db.prepare('DELETE FROM sync_cloud_receive_feed_windows WHERE workspace_id = ?')
        .run(input.reset.workspaceId)
      input.db.prepare('DELETE FROM sync_cloud_receive_cursors WHERE workspace_id = ?')
        .run(input.reset.workspaceId)
      input.db.prepare('DELETE FROM sync_cloud_snapshot_source_baselines WHERE workspace_id = ?')
        .run(input.reset.workspaceId)
      const cursor = input.db.prepare(`
        INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence)
        VALUES (?, ?, ?)
      `)
      const baseline = input.db.prepare(`
        INSERT INTO sync_cloud_snapshot_source_baselines(workspace_id, origin_device_id, snapshot_id, last_sequence)
        VALUES (?, ?, ?, ?)
      `)
      const state = input.db.prepare(`
        INSERT INTO sync_state(device_id, last_server_sequence, sync_status)
        VALUES (?, ?, 'idle')
        ON CONFLICT(device_id) DO UPDATE SET
          last_server_sequence = excluded.last_server_sequence,
          last_sync_at = NULL,
          sync_status = 'idle'
      `)
      for (const deviceId of input.reset.requiredDeviceIds) {
        const sequence = sequences.get(deviceId)!
        cursor.run(input.reset.workspaceId, deviceId, sequence)
        baseline.run(input.reset.workspaceId, deviceId, randomUUID(), sequence)
        state.run(deviceId, sequence)
      }
      advanceLocalGoogleDriveWorkspaceResetState(input.db, {
        workspaceId: input.reset.workspaceId,
        previousGeneration: input.reset.previousGeneration,
        generation: input.reset.generation,
        resetId: input.reset.resetId
      })
      // Keep the pending marker until the coordinator verifies signed applied
      // acknowledgements from every frozen computer. This survives a crash
      // between local deletion and publication of this computer's confirmation.
    } finally {
      input.db.prepare('UPDATE sync_workspace_reset_context SET active = 0 WHERE id = 1').run()
      input.db.prepare('UPDATE sync_apply_context SET active = 0 WHERE id = 1').run()
    }
  })
  apply()
  return { status: 'applied', generation: input.reset.generation, resetId: input.reset.resetId }
}
