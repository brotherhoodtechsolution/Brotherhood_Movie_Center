import type Database from 'better-sqlite3'

export interface PendingGoogleDriveSyncConflict {
  id: string
  entityType: string
  operation: 'INSERT' | 'UPDATE' | 'DELETE'
  localVersion: number | null
  incomingVersion: number
  reason: string
  detectedAt: string
  keepLocalAvailable: boolean
}

type ConflictEligibilityRow = {
  id: string
  origin_device_id: string
  change_id: string
  entity_type: string
  entity_sync_id: string
  operation: string
  local_version: number | null
  incoming_version: number
  local_payload: string | null
  incoming_payload: string
  reason: string
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(object).sort().map(key => [key, canonical(object[key])]))
  }
  return value
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value)) ?? ''
}

function readCurrentSnapshot(db: Database.Database, conflict: ConflictEligibilityRow): {
  version: number
  payload: Record<string, unknown>
  paymentCount?: number
  amountPaid?: number
  openingPaidBalance?: number
} | null {
  if (conflict.entity_type === 'business_profile') {
    const row = db.prepare(`
      SELECT version, sync_id AS syncId, business_name AS businessName,
        phone, email, address, registration_number AS registrationNumber
      FROM business_profile WHERE sync_id = ?
    `).get(conflict.entity_sync_id) as {
      version: number; syncId: string; businessName: string
      phone: string; email: string; address: string; registrationNumber: string
    } | undefined
    return row ? {
      version: row.version,
      payload: {
        syncId: row.syncId, version: row.version, businessName: row.businessName,
        phone: row.phone, email: row.email, address: row.address,
        registrationNumber: row.registrationNumber
      }
    } : null
  }

  if (conflict.entity_type === 'expense') {
    const row = db.prepare(`
      SELECT e.version, e.sync_id AS syncId, e.entry_order AS entryOrder,
        e.used_for AS usedFor, e.cost, b.sync_id AS businessDaySyncId
      FROM daily_expenses e
      JOIN business_days b ON b.id = e.business_day_id
      WHERE e.sync_id = ?
    `).get(conflict.entity_sync_id) as {
      version: number; syncId: string; entryOrder: number
      usedFor: string; cost: number; businessDaySyncId: string
    } | undefined
    return row ? {
      version: row.version,
      payload: {
        syncId: row.syncId, version: row.version, businessDaySyncId: row.businessDaySyncId,
        entryOrder: row.entryOrder, usedFor: row.usedFor, cost: row.cost
      }
    } : null
  }

  if (conflict.entity_type === 'transaction') {
    const row = db.prepare(`
      SELECT t.id, t.version, t.sync_id AS syncId, t.entry_order AS entryOrder,
        t.category, t.unit, t.price, t.customer_name AS customerName,
        t.amount_paid AS amountPaid, t.opening_paid_balance AS openingPaidBalance,
        b.sync_id AS businessDaySyncId
      FROM daily_transactions t
      JOIN business_days b ON b.id = t.business_day_id
      WHERE t.sync_id = ?
    `).get(conflict.entity_sync_id) as {
      id: number; version: number; syncId: string; entryOrder: number; category: string
      unit: number | string; price: number; customerName: string; amountPaid: number
      openingPaidBalance: number; businessDaySyncId: string
    } | undefined
    if (!row) return null
    const paymentCount = (db.prepare(
      'SELECT COUNT(*) AS count FROM bill_payments WHERE transaction_id = ?'
    ).get(row.id) as { count: number }).count
    return {
      version: row.version,
      paymentCount,
      amountPaid: row.amountPaid,
      openingPaidBalance: row.openingPaidBalance,
      payload: {
        syncId: row.syncId, version: row.version, businessDaySyncId: row.businessDaySyncId,
        entryOrder: row.entryOrder, category: row.category, unit: row.unit,
        price: row.price, customerName: row.customerName, amountPaid: row.amountPaid,
        openingPaidBalance: row.openingPaidBalance
      }
    }
  }
  return null
}

/**
 * Mirrors the safety gates used by the keep-local resolver so the UI only
 * offers the action when the current database state is eligible. The resolver
 * repeats every check transactionally before making changes.
 */
function canKeepLocal(db: Database.Database, conflict: ConflictEligibilityRow): boolean {
  if (conflict.reason !== 'The incoming version does not directly follow the local version.' ||
      !['transaction', 'expense', 'business_profile'].includes(conflict.entity_type) ||
      conflict.operation !== 'UPDATE' ||
      conflict.local_version === null ||
      !Number.isSafeInteger(conflict.local_version) ||
      !Number.isSafeInteger(conflict.incoming_version) ||
      conflict.incoming_version < 1) return false

  const settings = db.prepare(`
    SELECT setting_key AS key, setting_value AS value FROM app_settings
    WHERE setting_key IN ('sync_device_id', 'google_drive_auto_workspace_id')
  `).all() as { key: string; value: string }[]
  const values = new Map(settings.map(row => [row.key, row.value]))
  const localDeviceId = values.get('sync_device_id')
  const workspaceId = values.get('google_drive_auto_workspace_id')
  if (!localDeviceId || !workspaceId) return false

  const origin = db.prepare('SELECT status FROM devices WHERE id = ?')
    .get(conflict.origin_device_id) as { status: string } | undefined
  if (!origin || origin.status !== 'cloud') return false

  const inbox = db.prepare(`
    SELECT device_sequence AS deviceSequence, apply_status AS applyStatus
    FROM sync_inbox WHERE change_id = ? AND origin_device_id = ?
  `).get(conflict.change_id, conflict.origin_device_id) as {
    deviceSequence: number; applyStatus: string
  } | undefined
  if (!inbox || inbox.applyStatus !== 'conflict') return false

  const cursor = db.prepare(`
    SELECT last_applied_sequence FROM sync_cloud_receive_cursors
    WHERE workspace_id = ? AND origin_device_id = ?
  `).get(workspaceId, conflict.origin_device_id) as { last_applied_sequence: number } | undefined
  const state = db.prepare(`
    SELECT last_server_sequence AS lastSequence, sync_status AS status
    FROM sync_state WHERE device_id = ?
  `).get(conflict.origin_device_id) as { lastSequence: number; status: string } | undefined
  if (!cursor || !state || cursor.last_applied_sequence !== inbox.deviceSequence ||
      state.lastSequence !== inbox.deviceSequence || state.status !== 'conflict') return false

  const unresolved = db.prepare(`
    SELECT COUNT(*) AS count FROM sync_conflict_records
    WHERE entity_type = ? AND entity_sync_id = ? AND resolution_status = 'pending'
  `).get(conflict.entity_type, conflict.entity_sync_id) as { count: number }
  if (unresolved.count !== 1) return false

  if (db.prepare(
    'SELECT 1 AS present FROM sync_tombstones WHERE entity_type = ? AND entity_sync_id = ?'
  ).get(conflict.entity_type, conflict.entity_sync_id)) return false

  const current = readCurrentSnapshot(db, conflict)
  if (!current || current.version !== conflict.local_version ||
      conflict.incoming_version < current.version || !conflict.local_payload) return false

  try {
    const localPayload = JSON.parse(conflict.local_payload) as unknown
    const incomingPayload = JSON.parse(conflict.incoming_payload) as Record<string, unknown>
    if (canonicalJson(current.payload) !== canonicalJson(localPayload) ||
        incomingPayload.syncId !== conflict.entity_sync_id ||
        incomingPayload.version !== conflict.incoming_version) return false
  } catch {
    return false
  }

  if (conflict.entity_type === 'transaction' &&
      ((current.paymentCount ?? 0) > 0 || (current.amountPaid ?? 0) !== 0 ||
       (current.openingPaidBalance ?? 0) !== 0)) return false

  return true
}

/**
 * Returns a small, read-only summary for the administrator's sync screen.
 * Business payloads are deliberately excluded from this diagnostic view.
 */
export function listPendingGoogleDriveSyncConflicts(
  db: Database.Database,
  limit = 20
): PendingGoogleDriveSyncConflict[] {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new Error('Conflict summary limit must be between 1 and 100.')
  }
  const rows = db.prepare(`
    SELECT
      id,
      origin_device_id,
      change_id,
      entity_type,
      entity_sync_id,
      operation,
      local_version,
      incoming_version,
      local_payload,
      incoming_payload,
      reason,
      detected_at AS detectedAt
    FROM sync_conflict_records
    WHERE resolution_status = 'pending'
    ORDER BY detected_at DESC, id
    LIMIT ?
  `).all(limit) as (ConflictEligibilityRow & { detectedAt: string })[]

  return rows.map(conflict => ({
    id: conflict.id,
    entityType: conflict.entity_type,
    operation: conflict.operation as 'INSERT' | 'UPDATE' | 'DELETE',
    localVersion: conflict.local_version,
    incomingVersion: conflict.incoming_version,
    reason: conflict.reason,
    detectedAt: conflict.detectedAt,
    keepLocalAvailable: canKeepLocal(db, conflict)
  }))
}

export function countPendingGoogleDriveSyncConflicts(db: Database.Database): number {
  const row = db.prepare(`
    SELECT COUNT(*) AS count
    FROM sync_conflict_records
    WHERE resolution_status = 'pending'
  `).get() as { count: number }
  return row.count
}
