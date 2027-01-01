import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { createGoogleDriveAccountDeviceRetirementEventV2 } from './sync-google-drive-account-device-retirement-event-v2.ts'
import { publishGoogleDriveAccountDeviceRetirementEventV2 } from './sync-google-drive-account-device-retirement-event-v2-transport.ts'
import { verifyGoogleDriveAccountDeviceRetirementAcknowledgementCoverage } from './sync-google-drive-account-device-retirement-acknowledgement-verifier.ts'
import { signLocalDeviceMessage } from './sync-device-key-storage.ts'
import { getGoogleDriveAutomaticAccessToken } from './sync-google-drive-token-provider.ts'
import { publishNextGoogleDriveCloudChange, publishGoogleDriveCloudChangesBatch } from './sync-google-drive-cloud-outbox.ts'
import { receiveGoogleDriveAccountCloudChanges } from './sync-google-drive-account-cloud-receiver.ts'
import { buildLocalGoogleDriveAccountDeviceAcknowledgementsV2 } from './sync-google-drive-account-acknowledgement-v2-service.ts'
import { publishGoogleDriveAccountDeviceAcknowledgementV2 } from './sync-google-drive-account-acknowledgement-v2-transport.ts'
import { verifyGoogleDriveAccountAcknowledgementsV2 } from './sync-google-drive-account-acknowledgement-v2-verifier.ts'
import { buildGoogleDriveAccountDeviceAcknowledgements } from './sync-google-drive-account-acknowledgement.ts'
import { publishGoogleDriveAccountDeviceAcknowledgement } from './sync-google-drive-account-acknowledgement-transport.ts'
import { verifyGoogleDriveAccountAcknowledgements } from './sync-google-drive-account-acknowledgement-verifier.ts'
import { reconcileGoogleDriveAccountDeviceRegistry } from './sync-google-drive-account-device-registry.ts'
import { inspectGoogleDriveWorkspaceReset } from './sync-google-drive-workspace-reset-coordinator.ts'
import { readLocalGoogleDriveWorkspaceResetState, markLocalGoogleDriveWorkspaceResetPending, clearLocalGoogleDriveWorkspaceResetPending } from './sync-google-drive-workspace-reset-local-state.ts'
import {createLocalGoogleDriveWorkspaceResetAcknowledgement} from './sync-google-drive-workspace-reset-acknowledgement-service.ts'
import {publishGoogleDriveWorkspaceResetAcknowledgement} from './sync-google-drive-workspace-reset-acknowledgement-transport.ts'
import {applyGoogleDriveWorkspaceResetLocally} from './sync-google-drive-workspace-reset-application.ts'
import { signLocalGoogleDriveWorkspaceResetAppliedAcknowledgement } from './sync-google-drive-workspace-reset-applied-acknowledgement-signature.ts'
import { publishGoogleDriveWorkspaceResetAppliedAcknowledgement } from './sync-google-drive-workspace-reset-applied-acknowledgement-transport.ts'
import type { GoogleDriveWorkspaceResetAppliedAcknowledgement } from './sync-google-drive-workspace-reset-applied-acknowledgement.ts'
import { createLocalGoogleDriveAccountDeviceRetirementAcknowledgement } from './sync-google-drive-account-device-retirement-acknowledgement-service.ts'
import { publishGoogleDriveAccountDeviceRetirementAcknowledgement } from './sync-google-drive-account-device-retirement-acknowledgement-transport.ts'
import { buildGoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import { publishLocalGoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding-service.ts'
import { publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding } from './sync-google-drive-account-device-encryption-key-binding-service.ts'
import { publishPendingGoogleDriveAccountUserChanges } from './sync-google-drive-account-user-outbox.ts'
import { receiveGoogleDriveAccountUserEvents } from './sync-google-drive-account-user-receiver.ts'
import { createAccountCloudCheckpointV2, type AccountCloudCheckpointV2 } from './sync-google-drive-account-checkpoint-v2.ts'
import { selectDominantAccountCloudCheckpointV2, type AccountCloudCheckpointSelectionCandidate } from './sync-google-drive-account-checkpoint-v2-selection.ts'
import { discoverGoogleDriveAccountCheckpointV2Candidates, downloadGoogleDriveAccountCheckpointV2Candidate, publishGoogleDriveAccountCheckpointV2Candidate, type GoogleDriveAccountCheckpointV2Reference } from './sync-google-drive-account-checkpoint-v2-transport.ts'

export interface GoogleDriveAccountSyncResult {
  mode: 'automatic'
  publishedCount: number
  receivedCount: number
  pendingReceiveCount: number
  pendingPublishCount: number
  conflictCount: number
  waitingForSequence: number
  acknowledgementCount: number
  verifiedAcknowledgementCount: number
  checkpointPublished: boolean
  accountUserEventsReceived?: number
  accountUserEventsPublished?: number
  accountUserEventsPending?: number
  accountUserSyncError?: string
}

type SyncDependencies = {
  getAccessToken?: typeof getGoogleDriveAutomaticAccessToken
  publishChange?: typeof publishNextGoogleDriveCloudChange
  publishChangesBatch?: typeof publishGoogleDriveCloudChangesBatch
  receiveChanges?: typeof receiveGoogleDriveAccountCloudChanges
  buildAcknowledgementsV2?: typeof buildLocalGoogleDriveAccountDeviceAcknowledgementsV2
  publishAcknowledgementV2?: typeof publishGoogleDriveAccountDeviceAcknowledgementV2
  verifyAcknowledgementsV2?: typeof verifyGoogleDriveAccountAcknowledgementsV2
  /** Legacy injection aliases retained for older focused tests; production publishes and verifies v2 only. */
  buildAcknowledgements?: typeof buildGoogleDriveAccountDeviceAcknowledgements
  publishAcknowledgement?: typeof publishGoogleDriveAccountDeviceAcknowledgement
  verifyAcknowledgements?: typeof verifyGoogleDriveAccountAcknowledgements
  reconcileDeviceRegistry?: typeof reconcileGoogleDriveAccountDeviceRegistry
  inspectWorkspaceReset?: typeof inspectGoogleDriveWorkspaceReset
  createResetAcknowledgement?: typeof createLocalGoogleDriveWorkspaceResetAcknowledgement
  publishResetAcknowledgement?: typeof publishGoogleDriveWorkspaceResetAcknowledgement
  applyWorkspaceReset?: typeof applyGoogleDriveWorkspaceResetLocally
  createResetAppliedAcknowledgement?: typeof signLocalGoogleDriveWorkspaceResetAppliedAcknowledgement
  publishResetAppliedAcknowledgement?: typeof publishGoogleDriveWorkspaceResetAppliedAcknowledgement
  buildRetirementAcknowledgement?: typeof createLocalGoogleDriveAccountDeviceRetirementAcknowledgement
  publishRetirementAcknowledgement?: typeof publishGoogleDriveAccountDeviceRetirementAcknowledgement
  createRetirementEvent?: typeof createGoogleDriveAccountDeviceRetirementEventV2
  verifyRetirementAcknowledgementCoverage?: typeof verifyGoogleDriveAccountDeviceRetirementAcknowledgementCoverage
  publishRetirementEvent?: typeof publishGoogleDriveAccountDeviceRetirementEventV2
  publishLocalCredentialBinding?: typeof publishLocalGoogleDriveAccountDeviceCredentialBinding
  publishLocalEncryptionKeyBinding?: typeof publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding
  publishAccountUserChanges?: typeof publishPendingGoogleDriveAccountUserChanges
  receiveAccountUserChanges?: typeof receiveGoogleDriveAccountUserEvents
  discoverCheckpoints?: typeof discoverGoogleDriveAccountCheckpointV2Candidates
  downloadCheckpoint?: typeof downloadGoogleDriveAccountCheckpointV2Candidate
  createCheckpoint?: typeof createAccountCloudCheckpointV2
  publishCheckpoint?: typeof publishGoogleDriveAccountCheckpointV2Candidate
}

const activeCycles = new WeakMap<Database.Database, Promise<GoogleDriveAccountSyncResult>>()
const shuttingDownDatabases = new WeakSet<Database.Database>()
type AccountChangeGate = { promise: Promise<void>; release: () => void }
const accountChangeGates = new WeakMap<Database.Database, AccountChangeGate>()

type VerifiedCheckpointCacheEntry = {
  workspaceId: string
  registryDigest: string
  checkpointId: string
  fileId: string
  fileSha256: string
  contentSha256: string
  size: number
  checkpoint: AccountCloudCheckpointV2
  verifiedAt: number
}

// Checkpoint candidates are immutable by application design. Keep a short-lived
// process-local verification result for every candidate so the 15-second sync
// poll can compare the complete checkpoint set without repeatedly downloading
// large immutable bodies. A changed Drive reference, registry digest, process
// restart, or cache expiry forces full body verification.
const verifiedCheckpointCache = new WeakMap<Database.Database, VerifiedCheckpointCacheEntry[]>()
const VERIFIED_CHECKPOINT_CACHE_TTL_MS = 5 * 60 * 1000
const MAX_COMPATIBLE_CHECKPOINT_CANDIDATES = 16
const MAX_TOTAL_CHECKPOINT_VERIFICATION_BYTES = 256 * 1024 * 1024

function ensureWorkspaceAdminIdentityLinkPending(db: Database.Database, workspaceId: string): void {
  const storedOwner = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_workspace_owner_device_id'"
  ).get() as { setting_value: string } | undefined
  let ownerDeviceId = storedOwner?.setting_value
  if (!ownerDeviceId) {
    const baselineTable = db.prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_cloud_snapshot_source_baselines'"
    ).get()
    if (baselineTable) {
      const baseline = db.prepare(`
        SELECT origin_device_id FROM sync_cloud_snapshot_source_baselines
        WHERE workspace_id = ? ORDER BY rowid LIMIT 1
      `).get(workspaceId) as { origin_device_id: string } | undefined
      ownerDeviceId = baseline?.origin_device_id
      if (ownerDeviceId) {
        db.prepare(`
          INSERT OR IGNORE INTO app_settings (setting_key, setting_value)
          VALUES ('google_drive_auto_workspace_owner_device_id', ?)
        `).run(ownerDeviceId)
      }
    }
  }
  const local = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  const linked = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_admin_account_link_complete'"
  ).get() as { setting_value: string } | undefined
  if (ownerDeviceId && local?.setting_value === ownerDeviceId) {
    db.prepare("DELETE FROM app_settings WHERE setting_key = 'google_drive_auto_admin_account_link_pending'").run()
    db.prepare(`
      INSERT INTO app_settings (setting_key, setting_value)
      VALUES ('google_drive_auto_admin_account_link_complete', 'true')
      ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'true'
    `).run()
  } else if (ownerDeviceId && local?.setting_value && linked?.setting_value !== 'true') {
    db.prepare(`
      INSERT INTO app_settings (setting_key, setting_value)
      VALUES ('google_drive_auto_admin_account_link_pending', 'true')
      ON CONFLICT(setting_key) DO UPDATE SET setting_value = 'true'
    `).run()
  }
}

function checkpointCacheMatches(
  cached: VerifiedCheckpointCacheEntry | undefined,
  workspaceId: string,
  registryDigest: string,
  candidate: GoogleDriveAccountCheckpointV2Reference,
  now: number
): boolean {
  return Boolean(cached &&
    now - cached.verifiedAt >= 0 &&
    now - cached.verifiedAt < VERIFIED_CHECKPOINT_CACHE_TTL_MS &&
    cached.workspaceId === workspaceId &&
    cached.registryDigest === registryDigest &&
    cached.checkpointId === candidate.checkpointId &&
    cached.fileId === candidate.fileId &&
    cached.fileSha256 === candidate.fileSha256 &&
    cached.contentSha256 === candidate.contentSha256 &&
    cached.size === candidate.size)
}

/**
 * Prevents new scheduled/manual cycles from starting while account credentials
 * or workspace settings are being replaced. Existing work is allowed to finish.
 */
export async function pauseGoogleDriveAccountSync(db: Database.Database): Promise<() => void> {
  if (shuttingDownDatabases.has(db)) {
    throw new Error('The application is shutting down. Google account settings cannot be changed.')
  }
  const existing = accountChangeGates.get(db)
  if (existing) {
    await existing.promise
    return pauseGoogleDriveAccountSync(db)
  }
  let releaseGate!: () => void
  const promise = new Promise<void>((resolve) => { releaseGate = resolve })
  const gate: AccountChangeGate = {
    promise,
    release: () => {
      if (accountChangeGates.get(db) === gate) accountChangeGates.delete(db)
      releaseGate()
    }
  }
  accountChangeGates.set(db, gate)
  await waitForGoogleDriveAccountSync(db)
  return gate.release
}

/**
 * Synchronously closes the door to new sync/account-change work, then waits
 * for work that already entered the database-scoped gates to finish.
 */
export function beginGoogleDriveAccountSyncShutdown(db: Database.Database): Promise<void> {
  shuttingDownDatabases.add(db)
  return waitForGoogleDriveAccountChanges(db)
}

/** Re-opens the database-scoped sync gate if Electron cancels shutdown. */
export function cancelGoogleDriveAccountSyncShutdown(db: Database.Database): void {
  shuttingDownDatabases.delete(db)
}

export async function waitForGoogleDriveAccountSync(db: Database.Database): Promise<void> {
  const active = activeCycles.get(db)
  if (active) await active.catch(() => undefined)
}

export async function waitForGoogleDriveAccountChanges(db: Database.Database): Promise<void> {
  while (true) {
    const gate = accountChangeGates.get(db)
    if (gate) await gate.promise
    await waitForGoogleDriveAccountSync(db)
    if (!accountChangeGates.has(db) && !activeCycles.has(db)) return
  }
}

function isLikelyNetworkUnavailable(error: unknown): boolean {
  const visited = new Set<object>()
  let current: unknown = error

  // Fetch/Undici and native Node errors often wrap the useful network code in
  // one or more causes. Keep traversal bounded and cycle-safe.
  for (let depth = 0; depth < 6 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === 'object') {
      if (visited.has(current)) break
      visited.add(current)
    }

    const candidate = typeof current === 'object'
      ? current as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown }
      : undefined
    const name = typeof candidate?.name === 'string' ? candidate.name : ''
    const message = typeof candidate?.message === 'string'
      ? candidate.message
      : typeof current === 'string' ? current : ''
    const code = typeof candidate?.code === 'string' ? candidate.code : ''

    if (name === 'TimeoutError' || name === 'AbortError') return true
    if (/^(?:ENETUNREACH|ENETDOWN|ECONNRESET|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|ERR_NETWORK|ERR_SOCKET_CONNECTION_TIMEOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET)$/.test(code)) {
      return true
    }
    if ((current instanceof TypeError && /fetch|network/i.test(message)) ||
        /failed to fetch|network request failed|internet disconnected|temporarily unavailable|retry later|http (?:429|5\d\d)|ENETUNREACH|ENETDOWN|ECONNRESET|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|ERR_NETWORK|UND_ERR_CONNECT_TIMEOUT|UND_ERR_SOCKET/i.test(message)) {
      return true
    }

    current = candidate?.cause
  }
  return false
}

/**
 * A bounded outbox batch may leave valid local changes waiting for the next
 * poll. That is normal progress, not a checkpoint failure: never capture a
 * snapshot until every queued local event after the prior baseline is
 * published, but also do not turn an ordinary backlog into an error state.
 */
function countUnpublishedLocalCloudChanges(db: Database.Database, workspaceId: string): number {
  const local = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!local?.setting_value) throw new Error('Local synchronization device identity is unavailable.')
  const row = db.prepare(`
    SELECT COUNT(*) AS count
    FROM sync_queue AS queue
    LEFT JOIN sync_cloud_publications AS publication
      ON publication.change_id = queue.id
    LEFT JOIN sync_cloud_snapshot_source_baselines AS baseline
      ON baseline.workspace_id = ? AND baseline.origin_device_id = queue.device_id
    WHERE queue.device_id = ? AND publication.change_id IS NULL
      AND (baseline.origin_device_id IS NULL OR queue.device_sequence > baseline.last_sequence)
  `).get(workspaceId, local.setting_value) as { count: number }
  if (!Number.isSafeInteger(row.count) || row.count < 0) {
    throw new Error('The pending local cloud publication count is invalid.')
  }
  return row.count
}

function saveSyncStatus(db: Database.Database, values: Record<string, string>): void {
  const save = db.prepare(`
    INSERT INTO app_settings (setting_key, setting_value)
    VALUES (?, ?)
    ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value
  `)
  const transaction = db.transaction(() => {
    for (const [key, value] of Object.entries(values)) save.run(key, value)
  })
  transaction()
}

/**
 * All entry points share one account-sync cycle per database connection.
 * A manual request arriving during a scheduled cycle joins that same promise;
 * it cannot concurrently publish or advance receive cursors.
 */
export function runGoogleDriveAccountSync(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  workspaceId: string
  storageDirectory?: string
  recoveryDirectory?: string
  platform?: NodeJS.Platform
  dependencies?: SyncDependencies
}): Promise<GoogleDriveAccountSyncResult> {
  if (shuttingDownDatabases.has(input.db)) {
    return Promise.reject(new Error('The application is shutting down. A new Google Drive sync cannot be started.'))
  }
  const gate = accountChangeGates.get(input.db)
  if (gate) return gate.promise.then(() => runGoogleDriveAccountSync(input))
  const active = activeCycles.get(input.db)
  if (active) return active

  const cycle = Promise.resolve().then(async () => {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.workspaceId)) {
      throw new Error('Automatic sync workspace identity is invalid.')
    }
    const settings = input.db.prepare(`
      SELECT setting_key AS key, setting_value AS value FROM app_settings
      WHERE setting_key IN ('google_drive_auto_refresh_token_encrypted', 'google_drive_auto_workspace_id', 'google_drive_auto_sync_ready')
    `).all() as { key: string; value: string }[]
    const values = new Map(settings.map((item) => [item.key, item.value]))
    if (!values.get('google_drive_auto_refresh_token_encrypted') ||
        values.get('google_drive_auto_workspace_id') !== input.workspaceId ||
        values.get('google_drive_auto_sync_ready') !== 'true') {
      throw new Error('Automatic Google account setup is not complete on this computer.')
    }

    saveSyncStatus(input.db, {
      google_drive_auto_sync_state: 'syncing',
      google_drive_auto_last_error: ''
    })
    let accountUserSyncError = ''
    try {
      ensureWorkspaceAdminIdentityLinkPending(input.db, input.workspaceId)
      const accessToken = await (input.dependencies?.getAccessToken ?? getGoogleDriveAutomaticAccessToken)(
        input.db, input.safeStorage, input.platform
      )
      const usesInjectedRegistry = Boolean(
        input.dependencies?.reconcileDeviceRegistry || input.dependencies?.receiveChanges
      )
      if (!input.storageDirectory && !usesInjectedRegistry) {
        throw new Error('The secure device signing-key storage location is required before account synchronization can run.')
      }
      let localEncryptionSecurity: Awaited<ReturnType<typeof publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding>> | undefined
      if (input.storageDirectory) {
        const localRegistration = buildGoogleDriveAccountDeviceRegistration({
          db: input.db,
          workspaceId: input.workspaceId
        })
        await (input.dependencies?.publishLocalCredentialBinding ?? publishLocalGoogleDriveAccountDeviceCredentialBinding)({
          db: input.db,
          safeStorage: input.safeStorage,
          storageDirectory: input.storageDirectory!,
          ...(input.recoveryDirectory ? { recoveryDirectory: input.recoveryDirectory } : {}),
          accessToken,
          registration: localRegistration,
          ...(input.platform ? { platform: input.platform } : {})
        })
        try {
          localEncryptionSecurity = await (input.dependencies?.publishLocalEncryptionKeyBinding ?? publishLocalGoogleDriveAccountDeviceEncryptionKeyBinding)({
            db: input.db,
            safeStorage: input.safeStorage,
            storageDirectory: input.storageDirectory,
            ...(input.recoveryDirectory ? { recoveryDirectory: input.recoveryDirectory } : {}),
            accessToken,
            registration: localRegistration,
            ...(input.platform ? { platform: input.platform } : {})
          })
        } catch (error) {
          accountUserSyncError = error instanceof Error
            ? error.message
            : 'This computer could not publish its secure account-encryption identity.'
        }
      }
      const registry = input.dependencies?.reconcileDeviceRegistry
        ? await input.dependencies.reconcileDeviceRegistry({
            db: input.db, accessToken, workspaceId: input.workspaceId
          })
        : input.dependencies?.receiveChanges
          ? undefined
          : await reconcileGoogleDriveAccountDeviceRegistry({
              db: input.db, accessToken, workspaceId: input.workspaceId
            })
      const registeredDeviceIds=registry?.registeredDeviceIds
      const localResetState=readLocalGoogleDriveWorkspaceResetState(input.db,input.workspaceId)
      let workspaceResetGeneration=localResetState.generation
      let workspaceResetId=localResetState.resetId
      let workspaceReset: Awaited<ReturnType<typeof inspectGoogleDriveWorkspaceReset>> | undefined
      // A reset freezes new business writes immediately, but devices must still
      // exchange their already-queued final journal events before acknowledging
      // or applying it. The old records remain authoritative until all peers
      // have applied the signed final sequences.
      if (registry?.activeDeviceIds && (!input.dependencies?.receiveChanges || input.dependencies.inspectWorkspaceReset)) {
        workspaceReset = await (input.dependencies?.inspectWorkspaceReset ?? inspectGoogleDriveWorkspaceReset)({
          db: input.db, accessToken, workspaceId: input.workspaceId,
          activeDeviceIds: [...registry.activeDeviceIds]
        })
        if (workspaceReset.status === 'no-reset' && localResetState.generation !== 0) {
          throw new Error('The local computer has a reset generation missing from verified Drive history. Business synchronization is paused.')
        }
        if (workspaceReset.status === 'pending' || workspaceReset.status === 'applying' || workspaceReset.status === 'applied') {
          if (!workspaceReset.record && input.dependencies?.inspectWorkspaceReset) {
            throw new Error(workspaceReset.status === 'pending'
              ? 'A shared-workspace reset is awaiting acknowledgements from every registered computer. Business synchronization is paused to prevent old records from returning.'
              : 'A shared-workspace reset is fully acknowledged but has not yet been applied safely on this computer.')
          }
          if (!workspaceReset.record) {
            throw new Error('The verified workspace reset record is unavailable. Business synchronization is paused.')
          }
          if (localResetState.generation > workspaceReset.record.generation ||
              (localResetState.generation === workspaceReset.record.generation &&
               localResetState.resetId !== workspaceReset.record.resetId)) {
            throw new Error('The local reset generation conflicts with the verified Drive reset record.')
          }
          if (workspaceReset.status === 'applied') {
            if (localResetState.generation !== workspaceReset.generation ||
                localResetState.resetId !== workspaceReset.resetId) {
              throw new Error('Every computer has reported reset application, but this computer local generation does not match. Business synchronization is paused.')
            }
            clearLocalGoogleDriveWorkspaceResetPending(input.db)
          }
          if (workspaceReset.status === 'pending' || workspaceReset.status === 'applying') {
            // Keep writes frozen across crashes and while any peer is still
            // applying the same reset. Local application alone is not completion.
            markLocalGoogleDriveWorkspaceResetPending(input.db, {
              resetId: workspaceReset.record.resetId, generation: workspaceReset.record.generation
            })
          }
        }
      } else if (!input.dependencies?.receiveChanges) {
        throw new Error('The verified active device registry is unavailable; shared-workspace reset safety cannot be established.')
      }
      let publishedCount = 0
      if (input.dependencies?.publishChange) {
        // Preserve the single-record injection seam used by focused coordinator tests.
        for (let index = 0; index < 20; index += 1) {
          const publication = await input.dependencies.publishChange({
            db: input.db, accessToken, workspaceId: input.workspaceId
          })
          if (publication.status === 'idle') break
          publishedCount += 1
        }
      } else {
        const batch = await (input.dependencies?.publishChangesBatch ?? publishGoogleDriveCloudChangesBatch)({
          db: input.db, accessToken, workspaceId: input.workspaceId,
          limit: 20, concurrency: 4
        })
        publishedCount = batch.publishedCount
      }
      const received = await (input.dependencies?.receiveChanges ?? receiveGoogleDriveAccountCloudChanges)({
        db: input.db, accessToken, workspaceId: input.workspaceId,
        ...(registeredDeviceIds ? { registeredDeviceIds } : {})
      })
      const pendingReceiveCount = received.pendingCount ?? 0
      const pendingPublishCount = countUnpublishedLocalCloudChanges(input.db, input.workspaceId)
      let accountUserEventsReceived = 0
      let accountUserEventsPublished = 0
      let accountUserEventsPending = 0
      const accountUserOutboxExists = Boolean(input.db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_account_user_changes'"
      ).get())
      const accountUserSecurityReady = Boolean(
        localEncryptionSecurity?.registration?.deviceId &&
        localEncryptionSecurity?.signingBinding?.bindingId &&
        localEncryptionSecurity?.encryptionBinding?.bindingId
      )
      if (accountUserSecurityReady && localEncryptionSecurity && input.storageDirectory && accountUserOutboxExists) {
        try {
          const accountUserReceive = await (input.dependencies?.receiveAccountUserChanges ?? receiveGoogleDriveAccountUserEvents)({
            db: input.db,
            safeStorage: input.safeStorage,
            storageDirectory: input.storageDirectory,
            accessToken,
            workspaceId: input.workspaceId,
            localSecurity: localEncryptionSecurity,
            ...(input.platform ? { platform: input.platform } : {})
          })
          accountUserEventsReceived = accountUserReceive.applied
          accountUserEventsPending += accountUserReceive.waiting + accountUserReceive.conflicts
          if (accountUserReceive.conflicts > 0 || accountUserReceive.waiting > 0) {
            accountUserSyncError = 'Account user synchronization has unresolved revisions or account conflicts.'
          }
          const accountUserResult = await (input.dependencies?.publishAccountUserChanges ?? publishPendingGoogleDriveAccountUserChanges)({
            db: input.db,
            safeStorage: input.safeStorage,
            storageDirectory: input.storageDirectory,
            ...(input.recoveryDirectory ? { recoveryDirectory: input.recoveryDirectory } : {}),
            accessToken,
            workspaceId: input.workspaceId,
            localSecurity: localEncryptionSecurity,
            ...(input.platform ? { platform: input.platform } : {})
          })
          accountUserEventsPublished = accountUserResult.eventsPublished
          accountUserEventsPending += accountUserResult.eventsPending
          const adminLinkPending = input.db.prepare(
            "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_admin_account_link_pending'"
          ).get() as { setting_value: string } | undefined
          if (adminLinkPending?.setting_value === 'true') {
            accountUserEventsPending += 1
            accountUserSyncError = accountUserSyncError ||
              'Waiting for the workspace owner computer to link the administrator account.'
          }
        } catch (error) {
          accountUserSyncError = error instanceof Error
            ? error.message
            : 'Account user synchronization could not complete safely.'
          const pending = input.db.prepare(
            "SELECT COUNT(*) AS count FROM sync_account_user_event_deliveries WHERE status = 'pending'"
          ).get() as { count: number }
          const changes = input.db.prepare('SELECT COUNT(*) AS count FROM sync_account_user_changes').get() as { count: number }
          accountUserEventsPending = Math.max(accountUserEventsPending, pending.count + (pending.count === 0 ? changes.count : 0))
        }
      }
      const feedScanPending = received.feedScanPending === true
      const syncCompletedCleanly = received.conflicts === 0 && received.waitingForSequence === 0 &&
        !feedScanPending && pendingReceiveCount === 0 && pendingPublishCount === 0
      if (workspaceReset?.status === 'pending') {
        const resetRecord = workspaceReset.record
        if (!resetRecord) throw new Error('The verified workspace reset record is unavailable. Business synchronization is paused.')
        const localDevice = input.db.prepare(
          "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
        ).get() as { setting_value: string } | undefined
        if (!localDevice?.setting_value) throw new Error('Local synchronization device identity is unavailable for reset acknowledgement.')
        const alreadyAcknowledged = workspaceReset.acknowledgements?.some(item => item.deviceId === localDevice.setting_value)
        if (!alreadyAcknowledged && syncCompletedCleanly) {
          if (!input.dependencies?.createResetAcknowledgement && !input.storageDirectory) throw new Error('Protected device-key storage is unavailable; reset acknowledgement is paused.')
          const acknowledgement = await (input.dependencies?.createResetAcknowledgement ?? createLocalGoogleDriveWorkspaceResetAcknowledgement)({
            db: input.db, safeStorage: input.safeStorage, storageDirectory: input.storageDirectory ?? '',
            reset: resetRecord, ...(input.platform ? { platform: input.platform } : {})
          })
          await (input.dependencies?.publishResetAcknowledgement ?? publishGoogleDriveWorkspaceResetAcknowledgement)({
            accessToken, reset: resetRecord, acknowledgement
          })
        }
        if (!syncCompletedCleanly) {
          throw new Error(pendingPublishCount > 0
            ? 'This computer has frozen new business writes and is publishing its final journal events before it can acknowledge the shared reset.'
            : 'This computer must finish receiving the final peer journal events before it can acknowledge the shared reset.')
        }
        throw new Error('The shared-workspace reset is waiting for every registered computer to acknowledge its final journal sequence.')
      }
      if (workspaceReset?.status === 'applying') {
        const resetRecord = workspaceReset.record
        if (!resetRecord) throw new Error('The verified workspace reset record is unavailable. Business synchronization is paused.')
        if (!syncCompletedCleanly) {
          throw new Error('The shared-workspace reset is fully acknowledged, but this computer must finish receiving the final peer journal events before applying it.')
        }
        const applied = await (input.dependencies?.applyWorkspaceReset ?? applyGoogleDriveWorkspaceResetLocally)({
          db: input.db, reset: resetRecord, acknowledgements: workspaceReset.acknowledgements ?? [],
          activeDeviceIds: [...(registry?.activeDeviceIds ?? [])]
        })
        workspaceResetGeneration = applied.generation
        workspaceResetId = applied.resetId
        const localDevice = input.db.prepare(
          "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
        ).get() as { setting_value: string } | undefined
        if (!localDevice?.setting_value) throw new Error('Local synchronization device identity is unavailable for reset application acknowledgement.')
        const alreadyApplied = workspaceReset.appliedDeviceIds.includes(localDevice.setting_value)
        if (!alreadyApplied) {
          if (!input.dependencies?.createResetAppliedAcknowledgement && !input.storageDirectory) {
            throw new Error('Protected device-key storage is unavailable; reset application acknowledgement is paused.')
          }
          const appliedAcknowledgement = await (input.dependencies?.createResetAppliedAcknowledgement ??
            signLocalGoogleDriveWorkspaceResetAppliedAcknowledgement)({
            db: input.db,
            safeStorage: input.safeStorage,
            storageDirectory: input.storageDirectory ?? '',
            acknowledgement: {
              protocolVersion: 1,
              workspaceId: input.workspaceId,
              resetId: resetRecord.resetId,
              generation: resetRecord.generation,
              deviceId: localDevice.setting_value,
              appliedAt: new Date().toISOString()
            },
            ...(input.platform ? { platform: input.platform } : {})
          })
          await (input.dependencies?.publishResetAppliedAcknowledgement ??
            publishGoogleDriveWorkspaceResetAppliedAcknowledgement)({
            accessToken, reset: resetRecord, acknowledgement: appliedAcknowledgement
          })
        }
        const missingAfterLocalApply = workspaceReset.missingAppliedDeviceIds.filter(
          deviceId => deviceId !== localDevice.setting_value
        )
        if (missingAfterLocalApply.length > 0) {
          // applyGoogleDriveWorkspaceResetLocally clears the pre-apply marker
          // transactionally; re-establish it before yielding so a crash or
          // another renderer action cannot reopen business writes prematurely.
          markLocalGoogleDriveWorkspaceResetPending(input.db, {
            resetId: resetRecord.resetId, generation: resetRecord.generation
          })
          throw new Error('This computer applied the shared reset and published its signed confirmation. Waiting for every other registered computer to apply it before business synchronization resumes.')
        }
      }
      if (workspaceReset?.status === 'applied') {
        if (localResetState.generation !== workspaceReset.generation ||
            localResetState.resetId !== workspaceReset.resetId) {
          throw new Error('Every computer has reported reset application, but this computer local generation does not match. Business synchronization is paused.')
        }
        workspaceResetGeneration = workspaceReset.generation
        workspaceResetId = workspaceReset.resetId
        clearLocalGoogleDriveWorkspaceResetPending(input.db)
      }
      const credentialBindings = registry?.credentialBindings
      let acknowledgements: Awaited<ReturnType<typeof buildLocalGoogleDriveAccountDeviceAcknowledgementsV2>> = []
      if (syncCompletedCleanly && registry && credentialBindings && input.storageDirectory) {
        acknowledgements = await (input.dependencies?.buildAcknowledgementsV2 ?? buildLocalGoogleDriveAccountDeviceAcknowledgementsV2)({
          db: input.db,
          safeStorage: input.safeStorage,
          storageDirectory: input.storageDirectory,
          workspaceId: input.workspaceId,
          registrations: registry.registrations,
          credentialBindings,
          ...(input.platform ? { platform: input.platform } : {})
        })
      } else if (input.dependencies?.buildAcknowledgementsV2) {
        acknowledgements = await input.dependencies.buildAcknowledgementsV2({
          db: input.db,
          safeStorage: input.safeStorage,
          storageDirectory: input.storageDirectory ?? '',
          workspaceId: input.workspaceId,
          registrations: registry?.registrations ?? [],
          credentialBindings: credentialBindings ?? [],
          ...(input.platform ? { platform: input.platform } : {})
        })
      }
      let acknowledgementCount = 0
      for (const acknowledgement of acknowledgements) {
        await (input.dependencies?.publishAcknowledgementV2 ?? publishGoogleDriveAccountDeviceAcknowledgementV2)({
          accessToken, acknowledgement
        })
        acknowledgementCount += 1
      }
      // Retirement acknowledgements are published only after the receiver
      // has durably applied every available journal page. Registry reconciliation
      // exposes signed finalizations that do not yet have a retirement event;
      // the retiring computer remains active until all peers acknowledge.
      let retirementAcknowledgementCount = 0
      let retirementEventPublished = false
      if (syncCompletedCleanly && registry?.pendingRetirements?.length &&
          registry.credentialBindings && registry.activeDeviceIds && input.storageDirectory) {
        const localId = input.db.prepare(
          "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
        ).get() as { setting_value: string } | undefined
        const localRegistration = registry.registrations.find(item => item.deviceId === localId?.setting_value)
        const localBinding = registry.credentialBindings.find(item =>
          item.registration.deviceId === localId?.setting_value
        )?.binding
        if (!localRegistration || !localBinding || !registry.activeDeviceIds.has(localRegistration.deviceId)) {
          throw new Error('This computer cannot acknowledge retirement because its active registered signing identity is unavailable.')
        }
        for (const pending of registry.pendingRetirements) {
          if (pending.registration.deviceId === localRegistration.deviceId) continue
          const acknowledgement = await (input.dependencies?.buildRetirementAcknowledgement ??
            createLocalGoogleDriveAccountDeviceRetirementAcknowledgement)({
              db: input.db,
              safeStorage: input.safeStorage,
              storageDirectory: input.storageDirectory,
              workspaceId: input.workspaceId,
              activeDeviceIds: registry.activeDeviceIds,
              acknowledgingRegistration: localRegistration,
              acknowledgingCredentialBinding: localBinding,
              retiredRegistration: pending.registration,
              retiredCredentialBinding: pending.credentialBinding,
              finalization: pending.finalization,
              ...(input.platform ? { platform: input.platform } : {})
            })
          await (input.dependencies?.publishRetirementAcknowledgement ??
            publishGoogleDriveAccountDeviceRetirementAcknowledgement)({
              accessToken,
              acknowledgingRegistration: localRegistration,
              credentialBinding: localBinding,
              acknowledgement
            })
          retirementAcknowledgementCount += 1
        }
      }
      // The retiring computer publishes the final signed retirement event only
      // after every other computer in the verified active membership snapshot
      // has durably acknowledged this exact finalization.
      if (syncCompletedCleanly && registry?.pendingRetirements?.length &&
          registry.credentialBindings && registry.activeDeviceIds && input.storageDirectory) {
        const localId = input.db.prepare(
          "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
        ).get() as { setting_value: string } | undefined
        for (const pending of registry.pendingRetirements) {
          if (pending.registration.deviceId !== localId?.setting_value) continue
          const binding = registry.credentialBindings.find(item =>
            item.registration.deviceId === pending.registration.deviceId &&
            item.registration.registrationGeneration === pending.registration.registrationGeneration
          )?.binding
          if (!binding || !registry.activeDeviceIds.has(pending.registration.deviceId)) {
            throw new Error('This computer cannot complete retirement without its verified active signing identity.')
          }
          const activeRegistrations = registry.registrations.filter(item =>
            registry.activeDeviceIds!.has(item.deviceId)
          )
          const activeBindings = registry.credentialBindings.filter(item =>
            registry.activeDeviceIds!.has(item.registration.deviceId)
          )
          await (input.dependencies?.verifyRetirementAcknowledgementCoverage ??
            verifyGoogleDriveAccountDeviceRetirementAcknowledgementCoverage)({
            accessToken,
            workspaceId: input.workspaceId,
            retiredRegistration: pending.registration,
            retiredCredentialBinding: binding,
            finalization: pending.finalization,
            activeRegistrations,
            credentialBindings: activeBindings
          })
          // Membership can change while the acknowledgement records are being
          // downloaded. Re-read the immutable registry streams after coverage
          // verification and refuse to publish against a stale active-device set.
          const confirmedRegistry = await (input.dependencies?.reconcileDeviceRegistry ??
            reconcileGoogleDriveAccountDeviceRegistry)({
            db: input.db, accessToken, workspaceId: input.workspaceId
          })
          if (confirmedRegistry.registryDigest !== registry.registryDigest) {
            throw new Error('The Google account device registry changed during retirement acknowledgement verification. Retry synchronization before retiring this computer.')
          }
          const confirmedPending = confirmedRegistry.pendingRetirements?.find(item =>
            item.registration.deviceId === pending.registration.deviceId &&
            item.registration.registrationGeneration === pending.registration.registrationGeneration &&
            item.finalization.finalizationId === pending.finalization.finalizationId
          )
          if (!confirmedPending) {
            throw new Error('The retirement finalization changed while acknowledgement coverage was being verified. Sync is paused for recovery.')
          }
          const event = await (input.dependencies?.createRetirementEvent ??
            createGoogleDriveAccountDeviceRetirementEventV2)({
            registration: pending.registration,
            credentialBinding: binding,
            finalization: pending.finalization,
            occurredAt: new Date().toISOString(),
            signMessage: message => signLocalDeviceMessage(
              input.db, input.safeStorage, input.storageDirectory!, message,
              input.platform ?? process.platform,
              'BMC-ACCOUNT-DEVICE-RETIREMENT-EVENT-V2:'
            )
          })
          await (input.dependencies?.publishRetirementEvent ??
            publishGoogleDriveAccountDeviceRetirementEventV2)({
            accessToken, registration: pending.registration,
            credentialBinding: binding, finalization: pending.finalization, event
          })
          retirementEventPublished = true
        }
      }
      // A retirement event changes account membership. Do not report an
      // acknowledgement count verified against the pre-retirement registry
      // snapshot; the next cycle reconciles the newly published event first.
      const verifiedAcknowledgements = syncCompletedCleanly && registry?.credentialBindings && !retirementEventPublished
        ? await (input.dependencies?.verifyAcknowledgementsV2 ?? verifyGoogleDriveAccountAcknowledgementsV2)({
            db: input.db,
            accessToken,
            workspaceId: input.workspaceId,
            registrations: registry.registrations,
            credentialBindings: registry.credentialBindings
          })
        : []
      let checkpointPublished = false
      let verifiedCheckpointRecordCounts: AccountCloudCheckpointV2['recordCounts'] | null = null
      // A registry change invalidates older checkpoint candidates for new-device
      // restore. Publish one immutable checkpoint for the new complete registry
      // only after journal replay has reached a clean state. Existing candidates
      // remain untouched; journal replay continues to cover later changes.
      if (registry && syncCompletedCleanly && !retirementEventPublished) {
        const discover = input.dependencies?.discoverCheckpoints ?? discoverGoogleDriveAccountCheckpointV2Candidates
        const candidates: GoogleDriveAccountCheckpointV2Reference[] = await discover({
          accessToken, workspaceId: input.workspaceId
        })
        const matchingCandidates=candidates.filter(candidate=>{if(candidate.registryDigest!==registry.registryDigest)return false;if(candidate.resetGeneration>workspaceResetGeneration)throw new Error('Google Drive contains a checkpoint from a future reset generation. Automatic restore is paused.');return (candidate.resetGeneration??0)===workspaceResetGeneration&&(candidate.resetId??null)===workspaceResetId})
        const totalCandidateBytes = matchingCandidates.reduce((total, candidate) => total + candidate.size, 0)
        if (matchingCandidates.length > MAX_COMPATIBLE_CHECKPOINT_CANDIDATES ||
            !Number.isSafeInteger(totalCandidateBytes) || totalCandidateBytes > MAX_TOTAL_CHECKPOINT_VERIFICATION_BYTES) {
          verifiedCheckpointCache.delete(input.db)
          throw new Error('The account has too many compatible cloud checkpoints to verify safely. Automatic sync is paused for checkpoint recovery.')
        }
        if (matchingCandidates.length > 0) {
          const previousCache = verifiedCheckpointCache.get(input.db) ?? []
          const nextCache: VerifiedCheckpointCacheEntry[] = []
          const selectionCandidates: AccountCloudCheckpointSelectionCandidate[] = []
          for (const reference of matchingCandidates) {
            const cached = previousCache.find(entry => checkpointCacheMatches(
              entry, input.workspaceId, registry.registryDigest, reference, Date.now()
            ))
            const checkpoint = cached?.checkpoint ?? await (input.dependencies?.downloadCheckpoint ?? downloadGoogleDriveAccountCheckpointV2Candidate)({
              accessToken, reference
            })
            if (checkpoint.registryDigest !== registry.registryDigest ||
                checkpoint.checkpointId !== reference.checkpointId ||
                checkpoint.workspaceId !== input.workspaceId) {
              verifiedCheckpointCache.delete(input.db)
              throw new Error('An existing cloud checkpoint does not match its verified registry or workspace. Synchronization is paused.')
            }
            selectionCandidates.push({ checkpoint, registryDigest: reference.registryDigest })
            nextCache.push({
              workspaceId: input.workspaceId,
              registryDigest: registry.registryDigest,
              checkpointId: reference.checkpointId,
              fileId: reference.fileId,
              fileSha256: reference.fileSha256,
              contentSha256: reference.contentSha256,
              size: reference.size,
              checkpoint,
              verifiedAt: cached?.verifiedAt ?? Date.now()
            })
          }
          // Validate even a single candidate against the complete registry. Skipping
          // selection for one item would let an incomplete origin vector poison the
          // cache and make later new-computer restores fail.
          const selection = selectDominantAccountCloudCheckpointV2({
            workspaceId: input.workspaceId,
            registryDigest: registry.registryDigest,
            registryOrigins: registry.registrations.map(registration => ({
              deviceId: registration.deviceId,
              registrationGeneration: registration.registrationGeneration
            })),
            candidates:selectionCandidates,workspaceResetGeneration,workspaceResetId
          })
          if (selection.status === 'conflict') {
            verifiedCheckpointCache.delete(input.db)
            throw new Error(selection.reason + ' Checkpoint IDs: ' + selection.maximalCheckpointIds.join(', '))
          }
          if (selection.status === 'no-candidates') {
            throw new Error('Google Drive listed compatible checkpoints, but none could be selected safely.')
          }
          verifiedCheckpointCache.set(input.db, nextCache)
          verifiedCheckpointRecordCounts = selection.candidate.checkpoint.recordCounts
        } else {
          verifiedCheckpointCache.delete(input.db)
          const checkpoint = (input.dependencies?.createCheckpoint ?? createAccountCloudCheckpointV2)({
            db: input.db, workspaceId: input.workspaceId,
            verifiedRegistryDigest:registry.registryDigest,workspaceResetGeneration,workspaceResetId
          })
          if (checkpoint.registryDigest !== registry.registryDigest) {
            throw new Error('The captured checkpoint does not match the complete verified account device registry. Publication is paused.')
          }
          await (input.dependencies?.publishCheckpoint ?? publishGoogleDriveAccountCheckpointV2Candidate)({
            accessToken, checkpoint
          })
          verifiedCheckpointRecordCounts = checkpoint.recordCounts
          checkpointPublished = true
        }
      }
      const result: GoogleDriveAccountSyncResult = {
        mode: 'automatic',
        publishedCount,
        receivedCount: received.applied,
        pendingReceiveCount,
        pendingPublishCount,
        conflictCount: received.conflicts,
        waitingForSequence: received.waitingForSequence,
        acknowledgementCount,
        verifiedAcknowledgementCount: verifiedAcknowledgements.length,
        checkpointPublished,
        ...(accountUserOutboxExists && accountUserSecurityReady ? {
          accountUserEventsReceived,
          accountUserEventsPublished,
          accountUserEventsPending,
          ...(accountUserSyncError ? { accountUserSyncError } : {})
        } : {})
      }
      saveSyncStatus(input.db, {
        google_drive_auto_sync_state: accountUserSyncError || received.conflicts > 0 || received.waitingForSequence > 0
          ? 'attention'
          : feedScanPending || pendingReceiveCount > 0 || pendingPublishCount > 0 || accountUserEventsPending > 0 ? 'syncing' : 'idle',
        ...(syncCompletedCleanly && !accountUserSyncError ? { google_drive_auto_last_success_at: new Date().toISOString() } : {}),
        google_drive_auto_last_error: accountUserSyncError,
        google_drive_auto_last_published_count: String(publishedCount),
        google_drive_auto_last_received_count: String(received.applied),
        google_drive_auto_last_pending_receive_count: String(pendingReceiveCount),
        google_drive_auto_last_pending_publish_count: String(pendingPublishCount),
        google_drive_auto_account_user_events_received: String(accountUserEventsReceived),
        google_drive_auto_account_user_events_published: String(accountUserEventsPublished),
        google_drive_auto_account_user_events_pending: String(accountUserEventsPending),
        google_drive_auto_account_user_sync_error: accountUserSyncError,
        google_drive_auto_last_conflict_count: String(received.conflicts),
        google_drive_auto_last_waiting_count: String(received.waitingForSequence),
        ...(verifiedCheckpointRecordCounts ? {
          google_drive_auto_checkpoint_verified_at: new Date().toISOString(),
          google_drive_auto_checkpoint_business_days: String(verifiedCheckpointRecordCounts.businessDays),
          google_drive_auto_checkpoint_transactions: String(verifiedCheckpointRecordCounts.transactions),
          google_drive_auto_checkpoint_expenses: String(verifiedCheckpointRecordCounts.expenses),
          google_drive_auto_checkpoint_payments: String(verifiedCheckpointRecordCounts.payments),
          google_drive_auto_checkpoint_tombstones: String(verifiedCheckpointRecordCounts.tombstones)
        } : retirementEventPublished ? {
          google_drive_auto_checkpoint_verified_at: '',
          google_drive_auto_checkpoint_business_days: '0',
          google_drive_auto_checkpoint_transactions: '0',
          google_drive_auto_checkpoint_expenses: '0',
          google_drive_auto_checkpoint_payments: '0',
          google_drive_auto_checkpoint_tombstones: '0'
        } : {}),
        google_drive_auto_last_acknowledgement_count: String(acknowledgementCount),
        google_drive_auto_last_verified_acknowledgement_count: String(verifiedAcknowledgements.length),
        google_drive_auto_last_retirement_acknowledgement_count: String(retirementAcknowledgementCount)
      })
      return result
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown Google Drive synchronization error.'
      try {
        const offline = isLikelyNetworkUnavailable(error)
        saveSyncStatus(input.db, {
          google_drive_auto_sync_state: offline ? 'offline' : 'error',
          google_drive_auto_last_error: offline
            ? 'No internet connection. Changes are saved locally and will sync automatically when the connection returns.'
            : message.slice(0, 500)
        })
      } catch {
        // Preserve the original sync error if status persistence also fails.
      }
      throw error
    }
  })
  activeCycles.set(input.db, cycle)
  void cycle.finally(() => {
    if (activeCycles.get(input.db) === cycle) activeCycles.delete(input.db)
  }).catch(() => undefined)
  return cycle
}
