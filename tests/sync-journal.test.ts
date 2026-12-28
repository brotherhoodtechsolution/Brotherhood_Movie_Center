import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { syncFoundationMigration } from '../src/main/database/migrations/001_sync_foundation.ts'
import { unpaidBillsMigration } from '../src/main/database/migrations/002_unpaid_bills.ts'
import { userRolesMigration } from '../src/main/database/migrations/003_user_roles.ts'
import { localSyncJournalMigration } from '../src/main/database/migrations/004_local_sync_journal.ts'
import { immutableBillPaymentsMigration } from '../src/main/database/migrations/005_immutable_bill_payments.ts'
import { durableSyncTombstonesMigration } from '../src/main/database/migrations/006_durable_sync_tombstones.ts'
import { syncApplyContextMigration } from '../src/main/database/migrations/007_sync_apply_context.ts'
import { genericSyncConflictsMigration } from '../src/main/database/migrations/008_generic_sync_conflicts.ts'
import { syncInboxFingerprintMigration } from '../src/main/database/migrations/009_sync_inbox_fingerprint.ts'
import { openingPaidBalanceMigration } from '../src/main/database/migrations/010_opening_paid_balance.ts'
import { syncBootstrapManifestMigration } from '../src/main/database/migrations/011_sync_bootstrap_manifest.ts'
import { deviceCredentialsMigration } from '../src/main/database/migrations/012_device_credentials.ts'
import { manualOrdersMigration } from '../src/main/database/migrations/013_manual_orders.ts'
import { syncPeerDeliveryMigration } from '../src/main/database/migrations/015_sync_peer_delivery.ts'
import { syncBootstrapReviewLedgerMigration } from '../src/main/database/migrations/017_sync_bootstrap_review_ledger.ts'
import { syncBootstrapReceiverReviewMigration } from '../src/main/database/migrations/018_sync_bootstrap_receiver_review.ts'
import { syncBootstrapSourceCredentialMigration } from '../src/main/database/migrations/019_sync_bootstrap_source_credential.ts'
import { applyIncomingSyncChange, type IncomingSyncChange } from '../src/main/database/sync-incoming.ts'
import { acknowledgeSyncDelivery, claimNextSyncDelivery, failSyncDelivery, markSyncPeerBootstrapReady } from '../src/main/database/sync-delivery.ts'
import { withSyncApplyContext } from '../src/main/database/sync-apply-context.ts'
import { createSyncBootstrapSnapshot, importSyncBootstrapSnapshot } from '../src/main/database/sync-bootstrap.ts'
import { createSyncBootstrapEncryptionKey, decryptSyncBootstrapPackage, encryptSyncBootstrapPackage } from '../src/main/database/sync-bootstrap-package.ts'
import { captureLocalSyncIdentity, restoreLocalSyncIdentity } from '../src/main/database/sync-device-identity.ts'
import { createHash, generateKeyPairSync } from 'node:crypto'
import { activateDeviceCredential, registerDeviceCredential, revokeDevice } from '../src/main/database/sync-device-credentials.ts'
import { approvePairedDevice, registerAuthenticatedPairingPeer } from '../src/main/database/sync-pairing-approval.ts'
import { ensureLocalDeviceSigningKey, signLocalDeviceMessage, verifyDeviceMessage, type SecureStorageAdapter } from '../src/main/database/sync-device-key-storage.ts'
import { createPairingIdentityProof, verifyPairingIdentityProof, verifyRegisteredPairingIdentityProof } from '../src/main/database/sync-pairing-identity.ts'
import {
  createAuthenticatedSyncPairingOffer,
  createAuthenticatedSyncPairingResponse,
  acceptAuthenticatedSyncPairingResponse,
  verifyAuthenticatedSyncPairingConfirmation,
  completeAuthenticatedSyncPairing,
} from '../src/main/database/sync-pairing-authenticated.ts'
import { SyncPairingSessionManager } from '../src/main/database/sync-pairing-session.ts'
import { getApprovedBootstrapPairingSecret } from '../src/main/database/sync-bootstrap-pairing-secret.ts'
import { provisionLanPeerTransportKeys, getLanPeerTransportKeys } from '../src/main/database/sync-lan-key-storage.ts'
import { LanKeyExchangeSessionManager } from '../src/main/database/sync-lan-key-exchange-session.ts'

import {
  acceptSyncPairingResponse,
  completeSyncPairing,
  createSyncPairingOffer,
  createSyncPairingResponse,
  verifySyncPairingConfirmation
} from '../src/main/database/sync-pairing.ts'

function createDatabase(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  initializeDatabase(db)
  db.exec(`CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`)
  for (const migration of [syncFoundationMigration, unpaidBillsMigration, userRolesMigration, localSyncJournalMigration, immutableBillPaymentsMigration, durableSyncTombstonesMigration, syncApplyContextMigration, genericSyncConflictsMigration, syncInboxFingerprintMigration, openingPaidBalanceMigration, syncBootstrapManifestMigration, deviceCredentialsMigration, manualOrdersMigration, syncPeerDeliveryMigration, syncBootstrapReviewLedgerMigration, syncBootstrapReceiverReviewMigration, syncBootstrapSourceCredentialMigration]) {
    const apply = db.transaction(() => {
      migration.up(db)
      db.prepare('INSERT INTO schema_migrations(version, name) VALUES (?, ?)').run(migration.version, migration.name)
    })
    apply()
  }
  return db
}

function registerApprovedBootstrapPeer(db: Database.Database, deviceId: string): void {
  db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Approved source', 'active')").run(deviceId)
  db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(deviceId)
  const keyPair = generateKeyPairSync('ed25519')
  const credential = registerDeviceCredential(
    db,
    deviceId,
    keyPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  )
  activateDeviceCredential(db, credential.credentialId)
}

test('local sync journal captures inserts, updates, deletes and payment events', () => {
  const db = createDatabase()
  try {
    const device = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string }

    db.prepare(`
      INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day)
      VALUES (2018, 1, 1)
    `).run()
    const day = db.prepare(
      'SELECT id, sync_id FROM business_days WHERE ethiopian_year = 2018 AND ethiopian_month = 1 AND ethiopian_day = 1'
    ).get() as { id: number; sync_id: string }

    const transaction = db.prepare(`
      INSERT INTO daily_transactions
        (business_day_id, entry_order, category, unit, price, customer_name, amount_paid)
      VALUES (?, 1, 'series_movies', '1', 100, 'Test Customer', 20)
    `).run(day.id)
    const transactionId = Number(transaction.lastInsertRowid)
    const transactionSync = db.prepare('SELECT sync_id FROM daily_transactions WHERE id = ?').get(transactionId) as { sync_id: string }
    assert.match(transactionSync.sync_id, /^[0-9a-f-]{36}$/i)

    const paymentInsertResult = db.prepare(
      'INSERT INTO bill_payments(transaction_id, amount) VALUES (?, ?)'
    ).run(transactionId, 20)
    const paymentId = Number(paymentInsertResult.lastInsertRowid)

    const expense = db.prepare(`
      INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost)
      VALUES (?, 1, 'Test expense', 10)
    `).run(day.id)

    const expenseSync = db.prepare('SELECT sync_id FROM daily_expenses WHERE id = ?').get(Number(expense.lastInsertRowid)) as { sync_id: string }
    assert.match(expenseSync.sync_id, /^[0-9a-f-]{36}$/i)

    db.prepare(
      'UPDATE daily_transactions SET amount_paid = amount_paid + 5 WHERE id = ?'
    ).run(transactionId)
    db.prepare('DELETE FROM daily_expenses WHERE id = ?').run(Number(expense.lastInsertRowid))

    const expenseTombstone = db.prepare(`
      SELECT entity_sync_id, origin_device_id, entity_version, deleted_at
      FROM sync_tombstones
      WHERE entity_type = 'expense' AND entity_sync_id = ?
    `).get(expenseSync.sync_id) as {
      entity_sync_id: string
      origin_device_id: string
      entity_version: number
      deleted_at: string
    }
    assert.equal(expenseTombstone.entity_sync_id, expenseSync.sync_id)
    assert.equal(expenseTombstone.origin_device_id, device.setting_value)
    assert.equal(expenseTombstone.entity_version, 2)
    assert.ok(expenseTombstone.deleted_at)

    const removableTransaction = db.prepare(`
      INSERT INTO daily_transactions
        (business_day_id, entry_order, category, unit, price, customer_name, amount_paid)
      VALUES (?, 2, 'copy', '1', 25, 'Test Copy', 0)
    `).run(day.id)
    const removableTransactionId = Number(removableTransaction.lastInsertRowid)
    const removableTransactionSync = db.prepare(
      'SELECT sync_id FROM daily_transactions WHERE id = ?'
    ).get(removableTransactionId) as { sync_id: string }
    db.prepare('DELETE FROM daily_transactions WHERE id = ?').run(removableTransactionId)
    const transactionTombstone = db.prepare(`
      SELECT origin_device_id, entity_version
      FROM sync_tombstones
      WHERE entity_type = 'transaction' AND entity_sync_id = ?
    `).get(removableTransactionSync.sync_id) as {
      origin_device_id: string
      entity_version: number
    }
    assert.equal(transactionTombstone.origin_device_id, device.setting_value)
    assert.equal(transactionTombstone.entity_version, 2)

    const changes = db.prepare(`
      SELECT operation, entity_type, device_sequence, origin_device_id,
        entity_version, payload
      FROM sync_queue
      ORDER BY device_sequence
    `).all() as Array<{
      operation: string
      entity_type: string
      device_sequence: number
      origin_device_id: string
      entity_version: number
      payload: string
    }>

    assert.ok(changes.length >= 6)
    assert.deepEqual(
      changes.map((change) => change.device_sequence),
      changes.map((_change, index) => index + 1)
    )
    assert.ok(changes.every((change) => change.origin_device_id === device.setting_value))
    assert.ok(changes.some((change) => change.entity_type === 'business_day' && change.operation === 'INSERT'))
    assert.ok(changes.some((change) => change.entity_type === 'transaction' && change.operation === 'INSERT'))
    assert.ok(changes.some((change) => change.entity_type === 'transaction' && change.operation === 'UPDATE'))
    assert.ok(changes.some((change) => change.entity_type === 'expense' && change.operation === 'DELETE'))
    assert.ok(changes.some((change) => change.entity_type === 'bill_payment' && change.operation === 'INSERT'))

    for (const change of changes) {
      const payload = JSON.parse(change.payload) as Record<string, unknown>
      assert.equal(typeof payload.syncId, 'string')
      assert.ok(change.entity_version >= 1)
    }

    const payment = db.prepare(
      'SELECT sync_id FROM bill_payments WHERE transaction_id = ?'
    ).get(transactionId) as { sync_id: string }
    assert.match(payment.sync_id, /^[0-9a-f-]{36}$/i)

    assert.throws(
      () => db.prepare('UPDATE bill_payments SET amount = 25 WHERE id = ?').run(paymentId),
      /immutable/
    )
    assert.throws(
      () => db.prepare('DELETE FROM bill_payments WHERE id = ?').run(paymentId),
      /immutable/
    )
    assert.throws(
      () => db.prepare('DELETE FROM daily_transactions WHERE id = ?').run(transactionId),
      /payment history/
    )
  } finally {
    db.close()
  }
})

test('outbox events and tombstones roll back with failed local transactions', () => {
  const db = createDatabase()
  try {
    const device = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string }
    const initialSequence = db.prepare(
      'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
    ).get(device.setting_value) as { next_sequence: number }

    const rollbackInsert = db.transaction(() => {
      db.prepare(
        'INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2019, 1, 1)'
      ).run()
      throw new Error('forced insert rollback')
    })
    assert.throws(() => rollbackInsert(), /forced insert rollback/)

    const dayCount = db.prepare('SELECT COUNT(*) AS count FROM business_days').get() as { count: number }
    const queueAfterRollback = db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }
    const sequenceAfterRollback = db.prepare(
      'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
    ).get(device.setting_value) as { next_sequence: number }
    assert.equal(dayCount.count, 0)
    assert.equal(queueAfterRollback.count, 0)
    assert.equal(sequenceAfterRollback.next_sequence, initialSequence.next_sequence)

    db.prepare(
      'INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2019, 1, 1)'
    ).run()
    const day = db.prepare(
      'SELECT id FROM business_days WHERE ethiopian_year = 2019 AND ethiopian_month = 1 AND ethiopian_day = 1'
    ).get() as { id: number }
    const expense = db.prepare(
      "INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost) VALUES (?, 1, 'Rollback test', 5)"
    ).run(day.id)
    const expenseId = Number(expense.lastInsertRowid)
    const queueBeforeDelete = db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }

    const rollbackDelete = db.transaction(() => {
      db.prepare('DELETE FROM daily_expenses WHERE id = ?').run(expenseId)
      throw new Error('forced delete rollback')
    })
    assert.throws(() => rollbackDelete(), /forced delete rollback/)

    const retainedExpense = db.prepare(
      'SELECT COUNT(*) AS count FROM daily_expenses WHERE id = ?'
    ).get(expenseId) as { count: number }
    const tombstoneCount = db.prepare(
      "SELECT COUNT(*) AS count FROM sync_tombstones WHERE entity_type = 'expense'"
    ).get() as { count: number }
    const queueAfterDeleteRollback = db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }
    assert.equal(retainedExpense.count, 1)
    assert.equal(tombstoneCount.count, 0)
    assert.equal(queueAfterDeleteRollback.count, queueBeforeDelete.count)
  } finally {
    db.close()
  }
})

test('remote apply preserves source UUIDs and versions without creating local outbox events', () => {
  const receiver = createDatabase()
  try {
    // A local row ensures receiver-side integer IDs are not assumed to match.
    receiver.prepare(
      'INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2020, 1, 1)'
    ).run()
    const before = receiver.prepare(
      'SELECT COUNT(*) AS count FROM sync_queue'
    ).get() as { count: number }
    const receiverDevice = receiver.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string }

    const sourceDaySyncId = 'source-day-0001'
    const sourceTransactionSyncId = 'source-transaction-0001'
    const sourceExpenseSyncId = 'source-expense-0001'

    withSyncApplyContext(receiver, () => {
      receiver.prepare(`
        INSERT INTO business_days(
          ethiopian_year, ethiopian_month, ethiopian_day, sync_id, version, updated_at
        ) VALUES (2020, 2, 3, ?, 4, '2026-12-20 10:00:00')
      `).run(sourceDaySyncId)

      const importedDay = receiver.prepare(
        'SELECT id FROM business_days WHERE sync_id = ?'
      ).get(sourceDaySyncId) as { id: number }

      receiver.prepare(`
        INSERT INTO daily_transactions(
          business_day_id, entry_order, category, unit, price,
          customer_name, amount_paid, sync_id, version, updated_at
        ) VALUES (?, 1, 'series_movies', 2, 120, 'Imported customer', 30, ?, 7, '2026-12-20 10:01:00')
      `).run(importedDay.id, sourceTransactionSyncId)

      receiver.prepare(`
        INSERT INTO daily_expenses(
          business_day_id, entry_order, used_for, cost, sync_id, version, updated_at
        ) VALUES (?, 1, 'Imported expense', 15, ?, 3, '2026-12-20 10:02:00')
      `).run(importedDay.id, sourceExpenseSyncId)

      receiver.prepare(
        'UPDATE daily_transactions SET price = 125 WHERE sync_id = ?'
      ).run(sourceTransactionSyncId)

      receiver.prepare(
        'DELETE FROM daily_expenses WHERE sync_id = ?'
      ).run(sourceExpenseSyncId)
    })

    const importedTransaction = receiver.prepare(`
      SELECT t.sync_id, t.version, t.price, d.sync_id AS parent_sync_id,
        t.business_day_id
      FROM daily_transactions t
      JOIN business_days d ON d.id = t.business_day_id
      WHERE t.sync_id = ?
    `).get(sourceTransactionSyncId) as {
      sync_id: string
      version: number
      price: number
      parent_sync_id: string
      business_day_id: number
    }

    const after = receiver.prepare(
      'SELECT COUNT(*) AS count FROM sync_queue'
    ).get() as { count: number }
    const tombstones = receiver.prepare(
      'SELECT COUNT(*) AS count FROM sync_tombstones'
    ).get() as { count: number }
    const context = receiver.prepare(
      'SELECT active FROM sync_apply_context WHERE id = 1'
    ).get() as { active: number }
    const receiverSequence = receiver.prepare(
      'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
    ).get(receiverDevice.setting_value) as { next_sequence: number }

    assert.equal(importedTransaction.sync_id, sourceTransactionSyncId)
    assert.equal(importedTransaction.version, 7)
    assert.equal(importedTransaction.price, 125)
    assert.equal(importedTransaction.parent_sync_id, sourceDaySyncId)
    const receiverLocalDay = receiver.prepare(
      'SELECT id FROM business_days WHERE ethiopian_year = 2020 AND ethiopian_month = 1 AND ethiopian_day = 1'
    ).get() as { id: number }
    assert.notEqual(importedTransaction.business_day_id, receiverLocalDay.id)
    assert.equal(after.count, before.count)
    assert.equal(tombstones.count, 0)
    assert.equal(context.active, 0)
    assert.equal(receiverSequence.next_sequence, before.count)
  } finally {
    receiver.close()
  }
})

test('two independent databases exchange income, expenses and payment events by UUID', () => {
  const source = createDatabase()
  const receiver = createDatabase()
  try {
    receiver.prepare(
      'INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2022, 1, 1)'
    ).run()
    const receiverQueueBefore = receiver.prepare(
      'SELECT COUNT(*) AS count FROM sync_queue'
    ).get() as { count: number }

    const sourceDevice = source.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string }

    source.prepare(
      'INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2022, 2, 3)'
    ).run()
    const sourceDay = source.prepare(
      'SELECT id, sync_id FROM business_days WHERE ethiopian_year = 2022 AND ethiopian_month = 2 AND ethiopian_day = 3'
    ).get() as { id: number; sync_id: string }

    source.prepare(`
      INSERT INTO daily_transactions(
        business_day_id, entry_order, category, unit, price, customer_name, amount_paid
      ) VALUES (?, 1, 'copy', 2, 45, 'Sync customer', 15)
    `).run(sourceDay.id)
    const sourceTransaction = source.prepare(
      'SELECT id, sync_id FROM daily_transactions WHERE business_day_id = ?'
    ).get(sourceDay.id) as { id: number; sync_id: string }

    source.prepare('INSERT INTO bill_payments(transaction_id, amount) VALUES (?, 15)')
      .run(sourceTransaction.id)
    const sourcePayment = source.prepare(
      'SELECT sync_id FROM bill_payments WHERE transaction_id = ?'
    ).get(sourceTransaction.id) as { sync_id: string }

    source.prepare(`
      INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost)
      VALUES (?, 1, 'Transferred expense', 7)
    `).run(sourceDay.id)
    const sourceExpense = source.prepare(
      'SELECT sync_id FROM daily_expenses WHERE business_day_id = ?'
    ).get(sourceDay.id) as { sync_id: string }

    const changes = source.prepare(`
      SELECT id, entity_type, operation, device_sequence, payload
      FROM sync_queue
      WHERE sync_status = 'pending'
      ORDER BY device_sequence
    `).all() as Array<{
      id: string
      entity_type: string
      operation: string
      device_sequence: number
      payload: string
    }>

    assert.deepEqual(
      changes.map((change) => change.entity_type),
      ['business_day', 'transaction', 'bill_payment', 'expense']
    )
    assert.ok(changes.every((change) => change.operation === 'INSERT'))
    assert.deepEqual(changes.map((change) => change.device_sequence), [1, 2, 3, 4])

    const receiverDevice = receiver.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string }

    withSyncApplyContext(receiver, () => {
      for (const change of changes) {
        const payload = JSON.parse(change.payload) as Record<string, string | number | null>
        switch (change.entity_type) {
          case 'business_day':
            receiver.prepare(`
              INSERT INTO business_days(
                ethiopian_year, ethiopian_month, ethiopian_day, gregorian_date,
                sync_id, version, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            `).run(
              payload.ethiopianYear, payload.ethiopianMonth, payload.ethiopianDay,
              payload.gregorianDate, payload.syncId, payload.version
            )
            break
          case 'transaction': {
            const parent = receiver.prepare(
              'SELECT id FROM business_days WHERE sync_id = ?'
            ).get(payload.businessDaySyncId) as { id: number } | undefined
            assert.ok(parent, 'business-day parent must be applied before its transaction')
            receiver.prepare(`
              INSERT INTO daily_transactions(
                business_day_id, entry_order, category, unit, price,
                customer_name, amount_paid, sync_id, version, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            `).run(
              parent.id, payload.entryOrder, payload.category, payload.unit,
              payload.price, payload.customerName, payload.amountPaid,
              payload.syncId, payload.version
            )
            break
          }
          case 'bill_payment': {
            const parent = receiver.prepare(
              'SELECT id FROM daily_transactions WHERE sync_id = ?'
            ).get(payload.transactionSyncId) as { id: number } | undefined
            assert.ok(parent, 'transaction parent must be applied before its payment')
            receiver.prepare(`
              INSERT INTO bill_payments(
                transaction_id, amount, paid_at, sync_id, version, updated_at
              ) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            `).run(
              parent.id, payload.amount, payload.paidAt,
              payload.syncId, payload.version
            )
            break
          }
          case 'expense': {
            const parent = receiver.prepare(
              'SELECT id FROM business_days WHERE sync_id = ?'
            ).get(payload.businessDaySyncId) as { id: number } | undefined
            assert.ok(parent, 'business-day parent must be applied before its expense')
            receiver.prepare(`
              INSERT INTO daily_expenses(
                business_day_id, entry_order, used_for, cost, sync_id, version, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            `).run(
              parent.id, payload.entryOrder, payload.usedFor, payload.cost,
              payload.syncId, payload.version
            )
            break
          }
          default:
            assert.fail('Unexpected entity type in source outbox: ' + change.entity_type)
        }
      }
    })

    const receivedDay = receiver.prepare(
      'SELECT id, sync_id FROM business_days WHERE sync_id = ?'
    ).get(sourceDay.sync_id) as { id: number; sync_id: string }
    const receivedTransaction = receiver.prepare(`
      SELECT id, sync_id, business_day_id, price, amount_paid
      FROM daily_transactions WHERE sync_id = ?
    `).get(sourceTransaction.sync_id) as {
      id: number; sync_id: string; business_day_id: number; price: number; amount_paid: number
    }
    const receivedPayment = receiver.prepare(
      'SELECT sync_id, transaction_id, amount FROM bill_payments WHERE sync_id = ?'
    ).get(sourcePayment.sync_id) as { sync_id: string; transaction_id: number; amount: number }
    const receivedExpense = receiver.prepare(
      'SELECT sync_id, business_day_id, cost FROM daily_expenses WHERE sync_id = ?'
    ).get(sourceExpense.sync_id) as { sync_id: string; business_day_id: number; cost: number }
    const receiverQueueAfter = receiver.prepare(
      'SELECT COUNT(*) AS count FROM sync_queue'
    ).get() as { count: number }
    const receiverCounter = receiver.prepare(
      'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
    ).get(receiverDevice.setting_value) as { next_sequence: number }

    assert.equal(receivedDay.sync_id, sourceDay.sync_id)
    assert.equal(receivedTransaction.sync_id, sourceTransaction.sync_id)
    assert.equal(receivedTransaction.business_day_id, receivedDay.id)
    assert.notEqual(receivedTransaction.business_day_id, sourceDay.id)
    assert.equal(receivedTransaction.price, 45)
    assert.equal(receivedTransaction.amount_paid, 15)
    assert.equal(receivedPayment.sync_id, sourcePayment.sync_id)
    assert.equal(receivedPayment.transaction_id, receivedTransaction.id)
    assert.equal(receivedPayment.amount, 15)
    assert.equal(receivedExpense.sync_id, sourceExpense.sync_id)
    assert.equal(receivedExpense.business_day_id, receivedDay.id)
    assert.equal(receivedExpense.cost, 7)
    assert.equal(receiverQueueAfter.count, receiverQueueBefore.count)
    assert.equal(receiverCounter.next_sequence, receiverQueueBefore.count)
    assert.notEqual(sourceDevice.setting_value, receiverDevice.setting_value)
  } finally {
    source.close()
    receiver.close()
  }
})

test('failed remote apply rolls back imported rows and resets the apply guard', () => {
  const db = createDatabase()
  try {
    const before = db.prepare(
      'SELECT COUNT(*) AS count FROM sync_queue'
    ).get() as { count: number }

    assert.throws(() => withSyncApplyContext(db, () => {
      db.prepare(`
        INSERT INTO business_days(
          ethiopian_year, ethiopian_month, ethiopian_day, sync_id, version
        ) VALUES (2021, 1, 1, 'rolled-back-source-day', 2)
      `).run()
      throw new Error('forced remote apply failure')
    }), /forced remote apply failure/)

    const imported = db.prepare(
      "SELECT COUNT(*) AS count FROM business_days WHERE sync_id = 'rolled-back-source-day'"
    ).get() as { count: number }
    const after = db.prepare(
      'SELECT COUNT(*) AS count FROM sync_queue'
    ).get() as { count: number }
    const context = db.prepare(
      'SELECT active FROM sync_apply_context WHERE id = 1'
    ).get() as { active: number }

    assert.equal(imported.count, 0)
    assert.equal(after.count, before.count)
    assert.equal(context.active, 0)
  } finally {
    db.close()
  }
})

test('legacy financial records receive stable IDs but are not silently queued as a bootstrap', () => {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  try {
    initializeDatabase(db)
    const day = db.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2017, 4, 12)').run()
    const transaction = db.prepare("INSERT INTO daily_transactions (business_day_id, entry_order, category, unit, price) VALUES (?, 1, 'series_movies', 1, 80)").run(Number(day.lastInsertRowid))
    db.prepare("INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost) VALUES (?, 1, 'Legacy expense', 15)").run(Number(day.lastInsertRowid))
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)')
    for (const migration of [syncFoundationMigration, unpaidBillsMigration, userRolesMigration, localSyncJournalMigration, immutableBillPaymentsMigration]) {
      const apply = db.transaction(() => {
        migration.up(db)
        db.prepare('INSERT INTO schema_migrations(version, name) VALUES (?, ?)').run(migration.version, migration.name)
      })
      apply()
    }
    const legacyTransaction = db.prepare('SELECT sync_id, price, amount_paid FROM daily_transactions WHERE id = ?').get(Number(transaction.lastInsertRowid)) as { sync_id: string; price: number; amount_paid: number }
    const legacyPaymentCount = db.prepare('SELECT COUNT(*) AS count FROM bill_payments WHERE transaction_id = ?').get(Number(transaction.lastInsertRowid)) as { count: number }
    const queuedCount = db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }
    assert.match(legacyTransaction.sync_id, /^[0-9a-f-]{36}$/i)
    assert.equal(legacyTransaction.amount_paid, legacyTransaction.price)
    assert.equal(legacyPaymentCount.count, 0)
    assert.equal(queuedCount.count, 0)
  } finally {
    db.close()
  }
})
test('sync inbox deduplicates a received change and acknowledgements are idempotent', () => {
  const db = createDatabase()
  try {
    const insertInbox = db.prepare(`
      INSERT OR IGNORE INTO sync_inbox
        (change_id, origin_device_id, device_sequence, protocol_version)
      VALUES (?, ?, ?, 1)
    `)
    assert.equal(insertInbox.run('change-1', 'peer-1', 1).changes, 1)
    assert.equal(insertInbox.run('change-1', 'peer-1', 1).changes, 0)
    assert.equal(insertInbox.run('different-change-id', 'peer-1', 1).changes, 0)

    const acknowledge = db.prepare(`
      INSERT OR IGNORE INTO sync_acknowledgements(peer_device_id, change_id)
      VALUES (?, ?)
    `)
    assert.equal(acknowledge.run('peer-1', 'change-1').changes, 1)
    assert.equal(acknowledge.run('peer-1', 'change-1').changes, 0)
  } finally {
    db.close()
  }
})

test('database restore preserves this computer identity and never rolls its sequence backwards', () => {
  const source = createDatabase()
  const restored = createDatabase()
  try {
    const sourceDevice = source.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string }
    source.prepare(
      'UPDATE sync_device_counters SET next_sequence = 37 WHERE device_id = ?'
    ).run(sourceDevice.setting_value)
    const snapshot = captureLocalSyncIdentity(source)

    const backupDeviceId = 'backup-computer-device'
    restored.prepare(
      "UPDATE app_settings SET setting_value = ? WHERE setting_key = 'sync_device_id'"
    ).run(backupDeviceId)
    restored.prepare(
      "INSERT OR IGNORE INTO devices(id, device_name) VALUES (?, 'Backup Computer')"
    ).run(backupDeviceId)
    restored.prepare(
      'INSERT OR IGNORE INTO sync_device_counters(device_id, next_sequence) VALUES (?, 9)'
    ).run(snapshot.deviceId)

    restoreLocalSyncIdentity(restored, snapshot)

    const activeDevice = restored.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string }
    const counter = restored.prepare(
      'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
    ).get(snapshot.deviceId) as { next_sequence: number }
    const syncState = restored.prepare(
      'SELECT sync_status FROM sync_state WHERE device_id = ?'
    ).get(snapshot.deviceId) as { sync_status: string }

    assert.equal(activeDevice.setting_value, snapshot.deviceId)
    assert.equal(counter.next_sequence, 37)
    assert.equal(syncState.sync_status, 'recovery_required')
  } finally {
    source.close()
    restored.close()
  }
})

test('database restore is blocked while local outgoing sync work is pending', () => {
  const db = createDatabase()
  try {
    const device = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string }
    db.prepare(`
      INSERT INTO sync_queue(
        id, device_id, entity_type, entity_sync_id, operation, payload, sync_status
      ) VALUES ('pending-change', ?, 'transaction', 'transaction-1', 'UPDATE', '{}', 'pending')
    `).run(device.setting_value)

    assert.throws(
      () => captureLocalSyncIdentity(db),
      /unacknowledged changes or unresolved conflicts/
    )
  } finally {
    db.close()
  }
})


function registerSyncPeer(db: Database.Database, peerId: string): void {
  db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Test peer', 'active')").run(peerId)
  db.prepare('INSERT INTO sync_state(device_id) VALUES (?)').run(peerId)
}

function incomingDayChange(overrides: Partial<IncomingSyncChange> = {}): IncomingSyncChange {
  const entitySyncId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  return {
    changeId: '11111111111141118111111111111111',
    originDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    deviceSequence: 1,
    protocolVersion: 1,
    entityType: 'business_day',
    entitySyncId,
    operation: 'INSERT',
    entityVersion: 1,
    payload: {
      syncId: entitySyncId,
      version: 1,
      ethiopianYear: 2018,
      ethiopianMonth: 2,
      ethiopianDay: 3,
      gregorianDate: null
    },
    ...overrides
  }
}

test('incoming sync processor applies a validated change once and deduplicates retries', () => {
  const db = createDatabase()
  try {
    const change = incomingDayChange()
    registerSyncPeer(db, change.originDeviceId)

    const first = applyIncomingSyncChange(db, change)
    const retry = applyIncomingSyncChange(db, change)
    const day = db.prepare('SELECT sync_id, version, gregorian_date FROM business_days WHERE sync_id = ?')
      .get(change.entitySyncId) as { sync_id: string; version: number; gregorian_date: string | null }
    const inbox = db.prepare('SELECT apply_status FROM sync_inbox WHERE change_id = ?')
      .get(change.changeId) as { apply_status: string }
    const outbox = db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }

    assert.equal(first.status, 'applied')
    assert.equal(retry.status, 'duplicate')
    assert.equal(day.sync_id, change.entitySyncId)
    assert.equal(day.version, 1)
    assert.equal(day.gregorian_date, null)
    assert.equal(inbox.apply_status, 'applied')
    assert.equal(outbox.count, 0)
  } finally {
    db.close()
  }
})

test('incoming version conflicts are recorded without overwriting local financial data', () => {
  const db = createDatabase()
  try {
    const change = incomingDayChange({
      operation: 'UPDATE',
      entityVersion: 3,
      payload: {
        syncId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        version: 3,
        ethiopianYear: 2018,
        ethiopianMonth: 2,
        ethiopianDay: 3,
        gregorianDate: null
      }
    })
    registerSyncPeer(db, change.originDeviceId)
    withSyncApplyContext(db, () => {
      db.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day, sync_id, version) VALUES (2018, 2, 3, ?, 1)')
        .run(change.entitySyncId)
    })

    const result = applyIncomingSyncChange(db, change)
    const local = db.prepare('SELECT version, ethiopian_year FROM business_days WHERE sync_id = ?')
      .get(change.entitySyncId) as { version: number; ethiopian_year: number }
    const conflict = db.prepare('SELECT reason, local_version, incoming_version, resolution_status FROM sync_conflict_records WHERE change_id = ?')
      .get(change.changeId) as { reason: string; local_version: number; incoming_version: number; resolution_status: string }
    const state = db.prepare('SELECT last_server_sequence FROM sync_state WHERE device_id = ?')
      .get(change.originDeviceId) as { last_server_sequence: number }

    assert.equal(result.status, 'conflict')
    assert.equal(local.version, 1)
    assert.equal(local.ethiopian_year, 2018)
    assert.equal(conflict.local_version, 1)
    assert.equal(conflict.incoming_version, 3)
    assert.equal(conflict.resolution_status, 'pending')
    assert.match(conflict.reason, /does not directly follow/)
    assert.equal(state.last_server_sequence, 1)
  } finally {
    db.close()
  }
})

test('incoming sync processor rejects sequence gaps without recording partial inbox state', () => {
  const db = createDatabase()
  try {
    const change = incomingDayChange({ deviceSequence: 2 })
    registerSyncPeer(db, change.originDeviceId)

    assert.throws(() => applyIncomingSyncChange(db, change), /Out-of-order sync delivery/)
    const inbox = db.prepare('SELECT COUNT(*) AS count FROM sync_inbox').get() as { count: number }
    const days = db.prepare('SELECT COUNT(*) AS count FROM business_days WHERE sync_id = ?')
      .get(change.entitySyncId) as { count: number }
    assert.equal(inbox.count, 0)
    assert.equal(days.count, 0)
  } finally {
    db.close()
  }
})


test('incoming transactions, payments and expenses resolve parents by UUID', () => {
  const db = createDatabase()
  try {
    const peerId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const daySyncId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const transactionSyncId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const paymentSyncId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const expenseSyncId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    registerSyncPeer(db, peerId)

    withSyncApplyContext(db, () => {
      db.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day, sync_id, version) VALUES (2018, 2, 3, ?, 1)')
        .run(daySyncId)
    })

    const transactionChange: IncomingSyncChange = {
      changeId: '22222222222242228222222222222222',
      originDeviceId: peerId,
      deviceSequence: 1,
      protocolVersion: 1,
      entityType: 'transaction',
      entitySyncId: transactionSyncId,
      operation: 'INSERT',
      entityVersion: 1,
      payload: {
        syncId: transactionSyncId,
        version: 1,
        businessDaySyncId: daySyncId,
        entryOrder: 1,
        category: 'copy',
        unit: 2,
        price: 40,
        customerName: 'Remote customer',
        amountPaid: 10
      }
    }
    const transactionResult = applyIncomingSyncChange(db, transactionChange)
    const localTransaction = db.prepare('SELECT id, sync_id, business_day_id FROM daily_transactions WHERE sync_id = ?')
      .get(transactionSyncId) as { id: number; sync_id: string; business_day_id: number }
    assert.equal(transactionResult.status, 'applied')

    const paymentChange: IncomingSyncChange = {
      changeId: '33333333333343338333333333333333',
      originDeviceId: peerId,
      deviceSequence: 2,
      protocolVersion: 1,
      entityType: 'bill_payment',
      entitySyncId: paymentSyncId,
      operation: 'INSERT',
      entityVersion: 1,
      payload: {
        syncId: paymentSyncId,
        version: 1,
        transactionSyncId,
        amount: 10,
        paidAt: '2026-12-23 10:00:00'
      }
    }
    assert.equal(applyIncomingSyncChange(db, paymentChange).status, 'applied')

    const expenseChange: IncomingSyncChange = {
      changeId: '44444444444444448444444444444444',
      originDeviceId: peerId,
      deviceSequence: 3,
      protocolVersion: 1,
      entityType: 'expense',
      entitySyncId: expenseSyncId,
      operation: 'INSERT',
      entityVersion: 1,
      payload: {
        syncId: expenseSyncId,
        version: 1,
        businessDaySyncId: daySyncId,
        entryOrder: 1,
        usedFor: 'Remote expense',
        cost: 8
      }
    }
    assert.equal(applyIncomingSyncChange(db, expenseChange).status, 'applied')

    const payment = db.prepare('SELECT sync_id, transaction_id, amount FROM bill_payments WHERE sync_id = ?')
      .get(paymentSyncId) as { sync_id: string; transaction_id: number; amount: number }
    const expense = db.prepare('SELECT sync_id, business_day_id, cost FROM daily_expenses WHERE sync_id = ?')
      .get(expenseSyncId) as { sync_id: string; business_day_id: number; cost: number }
    const outbox = db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }
    const acknowledgements = db.prepare('SELECT COUNT(*) AS count FROM sync_acknowledgements WHERE peer_device_id = ?')
      .get(peerId) as { count: number }

    assert.equal(localTransaction.sync_id, transactionSyncId)
    assert.equal(payment.transaction_id, localTransaction.id)
    assert.equal(payment.amount, 10)
    assert.equal(expense.business_day_id, localTransaction.business_day_id)
    assert.equal(expense.cost, 8)
    assert.equal(outbox.count, 0)
    assert.equal(acknowledgements.count, 3)
  } finally {
    db.close()
  }
})

test('incoming payment deletion becomes a conflict and never creates a payment tombstone', () => {
  const db = createDatabase()
  try {
    const change = incomingDayChange({
      entityType: 'bill_payment',
      entitySyncId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      operation: 'DELETE',
      entityVersion: 2,
      payload: {
        syncId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        version: 2,
        transactionSyncId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        deletedAt: '2026-12-23 10:00:00'
      }
    })
    registerSyncPeer(db, change.originDeviceId)

    const result = applyIncomingSyncChange(db, change)
    const conflict = db.prepare('SELECT reason, resolution_status FROM sync_conflict_records WHERE change_id = ?')
      .get(change.changeId) as { reason: string; resolution_status: string }
    const tombstone = db.prepare("SELECT COUNT(*) AS count FROM sync_tombstones WHERE entity_type = 'bill_payment'")
      .get() as { count: number }

    assert.equal(result.status, 'conflict')
    assert.match(conflict.reason, /append-only/)
    assert.equal(conflict.resolution_status, 'pending')
    assert.equal(tombstone.count, 0)
  } finally {
    db.close()
  }
})


test('incoming edits cannot silently change a transaction with payment history', () => {
  const db = createDatabase()
  try {
    const peerId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const daySyncId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const transactionSyncId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    registerSyncPeer(db, peerId)

    withSyncApplyContext(db, () => {
      const day = db.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day, sync_id, version) VALUES (2018, 2, 3, ?, 1)')
        .run(daySyncId)
      const transaction = db.prepare(`
        INSERT INTO daily_transactions(
          business_day_id, entry_order, category, unit, price, customer_name,
          amount_paid, sync_id, version
        ) VALUES (?, 1, 'copy', 1, 40, 'Paid customer', 10, ?, 1)
      `).run(Number(day.lastInsertRowid), transactionSyncId)
      db.prepare('INSERT INTO bill_payments(transaction_id, amount, paid_at, sync_id, version) VALUES (?, 10, ?, ?, 1)')
        .run(Number(transaction.lastInsertRowid), '2026-12-23 10:00:00', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd')
    })

    const change: IncomingSyncChange = {
      changeId: '55555555555545558555555555555555',
      originDeviceId: peerId,
      deviceSequence: 1,
      protocolVersion: 1,
      entityType: 'transaction',
      entitySyncId: transactionSyncId,
      operation: 'UPDATE',
      entityVersion: 2,
      payload: {
        syncId: transactionSyncId,
        version: 2,
        businessDaySyncId: daySyncId,
        entryOrder: 1,
        category: 'copy',
        unit: 1,
        price: 50,
        customerName: 'Paid customer',
        amountPaid: 10
      }
    }

    const result = applyIncomingSyncChange(db, change)
    const local = db.prepare('SELECT price, amount_paid, version FROM daily_transactions WHERE sync_id = ?')
      .get(transactionSyncId) as { price: number; amount_paid: number; version: number }
    const conflict = db.prepare('SELECT reason FROM sync_conflict_records WHERE change_id = ?')
      .get(change.changeId) as { reason: string }

    assert.equal(result.status, 'conflict')
    assert.equal(local.price, 40)
    assert.equal(local.amount_paid, 10)
    assert.equal(local.version, 1)
    assert.match(conflict.reason, /payment history/)
  } finally {
    db.close()
  }
})


test('incoming payment events keep the paid balance in sync with later transaction updates', () => {
  const db = createDatabase()
  try {
    const peerId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const daySyncId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const transactionSyncId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    registerSyncPeer(db, peerId)

    const day = incomingDayChange()
    assert.equal(applyIncomingSyncChange(db, day).status, 'applied')

    const transaction: IncomingSyncChange = {
      changeId: '66666666666646668666666666666666',
      originDeviceId: peerId,
      deviceSequence: 2,
      protocolVersion: 1,
      entityType: 'transaction',
      entitySyncId: transactionSyncId,
      operation: 'INSERT',
      entityVersion: 1,
      payload: {
        syncId: transactionSyncId,
        version: 1,
        businessDaySyncId: daySyncId,
        entryOrder: 1,
        category: 'copy',
        unit: 1,
        price: 40,
        customerName: 'Customer',
        amountPaid: 10
      }
    }
    assert.equal(applyIncomingSyncChange(db, transaction).status, 'applied')

    const firstPayment: IncomingSyncChange = {
      changeId: '77777777777747778777777777777777',
      originDeviceId: peerId,
      deviceSequence: 3,
      protocolVersion: 1,
      entityType: 'bill_payment',
      entitySyncId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      operation: 'INSERT',
      entityVersion: 1,
      payload: {
        syncId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        version: 1,
        transactionSyncId,
        amount: 10,
        paidAt: '2026-12-23 10:00:00'
      }
    }
    assert.equal(applyIncomingSyncChange(db, firstPayment).status, 'applied')

    const secondPayment: IncomingSyncChange = {
      ...firstPayment,
      changeId: '88888888888848888888888888888888',
      deviceSequence: 4,
      entitySyncId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      payload: {
        syncId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        version: 1,
        transactionSyncId,
        amount: 5,
        paidAt: '2026-12-23 11:00:00'
      }
    }
    assert.equal(applyIncomingSyncChange(db, secondPayment).status, 'applied')

    const transactionUpdate: IncomingSyncChange = {
      changeId: '99999999999949998999999999999999',
      originDeviceId: peerId,
      deviceSequence: 5,
      protocolVersion: 1,
      entityType: 'transaction',
      entitySyncId: transactionSyncId,
      operation: 'UPDATE',
      entityVersion: 2,
      payload: {
        syncId: transactionSyncId,
        version: 2,
        businessDaySyncId: daySyncId,
        entryOrder: 1,
        category: 'copy',
        unit: 1,
        price: 40,
        customerName: 'Customer',
        amountPaid: 15
      }
    }
    assert.equal(applyIncomingSyncChange(db, transactionUpdate).status, 'applied')

    const local = db.prepare('SELECT amount_paid, version FROM daily_transactions WHERE sync_id = ?')
      .get(transactionSyncId) as { amount_paid: number; version: number }
    const payments = db.prepare('SELECT COUNT(*) AS count, SUM(amount) AS total FROM bill_payments WHERE transaction_id = (SELECT id FROM daily_transactions WHERE sync_id = ?)')
      .get(transactionSyncId) as { count: number; total: number }
    const conflicts = db.prepare('SELECT COUNT(*) AS count FROM sync_conflict_records').get() as { count: number }

    assert.equal(local.amount_paid, 15)
    assert.equal(local.version, 2)
    assert.equal(payments.count, 2)
    assert.equal(payments.total, 15)
    assert.equal(conflicts.count, 0)
  } finally {
    db.close()
  }
})

test('incoming retry with a reused change ID but altered payload is rejected', () => {
  const db = createDatabase()
  try {
    const change = incomingDayChange()
    registerSyncPeer(db, change.originDeviceId)
    assert.equal(applyIncomingSyncChange(db, change).status, 'applied')
    const altered = { ...change, payload: { ...change.payload, ethiopianDay: 4 } }
    assert.throws(() => applyIncomingSyncChange(db, altered), /reused with different content/)
    const day = db.prepare('SELECT ethiopian_day FROM business_days WHERE sync_id = ?').get(change.entitySyncId) as { ethiopian_day: number }
    assert.equal(day.ethiopian_day, 3)
  } finally { db.close() }
})

test('incoming sync rejects invalid calendar and financial values before writing inbox state', () => {
  const base = incomingDayChange()
  const invalid: IncomingSyncChange[] = [
    { ...base, payload: { ...base.payload, ethiopianMonth: 14 } },
    { ...base, payload: { ...base.payload, ethiopianMonth: 13, ethiopianDay: 7 } },
    { ...base, payload: { ...base.payload, ethiopianMonth: 13, ethiopianDay: 6 } },
    { ...base, entityType: 'transaction', entitySyncId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', payload: { syncId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', version: 1, businessDaySyncId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', entryOrder: 1, category: 'copy', unit: 1, price: -1, customerName: 'Test', amountPaid: 0 } },
    { ...base, entityType: 'transaction', entitySyncId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', payload: { syncId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', version: 1, businessDaySyncId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', entryOrder: 1, category: 'copy', unit: 1, price: 10, customerName: 'Test', amountPaid: 11 } },
    { ...base, entityType: 'expense', entitySyncId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', payload: { syncId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', version: 1, businessDaySyncId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', entryOrder: 1, usedFor: 'Test', cost: -1 } }
  ]
  const errors = [/Invalid Ethiopian business-day date/, /Invalid Ethiopian business-day date/, /Invalid Ethiopian business-day date/, /must not be negative/, /cannot exceed price/, /must not be negative/]
  invalid.forEach((change, i) => {
    const db = createDatabase()
    try {
      registerSyncPeer(db, change.originDeviceId)
      assert.throws(() => applyIncomingSyncChange(db, change), errors[i])
      assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_inbox').get() as { count: number }).count, 0)
    } finally { db.close() }
  })
})

test('incoming changes from inactive peers are rejected without inbox writes', () => {
  const db = createDatabase()
  try {
    const change = incomingDayChange()
    registerSyncPeer(db, change.originDeviceId)
    db.prepare("UPDATE devices SET status = 'revoked' WHERE id = ?").run(change.originDeviceId)
    assert.throws(() => applyIncomingSyncChange(db, change), /unknown or inactive device/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_inbox').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('incoming payments add to a legacy opening balance without double-counting events', () => {
  const db = createDatabase()
  try {
    const peerId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const daySyncId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const transactionSyncId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    registerSyncPeer(db, peerId)
    const day = incomingDayChange()
    assert.equal(applyIncomingSyncChange(db, day).status, 'applied')

    const transaction: IncomingSyncChange = {
      changeId: '12121212121242128212121212121212',
      originDeviceId: peerId,
      deviceSequence: 2,
      protocolVersion: 1,
      entityType: 'transaction',
      entitySyncId: transactionSyncId,
      operation: 'INSERT',
      entityVersion: 1,
      payload: {
        syncId: transactionSyncId, version: 1, businessDaySyncId: daySyncId,
        entryOrder: 1, category: 'copy', unit: 1, price: 40,
        customerName: 'Legacy customer', amountPaid: 10, openingPaidBalance: 10
      }
    }
    assert.equal(applyIncomingSyncChange(db, transaction).status, 'applied')

    const makePayment = (sequence: number, id: string, amount: number): IncomingSyncChange => ({
      changeId: id,
      originDeviceId: peerId,
      deviceSequence: sequence,
      protocolVersion: 1,
      entityType: 'bill_payment',
      entitySyncId: sequence === 3 ? 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' : 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
      operation: 'INSERT',
      entityVersion: 1,
      payload: {
        syncId: sequence === 3 ? 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' : 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
        version: 1, transactionSyncId, amount, paidAt: '2026-12-23 10:00:00'
      }
    })
    assert.equal(applyIncomingSyncChange(db, makePayment(3, '13131313131343138313131313131313', 5)).status, 'applied')
    assert.equal(applyIncomingSyncChange(db, makePayment(4, '14141414141444148414141414141414', 5)).status, 'applied')

    const result = db.prepare('SELECT amount_paid, opening_paid_balance FROM daily_transactions WHERE sync_id = ?')
      .get(transactionSyncId) as { amount_paid: number; opening_paid_balance: number }
    assert.equal(result.opening_paid_balance, 10)
    assert.equal(result.amount_paid, 20)
    assert.equal((db.prepare('SELECT SUM(amount) AS total FROM bill_payments WHERE transaction_id = (SELECT id FROM daily_transactions WHERE sync_id = ?)').get(transactionSyncId) as { total: number }).total, 10)
  } finally {
    db.close()
  }
})

test('opening-balance migration preserves legacy balances without emitting sync changes', () => {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  initializeDatabase(db)
  const migrations = [
    syncFoundationMigration, unpaidBillsMigration, userRolesMigration,
    localSyncJournalMigration, immutableBillPaymentsMigration,
    durableSyncTombstonesMigration, syncApplyContextMigration,
    genericSyncConflictsMigration, syncInboxFingerprintMigration
  ]
  for (const migration of migrations) migration.up(db)

  try {
    db.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2018, 1, 3)').run()
    const day = db.prepare('SELECT id FROM business_days WHERE ethiopian_year = 2018 AND ethiopian_month = 1 AND ethiopian_day = 3').get() as { id: number }
    db.prepare(`
      INSERT INTO daily_transactions(business_day_id, entry_order, category, unit, price, customer_name, amount_paid)
      VALUES (?, 1, 'copy', 1, 30, 'Legacy customer', 30)
    `).run(day.id)
    db.prepare('DELETE FROM sync_queue').run()
    db.prepare('UPDATE sync_device_counters SET next_sequence = 0').run()

    const before = db.prepare('SELECT id, version FROM daily_transactions WHERE business_day_id = ?').get(day.id) as { id: number; version: number }
    openingPaidBalanceMigration.up(db)

    const after = db.prepare('SELECT amount_paid, opening_paid_balance, version FROM daily_transactions WHERE id = ?').get(before.id) as { amount_paid: number; opening_paid_balance: number; version: number }
    assert.equal(after.amount_paid, 30)
    assert.equal(after.opening_paid_balance, 30)
    assert.equal(after.version, before.version)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }).count, 0)
  } finally {
    db.close()
  }
})

test('legacy-style income inserts retain their paid amount as an opening balance', () => {
  const db = createDatabase()
  try {
    db.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2018, 1, 2)').run()
    const day = db.prepare('SELECT id FROM business_days WHERE ethiopian_year = 2018 AND ethiopian_month = 1 AND ethiopian_day = 2').get() as { id: number }
    db.prepare(`
      INSERT INTO daily_transactions(business_day_id, entry_order, category, unit, price, customer_name, amount_paid)
      VALUES (?, 1, 'copy', 1, 20, '', 0)
    `).run(day.id)

    const transaction = db.prepare('SELECT amount_paid, opening_paid_balance FROM daily_transactions WHERE business_day_id = ?').get(day.id) as { amount_paid: number; opening_paid_balance: number }
    assert.equal(transaction.amount_paid, 20)
    assert.equal(transaction.opening_paid_balance, 20)

    const insert = db.prepare("SELECT payload FROM sync_queue WHERE entity_type = 'transaction' AND operation = 'INSERT' ORDER BY rowid DESC LIMIT 1").get() as { payload: string } | undefined
    assert.ok(insert)
    const payload = JSON.parse(insert.payload) as { amountPaid: number; openingPaidBalance: number }
    assert.equal(payload.amountPaid, 20)
    assert.equal(payload.openingPaidBalance, 20)
  } finally {
    db.close()
  }
})


test('bootstrap snapshot preserves descriptive text quantity units', () => {
  const source = createDatabase()
  try {
    source.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2018, 2, 3)').run()
    const day = source.prepare('SELECT id FROM business_days WHERE ethiopian_year = 2018 AND ethiopian_month = 2 AND ethiopian_day = 3').get() as { id: number }
    source.prepare(`
      INSERT INTO daily_transactions(
        business_day_id, entry_order, category, unit, price, customer_name, amount_paid
      ) VALUES (?, 1, 'copy', 'unit', 40, 'Text unit customer', 0)
    `).run(day.id)

    const snapshot = createSyncBootstrapSnapshot(source)
    assert.equal(snapshot.transactions.length, 1)
    assert.equal(snapshot.transactions[0].unit, 'unit')
  } finally {
    source.close()
  }
})

test('initial bootstrap transfers UUID-linked business history without changing receiver identity', () => {
  const source = createDatabase()
  const receiver = createDatabase()
  try {
    source.prepare("UPDATE business_profile SET business_name = 'Brotherhood Movie Center', phone = '+251900000000' WHERE id = 1").run()
    source.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2018, 2, 3)').run()
    const day = source.prepare('SELECT id FROM business_days WHERE ethiopian_year = 2018 AND ethiopian_month = 2 AND ethiopian_day = 3').get() as { id: number }
    source.prepare(`
      INSERT INTO daily_transactions(
        business_day_id, entry_order, category, unit, price, customer_name,
        amount_paid, opening_paid_balance
      ) VALUES (?, 1, 'copy', 1, 40, 'Bootstrap customer', 15, 10)
    `).run(day.id)
    const transaction = source.prepare('SELECT id FROM daily_transactions WHERE business_day_id = ?').get(day.id) as { id: number }
    source.prepare('INSERT INTO bill_payments(transaction_id, amount, paid_at) VALUES (?, 5, ?)').run(transaction.id, '2026-12-23 10:00:00')
    source.prepare("INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost) VALUES (?, 1, 'Current expense', 8)").run(day.id)
    const removed = source.prepare("INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost) VALUES (?, 2, 'Removed expense', 3)").run(day.id)
    source.prepare('DELETE FROM daily_expenses WHERE id = ?').run(Number(removed.lastInsertRowid))

    const sourceDevice = source.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as { setting_value: string }
    const sourceSequence = source.prepare('SELECT next_sequence FROM sync_device_counters WHERE device_id = ?').get(sourceDevice.setting_value) as { next_sequence: number }
    const snapshot = createSyncBootstrapSnapshot(source)
    assert.equal(snapshot.sourceLastSequence, sourceSequence.next_sequence)
    const localDevice = receiver.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as { setting_value: string }
    const localSequence = receiver.prepare('SELECT next_sequence FROM sync_device_counters WHERE device_id = ?').get(localDevice.setting_value) as { next_sequence: number }
    registerApprovedBootstrapPeer(receiver, snapshot.sourceDeviceId)
    const result = importSyncBootstrapSnapshot(receiver, snapshot)

    assert.deepEqual(result, {
      snapshotId: snapshot.snapshotId,
      businessDays: 1,
      transactions: 1,
      expenses: 1,
      payments: 1,
      orders: 0,
      tombstones: 1
    })
    const imported = receiver.prepare(`
      SELECT t.sync_id, t.amount_paid, t.opening_paid_balance,
        d.sync_id AS day_sync_id, t.business_day_id
      FROM daily_transactions t JOIN business_days d ON d.id = t.business_day_id
    `).get() as { sync_id: string; amount_paid: number; opening_paid_balance: number; day_sync_id: string; business_day_id: number }
    assert.equal(imported.amount_paid, 15)
    assert.equal(imported.opening_paid_balance, 10)
    assert.equal(imported.day_sync_id, (source.prepare('SELECT sync_id FROM business_days').get() as { sync_id: string }).sync_id)
    assert.equal((receiver.prepare('SELECT SUM(amount) AS total FROM bill_payments').get() as { total: number }).total, 5)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_tombstones').get() as { count: number }).count, 1)
    const sourceBaseline = receiver.prepare('SELECT last_server_sequence, sync_status FROM sync_state WHERE device_id = ?').get(snapshot.sourceDeviceId) as { last_server_sequence: number; sync_status: string }
    const sourcePeer = receiver.prepare('SELECT status FROM devices WHERE id = ?').get(snapshot.sourceDeviceId) as { status: string }
    assert.equal(sourceBaseline.last_server_sequence, snapshot.sourceLastSequence)
    assert.equal(sourceBaseline.sync_status, 'bootstrap_review_required')
    assert.equal(sourcePeer.status, 'active')
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }).count, 0)

    // After administrator approval/pairing activates the source peer, its first
    // post-snapshot change must be exactly the next sequence after the baseline.
    receiver.prepare("UPDATE devices SET status = 'active' WHERE id = ?").run(snapshot.sourceDeviceId)
    source.prepare("INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost) VALUES (?, 3, 'Added after bootstrap', 12)").run(day.id)
    const outgoing = source.prepare(`
      SELECT id, device_id, entity_type, entity_sync_id, operation, payload,
        protocol_version, device_sequence, entity_version, origin_device_id
      FROM sync_queue WHERE device_sequence = ?
    `).get(snapshot.sourceLastSequence + 1) as {
      id: string; device_id: string; entity_type: string; entity_sync_id: string
      operation: string; payload: string; protocol_version: number
      device_sequence: number; entity_version: number; origin_device_id: string
    }
    assert.ok(outgoing)
    assert.equal(outgoing.device_sequence, snapshot.sourceLastSequence + 1)
    const applied = applyIncomingSyncChange(receiver, {
      changeId: outgoing.id,
      originDeviceId: outgoing.origin_device_id,
      deviceSequence: outgoing.device_sequence,
      protocolVersion: outgoing.protocol_version,
      entityType: outgoing.entity_type as IncomingSyncChange['entityType'],
      entitySyncId: outgoing.entity_sync_id,
      operation: outgoing.operation as IncomingSyncChange['operation'],
      entityVersion: outgoing.entity_version,
      payload: JSON.parse(outgoing.payload) as Record<string, unknown>
    })
    assert.equal(applied.status, 'applied')
    assert.equal(applied.lastSequence, snapshot.sourceLastSequence + 1)
    assert.equal((receiver.prepare("SELECT COUNT(*) AS count FROM daily_expenses WHERE used_for = 'Added after bootstrap'").get() as { count: number }).count, 1)
    assert.equal((receiver.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as { setting_value: string }).setting_value, localDevice.setting_value)
    assert.equal((receiver.prepare('SELECT next_sequence FROM sync_device_counters WHERE device_id = ?').get(localDevice.setting_value) as { next_sequence: number }).next_sequence, localSequence.next_sequence)
    assert.equal((receiver.prepare('SELECT phone FROM business_profile WHERE id = 1').get() as { phone: string }).phone, '+251900000000')
    assert.equal((receiver.prepare('SELECT logo_path FROM business_profile WHERE id = 1').get() as { logo_path: string }).logo_path, '')
    assert.throws(() => importSyncBootstrapSnapshot(receiver, snapshot), /no business history|already has business profile data/)
  } finally {
    source.close()
    receiver.close()
  }
})

test('bootstrap rejects tampered snapshots and receivers with existing business history', () => {
  const source = createDatabase()
  const receiver = createDatabase()
  try {
    source.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2018, 1, 1)').run()
    const snapshot = createSyncBootstrapSnapshot(source)
    const tampered = { ...snapshot, businessDays: [] }
    assert.throws(() => importSyncBootstrapSnapshot(receiver, tampered), /integrity check failed/)

    receiver.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2018, 1, 2)').run()
    assert.throws(() => importSyncBootstrapSnapshot(receiver, snapshot), /no business history/)
  } finally {
    source.close()
    receiver.close()
  }
})

test('failed bootstrap import rolls back all records and resets apply guard', () => {
  const source = createDatabase()
  const receiver = createDatabase()
  try {
    source.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2018, 1, 1)').run()
    const day = source.prepare('SELECT id FROM business_days').get() as { id: number }
    source.prepare("INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost) VALUES (?, 1, 'Trigger failure', 5)").run(day.id)
    const snapshot = createSyncBootstrapSnapshot(source)
    registerApprovedBootstrapPeer(receiver, snapshot.sourceDeviceId)
    receiver.exec(`
      CREATE TRIGGER fail_bootstrap_expense
      BEFORE INSERT ON daily_expenses
      BEGIN
        SELECT RAISE(ABORT, 'forced bootstrap failure');
      END;
    `)
    assert.throws(() => importSyncBootstrapSnapshot(receiver, snapshot), /forced bootstrap failure/)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM business_days').get() as { count: number }).count, 0)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_bootstrap_imports').get() as { count: number }).count, 0)
    assert.equal((receiver.prepare('SELECT active FROM sync_apply_context WHERE id = 1').get() as { active: number }).active, 0)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }).count, 0)
  } finally {
    source.close()
    receiver.close()
  }
})


test('encrypted bootstrap package round-trips without exposing plaintext records', () => {
  const source = createDatabase()
  try {
    source.prepare("UPDATE business_profile SET business_name = 'Private Business Name' WHERE id = 1").run()
    source.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2018, 1, 1)').run()
    const snapshot = createSyncBootstrapSnapshot(source)
    const key = createSyncBootstrapEncryptionKey()
    const encrypted = encryptSyncBootstrapPackage(snapshot, key)
    const encryptedText = encrypted.toString('utf8')

    assert.equal(encryptedText.includes('Private Business Name'), false)
    assert.equal(encryptedText.includes(snapshot.sourceDeviceId), false)
    assert.deepEqual(decryptSyncBootstrapPackage(encrypted, key), snapshot)
    assert.equal(key.length, 32)
  } finally {
    source.close()
  }
})

test('encrypted bootstrap package rejects incorrect keys and altered authentication tags', () => {
  const source = createDatabase()
  try {
    const snapshot = createSyncBootstrapSnapshot(source)
    const key = createSyncBootstrapEncryptionKey()
    const encrypted = encryptSyncBootstrapPackage(snapshot, key)
    const wrongKey = createSyncBootstrapEncryptionKey()
    assert.throws(() => decryptSyncBootstrapPackage(encrypted, wrongKey), /authentication failed/)

    const envelope = JSON.parse(encrypted.toString('utf8')) as { authTag: string }
    const first = envelope.authTag[0]
    envelope.authTag = (first === 'A' ? 'B' : 'A') + envelope.authTag.slice(1)
    const altered = Buffer.from(JSON.stringify(envelope), 'utf8')
    assert.throws(() => decryptSyncBootstrapPackage(altered, key), /authentication failed/)
  } finally {
    source.close()
  }
})


test('device pairing authenticates both devices and derives the same session key', () => {
  const receiverId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const sourceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const now = 1_800_000_000_000
  const offer = createSyncPairingOffer(receiverId, now)
  const source = createSyncPairingResponse(offer.offer, offer.pairingCode, sourceId, now)
  const receiver = acceptSyncPairingResponse(offer.state, source.response, now)
  const sourceFinish = verifySyncPairingConfirmation(source.state, receiver.confirmation)
  const receiverKey = completeSyncPairing(receiver.state, sourceFinish.acknowledgement)

  assert.equal(sourceFinish.sessionKey.length, 32)
  assert.deepEqual(receiverKey, sourceFinish.sessionKey)
  assert.equal(offer.state.consumed, true)
  assert.equal(source.state.consumed, true)
  assert.equal(receiver.state.consumed, true)
  sourceFinish.sessionKey.fill(0)
  receiverKey.fill(0)
})

test('device pairing rejects incorrect one-time codes and consumes the offer', () => {
  const receiverId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const sourceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const now = 1_800_000_000_000
  const offer = createSyncPairingOffer(receiverId, now)
  const wrongCode = Buffer.alloc(32, 7).toString('base64url')
  const source = createSyncPairingResponse(offer.offer, wrongCode, sourceId, now)

  assert.throws(() => acceptSyncPairingResponse(offer.state, source.response, now), /authentication failed/)
  assert.throws(() => acceptSyncPairingResponse(offer.state, source.response, now), /already been used/)
})

test('device pairing rejects expired offers and altered response proofs', () => {
  const receiverId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const sourceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const now = 1_800_000_000_000
  const expired = createSyncPairingOffer(receiverId, now, 30_000)
  assert.throws(
    () => createSyncPairingResponse(expired.offer, expired.pairingCode, sourceId, now + 30_001),
    /expired/
  )

  const offer = createSyncPairingOffer(receiverId, now)
  const source = createSyncPairingResponse(offer.offer, offer.pairingCode, sourceId, now)
  const altered = { ...source.response, proof: (source.response.proof[0] === 'A' ? 'B' : 'A') + source.response.proof.slice(1) }
  assert.throws(() => acceptSyncPairingResponse(offer.state, altered, now), /authentication failed/)
  assert.throws(() => acceptSyncPairingResponse(offer.state, source.response, now), /already been used/)
})


test('device credentials are registered as pending and require explicit approval', () => {
  const db = createDatabase()
  try {
    const deviceId = (db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as { setting_value: string }).setting_value
    const pair = generateKeyPairSync('ed25519')
    const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    const credential = registerDeviceCredential(db, deviceId, publicKey)
    assert.equal(credential.status, 'pending')
    assert.equal((db.prepare('SELECT status FROM device_credentials WHERE credential_id = ?').get(credential.credentialId) as { status: string }).status, 'pending')
    activateDeviceCredential(db, credential.credentialId, '2026-12-23T12:00:00.000Z')
    assert.equal((db.prepare('SELECT status FROM device_credentials WHERE credential_id = ?').get(credential.credentialId) as { status: string }).status, 'active')
    assert.throws(() => activateDeviceCredential(db, credential.credentialId), /Only a pending/)
  } finally {
    db.close()
  }
})

test('device credential registry rejects non-Ed25519 keys and duplicate active credentials', () => {
  const db = createDatabase()
  try {
    const deviceId = (db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as { setting_value: string }).setting_value
    const ed = generateKeyPairSync('ed25519')
    const credential = registerDeviceCredential(db, deviceId, ed.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'))
    activateDeviceCredential(db, credential.credentialId)
    const other = generateKeyPairSync('ed25519')
    const second = registerDeviceCredential(db, deviceId, other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'))
    assert.throws(() => activateDeviceCredential(db, second.credentialId), /already has an active/)
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 })
    assert.throws(
      () => registerDeviceCredential(db, deviceId, rsa.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')),
      /must use Ed25519/
    )
  } finally {
    db.close()
  }
})

test('paired-device registration and approval require an active administrator and reject altered identities', () => {
  const db = createDatabase()
  try {
    const staff = Number(db.prepare(
      "INSERT INTO users(username, password_hash, role, app_role, is_active) VALUES ('syncstaff', 'test-hash', 'staff', 'cashier', 1)"
    ).run().lastInsertRowid)
    const admin = Number(db.prepare(
      "INSERT INTO users(username, password_hash, role, app_role, is_active) VALUES ('syncadmin2', 'test-hash', 'admin', 'admin', 1)"
    ).run().lastInsertRowid)
    const peerId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    const pair = generateKeyPairSync('ed25519')
    const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    const fingerprint = createHash('sha256').update(Buffer.from(publicKeyDerBase64, 'base64')).digest('hex')
    const identity = {
      deviceId: peerId,
      publicKeyDerBase64,
      keyFingerprint: fingerprint,
      pendingApprovalRequired: true as const
    }
    assert.throws(
      () => registerAuthenticatedPairingPeer(db, identity, 'Peer computer', staff),
      /Only an active administrator/
    )
    assert.throws(
      () => registerAuthenticatedPairingPeer(db, { ...identity, keyFingerprint: '0'.repeat(64) }, 'Peer computer', admin),
      /fingerprint does not match/
    )
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM devices WHERE id = ?').get(peerId) as { count: number }).count, 0)

    const pending = registerAuthenticatedPairingPeer(db, identity, 'Peer computer', admin)
    assert.throws(() => approvePairedDevice(db, pending.credentialId, staff), /Only an active administrator/)
    db.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(admin)
    assert.throws(() => approvePairedDevice(db, pending.credentialId, admin), /Only an active administrator/)
    assert.equal((db.prepare('SELECT status FROM device_credentials WHERE credential_id = ?').get(pending.credentialId) as { status: string }).status, 'pending')
    assert.equal((db.prepare('SELECT status FROM devices WHERE id = ?').get(peerId) as { status: string }).status, 'pending_approval')

    db.prepare('UPDATE users SET is_active = 1 WHERE id = ?').run(admin)
    const bootstrapPeerId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Bootstrap source', 'bootstrap_pending')").run(bootstrapPeerId)
    const bootstrapIdentity = { ...identity, deviceId: bootstrapPeerId }
    assert.throws(
      () => registerAuthenticatedPairingPeer(db, bootstrapIdentity, 'Bootstrap source', admin),
      /already registered/
    )
    assert.equal((db.prepare('SELECT status FROM devices WHERE id = ?').get(bootstrapPeerId) as { status: string }).status, 'bootstrap_pending')
  } finally {
    db.close()
  }
})

test('device revocation disables the peer and permanently revokes its credentials', () => {
  const db = createDatabase()
  try {
    const deviceId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Office Laptop', 'active')").run(deviceId)
    const pair = generateKeyPairSync('ed25519')
    const credential = registerDeviceCredential(db, deviceId, pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'))
    activateDeviceCredential(db, credential.credentialId)
    revokeDevice(db, deviceId, 'Device replaced', '2026-12-23T12:05:00.000Z')
    assert.equal((db.prepare('SELECT status FROM devices WHERE id = ?').get(deviceId) as { status: string }).status, 'revoked')
    assert.equal((db.prepare('SELECT status FROM device_credentials WHERE credential_id = ?').get(credential.credentialId) as { status: string }).status, 'revoked')
    assert.equal((db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?').get(deviceId) as { sync_status: string }).sync_status, 'revoked')
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM device_revocation_events WHERE device_id = ?').get(deviceId) as { count: number }).count, 1)
    assert.throws(() => revokeDevice(db, (db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as { setting_value: string }).setting_value, 'self revoke'), /cannot revoke its own/)
    const next = generateKeyPairSync('ed25519')
    assert.throws(
      () => registerDeviceCredential(db, deviceId, next.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')),
      /cannot be paired again/
    )
  } finally {
    db.close()
  }
})


function createMockSecureStorage(available = true): SecureStorageAdapter {
  return {
    isAsyncEncryptionAvailable: async () => available,
    getSelectedStorageBackend: () => process.platform === 'linux' ? 'gnome_libsecret' : 'dpapi',
    encryptStringAsync: async (value: string) => Buffer.from(`test-encrypted:${Buffer.from(value, 'utf8').toString('base64')}`, 'utf8'),
    decryptStringAsync: async (value: Buffer) => {
      const encoded = value.toString('utf8')
      if (!encoded.startsWith('test-encrypted:')) throw new Error('invalid test ciphertext')
      return { result: Buffer.from(encoded.slice('test-encrypted:'.length), 'base64').toString('utf8'), shouldReEncrypt: false }
    }
  }
}

test('local device signing key is encrypted at rest and reused across application starts', async () => {
  const db = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-device-key-'))
  try {
    const storage = createMockSecureStorage()
    const first = await ensureLocalDeviceSigningKey(db, storage, join(directory, 'secure-sync'))
    const keyFile = join(directory, 'secure-sync', 'device-signing-key.json')
    const stored = readFileSync(keyFile, 'utf8')
    assert.equal(stored.includes('BEGIN PRIVATE KEY'), false)
    const second = await ensureLocalDeviceSigningKey(db, storage, join(directory, 'secure-sync'))
    assert.equal(second.deviceId, first.deviceId)
    assert.equal(second.credentialId, first.credentialId)
    assert.equal(second.keyFingerprint, first.keyFingerprint)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM device_credentials WHERE device_id = ? AND status = ?').get(first.deviceId, 'active') as { count: number }).count, 1)
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('local signing key setup fails closed when OS encryption is unavailable', async () => {
  const db = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-no-secure-store-'))
  const target = join(directory, 'secure-sync')
  try {
    await assert.rejects(
      async () => await ensureLocalDeviceSigningKey(db, createMockSecureStorage(false), target),
      /OS-backed secure storage is unavailable/
    )
    assert.equal(existsSync(target), false)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM device_credentials').get() as { count: number }).count, 0)
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('local signing key setup rejects weak storage backends and tampered key files', async () => {
  const db = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-invalid-secure-store-'))
  try {
    const weak = {
      ...createMockSecureStorage(),
      getSelectedStorageBackend: () => 'basic_text'
    }
    await assert.rejects(
      async () => await ensureLocalDeviceSigningKey(db, weak, join(directory, 'weak'), 'linux'),
      /not sufficiently protected/
    )
    const secure = createMockSecureStorage()
    const info = await ensureLocalDeviceSigningKey(db, secure, join(directory, 'secure'))
    const keyFile = join(directory, 'secure', 'device-signing-key.json')
    const envelope = JSON.parse(readFileSync(keyFile, 'utf8')) as { encryptedPrivateKeyBase64: string }
    envelope.encryptedPrivateKeyBase64 = Buffer.from('tampered').toString('base64')
    writeFileSync(keyFile, JSON.stringify(envelope), 'utf8')
    await assert.rejects(
      async () => await ensureLocalDeviceSigningKey(db, secure, join(directory, 'secure')),
      /cannot be decrypted/
    )
    assert.ok(info.keyFingerprint)
    rmSync(keyFile)
    await assert.rejects(
      async () => await ensureLocalDeviceSigningKey(db, secure, join(directory, 'secure')),
      /private key file is missing/
    )
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})



test('pairing identity proofs bind the device, stage and exact transcript', async () => {
  const db = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-pairing-identity-'))
  try {
    const storage = createMockSecureStorage()
    const identity = await ensureLocalDeviceSigningKey(db, storage, join(directory, 'source'))
    const transcript = Buffer.from(JSON.stringify([
      'BMC-SYNC-PAIRING', 1, 'offer-123', identity.deviceId,
      'source-device', 'receiver-nonce', 'source-nonce'
    ]), 'utf8')
    const proof = await createPairingIdentityProof(
      db, storage, join(directory, 'source'), 'response', transcript
    )

    assert.equal(
      verifyPairingIdentityProof(proof, 'response', transcript, identity.deviceId),
      true
    )
    assert.equal(
      verifyPairingIdentityProof(proof, 'offer', transcript, identity.deviceId),
      false
    )
    assert.equal(
      verifyPairingIdentityProof(proof, 'response', Buffer.from('altered transcript'), identity.deviceId),
      false
    )
    assert.equal(
      verifyPairingIdentityProof(proof, 'response', transcript, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'),
      false
    )
    assert.equal(
      verifyPairingIdentityProof(proof, 'response', transcript, undefined as unknown as string),
      false
    )
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('registered pairing identity proofs require an active matching credential', async () => {
  const sourceDb = createDatabase()
  const receiverDb = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-trusted-pairing-identity-'))
  try {
    const storage = createMockSecureStorage()
    const identity = await ensureLocalDeviceSigningKey(sourceDb, storage, join(directory, 'source'))
    const transcript = Buffer.from('complete pairing transcript', 'utf8')
    const proof = await createPairingIdentityProof(
      sourceDb, storage, join(directory, 'source'), 'confirmation', transcript
    )

    receiverDb.prepare(
      "INSERT INTO devices(id, device_name, status) VALUES (?, 'New Peer', 'active')"
    ).run(identity.deviceId)
    const credential = registerDeviceCredential(
      receiverDb, identity.deviceId, identity.publicKeyDerBase64
    )
    assert.equal(
      verifyRegisteredPairingIdentityProof(receiverDb, proof, 'confirmation', transcript),
      false
    )

    activateDeviceCredential(receiverDb, credential.credentialId)
    assert.equal(
      verifyRegisteredPairingIdentityProof(receiverDb, proof, 'confirmation', transcript),
      true
    )
    revokeDevice(receiverDb, identity.deviceId, 'Pairing trust revoked')
    assert.equal(
      verifyRegisteredPairingIdentityProof(receiverDb, proof, 'confirmation', transcript),
      false
    )
  } finally {
    sourceDb.close()
    receiverDb.close()
    rmSync(directory, { recursive: true, force: true })
  }
})



test('authenticated pairing binds all four handshake stages to permanent device identities', async () => {
  const receiverDb = createDatabase()
  const sourceDb = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-authenticated-pairing-'))
  try {
    const storage = createMockSecureStorage()
    const receiverDirectory = join(directory, 'receiver')
    const sourceDirectory = join(directory, 'source')
    const receiverIdentity = await ensureLocalDeviceSigningKey(receiverDb, storage, receiverDirectory)
    const sourceIdentity = await ensureLocalDeviceSigningKey(sourceDb, storage, sourceDirectory)

    const offered = await createAuthenticatedSyncPairingOffer(
      receiverDb, storage, receiverDirectory, receiverIdentity.deviceId
    )
    const responded = await createAuthenticatedSyncPairingResponse(
      sourceDb, storage, sourceDirectory, offered.offer, offered.pairingCode,
      sourceIdentity.deviceId
    )
    const accepted = await acceptAuthenticatedSyncPairingResponse(
      receiverDb, storage, receiverDirectory, offered.state, responded.response
    )
    const acknowledged = await verifyAuthenticatedSyncPairingConfirmation(
      sourceDb, storage, sourceDirectory, responded.state, accepted.confirmation
    )
    const completed = completeAuthenticatedSyncPairing(
      accepted.state, acknowledged.acknowledgement
    )

    assert.deepEqual(completed.sessionKey, acknowledged.sessionKey)
    assert.equal(completed.peerIdentity.deviceId, sourceIdentity.deviceId)
    assert.equal(completed.peerIdentity.keyFingerprint, sourceIdentity.keyFingerprint)
    assert.equal(completed.peerIdentity.pendingApprovalRequired, true)
    assert.equal(responded.state.peerIdentity.deviceId, receiverIdentity.deviceId)
    assert.equal(responded.state.peerIdentity.pendingApprovalRequired, true)
    assert.equal((receiverDb.prepare('SELECT COUNT(*) AS count FROM devices WHERE id = ?').get(sourceIdentity.deviceId) as { count: number }).count, 0)
    assert.equal((sourceDb.prepare('SELECT COUNT(*) AS count FROM devices WHERE id = ?').get(receiverIdentity.deviceId) as { count: number }).count, 0)

    const admin = Number(receiverDb.prepare(
      "INSERT INTO users(username, password_hash, role, app_role, is_active) VALUES ('syncadmin', 'test-hash', 'admin', 'admin', 1)"
    ).run().lastInsertRowid)
    const pending = registerAuthenticatedPairingPeer(
      receiverDb, completed.peerIdentity, 'Office Laptop', admin, '2026-12-23T12:00:00.000Z'
    )
    assert.equal(pending.status, 'pending')
    assert.equal((receiverDb.prepare('SELECT status FROM devices WHERE id = ?').get(sourceIdentity.deviceId) as { status: string }).status, 'pending_approval')
    assert.equal((receiverDb.prepare('SELECT status FROM device_credentials WHERE credential_id = ?').get(pending.credentialId) as { status: string }).status, 'pending')
    assert.equal((receiverDb.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?').get(sourceIdentity.deviceId) as { sync_status: string }).sync_status, 'pending_approval')

    approvePairedDevice(receiverDb, pending.credentialId, admin, '2026-12-23T12:01:00.000Z')
    assert.equal((receiverDb.prepare('SELECT status FROM devices WHERE id = ?').get(sourceIdentity.deviceId) as { status: string }).status, 'active')
    assert.equal((receiverDb.prepare('SELECT status FROM device_credentials WHERE credential_id = ?').get(pending.credentialId) as { status: string }).status, 'active')
    assert.equal((receiverDb.prepare('SELECT COUNT(*) AS count FROM audit_logs WHERE user_id = ? AND action IN (\'pairing-pending-approval\', \'pairing-approved\')').get(admin) as { count: number }).count, 2)
    completed.sessionKey.fill(0)
    acknowledged.sessionKey.fill(0)
  } finally {
    receiverDb.close()
    sourceDb.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('authenticated pairing rejects an altered identity proof without releasing a session key', async () => {
  const receiverDb = createDatabase()
  const sourceDb = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-authenticated-pairing-tamper-'))
  try {
    const storage = createMockSecureStorage()
    const receiverDirectory = join(directory, 'receiver')
    const sourceDirectory = join(directory, 'source')
    const receiverIdentity = await ensureLocalDeviceSigningKey(receiverDb, storage, receiverDirectory)
    const sourceIdentity = await ensureLocalDeviceSigningKey(sourceDb, storage, sourceDirectory)
    const offered = await createAuthenticatedSyncPairingOffer(
      receiverDb, storage, receiverDirectory, receiverIdentity.deviceId
    )
    const responded = await createAuthenticatedSyncPairingResponse(
      sourceDb, storage, sourceDirectory, offered.offer, offered.pairingCode,
      sourceIdentity.deviceId
    )
    const altered = {
      ...responded.response,
      identityProof: {
        ...responded.response.identityProof,
        transcriptSha256: '0'.repeat(64)
      }
    }
    await assert.rejects(
      () => acceptAuthenticatedSyncPairingResponse(
        receiverDb, storage, receiverDirectory, offered.state, altered
      ),
      /identity proof is invalid/
    )
    assert.equal(responded.state.responseState.consumed, false)
    responded.state.responseState.sessionKey.fill(0)
    responded.state.responseState.proofKey.fill(0)
  } finally {
    receiverDb.close()
    sourceDb.close()
    rmSync(directory, { recursive: true, force: true })
  }
})



test('authenticated pairing expires and clears the handshake before releasing a session key', async () => {
  const receiverDb = createDatabase()
  const sourceDb = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-authenticated-pairing-expiry-'))
  try {
    const storage = createMockSecureStorage()
    const receiverDirectory = join(directory, 'receiver')
    const sourceDirectory = join(directory, 'source')
    const receiverIdentity = await ensureLocalDeviceSigningKey(receiverDb, storage, receiverDirectory)
    const sourceIdentity = await ensureLocalDeviceSigningKey(sourceDb, storage, sourceDirectory)
    const now = 1_800_000_000_000
    const offered = await createAuthenticatedSyncPairingOffer(
      receiverDb, storage, receiverDirectory, receiverIdentity.deviceId, now, 30_000
    )
    const responded = await createAuthenticatedSyncPairingResponse(
      sourceDb, storage, sourceDirectory, offered.offer, offered.pairingCode,
      sourceIdentity.deviceId, now
    )
    const accepted = await acceptAuthenticatedSyncPairingResponse(
      receiverDb, storage, receiverDirectory, offered.state, responded.response, now
    )
    await assert.rejects(
      () => verifyAuthenticatedSyncPairingConfirmation(
        sourceDb, storage, sourceDirectory, responded.state, accepted.confirmation, now + 30_001
      ),
      /expired/
    )
    assert.equal(responded.state.responseState.consumed, true)
    assert.equal(responded.state.responseState.sessionKey.every((byte) => byte === 0), true)
  } finally {
    receiverDb.close()
    sourceDb.close()
    rmSync(directory, { recursive: true, force: true })
  }
})


test('device signatures verify on another database and fail after tampering or revocation', async () => {
  const sourceDb = createDatabase()
  const receiverDb = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-signature-key-'))
  try {
    const storage = createMockSecureStorage()
    const sourceIdentity = await ensureLocalDeviceSigningKey(
      sourceDb, storage, join(directory, 'source')
    )
    const message = Buffer.from('BMC authenticated device handshake message', 'utf8')
    const signature = await signLocalDeviceMessage(
      sourceDb, storage, join(directory, 'source'), message
    )

    receiverDb.prepare(
      "INSERT INTO devices(id, device_name, status) VALUES (?, 'Paired Source', 'active')"
    ).run(sourceIdentity.deviceId)
    const registered = registerDeviceCredential(
      receiverDb, sourceIdentity.deviceId, sourceIdentity.publicKeyDerBase64
    )
    activateDeviceCredential(receiverDb, registered.credentialId)

    assert.equal(
      verifyDeviceMessage(receiverDb, sourceIdentity.deviceId, message, signature),
      true
    )
    assert.ok((receiverDb.prepare(
      'SELECT last_authenticated_at FROM device_credentials WHERE credential_id = ?'
    ).get(registered.credentialId) as { last_authenticated_at: string | null }).last_authenticated_at)

    const altered = Buffer.from('BMC altered handshake message', 'utf8')
    assert.equal(
      verifyDeviceMessage(receiverDb, sourceIdentity.deviceId, altered, signature),
      false
    )
    receiverDb.prepare("UPDATE devices SET status = 'revoked' WHERE id = ?")
      .run(sourceIdentity.deviceId)
    assert.equal(
      verifyDeviceMessage(receiverDb, sourceIdentity.deviceId, message, signature),
      false
    )
  } finally {
    sourceDb.close()
    receiverDb.close()
    rmSync(directory, { recursive: true, force: true })
  }
})


test('pairing session managers complete a two-computer exchange and register both peers as pending', async () => {
  const receiverDb = createDatabase()
  const sourceDb = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-pairing-session-'))
  try {
    const storage = createMockSecureStorage()
    const receiverDirectory = join(directory, 'receiver')
    const sourceDirectory = join(directory, 'source')
    const receiverIdentity = await ensureLocalDeviceSigningKey(receiverDb, storage, receiverDirectory)
    const sourceIdentity = await ensureLocalDeviceSigningKey(sourceDb, storage, sourceDirectory)
    const receiverAdmin = Number(receiverDb.prepare(
      "INSERT INTO users(username, password_hash, role, app_role, is_active) VALUES ('pairreceiver', 'test-hash', 'admin', 'admin', 1)"
    ).run().lastInsertRowid)
    const sourceAdmin = Number(sourceDb.prepare(
      "INSERT INTO users(username, password_hash, role, app_role, is_active) VALUES ('pairsource', 'test-hash', 'admin', 'admin', 1)"
    ).run().lastInsertRowid)
    const now = 1_800_000_000_000
    const receiver = new SyncPairingSessionManager(receiverDb, storage, receiverDirectory)
    const source = new SyncPairingSessionManager(sourceDb, storage, sourceDirectory)

    const offered = await receiver.createOffer(now)
    assert.equal(offered.localDeviceId, receiverIdentity.deviceId)
    assert.equal(JSON.stringify(offered.offer).includes(offered.pairingCode), false)

    const responded = await source.createResponse(offered.offer, offered.pairingCode, now)
    assert.equal(responded.peer.deviceId, receiverIdentity.deviceId)
    assert.equal(responded.peer.keyFingerprint, receiverIdentity.keyFingerprint)

    const offerId = offered.offer.offer.offerId
    const accepted = await receiver.acceptResponse(offerId, responded.response, now)
    assert.equal(accepted.peer.deviceId, sourceIdentity.deviceId)
    assert.equal(accepted.peer.keyFingerprint, sourceIdentity.keyFingerprint)
    const receiverConfirmation = receiver.confirmResponseFingerprint(
      offerId, sourceIdentity.keyFingerprint, now
    )

    const acknowledged = await source.verifyConfirmation(
      offerId, receiverConfirmation, 'Receiver computer',
      receiverIdentity.keyFingerprint, sourceAdmin, now
    )
    assert.equal(acknowledged.registration.deviceId, receiverIdentity.deviceId)
    assert.equal(acknowledged.registration.status, 'pending')
    assert.equal(acknowledged.registration.approvalRequired, true)

    const receiverRegistration = await receiver.completeAcknowledgement(
      offerId, acknowledged.acknowledgement, 'Source computer',
      sourceIdentity.keyFingerprint, receiverAdmin, now
    )
    assert.equal(receiverRegistration.deviceId, sourceIdentity.deviceId)
    assert.equal(receiverRegistration.status, 'pending')

    for (const [db, peerId] of [
      [receiverDb, sourceIdentity.deviceId],
      [sourceDb, receiverIdentity.deviceId]
    ] as const) {
      assert.equal((db.prepare('SELECT status FROM devices WHERE id = ?').get(peerId) as { status: string }).status, 'pending_approval')
      assert.equal((db.prepare('SELECT status FROM device_credentials WHERE device_id = ?').get(peerId) as { status: string }).status, 'pending')
      assert.equal((db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?').get(peerId) as { sync_status: string }).sync_status, 'pending_approval')
    }

    await assert.rejects(
      () => getApprovedBootstrapPairingSecret(receiverDb, storage, sourceIdentity.deviceId),
      /until this peer is approved/
    )
    await assert.rejects(
      () => getApprovedBootstrapPairingSecret(sourceDb, storage, receiverIdentity.deviceId),
      /until this peer is approved/
    )

    approvePairedDevice(receiverDb, receiverRegistration.credentialId, receiverAdmin)
    approvePairedDevice(sourceDb, acknowledged.registration.credentialId, sourceAdmin)
    const receiverSecret = await getApprovedBootstrapPairingSecret(receiverDb, storage, sourceIdentity.deviceId)
    const sourceSecret = await getApprovedBootstrapPairingSecret(sourceDb, storage, receiverIdentity.deviceId)
    try {
      assert.equal(receiverSecret.length, 32)
      assert.deepEqual(receiverSecret, sourceSecret)
    } finally {
      receiverSecret.fill(0)
      sourceSecret.fill(0)
    }
  } finally {
    receiverDb.close()
    sourceDb.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('pairing session manager requires an exact out-of-band fingerprint confirmation', async () => {
  const receiverDb = createDatabase()
  const sourceDb = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-pairing-fingerprint-'))
  try {
    const storage = createMockSecureStorage()
    const receiverDirectory = join(directory, 'receiver')
    const sourceDirectory = join(directory, 'source')
    const receiverIdentity = await ensureLocalDeviceSigningKey(receiverDb, storage, receiverDirectory)
    const sourceIdentity = await ensureLocalDeviceSigningKey(sourceDb, storage, sourceDirectory)
    const sourceAdmin = Number(sourceDb.prepare(
      "INSERT INTO users(username, password_hash, role, app_role, is_active) VALUES ('pairadmin', 'test-hash', 'admin', 'admin', 1)"
    ).run().lastInsertRowid)
    const now = 1_800_000_000_000
    const receiver = new SyncPairingSessionManager(receiverDb, storage, receiverDirectory)
    const source = new SyncPairingSessionManager(sourceDb, storage, sourceDirectory)
    const offered = await receiver.createOffer(now)
    const responded = await source.createResponse(offered.offer, offered.pairingCode, now)
    await receiver.acceptResponse(offered.offer.offer.offerId, responded.response, now)
    await assert.rejects(
      () => receiver.completeAcknowledgement(offered.offer.offer.offerId, {} as never, 'Source computer', sourceIdentity.keyFingerprint, 0, now),
      /Verify the peer fingerprint/
    )
    assert.throws(
      () => receiver.confirmResponseFingerprint(offered.offer.offer.offerId, '0'.repeat(64), now),
      /fingerprint was not confirmed/
    )
    const receiverConfirmation = receiver.confirmResponseFingerprint(
      offered.offer.offer.offerId, sourceIdentity.keyFingerprint, now
    )

    await assert.rejects(
      () => source.verifyConfirmation(
        offered.offer.offer.offerId, receiverConfirmation, 'Receiver computer',
        '0'.repeat(64), sourceAdmin, now
      ),
      /fingerprint was not confirmed/
    )
    assert.equal((sourceDb.prepare('SELECT COUNT(*) AS count FROM devices WHERE id = ?').get(receiverIdentity.deviceId) as { count: number }).count, 0)
    const retried = await source.verifyConfirmation(
      offered.offer.offer.offerId, receiverConfirmation, 'Receiver computer',
      receiverIdentity.keyFingerprint, sourceAdmin, now
    )
    assert.equal(retried.registration.deviceId, receiverIdentity.deviceId)
    assert.equal(retried.registration.status, 'pending')
  } finally {
    receiverDb.close()
    sourceDb.close()
    rmSync(directory, { recursive: true, force: true })
  }
})


test('LAN peer transport keys are OS-encrypted, directional, and unavailable after peer revocation', async () => {
  const db = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-lan-key-vault-'))
  try {
    const storage = createMockSecureStorage()
    const local = await ensureLocalDeviceSigningKey(db, storage, join(directory, 'local'))
    const peerPair = generateKeyPairSync('ed25519')
    const peerId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Approved peer', 'active')").run(peerId)
    db.prepare("INSERT INTO sync_state(device_id, sync_status) VALUES (?, 'idle')").run(peerId)
    const peerCredential = registerDeviceCredential(
      db, peerId, peerPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    )
    activateDeviceCredential(db, peerCredential.credentialId)

    const sharedSecret = Buffer.alloc(32, 0x5a)
    try {
      const provisioned = await provisionLanPeerTransportKeys(
        db, storage, join(directory, 'local'), peerId, peerCredential.credentialId, sharedSecret
      )
      assert.equal(provisioned.peerDeviceId, peerId)
      const file = readFileSync(join(directory, 'local', 'lan-transport-keys.json'), 'utf8')
      assert.equal(file.includes(sharedSecret.toString('base64')), false)
      const loaded = await getLanPeerTransportKeys(db, storage, join(directory, 'local'), peerId)
      assert.equal(loaded.keyId, provisioned.keyId)
      assert.equal(loaded.localDeviceId, local.deviceId)
      assert.equal(loaded.peerCredentialId, peerCredential.credentialId)
      assert.equal(loaded.peerFingerprint, peerCredential.keyFingerprint)
      assert.equal(loaded.outgoingKey.length, 32)
      assert.equal(loaded.incomingKey.length, 32)
      assert.notDeepEqual(loaded.outgoingKey, loaded.incomingKey)
      loaded.outgoingKey.fill(0)
      loaded.incomingKey.fill(0)

      revokeDevice(db, peerId, 'test revocation')
      await assert.rejects(
        () => getLanPeerTransportKeys(db, storage, join(directory, 'local'), peerId),
        /approved, active device/
      )
    } finally {
      sharedSecret.fill(0)
    }
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('LAN transport key provisioning rejects pending peers and recovery-review states', async () => {
  const db = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-lan-key-gate-'))
  try {
    const storage = createMockSecureStorage()
    const local = await ensureLocalDeviceSigningKey(db, storage, join(directory, 'local'))
    const peerPair = generateKeyPairSync('ed25519')
    const peerId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
    db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Pending peer', 'pending_approval')").run(peerId)
    db.prepare("INSERT INTO sync_state(device_id, sync_status) VALUES (?, 'pending_approval')").run(peerId)
    const peerCredential = registerDeviceCredential(
      db, peerId, peerPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
    )
    const secret = Buffer.alloc(32, 0x33)
    try {
      await assert.rejects(
        () => provisionLanPeerTransportKeys(
          db, storage, join(directory, 'local'), peerId, peerCredential.credentialId, secret
        ),
        /approved, active device/
      )
      db.prepare("UPDATE devices SET status = 'active' WHERE id = ?").run(peerId)
      db.prepare("UPDATE device_credentials SET status = 'active', activated_at = CURRENT_TIMESTAMP WHERE credential_id = ?").run(peerCredential.credentialId)
      db.prepare("UPDATE sync_state SET sync_status = 'recovery_required' WHERE device_id = ?").run(peerId)
      await assert.rejects(
        () => provisionLanPeerTransportKeys(
          db, storage, join(directory, 'local'), peerId, peerCredential.credentialId, secret
        ),
        /approved, active device/
      )
      assert.ok(local.deviceId)
    } finally {
      secret.fill(0)
    }
  } finally {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  }
})


test('approved devices exchange and store matching LAN transport keys without exposing the secret', async () => {
  const dbA = createDatabase()
  const dbB = createDatabase()
  const directory = mkdtempSync(join(tmpdir(), 'bmc-lan-exchange-session-'))
  try {
    const storageA = createMockSecureStorage()
    const storageB = createMockSecureStorage()
    const pathA = join(directory, 'device-a')
    const pathB = join(directory, 'device-b')
    const localA = await ensureLocalDeviceSigningKey(dbA, storageA, pathA)
    const localB = await ensureLocalDeviceSigningKey(dbB, storageB, pathB)

    dbA.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Device B', 'active')").run(localB.deviceId)
    dbB.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Device A', 'active')").run(localA.deviceId)
    dbA.prepare("INSERT INTO sync_state(device_id, sync_status) VALUES (?, 'idle')").run(localB.deviceId)
    dbB.prepare("INSERT INTO sync_state(device_id, sync_status) VALUES (?, 'idle')").run(localA.deviceId)
    const peerA = registerDeviceCredential(dbB, localA.deviceId, localA.publicKeyDerBase64)
    const peerB = registerDeviceCredential(dbA, localB.deviceId, localB.publicKeyDerBase64)
    activateDeviceCredential(dbA, peerB.credentialId)
    activateDeviceCredential(dbB, peerA.credentialId)
    dbA.prepare("UPDATE devices SET status = 'active' WHERE id = ?").run(localB.deviceId)
    dbB.prepare("UPDATE devices SET status = 'active' WHERE id = ?").run(localA.deviceId)

    const managerA = new LanKeyExchangeSessionManager(dbA, storageA, pathA)
    const managerB = new LanKeyExchangeSessionManager(dbB, storageB, pathB)

    const offered = await managerA.createOffer()
    const responded = await managerB.createResponse(offered.offer)
    const confirmed = await managerA.acceptResponse(
      offered.offer.exchangeId, responded.response
    )
    const completed = await managerB.completeResponse(
      offered.offer.exchangeId, confirmed.confirmation
    )
    const storedA = await managerA.verifyAcknowledgement(
      offered.offer.exchangeId, completed.acknowledgement
    )

    assert.equal(completed.stored.success, true)
    assert.equal(storedA.success, true)
    assert.equal(completed.stored.peerDeviceId, localA.deviceId)
    assert.equal(storedA.peerDeviceId, localB.deviceId)

    const keysA = await getLanPeerTransportKeys(dbA, storageA, pathA, localB.deviceId)
    const keysB = await getLanPeerTransportKeys(dbB, storageB, pathB, localA.deviceId)
    assert.deepEqual(keysA.outgoingKey, keysB.incomingKey)
    assert.deepEqual(keysA.incomingKey, keysB.outgoingKey)
    assert.notDeepEqual(keysA.outgoingKey, keysA.incomingKey)
    keysA.outgoingKey.fill(0)
    keysA.incomingKey.fill(0)
    keysB.outgoingKey.fill(0)
    keysB.incomingKey.fill(0)
  } finally {
    dbA.close()
    dbB.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('manual orders require valid customer details and record acceptance identity', () => {
  const db = createDatabase()
  try {
    const admin = db.prepare(
      "INSERT INTO users (username, password_hash, role) VALUES ('orders-admin', 'test-hash', 'admin')"
    ).run()
    const adminId = Number(admin.lastInsertRowid)

    const inserted = db.prepare(`
      INSERT INTO orders (customer_name, item_description, quantity, created_by)
      VALUES ('Customer One', 'Movie download', 2, ?)
    `).run(adminId)
    const orderId = Number(inserted.lastInsertRowid)
    const pending = db.prepare('SELECT status, accepted_by, accepted_at FROM orders WHERE id = ?').get(orderId) as {
      status: string; accepted_by: number | null; accepted_at: string | null
    }
    assert.equal(pending.status, 'pending')
    assert.equal(pending.accepted_by, null)
    assert.equal(pending.accepted_at, null)

    assert.throws(() => db.prepare(`
      INSERT INTO orders (customer_name, item_description, quantity, created_by)
      VALUES ('Invalid quantity', 'Test', 0, ?)
    `).run(adminId))

    assert.throws(() => db.prepare(`
      UPDATE orders SET status = 'accepted' WHERE id = ?
    `).run(orderId))

    db.prepare(`
      UPDATE orders SET status = 'accepted', accepted_by = ?, accepted_at = CURRENT_TIMESTAMP
      WHERE id = ? AND status = 'pending'
    `).run(adminId, orderId)
    const accepted = db.prepare('SELECT status, accepted_by, accepted_at FROM orders WHERE id = ?').get(orderId) as {
      status: string; accepted_by: number | null; accepted_at: string | null
    }
    assert.equal(accepted.status, 'accepted')
    assert.equal(accepted.accepted_by, adminId)
    assert.ok(accepted.accepted_at)
  } finally {
    db.close()
  }
})


test('outgoing sync delivery waits for approved bootstrap, retries safely, and acknowledges in sequence', () => {
  const db = createDatabase()
  try {
    const peerId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    registerSyncPeer(db, peerId)
    db.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2022, 1, 1)').run()
    const queued = db.prepare("SELECT id, device_sequence FROM sync_queue WHERE entity_type = 'business_day'").get() as { id: string; device_sequence: number }

    assert.throws(
      () => claimNextSyncDelivery(db, peerId),
      /approved initial bootstrap/
    )
    markSyncPeerBootstrapReady(db, peerId, 0)

    const now = new Date()
    const first = claimNextSyncDelivery(db, peerId, { now })
    assert.ok(first)
    assert.equal(first.changeId, queued.id)
    assert.equal(first.deviceSequence, 1)
    assert.equal(first.entityType, 'business_day')
    assert.equal(first.payload.ethiopianYear, 2022)

    assert.equal(failSyncDelivery(db, peerId, first.changeId, 'temporary network failure', { now, retryDelayMs: 1000 }), 1000)
    assert.equal(claimNextSyncDelivery(db, peerId, { now }), null)

    const retried = claimNextSyncDelivery(db, peerId, { now: new Date(now.getTime() + 1001) })
    assert.ok(retried)
    assert.equal(retried.changeId, first.changeId)
    const attempts = db.prepare(
      'SELECT attempt_count FROM sync_deliveries WHERE peer_device_id = ? AND change_id = ?'
    ).get(peerId, first.changeId) as { attempt_count: number }
    assert.equal(attempts.attempt_count, 2)

    acknowledgeSyncDelivery(db, peerId, retried.changeId)
    acknowledgeSyncDelivery(db, peerId, retried.changeId)
    assert.equal(claimNextSyncDelivery(db, peerId, { now: new Date(now.getTime() + 2000) }), null)
    const delivery = db.prepare(
      'SELECT delivery_status FROM sync_deliveries WHERE peer_device_id = ? AND change_id = ?'
    ).get(peerId, first.changeId) as { delivery_status: string }
    const queue = db.prepare('SELECT sync_status FROM sync_queue WHERE id = ?').get(first.changeId) as { sync_status: string }
    assert.equal(delivery.delivery_status, 'acknowledged')
    assert.equal(queue.sync_status, 'synced')
  } finally {
    db.close()
  }
})

test('outgoing sync delivery respects bootstrap baselines and waits for every ready peer', () => {
  const db = createDatabase()
  try {
    const peerA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const peerB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
    registerSyncPeer(db, peerA)
    registerSyncPeer(db, peerB)

    db.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2022, 1, 1)').run()
    const baselineEvent = db.prepare("SELECT id FROM sync_queue WHERE entity_type = 'business_day'").get() as { id: string }
    markSyncPeerBootstrapReady(db, peerA, 1)
    markSyncPeerBootstrapReady(db, peerB, 1)

    db.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day) VALUES (2022, 1, 2)').run()
    const laterEvent = db.prepare("SELECT id, device_sequence FROM sync_queue WHERE entity_type = 'business_day' ORDER BY device_sequence DESC LIMIT 1").get() as { id: string; device_sequence: number }
    const now = new Date()

    const firstA = claimNextSyncDelivery(db, peerA, { now })
    assert.ok(firstA)
    assert.equal(firstA.changeId, laterEvent.id)
    assert.equal(firstA.deviceSequence, 2)
    acknowledgeSyncDelivery(db, peerA, firstA.changeId)

    const afterA = db.prepare('SELECT sync_status FROM sync_queue WHERE id = ?').get(laterEvent.id) as { sync_status: string }
    assert.equal(afterA.sync_status, 'pending')

    const firstB = claimNextSyncDelivery(db, peerB, { now })
    assert.ok(firstB)
    assert.equal(firstB.changeId, laterEvent.id)
    acknowledgeSyncDelivery(db, peerB, firstB.changeId)

    const afterBoth = db.prepare('SELECT sync_status FROM sync_queue WHERE id = ?').get(laterEvent.id) as { sync_status: string }
    assert.equal(afterBoth.sync_status, 'synced')
    const skipped = db.prepare('SELECT COUNT(*) AS count FROM sync_deliveries WHERE change_id = ?').get(baselineEvent.id) as { count: number }
    assert.equal(skipped.count, 0)
  } finally {
    db.close()
  }
})


test('bootstrap snapshot imports atomically into an empty receiver and preserves its local identity', () => {
  const source = createDatabase()
  const receiver = createDatabase()
  try {
    const sourceIdentity = captureLocalSyncIdentity(source)
    const receiverIdentity = captureLocalSyncIdentity(receiver)
    const snapshot = createSyncBootstrapSnapshot(source)
    registerApprovedBootstrapPeer(receiver, snapshot.sourceDeviceId)
    const result = importSyncBootstrapSnapshot(receiver, snapshot)

    assert.equal(result.snapshotId, snapshot.snapshotId)
    assert.equal(result.businessDays, 0)
    assert.equal(result.transactions, 0)
    assert.equal(result.expenses, 0)
    assert.equal(result.payments, 0)
    assert.equal(result.tombstones, 0)
    assert.deepEqual(captureLocalSyncIdentity(receiver), receiverIdentity)
    assert.notDeepEqual(sourceIdentity, receiverIdentity)
    assert.equal((receiver.prepare(
      "SELECT COUNT(*) AS count FROM sync_queue"
    ).get() as { count: number }).count, 0)
    assert.equal((receiver.prepare(
      "SELECT sync_status FROM sync_state WHERE device_id = ?"
    ).get(receiverIdentity.deviceId) as { sync_status: string }).sync_status, 'bootstrap_review_required')
    assert.throws(() => importSyncBootstrapSnapshot(receiver, snapshot), /no business history/)
  } finally {
    source.close()
    receiver.close()
  }
})

test('bootstrap import preserves an already paired and approved source device', () => {
  const source = createDatabase()
  const receiver = createDatabase()
  try {
    const snapshot = createSyncBootstrapSnapshot(source)
    receiver.prepare(
      "INSERT INTO devices(id, device_name, status) VALUES (?, 'Paired source computer', 'active')"
    ).run(snapshot.sourceDeviceId)
    receiver.prepare(
      "INSERT INTO sync_state(device_id, sync_status) VALUES (?, 'idle')"
    ).run(snapshot.sourceDeviceId)
    const publicKey = generateKeyPairSync('ed25519').publicKey
      .export({ type: 'spki', format: 'der' }).toString('base64')
    const credential = registerDeviceCredential(receiver, snapshot.sourceDeviceId, publicKey)
    activateDeviceCredential(receiver, credential.credentialId)

    const localDeviceId = (receiver.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string }).setting_value
    receiver.prepare(
      "INSERT OR IGNORE INTO devices(id, device_name, status) VALUES (?, 'Receiving computer', 'active')"
    ).run(localDeviceId)
    const localKeyPair = generateKeyPairSync('ed25519')
    const localPublicKey = localKeyPair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
    const localCredential = registerDeviceCredential(receiver, localDeviceId, localPublicKey)
    activateDeviceCredential(receiver, localCredential.credentialId)

    const result = importSyncBootstrapSnapshot(receiver, snapshot, {
      encryptedPackageSha256: '1'.repeat(64),
      transferSha256: '2'.repeat(64),
      sourceCredentialId: credential.credentialId
    })

    assert.equal(result.snapshotId, snapshot.snapshotId)
    assert.equal((receiver.prepare(
      'SELECT source_credential_id FROM sync_bootstrap_imports WHERE snapshot_id = ?'
    ).get(snapshot.snapshotId) as { source_credential_id: string }).source_credential_id, credential.credentialId)
    const peer = receiver.prepare(
      'SELECT device_name, status FROM devices WHERE id = ?'
    ).get(snapshot.sourceDeviceId) as { device_name: string; status: string }
    assert.deepEqual(peer, { device_name: 'Paired source computer', status: 'active' })
    assert.equal((receiver.prepare(
      'SELECT status FROM device_credentials WHERE credential_id = ?'
    ).get(credential.credentialId) as { status: string }).status, 'active')
    const syncState = receiver.prepare(
      'SELECT last_server_sequence, sync_status FROM sync_state WHERE device_id = ?'
    ).get(snapshot.sourceDeviceId) as { last_server_sequence: number; sync_status: string }
    assert.equal(syncState.last_server_sequence, snapshot.sourceLastSequence)
    assert.equal(syncState.sync_status, 'bootstrap_review_required')
    assert.equal((receiver.prepare(
      'SELECT bootstrap_status FROM sync_peer_delivery_state WHERE peer_device_id = ?'
    ).get(snapshot.sourceDeviceId) as { bootstrap_status: string }).bootstrap_status, 'pending')
  } finally {
    source.close()
    receiver.close()
  }
})

test('encrypted bootstrap package authenticates its contents and rejects tampering', () => {
  const db = createDatabase()
  try {
    const snapshot = createSyncBootstrapSnapshot(db)
    const encryptionKey = createSyncBootstrapEncryptionKey()
    const decryptionKey = Buffer.from(encryptionKey)
    const encrypted = encryptSyncBootstrapPackage(snapshot, encryptionKey)
    assert.doesNotMatch(encrypted.toString('utf8'), /Brother Hood Movie Center/)
    const restored = decryptSyncBootstrapPackage(encrypted, decryptionKey)
    assert.equal(restored.snapshotId, snapshot.snapshotId)

    const tampered = Buffer.from(encrypted)
    tampered[tampered.length - 1] ^= 1
    assert.throws(
      () => decryptSyncBootstrapPackage(tampered, Buffer.from(createSyncBootstrapEncryptionKey())),
      /authentication failed|invalid|valid package file|format/i
    )
    encrypted.fill(0)
    tampered.fill(0)
  } finally {
    db.close()
  }
})


test('incoming transactions preserve textual quantity units', () => {
  const db = createDatabase()
  try {
    const day = incomingDayChange()
    registerSyncPeer(db, day.originDeviceId)
    assert.equal(applyIncomingSyncChange(db, day).status, 'applied')

    const transactionId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const transaction: IncomingSyncChange = {
      changeId: '22222222222242228222222222222222',
      originDeviceId: day.originDeviceId,
      deviceSequence: 2,
      protocolVersion: 1,
      entityType: 'transaction',
      entitySyncId: transactionId,
      operation: 'INSERT',
      entityVersion: 1,
      payload: {
        syncId: transactionId,
        version: 1,
        businessDaySyncId: day.entitySyncId,
        entryOrder: 1,
        category: 'copy',
        unit: 'box',
        price: 40,
        customerName: 'Text unit customer',
        amountPaid: 0,
        openingPaidBalance: 0
      }
    }

    assert.equal(applyIncomingSyncChange(db, transaction).status, 'applied')
    const saved = db.prepare('SELECT unit FROM daily_transactions WHERE sync_id = ?')
      .get(transactionId) as { unit: number | string }
    assert.equal(saved.unit, 'box')
  } finally {
    db.close()
  }
})
