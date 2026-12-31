import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { reconcileGoogleDriveAccountDeviceRegistry } from '../src/main/database/sync-google-drive-account-device-registry.ts'
import { buildGoogleDriveAccountDeviceRegisteredEvent } from '../src/main/database/sync-google-drive-account-device-registry-event-builder.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceRegistryEvent } from '../src/main/database/sync-google-drive-account-device-registry-events-transport.ts'
import { createGoogleDriveAccountDeviceCredentialBinding } from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import { googleDriveAccountDeviceRetirementCoverageMigration } from '../src/main/database/migrations/030_google_drive_account_device_retirement_coverage.ts'
import type { GoogleDriveAccountDeviceRetirementFinalizationReference } from '../src/main/database/sync-google-drive-account-device-retirement-finalization-transport.ts'
import type { GoogleDriveAccountDeviceRetirementEventV2Reference } from '../src/main/database/sync-google-drive-account-device-retirement-event-v2-transport.ts'
import {
  type GoogleDriveAccountDeviceCredentialBindingReference,
  listGoogleDriveAccountDeviceCredentialBindings,
  downloadGoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding-transport.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const local: GoogleDriveAccountDeviceRegistration = {
  protocolVersion: 1, workspaceId, deviceId: localId, registrationGeneration: 1,
  deviceName: 'Main Computer',
  supportedEntityTypes: ['bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'],
  registeredAt: '2026-12-26T12:00:00.000Z'
}
const SIGNATURE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const remote: GoogleDriveAccountDeviceRegistration = {
  ...local, deviceId: remoteId, deviceName: 'Sandbox Computer'
}
function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('unsupported test value')
}
function eventReference(event: GoogleDriveAccountDeviceRegistryEvent): {
  fileId: string
  workspaceId: string
  eventId: string
  deviceId: string
  registrationGeneration: number
  eventType: GoogleDriveAccountDeviceRegistryEvent['eventType']
  digest: string
} {
  return {
    fileId: 'drive_event_file_' + event.deviceId.slice(0, 8) + '0000',
    workspaceId: event.workspaceId, eventId: event.eventId, deviceId: event.deviceId,
    registrationGeneration: event.registrationGeneration, eventType: event.eventType,
    digest: createHash('sha256').update(canonical(event), 'utf8').digest('hex')
  }
}
function reference(deviceId: string, fileId: string): {
  fileId: string
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  digest: string
} {
  return { fileId, workspaceId, deviceId, registrationGeneration: 1, digest: 'a'.repeat(64) }
}
function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE sync_cloud_account_device_registrations (
      workspace_id TEXT NOT NULL, device_id TEXT NOT NULL,
      registration_generation INTEGER NOT NULL DEFAULT 1 CHECK (registration_generation > 0),
      device_name TEXT NOT NULL, protocol_version INTEGER NOT NULL DEFAULT 1 CHECK (protocol_version = 1),
      supported_entity_types TEXT NOT NULL, registered_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired', 'recovery-required')),
      PRIMARY KEY(workspace_id, device_id, registration_generation)
    );
    CREATE TABLE devices(id TEXT PRIMARY KEY, device_name TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE sync_state(device_id TEXT PRIMARY KEY, last_server_sequence INTEGER NOT NULL DEFAULT 0, sync_status TEXT NOT NULL DEFAULT 'idle');
    CREATE TABLE sync_cloud_receive_cursors(workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_applied_sequence INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(workspace_id, origin_device_id));
    CREATE TABLE sync_cloud_account_device_registry_events (
      workspace_id TEXT NOT NULL, event_id TEXT NOT NULL, device_id TEXT NOT NULL,
      registration_generation INTEGER NOT NULL, event_type TEXT NOT NULL,
      event_digest TEXT NOT NULL, event_payload_json TEXT NOT NULL,
      occurred_at TEXT NOT NULL, verified_at TEXT NOT NULL,
      PRIMARY KEY(workspace_id, event_id),
      UNIQUE(workspace_id, device_id, registration_generation, event_type)
    );
  `)
  googleDriveAccountDeviceRetirementCoverageMigration.up(db)
  db.prepare("INSERT INTO app_settings VALUES ('sync_device_id', ?)").run(localId)
  db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Main Computer', 'active')").run(localId)
  db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(localId)
  return db
}
function dependencies(registrations: GoogleDriveAccountDeviceRegistration[]): {
  list: () => Promise<ReturnType<typeof reference>[]>
  download: (input: { reference: ReturnType<typeof reference> }) => Promise<GoogleDriveAccountDeviceRegistration>
  listEvents: () => Promise<ReturnType<typeof eventReference>[]>
  downloadEvent: (input: { reference: ReturnType<typeof eventReference> }) => Promise<GoogleDriveAccountDeviceRegistryEvent>
  publishEvent: (input: { event: GoogleDriveAccountDeviceRegistryEvent }) => Promise<ReturnType<typeof eventReference>>
  listCredentialBindings: typeof listGoogleDriveAccountDeviceCredentialBindings
  downloadCredentialBinding: typeof downloadGoogleDriveAccountDeviceCredentialBinding
  listRetirementFinalizations: () => Promise<GoogleDriveAccountDeviceRetirementFinalizationReference[]>
  downloadRetirementFinalization: () => Promise<never>
  listRetirementEventsV2: () => Promise<GoogleDriveAccountDeviceRetirementEventV2Reference[]>
  downloadRetirementEventV2: () => Promise<never>
} {
  const refs = registrations.map((item, index) => reference(item.deviceId, 'drive_device_file_' + index.toString().padStart(10, '0')))
  const events = registrations.map(item => buildGoogleDriveAccountDeviceRegisteredEvent({ registration: item }))
  const eventRefs = events.map(eventReference)
  const credentialEntries = registrations.map(async (registration, index) => {
    const pair = generateKeyPairSync('ed25519')
    const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    const binding = await createGoogleDriveAccountDeviceCredentialBinding({
      registration,
      publicKeyDerBase64,
      createdAt: registration.registeredAt,
      signMessage: async message => cryptoSign(
        null, Buffer.concat([SIGNATURE_CONTEXT, Buffer.from(message)]), pair.privateKey
      ).toString('base64url')
    })
    const credentialReference: GoogleDriveAccountDeviceCredentialBindingReference = {
      fileId: 'drive_credential_file_' + index.toString().padStart(10, '0'),
      workspaceId: registration.workspaceId,
      deviceId: registration.deviceId,
      registrationGeneration: registration.registrationGeneration,
      bindingId: binding.bindingId,
      digest: createHash('sha256').update(canonical(binding), 'utf8').digest('hex')
    }
    return { reference: credentialReference, binding }
  })
  return {
    list: async () => refs,
    download: async ({ reference: ref }: { reference: typeof refs[number] }) => {
      const item = registrations.find(candidate => candidate.deviceId === ref.deviceId)
      if (!item) throw new Error('missing test registration')
      return item
    },
    listEvents: async () => eventRefs,
    downloadEvent: async ({ reference: ref }: { reference: typeof eventRefs[number] }) => {
      const event = events.find(candidate => candidate.eventId === ref.eventId)
      if (!event) throw new Error('missing test event')
      return event
    },
    publishEvent: async ({ event }: { event: GoogleDriveAccountDeviceRegistryEvent }) => {
      const existing = events.find(candidate => candidate.eventId === event.eventId)
      if (!existing) events.push(event)
      const ref = eventReference(event)
      if (!eventRefs.some(candidate => candidate.eventId === event.eventId)) eventRefs.push(ref)
      return ref
    },
    listCredentialBindings: async () => (await Promise.all(credentialEntries)).map(entry => entry.reference),
    downloadCredentialBinding: async ({ reference: ref, registration }: Parameters<typeof downloadGoogleDriveAccountDeviceCredentialBinding>[0]) => {
      const entry = (await Promise.all(credentialEntries)).find(candidate =>
        candidate.reference.fileId === ref.fileId && candidate.reference.deviceId === registration.deviceId)
      if (!entry) throw new Error('missing test device credential')
      if (entry.reference.digest !== ref.digest || entry.reference.bindingId !== ref.bindingId) {
        throw new Error('test credential reference mismatch')
      }
      return entry.binding
    },
    listRetirementFinalizations: async () => [],
    downloadRetirementFinalization: async () => { throw new Error('unexpected retirement finalization download') },
    listRetirementEventsV2: async () => [],
    downloadRetirementEventV2: async () => { throw new Error('unexpected retirement event download') }
  }
}

test('reconciles registrations only after verifying and persisting their immutable events', async () => {
  const db = fixture()
  try {
    const result = await reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId, dependencies: dependencies([local, remote])
    })
    assert.deepEqual([...result.registeredDeviceIds].sort(), [localId, remoteId].sort())
    assert.equal(result.registrations.length, 2)
    const rows = db.prepare('SELECT device_id, status FROM sync_cloud_account_device_registrations ORDER BY device_id')
      .all() as { device_id: string; status: string }[]
    assert.deepEqual(rows, [
      { device_id: localId, status: 'active' },
      { device_id: remoteId, status: 'active' }
    ])
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registry_events').get() as { count: number }).count, 2)
    assert.deepEqual(
      db.prepare('SELECT origin_device_id, last_applied_sequence FROM sync_cloud_receive_cursors ORDER BY origin_device_id').all(),
      [{ origin_device_id: remoteId, last_applied_sequence: 0 }]
    )
  } finally { db.close() }
})

test('rebuilds a missing cloud sync-state mirror from the durable receive cursor', async () => {
  const db = fixture()
  const deps = dependencies([local, remote])
  try {
    await reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId, dependencies: deps
    })
    db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = 7 WHERE workspace_id = ? AND origin_device_id = ?')
      .run(workspaceId, remoteId)
    db.prepare('DELETE FROM sync_state WHERE device_id = ?').run(remoteId)

    const result = await reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId, dependencies: deps
    })
    assert.ok(result.registeredDeviceIds.has(remoteId))
    assert.deepEqual(
      db.prepare('SELECT last_server_sequence, sync_status FROM sync_state WHERE device_id = ?').get(remoteId),
      { last_server_sequence: 7, sync_status: 'idle' }
    )
    assert.equal(
      (db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
        .get(workspaceId, remoteId) as { last_applied_sequence: number }).last_applied_sequence,
      7
    )
  } finally { db.close() }
})


test('rebuilds a missing cloud device mirror from the durable receive cursor', async () => {
  const db = fixture()
  const deps = dependencies([local, remote])
  try {
    await reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId, dependencies: deps
    })
    db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = 11 WHERE workspace_id = ? AND origin_device_id = ?')
      .run(workspaceId, remoteId)
    db.prepare('UPDATE sync_state SET last_server_sequence = 11 WHERE device_id = ?')
      .run(remoteId)
    db.prepare('DELETE FROM devices WHERE id = ?').run(remoteId)

    const result = await reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId, dependencies: deps
    })
    assert.ok(result.registeredDeviceIds.has(remoteId))
    assert.deepEqual(
      db.prepare('SELECT device_name, status FROM devices WHERE id = ?').get(remoteId),
      { device_name: 'Google Drive account device', status: 'cloud' }
    )
    assert.deepEqual(
      db.prepare('SELECT last_server_sequence, sync_status FROM sync_state WHERE device_id = ?').get(remoteId),
      { last_server_sequence: 11, sync_status: 'idle' }
    )
    assert.equal(
      (db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
        .get(workspaceId, remoteId) as { last_applied_sequence: number }).last_applied_sequence,
      11
    )
  } finally { db.close() }
})

test('keeps a pending retirement finalization non-blocking so peers can receive final journal changes', async () => {
  const db = fixture()
  const deps = dependencies([local, remote])
  const pendingFinalization: GoogleDriveAccountDeviceRetirementFinalizationReference = {
    fileId: 'drive_retirement_finalization_0001',
    workspaceId,
    deviceId: remoteId,
    registrationGeneration: 1,
    finalizationId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    digest: 'd'.repeat(64)
  }
  let finalizationDownloads = 0
  deps.listRetirementFinalizations = async () => [pendingFinalization]
  deps.downloadRetirementFinalization = async () => {
    finalizationDownloads += 1
    return {
      protocolVersion: 1,
      finalizationId: pendingFinalization.finalizationId,
      workspaceId,
      deviceId: remoteId,
      registrationGeneration: 1,
      registrationDigest: 'a'.repeat(64),
      credentialBindingId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      priorCheckpointSequence: 0,
      finalSequence: 0,
      journalDigest: 'b'.repeat(64),
      finalizedAt: '2026-12-27T10:00:00.000Z',
      signatureBase64Url: 'A'.repeat(86)
    } as never
  }
  try {
    const result = await reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId, dependencies: deps
    })
    assert.deepEqual([...result.registeredDeviceIds].sort(), [localId, remoteId].sort())
    assert.equal(finalizationDownloads, 1)
    assert.equal(result.pendingRetirements?.length, 1)
    assert.equal(result.pendingRetirements?.[0]?.finalization.finalSequence, 0)
    const remoteRow = db.prepare(
      'SELECT status FROM sync_cloud_account_device_registrations WHERE workspace_id = ? AND device_id = ?'
    ).get(workspaceId, remoteId) as { status: string }
    assert.equal(remoteRow.status, 'active')
    assert.equal((db.prepare(
      'SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?'
    ).get(workspaceId, remoteId) as { last_applied_sequence: number }).last_applied_sequence, 0)
  } finally { db.close() }
})

test('backfills a legacy registration event and persists the verified immutable history', async () => {
  const db = fixture()
  const deps = dependencies([local])
  let published = 0
  const publishedEventReferences: ReturnType<typeof eventReference>[] = []
  deps.listEvents = async () => [...publishedEventReferences]
  const publish = deps.publishEvent
  deps.publishEvent = async input => {
    published += 1
    const reference = await publish(input)
    publishedEventReferences.push(reference)
    return reference
  }
  try {
    const result = await reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId, dependencies: deps
    })
    assert.deepEqual([...result.registeredDeviceIds], [localId])
    assert.equal(published, 1)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registry_events').get() as { count: number }).count, 1)
  } finally { db.close() }
})

test('rejects an event whose downloaded content does not match its cloud digest', async () => {
  const db = fixture()
  const deps = dependencies([local])
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: {
        ...deps,
        downloadEvent: async ({ reference: ref }) => ({ ...await deps.downloadEvent({ reference: ref }), occurredAt: '2026-12-27T00:00:00.000Z' })
      }
    }), /does not match its cloud reference or content digest/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registry_events').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('does not accept a cloud registry that omits this computer', async () => {
  const db = fixture()
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId, dependencies: dependencies([remote])
    }), /not an active registered member/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('rejects multiple generations for one computer before persisting', async () => {
  const db = fixture()
  const generationTwo = { ...local, registrationGeneration: 2 }
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: dependencies([local, generationTwo])
    }), /Multiple account registration generations/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('rejects a cloud registry that removes a previously known computer', async () => {
  const db = fixture()
  db.prepare(`
    INSERT INTO sync_cloud_account_device_registrations (
      workspace_id, device_id, registration_generation, device_name,
      protocol_version, supported_entity_types, registered_at, last_seen_at, status
    ) VALUES (?, ?, 1, ?, 1, ?, ?, ?, 'active')
  `).run(workspaceId, remoteId, remote.deviceName, JSON.stringify(remote.supportedEntityTypes), remote.registeredAt, remote.registeredAt)
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId, dependencies: dependencies([local])
    }), /missing a previously known computer registration/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 1)
  } finally { db.close() }
})

test('does not silently reactivate a locally retired registration', async () => {
  const db = fixture()
  db.prepare(`
    INSERT INTO sync_cloud_account_device_registrations (
      workspace_id, device_id, registration_generation, device_name,
      protocol_version, supported_entity_types, registered_at, last_seen_at, status
    ) VALUES (?, ?, 1, ?, 1, ?, ?, ?, 'retired')
  `).run(workspaceId, localId, local.deviceName, JSON.stringify(local.supportedEntityTypes), local.registeredAt, local.registeredAt)
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId, dependencies: dependencies([local])
    }), /conflicts with the verified cloud registry/)
    const row = db.prepare('SELECT status FROM sync_cloud_account_device_registrations WHERE device_id = ?').get(localId) as { status: string }
    assert.equal(row.status, 'retired')
  } finally { db.close() }
})


test('rejects a legacy unsigned retirement event without signed finalization and acknowledgement coverage', async () => {
  const db = fixture()
  const deps = dependencies([local, remote])
  const registeredEvents = [local, remote].map(registration =>
    buildGoogleDriveAccountDeviceRegisteredEvent({ registration })
  )
  const retirement: GoogleDriveAccountDeviceRegistryEvent = {
    ...buildGoogleDriveAccountDeviceRegisteredEvent({ registration: remote }),
    eventId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    eventType: 'device_retired',
    occurredAt: '2026-12-27T12:00:00.000Z'
  }
  const events = [...registeredEvents, retirement]
  const eventReferences = events.map(eventReference)
  let publishCalls = 0
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: {
        ...deps,
        listEvents: async () => eventReferences,
        downloadEvent: async ({ reference: ref }) => {
          const event = events.find(candidate => candidate.eventId === ref.eventId)
          if (!event) throw new Error('missing test registry event')
          return event
        },
        publishEvent: async input => {
          publishCalls += 1
          return eventReference(input.event)
        }
      }
    }), /no verified v2 finalization and signed retirement event/)
    assert.equal(publishCalls, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registry_events').get() as { count: number }).count, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_cursors').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('rejects a downloaded registration with a mismatched workspace', async () => {
  const db = fixture()
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: {
        ...dependencies([local]),
        download: async () => ({ ...local, workspaceId: '44444444-4444-4444-8444-444444444444' })
      }
    }), /does not match its cloud reference/)
  } finally { db.close() }
})

test('rejects a registry membership change during the retirement coverage verification window', async () => {
  const db = fixture()
  const deps = dependencies([local])
  const originalList = deps.list
  let listCalls = 0
  deps.list = async () => {
    listCalls += 1
    const current = await originalList()
    return listCalls === 1
      ? current
      : [...current, reference(remoteId, 'drive_device_file_9999999999')]
  }
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId, dependencies: deps
    }), /registry changed while retirement coverage was being verified\. Changed streams: registrations \(1 before, 2 after\)/)
    assert.equal(listCalls, 2)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('provides a read-only verified registry view before a new computer registers', async () => {
  const db = fixture()
  try {
    const result = await reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: dependencies([remote]),
      requireLocalDevice: false,
      persist: false
    })
    assert.deepEqual([...result.registeredDeviceIds], [remoteId])
    assert.match(result.registryDigest, /^[a-f0-9]{64}$/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registry_events').get() as { count: number }).count, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_cursors').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('does not publish legacy registry backfills during read-only bootstrap inspection', async () => {
  const db = fixture()
  const deps = dependencies([remote])
  deps.listEvents = async () => []
  let publishCalls = 0
  deps.publishEvent = async () => {
    publishCalls += 1
    throw new Error('read-only bootstrap must not publish registry events')
  }
  try {
    const result = await reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: deps, requireLocalDevice: false, persist: false
    })
    assert.deepEqual([...result.registeredDeviceIds], [remoteId])
    assert.equal(publishCalls, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registry_events').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('rejects a registered computer whose signed credential is missing', async () => {
  const db = fixture()
  const deps = dependencies([local])
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: { ...deps, listCredentialBindings: async () => [] }
    }), /has not published its signed device credential/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('does not publish legacy registry events before signed credentials are verified', async () => {
  const db = fixture()
  const deps = dependencies([local])
  deps.listEvents = async () => []
  let publishCalls = 0
  const publish = deps.publishEvent
  deps.publishEvent = async input => {
    publishCalls += 1
    return publish(input)
  }
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: {
        ...deps,
        listCredentialBindings: async () => []
      }
    }), /has not published its signed device credential/)
    assert.equal(publishCalls, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registry_events').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('rejects duplicate signed credentials for one registration', async () => {
  const db = fixture()
  const deps = dependencies([local])
  try {
    const references = await deps.listCredentialBindings({
      accessToken: 'access-token', workspaceId
    })
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: {
        ...deps,
        listCredentialBindings: async () => [...references, ...references]
      }
    }), /Multiple signed credentials exist/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('rejects a tampered signature even if the credential downloader returns it', async () => {
  const db = fixture()
  const deps = dependencies([local])
  try {
    const references = await deps.listCredentialBindings({
      accessToken: 'access-token', workspaceId
    })
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: {
        ...deps,
        downloadCredentialBinding: async input => {
          const binding = await deps.downloadCredentialBinding(input)
          return { ...binding, signatureBase64Url: (binding.signatureBase64Url[0] === 'A' ? 'B' : 'A') + binding.signatureBase64Url.slice(1) }
        }
      }
    }), /does not match its exact account registration/)
    assert.equal(references.length, 1)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 0)
  } finally { db.close() }
})

