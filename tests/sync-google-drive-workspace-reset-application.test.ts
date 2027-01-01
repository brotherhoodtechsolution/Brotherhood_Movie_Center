import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import { signGoogleDriveWorkspaceResetRecord, createGoogleDriveWorkspaceResetRegistryDigest } from '../src/main/database/sync-google-drive-workspace-reset-signature.ts'
import { signGoogleDriveWorkspaceResetAcknowledgement } from '../src/main/database/sync-google-drive-workspace-reset-acknowledgement-signature.ts'
import { markLocalGoogleDriveWorkspaceResetPending, readLocalGoogleDriveWorkspaceResetState, readLocalGoogleDriveWorkspaceResetPending } from '../src/main/database/sync-google-drive-workspace-reset-local-state.ts'
import { applyGoogleDriveWorkspaceResetLocally } from '../src/main/database/sync-google-drive-workspace-reset-application.ts'
import type { GoogleDriveWorkspaceResetRecord } from '../src/main/database/sync-google-drive-workspace-reset-generation.ts'
import type { GoogleDriveWorkspaceResetAcknowledgement } from '../src/main/database/sync-google-drive-workspace-reset-acknowledgement.ts'

const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const workspaceId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const resetId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function setup(): {
  db: Database.Database
  reset: GoogleDriveWorkspaceResetRecord
  acknowledgements: GoogleDriveWorkspaceResetAcknowledgement[]
} {
  const db = new Database(':memory:')
  initializeDatabase(db)
  runMigrations(db)
  const devices = [localId, remoteId]
  const privateKeys = new Map<string, ReturnType<typeof generateKeyPairSync>['privateKey']>()
  const publicKeys = new Map<string, Buffer>()
  for (const deviceId of devices) {
    const pair = generateKeyPairSync('ed25519')
    privateKeys.set(deviceId, pair.privateKey)
    publicKeys.set(deviceId, pair.publicKey.export({ type: 'spki', format: 'der' }) as Buffer)
  }
  db.prepare('DELETE FROM devices').run()
  db.prepare('DELETE FROM sync_state').run()
  db.prepare('DELETE FROM sync_device_counters').run()
  db.prepare("UPDATE app_settings SET setting_value = ? WHERE setting_key = 'sync_device_id'").run(localId)
  db.prepare('INSERT INTO devices(id, device_name, status) VALUES (?, ?, ?)').run(localId, localId, 'active')
  db.prepare('INSERT INTO devices(id, device_name, status) VALUES (?, ?, ?)').run(remoteId, remoteId, 'active')
  for (const deviceId of devices) {
    const publicKey = publicKeys.get(deviceId)!
    db.prepare(`
      INSERT INTO device_credentials(
        credential_id, device_id, algorithm, public_key_der_base64,
        key_fingerprint_sha256, status, activated_at
      ) VALUES (?, ?, 'Ed25519', ?, ?, 'active', CURRENT_TIMESTAMP)
    `).run(randomUUID(), deviceId, publicKey.toString('base64'), createHash('sha256').update(publicKey).digest('hex'))
  }
  db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(localId)
  db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 9, 'idle')").run(remoteId)
  db.prepare('INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, ?)').run(workspaceId, remoteId, 9)
  db.prepare('INSERT INTO sync_device_counters(device_id, next_sequence) VALUES (?, 5)').run(localId)
  const dayId = Number(db.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day, gregorian_date) VALUES (2019, 1, 1, ?)').run('2026-09-11').lastInsertRowid)
  const transactionId = Number(db.prepare(`
    INSERT INTO daily_transactions(business_day_id, entry_order, category, unit, price, customer_name, amount_paid)
    VALUES (?, 1, 'series_movies', 1, 10, 'Reset test customer', 5)
  `).run(dayId).lastInsertRowid)
  db.prepare('INSERT INTO bill_payments(transaction_id, amount, paid_at) VALUES (?, ?, ?)').run(transactionId, 5, '2027-01-01T12:02:00.000Z')
  db.prepare('UPDATE sync_device_counters SET next_sequence = 8 WHERE device_id = ?').run(localId)
  const reset = signGoogleDriveWorkspaceResetRecord({
    protocolVersion: 1, workspaceId, resetId, generation: 1, previousGeneration: 0,
    registryDigest: createGoogleDriveWorkspaceResetRegistryDigest(devices),
    initiatorDeviceId: localId, requiredDeviceIds: devices,
    createdAt: '2027-01-01T12:00:00.000Z'
  }, privateKeys.get(localId)!)
  markLocalGoogleDriveWorkspaceResetPending(db, { resetId, generation: 1 })
  const acknowledgements = devices.map((deviceId, index) => signGoogleDriveWorkspaceResetAcknowledgement({
    protocolVersion: 1, workspaceId, resetId, generation: 1,
    finalSequence: index === 0 ? 8 : 9, deviceId,
    createdAt: '2027-01-01T12:01:00.000Z'
  }, privateKeys.get(deviceId)!))
  return { db, reset, acknowledgements }
}

test('applies a fully signed reset atomically and advances every origin cursor', () => {
  const { db, reset, acknowledgements } = setup()
  try {
    const result = applyGoogleDriveWorkspaceResetLocally({
      db, reset, acknowledgements, activeDeviceIds: [localId, remoteId]
    })
    assert.deepEqual(result, { status: 'applied', generation: 1, resetId })
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM business_days').get() as {count:number}).count, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM daily_transactions').get() as {count:number}).count, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM bill_payments').get() as {count:number}).count, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as {count:number}).count, 0)
    assert.equal((db.prepare('SELECT active FROM sync_workspace_reset_context WHERE id=1').get() as {active:number}).active, 0)
    assert.deepEqual(readLocalGoogleDriveWorkspaceResetState(db, workspaceId), { generation: 1, resetId })
    assert.deepEqual(readLocalGoogleDriveWorkspaceResetPending(db), { resetId, generation: 1 })
    assert.deepEqual(db.prepare('SELECT origin_device_id, last_applied_sequence FROM sync_cloud_receive_cursors ORDER BY origin_device_id').all(), [
      { origin_device_id: localId, last_applied_sequence: 8 },
      { origin_device_id: remoteId, last_applied_sequence: 9 }
    ])
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_snapshot_source_baselines').get() as {count:number}).count, 2)
    assert.deepEqual(applyGoogleDriveWorkspaceResetLocally({
      db, reset, acknowledgements, activeDeviceIds: [localId, remoteId]
    }), { status: 'already-applied', generation: 1, resetId })
    assert.throws(() => applyGoogleDriveWorkspaceResetLocally({
      db, reset: { ...reset, signature: 'z'.repeat(86) }, acknowledgements,
      activeDeviceIds: [localId, remoteId]
    }), /reset record signature is invalid/)
  } finally {
    db.close()
  }
})

test('refuses an incomplete acknowledgement set without deleting business records', () => {
  const { db, reset, acknowledgements } = setup()
  try {
    assert.throws(() => applyGoogleDriveWorkspaceResetLocally({
      db, reset, acknowledgements: acknowledgements.slice(0, 1), activeDeviceIds: [localId, remoteId]
    }), /Every registered computer must sign its final sequence/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM business_days').get() as {count:number}).count, 1)
    assert.equal(readLocalGoogleDriveWorkspaceResetState(db, workspaceId).generation, 0)
  } finally {
    db.close()
  }
})

test('refuses to reset while a signed peer final sequence has not been received', () => {
  const { db, reset, acknowledgements } = setup()
  try {
    db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = 8 WHERE workspace_id = ? AND origin_device_id = ?').run(workspaceId, remoteId)
    db.prepare('UPDATE sync_state SET last_server_sequence = 8 WHERE device_id = ?').run(remoteId)
    assert.throws(() => applyGoogleDriveWorkspaceResetLocally({
      db, reset, acknowledgements, activeDeviceIds: [localId, remoteId]
    }), /has not applied every peer journal event/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM business_days').get() as {count:number}).count, 1)
    assert.equal(readLocalGoogleDriveWorkspaceResetState(db, workspaceId).generation, 0)
  } finally {
    db.close()
  }
})

test('refuses to reset when a frozen computer is missing from the active registry', () => {
  const { db, reset, acknowledgements } = setup()
  try {
    assert.throws(() => applyGoogleDriveWorkspaceResetLocally({
      db, reset, acknowledgements,
      activeDeviceIds: [localId]
    }), /membership does not match/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM business_days').get() as {count:number}).count, 1)
    assert.equal(readLocalGoogleDriveWorkspaceResetState(db, workspaceId).generation, 0)
  } finally {
    db.close()
  }
})

test('refuses to reset when a new computer joins after the frozen membership was signed', () => {
  const { db, reset, acknowledgements } = setup()
  try {
    assert.throws(() => applyGoogleDriveWorkspaceResetLocally({
      db, reset, acknowledgements,
      activeDeviceIds: [localId, remoteId, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee']
    }), /membership does not match/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM business_days').get() as {count:number}).count, 1)
    assert.equal(readLocalGoogleDriveWorkspaceResetState(db, workspaceId).generation, 0)
    assert.deepEqual(readLocalGoogleDriveWorkspaceResetPending(db), { resetId, generation: 1 })
  } finally {
    db.close()
  }
})

test('rolls back the entire reset if any business-table deletion fails', () => {
  const { db, reset, acknowledgements } = setup()
  try {
    db.exec(`
      CREATE TRIGGER fail_reset_transaction_delete
      BEFORE DELETE ON daily_transactions
      BEGIN
        SELECT RAISE(ABORT, 'simulated storage failure');
      END;
    `)
    assert.throws(() => applyGoogleDriveWorkspaceResetLocally({
      db, reset, acknowledgements, activeDeviceIds: [localId, remoteId]
    }), /simulated storage failure/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM business_days').get() as {count:number}).count, 1)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM daily_transactions').get() as {count:number}).count, 1)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM bill_payments').get() as {count:number}).count, 1)
    assert.equal(readLocalGoogleDriveWorkspaceResetState(db, workspaceId).generation, 0)
    assert.deepEqual(readLocalGoogleDriveWorkspaceResetPending(db), { resetId, generation: 1 })
    assert.equal((db.prepare('SELECT active FROM sync_workspace_reset_context WHERE id=1').get() as {active:number}).active, 0)
    assert.equal((db.prepare('SELECT active FROM sync_apply_context WHERE id=1').get() as {active:number}).active, 0)
  } finally {
    db.close()
  }
})
