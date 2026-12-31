import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  downloadGoogleDriveAccountDeviceRegistration,
  listGoogleDriveAccountDeviceRegistrations,
  type GoogleDriveAccountDeviceRegistrationReference
} from './sync-google-drive-account-device-registration-transport.ts'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import {
  downloadGoogleDriveAccountDeviceRegistryEvent,
  listGoogleDriveAccountDeviceRegistryEvents,
  type GoogleDriveAccountDeviceRegistryEvent,
  type GoogleDriveAccountDeviceRegistryEventReference
} from './sync-google-drive-account-device-registry-events-transport.ts'
import { verifyGoogleDriveAccountDeviceRegistry } from './sync-google-drive-account-device-registry-verifier.ts'
import { buildGoogleDriveAccountDeviceRegisteredEvent } from './sync-google-drive-account-device-registry-event-builder.ts'
import { publishGoogleDriveAccountDeviceRegistryEvent } from './sync-google-drive-account-device-registry-events-transport.ts'
import { verifyGoogleDriveAccountDeviceCredentialBinding, type GoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding.ts'
import {
  downloadGoogleDriveAccountDeviceRetirementFinalization,
  listGoogleDriveAccountDeviceRetirementFinalizations,
  type GoogleDriveAccountDeviceRetirementFinalizationReference
} from './sync-google-drive-account-device-retirement-finalization-transport.ts'
import {
  downloadGoogleDriveAccountDeviceRetirementEventV2,
  listGoogleDriveAccountDeviceRetirementEventsV2,
  type GoogleDriveAccountDeviceRetirementEventV2Reference
} from './sync-google-drive-account-device-retirement-event-v2-transport.ts'
import type { GoogleDriveAccountDeviceRetirementEventV2 } from './sync-google-drive-account-device-retirement-event-v2.ts'
import {
  verifyGoogleDriveAccountDeviceRetirementAcknowledgementCoverage
} from './sync-google-drive-account-device-retirement-acknowledgement-verifier.ts'
import type { GoogleDriveAccountDeviceRetirementFinalization } from './sync-google-drive-account-device-retirement-finalization.ts'
import {
  downloadGoogleDriveAccountDeviceCredentialBinding,
  listGoogleDriveAccountDeviceCredentialBindings,
  type GoogleDriveAccountDeviceCredentialBindingReference
} from './sync-google-drive-account-device-credential-binding-transport.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH = /^[a-f0-9]{64}$/

type RegistryDependencies = {
  list: typeof listGoogleDriveAccountDeviceRegistrations
  download: typeof downloadGoogleDriveAccountDeviceRegistration
  listEvents: typeof listGoogleDriveAccountDeviceRegistryEvents
  downloadEvent: typeof downloadGoogleDriveAccountDeviceRegistryEvent
  publishEvent: typeof publishGoogleDriveAccountDeviceRegistryEvent
  listCredentialBindings: typeof listGoogleDriveAccountDeviceCredentialBindings
  downloadCredentialBinding: typeof downloadGoogleDriveAccountDeviceCredentialBinding
  listRetirementFinalizations: typeof listGoogleDriveAccountDeviceRetirementFinalizations
  downloadRetirementFinalization: typeof downloadGoogleDriveAccountDeviceRetirementFinalization
  listRetirementEventsV2: typeof listGoogleDriveAccountDeviceRetirementEventsV2
  downloadRetirementEventV2: typeof downloadGoogleDriveAccountDeviceRetirementEventV2
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('Account device registry contains an unsupported value.')
}
function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}

function localDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) {
    throw new Error('Local synchronization device identity is unavailable.')
  }
  return row.setting_value
}

function sameRegistration(
  stored: {
    device_name: string
    protocol_version: number
    supported_entity_types: string
    registered_at: string
    status: string
  },
  incoming: GoogleDriveAccountDeviceRegistration,
  expectedStatus: 'active' | 'retired'
): boolean {
  return stored.device_name === incoming.deviceName &&
    stored.protocol_version === incoming.protocolVersion &&
    stored.supported_entity_types === JSON.stringify(incoming.supportedEntityTypes) &&
    stored.registered_at === incoming.registeredAt &&
    (stored.status === expectedStatus || (expectedStatus === 'retired' && stored.status === 'active'))
}

/**
 * Reconciles registrations and their immutable event history before any
 * journal publication, receipt, acknowledgement, or checkpoint work begins.
 * Incomplete or contradictory history fails closed.
 */
export interface PendingGoogleDriveAccountDeviceRetirement {
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
}

export async function reconcileGoogleDriveAccountDeviceRegistry(input: {
  db: Database.Database
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
  dependencies?: Partial<RegistryDependencies>
  /** Bootstrap may inspect the cloud registry before this new computer is registered. */
  requireLocalDevice?: boolean
  /** Bootstrap uses a read-only registry view before importing cloud state. */
  persist?: boolean
}): Promise<{ registrations: GoogleDriveAccountDeviceRegistration[]; credentialBindings?: Array<{ registration: GoogleDriveAccountDeviceRegistration; binding: GoogleDriveAccountDeviceCredentialBinding }>; registeredDeviceIds: ReadonlySet<string>; activeDeviceIds?: ReadonlySet<string>; pendingRetirements?: PendingGoogleDriveAccountDeviceRetirement[]; registryDigest: string }> {
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const list = input.dependencies?.list ?? listGoogleDriveAccountDeviceRegistrations
  const download = input.dependencies?.download ?? downloadGoogleDriveAccountDeviceRegistration
  const listEvents = input.dependencies?.listEvents ?? listGoogleDriveAccountDeviceRegistryEvents
  const downloadEvent = input.dependencies?.downloadEvent ?? downloadGoogleDriveAccountDeviceRegistryEvent
  const publishEvent = input.dependencies?.publishEvent ?? publishGoogleDriveAccountDeviceRegistryEvent
  const listCredentialBindings = input.dependencies?.listCredentialBindings ?? listGoogleDriveAccountDeviceCredentialBindings
  const downloadCredentialBinding = input.dependencies?.downloadCredentialBinding ?? downloadGoogleDriveAccountDeviceCredentialBinding
  const listRetirementFinalizations = input.dependencies?.listRetirementFinalizations ?? listGoogleDriveAccountDeviceRetirementFinalizations
  const downloadRetirementFinalization = input.dependencies?.downloadRetirementFinalization ?? downloadGoogleDriveAccountDeviceRetirementFinalization
  const listRetirementEventsV2 = input.dependencies?.listRetirementEventsV2 ?? listGoogleDriveAccountDeviceRetirementEventsV2
  const downloadRetirementEventV2 = input.dependencies?.downloadRetirementEventV2 ?? downloadGoogleDriveAccountDeviceRetirementEventV2

  const references: GoogleDriveAccountDeviceRegistrationReference[] = await list({
    accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher
  })
  const registrations: GoogleDriveAccountDeviceRegistration[] = []
  const generations = new Map<string, number>()
  for (const reference of references) {
    const prior = generations.get(reference.deviceId)
    if (prior !== undefined) {
      throw new Error('Multiple account registration generations exist for one computer. Device recovery is required; sync is paused.')
    }
    generations.set(reference.deviceId, reference.registrationGeneration)
    if (reference.registrationGeneration !== 1) {
      throw new Error('This account device registration generation is not supported yet. Sync is paused for safe recovery.')
    }
    const registration = await download({ accessToken: input.accessToken, reference, fetcher })
    if (registration.workspaceId !== input.workspaceId ||
        registration.deviceId !== reference.deviceId ||
        registration.registrationGeneration !== reference.registrationGeneration) {
      throw new Error('Downloaded account device registration does not match its cloud reference.')
    }
    registrations.push(registration)
  }

  const eventReferences: GoogleDriveAccountDeviceRegistryEventReference[] = await listEvents({
    accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher
  })
  const events: GoogleDriveAccountDeviceRegistryEvent[] = []
  const verifiedEventReferences: Array<{ reference: GoogleDriveAccountDeviceRegistryEventReference; event: GoogleDriveAccountDeviceRegistryEvent }> = []
  for (const reference of eventReferences) {
    const event = await downloadEvent({ accessToken: input.accessToken, reference, fetcher })
    if (reference.workspaceId !== input.workspaceId ||
        reference.eventId !== event.eventId ||
        reference.deviceId !== event.deviceId ||
        reference.registrationGeneration !== event.registrationGeneration ||
        reference.eventType !== event.eventType ||
        !HASH.test(reference.digest) ||
        digest(event) !== reference.digest) {
      throw new Error('Downloaded account registry event does not match its cloud reference or content digest.')
    }
    events.push(event)
    verifiedEventReferences.push({ reference, event })
  }

  // Upgrade registrations created by earlier app versions. Build missing
  // deterministic events in memory first; do not mutate Drive until the complete
  // registry and every device's signed credential have passed verification.
  const registeredEventKeys = new Set(events
    .filter(event => event.eventType === 'device_registered')
    .map(event => event.deviceId + ':' + event.registrationGeneration))
  const pendingBackfillEvents: GoogleDriveAccountDeviceRegistryEvent[] = []
  for (const registration of registrations) {
    const key = registration.deviceId + ':' + registration.registrationGeneration
    if (registeredEventKeys.has(key)) continue
    const event = buildGoogleDriveAccountDeviceRegisteredEvent({ registration })
    events.push(event)
    pendingBackfillEvents.push(event)
    registeredEventKeys.add(key)
  }

  let verified = verifyGoogleDriveAccountDeviceRegistry({
    workspaceId: input.workspaceId, registrations, events
  })

  // A registration is not a trusted signing identity until its own computer
  // has published one immutable, self-signed Ed25519 binding. Never synthesize
  // bindings for remote devices or infer a public key from journal signatures.
  const credentialReferences: GoogleDriveAccountDeviceCredentialBindingReference[] =
    await listCredentialBindings({
      accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher
    })
  const registrationsByKey = new Map(registrations.map(registration => [
    registration.deviceId + ':' + registration.registrationGeneration, registration
  ]))
  const credentialReferencesByKey = new Map<string, GoogleDriveAccountDeviceCredentialBindingReference>()
  for (const reference of credentialReferences) {
    const key = reference.deviceId + ':' + reference.registrationGeneration
    if (!registrationsByKey.has(key)) {
      throw new Error('A cloud device credential refers to an unknown account registration. Sync is paused.')
    }
    if (credentialReferencesByKey.has(key)) {
      throw new Error('Multiple signed credentials exist for one account registration. Sync is paused.')
    }
    if (reference.workspaceId !== input.workspaceId) {
      throw new Error('A cloud device credential belongs to a different account workspace. Sync is paused.')
    }
    credentialReferencesByKey.set(key, reference)
  }
  const verifiedCredentialBindings: Array<{ registration: GoogleDriveAccountDeviceRegistration; binding: GoogleDriveAccountDeviceCredentialBinding }> = []
  const verifiedCredentialDigests: Array<{
    deviceId: string
    registrationGeneration: number
    bindingId: string
    digest: string
  }> = []
  for (const [key, registration] of registrationsByKey) {
    const reference = credentialReferencesByKey.get(key)
    if (!reference) {
      throw new Error('A registered computer has not published its signed device credential. Update and reconnect that computer before account synchronization can continue.')
    }
    const binding = await downloadCredentialBinding({
      accessToken: input.accessToken, reference, registration, fetcher
    })
    if (binding.workspaceId !== registration.workspaceId ||
        binding.deviceId !== registration.deviceId ||
        binding.registrationGeneration !== registration.registrationGeneration ||
        binding.bindingId !== reference.bindingId ||
        !verifyGoogleDriveAccountDeviceCredentialBinding({ registration, binding })) {
      throw new Error('A signed device credential does not match its exact account registration. Sync is paused.')
    }
    verifiedCredentialBindings.push({ registration, binding })
    verifiedCredentialDigests.push({
      deviceId: registration.deviceId,
      registrationGeneration: registration.registrationGeneration,
      bindingId: binding.bindingId,
      digest: reference.digest
    })
  }

  // A v2 signed retirement event is the only evidence that can transition a
  // registration to retired. Its finalization and every contemporaneous active
  // computer's durable receipt must verify before that origin leaves membership.
  const finalizationReferences: GoogleDriveAccountDeviceRetirementFinalizationReference[] =
    await listRetirementFinalizations({
      accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher
    })
  const retirementEventReferences: GoogleDriveAccountDeviceRetirementEventV2Reference[] =
    await listRetirementEventsV2({
      accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher
    })
  const finalizationReferencesByKey = new Map<string, GoogleDriveAccountDeviceRetirementFinalizationReference>()
  for (const reference of finalizationReferences) {
    const key = reference.deviceId + ':' + reference.registrationGeneration
    if (!registrationsByKey.has(key) || finalizationReferencesByKey.has(key)) {
      throw new Error('A retirement finalization refers to an unknown or duplicate account registration.')
    }
    finalizationReferencesByKey.set(key, reference)
  }
  const retirementEventsByKey = new Map<string, {
    reference: GoogleDriveAccountDeviceRetirementEventV2Reference
    event: GoogleDriveAccountDeviceRetirementEventV2
    finalization: GoogleDriveAccountDeviceRetirementFinalization
  }>()
  for (const reference of retirementEventReferences) {
    const key = reference.deviceId + ':' + reference.registrationGeneration
    const registration = registrationsByKey.get(key)
    const binding = verifiedCredentialBindings.find(item =>
      item.registration.deviceId === reference.deviceId &&
      item.registration.registrationGeneration === reference.registrationGeneration
    )?.binding
    const finalizationReference = finalizationReferencesByKey.get(key)
    if (!registration || !binding || !finalizationReference ||
        finalizationReference.finalizationId !== reference.finalizationId) {
      throw new Error('A signed retirement event is missing its exact registration, credential, or finalization.')
    }
    const finalization = await downloadRetirementFinalization({
      accessToken: input.accessToken, reference: finalizationReference,
      registration, credentialBinding: binding, fetcher
    })
    const event = await downloadRetirementEventV2({
      accessToken: input.accessToken, reference, registration,
      credentialBinding: binding, finalization, fetcher
    })
    retirementEventsByKey.set(key, { reference, event, finalization })
  }
  // A finalization without its retirement event is an in-progress retirement,
  // not a completed membership change. Keep the device active and allow peers
  // to receive its final journal records; otherwise an offline/lagging peer
  // could never reach finalSequence and publish the acknowledgement required
  // before the retirement event can be accepted. Every published retirement
  // event still requires its exact finalization above.

  // Pending signed finalizations are returned to the sync coordinator. It can
  // publish this computer's acknowledgement only after journal receive has
  // durably reached finalSequence. Do not create an acknowledgement here:
  // registry reconciliation runs before the receiver in every sync cycle.
  const pendingRetirements: PendingGoogleDriveAccountDeviceRetirement[] = []
  for (const [key, reference] of finalizationReferencesByKey) {
    if (retirementEventsByKey.has(key)) continue
    const registration = registrationsByKey.get(key)
    const credentialBinding = verifiedCredentialBindings.find(item =>
      item.registration.deviceId === reference.deviceId &&
      item.registration.registrationGeneration === reference.registrationGeneration
    )?.binding
    if (!registration || !credentialBinding) {
      throw new Error('A pending retirement finalization is missing its verified registration or signing credential.')
    }
    const finalization = await downloadRetirementFinalization({
      accessToken: input.accessToken, reference, registration,
      credentialBinding, fetcher
    })
    pendingRetirements.push({ registration, credentialBinding, finalization })
  }

  // A v2 retirement event is independently signed. Convert it to the v1
  // verifier's in-memory event shape only for its existing chronology checks;
  // the v2 payload and signature remain separately verified and persisted in
  // the dedicated immutable coverage ledger below.
  const retirementEventDigests: Array<{
    registration: GoogleDriveAccountDeviceRegistration
    reference: GoogleDriveAccountDeviceRetirementEventV2Reference
    finalization: GoogleDriveAccountDeviceRetirementFinalization
    event: GoogleDriveAccountDeviceRetirementEventV2
    acknowledgementCount: number
    acknowledgementCoverageDigest: string
  }> = []
  for (const [key, evidence] of retirementEventsByKey) {
    const registration = registrationsByKey.get(key)!
    const existingRetirement = events.find(event =>
      event.deviceId === registration.deviceId &&
      event.registrationGeneration === registration.registrationGeneration &&
      event.eventType === 'device_retired'
    )
    if (existingRetirement && existingRetirement.occurredAt !== evidence.event.occurredAt) {
      throw new Error('The legacy registry retirement timestamp conflicts with its signed v2 retirement event.')
    }
    if (!existingRetirement) {
      events.push({
        protocolVersion: 1,
        workspaceId: input.workspaceId,
        eventId: evidence.event.eventId,
        deviceId: registration.deviceId,
        registrationGeneration: registration.registrationGeneration,
        eventType: 'device_retired',
        registrationDigest: digest(registration),
        occurredAt: evidence.event.occurredAt
      })
    }
  }
  verified = verifyGoogleDriveAccountDeviceRegistry({
    workspaceId: input.workspaceId, registrations, events
  })
  if (verified.devices.some(device => device.status === 'retired') &&
      verified.devices.some(device => device.status === 'retired' &&
        !retirementEventsByKey.has(device.registration.deviceId + ':' + device.registration.registrationGeneration))) {
    throw new Error('A retired account computer has no verified v2 finalization and signed retirement event.')
  }

  const verifiedBindingsByKey = new Map(verifiedCredentialBindings.map(item => [
    item.registration.deviceId + ':' + item.registration.registrationGeneration, item.binding
  ]))
  for (const [key, evidence] of retirementEventsByKey) {
    const registration = registrationsByKey.get(key)!
    const retiredAt = Date.parse(evidence.event.occurredAt)
    const activeAtRetirement = registrations.filter(candidate => {
      if (Date.parse(candidate.registeredAt) > retiredAt) return false
      const candidateKey = candidate.deviceId + ':' + candidate.registrationGeneration
      if (candidateKey === key) return true
      const otherRetirement = retirementEventsByKey.get(candidateKey)
      if (!otherRetirement) return true
      const otherRetiredAt = Date.parse(otherRetirement.event.occurredAt)
      if (otherRetiredAt === retiredAt) {
        throw new Error('Two device retirements share an ambiguous registry timestamp; recovery is required.')
      }
      return otherRetiredAt > retiredAt
    })
    const activeBindings = activeAtRetirement.map(candidate => {
      const binding = verifiedBindingsByKey.get(candidate.deviceId + ':' + candidate.registrationGeneration)
      if (!binding) throw new Error('Retirement coverage is missing an active computer signing credential.')
      return { registration: candidate, binding }
    })
    const coverage = await verifyGoogleDriveAccountDeviceRetirementAcknowledgementCoverage({
      accessToken: input.accessToken, workspaceId: input.workspaceId,
      retiredRegistration: registration,
      retiredCredentialBinding: verifiedBindingsByKey.get(key)!,
      finalization: evidence.finalization,
      activeRegistrations: activeAtRetirement,
      credentialBindings: activeBindings,
      fetcher
    })
    const acknowledgementRows = [...coverage.acknowledgementDigests.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([deviceId, acknowledgementDigest]) => ({ deviceId, acknowledgementDigest }))
    retirementEventDigests.push({
      registration,
      reference: evidence.reference,
      finalization: evidence.finalization,
      event: evidence.event,
      acknowledgementCount: acknowledgementRows.length,
      acknowledgementCoverageDigest: digest(acknowledgementRows)
    })
  }
  // Only publish legacy event backfills after all remote signing identities
  // have been validated. A missing or tampered credential must not cause a
  // partially upgraded cloud registry as a side effect of a failed sync.
  if (input.persist !== false) {
    for (const event of pendingBackfillEvents) {
      const reference = await publishEvent({
        accessToken: input.accessToken, event, fetcher
      })
      if (reference.workspaceId !== input.workspaceId || reference.eventId !== event.eventId ||
          reference.deviceId !== event.deviceId ||
          reference.registrationGeneration !== event.registrationGeneration ||
          reference.eventType !== event.eventType || reference.digest !== digest(event)) {
        throw new Error('Backfilled account registration event does not match its immutable cloud identity.')
      }
      verifiedEventReferences.push({ reference, event })
    }
  }

  // Retirement acknowledgement coverage is meaningful only for the exact
  // membership snapshot that was checked. A new registration or retirement
  // event published while acknowledgements were being downloaded must not be
  // silently omitted from the coverage decision. Re-read every registry
  // membership stream and fail closed if any immutable reference changed.
  const [registrationsAfterCoverage, eventsAfterCoverage,
    finalizationsAfterCoverage, retirementEventsAfterCoverage] = await Promise.all([
    list({ accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher }),
    listEvents({ accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher }),
    listRetirementFinalizations({ accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher }),
    listRetirementEventsV2({ accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher })
  ])
  const referenceDigest = (items: readonly unknown[]): string => digest([...items].sort((left, right) =>
    canonical(left).localeCompare(canonical(right))))
  const expectedEventReferences = verifiedEventReferences.map(item => item.reference)
  const changedStreams: string[] = []
  if (referenceDigest(registrationsAfterCoverage) !== referenceDigest(references)) {
    changedStreams.push('registrations (' + references.length + ' before, ' + registrationsAfterCoverage.length + ' after)')
  }
  if (referenceDigest(eventsAfterCoverage) !== referenceDigest(expectedEventReferences)) {
    changedStreams.push('registry events (' + expectedEventReferences.length + ' before, ' + eventsAfterCoverage.length + ' after)')
  }
  if (referenceDigest(finalizationsAfterCoverage) !== referenceDigest(finalizationReferences)) {
    changedStreams.push('retirement finalizations (' + finalizationReferences.length + ' before, ' + finalizationsAfterCoverage.length + ' after)')
  }
  if (referenceDigest(retirementEventsAfterCoverage) !== referenceDigest(retirementEventReferences)) {
    changedStreams.push('retirement events (' + retirementEventReferences.length + ' before, ' + retirementEventsAfterCoverage.length + ' after)')
  }
  if (changedStreams.length > 0) {
    throw new Error(
      'The Google account device registry changed while retirement coverage was being verified. ' +
      'Changed streams: ' + changedStreams.join('; ') +
      '. Retry synchronization to verify the complete current membership.'
    )
  }

  verifiedCredentialDigests.sort((a, b) =>
    a.deviceId.localeCompare(b.deviceId) || a.registrationGeneration - b.registrationGeneration)
  const completeRegistryDigest = digest({
    registryDigest: verified.registryDigest,
    credentialBindings: verifiedCredentialDigests
  })
  const localId = localDeviceId(input.db)
  if (input.requireLocalDevice !== false && !verified.activeDeviceIds.has(localId)) {
    throw new Error('This computer is not an active registered member of the Google account workspace. Sync is paused.')
  }

  // Persist the verified immutable event mirror before deriving local registry
  // state. Any pre-existing local mismatch is a recovery condition.
  const now = new Date().toISOString()
  const persistEvents = input.db.transaction(() => {
    const insert = input.db.prepare(`
      INSERT OR IGNORE INTO sync_cloud_account_device_registry_events (
        workspace_id, event_id, device_id, registration_generation, event_type,
        event_digest, event_payload_json, occurred_at, verified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const read = input.db.prepare(`
      SELECT device_id, registration_generation, event_type, event_digest,
        event_payload_json, occurred_at
      FROM sync_cloud_account_device_registry_events
      WHERE workspace_id = ? AND event_id = ?
    `)
    for (const { reference, event } of verifiedEventReferences) {
      const payload = canonical(event)
      insert.run(input.workspaceId, event.eventId, event.deviceId,
        event.registrationGeneration, event.eventType, reference.digest,
        payload, event.occurredAt, now)
      const stored = read.get(input.workspaceId, event.eventId) as {
        device_id: string; registration_generation: number; event_type: string
        event_digest: string; event_payload_json: string; occurred_at: string
      } | undefined
      if (!stored || stored.device_id !== event.deviceId ||
          stored.registration_generation !== event.registrationGeneration ||
          stored.event_type !== event.eventType || stored.event_digest !== reference.digest ||
          stored.event_payload_json !== payload || stored.occurred_at !== event.occurredAt) {
        throw new Error('A saved immutable account registry event conflicts with verified cloud history. Sync is paused for recovery.')
      }
    }
  })
  if (input.persist !== false) persistEvents()

  const persistRetirementCoverage = input.db.transaction(() => {
    const insert = input.db.prepare(`
      INSERT OR IGNORE INTO sync_cloud_account_device_retirement_coverage (
        workspace_id, device_id, registration_generation, finalization_id,
        finalization_digest, prior_checkpoint_sequence, final_sequence,
        retirement_event_id, retirement_event_digest, acknowledgement_count,
        acknowledgement_coverage_digest, retired_at, verified_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const read = input.db.prepare(`
      SELECT finalization_id, finalization_digest, prior_checkpoint_sequence,
        final_sequence, retirement_event_id, retirement_event_digest,
        acknowledgement_count, acknowledgement_coverage_digest, retired_at
      FROM sync_cloud_account_device_retirement_coverage
      WHERE workspace_id = ? AND device_id = ? AND registration_generation = ?
    `)
    for (const item of retirementEventDigests) {
      const finalizationDigest = digest(item.finalization)
      insert.run(input.workspaceId, item.registration.deviceId,
        item.registration.registrationGeneration, item.finalization.finalizationId,
        finalizationDigest, item.finalization.priorCheckpointSequence,
        item.finalization.finalSequence, item.event.eventId,
        item.reference.digest, item.acknowledgementCount,
        item.acknowledgementCoverageDigest, item.event.occurredAt, now)
      const stored = read.get(input.workspaceId, item.registration.deviceId,
        item.registration.registrationGeneration) as {
          finalization_id: string
          finalization_digest: string
          prior_checkpoint_sequence: number
          final_sequence: number
          retirement_event_id: string
          retirement_event_digest: string
          acknowledgement_count: number
          acknowledgement_coverage_digest: string
          retired_at: string
        } | undefined
      if (!stored || stored.finalization_id !== item.finalization.finalizationId ||
          stored.finalization_digest !== finalizationDigest ||
          stored.prior_checkpoint_sequence !== item.finalization.priorCheckpointSequence ||
          stored.final_sequence !== item.finalization.finalSequence ||
          stored.retirement_event_id !== item.event.eventId ||
          stored.retirement_event_digest !== item.reference.digest ||
          stored.acknowledgement_count !== item.acknowledgementCount ||
          stored.acknowledgement_coverage_digest !== item.acknowledgementCoverageDigest ||
          stored.retired_at !== item.event.occurredAt) {
        throw new Error('A saved retired-origin coverage proof conflicts with verified cloud history. Sync is paused for recovery.')
      }
    }
  })
  if (input.persist !== false) persistRetirementCoverage()

  if (input.persist !== false) {
    const savedRegistrations = input.db.prepare(`
      SELECT device_id, registration_generation
      FROM sync_cloud_account_device_registrations
      WHERE workspace_id = ?
    `).all(input.workspaceId) as { device_id: string; registration_generation: number }[]
    for (const saved of savedRegistrations) {
      if (generations.get(saved.device_id) !== saved.registration_generation) {
        throw new Error('The cloud account registry is missing a previously known computer registration. Sync is paused for account recovery.')
      }
    }
  }

  const persistRegistrations = input.db.transaction(() => {
    const insert = input.db.prepare(`
      INSERT OR IGNORE INTO sync_cloud_account_device_registrations (
        workspace_id, device_id, registration_generation, device_name,
        protocol_version, supported_entity_types, registered_at, last_seen_at, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const read = input.db.prepare(`
      SELECT device_name, protocol_version, supported_entity_types,
        registered_at, status
      FROM sync_cloud_account_device_registrations
      WHERE workspace_id = ? AND device_id = ? AND registration_generation = ?
    `)
    const touch = input.db.prepare(`
      UPDATE sync_cloud_account_device_registrations
      SET last_seen_at = ?
      WHERE workspace_id = ? AND device_id = ? AND registration_generation = ?
    `)
    for (const registration of registrations) {
      const expectedStatus = verified.devices.find(device =>
        device.registration.deviceId === registration.deviceId &&
        device.registration.registrationGeneration === registration.registrationGeneration
      )?.status ?? 'active'
      insert.run(input.workspaceId, registration.deviceId, registration.registrationGeneration,
        registration.deviceName, registration.protocolVersion,
        JSON.stringify(registration.supportedEntityTypes), registration.registeredAt, now, expectedStatus)
      const stored = read.get(input.workspaceId, registration.deviceId, registration.registrationGeneration) as {
        device_name: string; protocol_version: number; supported_entity_types: string
        registered_at: string; status: string
      } | undefined
      if (!stored || !sameRegistration(stored, registration, expectedStatus)) {
        throw new Error('A saved account device registration conflicts with the verified cloud registry. Sync is paused for recovery.')
      }
      if (stored.status !== expectedStatus) {
        input.db.prepare(`
          UPDATE sync_cloud_account_device_registrations SET status = ?
          WHERE workspace_id = ? AND device_id = ? AND registration_generation = ? AND status = 'active'
        `).run(expectedStatus, input.workspaceId, registration.deviceId, registration.registrationGeneration)
      }
      touch.run(now, input.workspaceId, registration.deviceId, registration.registrationGeneration)
    }
    // Give newly registered remote origins an explicit zero cursor. Their journal
    // will still be replayed from sequence 1; a missing earlier record remains a gap.
    for (const registration of registrations) {
      if (registration.deviceId === localId) continue
      const device = input.db.prepare('SELECT status FROM devices WHERE id = ?')
        .get(registration.deviceId) as { status: string } | undefined
      const cursor = input.db.prepare(`
        SELECT last_applied_sequence FROM sync_cloud_receive_cursors
        WHERE workspace_id = ? AND origin_device_id = ?
      `).get(input.workspaceId, registration.deviceId) as { last_applied_sequence: number } | undefined
      const state = input.db.prepare(
        'SELECT last_server_sequence, sync_status FROM sync_state WHERE device_id = ?'
      ).get(registration.deviceId) as { last_server_sequence: number; sync_status: string } | undefined
      if (!device && !cursor && !state) {
        input.db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Google Drive account device', 'cloud')")
          .run(registration.deviceId)
        input.db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')")
          .run(registration.deviceId)
        input.db.prepare(`
          INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence)
          VALUES (?, ?, 0)
        `).run(input.workspaceId, registration.deviceId)
      } else {
        // The receive cursor is the durable applied-history checkpoint. If it
        // exists and is valid, it can safely reconstruct only the two mirror
        // records; it never advances or rewinds the cursor. Missing cursor
        // state, a non-cloud identity, or contradictory/non-idle state remains
        // fail-closed because there is no safe basis for guessing a sequence.
        if (!cursor || !Number.isSafeInteger(cursor.last_applied_sequence) || cursor.last_applied_sequence < 0 ||
            (device && device.status !== 'cloud') ||
            (state && (state.last_server_sequence !== cursor.last_applied_sequence || state.sync_status !== 'idle'))) {
          throw new Error('A registered remote computer has incomplete or contradictory local origin state. Sync is paused for recovery.')
        }
        if (!device) {
          input.db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Google Drive account device', 'cloud')")
            .run(registration.deviceId)
        }
        if (!state) {
          input.db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, ?, 'idle')")
            .run(registration.deviceId, cursor.last_applied_sequence)
        }
      }
    }
  })
  if (input.persist !== false) persistRegistrations()
  return {
    registrations,
    credentialBindings: verifiedCredentialBindings,
    registeredDeviceIds: new Set(verified.devices.map(device => device.registration.deviceId)),
    activeDeviceIds: new Set(verified.activeDeviceIds),
    pendingRetirements,
    registryDigest: completeRegistryDigest
  }
}
