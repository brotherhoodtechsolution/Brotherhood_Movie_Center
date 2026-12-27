import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import { countPendingGoogleDriveSyncConflicts, listPendingGoogleDriveSyncConflicts } from '../src/main/database/sync-google-drive-conflict-summary.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const businessDayId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const entityId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const conflictId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const changeId = 'ffffffffffffffffffffffffffffffff'

function fixture(options: { entityType?: 'expense' | 'transaction'; paid?: boolean; unit?: number | string } = {}): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  initializeDatabase(db)
  runMigrations(db)
  db.prepare("INSERT OR REPLACE INTO app_settings(setting_key, setting_value) VALUES ('sync_device_id', ?), ('google_drive_auto_workspace_id', ?)")
    .run(localId, workspaceId)
  db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'cloud source', 'cloud')").run(remoteId)
  db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 1, 'conflict')").run(remoteId)
  db.prepare("INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence) VALUES (?, ?, 1)")
    .run(workspaceId, remoteId)
  db.prepare("INSERT INTO sync_inbox(change_id, origin_device_id, device_sequence, protocol_version, apply_status) VALUES (?, ?, 1, 1, 'conflict')")
    .run(changeId, remoteId)

  db.prepare('UPDATE sync_apply_context SET active = 1 WHERE id = 1').run()
  db.prepare(`
    INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day, sync_id, version)
    VALUES (2018, 1, 1, ?, 1)
  `).run(businessDayId)

  const entityType = options.entityType ?? 'expense'
  let localPayload: Record<string, unknown>
  let incomingPayload: Record<string, unknown>
  if (entityType === 'transaction') {
    db.prepare(`
      INSERT INTO daily_transactions(
        business_day_id, entry_order, category, unit, price, customer_name,
        amount_paid, opening_paid_balance, sync_id, version
      ) VALUES (1, 1, 'print', ?, 100, 'Customer', ?, 0, ?, 1)
    `).run(options.unit ?? 1, options.paid ? 10 : 0, entityId)
    localPayload = {
      syncId: entityId, version: 1, businessDaySyncId: businessDayId,
      entryOrder: 1, category: 'print', unit: options.unit ?? 1, price: 100,
      customerName: 'Customer', amountPaid: options.paid ? 10 : 0,
      openingPaidBalance: 0
    }
    incomingPayload = { ...localPayload, version: 3, price: 120 }
    if (options.paid) {
      db.prepare('INSERT INTO bill_payments(transaction_id, amount, paid_at, sync_id, version) VALUES (1, 10, ?, ?, 1)')
        .run('2026-12-27T00:00:00.000Z', '11111111-1111-4111-8111-111111111111')
    }
  } else {
    db.prepare(`
      INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost, sync_id, version)
      VALUES (1, 1, 'Office supplies', 20, ?, 1)
    `).run(entityId)
    localPayload = {
      syncId: entityId, version: 1, businessDaySyncId: businessDayId,
      entryOrder: 1, usedFor: 'Office supplies', cost: 20
    }
    incomingPayload = { ...localPayload, version: 3, cost: 35 }
  }
  db.prepare('UPDATE sync_apply_context SET active = 0 WHERE id = 1').run()
  db.prepare('DELETE FROM sync_queue').run()
  db.prepare(`
    INSERT INTO sync_conflict_records(
      id, origin_device_id, change_id, entity_type, entity_sync_id, operation,
      local_version, incoming_version, local_payload, incoming_payload, reason
    ) VALUES (?, ?, ?, ?, ?, 'UPDATE', 1, 3, ?, ?, ?)
  `).run(
    conflictId, remoteId, changeId, entityType, entityId,
    JSON.stringify(localPayload), JSON.stringify(incomingPayload),
    'The incoming version does not directly follow the local version.'
  )
  return db
}

test('lists pending cloud sync conflicts without exposing business payloads', () => {
  const db = new Database(':memory:')
  try {
    initializeDatabase(db)
    runMigrations(db)
    db.prepare(`
      INSERT INTO sync_conflict_records(
        id, origin_device_id, change_id, entity_type, entity_sync_id, operation,
        local_version, incoming_version, local_payload, incoming_payload, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'cccccccccccccccccccccccccccccccc',
      'transaction',
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      'UPDATE',
      3,
      5,
      JSON.stringify({ customerName: 'local customer' }),
      JSON.stringify({ customerName: 'remote customer' }),
      'The incoming version does not directly follow the local version.'
    )
    db.prepare('UPDATE sync_conflict_records SET resolution_status = \'resolved\' WHERE id = ?')
      .run('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
    db.prepare(`
      INSERT INTO sync_conflict_records(
        id, origin_device_id, change_id, entity_type, entity_sync_id, operation,
        local_version, incoming_version, local_payload, incoming_payload, reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'ffffffffffffffffffffffffffffffff',
      'business_day',
      '11111111-1111-4111-8111-111111111111',
      'DELETE',
      null,
      2,
      null,
      JSON.stringify({ deletedAt: '2026-12-26T10:00:00.000Z' }),
      'A business day still has financial records.'
    )

    const conflicts = listPendingGoogleDriveSyncConflicts(db)
    assert.equal(conflicts.length, 1)
    assert.equal(countPendingGoogleDriveSyncConflicts(db), 1)
    assert.deepEqual(conflicts[0], {
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      entityType: 'business_day',
      operation: 'DELETE',
      localVersion: null,
      incomingVersion: 2,
      reason: 'A business day still has financial records.',
      detectedAt: conflicts[0].detectedAt,
      keepLocalAvailable: false
    })
    assert.equal('localPayload' in conflicts[0], false)
    assert.equal('incomingPayload' in conflicts[0], false)
    assert.throws(() => listPendingGoogleDriveSyncConflicts(db, 0), /between 1 and 100/)
  } finally {
    db.close()
  }
})

test('offers keep-local only for a current, eligible unpaid conflict', () => {
  const db = fixture()
  try {
    const conflict = listPendingGoogleDriveSyncConflicts(db)[0]
    assert.equal(conflict.keepLocalAvailable, true)
    assert.equal('localPayload' in conflict, false)
    assert.equal('incomingPayload' in conflict, false)
  } finally {
    db.close()
  }
})

test('does not offer keep-local for a transaction with payment history or a paid balance', () => {
  const db = fixture({ entityType: 'transaction', paid: true })
  try {
    assert.equal(listPendingGoogleDriveSyncConflicts(db)[0].keepLocalAvailable, false)
  } finally {
    db.close()
  }
})

test('does not offer keep-local when the receive cursor or local snapshot is stale', () => {
  const cursorDb = fixture()
  try {
    cursorDb.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = 0 WHERE workspace_id = ? AND origin_device_id = ?')
      .run(workspaceId, remoteId)
    assert.equal(listPendingGoogleDriveSyncConflicts(cursorDb)[0].keepLocalAvailable, false)
  } finally {
    cursorDb.close()
  }
  const changedDb = fixture()
  try {
    changedDb.prepare('UPDATE daily_expenses SET cost = 21 WHERE sync_id = ?').run(entityId)
    assert.equal(listPendingGoogleDriveSyncConflicts(changedDb)[0].keepLocalAvailable, false)
  } finally {
    changedDb.close()
  }
})


test('offers keep-local for a textual transaction quantity unit', () => {
  const db = fixture({ entityType: 'transaction', unit: 'box' })
  try { assert.equal(listPendingGoogleDriveSyncConflicts(db)[0].keepLocalAvailable, true) }
  finally { db.close() }
})
