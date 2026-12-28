import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { withSyncApplyContext } from './sync-apply-context.ts'

type BusinessDay = {
  syncId: string
  ethiopianYear: number
  ethiopianMonth: number
  ethiopianDay: number
  gregorianDate: string | null
  version: number
  updatedAt: string | null
}
type Transaction = {
  syncId: string
  businessDaySyncId: string
  entryOrder: number
  category: string
  unit: number | string
  price: number
  customerName: string
  amountPaid: number
  openingPaidBalance: number
  version: number
  updatedAt: string | null
  deletedAt: string | null
}
type Expense = {
  syncId: string
  businessDaySyncId: string
  entryOrder: number
  usedFor: string
  cost: number
  version: number
  updatedAt: string | null
  deletedAt: string | null
}
type Order = {
  syncId: string
  customerName: string
  customerPhone: string
  itemDescription: string
  quantity: number
  notes: string
  status: 'pending' | 'accepted' | 'cancelled'
  createdByName: string
  createdAt: string
  acceptedByName: string | null
  acceptedAt: string | null
  version: number
  updatedAt: string | null
}
type Payment = {
  syncId: string
  transactionSyncId: string
  amount: number
  paidAt: string
  version: number
  updatedAt: string | null
}
type Tombstone = {
  entityType: string
  entitySyncId: string
  originDeviceId: string
  entityVersion: number
  deletedAt: string
}
type BusinessProfile = {
  syncId: string
  businessName: string
  phone: string
  email: string
  address: string
  registrationNumber: string
  version: number
  updatedAt: string | null
}

interface BootstrapBody {
  protocolVersion: 1
  snapshotId: string
  sourceDeviceId: string
  sourceLastSequence: number
  createdAt: string
  profile: BusinessProfile
  businessDays: BusinessDay[]
  transactions: Transaction[]
  expenses: Expense[]
  payments: Payment[]
  /** Optional for compatibility with previously exported protocol-v1 checkpoints. */
  orders?: Order[]
  tombstones: Tombstone[]
}
export interface SyncBootstrapSnapshot extends BootstrapBody {
  contentSha256: string
}
export interface SyncAccountWorkspaceOriginBaseline {
  originDeviceId: string
  registrationGeneration: number
  highestContiguousSequence: number
}
export interface SyncAccountWorkspaceImportContext {
  workspaceId: string
  driveFileId: string
  fileSha256: string
  /** Present only for protocol-v2 checkpoints; v1 snapshot behavior remains unchanged. */
  originBaselines?: readonly SyncAccountWorkspaceOriginBaseline[]
  /** Synchronous local recovery state committed atomically with the imported snapshot. */
  onImported?: () => void
}
export interface SyncBootstrapImportTransportContext {
  encryptedPackageSha256: string
  transferSha256: string
  sourceCredentialId: string
}
export interface SyncBootstrapImportResult {
  snapshotId: string
  businessDays: number
  transactions: number
  expenses: number
  payments: number
  orders: number
  tombstones: number
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const categories = new Set([
  'series_movies', 'amharic_movie', 'hind_eng_movies', 'copy',
  'print', 'scan_music', 'repair', 'ps'
])

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(object).sort().map((key) => [key, canonicalize(object[key])]))
  }
  return value
}
function digest(body: BootstrapBody): string {
  return createHash('sha256').update(JSON.stringify(canonicalize(body))).digest('hex')
}
function assertUuid(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !uuidPattern.test(value)) throw new Error('Invalid bootstrap identity: ' + label)
}
function assertOptionalTimestamp(value: unknown, label: string): void {
  if (value !== null && (typeof value !== 'string' || !Number.isFinite(Date.parse(value)))) {
    throw new Error('Invalid bootstrap timestamp: ' + label)
  }
}
function assertText(value: unknown, label: string): void {
  if (typeof value !== 'string') throw new Error('Invalid bootstrap text field: ' + label)
}
function assertNonNegative(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) throw new Error('Invalid bootstrap amount: ' + label)
}
function tableExists(db: Database.Database, table: string): boolean {
  return Boolean(db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?"
  ).get(table))
}
function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[])
    .some(item => item.name === column)
}
function count(db: Database.Database, table: string): number {
  const row = db.prepare('SELECT COUNT(*) AS count FROM "' + table + '"').get() as { count: number }
  return row.count
}
function assertNoLegacyPeerSyncHistory(db: Database.Database, localDeviceId: string): void {
  // Account-workspace restore must start on a genuinely unused installation.
  // Migrations create exactly one active local device and one pristine sync-state
  // row. Any deviation indicates prior synchronization or recovery history.
  const localDevice = db.prepare(
    'SELECT status FROM devices WHERE id = ?'
  ).get(localDeviceId) as { status: string } | undefined
  const localSyncStates = db.prepare(
    'SELECT last_sync_at, last_server_sequence, sync_status FROM sync_state WHERE device_id = ?'
  ).all(localDeviceId) as {
    last_sync_at: string | null
    last_server_sequence: number
    sync_status: string
  }[]
  const hasLegacyPeerHistory =
    count(db, 'devices') !== 1 ||
    !localDevice ||
    localDevice.status !== 'active' ||
    count(db, 'sync_state') !== 1 ||
    localSyncStates.length !== 1 ||
    localSyncStates[0].last_sync_at !== null ||
    localSyncStates[0].last_server_sequence !== 0 ||
    localSyncStates[0].sync_status !== 'idle' ||
    count(db, 'device_credentials') > 0 ||
    count(db, 'device_revocation_events') > 0 ||
    count(db, 'sync_peer_delivery_state') > 0 ||
    count(db, 'sync_deliveries') > 0 ||
    count(db, 'sync_lan_peer_endpoints') > 0 ||
    count(db, 'sync_acknowledgements') > 0 ||
    count(db, 'sync_conflicts') > 0 ||
    count(db, 'record_versions') > 0 ||
    count(db, 'sync_bootstrap_exports') > 0 ||
    count(db, 'sync_bootstrap_review_receipts') > 0
  if (hasLegacyPeerHistory) {
    throw new Error(
      'Automatic account restore is blocked because this computer contains previous device-pairing or synchronization history. Existing local data and sync records were preserved.'
    )
  }
}

function isEmptyReceiver(db: Database.Database, accountWorkspaceRestore = false): void {
  if (count(db, 'business_days') || count(db, 'daily_transactions') ||
      count(db, 'daily_expenses') || count(db, 'bill_payments') ||
      (tableExists(db, 'orders') && count(db, 'orders')) ||
      count(db, 'sync_tombstones') || count(db, 'sync_bootstrap_imports') ||
      count(db, 'sync_queue') || count(db, 'sync_inbox') || count(db, 'sync_conflict_records') ||
      (tableExists(db, 'sync_cloud_snapshot_imports') && count(db, 'sync_cloud_snapshot_imports')) ||
      (tableExists(db, 'sync_cloud_receive_cursors') && count(db, 'sync_cloud_receive_cursors')) ||
      (tableExists(db, 'sync_cloud_snapshot_source_baselines') && count(db, 'sync_cloud_snapshot_source_baselines')) ||
      (tableExists(db, 'sync_cloud_publications') && count(db, 'sync_cloud_publications')) ||
      (tableExists(db, 'sync_cloud_account_device_registrations') && count(db, 'sync_cloud_account_device_registrations')) ||
      (tableExists(db, 'sync_cloud_account_device_registry_events') && count(db, 'sync_cloud_account_device_registry_events')) ||
      (tableExists(db, 'sync_cloud_receive_feed_windows') && count(db, 'sync_cloud_receive_feed_windows')) ||
      (tableExists(db, 'sync_cloud_receive_feed_staging') && count(db, 'sync_cloud_receive_feed_staging'))) {
    throw new Error('Initial bootstrap is allowed only on a receiver with no business history.')
  }
  if (accountWorkspaceRestore) {
    const localDevice = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!localDevice?.setting_value) {
      throw new Error('Receiving computer identity is not initialized; bootstrap is blocked.')
    }
    assertNoLegacyPeerSyncHistory(db, localDevice.setting_value)
  }
  const profile = db.prepare(`
    SELECT business_name, phone, email, address, registration_number
    FROM business_profile WHERE id = 1
  `).get() as {
    business_name: string; phone: string; email: string
    address: string; registration_number: string
  } | undefined
  if (!profile || (profile.business_name !== 'Brother Hood Movie Center' &&
      profile.business_name !== '' ) || profile.phone || profile.email ||
      profile.address || profile.registration_number) {
    throw new Error('Initial bootstrap is blocked because this computer already has business profile data.')
  }
}

export function assertValidSyncBootstrapSnapshot(snapshot: unknown): asserts snapshot is SyncBootstrapSnapshot {
  validateSnapshot(snapshot as SyncBootstrapSnapshot)
}

function validateSnapshot(snapshot: SyncBootstrapSnapshot): BootstrapBody {
  if (!snapshot || snapshot.protocolVersion !== 1) throw new Error('Unsupported bootstrap snapshot version.')
  assertUuid(snapshot.snapshotId, 'snapshotId')
  assertUuid(snapshot.sourceDeviceId, 'sourceDeviceId')
  if (typeof snapshot.createdAt !== 'string' || !Number.isFinite(Date.parse(snapshot.createdAt))) {
    throw new Error('Invalid bootstrap creation timestamp.')
  }
  if (!Array.isArray(snapshot.businessDays) || !Array.isArray(snapshot.transactions) ||
      !Array.isArray(snapshot.expenses) || !Array.isArray(snapshot.payments) ||
      !Array.isArray(snapshot.tombstones) || !snapshot.profile ||
      (snapshot.orders !== undefined && !Array.isArray(snapshot.orders))) {
    throw new Error('Bootstrap snapshot is incomplete.')
  }
  const { contentSha256, ...body } = snapshot
  if (typeof contentSha256 !== 'string' || digest(body) !== contentSha256) {
    throw new Error('Bootstrap snapshot integrity check failed.')
  }
  assertUuid(body.profile.syncId, 'business profile')
  for (const field of ['businessName', 'phone', 'email', 'address', 'registrationNumber'] as const) {
    assertText(body.profile[field], 'business profile ' + field)
  }
  if (!Number.isSafeInteger(body.profile.version) || body.profile.version < 1) {
    throw new Error('Invalid business profile version in bootstrap.')
  }
  assertOptionalTimestamp(body.profile.updatedAt, 'business profile updatedAt')
  const ids = new Set<string>()
  const addId = (id: string, kind: string): void => {
    assertUuid(id, kind)
    if (ids.has(id)) throw new Error('Duplicate bootstrap record identity: ' + id)
    ids.add(id)
  }
  const days = new Set<string>()
  for (const day of body.businessDays) {
    addId(day.syncId, 'business day')
    assertOptionalTimestamp(day.updatedAt, 'business day updatedAt')
    if (day.gregorianDate !== null && typeof day.gregorianDate !== 'string') throw new Error('Invalid Gregorian date in bootstrap.')
    if (!Number.isSafeInteger(day.ethiopianYear) || day.ethiopianYear < 1 ||
        !Number.isSafeInteger(day.ethiopianMonth) || day.ethiopianMonth < 1 || day.ethiopianMonth > 13 ||
        !Number.isSafeInteger(day.ethiopianDay) || day.ethiopianDay < 1 ||
        day.ethiopianDay > (day.ethiopianMonth === 13 ? (day.ethiopianYear % 4 === 3 ? 6 : 5) : 30) ||
        !Number.isSafeInteger(day.version) || day.version < 1) throw new Error('Invalid business-day record in bootstrap.')
    days.add(day.syncId)
  }
  const transactions = new Map<string, Transaction>()
  for (const item of body.transactions) {
    addId(item.syncId, 'transaction')
    assertText(item.customerName, 'transaction customerName')
    assertOptionalTimestamp(item.updatedAt, 'transaction updatedAt')
    assertOptionalTimestamp(item.deletedAt, 'transaction deletedAt')
    if (!days.has(item.businessDaySyncId) || !Number.isSafeInteger(item.entryOrder) || item.entryOrder < 1 ||
        !categories.has(item.category) || !Number.isSafeInteger(item.version) || item.version < 1) {
      throw new Error('Invalid transaction relationship or metadata in bootstrap.')
    }
    // SQLite's REAL-affinity column can still contain text values. The app supports
    // descriptive quantity units (for example, "unit", "box", or "piece"), so
    // preserve those strings while continuing to validate legacy numeric values.
    if (typeof item.unit === 'number') assertNonNegative(item.unit, 'unit')
    else if (typeof item.unit !== 'string' || !item.unit.trim()) {
      throw new Error('Invalid transaction unit in bootstrap.')
    }
    assertNonNegative(item.price, 'price')
    assertNonNegative(item.amountPaid, 'amountPaid'); assertNonNegative(item.openingPaidBalance, 'openingPaidBalance')
    if (item.amountPaid > item.price || item.openingPaidBalance > item.amountPaid) {
      throw new Error('Invalid transaction paid balance in bootstrap.')
    }
    transactions.set(item.syncId, item)
  }
  for (const item of body.expenses) {
    addId(item.syncId, 'expense')
    assertOptionalTimestamp(item.updatedAt, 'expense updatedAt')
    assertOptionalTimestamp(item.deletedAt, 'expense deletedAt')
    if (!days.has(item.businessDaySyncId) || !Number.isSafeInteger(item.entryOrder) ||
        item.entryOrder < 1 || !Number.isSafeInteger(item.version) || item.version < 1) {
      throw new Error('Invalid expense relationship or metadata in bootstrap.')
    }
    if (typeof item.usedFor !== 'string') throw new Error('Invalid expense description in bootstrap.')
    assertNonNegative(item.cost, 'expense cost')
  }
  for (const item of body.orders ?? []) {
    addId(item.syncId, 'order')
    assertText(item.customerName, 'order customerName')
    assertText(item.customerPhone, 'order customerPhone')
    assertText(item.itemDescription, 'order itemDescription')
    assertText(item.notes, 'order notes')
    assertText(item.createdByName, 'order createdByName')
    assertOptionalTimestamp(item.updatedAt, 'order updatedAt')
    assertOptionalTimestamp(item.acceptedAt, 'order acceptedAt')
    if (!item.customerName.trim() || item.customerName.length > 100 ||
        !item.itemDescription.trim() || item.itemDescription.length > 160 ||
        item.customerPhone.length > 30 || item.notes.length > 1000 ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 999 ||
        !['pending', 'accepted', 'cancelled'].includes(item.status) ||
        !item.createdByName.trim() || typeof item.createdAt !== 'string' ||
        !Number.isFinite(Date.parse(item.createdAt)) ||
        !Number.isSafeInteger(item.version) || item.version < 1) {
      throw new Error('Invalid order record in bootstrap.')
    }
    if (item.status === 'accepted') {
      if (!item.acceptedByName?.trim() || !item.acceptedAt ||
          !Number.isFinite(Date.parse(item.acceptedAt))) {
        throw new Error('Accepted bootstrap orders require acceptance identity and timestamp.')
      }
    } else if (item.acceptedByName !== null || item.acceptedAt !== null) {
      throw new Error('Unaccepted bootstrap orders cannot contain acceptance details.')
    }
  }
  const paymentTotals = new Map<string, number>()
  for (const item of body.payments) {
    addId(item.syncId, 'payment')
    assertOptionalTimestamp(item.updatedAt, 'payment updatedAt')
    if (!transactions.has(item.transactionSyncId) || !Number.isSafeInteger(item.version) || item.version < 1 ||
        typeof item.paidAt !== 'string' || !item.paidAt) throw new Error('Invalid payment relationship in bootstrap.')
    if (!Number.isFinite(item.amount) || item.amount <= 0) throw new Error('Invalid payment amount in bootstrap.')
    paymentTotals.set(item.transactionSyncId, (paymentTotals.get(item.transactionSyncId) ?? 0) + item.amount)
  }
  for (const [transactionId, item] of transactions) {
    const total = (paymentTotals.get(transactionId) ?? 0) + item.openingPaidBalance
    if (Math.abs(total - item.amountPaid) > 0.000001) {
      throw new Error('Payment history does not reconcile with transaction paid balance: ' + transactionId)
    }
  }
  const tombstoneKeys = new Set<string>()
  for (const item of body.tombstones) {
    assertUuid(item.entitySyncId, 'tombstone entity')
    assertUuid(item.originDeviceId, 'tombstone origin')
    if (!['business_day', 'transaction', 'expense', 'order'].includes(item.entityType) ||
        !Number.isSafeInteger(item.entityVersion) || item.entityVersion < 1 || !item.deletedAt ||
        !Number.isFinite(Date.parse(item.deletedAt))) {
      throw new Error('Invalid tombstone in bootstrap.')
    }
    if (ids.has(item.entitySyncId)) throw new Error('Bootstrap tombstone conflicts with an active record: ' + item.entitySyncId)
    const key = item.entityType + ':' + item.entitySyncId
    if (tombstoneKeys.has(key)) throw new Error('Duplicate bootstrap tombstone: ' + key)
    tombstoneKeys.add(key)
  }
  return body
}

/** Creates a consistent, portable snapshot. Local integer IDs, credentials and file paths are excluded. */
export function createSyncBootstrapSnapshot(db: Database.Database): SyncBootstrapSnapshot {
  const read = db.transaction((): BootstrapBody => {
    const device = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!device?.setting_value) throw new Error('This computer has no registered sync identity.')
    const sequence = db.prepare(
      'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
    ).get(device.setting_value) as { next_sequence: number } | undefined
    if (!sequence) throw new Error('This computer sync sequence is missing.')
    const pending = db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM sync_inbox WHERE apply_status IN ('received', 'failed', 'conflict')) AS incoming,
        (SELECT COUNT(*) FROM sync_conflict_records WHERE resolution_status = 'pending') AS conflicts,
        (SELECT COUNT(*) FROM sync_state WHERE device_id = ? AND sync_status IN ('recovery_required', 'bootstrap_review_required')) AS recovery
    `).get(device.setting_value) as { incoming: number; conflicts: number; recovery: number }
    if (pending.incoming || pending.conflicts || pending.recovery) {
      throw new Error('Bootstrap export is paused until this computer has no unapplied incoming changes, unresolved conflicts, or recovery review.')
    }
    const profile = db.prepare(`
      SELECT sync_id AS syncId, business_name AS businessName, phone, email, address,
        registration_number AS registrationNumber, version, updated_at AS updatedAt
      FROM business_profile WHERE id = 1
    `).get() as BusinessProfile | undefined
    if (!profile) throw new Error('Business profile is missing; bootstrap export is unavailable.')
    const businessDays = db.prepare(`
      SELECT sync_id AS syncId, ethiopian_year AS ethiopianYear,
        ethiopian_month AS ethiopianMonth, ethiopian_day AS ethiopianDay,
        gregorian_date AS gregorianDate, version, updated_at AS updatedAt
      FROM business_days ORDER BY sync_id
    `).all() as BusinessDay[]
    const transactions = db.prepare(`
      SELECT t.sync_id AS syncId, d.sync_id AS businessDaySyncId,
        t.entry_order AS entryOrder, t.category, t.unit, t.price,
        t.customer_name AS customerName, t.amount_paid AS amountPaid,
        t.opening_paid_balance AS openingPaidBalance, t.version,
        t.updated_at AS updatedAt, t.deleted_at AS deletedAt
      FROM daily_transactions t JOIN business_days d ON d.id = t.business_day_id
      ORDER BY t.sync_id
    `).all() as Transaction[]
    const expenses = db.prepare(`
      SELECT e.sync_id AS syncId, d.sync_id AS businessDaySyncId,
        e.entry_order AS entryOrder, e.used_for AS usedFor, e.cost,
        e.version, e.updated_at AS updatedAt, e.deleted_at AS deletedAt
      FROM daily_expenses e JOIN business_days d ON d.id = e.business_day_id
      ORDER BY e.sync_id
    `).all() as Expense[]
    const payments = db.prepare(`
      SELECT p.sync_id AS syncId, t.sync_id AS transactionSyncId,
        p.amount, p.paid_at AS paidAt, p.version, p.updated_at AS updatedAt
      FROM bill_payments p JOIN daily_transactions t ON t.id = p.transaction_id
      ORDER BY p.sync_id
    `).all() as Payment[]
    const orders = hasColumn(db, 'orders', 'sync_id') ? db.prepare(`
      SELECT o.sync_id AS syncId, o.customer_name AS customerName,
        o.customer_phone AS customerPhone, o.item_description AS itemDescription,
        o.quantity, o.notes, o.status,
        COALESCE(NULLIF(o.created_by_name, ''), creator.username) AS createdByName,
        o.created_at AS createdAt,
        COALESCE(o.accepted_by_name, accepter.username) AS acceptedByName,
        o.accepted_at AS acceptedAt, o.version, o.updated_at AS updatedAt
      FROM orders o
      JOIN users creator ON creator.id = o.created_by
      LEFT JOIN users accepter ON accepter.id = o.accepted_by
      ORDER BY o.sync_id
    `).all() as Order[] : []
    const tombstones = db.prepare(`
      SELECT entity_type AS entityType, entity_sync_id AS entitySyncId,
        origin_device_id AS originDeviceId, entity_version AS entityVersion,
        deleted_at AS deletedAt
      FROM sync_tombstones ORDER BY entity_type, entity_sync_id
    `).all() as Tombstone[]
    return {
      protocolVersion: 1,
      snapshotId: randomUUID(),
      sourceDeviceId: device.setting_value,
      sourceLastSequence: sequence.next_sequence,
      createdAt: new Date().toISOString(),
      profile, businessDays, transactions, expenses, payments, orders, tombstones
    }
  })
  const body = read()
  const snapshot = { ...body, contentSha256: digest(body) }
  validateSnapshot(snapshot)
  return snapshot
}

/** Imports once into a genuinely empty receiver, atomically and without local outbox events. */
export function importSyncBootstrapSnapshot(
  db: Database.Database,
  snapshot: SyncBootstrapSnapshot,
  transportContext?: SyncBootstrapImportTransportContext,
  accountWorkspaceContext?: SyncAccountWorkspaceImportContext
): SyncBootstrapImportResult {
  const body = validateSnapshot(snapshot)
  if (transportContext && accountWorkspaceContext) {
    throw new Error('A snapshot cannot use both peer and account-workspace transport contexts.')
  }
  if (accountWorkspaceContext && (!uuidPattern.test(accountWorkspaceContext.workspaceId) ||
      !/^[A-Za-z0-9_-]{10,256}$/.test(accountWorkspaceContext.driveFileId) ||
      !/^[a-f0-9]{64}$/.test(accountWorkspaceContext.fileSha256))) {
    throw new Error('Account-workspace snapshot context is invalid.')
  }
  if (accountWorkspaceContext?.originBaselines) {
    if (!Array.isArray(accountWorkspaceContext.originBaselines) ||
        accountWorkspaceContext.originBaselines.length < 1 || accountWorkspaceContext.originBaselines.length > 10_000) {
      throw new Error('Account checkpoint origin baseline vector is invalid.')
    }
    const origins = new Set<string>()
    for (const baseline of accountWorkspaceContext.originBaselines) {
      assertUuid(baseline.originDeviceId, 'account checkpoint origin')
      if (origins.has(baseline.originDeviceId) ||
          !Number.isSafeInteger(baseline.registrationGeneration) || baseline.registrationGeneration < 1 ||
          !Number.isSafeInteger(baseline.highestContiguousSequence) || baseline.highestContiguousSequence < 0) {
        throw new Error('Account checkpoint origin baseline is invalid or duplicated.')
      }
      origins.add(baseline.originDeviceId)
    }
    const source = accountWorkspaceContext.originBaselines.find(item => item.originDeviceId === snapshot.sourceDeviceId)
    if (!source || source.highestContiguousSequence !== snapshot.sourceLastSequence) {
      throw new Error('Account checkpoint source baseline does not match its snapshot sequence.')
    }
  }
  const localIdentity = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  const localCounter = localIdentity ? db.prepare(
    'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
  ).get(localIdentity.setting_value) as { next_sequence: number } | undefined : undefined
  if (!localIdentity?.setting_value || !localCounter) {
    throw new Error('Receiving computer identity is not initialized; bootstrap is blocked.')
  }
  if (accountWorkspaceContext?.originBaselines?.some(item => item.originDeviceId === localIdentity.setting_value)) {
    throw new Error('Account checkpoint origin vector contains the receiving computer.')
  }
  if (localIdentity.setting_value === snapshot.sourceDeviceId) throw new Error('A computer cannot bootstrap from its own snapshot.')
  if (transportContext && (!/^[0-9a-f]{64}$/.test(transportContext.encryptedPackageSha256) ||
      !/^[0-9a-f]{64}$/.test(transportContext.transferSha256) ||
      !uuidPattern.test(transportContext.sourceCredentialId))) {
    throw new Error('Bootstrap transport integrity context is invalid.')
  }
  const localCredential = db.prepare(`
    SELECT credential_id FROM device_credentials
    WHERE device_id = ? AND status = 'active'
    ORDER BY activated_at DESC, credential_id DESC LIMIT 1
  `).get(localIdentity.setting_value) as { credential_id: string } | undefined
  if (transportContext && !localCredential) {
    throw new Error('Receiving computer has no active signing credential; bootstrap import is blocked.')
  }
  // Check business history first so a repeated import reports the existing
  // receiver-data guard, even when the imported source is now pending review.
  isEmptyReceiver(db)
  if (localCounter.next_sequence !== 0) {
    throw new Error('Initial bootstrap is blocked because this receiver already has synchronization history.')
  }
  const localSyncState = db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?')
    .get(localIdentity.setting_value) as { sync_status: string } | undefined
  if (localSyncState && localSyncState.sync_status !== 'idle') {
    throw new Error('Initial bootstrap is blocked while this receiver has an unresolved recovery or review state.')
  }

  if (accountWorkspaceContext) {
    const origins = accountWorkspaceContext.originBaselines ?? [{
      originDeviceId: snapshot.sourceDeviceId,
      registrationGeneration: 1,
      highestContiguousSequence: snapshot.sourceLastSequence
    }]
    for (const origin of origins) {
      const existingSource = db.prepare('SELECT status FROM devices WHERE id = ?')
        .get(origin.originDeviceId) as { status: string } | undefined
      const existingCursor = db.prepare(`
        SELECT 1 AS present FROM sync_cloud_receive_cursors
        WHERE workspace_id = ? AND origin_device_id = ?
      `).get(accountWorkspaceContext.workspaceId, origin.originDeviceId)
      if (existingSource || existingCursor) {
        throw new Error('An account checkpoint origin already has local device or cursor state. Restore is paused for safety.')
      }
    }
  } else {
    // Pairing registers the source device before bootstrap. Preserve that approved
    // identity and credential instead of trying to insert the same device again.
    const existingSource = db.prepare(`
      SELECT d.status AS deviceStatus, s.sync_status AS syncStatus,
        c.credential_id AS activeCredentialId
      FROM devices d
      LEFT JOIN sync_state s ON s.device_id = d.id
      LEFT JOIN device_credentials c ON c.device_id = d.id AND c.status = 'active'
      WHERE d.id = ?
      ORDER BY c.activated_at DESC, c.credential_id DESC
      LIMIT 1
    `).get(snapshot.sourceDeviceId) as {
      deviceStatus: string; syncStatus: string | null; activeCredentialId: string | null
    } | undefined
    if (!existingSource || existingSource.deviceStatus !== 'active' ||
        existingSource.syncStatus !== 'idle' || !existingSource.activeCredentialId) {
      throw new Error('Bootstrap source must be an active, approved peer with no pending recovery review.')
    }
    const existingDelivery = db.prepare(
      'SELECT bootstrap_status FROM sync_peer_delivery_state WHERE peer_device_id = ?'
    ).get(snapshot.sourceDeviceId) as { bootstrap_status: string } | undefined
    if (!existingDelivery || existingDelivery.bootstrap_status !== 'pending') {
      throw new Error('Initial bootstrap requires an active approved peer that is still pending bootstrap.')
    }
  }
  withSyncApplyContext(db, () => {
    isEmptyReceiver(db, Boolean(accountWorkspaceContext))
    const insertDay = db.prepare(`
      INSERT INTO business_days(
        ethiopian_year, ethiopian_month, ethiopian_day, gregorian_date,
        sync_id, version, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `)
    const dayIds = new Map<string, number>()
    for (const day of body.businessDays) {
      const result = insertDay.run(day.ethiopianYear, day.ethiopianMonth, day.ethiopianDay,
        day.gregorianDate, day.syncId, day.version, day.updatedAt)
      dayIds.set(day.syncId, Number(result.lastInsertRowid))
    }

    const insertTransaction = db.prepare(`
      INSERT INTO daily_transactions(
        business_day_id, entry_order, category, unit, price, customer_name,
        amount_paid, opening_paid_balance, sync_id, version, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const transactionIds = new Map<string, number>()
    for (const item of body.transactions) {
      const dayId = dayIds.get(item.businessDaySyncId)
      if (!dayId) throw new Error('Bootstrap transaction references a missing business day.')
      const result = insertTransaction.run(dayId, item.entryOrder, item.category, item.unit,
        item.price, item.customerName, item.amountPaid, item.openingPaidBalance,
        item.syncId, item.version, item.updatedAt, item.deletedAt)
      transactionIds.set(item.syncId, Number(result.lastInsertRowid))
    }

    const insertExpense = db.prepare(`
      INSERT INTO daily_expenses(
        business_day_id, entry_order, used_for, cost, sync_id, version, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `)
    for (const item of body.expenses) {
      const dayId = dayIds.get(item.businessDaySyncId)
      if (!dayId) throw new Error('Bootstrap expense references a missing business day.')
      insertExpense.run(dayId, item.entryOrder, item.usedFor, item.cost,
        item.syncId, item.version, item.updatedAt, item.deletedAt)
    }

    const insertPayment = db.prepare(`
      INSERT INTO bill_payments(transaction_id, amount, paid_at, sync_id, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    for (const item of body.payments) {
      const transactionId = transactionIds.get(item.transactionSyncId)
      if (!transactionId) throw new Error('Bootstrap payment references a missing transaction.')
      insertPayment.run(transactionId, item.amount, item.paidAt, item.syncId, item.version, item.updatedAt)
    }

    const orders = body.orders ?? []
    if (orders.length) {
      const localActor = db.prepare(`
        SELECT id FROM users WHERE is_active = 1
        ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, id LIMIT 1
      `).get() as { id: number } | undefined
      if (!localActor) throw new Error('Order restoration requires an active local user account.')
      const insertOrder = db.prepare(`
        INSERT INTO orders(
          customer_name, customer_phone, item_description, quantity, notes, status,
          created_by, created_by_name, created_at, accepted_by, accepted_by_name,
          accepted_at, sync_id, version, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      for (const item of orders) {
        insertOrder.run(
          item.customerName, item.customerPhone, item.itemDescription, item.quantity,
          item.notes, item.status, localActor.id, item.createdByName, item.createdAt,
          item.status === 'accepted' ? localActor.id : null,
          item.acceptedByName, item.acceptedAt, item.syncId, item.version, item.updatedAt
        )
      }
    }

    const insertTombstone = db.prepare(`
      INSERT INTO sync_tombstones(
        entity_type, entity_sync_id, origin_device_id, entity_version, deleted_at
      ) VALUES (?, ?, ?, ?, ?)
    `)
    for (const item of body.tombstones) {
      insertTombstone.run(item.entityType, item.entitySyncId, item.originDeviceId,
        item.entityVersion, item.deletedAt)
    }

    db.prepare(`
      UPDATE business_profile SET
        business_name = ?, phone = ?, email = ?, address = ?,
        registration_number = ?, sync_id = ?, version = ?, updated_at = ?
      WHERE id = 1
    `).run(body.profile.businessName, body.profile.phone, body.profile.email,
      body.profile.address, body.profile.registrationNumber, body.profile.syncId,
      body.profile.version, body.profile.updatedAt)

    if (accountWorkspaceContext) {
      db.prepare(`
        INSERT INTO sync_cloud_snapshot_imports(
          snapshot_id, workspace_id, drive_file_id, source_device_id,
          source_last_sequence, content_sha256, file_sha256
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(snapshot.snapshotId, accountWorkspaceContext.workspaceId,
        accountWorkspaceContext.driveFileId, snapshot.sourceDeviceId,
        snapshot.sourceLastSequence, snapshot.contentSha256, accountWorkspaceContext.fileSha256)
      if (accountWorkspaceContext.originBaselines) {
        for (const baseline of accountWorkspaceContext.originBaselines) {
          db.prepare(`
            INSERT INTO devices(id, device_name, status)
            VALUES (?, 'Google Drive account device', 'cloud')
          `).run(baseline.originDeviceId)
          db.prepare(`
            INSERT INTO sync_state(device_id, last_server_sequence, sync_status)
            VALUES (?, ?, 'idle')
          `).run(baseline.originDeviceId, baseline.highestContiguousSequence)
          db.prepare(`
            INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence)
            VALUES (?, ?, ?)
          `).run(accountWorkspaceContext.workspaceId, baseline.originDeviceId, baseline.highestContiguousSequence)
        }
      } else {
        db.prepare(`
          INSERT OR IGNORE INTO devices(id, device_name, status)
          VALUES (?, 'Google Drive account device', 'cloud')
        `).run(snapshot.sourceDeviceId)
        db.prepare(`
          INSERT INTO sync_state(device_id, last_server_sequence, sync_status)
          VALUES (?, ?, 'idle')
          ON CONFLICT(device_id) DO NOTHING
        `).run(snapshot.sourceDeviceId, snapshot.sourceLastSequence)
        db.prepare(`
          INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence)
          VALUES (?, ?, ?)
        `).run(accountWorkspaceContext.workspaceId, snapshot.sourceDeviceId, snapshot.sourceLastSequence)
      }
    } else {
      const manifestValues = [snapshot.snapshotId, snapshot.sourceDeviceId, snapshot.sourceLastSequence, snapshot.contentSha256,
        body.businessDays.length, body.transactions.length, body.expenses.length, body.payments.length,
        orders.length, body.tombstones.length,
        transportContext ? localIdentity.setting_value : null,
        transportContext?.encryptedPackageSha256 ?? null,
        transportContext?.transferSha256 ?? null,
        transportContext ? localCredential?.credential_id : null,
        transportContext ? 'pending' : 'legacy',
        transportContext?.sourceCredentialId ?? null]
      if (hasColumn(db, 'sync_bootstrap_imports', 'imported_orders')) {
        db.prepare(`
          INSERT INTO sync_bootstrap_imports(
            snapshot_id, source_device_id, source_last_sequence, content_sha256, imported_business_days,
            imported_transactions, imported_expenses, imported_payments, imported_orders, imported_tombstones,
            recipient_device_id, encrypted_package_sha256, transfer_sha256, recipient_credential_id, review_status,
            source_credential_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(...manifestValues)
      } else {
        db.prepare(`
          INSERT INTO sync_bootstrap_imports(
            snapshot_id, source_device_id, source_last_sequence, content_sha256, imported_business_days,
            imported_transactions, imported_expenses, imported_payments, imported_tombstones,
            recipient_device_id, encrypted_package_sha256, transfer_sha256, recipient_credential_id, review_status,
            source_credential_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(...manifestValues.filter((_, index) => index !== 8))
      }
  
      db.prepare(`
        INSERT OR IGNORE INTO devices(id, device_name, status)
        VALUES (?, 'Bootstrap source', 'bootstrap_pending')
      `).run(snapshot.sourceDeviceId)
      db.prepare(`
        INSERT INTO sync_state(device_id, last_server_sequence, sync_status)
        VALUES (?, ?, 'bootstrap_review_required')
        ON CONFLICT(device_id) DO UPDATE SET
          last_server_sequence = excluded.last_server_sequence,
          sync_status = 'bootstrap_review_required'
      `).run(snapshot.sourceDeviceId, snapshot.sourceLastSequence)
  
      db.prepare(`
        UPDATE sync_state SET sync_status = 'bootstrap_review_required'
        WHERE device_id = ?
      `).run(localIdentity.setting_value)
    }
    const identityAfterImport = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as { setting_value: string } | undefined
    const counterAfterImport = db.prepare('SELECT next_sequence FROM sync_device_counters WHERE device_id = ?').get(localIdentity.setting_value) as { next_sequence: number } | undefined
    if (identityAfterImport?.setting_value !== localIdentity.setting_value || counterAfterImport?.next_sequence !== localCounter.next_sequence || count(db, 'sync_queue') !== 0) {
      throw new Error('Bootstrap changed local identity or generated local synchronization history.')
    }
    // This callback is deliberately synchronous and runs before the transaction
    // commits. Recovery state therefore cannot be separated from restored data.
    accountWorkspaceContext?.onImported?.()
  })

  return {
    snapshotId: snapshot.snapshotId,
    businessDays: body.businessDays.length,
    transactions: body.transactions.length,
    expenses: body.expenses.length,
    payments: body.payments.length,
    orders: (body.orders ?? []).length,
    tombstones: body.tombstones.length
  }
}
