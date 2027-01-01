import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { createSyncBootstrapSnapshot, importSyncBootstrapSnapshot } from './sync-bootstrap.ts'
import {
  discoverGoogleDriveCloudSnapshot,
  downloadGoogleDriveCloudSnapshot,
  publishGoogleDriveCloudSnapshot
} from './sync-google-drive-cloud-snapshot.ts'
import { getGoogleDriveAutomaticAccessToken } from './sync-google-drive-token-provider.ts'
import { reconcileGoogleDriveAccountDeviceRegistry } from './sync-google-drive-account-device-registry.ts'
import { listGoogleDriveAccountDeviceRegistrations } from './sync-google-drive-account-device-registration-transport.ts'
import { listGoogleDriveAccountDeviceRegistryEvents } from './sync-google-drive-account-device-registry-events-transport.ts'
import { listGoogleDriveAccountDeviceCredentialBindings } from './sync-google-drive-account-device-credential-binding-transport.ts'
import {
  discoverGoogleDriveAccountCheckpointV2Candidates,
  downloadGoogleDriveAccountCheckpointV2Candidate
} from './sync-google-drive-account-checkpoint-v2-transport.ts'
import {
  selectDominantAccountCloudCheckpointV2,
  type AccountCloudCheckpointSelectionCandidate
} from './sync-google-drive-account-checkpoint-v2-selection.ts'
import { importGoogleDriveAccountCheckpointV2 } from './sync-google-drive-account-checkpoint-v2-import.ts'
import { inspectGoogleDriveWorkspaceReset } from './sync-google-drive-workspace-reset-coordinator.ts'
import { readLocalGoogleDriveWorkspaceResetState } from './sync-google-drive-workspace-reset-local-state.ts'

const MAX_COMPATIBLE_CHECKPOINT_CANDIDATES = 16
const MAX_TOTAL_CHECKPOINT_VERIFICATION_BYTES = 256 * 1024 * 1024

export interface GoogleDriveAdminRecoveryContext {
  temporaryAdminId: number
  temporaryAdminUsername: string
  originalAdminUsername: string
}

function writeAdminRecoveryMarker(
  db: Database.Database,
  workspaceId: string,
  recovery: GoogleDriveAdminRecoveryContext
): void {
  const originalUsername = recovery.originalAdminUsername.trim().toLowerCase()
  const temporaryUsername = recovery.temporaryAdminUsername.trim().toLowerCase()
  if (!Number.isSafeInteger(recovery.temporaryAdminId) || recovery.temporaryAdminId < 1 ||
      !/^[a-z0-9._-]{3,32}$/.test(originalUsername) ||
      !/^[a-z0-9._-]{3,32}$/.test(temporaryUsername)) {
    throw new Error('Administrator recovery identity is invalid. The restored business data was rolled back.')
  }
  const temporaryAdmin = db.prepare(`
    SELECT id FROM users
    WHERE id = ? AND username = ? COLLATE NOCASE AND app_role = 'admin' AND is_active = 1
  `).get(recovery.temporaryAdminId, temporaryUsername) as { id: number } | undefined
  if (!temporaryAdmin) {
    throw new Error('The temporary local administrator changed during cloud restore. The restored business data was rolled back.')
  }
  const conflictingUser = db.prepare(
    'SELECT id FROM users WHERE username = ? COLLATE NOCASE AND id <> ? LIMIT 1'
  ).get(originalUsername, recovery.temporaryAdminId)
  if (conflictingUser) {
    throw new Error('The original cloud administrator username conflicts with another local account. The restored business data was rolled back; resolve the local account conflict before recovery.')
  }
  const existing = db.prepare(`
    SELECT setting_key AS key, setting_value AS value FROM app_settings
    WHERE setting_key IN (
      'google_drive_auto_admin_recovery_required',
      'google_drive_auto_admin_recovery_workspace_id',
      'google_drive_auto_admin_recovery_user_id',
      'google_drive_auto_admin_recovery_temporary_username',
      'google_drive_auto_admin_recovery_original_username'
    )
  `).all() as { key: string; value: string }[]
  const values = new Map(existing.map(item => [item.key, item.value]))
  const expected: [string, string][] = [
    ['google_drive_auto_admin_recovery_required', 'true'],
    ['google_drive_auto_admin_recovery_workspace_id', workspaceId],
    ['google_drive_auto_admin_recovery_user_id', String(recovery.temporaryAdminId)],
    ['google_drive_auto_admin_recovery_temporary_username', temporaryUsername],
    ['google_drive_auto_admin_recovery_original_username', originalUsername]
  ]
  if (values.size > 0 && expected.some(([key, value]) => values.has(key) && values.get(key) !== value)) {
    throw new Error('A different administrator recovery is already pending on this computer.')
  }
  const save = db.prepare(`
    INSERT INTO app_settings(setting_key, setting_value, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(setting_key) DO UPDATE SET
      setting_value = excluded.setting_value,
      updated_at = CURRENT_TIMESTAMP
  `)
  for (const [key, value] of expected) save.run(key, value)
}

function recordPublishedSnapshotBaseline(
  db: Database.Database, workspaceId: string, snapshotId: string, sourceDeviceId: string, lastSequence: number
): void {
  const save = db.transaction(() => {
    db.prepare(`
      INSERT OR IGNORE INTO sync_cloud_snapshot_source_baselines(
        workspace_id, origin_device_id, snapshot_id, last_sequence
      ) VALUES (?, ?, ?, ?)
    `).run(workspaceId, sourceDeviceId, snapshotId, lastSequence)
    const stored = db.prepare(`
      SELECT snapshot_id, last_sequence FROM sync_cloud_snapshot_source_baselines
      WHERE workspace_id = ? AND origin_device_id = ?
    `).get(workspaceId, sourceDeviceId) as { snapshot_id: string; last_sequence: number } | undefined
    if (!stored || stored.snapshot_id !== snapshotId || stored.last_sequence !== lastSequence) {
      throw new Error('The local cloud snapshot baseline conflicts with an earlier publication. Automatic sync is paused.')
    }
    const owner = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_workspace_owner_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!owner) {
      db.prepare(`
        INSERT OR IGNORE INTO app_settings (setting_key, setting_value)
        VALUES ('google_drive_auto_workspace_owner_device_id', ?)
      `).run(sourceDeviceId)
    }
    const local = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    const linked = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_admin_account_link_complete'"
    ).get() as { setting_value: string } | undefined
    if (local?.setting_value && local.setting_value !== (owner?.setting_value ?? sourceDeviceId) && linked?.setting_value !== 'true') {
      db.prepare(`
        INSERT INTO app_settings (setting_key, setting_value)
        VALUES ('google_drive_auto_admin_account_link_pending', 'true')
        ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'true'
      `).run()
    }
  })
  save()
}

export type GoogleDriveAccountWorkspaceBootstrapResult =
  | { status: 'published'; snapshotId: string; sourceLastSequence: number }
  | { status: 'already-initialized'; snapshotId: string; sourceLastSequence: number }
  | { status: 'restored'; snapshotId: string; sourceLastSequence: number; imported: {
      businessDays: number; transactions: number; expenses: number; payments: number; tombstones: number
    } }

export function assertLegacyAccountSnapshotRegistryCompatibility(
  registrations: readonly { deviceId: string; registrationGeneration: number }[],
  snapshotSourceDeviceId: string
): void {
  if (registrations.length === 0) return
  if (registrations.length !== 1 ||
      registrations[0].deviceId !== snapshotSourceDeviceId ||
      registrations[0].registrationGeneration !== 1) {
    throw new Error(
      'The legacy cloud snapshot does not cover the complete multi-computer account history. ' +
      'Automatic restore is paused until a compatible v2 checkpoint is available.'
    )
  }
}

export function assertAccountCheckpointRegistryCompatibility(
  checkpointRegistryDigests: readonly string[],
  verifiedRegistryDigest: string
): void {
  if (checkpointRegistryDigests.length > 0 &&
      !checkpointRegistryDigests.includes(verifiedRegistryDigest)) {
    throw new Error(
      'Cloud checkpoints exist, but none match the complete verified device registry. ' +
      'Automatic restore is paused; the app will not fall back to an older single-computer snapshot.'
    )
  }
}

export function assertInitialAccountSnapshotPublicationAllowed(input: {
  cloudRegistrationCount: number
  cloudRegistryEventCount: number
  cloudCredentialBindingCount: number
  localRegistrationCount: number
}): void {
  const counts = [
    input.cloudRegistrationCount,
    input.cloudRegistryEventCount,
    input.cloudCredentialBindingCount,
    input.localRegistrationCount
  ]
  if (counts.some(count => !Number.isSafeInteger(count) || count < 0)) {
    throw new Error('Account device-history counts are invalid. Initial snapshot publication is paused.')
  }
  if (counts.some(count => count > 0)) {
    throw new Error(
      'This Google account already has device-registration history but no compatible cloud snapshot. ' +
      'Initial snapshot publication is paused to prevent replacing or splitting the existing account history.'
    )
  }
}

export function hasGoogleDriveBootstrapBusinessHistory(db: Database.Database): boolean {
  const history = db.prepare(`
    SELECT
      (SELECT COUNT(*) FROM business_days) +
      (SELECT COUNT(*) FROM daily_transactions) +
      (SELECT COUNT(*) FROM daily_expenses) +
      (SELECT COUNT(*) FROM bill_payments) +
      (SELECT COUNT(*) FROM sync_tombstones) +
      COALESCE((
        SELECT CASE WHEN business_name <> 'Brother Hood Movie Center'
          OR phone <> '' OR email <> '' OR address <> '' OR registration_number <> ''
          THEN 1 ELSE 0 END
        FROM business_profile WHERE id = 1
      ), 0) AS record_count
  `).get() as { record_count: number }
  return Number.isSafeInteger(history.record_count) && history.record_count > 0
}

export function resolveAccountCheckpointReceiverState(input: {
  hasBusinessHistory: boolean
  hasPriorWorkspaceImport: boolean
  isLocalDeviceRegistered: boolean
  localDeviceId: string | null
  checkpointSourceDeviceId: string
}): 'already-initialized' | 'restore' {
  if (input.hasPriorWorkspaceImport ||
      (input.localDeviceId !== null && input.localDeviceId === input.checkpointSourceDeviceId) ||
      (input.isLocalDeviceRegistered && input.hasBusinessHistory)) {
    return 'already-initialized'
  }
  if (input.hasBusinessHistory) {
    throw new Error(
      'This computer already contains business records that are not linked to this Google Drive workspace. ' +
      'Automatic restore and merge are paused to protect the existing data. Use an empty installation or resolve the account mismatch first.'
    )
  }
  return 'restore'
}


/**
 * First account connection publishes the current computer's consistent snapshot.
 * A later empty computer restores the account snapshot. Existing business data
 * is never overwritten: the importer rejects a non-empty receiver.
 */
export async function initializeGoogleDriveAccountWorkspace(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  workspaceId: string
  platform?: NodeJS.Platform
  fetcher?: typeof fetch
  recovery?: GoogleDriveAdminRecoveryContext
}): Promise<GoogleDriveAccountWorkspaceBootstrapResult> {
  const workspace = input.db.prepare(`
    SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_workspace_id'
  `).get() as { setting_value: string } | undefined
  if (!workspace || workspace.setting_value !== input.workspaceId) {
    throw new Error('The connected Google account workspace does not match this computer\'s saved workspace.')
  }
  const accessToken = await getGoogleDriveAutomaticAccessToken(
    input.db, input.safeStorage, input.platform, input.fetcher
  )
  const fetcher = input.fetcher ?? fetch
  const checkpointReferences = await discoverGoogleDriveAccountCheckpointV2Candidates({
    accessToken, workspaceId: input.workspaceId, fetcher
  })
  if (checkpointReferences.length > 0) {
    const registry = await reconcileGoogleDriveAccountDeviceRegistry({
      db: input.db,
      accessToken,
      workspaceId: input.workspaceId,
      fetcher,
      requireLocalDevice: false,
      persist: false
    })
    const localResetState = readLocalGoogleDriveWorkspaceResetState(input.db, input.workspaceId)
    const resetState = await inspectGoogleDriveWorkspaceReset({
      db: input.db, accessToken, workspaceId: input.workspaceId,
      activeDeviceIds: [...(registry.activeDeviceIds ?? [])], fetcher
    })
    if (resetState.status === 'pending' || resetState.status === 'applying') {
      throw new Error('A shared-workspace reset is still waiting for computer acknowledgements. Restore is paused.')
    }
    if (resetState.status === 'no-reset' && localResetState.generation !== 0) {
      throw new Error('The local computer has reset history missing from the verified Drive reset registry. Restore is paused.')
    }
    if (resetState.status === 'applied' && localResetState.generation !== 0 &&
        (localResetState.generation !== resetState.generation || localResetState.resetId !== resetState.resetId)) {
      throw new Error('The local computer reset generation conflicts with the verified Drive reset registry. Restore is paused.')
    }
    const workspaceResetGeneration = resetState.status === 'no-reset' ? 0 : resetState.generation
    const workspaceResetId = resetState.status === 'no-reset' ? null : resetState.resetId
    // Older candidates may describe a prior registry generation. They remain
    // immutable history but cannot be selected against today's complete registry.
    const compatibleReferences = checkpointReferences.filter(reference => {
      if (reference.registryDigest !== registry.registryDigest) return false
      if ((reference.resetGeneration ?? 0) > workspaceResetGeneration) {
        throw new Error('A checkpoint belongs to a future reset generation. Restore is paused.')
      }
      if ((reference.resetGeneration ?? 0) === workspaceResetGeneration &&
          (reference.resetId ?? null) !== workspaceResetId) {
        throw new Error('A checkpoint reset identity does not match the verified reset record. Restore is paused.')
      }
      return (reference.resetGeneration ?? 0) === workspaceResetGeneration &&
        (reference.resetId ?? null) === workspaceResetId
    })
    const totalCandidateBytes = compatibleReferences.reduce((total, reference) => total + reference.size, 0)
    if (compatibleReferences.length > MAX_COMPATIBLE_CHECKPOINT_CANDIDATES ||
        !Number.isSafeInteger(totalCandidateBytes) || totalCandidateBytes > MAX_TOTAL_CHECKPOINT_VERIFICATION_BYTES) {
      throw new Error('The account has too many compatible cloud checkpoints to verify safely. Automatic restore is paused for checkpoint recovery.')
    }
    assertAccountCheckpointRegistryCompatibility(
      checkpointReferences.map(reference => reference.registryDigest),
      registry.registryDigest
    )
    if (compatibleReferences.length > 0) {
      const candidates: AccountCloudCheckpointSelectionCandidate[] = []
      for (const reference of compatibleReferences) {
        const checkpoint = await downloadGoogleDriveAccountCheckpointV2Candidate({
          accessToken, reference, fetcher
        })
        candidates.push({ checkpoint, registryDigest: reference.registryDigest })
      }
      const selection = selectDominantAccountCloudCheckpointV2({
        workspaceId: input.workspaceId,
        registryDigest: registry.registryDigest,
        registryOrigins: registry.registrations.map(registration => ({
          deviceId: registration.deviceId,
          registrationGeneration: registration.registrationGeneration
        })),
        candidates,
        workspaceResetGeneration,
        workspaceResetId
      })
      if (selection.status === 'conflict') {
        throw new Error(selection.reason + ' Checkpoint IDs: ' + selection.maximalCheckpointIds.join(', '))
      }
      if (selection.status === 'selected') {
        const checkpoint = selection.candidate.checkpoint
        const local = input.db.prepare(
          "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
        ).get() as { setting_value: string } | undefined
        const priorImport = input.db.prepare(
          'SELECT 1 AS present FROM sync_cloud_snapshot_imports WHERE workspace_id = ? LIMIT 1'
        ).get(input.workspaceId)
        const receiverState = resolveAccountCheckpointReceiverState({
          hasBusinessHistory: hasGoogleDriveBootstrapBusinessHistory(input.db),
          hasPriorWorkspaceImport: Boolean(priorImport),
          isLocalDeviceRegistered: registry.activeDeviceIds?.has(local?.setting_value ?? '') ?? false,
          localDeviceId: local?.setting_value ?? null,
          checkpointSourceDeviceId: checkpoint.snapshot.sourceDeviceId
        })
        if (receiverState === 'already-initialized') {
          if (priorImport && input.recovery) {
            const markRecovery = input.db.transaction(() =>
              writeAdminRecoveryMarker(input.db, input.workspaceId, input.recovery!)
            )
            markRecovery()
            return {
              status: 'restored',
              snapshotId: checkpoint.snapshot.snapshotId,
              sourceLastSequence: checkpoint.snapshot.sourceLastSequence,
              imported: {
                businessDays: checkpoint.snapshot.businessDays.length,
                transactions: checkpoint.snapshot.transactions.length,
                expenses: checkpoint.snapshot.expenses.length,
                payments: checkpoint.snapshot.payments.length,
                tombstones: checkpoint.snapshot.tombstones.length
              }
            }
          }
          return {
            status: 'already-initialized',
            snapshotId: checkpoint.snapshot.snapshotId,
            sourceLastSequence: checkpoint.snapshot.sourceLastSequence
          }
        }
        const selectedReference = compatibleReferences.find(
          reference => reference.checkpointId === checkpoint.checkpointId
        )
        if (!selectedReference) {
          throw new Error('The selected account checkpoint has no matching verified Drive reference.')
        }
        const imported = importGoogleDriveAccountCheckpointV2({
          db: input.db,
          checkpoint,
          workspaceId: input.workspaceId,
          registryDigest: registry.registryDigest,
          workspaceResetGeneration,
          workspaceResetId,
          registryOrigins: registry.registrations.map(registration => ({
            deviceId: registration.deviceId,
            registrationGeneration: registration.registrationGeneration
          })),
          driveFileId: selectedReference.fileId,
          fileSha256: selectedReference.fileSha256,
          ...(input.recovery ? {
            onImported: () => writeAdminRecoveryMarker(input.db, input.workspaceId, input.recovery!)
          } : {})
        })
        return {
          status: 'restored',
          snapshotId: imported.snapshotId,
          sourceLastSequence: checkpoint.snapshot.sourceLastSequence,
          imported: {
            businessDays: imported.businessDays,
            transactions: imported.transactions,
            expenses: imported.expenses,
            payments: imported.payments,
            tombstones: imported.tombstones
          }
        }
      }
    }
    if (resetState.status === 'applied' && workspaceResetGeneration > 0) {
      throw new Error('The verified reset has no checkpoint for its current generation yet. Restore is paused rather than falling back to pre-reset business data.')
    }
  }
  const existing = await discoverGoogleDriveCloudSnapshot({
    accessToken, workspaceId: input.workspaceId, fetcher
  })
  if (existing) {
    const snapshot = await downloadGoogleDriveCloudSnapshot({
      accessToken, reference: existing, fetcher
    })
    const priorImport = input.db.prepare(`
      SELECT drive_file_id, source_device_id, source_last_sequence, content_sha256, file_sha256
      FROM sync_cloud_snapshot_imports
      WHERE workspace_id = ? AND snapshot_id = ?
    `).get(input.workspaceId, snapshot.snapshotId) as {
      drive_file_id: string; source_device_id: string; source_last_sequence: number
      content_sha256: string; file_sha256: string
    } | undefined
    if (priorImport) {
      if (priorImport.drive_file_id !== existing.fileId ||
          priorImport.source_device_id !== snapshot.sourceDeviceId ||
          priorImport.source_last_sequence !== snapshot.sourceLastSequence ||
          priorImport.content_sha256 !== snapshot.contentSha256 ||
          priorImport.file_sha256 !== existing.fileSha256) {
        throw new Error('The saved account snapshot import receipt does not match the current cloud snapshot. Restore is paused.')
      }
      if (input.recovery) {
        // Supports a receiver imported by an earlier app version. The receipt
        // is verified above; this idempotent marker lets the new app finish
        // account recovery without importing or overwriting the snapshot again.
        const markRecovery = input.db.transaction(() =>
          writeAdminRecoveryMarker(input.db, input.workspaceId, input.recovery!)
        )
        markRecovery()
      }
      return {
        status: 'restored',
        snapshotId: snapshot.snapshotId,
        sourceLastSequence: snapshot.sourceLastSequence,
        imported: {
          businessDays: snapshot.businessDays.length,
          transactions: snapshot.transactions.length,
          expenses: snapshot.expenses.length,
          payments: snapshot.payments.length,
          tombstones: snapshot.tombstones.length
        }
      }
    }
    const local = input.db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!local?.setting_value) throw new Error('Local synchronization identity is unavailable.')
    if (snapshot.sourceDeviceId === local.setting_value) {
      recordPublishedSnapshotBaseline(input.db, input.workspaceId, snapshot.snapshotId,
        snapshot.sourceDeviceId, snapshot.sourceLastSequence)
      return { status: 'published', snapshotId: snapshot.snapshotId, sourceLastSequence: snapshot.sourceLastSequence }
    }

    // A v1 snapshot contains only one origin cursor. It is safe for a fresh
    // receiver only when the cloud has no registry history, or when its fully
    // verified registry contains exactly that one source computer. Never restore
    // it as though it covered changes from multiple registered computers.
    const [registrationReferences, registryEvents, credentialBindings] = await Promise.all([
      listGoogleDriveAccountDeviceRegistrations({ accessToken, workspaceId: input.workspaceId, fetcher }),
      listGoogleDriveAccountDeviceRegistryEvents({ accessToken, workspaceId: input.workspaceId, fetcher }),
      listGoogleDriveAccountDeviceCredentialBindings({ accessToken, workspaceId: input.workspaceId, fetcher })
    ])
    if (registrationReferences.length === 0) {
      if (registryEvents.length > 0 || credentialBindings.length > 0) {
        throw new Error('Cloud account registry history is incomplete. Legacy snapshot restore is paused for recovery.')
      }
    } else {
      const registry = await reconcileGoogleDriveAccountDeviceRegistry({
        db: input.db,
        accessToken,
        workspaceId: input.workspaceId,
        fetcher,
        requireLocalDevice: false,
        persist: false
      })
      const resetState = await inspectGoogleDriveWorkspaceReset({
        db: input.db, accessToken, workspaceId: input.workspaceId,
        activeDeviceIds: [...(registry.activeDeviceIds ?? [])], fetcher
      })
      if (resetState.status !== 'no-reset' ||
          readLocalGoogleDriveWorkspaceResetState(input.db, input.workspaceId).generation !== 0) {
        throw new Error('A shared-workspace reset exists. Legacy single-computer snapshots cannot be restored after a reset.')
      }
      assertLegacyAccountSnapshotRegistryCompatibility(registry.registrations, snapshot.sourceDeviceId)
    }

    const imported = importSyncBootstrapSnapshot(input.db, snapshot, undefined, {
      workspaceId: input.workspaceId,
      driveFileId: existing.fileId,
      fileSha256: existing.fileSha256,
      ...(input.recovery ? {
        onImported: () => writeAdminRecoveryMarker(input.db, input.workspaceId, input.recovery!)
      } : {})
    })
    return {
      status: 'restored',
      snapshotId: imported.snapshotId,
      sourceLastSequence: snapshot.sourceLastSequence,
      imported: {
        businessDays: imported.businessDays,
        transactions: imported.transactions,
        expenses: imported.expenses,
        payments: imported.payments,
        tombstones: imported.tombstones
      }
    }
  }

  if (!hasGoogleDriveBootstrapBusinessHistory(input.db)) {
    throw new Error('No initial cloud snapshot exists yet. Connect the computer containing the existing business records first; an empty computer will not create an empty master snapshot.')
  }
  const [cloudRegistrations, cloudRegistryEvents, cloudCredentialBindings] = await Promise.all([
    listGoogleDriveAccountDeviceRegistrations({ accessToken, workspaceId: input.workspaceId, fetcher }),
    listGoogleDriveAccountDeviceRegistryEvents({ accessToken, workspaceId: input.workspaceId, fetcher }),
    listGoogleDriveAccountDeviceCredentialBindings({ accessToken, workspaceId: input.workspaceId, fetcher })
  ])
  const localRegistrationCount = (input.db.prepare(
    'SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations WHERE workspace_id = ?'
  ).get(input.workspaceId) as { count: number }).count
  assertInitialAccountSnapshotPublicationAllowed({
    cloudRegistrationCount: cloudRegistrations.length,
    cloudRegistryEventCount: cloudRegistryEvents.length,
    cloudCredentialBindingCount: cloudCredentialBindings.length,
    localRegistrationCount
  })
  const snapshot = createSyncBootstrapSnapshot(input.db)
  const published = await publishGoogleDriveCloudSnapshot({
    accessToken, workspaceId: input.workspaceId, snapshot, fetcher
  })
  recordPublishedSnapshotBaseline(input.db, input.workspaceId, published.snapshotId,
    snapshot.sourceDeviceId, snapshot.sourceLastSequence)
  return {
    status: 'published',
    snapshotId: published.snapshotId,
    sourceLastSequence: published.sourceLastSequence
  }
}
