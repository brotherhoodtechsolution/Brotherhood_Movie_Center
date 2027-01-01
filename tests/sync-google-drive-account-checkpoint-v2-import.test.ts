import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import { createAccountCloudCheckpointV2 } from '../src/main/database/sync-google-drive-account-checkpoint-v2.ts'
import { importGoogleDriveAccountCheckpointV2 } from '../src/main/database/sync-google-drive-account-checkpoint-v2-import.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const sourceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const entityTypes = JSON.stringify([
  'bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'
])

function database(): Database.Database {
  const db = new Database(':memory:')
  initializeDatabase(db)
  runMigrations(db)
  return db
}

function sourceDatabase(): Database.Database {
  const db = database()
  const originalId = (db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as { setting_value: string }).setting_value
  db.prepare('UPDATE devices SET id = ?, status = \'active\' WHERE id = ?').run(sourceId, originalId)
  db.prepare('UPDATE sync_state SET device_id = ? WHERE device_id = ?').run(sourceId, originalId)
  db.prepare('UPDATE sync_device_counters SET device_id = ?, next_sequence = 13 WHERE device_id = ?').run(sourceId, originalId)
  db.prepare("UPDATE app_settings SET setting_value = ? WHERE setting_key = 'sync_device_id'").run(sourceId)
  db.prepare("UPDATE business_profile SET business_name = 'Brotherhood Cinema' WHERE id = 1").run()
  db.prepare("INSERT INTO sync_cloud_account_device_registrations(workspace_id, device_id, registration_generation, device_name, protocol_version, supported_entity_types, registered_at, last_seen_at, status) VALUES (?, ?, 1, 'Main', 1, ?, '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z', 'active')").run(workspaceId, sourceId, entityTypes)
  db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Sandbox', 'cloud')").run(remoteId)
  db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 4, 'idle')").run(remoteId)
  db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 4)").run(workspaceId, remoteId)
  db.prepare("INSERT INTO sync_cloud_account_device_registrations(workspace_id, device_id, registration_generation, device_name, protocol_version, supported_entity_types, registered_at, last_seen_at, status) VALUES (?, ?, 1, 'Sandbox', 1, ?, '2026-12-26T00:00:00.000Z', '2026-12-26T00:00:00.000Z', 'active')").run(workspaceId, remoteId, entityTypes)
  db.prepare(`
    INSERT INTO sync_cloud_snapshot_source_baselines(
      workspace_id, origin_device_id, snapshot_id, last_sequence
    ) VALUES (?, ?, ?, 13)
  `).run(workspaceId, sourceId, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')
  const localChanges = db.prepare(`
    SELECT id, origin_device_id, device_sequence
    FROM sync_queue
    WHERE device_id = ? AND origin_device_id = ? AND device_sequence > 13
    ORDER BY device_sequence
  `).all(sourceId, sourceId) as {
    id: string
    origin_device_id: string
    device_sequence: number
  }[]
  const publish = db.prepare(`
    INSERT INTO sync_cloud_publications(
      change_id, origin_device_id, device_sequence, drive_file_id, content_digest
    ) VALUES (?, ?, ?, ?, ?)
  `)
  for (const change of localChanges) {
    publish.run(
      change.id,
      change.origin_device_id,
      change.device_sequence,
      `drive_published_change_${change.device_sequence.toString().padStart(10, '0')}`,
      'a'.repeat(64)
    )
  }
  return db
}

test('imports a v2 checkpoint and all origin baselines atomically', () => {
  const source = sourceDatabase()
  const receiver = database()
  try {
    const checkpoint = createAccountCloudCheckpointV2({
      db: source, workspaceId, createdAt: '2026-12-26T12:00:00.000Z'
    })
    const imported = importGoogleDriveAccountCheckpointV2({
      db: receiver,
      checkpoint,
      workspaceId,
      registryDigest: checkpoint.registryDigest,
      workspaceResetGeneration:0,
      workspaceResetId:null,
      registryOrigins: [
        { deviceId: sourceId, registrationGeneration: 1 },
        { deviceId: remoteId, registrationGeneration: 1 }
      ],
      driveFileId: 'drive_checkpoint_file_0000000000',
      fileSha256: 'a'.repeat(64),
      onImported: () => receiver.prepare(`
        INSERT INTO app_settings(setting_key, setting_value, updated_at)
        VALUES ('google_drive_auto_admin_recovery_required', 'true', CURRENT_TIMESTAMP)
      `).run()
    })
    assert.equal((receiver.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_admin_recovery_required'").get() as { setting_value: string }).setting_value, 'true')
    assert.equal(imported.checkpointId, checkpoint.checkpointId)
    assert.equal(imported.importedOriginCount, 2)
    assert.equal((receiver.prepare('SELECT business_name FROM business_profile WHERE id = 1').get() as { business_name: string }).business_name, 'Brotherhood Cinema')
    assert.deepEqual(
      receiver.prepare('SELECT origin_device_id, last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? ORDER BY origin_device_id')
        .all(workspaceId),
      [
        { origin_device_id: sourceId, last_applied_sequence: 14 },
        { origin_device_id: remoteId, last_applied_sequence: 4 }
      ]
    )
    assert.deepEqual(
      receiver.prepare('SELECT device_id, last_server_sequence, sync_status FROM sync_state WHERE device_id IN (?, ?) ORDER BY device_id')
        .all(sourceId, remoteId),
      [
        { device_id: sourceId, last_server_sequence: 14, sync_status: 'idle' },
        { device_id: remoteId, last_server_sequence: 4, sync_status: 'idle' }
      ]
    )
  } finally {
    source.close()
    receiver.close()
  }
})

test('rejects a checkpoint whose origin vector does not cover the verified registry', () => {
  const source = sourceDatabase()
  const receiver = database()
  try {
    const checkpoint = createAccountCloudCheckpointV2({ db: source, workspaceId })
    assert.throws(() => importGoogleDriveAccountCheckpointV2({
      db: receiver,
      checkpoint,
      workspaceId,
      registryDigest: checkpoint.registryDigest,
      workspaceResetGeneration:0,
      workspaceResetId:null,
      registryOrigins: [{ deviceId: sourceId, registrationGeneration: 1 }],
      driveFileId: 'drive_checkpoint_file_0000000000',
      fileSha256: 'a'.repeat(64)
    }), /does not cover every registered computer/)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_cursors').get() as { count: number }).count, 0)
  } finally {
    source.close()
    receiver.close()
  }
})

test('never overwrites a receiver that already has business data', () => {
  const source = sourceDatabase()
  const receiver = database()
  receiver.prepare("UPDATE business_profile SET business_name = 'Existing Receiver Data' WHERE id = 1").run()
  try {
    const checkpoint = createAccountCloudCheckpointV2({ db: source, workspaceId })
    assert.throws(() => importGoogleDriveAccountCheckpointV2({
      db: receiver,
      checkpoint,
      workspaceId,
      registryDigest: checkpoint.registryDigest,
      workspaceResetGeneration:0,
      workspaceResetId:null,
      registryOrigins: [
        { deviceId: sourceId, registrationGeneration: 1 },
        { deviceId: remoteId, registrationGeneration: 1 }
      ],
      driveFileId: 'drive_checkpoint_file_0000000000',
      fileSha256: 'a'.repeat(64)
    }), /no business history/)
    assert.equal((receiver.prepare('SELECT business_name FROM business_profile WHERE id = 1').get() as { business_name: string }).business_name, 'Existing Receiver Data')
  } finally {
    source.close()
    receiver.close()
  }
})

test('refuses checkpoint import when stale local account registry history already exists', () => {
  const source = sourceDatabase()
  const receiver = database()
  try {
    const checkpoint = createAccountCloudCheckpointV2({
      db: source, workspaceId, createdAt: '2026-12-26T12:00:00.000Z'
    })
    receiver.prepare(`
      INSERT INTO sync_cloud_account_device_registrations(
        workspace_id, device_id, registration_generation, device_name,
        protocol_version, supported_entity_types, registered_at, last_seen_at, status
      ) VALUES (?, ?, 1, 'Stale Main', 1, ?, '2026-12-26T00:00:00.000Z',
        '2026-12-26T00:00:00.000Z', 'active')
    `).run(workspaceId, sourceId, entityTypes)

    assert.throws(() => importGoogleDriveAccountCheckpointV2({
      db: receiver,
      checkpoint,
      workspaceId,
      registryDigest: checkpoint.registryDigest,
      workspaceResetGeneration:0,
      workspaceResetId:null,
      registryOrigins: [
        { deviceId: sourceId, registrationGeneration: 1 },
        { deviceId: remoteId, registrationGeneration: 1 }
      ],
      driveFileId: 'drive_checkpoint_file_0000000000',
      fileSha256: 'a'.repeat(64)
    }), /no business history/)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM business_days').get() as { count: number }).count, 0)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_cloud_snapshot_imports').get() as { count: number }).count, 0)
  } finally {
    source.close()
    receiver.close()
  }
})


test('refuses account checkpoint import when legacy peer device history remains on an otherwise empty receiver', () => {
  const source = sourceDatabase()
  const receiver = database()
  try {
    const checkpoint = createAccountCloudCheckpointV2({
      db: source, workspaceId, createdAt: '2026-12-26T12:00:00.000Z'
    })
    const localId = (receiver.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string }).setting_value
    const legacyPeerId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    receiver.prepare(
      "INSERT INTO devices(id, device_name, status) VALUES (?, 'Old paired computer', 'revoked')"
    ).run(legacyPeerId)

    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM business_days').get() as { count: number }).count, 0)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_peer_delivery_state').get() as { count: number }).count, 1)
    assert.throws(() => importGoogleDriveAccountCheckpointV2({
      db: receiver,
      checkpoint,
      workspaceId,
      registryDigest: checkpoint.registryDigest,
      workspaceResetGeneration:0,
      workspaceResetId:null,
      registryOrigins: [
        { deviceId: sourceId, registrationGeneration: 1 },
        { deviceId: remoteId, registrationGeneration: 1 }
      ],
      driveFileId: 'drive_checkpoint_file_0000000000',
      fileSha256: 'a'.repeat(64)
    }), /previous device-pairing or synchronization history/)
    assert.equal((receiver.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get('sync_device_id') as { setting_value: string }).setting_value, localId)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM business_days').get() as { count: number }).count, 0)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_cloud_snapshot_imports').get() as { count: number }).count, 0)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM devices WHERE id = ?').get(legacyPeerId) as { count: number }).count, 1)
  } finally {
    source.close()
    receiver.close()
  }
})

test('refuses account checkpoint import when the local device or sync state is no longer pristine', () => {
  const source = sourceDatabase()
  try {
    const checkpoint = createAccountCloudCheckpointV2({
      db: source, workspaceId, createdAt: '2026-12-26T12:00:00.000Z'
    })
    const mutations: Array<{
      name: string
      apply: (receiver: Database.Database, localId: string) => void
    }> = [
      {
        name: 'local device is not active',
        apply: (receiver, localId) => {
          receiver.prepare("UPDATE devices SET status = 'revoked' WHERE id = ?").run(localId)
        }
      },
      {
        name: 'local sync state has a nonzero sequence',
        apply: (receiver, localId) => {
          receiver.prepare('UPDATE sync_state SET last_server_sequence = 1 WHERE device_id = ?').run(localId)
        }
      },
      {
        name: 'local sync state has a previous sync timestamp',
        apply: (receiver, localId) => {
          receiver.prepare("UPDATE sync_state SET last_sync_at = '2026-12-26T12:00:00.000Z' WHERE device_id = ?").run(localId)
        }
      },
      {
        name: 'local sync state is not idle',
        apply: (receiver, localId) => {
          receiver.prepare("UPDATE sync_state SET sync_status = 'recovery_required' WHERE device_id = ?").run(localId)
        }
      },
      {
        name: 'an extra local sync state row exists',
        apply: (receiver) => {
          receiver.prepare("INSERT INTO sync_state(device_id) VALUES ('dddddddd-dddd-4ddd-8ddd-dddddddddddd')").run()
        }
      }
    ]

    for (const mutation of mutations) {
      const receiver = database()
      try {
        const localId = (receiver.prepare(
          "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
        ).get() as { setting_value: string }).setting_value
        mutation.apply(receiver, localId)
        assert.throws(() => importGoogleDriveAccountCheckpointV2({
          db: receiver,
          checkpoint,
          workspaceId,
          registryDigest: checkpoint.registryDigest,
      workspaceResetGeneration:0,
      workspaceResetId:null,
          registryOrigins: [
            { deviceId: sourceId, registrationGeneration: 1 },
            { deviceId: remoteId, registrationGeneration: 1 }
          ],
          driveFileId: 'drive_checkpoint_file_0000000000',
          fileSha256: 'a'.repeat(64)
        }), /previous device-pairing or synchronization history|unresolved recovery or review state/, mutation.name)
        assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM business_days').get() as { count: number }).count, 0)
        assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_cloud_snapshot_imports').get() as { count: number }).count, 0)
      } finally {
        receiver.close()
      }
    }
  } finally {
    source.close()
  }
})

test('refuses checkpoint import when interrupted cloud feed staging already exists', () => {
  const source = sourceDatabase()
  const receiver = database()
  try {
    const checkpoint = createAccountCloudCheckpointV2({
      db: source, workspaceId, createdAt: '2026-12-26T12:00:00.000Z'
    })
    receiver.prepare(`
      INSERT INTO sync_cloud_receive_feed_windows(
        workspace_id, scan_kind, start_page_token, next_page_token, phase
      ) VALUES (?, 'change_feed', 'start-token', 'next-token', 'collecting')
    `).run(workspaceId)
    receiver.prepare(`
      INSERT INTO sync_cloud_receive_feed_staging(
        workspace_id, file_id, change_id, origin_device_id, device_sequence, content_digest
      ) VALUES (?, 'drive_staged_file', ?, ?, 1, ?)
    `).run(workspaceId, 'c'.repeat(32), sourceId, 'd'.repeat(64))

    assert.throws(() => importGoogleDriveAccountCheckpointV2({
      db: receiver,
      checkpoint,
      workspaceId,
      registryDigest: checkpoint.registryDigest,
      workspaceResetGeneration:0,
      workspaceResetId:null,
      registryOrigins: [
        { deviceId: sourceId, registrationGeneration: 1 },
        { deviceId: remoteId, registrationGeneration: 1 }
      ],
      driveFileId: 'drive_checkpoint_file_0000000000',
      fileSha256: 'a'.repeat(64)
    }), /no business history/)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM business_days').get() as { count: number }).count, 0)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_feed_staging').get() as { count: number }).count, 1)
  } finally {
    source.close()
    receiver.close()
  }
})

test('rolls back the imported checkpoint when the atomic recovery marker cannot be written', () => {
  const source = sourceDatabase()
  const receiver = database()
  try {
    const checkpoint = createAccountCloudCheckpointV2({
      db: source, workspaceId, createdAt: '2026-12-26T12:00:00.000Z'
    })
    assert.throws(() => importGoogleDriveAccountCheckpointV2({
      db: receiver,
      checkpoint,
      workspaceId,
      registryDigest: checkpoint.registryDigest,
      workspaceResetGeneration:0,
      workspaceResetId:null,
      registryOrigins: [
        { deviceId: sourceId, registrationGeneration: 1 },
        { deviceId: remoteId, registrationGeneration: 1 }
      ],
      driveFileId: 'drive_checkpoint_file_0000000000',
      fileSha256: 'a'.repeat(64),
      onImported: () => {
        receiver.prepare(`
          INSERT INTO app_settings(setting_key, setting_value, updated_at)
          VALUES ('google_drive_auto_admin_recovery_required', 'true', CURRENT_TIMESTAMP)
        `).run()
        throw new Error('Simulated recovery marker failure')
      }
    }), /Simulated recovery marker failure/)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM business_days').get() as { count: number }).count, 0)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_cloud_snapshot_imports').get() as { count: number }).count, 0)
    assert.equal((receiver.prepare("SELECT COUNT(*) AS count FROM app_settings WHERE setting_key = 'google_drive_auto_admin_recovery_required'").get() as { count: number }).count, 0)
    assert.equal((receiver.prepare('SELECT active FROM sync_apply_context WHERE id = 1').get() as { active: number }).active, 0)
  } finally {
    source.close()
    receiver.close()
  }
})

test('rejects a pre-reset checkpoint when the verified workspace generation has advanced', () => {
  const source = sourceDatabase()
  const receiver = database()
  try {
    const checkpoint = createAccountCloudCheckpointV2({ db: source, workspaceId })
    assert.throws(() => importGoogleDriveAccountCheckpointV2({
      db: receiver, checkpoint, workspaceId, registryDigest: checkpoint.registryDigest,
      workspaceResetGeneration: 1, workspaceResetId: '44444444-4444-4444-8444-444444444444',
      registryOrigins: [
        { deviceId: sourceId, registrationGeneration: 1 },
        { deviceId: remoteId, registrationGeneration: 1 }
      ],
      driveFileId: 'drive_checkpoint_file_0000000000', fileSha256: 'a'.repeat(64)
    }), /does not match the verified workspace/)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM business_days').get() as { count: number }).count, 0)
  } finally { source.close(); receiver.close() }
})
