import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import { resolveGoogleDriveSyncConflictKeepLocal } from '../src/main/database/sync-google-drive-conflict-resolution.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const businessDayId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const entityId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const conflictId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const changeId = 'ffffffffffffffffffffffffffffffff'

type FixtureOptions = {
  entityType?: 'transaction' | 'expense' | 'business_day' | 'business_profile'
  operation?: 'UPDATE' | 'DELETE'
  amountPaid?: number
  openingPaidBalance?: number
  paymentEvent?: boolean
  cursor?: number
  stateSequence?: number
  stateStatus?: string
  actorRole?: string
  localVersion?: number
  incomingVersion?: number
  reason?: string
  unit?: number | string
}

function fixture(options: FixtureOptions = {}): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  initializeDatabase(db)
  db.prepare("INSERT INTO app_settings(setting_key, setting_value) VALUES ('sync_device_id', ?)").run(localId)
  runMigrations(db)
  db.prepare(`
    INSERT INTO users(username, password_hash, role, app_role, is_active)
    VALUES ('admin', 'test-hash', 'admin', 'admin', 1)
  `).run()
  db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'cloud source', 'cloud')").run(remoteId)
  db.prepare(`
    INSERT INTO sync_state(device_id, last_server_sequence, sync_status)
    VALUES (?, ?, ?)
  `).run(remoteId, options.stateSequence ?? 1, options.stateStatus ?? 'conflict')
  db.prepare(`
    INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence)
    VALUES (?, ?, ?)
  `).run(workspaceId, remoteId, options.cursor ?? 1)
  db.prepare(`
    INSERT INTO sync_inbox(change_id, origin_device_id, device_sequence, protocol_version, apply_status)
    VALUES (?, ?, 1, 1, 'conflict')
  `).run(changeId, remoteId)

  // Seed the fixture without invoking the normal local-change journal triggers.
  db.prepare('UPDATE sync_apply_context SET active = 1 WHERE id = 1').run()
  db.prepare(`
    INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day, sync_id, version)
    VALUES (2018, 1, 1, ?, 1)
  `).run(businessDayId)

  const entityType = options.entityType ?? 'expense'
  const localVersion = options.localVersion ?? 1
  const incomingVersion = options.incomingVersion ?? 3
  let localPayload: Record<string, unknown>
  let incomingPayload: Record<string, unknown>
  if (entityType === 'transaction') {
    db.prepare(`
      INSERT INTO daily_transactions(
        business_day_id, entry_order, category, unit, price, customer_name,
        amount_paid, opening_paid_balance, sync_id, version
      ) VALUES (1, 1, 'print', ?, 100, 'Customer', ?, ?, ?, ?)
    `).run(options.unit ?? 1, options.amountPaid ?? 0, options.openingPaidBalance ?? 0, entityId, localVersion)
    localPayload = {
      syncId: entityId, version: localVersion, businessDaySyncId: businessDayId,
      entryOrder: 1, category: 'print', unit: options.unit ?? 1, price: 100,
      customerName: 'Customer', amountPaid: options.amountPaid ?? 0,
      openingPaidBalance: options.openingPaidBalance ?? 0
    }
    incomingPayload = { ...localPayload, version: incomingVersion, price: 120 }
    if (options.paymentEvent) {
      db.prepare('INSERT INTO bill_payments(transaction_id, amount, paid_at, sync_id, version) VALUES (1, 10, ?, ?, 1)')
        .run('2026-12-27T00:00:00.000Z', '11111111-1111-4111-8111-111111111111')
    }
  } else if (entityType === 'expense') {
    db.prepare(`
      INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost, sync_id, version)
      VALUES (1, 1, 'Office supplies', 20, ?, ?)
    `).run(entityId, localVersion)
    localPayload = {
      syncId: entityId, version: localVersion, businessDaySyncId: businessDayId,
      entryOrder: 1, usedFor: 'Office supplies', cost: 20
    }
    incomingPayload = { ...localPayload, version: incomingVersion, cost: 35 }
  } else if (entityType === 'business_day') {
    localPayload = {
      syncId: entityId, version: 1, ethiopianYear: 2018,
      ethiopianMonth: 1, ethiopianDay: 1, gregorianDate: null
    }
    incomingPayload = { ...localPayload, version: 3 }
  } else {
    db.prepare('UPDATE business_profile SET sync_id = ?, version = ? WHERE id = 1').run(entityId, localVersion)
    localPayload = {
      syncId: entityId, version: localVersion,
      businessName: 'Brother Hood Movie Center', phone: '', email: '',
      address: '', registrationNumber: ''
    }
    incomingPayload = { ...localPayload, version: incomingVersion, businessName: 'Remote Business Name' }
  }
  db.prepare('UPDATE sync_apply_context SET active = 0 WHERE id = 1').run()

  db.prepare('DELETE FROM sync_queue').run()
  db.prepare(`
    INSERT INTO sync_conflict_records(
      id, origin_device_id, change_id, entity_type, entity_sync_id, operation,
      local_version, incoming_version, local_payload, incoming_payload, reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    conflictId, remoteId, changeId, entityType, entityId,
    options.operation ?? 'UPDATE', localVersion, incomingVersion, JSON.stringify(localPayload), JSON.stringify(incomingPayload), options.reason ?? 'The incoming version does not directly follow the local version.'
  )
  return db
}

test('keeps a simple expense unchanged locally and publishes a corrective next-version journal event', () => {
  const db = fixture()
  try {
    const result = resolveGoogleDriveSyncConflictKeepLocal(db, {
      conflictId, actorUserId: 1, workspaceId
    })
    assert.deepEqual(result, {
      conflictId, policy: 'keep_local', resultingChangeIds: [result.resultingChangeIds[0]],
      resultingEntityVersion: 4
    })
    const entity = db.prepare('SELECT cost, version FROM daily_expenses WHERE sync_id = ?').get(entityId)
    assert.deepEqual(entity, { cost: 20, version: 4 })
    const queued = db.prepare(`
      SELECT operation, entity_version AS entityVersion, device_sequence AS deviceSequence,
        origin_device_id AS originDeviceId, payload
      FROM sync_queue WHERE entity_sync_id = ?
    `).get(entityId) as {
      operation: string; entityVersion: number; deviceSequence: number
      originDeviceId: string; payload: string
    }
    assert.equal(queued.operation, 'UPDATE')
    assert.equal(queued.entityVersion, 4)
    assert.ok(queued.deviceSequence > 0)
    assert.equal(queued.originDeviceId, localId)
    assert.equal(JSON.parse(queued.payload).cost, 20)
    assert.equal(JSON.parse(queued.payload).version, 4)
    assert.equal((db.prepare('SELECT resolution_status FROM sync_conflict_records WHERE id = ?').get(conflictId) as { resolution_status: string }).resolution_status, 'resolved')
    assert.equal((db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?').get(remoteId) as { sync_status: string }).sync_status, 'idle')
    assert.equal((db.prepare('SELECT last_applied_sequence FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?').get(workspaceId, remoteId) as { last_applied_sequence: number }).last_applied_sequence, 1)
    const audit = db.prepare('SELECT actor_user_id, policy, resulting_change_ids_json, decision_digest FROM sync_conflict_resolution_audit WHERE conflict_id = ?').get(conflictId) as {
      actor_user_id: string; policy: string; resulting_change_ids_json: string; decision_digest: string
    }
    assert.equal(audit.actor_user_id, '1')
    assert.equal(audit.policy, 'keep_local')
    assert.deepEqual(JSON.parse(audit.resulting_change_ids_json), result.resultingChangeIds)
    assert.match(audit.decision_digest, /^[a-f0-9]{64}$/)
    const applicationAudit = db.prepare(`
      SELECT action, user_id AS userId, entity FROM audit_logs
      WHERE action = 'resolve-sync-conflict-keep-local'
    `).get()
    assert.deepEqual(applicationAudit, {
      action: 'resolve-sync-conflict-keep-local',
      userId: 1,
      entity: 'sync-conflict'
    })
  } finally {
    db.close()
  }
})

test('keeps an unpaid transaction locally and publishes a corrective version', () => {
  const db = fixture({ entityType: 'transaction' })
  try {
    const result = resolveGoogleDriveSyncConflictKeepLocal(db, {
      conflictId, actorUserId: 1, workspaceId
    })
    assert.equal(result.resultingEntityVersion, 4)
    const row = db.prepare('SELECT price, amount_paid AS amountPaid, version FROM daily_transactions WHERE sync_id = ?')
      .get(entityId)
    assert.deepEqual(row, { price: 100, amountPaid: 0, version: 4 })
  } finally { db.close() }
})

test('refuses transaction conflicts with payment events or paid balances without changing anything', () => {
  for (const options of [
    { entityType: 'transaction' as const, paymentEvent: true },
    { entityType: 'transaction' as const, amountPaid: 10 },
    { entityType: 'transaction' as const, openingPaidBalance: 10 }
  ]) {
    const db = fixture(options)
    try {
      assert.throws(
        () => resolveGoogleDriveSyncConflictKeepLocal(db, { conflictId, actorUserId: 1, workspaceId }),
        /payment history or paid balances/
      )
      assert.equal((db.prepare('SELECT resolution_status FROM sync_conflict_records WHERE id = ?').get(conflictId) as { resolution_status: string }).resolution_status, 'pending')
      assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }).count, 0)
      assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_conflict_resolution_audit').get() as { count: number }).count, 0)
      assert.equal((db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?').get(remoteId) as { sync_status: string }).sync_status, 'conflict')
    } finally { db.close() }
  }
})

test('refuses unsupported operations and structural conflicts', () => {
  for (const options of [
    { operation: 'DELETE' as const },
    { entityType: 'business_day' as const }
  ]) {
    const db = fixture(options)
    try {
      assert.throws(
        () => resolveGoogleDriveSyncConflictKeepLocal(db, { conflictId, actorUserId: 1, workspaceId }),
        /not eligible/
      )
      assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }).count, 0)
    } finally { db.close() }
  }
})

test('refuses if the local record changed since conflict detection', () => {
  const db = fixture()
  try {
    db.prepare('UPDATE daily_expenses SET cost = 21 WHERE sync_id = ?').run(entityId)
    db.prepare('DELETE FROM sync_queue').run()
    assert.throws(
      () => resolveGoogleDriveSyncConflictKeepLocal(db, { conflictId, actorUserId: 1, workspaceId }),
      /changed after this conflict was detected/
    )
    assert.equal((db.prepare('SELECT resolution_status FROM sync_conflict_records WHERE id = ?').get(conflictId) as { resolution_status: string }).resolution_status, 'pending')
  } finally { db.close() }
})

test('refuses stale or inconsistent receive cursors and non-administrator actors', () => {
  for (const options of [
    { cursor: 0 },
    { stateSequence: 2 },
    { stateStatus: 'idle' }
  ]) {
    const db = fixture(options)
    try {
      assert.throws(
        () => resolveGoogleDriveSyncConflictKeepLocal(db, { conflictId, actorUserId: 1, workspaceId }),
        /paused account receive cursor/
      )
    } finally { db.close() }
  }
  const db = fixture()
  try {
    db.prepare("UPDATE users SET app_role = 'cashier' WHERE id = 1").run()
    assert.throws(
      () => resolveGoogleDriveSyncConflictKeepLocal(db, { conflictId, actorUserId: 1, workspaceId }),
      /Only an active administrator/
    )
  } finally { db.close() }
})

test('refuses a stale incoming version that cannot be repaired with one monotonic corrective event', () => {
  const db = fixture({ localVersion: 5, incomingVersion: 3 })
  try {
    assert.throws(
      () => resolveGoogleDriveSyncConflictKeepLocal(db, { conflictId, actorUserId: 1, workspaceId }),
      /incoming version is older than the current local version/
    )
    assert.equal((db.prepare('SELECT version FROM daily_expenses WHERE sync_id = ?').get(entityId) as { version: number }).version, 5)
    assert.equal((db.prepare('SELECT resolution_status FROM sync_conflict_records WHERE id = ?').get(conflictId) as { resolution_status: string }).resolution_status, 'pending')
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('refuses non-version-gap conflicts and records protected by deletion tombstones', () => {
  const reasonDb = fixture({ reason: 'Another transaction already uses this business-day order and category.' })
  try {
    assert.throws(
      () => resolveGoogleDriveSyncConflictKeepLocal(reasonDb, { conflictId, actorUserId: 1, workspaceId }),
      /Only straightforward version-gap conflicts/
    )
    assert.equal((reasonDb.prepare('SELECT resolution_status FROM sync_conflict_records WHERE id = ?').get(conflictId) as { resolution_status: string }).resolution_status, 'pending')
  } finally { reasonDb.close() }

  const tombstoneDb = fixture()
  try {
    tombstoneDb.prepare(`
      INSERT INTO sync_tombstones(entity_type, entity_sync_id, origin_device_id, entity_version)
      VALUES ('expense', ?, ?, 2)
    `).run(entityId, remoteId)
    assert.throws(
      () => resolveGoogleDriveSyncConflictKeepLocal(tombstoneDb, { conflictId, actorUserId: 1, workspaceId }),
      /deletion tombstone/
    )
    assert.equal((tombstoneDb.prepare('SELECT version FROM daily_expenses WHERE sync_id = ?').get(entityId) as { version: number }).version, 1)
  } finally { tombstoneDb.close() }
})


test('rolls back the entity version and conflict state if corrective journal publication fails', () => {
  const db = fixture()
  try {
    db.exec(`
      CREATE TRIGGER test_block_corrective_sync_queue
      BEFORE INSERT ON sync_queue
      BEGIN
        SELECT RAISE(ABORT, 'simulated corrective journal failure');
      END;
    `)
    assert.throws(
      () => resolveGoogleDriveSyncConflictKeepLocal(db, { conflictId, actorUserId: 1, workspaceId }),
      /simulated corrective journal failure/
    )
    assert.equal(
      (db.prepare('SELECT version FROM daily_expenses WHERE sync_id = ?').get(entityId) as { version: number }).version,
      1
    )
    assert.equal(
      (db.prepare('SELECT resolution_status FROM sync_conflict_records WHERE id = ?').get(conflictId) as { resolution_status: string }).resolution_status,
      'pending'
    )
    assert.equal(
      (db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?').get(remoteId) as { sync_status: string }).sync_status,
      'conflict'
    )
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }).count, 0)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_conflict_resolution_audit').get() as { count: number }).count, 0)
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'resolve-sync-conflict-keep-local'").get() as { count: number }).count, 0)
  } finally {
    db.close()
  }
})


test('keeps the local business profile and publishes a corrective version for a version-gap conflict', () => {
  const db = fixture({ entityType: 'business_profile' })
  try {
    const result = resolveGoogleDriveSyncConflictKeepLocal(db, {
      conflictId, actorUserId: 1, workspaceId
    })
    assert.equal(result.resultingEntityVersion, 4)
    const profile = db.prepare(`
      SELECT business_name AS businessName, phone, email, address,
        registration_number AS registrationNumber, version
      FROM business_profile WHERE id = 1
    `).get()
    assert.deepEqual(profile, {
      businessName: 'Brother Hood Movie Center',
      phone: '', email: '', address: '', registrationNumber: '', version: 4
    })
    const queued = db.prepare(`
      SELECT entity_type AS entityType, operation, entity_version AS entityVersion, payload
      FROM sync_queue WHERE entity_sync_id = ?
    `).get(entityId) as { entityType: string; operation: string; entityVersion: number; payload: string }
    assert.equal(queued.entityType, 'business_profile')
    assert.equal(queued.operation, 'UPDATE')
    assert.equal(queued.entityVersion, 4)
    assert.equal(JSON.parse(queued.payload).businessName, 'Brother Hood Movie Center')
    assert.equal((db.prepare('SELECT resolution_status FROM sync_conflict_records WHERE id = ?').get(conflictId) as { resolution_status: string }).resolution_status, 'resolved')
  } finally { db.close() }
})


test('keeps a textual transaction quantity unit during conflict correction', () => {
  const db = fixture({ entityType: 'transaction', unit: 'box' })
  try {
    const result = resolveGoogleDriveSyncConflictKeepLocal(db, { conflictId, actorUserId: 1, workspaceId })
    assert.equal(result.policy, 'keep_local')
    const row = db.prepare('SELECT unit, version FROM daily_transactions WHERE sync_id = ?').get(entityId) as { unit: string; version: number }
    assert.equal(row.unit, 'box')
    assert.equal(row.version, 4)
  } finally { db.close() }
})
