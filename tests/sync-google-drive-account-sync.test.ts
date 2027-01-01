import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import { beginGoogleDriveAccountSyncShutdown, cancelGoogleDriveAccountSyncShutdown, pauseGoogleDriveAccountSync, runGoogleDriveAccountSync, waitForGoogleDriveAccountChanges } from '../src/main/database/sync-google-drive-account-sync.ts'
import { createGoogleDriveSyncScheduler } from '../src/main/database/sync-google-drive-scheduler.ts'
import { readLocalGoogleDriveWorkspaceResetPending } from '../src/main/database/sync-google-drive-workspace-reset-local-state.ts'
import type { GoogleDriveWorkspaceResetRecord } from '../src/main/database/sync-google-drive-workspace-reset-generation.ts'
import type { GoogleDriveWorkspaceResetAcknowledgement } from '../src/main/database/sync-google-drive-workspace-reset-acknowledgement.ts'
import type { GoogleDriveWorkspaceResetAppliedAcknowledgement } from '../src/main/database/sync-google-drive-workspace-reset-applied-acknowledgement.ts'

const workspaceId = '22222222-2222-4222-8222-222222222222'
const localId = '11111111-1111-4111-8111-111111111111'

const testSafeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8'),
  decryptStringAsync: async (value: Buffer) => ({ result: value.toString('utf8'), shouldReEncrypt: false }),
  decryptString: (value: Buffer) => value.toString('utf8')
} as Parameters<typeof runGoogleDriveAccountSync>[0]['safeStorage']

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    const item = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, canonical(item[key])]))
  }
  return value
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

function checkpointFor(
  registryDigest: string,
  origins: Array<{ originDeviceId: string; registrationGeneration: number }>,
  checkpointId = '33333333-3333-4333-8333-333333333333'
): never {
  const snapshotBody = {
    protocolVersion: 1 as const,
    snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    sourceDeviceId: localId,
    sourceLastSequence: 0,
    createdAt: '2026-12-26T10:00:00.000Z',
    profile: {
      syncId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      businessName: 'Brother Hood Movie Center',
      phone: '', email: '', address: '', registrationNumber: '',
      version: 1, updatedAt: null
    },
    businessDays: [], transactions: [], expenses: [], payments: [], tombstones: []
  }
  const snapshot = { ...snapshotBody, contentSha256: hash(snapshotBody) }
  const body = {
    protocolVersion: 2 as const,
    checkpointId,
    workspaceId,
    registryDigest,
    createdAt: '2026-12-26T10:05:00.000Z',
    snapshot,
    originBaselines: origins.map(origin => ({ ...origin, highestContiguousSequence: 0 })),
    schemaCompatibility: { minimum: 1 as const, maximum: 1 as const },
    supportedEntityTypes: ['bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'],
    recordCounts: { businessDays: 0, transactions: 0, expenses: 0, payments: 0, tombstones: 0 }
  }
  return { ...body, contentSha256: hash(body) } as never
}

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
    INSERT INTO app_settings(setting_key, setting_value) VALUES ('sync_device_id', '${localId}');
    INSERT INTO app_settings(setting_key, setting_value) VALUES ('google_drive_auto_refresh_token_encrypted', 'encrypted-token');
    INSERT INTO app_settings(setting_key, setting_value) VALUES ('google_drive_auto_workspace_id', '${workspaceId}');
    INSERT INTO app_settings(setting_key, setting_value) VALUES ('google_drive_auto_sync_ready', 'true');
    CREATE TABLE devices (id TEXT PRIMARY KEY, device_name TEXT NOT NULL, status TEXT NOT NULL);
    INSERT INTO devices(id, device_name, status) VALUES ('${localId}', 'Test computer', 'active');
    CREATE TABLE sync_cloud_account_device_registrations (
      workspace_id TEXT NOT NULL, device_id TEXT NOT NULL, registration_generation INTEGER NOT NULL,
      device_name TEXT NOT NULL, protocol_version INTEGER NOT NULL, supported_entity_types TEXT NOT NULL,
      registered_at TEXT NOT NULL, last_seen_at TEXT NOT NULL, status TEXT NOT NULL,
      PRIMARY KEY(workspace_id, device_id, registration_generation)
    );
    CREATE TABLE sync_state (device_id TEXT PRIMARY KEY, last_server_sequence INTEGER NOT NULL, sync_status TEXT NOT NULL);
    CREATE TABLE sync_cloud_receive_cursors (workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_applied_sequence INTEGER NOT NULL, updated_at TEXT NOT NULL DEFAULT '2026-12-26 12:00:00', PRIMARY KEY(workspace_id, origin_device_id));
    CREATE TABLE sync_conflict_records (origin_device_id TEXT NOT NULL, resolution_status TEXT NOT NULL);
    CREATE TABLE sync_queue (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, device_sequence INTEGER NOT NULL);
    CREATE TABLE sync_cloud_publications (
      change_id TEXT PRIMARY KEY, origin_device_id TEXT NOT NULL, device_sequence INTEGER NOT NULL,
      drive_file_id TEXT NOT NULL, content_digest TEXT NOT NULL
    );
    CREATE TABLE sync_cloud_snapshot_source_baselines (
      workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_sequence INTEGER NOT NULL,
      PRIMARY KEY(workspace_id, origin_device_id)
    );
  `)
  return db
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

test('manual and scheduled entry points join one in-flight account sync cycle', async () => {
  const db = fixture()
  const tokenGate = deferred<string>()
  let tokenCalls = 0
  let publishCalls = 0
  let receiveCalls = 0
  const input = {
    db,
    safeStorage: {} as Parameters<typeof runGoogleDriveAccountSync>[0]['safeStorage'],
    workspaceId,
    dependencies: {
      getAccessToken: async () => {
        tokenCalls += 1
        return tokenGate.promise
      },
      publishChange: async () => {
        publishCalls += 1
        return { status: 'idle' as const }
      },
      receiveChanges: async () => {
        receiveCalls += 1
        return { discovered: 0, applied: 2, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0 }
      }
    }
  }
  try {
    const scheduled = runGoogleDriveAccountSync(input)
    const manual = runGoogleDriveAccountSync(input)
    assert.strictEqual(manual, scheduled)
    await Promise.resolve()
    assert.equal(tokenCalls, 1)
    tokenGate.resolve('access-token')
    const [scheduledResult, manualResult] = await Promise.all([scheduled, manual])
    assert.strictEqual(scheduledResult, manualResult)
    assert.deepEqual(scheduledResult, {
      mode: 'automatic', publishedCount: 0, receivedCount: 2, pendingReceiveCount: 0, pendingPublishCount: 0,
      conflictCount: 0, waitingForSequence: 0, acknowledgementCount: 0,
      verifiedAcknowledgementCount: 0,
      checkpointPublished: false
    })
    assert.equal(publishCalls, 1)
    assert.equal(receiveCalls, 1)
    const saved = new Map((db.prepare('SELECT setting_key, setting_value FROM app_settings').all() as {
      setting_key: string; setting_value: string
    }[]).map(row => [row.setting_key, row.setting_value]))
    assert.equal(saved.get('google_drive_auto_sync_state'), 'idle')
    assert.ok(saved.get('google_drive_auto_last_success_at'))
    assert.equal(saved.get('google_drive_auto_last_received_count'), '2')
  } finally {
    db.close()
  }
})

test('publishes a signed retirement acknowledgement only after the clean journal receive phase', async () => {
  const db = fixture()
  const order: string[] = []
  const registration = {
    protocolVersion: 1, workspaceId, deviceId: localId, registrationGeneration: 1,
    deviceName: 'Test computer', supportedEntityTypes: ['business_day', 'transaction'],
    registeredAt: '2026-12-26T10:00:00.000Z'
  }
  const binding = { bindingId: '33333333-3333-4333-8333-333333333333' }
  const pendingRetirement = {
    registration: { ...registration, deviceId: '44444444-4444-4444-8444-444444444444' },
    credentialBinding: { bindingId: '55555555-5555-4555-8555-555555555555' },
    finalization: { finalizationId: '66666666-6666-4666-8666-666666666666', finalSequence: 3 }
  }
  const registryDigest = 'a'.repeat(64)
  try {
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      storageDirectory: 'test-device-key-directory',
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishLocalCredentialBinding: async () => { order.push('credential-binding'); return {} as never },
        publishLocalEncryptionKeyBinding: async () => { order.push('encryption-key-binding'); return {} as never },
        publishChange: async () => ({ status: 'idle' as const }),
        reconcileDeviceRegistry: async () => ({
          registrations: [registration],
          credentialBindings: [{ registration, binding }] as never[],
          registeredDeviceIds: new Set([localId]),
          activeDeviceIds: new Set([localId, pendingRetirement.registration.deviceId]),
          pendingRetirements: [pendingRetirement] as never[],
          registryDigest
        }),
        receiveChanges: async () => {
          order.push('receive')
          return { discovered: 0, applied: 3, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0 }
        },
        buildAcknowledgementsV2: async () => [],
        verifyAcknowledgementsV2: async () => [],
        buildRetirementAcknowledgement: async input => {
          assert.equal(input.finalization.finalSequence, 3)
          order.push('build-retirement-ack')
          return { acknowledgementId: '77777777-7777-4777-8777-777777777777' } as never
        },
        publishRetirementAcknowledgement: async () => { order.push('publish-retirement-ack'); return {} as never },
        discoverCheckpoints: async () => [],
        createCheckpoint: () => ({ registryDigest }) as never,
        publishCheckpoint: async () => { order.push('publish-checkpoint'); return {} as never }
      }
    })
    assert.equal(result.receivedCount, 3)
    assert.deepEqual(order, [
      'credential-binding', 'encryption-key-binding', 'receive', 'build-retirement-ack',
      'publish-retirement-ack', 'publish-checkpoint'
    ])
  } finally {
    db.close()
  }
})

test('does not acknowledge a retirement while the Drive journal scan is incomplete', async () => {
  const db = fixture()
  let buildCalls = 0
  let publishCalls = 0
  const registration = {
    protocolVersion: 1, workspaceId, deviceId: localId, registrationGeneration: 1,
    deviceName: 'Test computer', supportedEntityTypes: ['business_day', 'transaction'],
    registeredAt: '2026-12-26T10:00:00.000Z'
  }
  const pendingRetirement = {
    registration: { ...registration, deviceId: '44444444-4444-4444-8444-444444444444' },
    credentialBinding: { bindingId: '55555555-5555-4555-8555-555555555555' },
    finalization: { finalizationId: '66666666-6666-4666-8666-666666666666', finalSequence: 3 }
  }
  try {
    await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      storageDirectory: 'test-device-key-directory',
      dependencies: {
        getAccessToken: async () => 'valid-test-access-token-123456',
        publishLocalCredentialBinding: async () => ({}) as never,
        publishLocalEncryptionKeyBinding: async () => ({}) as never,
        publishChange: async () => ({ status: 'idle' as const }),
        reconcileDeviceRegistry: async () => ({
          registrations: [registration],
          credentialBindings: [{ registration, binding: { bindingId: '33333333-3333-4333-8333-333333333333' } }] as never[],
          registeredDeviceIds: new Set([localId]),
          activeDeviceIds: new Set([localId, pendingRetirement.registration.deviceId]),
          pendingRetirements: [pendingRetirement] as never[],
          registryDigest: 'a'.repeat(64)
        }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0,
          skippedOwnChanges: 0, pendingCount: 0, feedScanPending: true
        }),
        buildRetirementAcknowledgement: async () => {
          buildCalls += 1
          return {} as never
        },
        publishRetirementAcknowledgement: async () => { publishCalls += 1; return {} as never }
      }
    })
    assert.equal(buildCalls, 0)
    assert.equal(publishCalls, 0)
  } finally {
    db.close()
  }
})

test('publishes a retiring computer event only after peer coverage is verified and skips a stale checkpoint', async () => {
  const db = fixture()
  const order: string[] = []
  let registryCalls = 0
  let checkpointCalls = 0
  let acknowledgementVerificationCalls = 0
  const registration = {
    protocolVersion: 1, workspaceId, deviceId: localId, registrationGeneration: 1,
    deviceName: 'Test computer', supportedEntityTypes: ['business_day', 'transaction'],
    registeredAt: '2026-12-26T10:00:00.000Z'
  }
  const peerRegistration = {
    ...registration, deviceId: '44444444-4444-4444-8444-444444444444',
    deviceName: 'Peer computer'
  }
  const localBinding = { bindingId: '33333333-3333-4333-8333-333333333333' }
  const peerBinding = { bindingId: '55555555-5555-4555-8555-555555555555' }
  const pendingRetirement = {
    registration,
    credentialBinding: localBinding,
    finalization: { finalizationId: '66666666-6666-4666-8666-666666666666', finalSequence: 3 }
  }
  try {
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      storageDirectory: 'test-device-key-directory',
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishLocalCredentialBinding: async () => { order.push('credential-binding'); return {} as never },
        publishLocalEncryptionKeyBinding: async () => ({}) as never,
        publishChange: async () => ({ status: 'idle' as const }),
        reconcileDeviceRegistry: async () => {
          registryCalls += 1
          if (registryCalls > 1) order.push('recheck-registry')
          return {
          registrations: [registration, peerRegistration],
          credentialBindings: [
            { registration, binding: localBinding },
            { registration: peerRegistration, binding: peerBinding }
          ] as never[],
          registeredDeviceIds: new Set([localId, peerRegistration.deviceId]),
          activeDeviceIds: new Set([localId, peerRegistration.deviceId]),
          pendingRetirements: [pendingRetirement] as never[],
          registryDigest: 'a'.repeat(64)
          }
        },
        receiveChanges: async () => {
          order.push('receive')
          return { discovered: 0, applied: 3, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0 }
        },
        buildAcknowledgementsV2: async () => [],
        verifyAcknowledgementsV2: async () => [],
        verifyRetirementAcknowledgementCoverage: async () => { order.push('verify-peer-coverage') },
        verifyAcknowledgementsV2: async () => { acknowledgementVerificationCalls += 1; return [] },
        createRetirementEvent: async () => {
          order.push('create-retirement-event')
          return { eventId: '88888888-8888-4888-8888-888888888888' } as never
        },
        publishRetirementEvent: async () => {
          order.push('publish-retirement-event')
          return {} as never
        },
        discoverCheckpoints: async () => {
          checkpointCalls += 1
          return []
        },
        createCheckpoint: () => {
          checkpointCalls += 1
          return { registryDigest: 'a'.repeat(64) } as never
        },
        publishCheckpoint: async () => {
          checkpointCalls += 1
          return {} as never
        }
      }
    })
    assert.equal(result.receivedCount, 3)
    assert.equal(result.checkpointPublished, false)
    assert.deepEqual(order, [
      'credential-binding', 'receive', 'verify-peer-coverage', 'recheck-registry',
      'create-retirement-event', 'publish-retirement-event'
    ])
    assert.equal(checkpointCalls, 0)
    assert.equal(acknowledgementVerificationCalls, 0)
  } finally {
    db.close()
  }
})

test('network failure reports offline while preserving local-first retry behavior', async () => {
  const db = fixture()
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => { throw new TypeError('fetch failed') },
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        })
      }
    }), /fetch failed/)
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    const message = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_error'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'offline')
    assert.match(message.setting_value, /saved locally/)
    assert.match(message.setting_value, /connection returns/)
  } finally {
    db.close()
  }
})

test('a cycle with conflicts does not update the last successful sync timestamp', async () => {
  const db = fixture()
  const previousSuccess = '2026-12-20T10:00:00.000Z'
  db.prepare(`
    INSERT INTO app_settings(setting_key, setting_value)
    VALUES ('google_drive_auto_last_success_at', ?)
  `).run(previousSuccess)
  try {
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 1, applied: 0, conflicts: 1, waitingForSequence: 0, skippedOwnChanges: 0
        })
      }
    })
    assert.equal(result.conflictCount, 1)
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    const lastSuccess = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_success_at'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'attention')
    assert.equal(lastSuccess.setting_value, previousSuccess)
  } finally {
    db.close()
  }
})

test('keeps background status synchronizing while staged incoming changes remain', async () => {
  const db = fixture()
  try {
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 10_000, applied: 10_000, conflicts: 0,
          waitingForSequence: 0, skippedOwnChanges: 0, pendingCount: 37
        })
      }
    })
    assert.equal(result.pendingReceiveCount, 37)
    assert.equal(result.pendingPublishCount, 0)
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    const pending = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_pending_receive_count'").get() as { setting_value: string }
    const lastSuccess = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_success_at'").get() as { setting_value: string } | undefined
    assert.equal(state.setting_value, 'syncing')
    assert.equal(pending.setting_value, '37')
    assert.equal(lastSuccess, undefined)
  } finally {
    db.close()
  }
})

test('scheduler shutdown waits for a manual cloud sync cycle before database close', async () => {
  const db = fixture()
  const tokenGate = deferred<string>()
  const scheduler = createGoogleDriveSyncScheduler({
    db,
    safeStorage: {} as Parameters<typeof createGoogleDriveSyncScheduler>[0]['safeStorage'],
    getAutomaticAccessToken: async () => tokenGate.promise,
    publishCloudChange: async () => ({ status: 'idle' }),
    receiveCloudChanges: async () => ({
      discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
    })
  })
  let stopped = false
  try {
    const manualCycle = runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => tokenGate.promise,
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        })
      }
    })
    const stopping = scheduler.stop().then(() => { stopped = true })
    await Promise.resolve()
    assert.equal(stopped, false)
    tokenGate.resolve('access-token')
    await Promise.all([manualCycle, stopping])
    assert.equal(stopped, true)
  } finally {
    db.close()
  }
})

test('failed account sync records an error and permits a later retry', async () => {
  const db = fixture()
  let attempts = 0
  const base = {
    db,
    safeStorage: testSafeStorage,
    workspaceId,
    dependencies: {
      getAccessToken: async () => 'access-token',
      publishChange: async () => ({ status: 'idle' as const }),
      receiveChanges: async () => {
        attempts += 1
        if (attempts === 1) throw new Error('temporary network failure')
        return { discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0 }
      }
    }
  }
  try {
    await assert.rejects(runGoogleDriveAccountSync(base), /temporary network failure/)
    let state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'error')
    const result = await runGoogleDriveAccountSync(base)
    assert.equal(result.mode, 'automatic')
    state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'idle')
  } finally {
    db.close()
  }
})


test('shutdown gate blocks new manual/scheduled sync cycles and waits for an active cycle to finish', async () => {
  const db = fixture()
  const tokenGate = deferred<string>()
  let tokenCalls = 0
  const input = {
    db,
    safeStorage: testSafeStorage,
    workspaceId,
    dependencies: {
      getAccessToken: async () => {
        tokenCalls += 1
        return tokenGate.promise
      },
      publishChange: async () => ({ status: 'idle' as const }),
      receiveChanges: async () => ({
        discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
      })
    }
  }
  try {
    const active = runGoogleDriveAccountSync(input)
    await Promise.resolve()
    assert.equal(tokenCalls, 1)

    let drained = false
    const shutdown = beginGoogleDriveAccountSyncShutdown(db).then(() => { drained = true })
    await assert.rejects(runGoogleDriveAccountSync(input), /application is shutting down/)
    assert.equal(drained, false)
    assert.equal(tokenCalls, 1)

    tokenGate.resolve('access-token')
    await active
    await shutdown
    assert.equal(drained, true)
    await assert.rejects(pauseGoogleDriveAccountSync(db), /application is shutting down/)
  } finally {
    cancelGoogleDriveAccountSyncShutdown(db)
    db.close()
  }
})

test('cancelling shutdown reopens sync and account-change entry points', async () => {
  const db = fixture()
  try {
    await beginGoogleDriveAccountSyncShutdown(db)
    await assert.rejects(pauseGoogleDriveAccountSync(db), /application is shutting down/)
    cancelGoogleDriveAccountSyncShutdown(db)
    const resume = await pauseGoogleDriveAccountSync(db)
    resume()
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        })
      }
    })
    assert.equal(result.mode, 'automatic')
  } finally {
    cancelGoogleDriveAccountSyncShutdown(db)
    db.close()
  }
})

test('shutdown waits for an in-progress Google account settings change', async () => {
  const db = fixture()
  const resume = await pauseGoogleDriveAccountSync(db)
  let finished = false
  try {
    const waiting = waitForGoogleDriveAccountChanges(db).then(() => { finished = true })
    await Promise.resolve()
    assert.equal(finished, false)
    resume()
    await waiting
    assert.equal(finished, true)
  } finally {
    resume()
    db.close()
  }
})

test('scheduled/manual sync waits while Google account settings are being changed', async () => {
  const db = fixture()
  let tokenCalls = 0
  const resume = await pauseGoogleDriveAccountSync(db)
  try {
    const cycle = runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => { tokenCalls += 1; return 'access-token' },
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        })
      }
    })
    await Promise.resolve()
    assert.equal(tokenCalls, 0)
    resume()
    await cycle
    assert.equal(tokenCalls, 1)
  } finally {
    resume()
    db.close()
  }
})

test('publishes acknowledgements after receive processing and reports their count', async () => {
  const db = fixture()
  const order: string[] = []
  const remoteDeviceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const checkpoint = checkpointFor('f'.repeat(64), [
    { originDeviceId: localId, registrationGeneration: 1 },
    { originDeviceId: remoteDeviceId, registrationGeneration: 1 }
  ], '11111111-1111-4111-8111-111111111111')
  const acknowledgement = {
    protocolVersion: 2 as const, workspaceId,
    acknowledgingDeviceId: localId,
    registrationGeneration: 1,
    credentialBindingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    credentialFingerprintSha256: 'a'.repeat(64),
    originDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    highestContiguousSequence: 3,
    createdAt: '2026-12-26T12:00:00.000Z',
    signatureBase64Url: 'A'.repeat(86)
  }
  try {
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => {
          order.push('receive')
          return { discovered: 1, applied: 1, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0 }
        },
        buildAcknowledgementsV2: async input => {
          assert.equal(input.workspaceId, workspaceId)
          order.push('build')
          return [acknowledgement]
        },
        publishAcknowledgementV2: async ({ accessToken, acknowledgement: value }) => {
          assert.equal(accessToken, 'access-token')
          assert.deepEqual(value, acknowledgement)
          order.push('publish')
          return { fileId: 'drive_ack_v2_file_123456', digest: 'a'.repeat(64) }
        },
        reconcileDeviceRegistry: async () => ({
          registrations: [
            { protocolVersion: 1, workspaceId, deviceId: localId, registrationGeneration: 1, deviceName: 'Main', supportedEntityTypes: [], registeredAt: '2026-12-26T10:00:00.000Z' },
            { protocolVersion: 1, workspaceId, deviceId: acknowledgement.originDeviceId, registrationGeneration: 1, deviceName: 'Remote', supportedEntityTypes: [], registeredAt: '2026-12-26T10:00:00.000Z' }
          ],
          credentialBindings: [{
            registration: { protocolVersion: 1, workspaceId, deviceId: localId, registrationGeneration: 1, deviceName: 'Main', supportedEntityTypes: [], registeredAt: '2026-12-26T10:00:00.000Z' },
            binding: { bindingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', keyFingerprintSha256: 'a'.repeat(64) } as never
          }],
          registeredDeviceIds: new Set([localId, acknowledgement.originDeviceId]),
          registryDigest: 'f'.repeat(64)
        }),
        discoverCheckpoints: async () => [{
          registryDigest: 'f'.repeat(64),
          checkpointId: '11111111-1111-4111-8111-111111111111',
          fileId: 'drive_checkpoint_file_ack',
          fileSha256: 'a'.repeat(64),
          contentSha256: (checkpoint as { contentSha256: string }).contentSha256,
          size: 1024
        } as never],
        downloadCheckpoint: async ({ accessToken }) => {
          assert.equal(accessToken, 'access-token')
          order.push('verify-checkpoint')
          return checkpoint
        },
        verifyAcknowledgementsV2: async ({ registrations }) => {
          assert.equal(registrations.length, 2)
          order.push('verify')
          return [{
            acknowledgingDeviceId: acknowledgement.originDeviceId,
            registrationGeneration: 1,
            credentialBindingId: acknowledgement.credentialBindingId,
            originDeviceId: localId,
            highestContiguousSequence: 3,
            fileId: 'drive_ack_v2_file_123456',
            digest: 'a'.repeat(64)
          }]
        }
      }
    })
    assert.deepEqual(order, ['receive', 'build', 'publish', 'verify', 'verify-checkpoint'])
    assert.equal(result.acknowledgementCount, 1)
    assert.equal(result.verifiedAcknowledgementCount, 1)
    const saved = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_acknowledgement_count'").get() as { setting_value: string }
    assert.equal(saved.setting_value, '1')
    const verified = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_verified_acknowledgement_count'").get() as { setting_value: string }
    assert.equal(verified.setting_value, '1')
  } finally { db.close() }
})



test('does not use legacy unsigned acknowledgements as signed v2 coverage', async () => {
  const db = fixture()
  let legacyBuildCalls = 0
  let legacyPublishCalls = 0
  let legacyVerifyCalls = 0
  try {
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        }),
        reconcileDeviceRegistry: async () => ({
          registrations: [] as never[],
          registeredDeviceIds: new Set([localId]),
          registryDigest: 'b'.repeat(64)
        }),
        buildAcknowledgements: async () => {
          legacyBuildCalls += 1
          return [{}] as never[]
        },
        publishAcknowledgement: async () => {
          legacyPublishCalls += 1
          return {} as never
        },
        verifyAcknowledgements: async () => {
          legacyVerifyCalls += 1
          return [{}] as never[]
        },
        discoverCheckpoints: async () => [],
        createCheckpoint: () => ({ registryDigest: 'b'.repeat(64) } as never),
        publishCheckpoint: async () => ({} as never)
      }
    })
    assert.equal(legacyBuildCalls, 0)
    assert.equal(legacyPublishCalls, 0)
    assert.equal(legacyVerifyCalls, 0)
    assert.equal(result.acknowledgementCount, 0)
    assert.equal(result.verifiedAcknowledgementCount, 0)
  } finally {
    db.close()
  }
})

test('publishes one immutable checkpoint after a clean sync when the verified registry has none', async () => {
  const db = fixture()
  const order: string[] = []
  const registryDigest = 'e'.repeat(64)
  try {
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => {
          order.push('receive')
          return { discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0 }
        },
        reconcileDeviceRegistry: async () => ({
          registrations: [] as never[],
          registeredDeviceIds: new Set([localId]),
          registryDigest
        }),
        verifyAcknowledgements: async () => [],
        discoverCheckpoints: async ({ accessToken, workspaceId: id }) => {
          assert.equal(accessToken, 'access-token')
          assert.equal(id, workspaceId)
          order.push('discover')
          return []
        },
        createCheckpoint: ({ db: source, workspaceId: id, verifiedRegistryDigest }) => {
          assert.strictEqual(source, db)
          assert.equal(id, workspaceId)
          assert.equal(verifiedRegistryDigest, registryDigest)
          order.push('capture')
          return { registryDigest, recordCounts: { businessDays: 4, transactions: 6, expenses: 2, payments: 3, tombstones: 1 } } as never
        },
        publishCheckpoint: async ({ accessToken, checkpoint }) => {
          assert.equal(accessToken, 'access-token')
          assert.equal(checkpoint.registryDigest, registryDigest)
          order.push('publish-checkpoint')
          return {} as never
        }
      }
    })
    assert.deepEqual(order, ['receive', 'discover', 'capture', 'publish-checkpoint'])
    assert.equal(result.checkpointPublished, true)
    const saved = new Map((db.prepare('SELECT setting_key, setting_value FROM app_settings').all() as {
      setting_key: string; setting_value: string
    }[]).map(row => [row.setting_key, row.setting_value]))
    assert.ok(saved.get('google_drive_auto_checkpoint_verified_at'))
    assert.equal(saved.get('google_drive_auto_checkpoint_business_days'), '4')
    assert.equal(saved.get('google_drive_auto_checkpoint_transactions'), '6')
    assert.equal(saved.get('google_drive_auto_checkpoint_expenses'), '2')
    assert.equal(saved.get('google_drive_auto_checkpoint_payments'), '3')
    assert.equal(saved.get('google_drive_auto_checkpoint_tombstones'), '1')
  } finally { db.close() }
})


test('defers checkpoint capture without failing sync when the bounded local outbox still has pending events', async () => {
  const db = fixture()
  let publishCalls = 0
  let discoveryCalls = 0
  const registryDigest = 'd'.repeat(64)
  try {
    for (let sequence = 1; sequence <= 21; sequence += 1) {
      db.prepare('INSERT INTO sync_queue(id, device_id, device_sequence) VALUES (?, ?, ?)')
        .run('change-' + sequence, localId, sequence)
    }
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => {
          publishCalls += 1
          if (publishCalls <= 20) {
            db.prepare(`
              INSERT INTO sync_cloud_publications(
                change_id, origin_device_id, device_sequence, drive_file_id, content_digest
              ) VALUES (?, ?, ?, ?, ?)
            `).run('change-' + publishCalls, localId, publishCalls, 'drive-file-' + publishCalls, 'a'.repeat(64))
            return { status: 'published' as const, changeId: 'change-' + publishCalls, reference: {} as never }
          }
          return { status: 'idle' as const }
        },
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        }),
        reconcileDeviceRegistry: async () => ({
          registrations: [] as never[],
          registeredDeviceIds: new Set([localId]),
          registryDigest
        }),
        verifyAcknowledgements: async () => [],
        discoverCheckpoints: async () => {
          discoveryCalls += 1
          return []
        },
        createCheckpoint: () => {
          throw new Error('Checkpoint must wait for the remaining outbox event.')
        }
      }
    })
    assert.equal(publishCalls, 20)
    assert.equal(discoveryCalls, 0)
    assert.equal(result.checkpointPublished, false)
    assert.equal(result.pendingPublishCount, 1)
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    const pending = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_pending_publish_count'").get() as { setting_value: string }
    const lastSuccess = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_success_at'").get() as { setting_value: string } | undefined
    assert.equal(state.setting_value, 'syncing')
    assert.equal(pending.setting_value, '1')
    assert.equal(lastSuccess, undefined)
  } finally {
    db.close()
  }
})

test('verifies every checkpoint candidate before accepting a registry checkpoint set', async () => {
  const db = fixture()
  const registryDigest = 'c'.repeat(64)
  const references = [
    {
      registryDigest,
      checkpointId: '11111111-1111-4111-8111-111111111111',
      fileId: 'drive_checkpoint_file_111',
      fileSha256: 'a'.repeat(64),
      contentSha256: 'b'.repeat(64),
      size: 1024
    },
    {
      registryDigest,
      checkpointId: '22222222-2222-4222-8222-222222222222',
      fileId: 'drive_checkpoint_file_222',
      fileSha256: 'c'.repeat(64),
      contentSha256: 'd'.repeat(64),
      size: 2048
    }
  ]
  const downloaded: string[] = []
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        }),
        reconcileDeviceRegistry: async () => ({
          registrations: [] as never[],
          registeredDeviceIds: new Set([localId]),
          registryDigest
        }),
        discoverCheckpoints: async () => references as never[],
        downloadCheckpoint: async ({ reference }) => {
          downloaded.push(reference.checkpointId)
          if (downloaded.length === 2) {
            throw new Error('The second checkpoint body failed integrity verification.')
          }
          return {
            registryDigest,
            checkpointId: reference.checkpointId,
            workspaceId
          } as never
        }
      }
    }), /second checkpoint body failed integrity verification/)
    assert.deepEqual(downloaded, references.map(reference => reference.checkpointId))
  } finally {
    db.close()
  }
})

test('does not trust checkpoint metadata when downloaded checkpoint verification fails', async () => {
  const db = fixture()
  let captureCalls = 0
  let publishCalls = 0
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        }),
        reconcileDeviceRegistry: async () => ({
          registrations: [] as never[],
          registeredDeviceIds: new Set([localId]),
          registryDigest: 'e'.repeat(64)
        }),
        verifyAcknowledgements: async () => [],
        discoverCheckpoints: async () => [{
          registryDigest: 'e'.repeat(64),
          checkpointId: '22222222-2222-4222-8222-222222222222',
          fileId: 'drive_checkpoint_file_invalid',
          fileSha256: 'c'.repeat(64),
          contentSha256: 'd'.repeat(64),
          size: 1024
        } as never],
        downloadCheckpoint: async () => {
          throw new Error('Downloaded Google Drive checkpoint failed its size or file integrity check.')
        },
        createCheckpoint: () => {
          captureCalls += 1
          return { registryDigest: 'e'.repeat(64) } as never
        },
        publishCheckpoint: async () => {
          publishCalls += 1
          return {} as never
        }
      }
    }), /failed its size or file integrity check/)
    assert.equal(captureCalls, 0)
    assert.equal(publishCalls, 0)
  } finally {
    db.close()
  }
})

test('does not publish a checkpoint while journal replay has conflicts or sequence gaps', async () => {
  const db = fixture()
  let discoveryCalls = 0
  try {
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 1, applied: 0, conflicts: 1, waitingForSequence: 0, skippedOwnChanges: 0
        }),
        reconcileDeviceRegistry: async () => ({
          registrations: [] as never[],
          registeredDeviceIds: new Set([localId]),
          registryDigest: 'e'.repeat(64)
        }),
        verifyAcknowledgements: async () => [],
        discoverCheckpoints: async () => {
          discoveryCalls += 1
          return []
        }
      }
    })
    assert.equal(result.checkpointPublished, false)
    assert.equal(discoveryCalls, 0)
  } finally { db.close() }
})

test('production account sync refuses to run without secure signing-key storage', async () => {
  const db = fixture()
  let publishCalls = 0
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => {
          publishCalls += 1
          return { status: 'idle' }
        }
      }
    }), /secure device signing-key storage location is required/)
    assert.equal(publishCalls, 0)
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'error')
  } finally {
    db.close()
  }
})


test('publishes this computer signed credential before registry reconciliation and journal work', async () => {
  const db = fixture()
  const order: string[] = []
  try {
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      storageDirectory: 'secure-sync-test',
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishLocalCredentialBinding: async input => {
          assert.equal(input.storageDirectory, 'secure-sync-test')
          assert.equal(input.registration.deviceId, localId)
          order.push('credential')
        },
        publishLocalEncryptionKeyBinding: async () => ({}) as never,
        reconcileDeviceRegistry: async () => {
          order.push('registry')
          return {
            registrations: [],
            registeredDeviceIds: new Set([localId]),
            registryDigest: 'c'.repeat(64)
          }
        },
        publishChange: async () => {
          order.push('publish')
          return { status: 'idle' as const }
        },
        receiveChanges: async () => {
          order.push('receive')
          return { discovered: 0, applied: 0, conflicts: 1, waitingForSequence: 0, skippedOwnChanges: 0 }
        },
        buildAcknowledgements: () => [],
        verifyAcknowledgements: async () => []
      }
    })
    assert.deepEqual(order, ['credential', 'registry', 'publish', 'receive'])
    assert.equal(result.conflictCount, 1)
  } finally {
    db.close()
  }
})

test('a failed local credential publication blocks registry and journal synchronization', async () => {
  const db = fixture()
  let registryCalls = 0
  let publishCalls = 0
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      storageDirectory: 'secure-sync-test',
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishLocalCredentialBinding: async () => {
          throw new Error('local credential publication failed')
        },
        publishLocalEncryptionKeyBinding: async () => ({}) as never,
        reconcileDeviceRegistry: async () => {
          registryCalls += 1
          return {
            registrations: [],
            registeredDeviceIds: new Set([localId]),
            registryDigest: 'c'.repeat(64)
          }
        },
        publishChange: async () => {
          publishCalls += 1
          return { status: 'idle' as const }
        },
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        })
      }
    }), /local credential publication failed/)
    assert.equal(registryCalls, 0)
    assert.equal(publishCalls, 0)
  } finally {
    db.close()
  }
})

test('temporary Google Drive server failures are reported as offline for automatic retry', async () => {
  const db = fixture()
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => { throw new Error('Google Drive is temporarily unavailable (HTTP 503). Retry later.') },
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        })
      }
    }), /temporarily unavailable/)
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    const message = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_error'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'offline')
    assert.match(message.setting_value, /saved locally/)
  } finally {
    db.close()
  }
})

test('authorization failures remain errors rather than being mislabeled as offline', async () => {
  const db = fixture()
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => { throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.') },
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        })
      }
    }), /authorization expired/)
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'error')
  } finally {
    db.close()
  }
})


test('account sync uses the bounded parallel outbox publisher before receiving remote changes', async () => {
  const db = fixture()
  const order: string[] = []
  try {
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChangesBatch: async input => {
          assert.strictEqual(input.db, db)
          assert.equal(input.accessToken, 'access-token')
          assert.equal(input.workspaceId, workspaceId)
          assert.equal(input.limit, 20)
          assert.equal(input.concurrency, 4)
          order.push('publish-batch')
          return { publishedCount: 7 }
        },
        reconcileDeviceRegistry: async () => ({
          registrations: [] as never[],
          registeredDeviceIds: new Set([localId]),
          registryDigest: 'a'.repeat(64)
        }),
        receiveChanges: async () => {
          order.push('receive')
          return { discovered: 0, applied: 0, conflicts: 1, waitingForSequence: 0, skippedOwnChanges: 0 }
        },
        verifyAcknowledgements: async () => []
      }
    })
    assert.deepEqual(order, ['publish-batch', 'receive'])
    assert.equal(result.publishedCount, 7)
    assert.equal(result.conflictCount, 1)
  } finally {
    db.close()
  }
})

test('reuses a recently verified immutable checkpoint instead of downloading it on every poll', async () => {
  const db = fixture()
  let downloadCalls = 0
  const registryDigest = 'c'.repeat(64)
  const registration = {
    protocolVersion: 1, workspaceId, deviceId: localId, registrationGeneration: 1,
    deviceName: 'Test computer', supportedEntityTypes: ['bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'],
    registeredAt: '2026-12-26T10:00:00.000Z'
  }
  const checkpoint = checkpointFor(registryDigest, [{ originDeviceId: localId, registrationGeneration: 1 }])
  const candidate = {
    fileId: 'drive_checkpoint_file_0000000001',
    workspaceId,
    checkpointId: '33333333-3333-4333-8333-333333333333',
    registryDigest,
    fileSha256: 'a'.repeat(64),
    contentSha256: (checkpoint as { contentSha256: string }).contentSha256,
    size: 1024
  }
  const dependencies = {
    getAccessToken: async () => 'access-token',
    publishChange: async () => ({ status: 'idle' as const }),
    receiveChanges: async () => ({
      discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
    }),
    reconcileDeviceRegistry: async () => ({
      registrations: [registration] as never[],
      registeredDeviceIds: new Set([localId]),
      registryDigest
    }),
    verifyAcknowledgements: async () => [],
    discoverCheckpoints: async () => [candidate] as never[],
    downloadCheckpoint: async () => {
      downloadCalls += 1
      return checkpoint
    }
  }
  try {
    await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies
    })
    await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies
    })
    assert.equal(downloadCalls, 1)

    // A changed immutable Drive reference must invalidate the cached verification.
    candidate.fileSha256 = 'd'.repeat(64)
    await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies
    })
    assert.equal(downloadCalls, 2)
  } finally {
    db.close()
  }
})

test('validates a lone checkpoint against every registered account device before caching it', async () => {
  const db = fixture()
  const registryDigest = 'd'.repeat(64)
  const remoteId = '44444444-4444-4444-8444-444444444444'
  const registration = (deviceId: string): {
    protocolVersion: number
    workspaceId: string
    deviceId: string
    registrationGeneration: number
    deviceName: string
    supportedEntityTypes: string[]
    registeredAt: string
  } => ({
    protocolVersion: 1, workspaceId, deviceId, registrationGeneration: 1,
    deviceName: 'Account computer',
    supportedEntityTypes: ['bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'],
    registeredAt: '2026-12-26T10:00:00.000Z'
  })
  const checkpoint = checkpointFor(registryDigest, [{ originDeviceId: localId, registrationGeneration: 1 }])
  const candidate = {
    fileId: 'drive_checkpoint_file_0000000002',
    workspaceId,
    checkpointId: '33333333-3333-4333-8333-333333333333',
    registryDigest,
    fileSha256: 'a'.repeat(64),
    contentSha256: (checkpoint as { contentSha256: string }).contentSha256,
    size: 1024
  }
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        }),
        reconcileDeviceRegistry: async () => ({
          registrations: [registration(localId), registration(remoteId)] as never[],
          registeredDeviceIds: new Set([localId, remoteId]),
          registryDigest
        }),
        discoverCheckpoints: async () => [candidate] as never[],
        downloadCheckpoint: async () => checkpoint
      }
    }), /does not cover the complete account registry/)
  } finally {
    db.close()
  }
})


test('native request timeouts and aborted network requests are reported as offline', async (t) => {
  const failures = [
    ['native timeout', new DOMException('The request timed out.', 'TimeoutError')],
    ['aborted fetch', new DOMException('The operation was aborted.', 'AbortError')]
  ] as const

  for (const [label, failure] of failures) {
    await t.test(label, async () => {
      const db = fixture()
      try {
        await assert.rejects(runGoogleDriveAccountSync({
          db,
          safeStorage: testSafeStorage,
          workspaceId,
          dependencies: {
            getAccessToken: async () => { throw failure },
            publishChange: async () => ({ status: 'idle' }),
            receiveChanges: async () => ({
              discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
            })
          }
        }))
        const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
        const message = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_error'").get() as { setting_value: string }
        assert.equal(state.setting_value, 'offline')
        assert.match(message.setting_value, /saved locally/)
      } finally {
        db.close()
      }
    })
  }
})

test('nested operating-system network causes are reported as offline', async () => {
  const db = fixture()
  const socketError = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
  const requestError = Object.assign(new Error('Google Drive request failed'), { cause: socketError })
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => { throw requestError },
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        })
      }
    }), /Google Drive request failed/)
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'offline')
  } finally {
    db.close()
  }
})

test('checkpoint integrity failures remain errors rather than being mislabeled as offline', async () => {
  const db = fixture()
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => { throw new Error('Downloaded checkpoint failed its SHA-256 integrity check.') },
        publishChange: async () => ({ status: 'idle' }),
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0
        })
      }
    }), /SHA-256 integrity check/)
    const state = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'").get() as { setting_value: string }
    assert.equal(state.setting_value, 'error')
  } finally {
    db.close()
  }
})


test('does not publish a checkpoint while an empty initial Drive scan still has more pages', async () => {
  const db = fixture()
  let checkpointDiscoveryCalls = 0
  const registryDigest = 'e'.repeat(64)
  try {
    const result = await runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'access-token',
        publishChange: async () => ({ status: 'idle' as const }),
        receiveChanges: async () => ({
          discovered: 0,
          applied: 0,
          conflicts: 0,
          waitingForSequence: 0,
          skippedOwnChanges: 0,
          pendingCount: 0,
          feedScanPending: true
        }),
        reconcileDeviceRegistry: async () => ({
          registrations: [] as never[],
          registeredDeviceIds: new Set([localId]),
          registryDigest
        }),
        discoverCheckpoints: async () => {
          checkpointDiscoveryCalls += 1
          return []
        },
        createCheckpoint: () => {
          throw new Error('An incomplete initial Drive scan must not create a checkpoint.')
        }
      }
    })

    assert.equal(result.checkpointPublished, false)
    assert.equal(checkpointDiscoveryCalls, 0)
    const state = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_state'"
    ).get() as { setting_value: string }
    const lastSuccess = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_last_success_at'"
    ).get() as { setting_value: string } | undefined
    assert.equal(state.setting_value, 'syncing')
    assert.equal(lastSuccess, undefined)
  } finally {
    db.close()
  }
})


test('fails closed when an injected reset inspector omits its signed record', async () => {
  const db = fixture()
  let publishCalls = 0
  let receiveCalls = 0
  let resetInspectionCalls = 0
  try {
    await assert.rejects(
      runGoogleDriveAccountSync({
        db,
        safeStorage: testSafeStorage,
        workspaceId,
        dependencies: {
          getAccessToken: async () => 'valid-test-access-token-123456',
          reconcileDeviceRegistry: async () => ({
            registrations: [],
            credentialBindings: [],
            registeredDeviceIds: new Set([localId]),
            activeDeviceIds: new Set([localId]),
            pendingRetirements: [],
            registryDigest: 'a'.repeat(64)
          }) as never,
          inspectWorkspaceReset: async () => {
            resetInspectionCalls += 1
            return {
              status: 'pending' as const,
              generation: 1,
              resetId: '33333333-3333-4333-8333-333333333333',
              missingDeviceIds: [localId]
            }
          },
          publishChange: async () => {
            publishCalls += 1
            return { status: 'published' as const } as never
          },
          receiveChanges: async () => {
            receiveCalls += 1
            return { discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0 }
          }
        }
      }),
      /shared-workspace reset is awaiting acknowledgements/
    )
    assert.equal(resetInspectionCalls, 1)
    assert.equal(publishCalls, 0)
    assert.equal(receiveCalls, 0)
  } finally {
    db.close()
  }
})


test('publishes a reset acknowledgement only after final journal publication and receive complete cleanly', async () => {
  const db = fixture()
  let createAcknowledgementCalls = 0
  let publishAcknowledgementCalls = 0
  const resetRecord = {
    protocolVersion: 1,
    workspaceId,
    resetId: '33333333-3333-4333-8333-333333333333',
    generation: 1,
    previousGeneration: 0,
    registryDigest: 'a'.repeat(64),
    initiatorDeviceId: localId,
    requiredDeviceIds: [localId],
    createdAt: '2027-01-01T12:00:00.000Z',
    signature: 'b'.repeat(86)
  }
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'valid-test-access-token-123456',
        reconcileDeviceRegistry: async () => ({
          registrations: [],
          credentialBindings: [],
          registeredDeviceIds: new Set([localId]),
          activeDeviceIds: new Set([localId]),
          pendingRetirements: [],
          registryDigest: 'a'.repeat(64)
        }) as never,
        inspectWorkspaceReset: async () => ({
          status: 'pending' as const,
          generation: 1,
          resetId: resetRecord.resetId,
          missingDeviceIds: [localId],
          record: resetRecord,
          acknowledgements: []
        }),
        publishChangesBatch: async () => ({ publishedCount: 0 }) as never,
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0,
          skippedOwnChanges: 0, pendingCount: 0, feedScanPending: false
        }) as never,
        createResetAcknowledgement: async () => {
          createAcknowledgementCalls += 1
          return { protocolVersion: 1, workspaceId, resetId: resetRecord.resetId, generation: 1, finalSequence: 0, deviceId: localId, createdAt: '2027-01-01T12:01:00.000Z', signature: 'c'.repeat(86) } as never
        },
        publishResetAcknowledgement: async () => {
          publishAcknowledgementCalls += 1
          return {} as never
        }
      }
    }), /waiting for every registered computer to acknowledge/)
    assert.equal(createAcknowledgementCalls, 1)
    assert.equal(publishAcknowledgementCalls, 1)
  } finally {
    db.close()
  }
})

test('does not publish a reset acknowledgement while the final peer receive scan is incomplete', async () => {
  const db = fixture()
  let createAcknowledgementCalls = 0
  const resetRecord = {
    protocolVersion: 1,
    workspaceId,
    resetId: '33333333-3333-4333-8333-333333333333',
    generation: 1,
    previousGeneration: 0,
    registryDigest: 'a'.repeat(64),
    initiatorDeviceId: localId,
    requiredDeviceIds: [localId],
    createdAt: '2027-01-01T12:00:00.000Z',
    signature: 'b'.repeat(86)
  }
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'valid-test-access-token-123456',
        reconcileDeviceRegistry: async () => ({
          registrations: [],
          credentialBindings: [],
          registeredDeviceIds: new Set([localId]),
          activeDeviceIds: new Set([localId]),
          pendingRetirements: [],
          registryDigest: 'a'.repeat(64)
        }) as never,
        inspectWorkspaceReset: async () => ({
          status: 'pending' as const,
          generation: 1,
          resetId: resetRecord.resetId,
          missingDeviceIds: [localId],
          record: resetRecord,
          acknowledgements: []
        }),
        publishChangesBatch: async () => ({ publishedCount: 0 }) as never,
        receiveChanges: async () => ({
          discovered: 1, applied: 0, conflicts: 0, waitingForSequence: 1,
          skippedOwnChanges: 0, pendingCount: 1, feedScanPending: true
        }) as never,
        createResetAcknowledgement: async () => {
          createAcknowledgementCalls += 1
          return {} as never
        },
        publishResetAcknowledgement: async () => ({} as never)
      }
    }), /finish receiving the final peer journal events/)
    assert.equal(createAcknowledgementCalls, 0)
  } finally {
    db.close()
  }
})

test('keeps business writes frozen after local reset until every peer confirms application', async () => {
  const db = fixture()
  const remoteId = '99999999-9999-4999-8999-999999999999'
  const resetRecord: GoogleDriveWorkspaceResetRecord = {
    protocolVersion: 1,
    workspaceId,
    resetId: '33333333-3333-4333-8333-333333333333',
    generation: 1,
    previousGeneration: 0,
    registryDigest: 'a'.repeat(64),
    initiatorDeviceId: localId,
    requiredDeviceIds: [localId, remoteId],
    createdAt: '2027-01-01T12:00:00.000Z',
    signature: 'b'.repeat(86)
  }
  let applyCalls = 0
  let createAppliedCalls = 0
  let publishAppliedCalls = 0
  try {
    await assert.rejects(runGoogleDriveAccountSync({
      db,
      safeStorage: testSafeStorage,
      workspaceId,
      dependencies: {
        getAccessToken: async () => 'valid-test-access-token-123456',
        reconcileDeviceRegistry: async () => ({
          registrations: [], credentialBindings: [],
          registeredDeviceIds: new Set([localId, remoteId]),
          activeDeviceIds: new Set([localId, remoteId]),
          pendingRetirements: [], registryDigest: 'a'.repeat(64)
        }) as never,
        inspectWorkspaceReset: async () => ({
          status: 'applying' as const,
          generation: 1,
          resetId: resetRecord.resetId,
          acknowledgedDeviceIds: [localId, remoteId],
          appliedDeviceIds: [],
          missingAppliedDeviceIds: [localId, remoteId],
          acknowledgements: [] as GoogleDriveWorkspaceResetAcknowledgement[],
          appliedAcknowledgements: [] as GoogleDriveWorkspaceResetAppliedAcknowledgement[],
          record: resetRecord
        }),
        publishChangesBatch: async () => ({ publishedCount: 0 }) as never,
        receiveChanges: async () => ({
          discovered: 0, applied: 0, conflicts: 0, waitingForSequence: 0,
          skippedOwnChanges: 0, pendingCount: 0, feedScanPending: false
        }) as never,
        applyWorkspaceReset: async () => {
          applyCalls += 1
          return { status: 'applied' as const, generation: 1, resetId: resetRecord.resetId }
        },
        createResetAppliedAcknowledgement: async ({ acknowledgement }) => {
          createAppliedCalls += 1
          return { ...acknowledgement, signature: 'c'.repeat(86) }
        },
        publishResetAppliedAcknowledgement: async ({ acknowledgement }) => {
          publishAppliedCalls += 1
          return {
            fileId: 'drive_reset_applied_123456789',
            workspaceId: acknowledgement.workspaceId,
            resetId: acknowledgement.resetId,
            generation: acknowledgement.generation,
            deviceId: acknowledgement.deviceId,
            digest: 'd'.repeat(64)
          }
        }
      }
    }), /Waiting for every other registered computer to apply it/)
    assert.equal(applyCalls, 1)
    assert.equal(createAppliedCalls, 1)
    assert.equal(publishAppliedCalls, 1)
    assert.deepEqual(readLocalGoogleDriveWorkspaceResetPending(db), {
      resetId: resetRecord.resetId, generation: 1
    })
  } finally {
    db.close()
  }
})
