import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { readLocalGoogleDriveWorkspaceResetState } from './sync-google-drive-workspace-reset-local-state.ts'
import {
  assertValidSyncBootstrapSnapshot,
  createSyncBootstrapSnapshot,
  type SyncBootstrapSnapshot
} from './sync-bootstrap.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SUPPORTED_ENTITY_TYPES = [
  'bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'
] as const

export interface AccountCloudCheckpointOriginBaseline {
  originDeviceId: string
  registrationGeneration: number
  highestContiguousSequence: number
}

export interface AccountCloudCheckpointV2 {
  protocolVersion: 2
  checkpointId: string
  workspaceId: string
  registryDigest: string
  resetGeneration?: number
  resetId?: string | null
  createdAt: string
  snapshot: SyncBootstrapSnapshot
  originBaselines: AccountCloudCheckpointOriginBaseline[]
  schemaCompatibility: { minimum: 1; maximum: 1 }
  supportedEntityTypes: readonly string[]
  recordCounts: {
    businessDays: number
    transactions: number
    expenses: number
    payments: number
    tombstones: number
  }
  contentSha256: string
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(object).sort().map(key => [key, canonicalize(object[key])]))
  }
  return value
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(value))).digest('hex')
}

function assertUuid(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !UUID.test(value)) {
    throw new Error('Invalid account cloud checkpoint identity: ' + label)
  }
}

function countRecords(db: Database.Database, sql: string, ...parameters: string[]): number {
  const row = db.prepare(sql).get(...parameters) as { count: number }
  if (!Number.isSafeInteger(row.count) || row.count < 0) {
    throw new Error('Account cloud checkpoint encountered an invalid database count.')
  }
  return row.count
}

function readOriginBaselines(
  db: Database.Database,
  workspaceId: string,
  verifiedRegistryDigest?: string
): { originBaselines: AccountCloudCheckpointOriginBaseline[]; registryDigest: string } {
  const local = db.prepare(`
    SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'
  `).get() as { setting_value: string } | undefined
  const localId = local?.setting_value
  assertUuid(localId, 'local device')
  const localDevice = db.prepare(
    'SELECT status FROM devices WHERE id = ?'
  ).get(localId) as { status: string } | undefined
  if (!localDevice || localDevice.status !== 'active') {
    throw new Error('Checkpoint capture requires this computer to be active.')
  }

  const counter = db.prepare(
    'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
  ).get(localId) as { next_sequence: number } | undefined
  if (!counter || !Number.isSafeInteger(counter.next_sequence) || counter.next_sequence < 0) {
    throw new Error('Checkpoint capture requires a valid local device sequence counter.')
  }

  // A checkpoint contains the complete local business state. Its local origin
  // baseline must therefore never move past an event that has not been durably
  // published to Drive. Otherwise a bounded outbox batch could leave events
  // unpublished while the snapshot silently marks them as already covered.
  const priorSnapshot = db.prepare(`
    SELECT last_sequence FROM sync_cloud_snapshot_source_baselines
    WHERE workspace_id = ? AND origin_device_id = ?
  `).get(workspaceId, localId) as { last_sequence: number } | undefined
  const priorBaseline = priorSnapshot?.last_sequence ?? 0
  if (!Number.isSafeInteger(priorBaseline) || priorBaseline < 0 ||
      priorBaseline > counter.next_sequence) {
    throw new Error('Checkpoint capture found an invalid prior local snapshot baseline.')
  }
  const publicationCoverage = db.prepare(`
    SELECT COUNT(*) AS count, MIN(device_sequence) AS minimum, MAX(device_sequence) AS maximum
    FROM sync_cloud_publications
    WHERE origin_device_id = ? AND device_sequence > ? AND device_sequence <= ?
  `).get(localId, priorBaseline, counter.next_sequence) as {
    count: number
    minimum: number | null
    maximum: number | null
  }
  const expectedPublishedCount = counter.next_sequence - priorBaseline
  if (!Number.isSafeInteger(publicationCoverage.count) ||
      publicationCoverage.count !== expectedPublishedCount ||
      (expectedPublishedCount > 0 &&
        (publicationCoverage.minimum !== priorBaseline + 1 ||
         publicationCoverage.maximum !== counter.next_sequence))) {
    throw new Error('Checkpoint capture is blocked until every local journal event after the previous snapshot has been published and verified.')
  }
  const unpublishedLocalChange = db.prepare(`
    SELECT 1 AS present
    FROM sync_queue AS queue
    LEFT JOIN sync_cloud_publications AS publication
      ON publication.change_id = queue.id
    WHERE queue.device_id = ? AND queue.device_sequence > ?
      AND queue.device_sequence <= ? AND publication.change_id IS NULL
    LIMIT 1
  `).get(localId, priorBaseline, counter.next_sequence)
  if (unpublishedLocalChange) {
    throw new Error('Checkpoint capture is blocked by unpublished local journal changes.')
  }

  const registrations = db.prepare(`
    SELECT device_id, registration_generation, protocol_version, status,
      device_name, supported_entity_types, registered_at
    FROM sync_cloud_account_device_registrations
    WHERE workspace_id = ?
    ORDER BY device_id
  `).all(workspaceId) as Array<{
    device_id: string
    registration_generation: number
    protocol_version: number
    status: string
    device_name: string
    supported_entity_types: string
    registered_at: string
  }>
  if (registrations.length === 0) {
    throw new Error('Checkpoint capture requires a reconciled account device registry.')
  }

  const registeredIds = new Set<string>()
  const baselines: AccountCloudCheckpointOriginBaseline[] = []
  let localRegistrationFound = false

  for (const registration of registrations) {
    assertUuid(registration.device_id, 'registered origin')
    if (registeredIds.has(registration.device_id)) {
      throw new Error('Checkpoint registry contains a duplicate device identity.')
    }
    registeredIds.add(registration.device_id)
    if (!Number.isSafeInteger(registration.registration_generation) ||
        registration.registration_generation < 1 || registration.protocol_version !== 1) {
      throw new Error('Checkpoint registry contains an unsupported registration generation.')
    }
    const retired = registration.status === 'retired'
    if (registration.status !== 'active' && !retired) {
      throw new Error('Checkpoint capture is paused while a registered computer requires recovery.')
    }
    if (retired && registration.device_id === localId) {
      throw new Error('A retired computer cannot create a new account checkpoint.')
    }
    const retirementCoverage = retired
      ? db.prepare(`
          SELECT final_sequence, acknowledgement_count, acknowledgement_coverage_digest
          FROM sync_cloud_account_device_retirement_coverage
          WHERE workspace_id = ? AND device_id = ? AND registration_generation = ?
        `).get(workspaceId, registration.device_id, registration.registration_generation) as {
          final_sequence: number
          acknowledgement_count: number
          acknowledgement_coverage_digest: string
        } | undefined
      : undefined
    if (retired && (!retirementCoverage ||
        !Number.isSafeInteger(retirementCoverage.final_sequence) ||
        retirementCoverage.final_sequence < 0 ||
        !Number.isSafeInteger(retirementCoverage.acknowledgement_count) ||
        retirementCoverage.acknowledgement_count < 0 ||
        !/^[a-f0-9]{64}$/.test(retirementCoverage.acknowledgement_coverage_digest))) {
      throw new Error('Checkpoint capture is blocked because the retired origin has no verified final-sequence coverage proof.')
    }

    if (registration.device_id === localId) {
      localRegistrationFound = true
      baselines.push({
        originDeviceId: registration.device_id,
        registrationGeneration: registration.registration_generation,
        highestContiguousSequence: counter.next_sequence
      })
      continue
    }

    const device = db.prepare('SELECT status FROM devices WHERE id = ?')
      .get(registration.device_id) as { status: string } | undefined
    const cursor = db.prepare(`
      SELECT last_applied_sequence FROM sync_cloud_receive_cursors
      WHERE workspace_id = ? AND origin_device_id = ?
    `).get(workspaceId, registration.device_id) as { last_applied_sequence: number } | undefined
    const state = db.prepare(`
      SELECT last_server_sequence, sync_status FROM sync_state WHERE device_id = ?
    `).get(registration.device_id) as {
      last_server_sequence: number
      sync_status: string
    } | undefined

    if (!device || device.status !== 'cloud' || !cursor || !state) {
      throw new Error('Checkpoint capture is blocked because a registered computer has incomplete local origin state.')
    }
    if (!Number.isSafeInteger(cursor.last_applied_sequence) || cursor.last_applied_sequence < 0 ||
        !Number.isSafeInteger(state.last_server_sequence) ||
        state.last_server_sequence !== cursor.last_applied_sequence) {
      throw new Error('Checkpoint capture is blocked because an origin cursor and sync state disagree.')
    }
    if (state.sync_status !== 'idle') {
      throw new Error('Checkpoint capture is blocked while a registered computer has pending synchronization or recovery.')
    }
    const conflict = db.prepare(`
      SELECT 1 AS present FROM sync_conflict_records
      WHERE origin_device_id = ? AND resolution_status = 'pending' LIMIT 1
    `).get(registration.device_id)
    if (conflict) {
      throw new Error('Checkpoint capture is blocked by an unresolved synchronization conflict.')
    }
    if (retired && cursor.last_applied_sequence !== retirementCoverage?.final_sequence) {
      throw new Error('Checkpoint capture is blocked until this computer has applied the retired origin final sequence.')
    }
    baselines.push({
      originDeviceId: registration.device_id,
      registrationGeneration: registration.registration_generation,
      highestContiguousSequence: retired
        ? retirementCoverage!.final_sequence
        : cursor.last_applied_sequence
    })
  }

  if (!localRegistrationFound) {
    throw new Error('This computer is missing from the reconciled account device registry.')
  }

  const unregisteredCloudDevice = db.prepare(`
    SELECT id FROM devices WHERE status = 'cloud'
  `).all() as { id: string }[]
  if (unregisteredCloudDevice.some(device => !registeredIds.has(device.id))) {
    throw new Error('Checkpoint capture found a cloud origin outside the reconciled account registry.')
  }

  const extraCursor = db.prepare(`
    SELECT origin_device_id FROM sync_cloud_receive_cursors
    WHERE workspace_id = ?
  `).all(workspaceId) as { origin_device_id: string }[]
  if (extraCursor.some(cursor => !registeredIds.has(cursor.origin_device_id))) {
    throw new Error('Checkpoint capture found a receive cursor outside the reconciled account registry.')
  }

  const localState = db.prepare(
    'SELECT sync_status FROM sync_state WHERE device_id = ?'
  ).get(localId) as { sync_status: string } | undefined
  if (!localState || localState.sync_status !== 'idle') {
    throw new Error('Checkpoint capture is blocked while this computer has pending synchronization or recovery.')
  }

  if (countRecords(db, "SELECT COUNT(*) AS count FROM sync_inbox WHERE apply_status IN ('received', 'failed', 'conflict')") > 0) {
    throw new Error('Checkpoint capture is blocked by unapplied incoming synchronization changes.')
  }
  if (countRecords(db, "SELECT COUNT(*) AS count FROM sync_conflict_records WHERE resolution_status = 'pending'") > 0) {
    throw new Error('Checkpoint capture is blocked by unresolved synchronization conflicts.')
  }
  if (verifiedRegistryDigest !== undefined && !/^[a-f0-9]{64}$/.test(verifiedRegistryDigest)) {
    throw new Error('The verified account device registry digest is invalid.')
  }
  const registryDigest = verifiedRegistryDigest ?? digest(registrations.map(registration => ({
    workspaceId,
    deviceId: registration.device_id,
    registrationGeneration: registration.registration_generation,
    protocolVersion: registration.protocol_version,
    deviceName: registration.device_name,
    supportedEntityTypes: registration.supported_entity_types,
    registeredAt: registration.registered_at,
    status: registration.status
  })))
  return { originBaselines: baselines, registryDigest }
}

/** Validates the v2 envelope and its digest without mutating the database. */
export function assertValidAccountCloudCheckpointV2(
  value: unknown
): asserts value is AccountCloudCheckpointV2 {
  const checkpoint = value as AccountCloudCheckpointV2
  if (!checkpoint || checkpoint.protocolVersion !== 2) {
    throw new Error('Unsupported account cloud checkpoint version.')
  }
  assertUuid(checkpoint.checkpointId, 'checkpoint ID')
  assertUuid(checkpoint.workspaceId, 'workspace ID')
  if (typeof checkpoint.registryDigest !== 'string' || !/^[a-f0-9]{64}$/.test(checkpoint.registryDigest)) {
    throw new Error('Account cloud checkpoint registry digest is invalid.')
  }
  const resetGeneration=checkpoint.resetGeneration??0,resetId=checkpoint.resetId??null
  if(!Number.isSafeInteger(resetGeneration)||resetGeneration<0||(resetGeneration===0&&resetId!==null)||(resetGeneration>0&&(typeof resetId!=='string'||!UUID.test(resetId))))throw new Error('Account cloud checkpoint reset generation is invalid.')
  if (typeof checkpoint.createdAt !== 'string' || !Number.isFinite(Date.parse(checkpoint.createdAt))) {
    throw new Error('Invalid account cloud checkpoint timestamp.')
  }
  assertValidSyncBootstrapSnapshot(checkpoint.snapshot)
  if (!Array.isArray(checkpoint.originBaselines) || checkpoint.originBaselines.length < 1) {
    throw new Error('Account cloud checkpoint has no origin baseline vector.')
  }
  const origins = new Set<string>()
  for (const baseline of checkpoint.originBaselines) {
    assertUuid(baseline.originDeviceId, 'baseline origin')
    if (origins.has(baseline.originDeviceId)) {
      throw new Error('Account cloud checkpoint contains duplicate origin baselines.')
    }
    origins.add(baseline.originDeviceId)
    if (!Number.isSafeInteger(baseline.registrationGeneration) || baseline.registrationGeneration < 1 ||
        !Number.isSafeInteger(baseline.highestContiguousSequence) || baseline.highestContiguousSequence < 0) {
      throw new Error('Account cloud checkpoint contains an invalid origin baseline.')
    }
  }
  const sourceBaseline = checkpoint.originBaselines.find(
    item => item.originDeviceId === checkpoint.snapshot.sourceDeviceId
  )
  if (!sourceBaseline) {
    throw new Error('Account cloud checkpoint is missing the snapshot source baseline.')
  }
  if (sourceBaseline.highestContiguousSequence !== checkpoint.snapshot.sourceLastSequence) {
    throw new Error('Account cloud checkpoint source baseline does not match its snapshot sequence.')
  }
  if (checkpoint.schemaCompatibility?.minimum !== 1 || checkpoint.schemaCompatibility.maximum !== 1 ||
      JSON.stringify(checkpoint.supportedEntityTypes) !== JSON.stringify(SUPPORTED_ENTITY_TYPES)) {
    throw new Error('Account cloud checkpoint schema or entity compatibility is unsupported.')
  }
  const expectedCounts = {
    businessDays: checkpoint.snapshot.businessDays.length,
    transactions: checkpoint.snapshot.transactions.length,
    expenses: checkpoint.snapshot.expenses.length,
    payments: checkpoint.snapshot.payments.length,
    tombstones: checkpoint.snapshot.tombstones.length
  }
  if (JSON.stringify(checkpoint.recordCounts) !== JSON.stringify(expectedCounts)) {
    throw new Error('Account cloud checkpoint record counts do not match its snapshot.')
  }
  const { contentSha256, ...body } = checkpoint
  if (typeof contentSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(contentSha256) ||
      digest(body) !== contentSha256) {
    throw new Error('Account cloud checkpoint integrity check failed.')
  }
}

/**
 * Captures business data and all account origin baselines inside one SQLite
 * read transaction. This is read-only and does not publish or prune cloud data.
 */
export function createAccountCloudCheckpointV2(input: {
  db: Database.Database
  workspaceId: string
  createdAt?: string
  /** Digest returned by the complete cloud registry and signed-credential verification in this sync cycle. */
  verifiedRegistryDigest?: string
  workspaceResetGeneration?: number
  workspaceResetId?: string | null
}): AccountCloudCheckpointV2 {
  assertUuid(input.workspaceId, 'workspace ID')
  const createdAt = input.createdAt ?? new Date().toISOString()
  if (!Number.isFinite(Date.parse(createdAt))) {
    throw new Error('Account cloud checkpoint timestamp is invalid.')
  }

  const capture = input.db.transaction(() => {
    const { originBaselines, registryDigest } = readOriginBaselines(input.db, input.workspaceId, input.verifiedRegistryDigest)
    const resetState=readLocalGoogleDriveWorkspaceResetState(input.db,input.workspaceId)
    if(input.workspaceResetGeneration!==undefined&&input.workspaceResetGeneration!==resetState.generation)throw new Error('Checkpoint capture reset generation changed during the sync cycle.')
    if(input.workspaceResetId!==undefined&&input.workspaceResetId!==resetState.resetId)throw new Error('Checkpoint capture reset identity changed during the sync cycle.')
    const snapshot = createSyncBootstrapSnapshot(input.db)
    return {
      protocolVersion: 2 as const,
      checkpointId: randomUUID(),
      workspaceId: input.workspaceId,
      registryDigest,
      resetGeneration:resetState.generation,
      resetId:resetState.resetId,
      createdAt,
      snapshot,
      originBaselines,
      schemaCompatibility: { minimum: 1 as const, maximum: 1 as const },
      supportedEntityTypes: SUPPORTED_ENTITY_TYPES,
      recordCounts: {
        businessDays: snapshot.businessDays.length,
        transactions: snapshot.transactions.length,
        expenses: snapshot.expenses.length,
        payments: snapshot.payments.length,
        tombstones: snapshot.tombstones.length
      }
    }
  })
  const body = capture()
  const checkpoint = { ...body, contentSha256: digest(body) }
  assertValidAccountCloudCheckpointV2(checkpoint)
  return checkpoint
}
