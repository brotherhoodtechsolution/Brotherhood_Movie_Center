import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { withSyncApplyContext } from './sync-apply-context.ts'

export type SyncOperation = 'INSERT' | 'UPDATE' | 'DELETE'
export type SyncEntityType =
  | 'business_day'
  | 'transaction'
  | 'expense'
  | 'bill_payment'
  | 'business_profile'
  | 'order'

export interface IncomingSyncChange {
  changeId: string
  originDeviceId: string
  deviceSequence: number
  protocolVersion: number
  entityType: SyncEntityType
  entitySyncId: string
  operation: SyncOperation
  entityVersion: number
  payload: Record<string, unknown>
}

/** A valid journal event whose parent has not arrived yet; it must not advance its origin cursor. */
export class SyncDependencyPendingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SyncDependencyPendingError'
  }
}

export type SyncApplyResult =
  | { status: 'applied'; changeId: string; lastSequence: number }
  | { status: 'duplicate'; changeId: string; lastSequence: number }
  | { status: 'conflict'; changeId: string; lastSequence: number; conflictId: string }

const supportedEntities = new Set<SyncEntityType>([
  'business_day', 'transaction', 'expense', 'bill_payment', 'business_profile', 'order'
])
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const entityIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const changeIdPattern = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requiredString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  if (typeof value !== 'string' || value.length === 0) throw new Error('Invalid sync payload field: ' + key)
  return value
}

function requiredNumber(payload: Record<string, unknown>, key: string): number {
  const value = payload[key]
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid sync payload field: ' + key)
  return value
}

function optionalNumber(payload: Record<string, unknown>, key: string, fallback = 0): number {
  const value = payload[key]
  if (value === null || value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('Invalid sync payload field: ' + key)
  return value
}

function optionalString(payload: Record<string, unknown>, key: string): string {
  const value = payload[key]
  if (value === null || value === undefined) return ''
  if (typeof value !== 'string') throw new Error('Invalid sync payload field: ' + key)
  return value
}

function requiredQuantityUnit(payload: Record<string, unknown>, key: string): number | string {
  const value = payload[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) return value
  throw new Error('Invalid sync payload field: ' + key)
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (isObject(value)) return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]))
  return value
}
function fingerprintChange(change: IncomingSyncChange): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(change)) ?? '').digest('hex')
}
function requiredUuid(payload: Record<string, unknown>, key: string): string {
  const value = requiredString(payload, key)
  if (!entityIdPattern.test(value)) throw new Error('Invalid sync payload identity: ' + key)
  return value
}
function requireNonNegative(value: number, key: string): void {
  if (value < 0) throw new Error('Sync payload field must not be negative: ' + key)
}

function validateChange(change: IncomingSyncChange): void {
  if (!isObject(change)) throw new Error('Invalid incoming sync change.')
  if (typeof change.changeId !== 'string' || !changeIdPattern.test(change.changeId) ||
      typeof change.originDeviceId !== 'string' || !uuidPattern.test(change.originDeviceId) ||
      typeof change.entitySyncId !== 'string' || !entityIdPattern.test(change.entitySyncId)) throw new Error('Invalid sync identity.')
  if (!Number.isSafeInteger(change.deviceSequence) || change.deviceSequence < 1) throw new Error('Invalid device sequence.')
  if (change.protocolVersion !== 1) throw new Error('Unsupported sync protocol version.')
  if (!supportedEntities.has(change.entityType) || !['INSERT', 'UPDATE', 'DELETE'].includes(change.operation)) throw new Error('Unsupported sync entity or operation.')
  if (!Number.isSafeInteger(change.entityVersion) || change.entityVersion < 1 || !isObject(change.payload)) throw new Error('Invalid sync entity version or payload.')
  if (change.payload.syncId !== change.entitySyncId || change.payload.version !== change.entityVersion) throw new Error('Sync payload identity/version does not match its envelope.')
  if (change.operation === 'DELETE') return
  switch (change.entityType) {
    case 'business_day': {
      const year = requiredNumber(change.payload, 'ethiopianYear'), month = requiredNumber(change.payload, 'ethiopianMonth'), day = requiredNumber(change.payload, 'ethiopianDay')
      if (!Number.isSafeInteger(year) || year < 1 || !Number.isSafeInteger(month) || month < 1 || month > 13 || !Number.isSafeInteger(day) || day < 1 || day > (month === 13 ? (year % 4 === 3 ? 6 : 5) : 30)) throw new Error('Invalid Ethiopian business-day date.')
      if (change.payload.gregorianDate !== null && change.payload.gregorianDate !== undefined) requiredString(change.payload, 'gregorianDate')
      break
    }
    case 'transaction': {
      requiredUuid(change.payload, 'businessDaySyncId')
      const order = requiredNumber(change.payload, 'entryOrder')
      if (!Number.isSafeInteger(order) || order < 1) throw new Error('Invalid sync payload field: entryOrder')
      if (!['series_movies', 'amharic_movie', 'hind_eng_movies', 'copy', 'print', 'scan_music', 'repair', 'ps'].includes(requiredString(change.payload, 'category'))) throw new Error('Invalid transaction category.')
      const unit = requiredQuantityUnit(change.payload, 'unit'), price = requiredNumber(change.payload, 'price'), paid = requiredNumber(change.payload, 'amountPaid')
      const openingPaidBalance = optionalNumber(change.payload, 'openingPaidBalance')
      requireNonNegative(openingPaidBalance, 'openingPaidBalance')
      if (openingPaidBalance > paid) throw new Error('Opening paid balance cannot exceed amountPaid.')
      if (typeof unit === 'number') requireNonNegative(unit, 'unit')
      requireNonNegative(price, 'price'); requireNonNegative(paid, 'amountPaid')
      if (paid > price) throw new Error('Transaction amountPaid cannot exceed price.')
      optionalString(change.payload, 'customerName')
      break
    }
    case 'expense': {
      requiredUuid(change.payload, 'businessDaySyncId')
      const order = requiredNumber(change.payload, 'entryOrder')
      if (!Number.isSafeInteger(order) || order < 1) throw new Error('Invalid sync payload field: entryOrder')
      requiredString(change.payload, 'usedFor')
      requireNonNegative(requiredNumber(change.payload, 'cost'), 'cost')
      break
    }
    case 'bill_payment':
      if (change.operation === 'INSERT') {
        requiredUuid(change.payload, 'transactionSyncId')
        if (requiredNumber(change.payload, 'amount') <= 0) throw new Error('Payment amount must be positive.')
        requiredString(change.payload, 'paidAt')
      }
      break
    case 'business_profile':
      if (change.operation === 'UPDATE') {
        requiredString(change.payload, 'businessName')
        optionalString(change.payload, 'phone'); optionalString(change.payload, 'email'); optionalString(change.payload, 'address'); optionalString(change.payload, 'registrationNumber')
      }
      break
    case 'order': {
      const customerName = requiredString(change.payload, 'customerName')
      const itemDescription = requiredString(change.payload, 'itemDescription')
      const quantity = requiredNumber(change.payload, 'quantity')
      const status = requiredString(change.payload, 'status')
      const createdByName = requiredString(change.payload, 'createdByName')
      const customerPhone = optionalString(change.payload, 'customerPhone')
      const notes = optionalString(change.payload, 'notes')
      const createdAt = requiredString(change.payload, 'createdAt')
      if (!customerName.trim() || customerName.length > 100 ||
          !itemDescription.trim() || itemDescription.length > 160 ||
          customerPhone.length > 30 || notes.length > 1000 || !createdByName.trim() ||
          !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 999 ||
          !['pending', 'accepted', 'cancelled'].includes(status) ||
          !Number.isFinite(Date.parse(createdAt))) {
        throw new Error('Invalid order fields in sync payload.')
      }
      const acceptedByName = change.payload.acceptedByName
      const acceptedAt = change.payload.acceptedAt
      if (acceptedByName !== null && acceptedByName !== undefined && typeof acceptedByName !== 'string') {
        throw new Error('Invalid order acceptance identity in sync payload.')
      }
      if (acceptedAt !== null && acceptedAt !== undefined &&
          (typeof acceptedAt !== 'string' || !Number.isFinite(Date.parse(acceptedAt)))) {
        throw new Error('Invalid order acceptance timestamp in sync payload.')
      }
      if (status === 'accepted') {
        if (typeof acceptedByName !== 'string' || !acceptedByName.trim() ||
            typeof acceptedAt !== 'string' || !Number.isFinite(Date.parse(acceptedAt))) {
          throw new Error('Accepted orders require acceptance identity and timestamp.')
        }
      } else if ((acceptedByName !== null && acceptedByName !== undefined) ||
          (acceptedAt !== null && acceptedAt !== undefined)) {
        throw new Error('Unaccepted orders cannot contain acceptance details.')
      }
      break
    }
  }
}

interface ExistingRecord {
  id: number
  sync_id: string
  version: number
  payload: Record<string, unknown>
}

function readExisting(db: Database.Database, type: SyncEntityType, syncId: string): ExistingRecord | null {
  let row: Record<string, unknown> | undefined
  let payload: Record<string, unknown> | null = null

  switch (type) {
    case 'business_day':
      row = db.prepare('SELECT id, sync_id, version, ethiopian_year, ethiopian_month, ethiopian_day, gregorian_date FROM business_days WHERE sync_id = ?').get(syncId) as Record<string, unknown> | undefined
      if (row) payload = { syncId, version: row.version, ethiopianYear: row.ethiopian_year, ethiopianMonth: row.ethiopian_month, ethiopianDay: row.ethiopian_day, gregorianDate: row.gregorian_date }
      break
    case 'transaction':
      row = db.prepare('SELECT id, sync_id, version, business_day_id, entry_order, category, unit, price, customer_name, amount_paid, opening_paid_balance FROM daily_transactions WHERE sync_id = ?').get(syncId) as Record<string, unknown> | undefined
      if (row) {
        const parent = db.prepare('SELECT sync_id FROM business_days WHERE id = ?').get(Number(row.business_day_id)) as { sync_id: string }
        payload = { syncId, version: row.version, businessDaySyncId: parent.sync_id, entryOrder: row.entry_order, category: row.category, unit: row.unit, price: row.price, customerName: row.customer_name, amountPaid: row.amount_paid, openingPaidBalance: row.opening_paid_balance }
      }
      break
    case 'expense':
      row = db.prepare('SELECT id, sync_id, version, business_day_id, entry_order, used_for, cost FROM daily_expenses WHERE sync_id = ?').get(syncId) as Record<string, unknown> | undefined
      if (row) {
        const parent = db.prepare('SELECT sync_id FROM business_days WHERE id = ?').get(row.business_day_id) as { sync_id: string }
        payload = { syncId, version: row.version, businessDaySyncId: parent.sync_id, entryOrder: row.entry_order, usedFor: row.used_for, cost: row.cost }
      }
      break
    case 'bill_payment':
      row = db.prepare('SELECT id, sync_id, version, transaction_id, amount, paid_at FROM bill_payments WHERE sync_id = ?').get(syncId) as Record<string, unknown> | undefined
      if (row) {
        const parent = db.prepare('SELECT sync_id FROM daily_transactions WHERE id = ?').get(Number(row.transaction_id)) as { sync_id: string }
        payload = { syncId, version: row.version, transactionSyncId: parent.sync_id, amount: row.amount, paidAt: row.paid_at }
      }
      break
    case 'business_profile':
      row = db.prepare('SELECT id, sync_id, version, business_name, phone, email, address, registration_number FROM business_profile WHERE sync_id = ?').get(syncId) as Record<string, unknown> | undefined
      if (row) payload = { syncId, version: row.version, businessName: row.business_name, phone: row.phone, email: row.email, address: row.address, registrationNumber: row.registration_number }
      break
    case 'order':
      row = db.prepare(`SELECT id, sync_id, version, customer_name, customer_phone, item_description,
        quantity, notes, status, created_by_name, created_at, accepted_by_name, accepted_at
        FROM orders WHERE sync_id = ?`).get(syncId) as Record<string, unknown> | undefined
      if (row) payload = {
        syncId, version: row.version, customerName: row.customer_name,
        customerPhone: row.customer_phone, itemDescription: row.item_description,
        quantity: row.quantity, notes: row.notes, status: row.status,
        createdByName: row.created_by_name, createdAt: row.created_at,
        acceptedByName: row.accepted_by_name, acceptedAt: row.accepted_at
      }
      break
  }

  return row && payload ? { id: Number(row.id), sync_id: String(row.sync_id), version: Number(row.version), payload } : null
}

function conflictReason(db: Database.Database, change: IncomingSyncChange, existing: ExistingRecord | null): string | null {
  if (change.entityType === 'order' && change.operation === 'DELETE' && existing &&
      (existing.payload.status !== 'accepted' || change.payload.status !== 'accepted')) {
    return 'Only accepted (finished) orders can be permanently deleted.'
  }
  if (change.entityType === 'order' && change.operation === 'UPDATE' && existing &&
      existing.payload.status !== 'pending' && change.payload.status !== existing.payload.status) {
    return 'A processed order cannot be moved back to a different status by synchronization.'
  }
  if (change.entityType === 'bill_payment' && change.operation !== 'INSERT') {
    return 'Payment history is append-only; only new payment events can be received.'
  }
  if (change.entityType === 'business_profile' && change.operation !== 'UPDATE') {
    return 'Business profile synchronization supports updates only.'
  }

  const tombstone = db.prepare(
    'SELECT entity_version FROM sync_tombstones WHERE entity_type = ? AND entity_sync_id = ?'
  ).get(change.entityType, change.entitySyncId) as { entity_version: number } | undefined

  if (tombstone) return 'This entity has a recorded deletion; automatic resurrection is not allowed.'
  if (change.operation === 'INSERT' && existing) return 'The entity UUID already exists locally.'
  if (change.operation === 'UPDATE' && !existing) return 'The entity to update does not exist locally.'
  if (change.operation === 'DELETE' && !existing && !tombstone) return null
  if (existing && change.entityVersion !== existing.version + 1 && change.operation !== 'INSERT') {
    return 'The incoming version does not directly follow the local version.'
  }
  if (change.operation === 'INSERT' && existing) return 'The entity UUID already exists locally.'
  if (change.entityType === 'transaction' && change.operation === 'UPDATE' && existing) {
    const paymentHistory = db.prepare(
      'SELECT 1 FROM bill_payments WHERE transaction_id = ? LIMIT 1'
    ).get(existing.id)
    if (paymentHistory) {
      const protectedFields = [
        'businessDaySyncId', 'entryOrder', 'category', 'unit',
        'price', 'customerName', 'amountPaid'
      ]
      const protectedFieldChanged = protectedFields.some(
        (field) => existing.payload[field] !== change.payload[field]
      )
      // Protocol-1 records created before migration 010 omit this optional field.
      // Treat an omitted opening balance as zero for backward compatibility.
      const openingBalanceChanged =
        optionalNumber(existing.payload, 'openingPaidBalance') !==
        optionalNumber(change.payload, 'openingPaidBalance')
      if (protectedFieldChanged || openingBalanceChanged) {
        return 'This transaction has payment history; automatic edits are blocked pending review.'
      }
    }
  }

  if (change.entityType === 'business_day' && change.operation !== 'DELETE') {
    const p = change.payload
    const duplicateDate = db.prepare(`
      SELECT sync_id FROM business_days
      WHERE ethiopian_year = ? AND ethiopian_month = ? AND ethiopian_day = ?
        AND sync_id != ?
    `).get(requiredNumber(p, 'ethiopianYear'), requiredNumber(p, 'ethiopianMonth'), requiredNumber(p, 'ethiopianDay'), change.entitySyncId) as { sync_id: string } | undefined
    if (duplicateDate && duplicateDate.sync_id !== change.entitySyncId) return 'A different business-day UUID already uses this Ethiopian date.'
  }

  if (change.operation === 'DELETE' && change.entityType === 'transaction' && existing) {
    const payment = db.prepare('SELECT 1 FROM bill_payments WHERE transaction_id = ? LIMIT 1').get(existing.id)
    if (payment) return 'The transaction has payment history and cannot be deleted.'
  }
  if (change.operation === 'DELETE' && change.entityType === 'business_day' && existing) {
    const child = db.prepare('SELECT 1 FROM daily_transactions WHERE business_day_id = ? UNION ALL SELECT 1 FROM daily_expenses WHERE business_day_id = ? LIMIT 1').get(existing.id, existing.id)
    if (child) return 'The business day still has financial records.'
  }
  if (change.entityType === 'transaction' && change.operation !== 'DELETE') {
    const parent = db.prepare('SELECT id FROM business_days WHERE sync_id = ?')
      .get(requiredString(change.payload, 'businessDaySyncId')) as { id: number } | undefined
    if (parent) {
      const duplicate = db.prepare(`
        SELECT id FROM daily_transactions
        WHERE business_day_id = ? AND entry_order = ? AND category = ?
          AND id != ?
        LIMIT 1
      `).get(parent.id, requiredNumber(change.payload, 'entryOrder'), requiredString(change.payload, 'category'), existing?.id ?? -1)
      if (duplicate) return 'Another transaction already uses this business-day order and category.'
    }
  }
  if (change.entityType === 'business_profile' && change.operation === 'UPDATE') {
    const singleton = db.prepare('SELECT sync_id FROM business_profile WHERE id = 1').get() as { sync_id: string } | undefined
    if (singleton && singleton.sync_id !== change.entitySyncId) return 'The local business profile has a different identity; bootstrap reconciliation is required.'
  }
  return null
}

function applyUpsert(db: Database.Database, change: IncomingSyncChange, existing: ExistingRecord | null): void {
  const p = change.payload
  const version = change.entityVersion

  switch (change.entityType) {
    case 'business_day': {
      const values = [requiredNumber(p, 'ethiopianYear'), requiredNumber(p, 'ethiopianMonth'), requiredNumber(p, 'ethiopianDay'), (p.gregorianDate === null || p.gregorianDate === undefined ? null : requiredString(p, 'gregorianDate')), change.entitySyncId, version]
      if (change.operation === 'INSERT') db.prepare('INSERT INTO business_days(ethiopian_year, ethiopian_month, ethiopian_day, gregorian_date, sync_id, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)').run(...values)
      else db.prepare('UPDATE business_days SET ethiopian_year = ?, ethiopian_month = ?, ethiopian_day = ?, gregorian_date = ?, version = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(...values.slice(0, 4), version, existing!.id)
      break
    }
    case 'transaction': {
      const parent = db.prepare('SELECT id FROM business_days WHERE sync_id = ?').get(requiredString(p, 'businessDaySyncId')) as { id: number } | undefined
      if (!parent) throw new SyncDependencyPendingError('Incoming transaction is waiting for its business day.')
      const values = [parent.id, requiredNumber(p, 'entryOrder'), requiredString(p, 'category'), requiredQuantityUnit(p, 'unit'), requiredNumber(p, 'price'), optionalString(p, 'customerName'), requiredNumber(p, 'amountPaid'), optionalNumber(p, 'openingPaidBalance'), change.entitySyncId, version]
      if (change.operation === 'INSERT') db.prepare('INSERT INTO daily_transactions(business_day_id, entry_order, category, unit, price, customer_name, amount_paid, opening_paid_balance, sync_id, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)').run(...values)
      else db.prepare('UPDATE daily_transactions SET business_day_id = ?, entry_order = ?, category = ?, unit = ?, price = ?, customer_name = ?, amount_paid = ?, opening_paid_balance = ?, version = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(...values.slice(0, 8), version, existing!.id)
      break
    }
    case 'expense': {
      const parent = db.prepare('SELECT id FROM business_days WHERE sync_id = ?').get(requiredString(p, 'businessDaySyncId')) as { id: number } | undefined
      if (!parent) throw new SyncDependencyPendingError('Incoming expense is waiting for its business day.')
      const values = [parent.id, requiredNumber(p, 'entryOrder'), requiredString(p, 'usedFor'), requiredNumber(p, 'cost'), change.entitySyncId, version]
      if (change.operation === 'INSERT') db.prepare('INSERT INTO daily_expenses(business_day_id, entry_order, used_for, cost, sync_id, version, updated_at) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)').run(...values)
      else db.prepare('UPDATE daily_expenses SET business_day_id = ?, entry_order = ?, used_for = ?, cost = ?, version = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?').run(...values.slice(0, 4), version, existing!.id)
      break
    }
    case 'bill_payment': {
      if (change.operation !== 'INSERT') throw new Error('Bill payment events are append-only.')
      const parent = db.prepare('SELECT id, price, opening_paid_balance FROM daily_transactions WHERE sync_id = ?').get(requiredString(p, 'transactionSyncId')) as { id: number; price: number; opening_paid_balance: number } | undefined
      if (!parent) throw new SyncDependencyPendingError('Incoming payment is waiting for its transaction.')
      db.prepare('INSERT INTO bill_payments(transaction_id, amount, paid_at, sync_id, version, updated_at) VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)')
        .run(parent.id, requiredNumber(p, 'amount'), requiredString(p, 'paidAt'), change.entitySyncId, version)

      // Historical paid amounts without event rows are kept as an opening balance.
      // New payment events are added to that baseline exactly once.
      const paymentTotal = db.prepare(
        'SELECT COALESCE(SUM(amount), 0) AS total FROM bill_payments WHERE transaction_id = ?'
      ).get(parent.id) as { total: number }
      const paidBalance = parent.opening_paid_balance + paymentTotal.total
      if (paidBalance > parent.price) {
        throw new Error('Incoming payment events exceed the transaction price.')
      }
      db.prepare('UPDATE daily_transactions SET amount_paid = ? WHERE id = ?')
        .run(paidBalance, parent.id)
      break
    }
    case 'business_profile': {
      const values = [requiredString(p, 'businessName'), optionalString(p, 'phone'), optionalString(p, 'email'), optionalString(p, 'address'), optionalString(p, 'registrationNumber')]
      if (change.operation !== 'UPDATE' || !existing) throw new Error('Business profile sync requires a previously paired profile identity.')
      db.prepare('UPDATE business_profile SET business_name = ?, phone = ?, email = ?, address = ?, registration_number = ?, version = ?, updated_at = CURRENT_TIMESTAMP WHERE id = 1')
        .run(...values, version)
      break
    }
    case 'order': {
      const actor = db.prepare(`
        SELECT id FROM users WHERE is_active = 1
        ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, id LIMIT 1
      `).get() as { id: number } | undefined
      if (!actor) throw new Error('Order sync requires an active local user to satisfy the local order ownership constraint.')
      const values = [
        requiredString(p, 'customerName'), optionalString(p, 'customerPhone'),
        requiredString(p, 'itemDescription'), requiredNumber(p, 'quantity'),
        optionalString(p, 'notes'), requiredString(p, 'status'),
        requiredString(p, 'createdByName'), requiredString(p, 'createdAt'),
        typeof p.acceptedByName === 'string' ? p.acceptedByName : null,
        typeof p.acceptedAt === 'string' ? p.acceptedAt : null
      ]
      const acceptedById = values[5] === 'accepted' ? actor.id : null
      if (change.operation === 'INSERT') {
        db.prepare(`
          INSERT INTO orders(
            customer_name, customer_phone, item_description, quantity, notes, status,
            created_by, created_by_name, created_at, accepted_by, accepted_by_name,
            accepted_at, sync_id, version, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        `).run(...values.slice(0, 6), actor.id, values[6], values[7],
          acceptedById, values[8], values[9], change.entitySyncId, version)
      } else {
        const local = db.prepare('SELECT accepted_by FROM orders WHERE id = ?')
          .get(existing!.id) as { accepted_by: number | null }
        db.prepare(`
          UPDATE orders SET customer_name = ?, customer_phone = ?, item_description = ?,
            quantity = ?, notes = ?, status = ?, created_by_name = ?, created_at = ?,
            accepted_by = ?, accepted_by_name = ?, accepted_at = ?, version = ?,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(...values.slice(0, 8),
          acceptedById === null ? null : (local.accepted_by ?? acceptedById),
          values[8], values[9], version, existing!.id)
      }
      break
    }
  }
}

function applyDelete(db: Database.Database, change: IncomingSyncChange, existing: ExistingRecord | null): void {
  if (!existing) {
    db.prepare(`
      INSERT INTO sync_tombstones(entity_type, entity_sync_id, origin_device_id, entity_version, deleted_at)
      VALUES (?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))
      ON CONFLICT(entity_type, entity_sync_id) DO UPDATE SET
        origin_device_id = excluded.origin_device_id,
        entity_version = MAX(sync_tombstones.entity_version, excluded.entity_version),
        deleted_at = excluded.deleted_at
    `).run(change.entityType, change.entitySyncId, change.originDeviceId, change.entityVersion,
      typeof change.payload.deletedAt === 'string' ? change.payload.deletedAt : null)
    return
  }
  const table = change.entityType === 'business_day' ? 'business_days'
    : change.entityType === 'transaction' ? 'daily_transactions'
      : change.entityType === 'expense' ? 'daily_expenses'
        : change.entityType === 'order' ? 'orders' : null
  if (!table) throw new Error('Unsupported delete operation.')
  db.prepare(`
    INSERT INTO sync_tombstones(entity_type, entity_sync_id, origin_device_id, entity_version, deleted_at)
    VALUES (?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))
    ON CONFLICT(entity_type, entity_sync_id) DO UPDATE SET
      origin_device_id = excluded.origin_device_id,
      entity_version = MAX(sync_tombstones.entity_version, excluded.entity_version),
      deleted_at = excluded.deleted_at
  `).run(change.entityType, change.entitySyncId, change.originDeviceId, change.entityVersion,
    typeof change.payload.deletedAt === 'string' ? change.payload.deletedAt : null)
  db.prepare('DELETE FROM ' + table + ' WHERE id = ?').run(existing.id)
}

export function applyIncomingSyncChange(
  db: Database.Database,
  change: IncomingSyncChange,
  accountWorkspaceId?: string
): SyncApplyResult {
  validateChange(change)
  if (accountWorkspaceId !== undefined && !uuidPattern.test(accountWorkspaceId)) {
    throw new Error('Account workspace identity is invalid.')
  }

  return withSyncApplyContext(db, () => {
    const localDevice = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as { setting_value: string }
    if (change.originDeviceId === localDevice.setting_value) throw new Error('A device cannot receive its own sync change.')

    const peer = db.prepare('SELECT status FROM devices WHERE id = ?').get(change.originDeviceId) as { status: string } | undefined
    if (!peer || (peer.status !== 'active' &&
        !(accountWorkspaceId && peer.status === 'cloud'))) {
      throw new Error('Incoming change is from an unknown or inactive device.')
    }
    if (accountWorkspaceId) {
      const cursor = db.prepare(`
        SELECT last_applied_sequence FROM sync_cloud_receive_cursors
        WHERE workspace_id = ? AND origin_device_id = ?
      `).get(accountWorkspaceId, change.originDeviceId) as { last_applied_sequence: number } | undefined
      const state = db.prepare('SELECT last_server_sequence FROM sync_state WHERE device_id = ?')
        .get(change.originDeviceId) as { last_server_sequence: number } | undefined
      if (!cursor || !state || cursor.last_applied_sequence !== state.last_server_sequence) {
        throw new Error('Account cloud receive cursor is missing or inconsistent. Sync is paused for recovery.')
      }
    }

    const previous = db.prepare('SELECT apply_status, origin_device_id, device_sequence, payload_fingerprint FROM sync_inbox WHERE change_id = ?').get(change.changeId) as { apply_status: string; origin_device_id: string; device_sequence: number; payload_fingerprint: string | null } | undefined
    if (previous) {
      if (previous.origin_device_id !== change.originDeviceId || previous.device_sequence !== change.deviceSequence) {
        throw new Error('Change ID was reused with different delivery metadata.')
      }
      const incomingFingerprint = fingerprintChange(change)
      if (!previous.payload_fingerprint || previous.payload_fingerprint !== incomingFingerprint) throw new Error('Change ID was reused with different content or cannot be verified against this inbox record.')
      const state = db.prepare('SELECT last_server_sequence FROM sync_state WHERE device_id = ?').get(change.originDeviceId) as { last_server_sequence: number }
      return { status: 'duplicate', changeId: change.changeId, lastSequence: state.last_server_sequence }
    }

    const state = db.prepare('SELECT last_server_sequence FROM sync_state WHERE device_id = ?').get(change.originDeviceId) as { last_server_sequence: number } | undefined
    if (!state) throw new Error('Sync state is not initialized for this peer device.')
    if (change.deviceSequence !== state.last_server_sequence + 1) {
      throw new Error('Out-of-order sync delivery: expected sequence ' + (state.last_server_sequence + 1) + '.')
    }

    const sequenceCollision = db.prepare('SELECT change_id FROM sync_inbox WHERE origin_device_id = ? AND device_sequence = ?').get(change.originDeviceId, change.deviceSequence) as { change_id: string } | undefined
    if (sequenceCollision) throw new Error('A different change already used this device sequence.')

    db.prepare(`
      INSERT INTO sync_inbox(change_id, origin_device_id, device_sequence, protocol_version, apply_status, payload_fingerprint)
      VALUES (?, ?, ?, ?, 'received', ?)
    `).run(change.changeId, change.originDeviceId, change.deviceSequence, change.protocolVersion, fingerprintChange(change))

    const existing = readExisting(db, change.entityType, change.entitySyncId)
    const reason = conflictReason(db, change, existing)
    if (reason) {
      const conflictId = randomUUID()
      db.prepare(`
        INSERT INTO sync_conflict_records(
          id, origin_device_id, change_id, entity_type, entity_sync_id, operation,
          local_version, incoming_version, local_payload, incoming_payload, reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(conflictId, change.originDeviceId, change.changeId, change.entityType,
        change.entitySyncId, change.operation, existing?.version ?? null, change.entityVersion,
        existing ? JSON.stringify(existing.payload) : null, JSON.stringify(change.payload), reason)
      db.prepare("UPDATE sync_inbox SET apply_status = 'conflict', applied_at = CURRENT_TIMESTAMP, last_error = ? WHERE change_id = ?")
        .run(reason, change.changeId)
      db.prepare('UPDATE sync_state SET last_server_sequence = ?, last_sync_at = CURRENT_TIMESTAMP, sync_status = ? WHERE device_id = ?')
        .run(change.deviceSequence, 'conflict', change.originDeviceId)
      db.prepare('INSERT OR IGNORE INTO sync_acknowledgements(peer_device_id, change_id) VALUES (?, ?)')
        .run(change.originDeviceId, change.changeId)
      if (accountWorkspaceId) {
        db.prepare(`
          UPDATE sync_cloud_receive_cursors
          SET last_applied_sequence = ?, updated_at = CURRENT_TIMESTAMP
          WHERE workspace_id = ? AND origin_device_id = ?
        `).run(change.deviceSequence, accountWorkspaceId, change.originDeviceId)
      }
      return { status: 'conflict', changeId: change.changeId, lastSequence: change.deviceSequence, conflictId }
    }

    if (change.operation === 'DELETE') applyDelete(db, change, existing)
    else applyUpsert(db, change, existing)

    db.prepare("UPDATE sync_inbox SET apply_status = 'applied', applied_at = CURRENT_TIMESTAMP, last_error = NULL WHERE change_id = ?")
      .run(change.changeId)
    const hasPendingConflicts = db.prepare(
      "SELECT 1 FROM sync_conflict_records WHERE origin_device_id = ? AND resolution_status = 'pending' LIMIT 1"
    ).get(change.originDeviceId)
    db.prepare('UPDATE sync_state SET last_server_sequence = ?, last_sync_at = CURRENT_TIMESTAMP, sync_status = ? WHERE device_id = ?')
      .run(change.deviceSequence, hasPendingConflicts ? 'conflict' : 'idle', change.originDeviceId)
    db.prepare('INSERT OR IGNORE INTO sync_acknowledgements(peer_device_id, change_id) VALUES (?, ?)')
      .run(change.originDeviceId, change.changeId)
    if (accountWorkspaceId) {
      db.prepare(`
        UPDATE sync_cloud_receive_cursors
        SET last_applied_sequence = ?, updated_at = CURRENT_TIMESTAMP
        WHERE workspace_id = ? AND origin_device_id = ?
      `).run(change.deviceSequence, accountWorkspaceId, change.originDeviceId)
    }

    return { status: 'applied', changeId: change.changeId, lastSequence: change.deviceSequence }
  })
}
