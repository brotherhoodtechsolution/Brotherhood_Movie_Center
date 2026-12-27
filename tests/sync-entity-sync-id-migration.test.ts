import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import { rfc4122EntitySyncIdsMigration } from '../src/main/database/migrations/031_rfc4122_entity_sync_ids.ts'

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

test('migration creates RFC 4122 v4 entity IDs and preserves the transaction sync payload', () => {
  const db = new Database(':memory:')
  try {
    db.pragma('foreign_keys = ON')
    initializeDatabase(db)
    runMigrations(db)

    rfc4122EntitySyncIdsMigration.up(db)

    const businessDayInsert = db.prepare(`
      INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day, gregorian_date)
      VALUES (2019, 4, 1, '2026-12-28')
    `).run()
    const businessDayId = Number(businessDayInsert.lastInsertRowid)

    const transactionInsert = db.prepare(`
      INSERT INTO daily_transactions(
        business_day_id, entry_order, category, unit, price,
        customer_name, amount_paid, opening_paid_balance
      ) VALUES (?, 1, 'series_movies', 1, 100, 'Sync test', 25, 10)
    `).run(businessDayId)

    db.prepare(`
      INSERT INTO daily_transactions(
        business_day_id, entry_order, category, unit, price,
        customer_name, amount_paid, opening_paid_balance
      ) VALUES (?, 2, 'series_movies', 1, 80, '', 0, 0)
    `).run(businessDayId)

    db.prepare(`
      INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost)
      VALUES (?, 1, 'Sync test expense', 15)
    `).run(businessDayId)

    const transactionId = Number(transactionInsert.lastInsertRowid)
    db.prepare('INSERT INTO bill_payments(transaction_id, amount) VALUES (?, ?)').run(transactionId, 5)

    const rows = db.prepare(`
      SELECT entity_type, entity_sync_id, payload
      FROM sync_queue
      WHERE sync_status = 'pending'
      ORDER BY rowid
    `).all() as { entity_type: string; entity_sync_id: string; payload: string }[]

    assert.deepEqual(rows.map((row) => row.entity_type), [
      'business_day',
      'transaction',
      'transaction',
      'transaction',
      'expense',
      'bill_payment'
    ])

    for (const row of rows) {
      assert.match(row.entity_sync_id, uuidV4, `${row.entity_type} must use a v4 UUID`)
      assert.equal(JSON.parse(row.payload).syncId, row.entity_sync_id)
    }

    const transactionPayload = JSON.parse(rows.find((row) => row.entity_type === 'transaction')!.payload)
    assert.equal(transactionPayload.openingPaidBalance, 10)

    const legacyPaidPayload = JSON.parse(rows.filter((row) => row.entity_type === 'transaction')[1].payload)
    assert.equal(legacyPaidPayload.amountPaid, 80)
    assert.equal(legacyPaidPayload.openingPaidBalance, 80)

    const queuedBeforeRemoteApply = Number(
      db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get()?.count
    )
    db.prepare('UPDATE sync_apply_context SET active = 1 WHERE id = 1').run()
    try {
      db.prepare(`
        INSERT INTO business_days(
          ethiopian_year, ethiopian_month, ethiopian_day, gregorian_date, sync_id
        ) VALUES (2020, 1, 1, '2027-09-11', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa')
      `).run()
    } finally {
      db.prepare('UPDATE sync_apply_context SET active = 0 WHERE id = 1').run()
    }
    const queuedAfterRemoteApply = Number(
      db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get()?.count
    )
    assert.equal(queuedAfterRemoteApply, queuedBeforeRemoteApply)
  } finally {
    db.close()
  }
})
