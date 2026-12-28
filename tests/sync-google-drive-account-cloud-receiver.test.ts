import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { receiveGoogleDriveAccountCloudChanges } from '../src/main/database/sync-google-drive-account-cloud-receiver.ts'
import { googleDriveCloudReceiveStagingMigration } from '../src/main/database/migrations/028_google_drive_cloud_receive_staging.ts'
import { googleDriveAccountDeviceRetirementCoverageMigration } from '../src/main/database/migrations/030_google_drive_account_device_retirement_coverage.ts'
import { SyncDependencyPendingError, type IncomingSyncChange } from '../src/main/database/sync-incoming.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const token = 'google_access_token_value_long_enough_for_validation'
function dbFixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, device_name TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE sync_state(device_id TEXT PRIMARY KEY, last_server_sequence INTEGER NOT NULL DEFAULT 0, sync_status TEXT NOT NULL DEFAULT 'idle');
    CREATE TABLE sync_cloud_receive_cursors(workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL, last_applied_sequence INTEGER NOT NULL, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(workspace_id, origin_device_id));
    CREATE TABLE sync_peer_delivery_state(peer_device_id TEXT PRIMARY KEY, bootstrap_status TEXT NOT NULL DEFAULT 'pending');
    CREATE TABLE sync_cloud_account_device_registrations (
      workspace_id TEXT NOT NULL, device_id TEXT NOT NULL,
      registration_generation INTEGER NOT NULL, status TEXT NOT NULL,
      PRIMARY KEY(workspace_id, device_id, registration_generation)
    );
    CREATE TRIGGER cloud_peer AFTER INSERT ON devices WHEN NEW.id <> (SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id') BEGIN INSERT OR IGNORE INTO sync_peer_delivery_state(peer_device_id) VALUES (NEW.id); END;
  `)
  googleDriveCloudReceiveStagingMigration.up(db)
  googleDriveAccountDeviceRetirementCoverageMigration.up(db)
  db.prepare("INSERT INTO app_settings VALUES ('sync_device_id', ?)").run(localId)
  return db
}
function driveResponse(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}
function ref(id: string, sequence: number): Record<string, unknown> {
  return {
    id: 'drive_file_' + String(sequence).padStart(10, '0'),
    name: 'bmc-change-v1-' + id + '-' + sequence + '.json',
    mimeType: 'application/json',
    trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center', workspaceId, recordType: 'change',
      changeId: sequence.toString(16).padStart(32, '0'), originDeviceId: id,
      deviceSequence: String(sequence), digest: '1'.repeat(64)
    }
  }
}

function insertRetiredOrigin(db: Database.Database, finalSequence: number): void {
  db.prepare(`
    INSERT INTO sync_cloud_account_device_registrations(
      workspace_id, device_id, registration_generation, status
    ) VALUES (?, ?, 1, 'retired')
  `).run(workspaceId, remoteId)
  db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'retired cloud origin', 'cloud')").run(remoteId)
  db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(remoteId)
  db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)")
    .run(workspaceId, remoteId)
  db.prepare(`
    INSERT INTO sync_cloud_account_device_retirement_coverage (
      workspace_id, device_id, registration_generation, finalization_id,
      finalization_digest, prior_checkpoint_sequence, final_sequence,
      retirement_event_id, retirement_event_digest, acknowledgement_count,
      acknowledgement_coverage_digest, retired_at, verified_at
    ) VALUES (?, ?, 1, ?, ?, 0, ?, ?, ?, 1, ?, ?, ?)
  `).run(
    workspaceId, remoteId,
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'a'.repeat(64),
    finalSequence, 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    'b'.repeat(64), 'c'.repeat(64),
    '2026-12-27T10:00:00.000Z', '2026-12-27T10:01:00.000Z'
  )
}

test('continues receiving a retired origin through its exact verified final sequence', async () => {
  const db = dbFixture()
  const change = validCloudChange(1)
  const reference = cloudReference(change)
  try {
    insertRetiredOrigin(db, 1)
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId]),
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes/startPageToken')) return driveResponse({ startPageToken: 'initial-feed-token' })
        if (url.pathname.endsWith('/files')) return driveResponse({ files: [reference] })
        return driveResponse(change)
      },
      applyChange: (incoming) => {
        db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = ? WHERE workspace_id = ? AND origin_device_id = ?')
          .run(incoming.deviceSequence, workspaceId, remoteId)
        db.prepare('UPDATE sync_state SET last_server_sequence = ? WHERE device_id = ?')
          .run(incoming.deviceSequence, remoteId)
        return { status: 'applied', changeId: incoming.changeId, lastSequence: incoming.deviceSequence }
      }
    })
    assert.equal(result.applied, 1)
    assert.equal((db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
      .get(workspaceId, remoteId) as { last_applied_sequence: number }).last_applied_sequence, 1)
  } finally { db.close() }
})

test('rejects any journal publication after a retired origin final sequence', async () => {
  const db = dbFixture()
  const change = validCloudChange(2)
  const reference = cloudReference(change)
  try {
    insertRetiredOrigin(db, 1)
    await assert.rejects(receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId]),
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes/startPageToken')) return driveResponse({ startPageToken: 'initial-feed-token' })
        if (url.pathname.endsWith('/files')) return driveResponse({ files: [reference] })
        return driveResponse(change)
      }
    }), /published a change after its verified final sequence/)
  } finally { db.close() }
})

test('does not enroll a new account device when its first sequence is missing', async () => {
  const db = dbFixture()
  try {
    await assert.rejects(receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      fetcher: async (input) => new URL(String(input)).pathname.endsWith('/changes/startPageToken')
        ? driveResponse({ startPageToken: 'initial-feed-token' })
        : driveResponse({ files: [ref(remoteId, 2)] })
    }), /missing the first change/)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM devices').get() as { n: number }).n, 0)
  } finally { db.close() }
})
test('skips this computer own published changes and leaves account cursors unchanged', async () => {
  const db = dbFixture()
  try {
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      fetcher: async (input) => new URL(String(input)).pathname.endsWith('/changes/startPageToken')
        ? driveResponse({ startPageToken: 'initial-feed-token' })
        : driveResponse({ files: [ref(localId, 1)] })
    })
    assert.equal(result.skippedOwnChanges, 1)
    assert.equal(result.applied, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sync_cloud_receive_cursors').get() as { n: number }).n, 0)
  } finally { db.close() }
})

test('pauses an account origin after a conflict instead of applying later changes', async () => {
  const db = dbFixture()
  try {
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'cloud source', 'cloud')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'conflict')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)").run(workspaceId, remoteId)
    let downloadAttempted = false
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes/startPageToken')) return driveResponse({ startPageToken: 'initial-feed-token' })
        if (url.pathname.endsWith('/files')) return driveResponse({ files: [ref(remoteId, 1)] })
        downloadAttempted = true
        throw new Error('A conflicted origin must not be downloaded')
      }
    })
    assert.equal(result.conflicts, 1)
    assert.equal(result.applied, 0)
    assert.equal(downloadAttempted, false)
  } finally { db.close() }
})


function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    const item = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, canonical(item[key])]))
  }
  return value
}

function validCloudChange(sequence: number, originDeviceId = remoteId): Record<string, unknown> {
  return {
    protocolVersion: 1,
    workspaceId,
    changeId: (originDeviceId === remoteId ? '1' : '2') + sequence.toString(16).padStart(31, '0'),
    originDeviceId,
    deviceSequence: sequence,
    entityType: 'business_profile',
    entitySyncId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    operation: 'UPDATE',
    entityVersion: sequence,
    payload: {},
    createdAt: '2026-12-26T12:00:00.000Z'
  }
}

function cloudReference(change: Record<string, unknown>): Record<string, unknown> {
  const digest = createHash('sha256').update((JSON.stringify(canonical(change)) ?? '')).digest('hex')
  const sequence = Number(change.deviceSequence)
  return {
    id: 'drive_file_' + String(change.originDeviceId).slice(-4) + '_' + String(sequence).padStart(10, '0'),
    name: 'bmc-change-v1-' + String(change.originDeviceId) + '-' + sequence + '.json',
    mimeType: 'application/json',
    trashed: false,
    appProperties: {
      productId: 'brotherhood-movie-center', workspaceId, recordType: 'change',
      changeId: change.changeId, originDeviceId: String(change.originDeviceId),
      deviceSequence: String(sequence), digest
    }
  }
}

test('applies out-of-order cloud references in numeric sequence and advances the durable origin cursor', async () => {
  const db = dbFixture()
  const changes = [validCloudChange(2), validCloudChange(1)]
  const references = changes.map(cloudReference)
  const appliedSequences: number[] = []
  try {
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes/startPageToken')) return driveResponse({ startPageToken: 'initial-feed-token' })
        if (url.pathname.endsWith('/files')) return driveResponse({ files: references })
        const fileId = url.pathname.split('/').at(-1)
        const index = references.findIndex(item => item.id === fileId)
        if (index < 0) throw new Error('Unexpected cloud file download.')
        return driveResponse(changes[index])
      },
      applyChange: (change) => {
        appliedSequences.push(change.deviceSequence)
        db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = ? WHERE workspace_id = ? AND origin_device_id = ?')
          .run(change.deviceSequence, workspaceId, remoteId)
        db.prepare('UPDATE sync_state SET last_server_sequence = ? WHERE device_id = ?')
          .run(change.deviceSequence, remoteId)
        return { status: 'applied', changeId: change.changeId, lastSequence: change.deviceSequence }
      }
    })
    assert.deepEqual(appliedSequences, [1, 2])
    assert.equal(result.discovered, 2)
    assert.equal(result.applied, 2)
    assert.equal(result.waitingForSequence, 0)
    assert.equal((db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
      .get(workspaceId, remoteId) as { last_applied_sequence: number }).last_applied_sequence, 2)
  } finally { db.close() }
})

test('applies only the contiguous prefix and waits safely when a cloud sequence is missing', async () => {
  const db = dbFixture()
  const changes = [validCloudChange(1), validCloudChange(3)]
  const references = changes.map(cloudReference)
  const appliedSequences: number[] = []
  try {
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes/startPageToken')) return driveResponse({ startPageToken: 'initial-feed-token' })
        if (url.pathname.endsWith('/files')) return driveResponse({ files: references })
        const fileId = url.pathname.split('/').at(-1)
        const index = references.findIndex(item => item.id === fileId)
        if (index < 0) throw new Error('Unexpected cloud file download.')
        return driveResponse(changes[index])
      },
      applyChange: (change) => {
        appliedSequences.push(change.deviceSequence)
        db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = ? WHERE workspace_id = ? AND origin_device_id = ?')
          .run(change.deviceSequence, workspaceId, remoteId)
        db.prepare('UPDATE sync_state SET last_server_sequence = ? WHERE device_id = ?')
          .run(change.deviceSequence, remoteId)
        return { status: 'applied', changeId: change.changeId, lastSequence: change.deviceSequence }
      }
    })
    assert.deepEqual(appliedSequences, [1])
    assert.equal(result.applied, 1)
    assert.equal(result.waitingForSequence, 1)
    assert.equal((db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
      .get(workspaceId, remoteId) as { last_applied_sequence: number }).last_applied_sequence, 1)
  } finally { db.close() }
})

test('refuses to apply journal events from a computer absent from the verified account registry', async () => {
  const db = dbFixture()
  let downloaded = false
  try {
    await assert.rejects(receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([localId]),
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes/startPageToken')) return driveResponse({ startPageToken: 'initial-feed-token' })
        if (url.pathname.endsWith('/files')) return driveResponse({ files: [ref(remoteId, 1)] })
        downloaded = true
        throw new Error('Unregistered changes must not be downloaded.')
      }
    }), /unregistered computer/)
    assert.equal(downloaded, false)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM devices').get() as { n: number }).n, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM sync_cloud_receive_cursors').get() as { n: number }).n, 0)
  } finally { db.close() }
})


test('restored checkpoint cursor skips covered journal history and applies only the next sequence', async () => {
  const db = dbFixture()
  const changes = [1, 2, 3, 4, 5].map(sequence => validCloudChange(sequence))
  const references = changes.map(cloudReference)
  const appliedSequences: number[] = []
  try {
    // Model a v2 checkpoint import: the remote origin's durable cursor and
    // sync state already include all changes through sequence four.
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'restored cloud origin', 'cloud')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 4, 'idle')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 4)").run(workspaceId, remoteId)

    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId]),
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes/startPageToken')) return driveResponse({ startPageToken: 'initial-feed-token' })
        if (url.pathname.endsWith('/files')) return driveResponse({ files: references })
        const fileId = url.pathname.split('/').at(-1)
        const index = references.findIndex(item => item.id === fileId)
        if (index < 0) throw new Error('Unexpected cloud file download.')
        return driveResponse(changes[index])
      },
      applyChange: (change) => {
        appliedSequences.push(change.deviceSequence)
        db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = ? WHERE workspace_id = ? AND origin_device_id = ?')
          .run(change.deviceSequence, workspaceId, remoteId)
        db.prepare('UPDATE sync_state SET last_server_sequence = ? WHERE device_id = ?')
          .run(change.deviceSequence, remoteId)
        return { status: 'applied', changeId: change.changeId, lastSequence: change.deviceSequence }
      }
    })

    assert.deepEqual(appliedSequences, [5])
    assert.equal(result.discovered, 5)
    assert.equal(result.applied, 1)
    assert.equal(result.waitingForSequence, 0)
    assert.equal((db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
      .get(workspaceId, remoteId) as { last_applied_sequence: number }).last_applied_sequence, 5)
    assert.equal((db.prepare('SELECT last_server_sequence FROM sync_state WHERE device_id = ?')
      .get(remoteId) as { last_server_sequence: number }).last_server_sequence, 5)
  } finally { db.close() }
})


test('replays multiple registered origins independently from their checkpoint cursors', async () => {
  const db = dbFixture()
  const secondRemoteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const changes = [
    validCloudChange(2, secondRemoteId),
    validCloudChange(3, remoteId),
    validCloudChange(1, remoteId),
    validCloudChange(1, secondRemoteId),
    validCloudChange(2, remoteId)
  ]
  const references = changes.map(cloudReference)
  const applied: string[] = []
  try {
    for (const [origin, baseline] of [[remoteId, 2], [secondRemoteId, 1]] as const) {
      db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'restored cloud origin', 'cloud')").run(origin)
      db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, ?, 'idle')").run(origin, baseline)
      db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, ?)").run(workspaceId, origin, baseline)
    }
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId, secondRemoteId]),
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes/startPageToken')) return driveResponse({ startPageToken: 'initial-feed-token' })
        if (url.pathname.endsWith('/files')) return driveResponse({ files: references })
        const fileId = url.pathname.split('/').at(-1)
        const index = references.findIndex(item => item.id === fileId)
        if (index < 0) throw new Error('Unexpected cloud file download.')
        return driveResponse(changes[index])
      },
      applyChange: (change) => {
        applied.push(change.originDeviceId + ':' + change.deviceSequence)
        db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = ? WHERE workspace_id = ? AND origin_device_id = ?')
          .run(change.deviceSequence, workspaceId, change.originDeviceId)
        db.prepare('UPDATE sync_state SET last_server_sequence = ? WHERE device_id = ?')
          .run(change.deviceSequence, change.originDeviceId)
        return { status: 'applied', changeId: change.changeId, lastSequence: change.deviceSequence }
      }
    })
    assert.deepEqual(applied.sort(), [remoteId + ':3', secondRemoteId + ':2'].sort())
    assert.equal(result.discovered, 5)
    assert.equal(result.applied, 2)
    assert.equal(result.waitingForSequence, 0)
    assert.deepEqual(
      db.prepare('SELECT origin_device_id, last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? ORDER BY origin_device_id')
        .all(workspaceId),
      [
        { origin_device_id: remoteId, last_applied_sequence: 3 },
        { origin_device_id: secondRemoteId, last_applied_sequence: 2 }
      ]
    )
  } finally { db.close() }
})

test('keeps a missing-parent origin pending while continuing to apply another origin', async () => {
  const db = dbFixture()
  const secondRemoteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const changes = [validCloudChange(1, remoteId), validCloudChange(1, secondRemoteId)]
  const references = changes.map(cloudReference)
  const applied: string[] = []
  try {
    for (const origin of [remoteId, secondRemoteId]) {
      db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'restored cloud origin', 'cloud')").run(origin)
      db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(origin)
      db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)").run(workspaceId, origin)
    }
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId, secondRemoteId]),
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes/startPageToken')) return driveResponse({ startPageToken: 'initial-feed-token' })
        if (url.pathname.endsWith('/files')) return driveResponse({ files: references })
        const fileId = url.pathname.split('/').at(-1)
        const index = references.findIndex(item => item.id === fileId)
        if (index < 0) throw new Error('Unexpected cloud file download.')
        return driveResponse(changes[index])
      },
      applyChange: (change) => {
        if (change.originDeviceId === remoteId) {
          throw new SyncDependencyPendingError('Parent transaction has not arrived yet.')
        }
        applied.push(change.originDeviceId + ':' + change.deviceSequence)
        db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = ? WHERE workspace_id = ? AND origin_device_id = ?')
          .run(change.deviceSequence, workspaceId, change.originDeviceId)
        db.prepare('UPDATE sync_state SET last_server_sequence = ? WHERE device_id = ?')
          .run(change.deviceSequence, change.originDeviceId)
        return { status: 'applied', changeId: change.changeId, lastSequence: change.deviceSequence }
      }
    })
    assert.deepEqual(applied, [secondRemoteId + ':1'])
    assert.equal(result.applied, 1)
    assert.equal(result.waitingForSequence, 1)
    assert.equal((db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
      .get(workspaceId, remoteId) as { last_applied_sequence: number }).last_applied_sequence, 0)
    assert.equal((db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
      .get(workspaceId, secondRemoteId) as { last_applied_sequence: number }).last_applied_sequence, 1)
  } finally { db.close() }
})

test('rejects a restored origin whose cursor disagrees with its sync state even when all cloud changes are covered', async () => {
  const db = dbFixture()
  try {
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'restored cloud origin', 'cloud')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 3, 'idle')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 4)").run(workspaceId, remoteId)
    await assert.rejects(receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId]),
      fetcher: async (input) => new URL(String(input)).pathname.endsWith('/changes/startPageToken')
        ? driveResponse({ startPageToken: 'initial-feed-token' })
        : driveResponse({ files: [ref(remoteId, 2)] })
    }), /cursor and synchronization state disagree/)
  } finally { db.close() }
})

test('rejects a restored cursor whose device identity is no longer an account cloud device', async () => {
  const db = dbFixture()
  try {
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'unexpected active device', 'active')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 2, 'idle')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 2)").run(workspaceId, remoteId)
    await assert.rejects(receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId]),
      fetcher: async (input) => new URL(String(input)).pathname.endsWith('/changes/startPageToken')
        ? driveResponse({ startPageToken: 'initial-feed-token' })
        : driveResponse({ files: [ref(remoteId, 1)] })
    }), /missing its cloud-device identity/)
  } finally { db.close() }
})


function saveFeedToken(db: Database.Database, value: string): void {
  db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)')
    .run('google_drive_auto_changes_page_token_' + workspaceId, value)
}

function readFeedToken(db: Database.Database): string | undefined {
  return (db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?')
    .get('google_drive_auto_changes_page_token_' + workspaceId) as { setting_value: string } | undefined)?.setting_value
}

test('uses the durable Drive change feed and applies out-of-order changes across pages before advancing its cursor', async () => {
  const db = dbFixture()
  const changes = [validCloudChange(2), validCloudChange(1)]
  const references = changes.map(cloudReference)
  const applied: number[] = []
  try {
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'cloud source', 'cloud')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)").run(workspaceId, remoteId)
    saveFeedToken(db, 'saved-feed-token')
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId, registeredDeviceIds: new Set([remoteId]),
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes')) {
          if (url.searchParams.get('pageToken') === 'saved-feed-token') {
            return driveResponse({ changes: [{ fileId: references[0].id, removed: false, file: references[0] }], nextPageToken: 'feed-page-two' })
          }
          assert.equal(url.searchParams.get('pageToken'), 'feed-page-two')
          return driveResponse({ changes: [{ fileId: references[1].id, removed: false, file: references[1] }], newStartPageToken: 'advanced-feed-token' })
        }
        assert.notEqual(url.pathname, '/drive/v3/files', 'incremental sync must not rescan the full journal')
        const id = url.pathname.split('/').at(-1)
        const index = references.findIndex(item => item.id === id)
        if (index < 0) throw new Error('Unexpected cloud file download.')
        return driveResponse(changes[index])
      },
      applyChange: (change) => {
        applied.push(change.deviceSequence)
        db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = ? WHERE workspace_id = ? AND origin_device_id = ?')
          .run(change.deviceSequence, workspaceId, remoteId)
        db.prepare('UPDATE sync_state SET last_server_sequence = ? WHERE device_id = ?')
          .run(change.deviceSequence, remoteId)
        return { status: 'applied', changeId: change.changeId, lastSequence: change.deviceSequence }
      }
    })
    assert.deepEqual(applied, [1, 2])
    assert.equal(result.discovered, 2)
    assert.equal(result.applied, 2)
    assert.equal(readFeedToken(db), 'advanced-feed-token')
  } finally { db.close() }
})

test('does not advance the Drive feed cursor when a page contains a sequence gap', async () => {
  const db = dbFixture()
  const change = validCloudChange(2)
  const reference = cloudReference(change)
  try {
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'cloud source', 'cloud')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)").run(workspaceId, remoteId)
    saveFeedToken(db, 'must-not-advance')
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId, registeredDeviceIds: new Set([remoteId]),
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes')) return driveResponse({
          changes: [{ fileId: reference.id, removed: false, file: reference }],
          newStartPageToken: 'unsafe-advanced-token'
        })
        return driveResponse(change)
      },
      applyChange: () => { throw new Error('A sequence gap must not be applied.') }
    })
    assert.equal(result.waitingForSequence, 1)
    assert.equal(readFeedToken(db), 'must-not-advance')
  } finally { db.close() }
})

test('keeps the old Drive feed cursor when downloading a page change fails', async () => {
  const db = dbFixture()
  const change = validCloudChange(1)
  const reference = cloudReference(change)
  try {
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'cloud source', 'cloud')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)").run(workspaceId, remoteId)
    saveFeedToken(db, 'retry-from-here')
    await assert.rejects(receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId, registeredDeviceIds: new Set([remoteId]),
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes')) return driveResponse({
          changes: [{ fileId: reference.id, removed: false, file: reference }],
          newStartPageToken: 'must-not-be-saved'
        })
        throw new Error('simulated interrupted download')
      }
    }), /simulated interrupted download/)
    assert.equal(readFeedToken(db), 'retry-from-here')
  } finally { db.close() }
})

test('recovers an expired Drive feed token with a fresh full journal reconciliation', async () => {
  const db = dbFixture()
  let changeFeedCalls = 0
  try {
    saveFeedToken(db, 'expired-feed-token')
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes')) {
          changeFeedCalls += 1
          return new Response('expired', { status: 410 })
        }
        if (url.pathname.endsWith('/changes/startPageToken')) {
          return driveResponse({ startPageToken: 'fresh-start-token' })
        }
        if (url.pathname.endsWith('/files')) return driveResponse({ files: [] })
        throw new Error('Unexpected request during expired-token recovery.')
      }
    })
    assert.equal(result.discovered, 0)
    assert.equal(changeFeedCalls, 1)
    assert.equal(readFeedToken(db), 'fresh-start-token')
  } finally { db.close() }
})

test('retries safely after an interruption that occurs after a durable partial receive', async () => {
  const db = dbFixture()
  const changes = [validCloudChange(1), validCloudChange(2)]
  const references = changes.map(cloudReference)
  const applied: number[] = []
  let failSecondDownload = true
  try {
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'cloud source', 'cloud')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)").run(workspaceId, remoteId)
    saveFeedToken(db, 'retry-after-partial-apply')

    const fetcher = async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/changes')) {
        assert.equal(url.searchParams.get('pageToken'), 'retry-after-partial-apply')
        return driveResponse({
          changes: references.map(reference => ({
            fileId: reference.id,
            removed: false,
            file: reference
          })),
          newStartPageToken: 'must-only-advance-after-full-receive'
        })
      }
      const fileId = url.pathname.split('/').at(-1)
      const index = references.findIndex(reference => reference.id === fileId)
      if (index < 0) throw new Error('Unexpected cloud file download.')
      if (index === 1 && failSecondDownload) {
        failSecondDownload = false
        throw new Error('simulated disconnect after first change was committed')
      }
      return driveResponse(changes[index])
    }
    function applyChange(change: IncomingSyncChange): { status: 'applied'; changeId: string; lastSequence: number } {
      applied.push(change.deviceSequence)
      db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = ? WHERE workspace_id = ? AND origin_device_id = ?')
        .run(change.deviceSequence, workspaceId, remoteId)
      db.prepare('UPDATE sync_state SET last_server_sequence = ? WHERE device_id = ?')
        .run(change.deviceSequence, remoteId)
      return { status: 'applied', changeId: change.changeId, lastSequence: change.deviceSequence }
    }

    await assert.rejects(receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId]), fetcher, applyChange
    }), /simulated disconnect after first change was committed/)
    assert.deepEqual(applied, [1])
    assert.equal((db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
      .get(workspaceId, remoteId) as { last_applied_sequence: number }).last_applied_sequence, 1)
    assert.equal(readFeedToken(db), 'retry-after-partial-apply')

    const recovered = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId]), fetcher, applyChange
    })
    assert.deepEqual(applied, [1, 2], 'the committed first change must not be applied twice')
    assert.equal(recovered.applied, 1)
    assert.equal(recovered.waitingForSequence, 0)
    assert.equal((db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
      .get(workspaceId, remoteId) as { last_applied_sequence: number }).last_applied_sequence, 2)
    assert.equal(readFeedToken(db), 'must-only-advance-after-full-receive')
  } finally { db.close() }
})


test('persists each Drive feed page before requesting the next page and resumes after interruption', async () => {
  const db = dbFixture()
  const change = validCloudChange(1)
  const reference = cloudReference(change)
  let interruptSecondPage = true
  try {
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'cloud source', 'cloud')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)").run(workspaceId, remoteId)
    saveFeedToken(db, 'durable-start-token')

    const fetcher = async (input: RequestInfo | URL): Promise<Response> => {
      const url = new URL(String(input))
      if (url.pathname.endsWith('/changes')) {
        if (url.searchParams.get('pageToken') === 'durable-start-token') {
          return driveResponse({
            changes: [{ fileId: reference.id, removed: false, file: reference }],
            nextPageToken: 'durable-page-two'
          })
        }
        assert.equal(url.searchParams.get('pageToken'), 'durable-page-two')
        if (interruptSecondPage) {
          interruptSecondPage = false
          throw new Error('simulated disconnect while collecting feed pages')
        }
        return driveResponse({ changes: [], newStartPageToken: 'durable-advanced-token' })
      }
      if (url.pathname.endsWith('/files/' + reference.id)) return driveResponse(change)
      throw new Error('Unexpected request while testing durable feed staging.')
    }

    await assert.rejects(receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId, registeredDeviceIds: new Set([remoteId]), fetcher
    }), /simulated disconnect while collecting feed pages/)

    assert.equal(
      (db.prepare('SELECT next_page_token FROM sync_cloud_receive_feed_windows WHERE workspace_id = ?')
        .get(workspaceId) as { next_page_token: string }).next_page_token,
      'durable-page-two'
    )
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_feed_staging WHERE workspace_id = ?')
        .get(workspaceId) as { count: number }).count,
      1
    )
    assert.equal(readFeedToken(db), 'durable-start-token')

    const recovered = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId, registeredDeviceIds: new Set([remoteId]), fetcher,
      applyChange: (incoming) => {
        db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = ? WHERE workspace_id = ? AND origin_device_id = ?')
          .run(incoming.deviceSequence, workspaceId, remoteId)
        db.prepare('UPDATE sync_state SET last_server_sequence = ? WHERE device_id = ?')
          .run(incoming.deviceSequence, remoteId)
        return { status: 'applied', changeId: incoming.changeId, lastSequence: incoming.deviceSequence }
      }
    })
    assert.equal(recovered.applied, 1)
    assert.equal(readFeedToken(db), 'durable-advanced-token')
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_feed_windows WHERE workspace_id = ?')
        .get(workspaceId) as { count: number }).count,
      0
    )
  } finally {
    db.close()
  }
})


test('drains a staged backlog in bounded batches without advancing the feed cursor early', async () => {
  const db = dbFixture()
  const total = 10_001
  try {
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'cloud source', 'cloud')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)").run(workspaceId, remoteId)
    saveFeedToken(db, 'backlog-start-token')
    db.prepare(`
      INSERT INTO sync_cloud_receive_feed_windows (
        workspace_id, scan_kind, start_page_token, next_page_token, final_page_token, phase
      ) VALUES (?, 'change_feed', 'backlog-start-token', '', 'backlog-advanced-token', 'applying')
    `).run(workspaceId)
    const insert = db.prepare(`
      INSERT INTO sync_cloud_receive_feed_staging (
        workspace_id, file_id, change_id, origin_device_id, device_sequence, content_digest
      ) VALUES (?, ?, ?, ?, ?, ?)
    `)
    const stage = db.transaction(() => {
      for (let sequence = 1; sequence <= total; sequence += 1) {
        const change = validCloudChange(sequence)
        const reference = cloudReference(change)
        const app = reference.appProperties as Record<string, string>
        insert.run(workspaceId, String(reference.id), String(app.changeId), remoteId, sequence, app.digest)
      }
    })
    stage()

    const fetcher = async (input: RequestInfo | URL): Promise<Response> => {
      const fileId = new URL(String(input)).pathname.split('/').at(-1) ?? ''
      const sequence = Number(fileId.split('_').at(-1))
      if (!Number.isSafeInteger(sequence) || sequence < 1 || sequence > total) {
        throw new Error('Unexpected staged backlog download.')
      }
      return driveResponse(validCloudChange(sequence))
    }
    const applyChange = (change: IncomingSyncChange): { status: 'applied'; changeId: string; lastSequence: number } => {
      db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = ? WHERE workspace_id = ? AND origin_device_id = ?')
        .run(change.deviceSequence, workspaceId, remoteId)
      db.prepare('UPDATE sync_state SET last_server_sequence = ? WHERE device_id = ?')
        .run(change.deviceSequence, remoteId)
      return { status: 'applied', changeId: change.changeId, lastSequence: change.deviceSequence }
    }

    const first = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId, registeredDeviceIds: new Set([remoteId]), fetcher, applyChange
    })
    assert.equal(first.applied, 10_000)
    assert.equal(first.pendingCount, 1)
    assert.equal(readFeedToken(db), 'backlog-start-token')
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_feed_staging WHERE workspace_id = ?')
        .get(workspaceId) as { count: number }).count,
      1
    )

    const second = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId, registeredDeviceIds: new Set([remoteId]), fetcher, applyChange
    })
    assert.equal(second.applied, 1)
    assert.equal(second.pendingCount, 0)
    assert.equal(readFeedToken(db), 'backlog-advanced-token')
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_feed_windows WHERE workspace_id = ?')
        .get(workspaceId) as { count: number }).count,
      0
    )
  } finally {
    db.close()
  }
})


test('rotates bounded receive batches so a blocked high-volume origin cannot starve another computer', async () => {
  const db = dbFixture()
  const otherRemoteId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const blockedTotal = 10_000
  try {
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'blocked cloud source', 'cloud')").run(remoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'conflict')").run(remoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)").run(workspaceId, remoteId)

    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'healthy cloud source', 'cloud')").run(otherRemoteId)
    db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(otherRemoteId)
    db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 0)").run(workspaceId, otherRemoteId)

    saveFeedToken(db, 'fairness-start-token')
    db.prepare(`
      INSERT INTO sync_cloud_receive_feed_windows (
        workspace_id, scan_kind, start_page_token, next_page_token, final_page_token, phase
      ) VALUES (?, 'change_feed', 'fairness-start-token', '', 'fairness-next-token', 'applying')
    `).run(workspaceId)

    const insert = db.prepare(`
      INSERT INTO sync_cloud_receive_feed_staging (
        workspace_id, file_id, change_id, origin_device_id, device_sequence, content_digest
      ) VALUES (?, ?, ?, ?, ?, ?)
    `)
    const stage = db.transaction(() => {
      for (let sequence = 1; sequence <= blockedTotal; sequence += 1) {
        const change = validCloudChange(sequence)
        const reference = cloudReference(change)
        const app = reference.appProperties as Record<string, string>
        insert.run(workspaceId, String(reference.id), String(app.changeId), remoteId, sequence, String(app.digest))
      }
      const healthyChange = validCloudChange(1, otherRemoteId)
      const healthyReference = cloudReference(healthyChange)
      const healthyApp = healthyReference.appProperties as Record<string, string>
      insert.run(workspaceId, String(healthyReference.id), String(healthyApp.changeId),
        otherRemoteId, 1, String(healthyApp.digest))
    })
    stage()

    let downloadedHealthy = false
    const fetcher = async (input: RequestInfo | URL): Promise<Response> => {
      const fileId = new URL(String(input)).pathname.split('/').at(-1) ?? ''
      if (fileId.includes(otherRemoteId.slice(-4))) {
        downloadedHealthy = true
        return driveResponse(validCloudChange(1, otherRemoteId))
      }
      throw new Error('The blocked origin must not be downloaded while paused.')
    }

    const first = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId, otherRemoteId]),
      fetcher
    })
    assert.equal(first.conflicts, 1)
    assert.equal(first.applied, 0)
    assert.equal(first.pendingCount, blockedTotal + 1)
    assert.equal(downloadedHealthy, false)
    assert.equal(
      (db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?')
        .get('google_drive_auto_receive_fair_origin_' + workspaceId) as { setting_value: string }).setting_value,
      remoteId
    )

    const second = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      registeredDeviceIds: new Set([remoteId, otherRemoteId]),
      fetcher,
      applyChange: (change) => {
        assert.equal(change.originDeviceId, otherRemoteId)
        db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = ? WHERE workspace_id = ? AND origin_device_id = ?')
          .run(change.deviceSequence, workspaceId, otherRemoteId)
        db.prepare('UPDATE sync_state SET last_server_sequence = ? WHERE device_id = ?')
          .run(change.deviceSequence, otherRemoteId)
        return { status: 'applied', changeId: change.changeId, lastSequence: change.deviceSequence }
      }
    })
    assert.equal(downloadedHealthy, true)
    assert.equal(second.applied, 1)
    assert.equal(second.pendingCount, blockedTotal)
    assert.equal(
      (db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
        .get(workspaceId, otherRemoteId) as { last_applied_sequence: number }).last_applied_sequence,
      1
    )
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_feed_staging WHERE workspace_id = ? AND origin_device_id = ?')
        .get(workspaceId, otherRemoteId) as { count: number }).count,
      0
    )
    assert.equal(readFeedToken(db), 'fairness-start-token')
  } finally {
    db.close()
  }
})


test('marks a paginated initial scan pending even when a full page batch contains no journal records', async () => {
  const db = dbFixture()
  let pageCalls = 0
  try {
    const result = await receiveGoogleDriveAccountCloudChanges({
      db, accessToken: token, workspaceId,
      fetcher: async (input) => {
        const url = new URL(String(input))
        if (url.pathname.endsWith('/changes/startPageToken')) {
          return driveResponse({ startPageToken: 'initial-scan-boundary' })
        }
        if (url.pathname.endsWith('/files')) {
          pageCalls += 1
          return driveResponse({ files: [], nextPageToken: 'initial-page-' + pageCalls })
        }
        throw new Error('Unexpected request during bounded initial scan.')
      }
    })

    assert.equal(pageCalls, 100)
    assert.equal(result.pendingCount, 0, 'there are no staged journal records yet')
    assert.equal(result.feedScanPending, true, 'the scan still has more Drive pages')
    const window = db.prepare(
      'SELECT phase, scan_kind, next_page_token FROM sync_cloud_receive_feed_windows WHERE workspace_id = ?'
    ).get(workspaceId) as { phase: string; scan_kind: string; next_page_token: string }
    assert.equal(window.phase, 'collecting')
    assert.equal(window.scan_kind, 'initial_journal')
    assert.equal(window.next_page_token, 'initial-page-100')
  } finally {
    db.close()
  }
})
