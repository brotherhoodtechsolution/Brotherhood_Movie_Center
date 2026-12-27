import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'

type ConflictRow = {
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
  resolution_status: string
  reason: string
}

type DecisionResult = {
  conflictId: string
  policy: 'keep_local'
  resultingChangeIds: string[]
  resultingEntityVersion: number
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

function digestDecision(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function readCurrentEntity(db: Database.Database, conflict: ConflictRow): {
  id: number
  version: number
  payload: Record<string, unknown>
  paymentCount?: number
  amountPaid?: number
  openingPaidBalance?: number
} {
  if (conflict.entity_type === 'business_profile') {
    const row = db.prepare(`
      SELECT id, version, sync_id AS syncId, business_name AS businessName,
        phone, email, address, registration_number AS registrationNumber
      FROM business_profile WHERE sync_id = ?
    `).get(conflict.entity_sync_id) as {
      id: number; version: number; syncId: string; businessName: string
      phone: string; email: string; address: string; registrationNumber: string
    } | undefined
    if (!row) throw new Error('The conflicted business profile no longer exists. Manual reconciliation is required.')
    return {
      id: row.id,
      version: row.version,
      payload: {
        syncId: row.syncId, version: row.version, businessName: row.businessName,
        phone: row.phone, email: row.email, address: row.address,
        registrationNumber: row.registrationNumber
      }
    }
  }

  if (conflict.entity_type === 'expense') {
    const row = db.prepare(`
      SELECT e.id, e.version, e.sync_id AS syncId, e.entry_order AS entryOrder,
        e.used_for AS usedFor, e.cost, b.sync_id AS businessDaySyncId
      FROM daily_expenses e
      JOIN business_days b ON b.id = e.business_day_id
      WHERE e.sync_id = ?
    `).get(conflict.entity_sync_id) as {
      id: number; version: number; syncId: string; entryOrder: number
      usedFor: string; cost: number; businessDaySyncId: string
    } | undefined
    if (!row) throw new Error('The conflicted expense no longer exists. Manual reconciliation is required.')
    return {
      id: row.id,
      version: row.version,
      payload: {
        syncId: row.syncId, version: row.version, businessDaySyncId: row.businessDaySyncId,
        entryOrder: row.entryOrder, usedFor: row.usedFor, cost: row.cost
      }
    }
  }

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
  if (!row) throw new Error('The conflicted transaction no longer exists. Manual reconciliation is required.')
  const paymentCount = (db.prepare(
    'SELECT COUNT(*) AS count FROM bill_payments WHERE transaction_id = ?'
  ).get(row.id) as { count: number }).count
  return {
    id: row.id,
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

/**
 * Resolves only simple UPDATE version conflicts by retaining the exact current
 * local business values and publishing a new, higher-version corrective change.
 * Payments, deletes, inserts, and structural collisions remain manual-only.
 */
export function resolveGoogleDriveSyncConflictKeepLocal(
  db: Database.Database,
  input: { conflictId: string; actorUserId: number; workspaceId: string }
): DecisionResult {
  if (!Number.isSafeInteger(input.actorUserId) || input.actorUserId < 1) {
    throw new Error('A valid administrator identity is required to resolve a sync conflict.')
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.workspaceId)) {
    throw new Error('Automatic sync workspace identity is invalid.')
  }
  if (db.inTransaction) throw new Error('Conflict resolution must own its transaction boundary.')

  const resolve = db.transaction((): DecisionResult => {
    const actor = db.prepare(
      'SELECT app_role AS role, is_active AS isActive FROM users WHERE id = ?'
    ).get(input.actorUserId) as { role: string; isActive: number } | undefined
    if (!actor || actor.isActive !== 1 || actor.role !== 'admin') {
      throw new Error('Only an active administrator can resolve synchronization conflicts.')
    }

    const conflict = db.prepare(`
      SELECT id, origin_device_id, change_id, entity_type, entity_sync_id, operation,
        local_version, incoming_version, local_payload, incoming_payload, resolution_status, reason
      FROM sync_conflict_records WHERE id = ?
    `).get(input.conflictId) as ConflictRow | undefined
    if (!conflict || conflict.resolution_status !== 'pending') {
      throw new Error('This synchronization conflict is no longer pending.')
    }
    if (conflict.reason !== 'The incoming version does not directly follow the local version.') {
      throw new Error('Only straightforward version-gap conflicts can use automatic keep-local resolution. This conflict requires manual reconciliation.')
    }
    if (!['transaction', 'expense', 'business_profile'].includes(conflict.entity_type) ||
        conflict.operation !== 'UPDATE' ||
        conflict.local_version === null ||
        !Number.isSafeInteger(conflict.local_version) ||
        !Number.isSafeInteger(conflict.incoming_version) ||
        conflict.incoming_version < 1) {
      throw new Error('This conflict type is not eligible for automatic keep-local resolution. Manual reconciliation is required.')
    }

    const localDevice = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!localDevice?.setting_value) throw new Error('Local synchronization device identity is unavailable.')

    const origin = db.prepare('SELECT status FROM devices WHERE id = ?')
      .get(conflict.origin_device_id) as { status: string } | undefined
    if (!origin || origin.status !== 'cloud') {
      throw new Error('This conflict is not from a verified Google Drive account device.')
    }

    const inbox = db.prepare(`
      SELECT device_sequence AS deviceSequence, apply_status AS applyStatus
      FROM sync_inbox WHERE change_id = ? AND origin_device_id = ?
    `).get(conflict.change_id, conflict.origin_device_id) as {
      deviceSequence: number; applyStatus: string
    } | undefined
    if (!inbox || inbox.applyStatus !== 'conflict') {
      throw new Error('The original incoming change is not in the expected conflict state.')
    }

    const cursor = db.prepare(`
      SELECT last_applied_sequence FROM sync_cloud_receive_cursors
      WHERE workspace_id = ? AND origin_device_id = ?
    `).get(input.workspaceId, conflict.origin_device_id) as { last_applied_sequence: number } | undefined
    const state = db.prepare(
      'SELECT last_server_sequence AS lastSequence, sync_status AS status FROM sync_state WHERE device_id = ?'
    ).get(conflict.origin_device_id) as { lastSequence: number; status: string } | undefined
    if (!cursor || !state || cursor.last_applied_sequence !== inbox.deviceSequence ||
        state.lastSequence !== inbox.deviceSequence || state.status !== 'conflict') {
      throw new Error('The conflict is not at the paused account receive cursor. Sync remains paused for recovery.')
    }

    const unresolvedForEntity = db.prepare(`
      SELECT COUNT(*) AS count FROM sync_conflict_records
      WHERE entity_type = ? AND entity_sync_id = ? AND resolution_status = 'pending'
    `).get(conflict.entity_type, conflict.entity_sync_id) as { count: number }
    if (unresolvedForEntity.count !== 1) {
      throw new Error('This entity has multiple pending conflicts. Manual reconciliation is required.')
    }

    const tombstone = db.prepare(
      'SELECT 1 AS present FROM sync_tombstones WHERE entity_type = ? AND entity_sync_id = ?'
    ).get(conflict.entity_type, conflict.entity_sync_id)
    if (tombstone) {
      throw new Error('This record has a deletion tombstone. Automatic keep-local resolution is blocked.')
    }

    const current = readCurrentEntity(db, conflict)
    if (current.version !== conflict.local_version || !conflict.local_payload ||
        canonicalJson(current.payload) !== canonicalJson(JSON.parse(conflict.local_payload))) {
      throw new Error('The local record changed after this conflict was detected. Refresh and reconcile manually.')
    }

    if (conflict.incoming_version < current.version) {
      throw new Error('The incoming version is older than the current local version. A safe single-event correction is not possible.')
    }

    if (conflict.entity_type === 'transaction' &&
        ((current.paymentCount ?? 0) > 0 || (current.amountPaid ?? 0) !== 0 ||
         (current.openingPaidBalance ?? 0) !== 0)) {
      throw new Error('Transactions with payment history or paid balances cannot use automatic keep-local resolution.')
    }

    const incoming = JSON.parse(conflict.incoming_payload) as Record<string, unknown>
    if (incoming.syncId !== conflict.entity_sync_id || incoming.version !== conflict.incoming_version) {
      throw new Error('The stored incoming conflict snapshot is inconsistent. Manual reconciliation is required.')
    }

    const baseVersion = Math.max(current.version, conflict.incoming_version)
    const table = conflict.entity_type === 'transaction' ? 'daily_transactions'
      : conflict.entity_type === 'expense' ? 'daily_expenses' : 'business_profile'
    const before = db.prepare(
      'SELECT COUNT(*) AS count FROM sync_queue'
    ).get() as { count: number }

    // The first update advances the local version without creating an event.
    // The second no-op data update invokes the normal journal trigger, producing
    // one corrective event at baseVersion + 1 with the unchanged local values.
    db.prepare('UPDATE ' + table + ' SET version = ? WHERE id = ?').run(baseVersion, current.id)
    db.prepare('UPDATE ' + table + ' SET updated_at = updated_at WHERE id = ?').run(current.id)

    const after = db.prepare(
      'SELECT COUNT(*) AS count FROM sync_queue'
    ).get() as { count: number }
    if (after.count !== before.count + 1) {
      throw new Error('A corrective sync change could not be created safely. The conflict remains pending.')
    }
    const outgoing = db.prepare(`
      SELECT id, entity_version AS entityVersion, entity_sync_id AS entitySyncId,
        device_sequence AS deviceSequence, origin_device_id AS originDeviceId
      FROM sync_queue
      WHERE device_id = ? AND entity_sync_id = ?
      ORDER BY device_sequence DESC LIMIT 1
    `).get(localDevice.setting_value, conflict.entity_sync_id) as {
      id: string; entityVersion: number; entitySyncId: string
      deviceSequence: number; originDeviceId: string
    } | undefined
    if (!outgoing || outgoing.entitySyncId !== conflict.entity_sync_id ||
        outgoing.originDeviceId !== localDevice.setting_value ||
        outgoing.entityVersion !== baseVersion + 1) {
      throw new Error('The corrective sync journal entry failed verification. The conflict remains pending.')
    }

    const createdAt = new Date().toISOString()
    const decisionId = randomUUID()
    const resultIds = [outgoing.id]
    const decisionBody = {
      decisionId, conflictId: conflict.id, actorUserId: String(input.actorUserId),
      policy: 'keep_local', resultingChangeIds: resultIds,
      resultingEntityVersion: outgoing.entityVersion, createdAt
    }
    const decisionDigest = digestDecision(decisionBody)
    db.prepare(`
      INSERT INTO sync_conflict_resolution_audit(
        decision_id, conflict_id, actor_user_id, policy,
        resulting_change_ids_json, decision_digest, created_at
      ) VALUES (?, ?, ?, 'keep_local', ?, ?, ?)
    `).run(decisionId, conflict.id, String(input.actorUserId),
      JSON.stringify(resultIds), decisionDigest, createdAt)
    db.prepare(`
      INSERT INTO audit_logs(user_id, action, entity, entity_id, details)
      VALUES (?, 'resolve-sync-conflict-keep-local', 'sync-conflict', NULL, ?)
    `).run(input.actorUserId, JSON.stringify({
      conflictId: conflict.id,
      entityType: conflict.entity_type,
      entitySyncId: conflict.entity_sync_id,
      resultingChangeIds: resultIds,
      resultingEntityVersion: outgoing.entityVersion,
      decisionDigest
    }))

    db.prepare(`
      UPDATE sync_conflict_records
      SET resolution_status = 'resolved', resolved_by = ?, resolved_at = ?
      WHERE id = ? AND resolution_status = 'pending'
    `).run(String(input.actorUserId), createdAt, conflict.id)

    const remaining = db.prepare(`
      SELECT 1 FROM sync_conflict_records
      WHERE origin_device_id = ? AND resolution_status = 'pending' LIMIT 1
    `).get(conflict.origin_device_id)
    if (!remaining) {
      db.prepare(`
        UPDATE sync_state SET sync_status = 'idle', last_sync_at = CURRENT_TIMESTAMP
        WHERE device_id = ? AND sync_status = 'conflict'
      `).run(conflict.origin_device_id)
    }

    return {
      conflictId: conflict.id,
      policy: 'keep_local',
      resultingChangeIds: resultIds,
      resultingEntityVersion: outgoing.entityVersion
    }
  })

  return resolve()
}
