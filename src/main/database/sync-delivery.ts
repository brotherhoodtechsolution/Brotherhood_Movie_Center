import type Database from 'better-sqlite3'
import type { SyncEntityType, SyncOperation, IncomingSyncChange } from './sync-incoming.ts'

export type OutgoingSyncChange = IncomingSyncChange
export interface SyncDeliveryOptions { now?: Date; leaseMs?: number }
export interface SyncDeliveryFailureOptions { now?: Date; retryDelayMs?: number }

interface PeerDeliveryState {
  bootstrap_status: string
  baseline_sequence: number
  last_acknowledged_sequence: number
}
interface QueueRow {
  id: string
  origin_device_id: string
  device_sequence: number
  protocol_version: number
  entity_type: string
  entity_sync_id: string
  operation: string
  entity_version: number
  payload: string
}

function toSqliteTimestamp(date: Date): string {
  if (!Number.isFinite(date.getTime())) throw new Error('Invalid synchronization timestamp.')
  return date.toISOString().replace('T', ' ').replace('Z', '')
}

function requirePeerReady(db: Database.Database, peerDeviceId: string): PeerDeliveryState {
  const peer = db.prepare('SELECT status FROM devices WHERE id = ?').get(peerDeviceId) as { status: string } | undefined
  if (!peer || peer.status !== 'active') throw new Error('Synchronization peer is unknown or inactive.')
  const state = db.prepare(
    'SELECT bootstrap_status, baseline_sequence, last_acknowledged_sequence FROM sync_peer_delivery_state WHERE peer_device_id = ?'
  ).get(peerDeviceId) as PeerDeliveryState | undefined
  if (!state || state.bootstrap_status !== 'ready') {
    throw new Error('Synchronization is paused until this peer completes an approved initial bootstrap.')
  }
  const syncState = db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?').get(peerDeviceId) as { sync_status: string } | undefined
  if (!syncState || syncState.sync_status !== 'idle') {
    throw new Error('Synchronization is paused until this peer is approved and its recovery review is complete.')
  }
  return state
}

function ensurePeerDeliveries(db: Database.Database, peerDeviceId: string, baselineSequence: number): void {
  const local = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!local?.setting_value) throw new Error('Local synchronization identity is unavailable.')
  const legacy = db.prepare(`
    SELECT COUNT(*) AS count FROM sync_queue
    WHERE device_id = ? AND (origin_device_id IS NULL OR origin_device_id <> ? OR device_sequence < 1)
  `).get(local.setting_value, local.setting_value) as { count: number }
  if (legacy.count > 0) {
    throw new Error('Legacy unsequenced synchronization events require bootstrap review before delivery.')
  }
  db.prepare(`
    INSERT OR IGNORE INTO sync_deliveries(peer_device_id, change_id)
    SELECT ?, id FROM sync_queue
    WHERE device_id = ? AND origin_device_id = ? AND device_sequence > ?
  `).run(peerDeviceId, local.setting_value, local.setting_value, baselineSequence)
}

function parseOutgoingChange(row: QueueRow): OutgoingSyncChange {
  const entityTypes = new Set<SyncEntityType>([
    'business_day', 'transaction', 'expense', 'bill_payment', 'business_profile'
  ])
  const operations = new Set<SyncOperation>(['INSERT', 'UPDATE', 'DELETE'])
  if (!/^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(row.id) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(row.origin_device_id) ||
      !Number.isSafeInteger(row.device_sequence) || row.device_sequence < 1 ||
      row.protocol_version !== 1 || !Number.isSafeInteger(row.entity_version) || row.entity_version < 1 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.entity_sync_id) ||
      !entityTypes.has(row.entity_type as SyncEntityType) ||
      !operations.has(row.operation as SyncOperation)) {
    throw new Error('An outgoing synchronization event has invalid envelope metadata.')
  }
  let payload: unknown
  try { payload = JSON.parse(row.payload) } catch {
    throw new Error('An outgoing synchronization event contains invalid JSON.')
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('An outgoing synchronization event contains an invalid payload.')
  }
  const record = payload as Record<string, unknown>
  if (record.syncId !== row.entity_sync_id || record.version !== row.entity_version) {
    throw new Error('An outgoing synchronization event does not match its stored entity identity or version.')
  }
  return {
    changeId: row.id,
    originDeviceId: row.origin_device_id,
    deviceSequence: row.device_sequence,
    protocolVersion: row.protocol_version,
    entityType: row.entity_type as SyncEntityType,
    entitySyncId: row.entity_sync_id,
    operation: row.operation as SyncOperation,
    entityVersion: row.entity_version,
    payload: record
  }
}

/**
 * Call only after the peer has imported and reviewed the authenticated bootstrap.
 * baselineSequence must be sourceLastSequence from that exact verified snapshot.
 */
export function markSyncPeerBootstrapReady(db: Database.Database, peerDeviceId: string, baselineSequence: number): void {
  if (!Number.isSafeInteger(baselineSequence) || baselineSequence < 0) {
    throw new Error('Invalid synchronization bootstrap sequence.')
  }
  const markReady = db.transaction(() => {
    const peer = db.prepare('SELECT status FROM devices WHERE id = ?').get(peerDeviceId) as { status: string } | undefined
    if (!peer || peer.status !== 'active') throw new Error('Only an active approved peer can complete bootstrap.')
    const syncState = db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?').get(peerDeviceId) as { sync_status: string } | undefined
    if (!syncState || syncState.sync_status !== 'idle') {
      throw new Error('Peer bootstrap cannot be finalized before its approval and recovery review are complete.')
    }
    const local = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!local?.setting_value) throw new Error('Local synchronization identity is unavailable.')
    const counter = db.prepare(
      'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
    ).get(local.setting_value) as { next_sequence: number } | undefined
    if (!counter || baselineSequence > counter.next_sequence) {
      throw new Error('Bootstrap sequence is ahead of this computer’s committed change history.')
    }
    const expectedCatchUpEvents = counter.next_sequence - baselineSequence
    const availableCatchUpEvents = db.prepare(`
      SELECT COUNT(*) AS count FROM sync_queue
      WHERE device_id = ? AND origin_device_id = ? AND device_sequence > ?
    `).get(local.setting_value, local.setting_value, baselineSequence) as { count: number }
    if (availableCatchUpEvents.count !== expectedCatchUpEvents) {
      throw new Error('The outgoing change history is incomplete after the bootstrap baseline; synchronization is paused for review.')
    }

    db.prepare('INSERT OR IGNORE INTO sync_peer_delivery_state(peer_device_id) VALUES (?)').run(peerDeviceId)
    const current = db.prepare(
      'SELECT bootstrap_status FROM sync_peer_delivery_state WHERE peer_device_id = ?'
    ).get(peerDeviceId) as { bootstrap_status: string }
    if (current.bootstrap_status === 'ready') {
      throw new Error('Peer bootstrap is already complete; use a reviewed re-bootstrap procedure.')
    }
    db.prepare(`
      UPDATE sync_peer_delivery_state
      SET bootstrap_status = 'ready', baseline_sequence = ?,
          last_acknowledged_sequence = ?, updated_at = CURRENT_TIMESTAMP
      WHERE peer_device_id = ?
    `).run(baselineSequence, baselineSequence, peerDeviceId)
    ensurePeerDeliveries(db, peerDeviceId, baselineSequence)
    db.prepare(`
      UPDATE sync_queue SET sync_status = 'pending'
      WHERE device_id = (SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id')
        AND device_sequence > ?
    `).run(baselineSequence)
  })
  markReady()
}

/** Claims one event at a time to preserve the receiver's strict device sequence. */
export function claimNextSyncDelivery(
  db: Database.Database,
  peerDeviceId: string,
  options: SyncDeliveryOptions = {}
): OutgoingSyncChange | null {
  const now = options.now ?? new Date()
  const leaseMs = options.leaseMs ?? 60_000
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000 || leaseMs > 10 * 60_000) {
    throw new Error('Synchronization delivery lease must be between 1 second and 10 minutes.')
  }
  const nowText = toSqliteTimestamp(now)
  const leaseText = toSqliteTimestamp(new Date(now.getTime() + leaseMs))
  const claim = db.transaction((): OutgoingSyncChange | null => {
    const state = requirePeerReady(db, peerDeviceId)
    ensurePeerDeliveries(db, peerDeviceId, state.baseline_sequence)
    const row = db.prepare(`
      SELECT q.id, q.origin_device_id, q.device_sequence, q.protocol_version,
        q.entity_type, q.entity_sync_id, q.operation, q.entity_version, q.payload
      FROM sync_deliveries d JOIN sync_queue q ON q.id = d.change_id
      WHERE d.peer_device_id = ?
        AND (
          (d.delivery_status IN ('pending', 'failed') AND d.next_attempt_at <= ?)
          OR (d.delivery_status = 'processing' AND d.lease_expires_at <= ?)
        )
        AND NOT EXISTS (
          SELECT 1 FROM sync_deliveries previous
          JOIN sync_queue previous_queue ON previous_queue.id = previous.change_id
          WHERE previous.peer_device_id = d.peer_device_id
            AND previous_queue.origin_device_id = q.origin_device_id
            AND previous_queue.device_sequence < q.device_sequence
            AND previous.delivery_status <> 'acknowledged'
        )
      ORDER BY q.device_sequence ASC LIMIT 1
    `).get(peerDeviceId, nowText, nowText) as QueueRow | undefined
    if (!row) return null
    const update = db.prepare(`
      UPDATE sync_deliveries
      SET delivery_status = 'processing', attempt_count = attempt_count + 1,
          lease_expires_at = ?, last_error = NULL
      WHERE peer_device_id = ? AND change_id = ?
    `).run(leaseText, peerDeviceId, row.id)
    if (update.changes !== 1) throw new Error('Could not claim the outgoing synchronization event.')
    return parseOutgoingChange(row)
  })
  return claim()
}

export function acknowledgeSyncDelivery(db: Database.Database, peerDeviceId: string, changeId: string): void {
  const acknowledge = db.transaction(() => {
    const state = requirePeerReady(db, peerDeviceId)
    const row = db.prepare(`
      SELECT q.device_sequence, d.delivery_status
      FROM sync_deliveries d JOIN sync_queue q ON q.id = d.change_id
      WHERE d.peer_device_id = ? AND d.change_id = ?
    `).get(peerDeviceId, changeId) as { device_sequence: number; delivery_status: string } | undefined
    if (!row) throw new Error('Synchronization acknowledgement does not match a queued delivery.')
    if (row.delivery_status === 'acknowledged') return
    if (row.delivery_status !== 'processing') throw new Error('Only a currently leased synchronization event can be acknowledged.')
    if (row.device_sequence !== state.last_acknowledged_sequence + 1) {
      throw new Error('Synchronization acknowledgement is out of sequence.')
    }
    db.prepare(`
      UPDATE sync_deliveries
      SET delivery_status = 'acknowledged', acknowledged_at = CURRENT_TIMESTAMP,
          lease_expires_at = NULL, last_error = NULL
      WHERE peer_device_id = ? AND change_id = ?
    `).run(peerDeviceId, changeId)
    db.prepare(`
      UPDATE sync_peer_delivery_state
      SET last_acknowledged_sequence = ?, updated_at = CURRENT_TIMESTAMP
      WHERE peer_device_id = ?
    `).run(row.device_sequence, peerDeviceId)
    db.prepare(`
      INSERT OR IGNORE INTO sync_acknowledgements(peer_device_id, change_id)
      VALUES (?, ?)
    `).run(peerDeviceId, changeId)

    const queueRow = db.prepare('SELECT device_sequence FROM sync_queue WHERE id = ?').get(changeId) as { device_sequence: number }
    db.prepare(`
      INSERT OR IGNORE INTO sync_deliveries(peer_device_id, change_id)
      SELECT state.peer_device_id, ?
      FROM sync_peer_delivery_state state JOIN devices peer ON peer.id = state.peer_device_id
      WHERE state.bootstrap_status = 'ready' AND peer.status = 'active'
        AND ? > state.baseline_sequence
    `).run(changeId, queueRow.device_sequence)
    const outstanding = db.prepare(`
      SELECT 1 FROM sync_peer_delivery_state state
      JOIN devices peer ON peer.id = state.peer_device_id
      LEFT JOIN sync_deliveries delivery
        ON delivery.peer_device_id = state.peer_device_id AND delivery.change_id = ?
      WHERE state.bootstrap_status = 'ready' AND peer.status = 'active'
        AND ? > state.baseline_sequence
        AND (delivery.delivery_status IS NULL OR delivery.delivery_status <> 'acknowledged')
      LIMIT 1
    `).get(changeId, queueRow.device_sequence)
    db.prepare(outstanding
      ? "UPDATE sync_queue SET sync_status = 'pending' WHERE id = ?"
      : "UPDATE sync_queue SET sync_status = 'synced' WHERE id = ?"
    ).run(changeId)
  })
  acknowledge()
}

/**
 * Keeps a successfully uploaded event leased while waiting for the peer's
 * authenticated receipt. Unlike failSyncDelivery, this does not increment the
 * retry counter or mark the business change as failed.
 */
export function deferSyncDeliveryUntilAcknowledgement(
  db: Database.Database,
  peerDeviceId: string,
  changeId: string,
  retryDelayMs = 60_000,
  now = new Date()
): void {
  if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 1_000 ||
      retryDelayMs > 24 * 60 * 60_000) {
    throw new Error('Synchronization acknowledgement wait interval is invalid.')
  }
  const leaseExpiresAt = toSqliteTimestamp(new Date(now.getTime() + retryDelayMs))
  const defer = db.transaction(() => {
    const row = db.prepare(`
      SELECT delivery_status FROM sync_deliveries
      WHERE peer_device_id = ? AND change_id = ?
    `).get(peerDeviceId, changeId) as { delivery_status: string } | undefined
    if (!row || row.delivery_status !== 'processing') {
      throw new Error('Only a currently leased synchronization event can wait for acknowledgement.')
    }
    db.prepare(`
      UPDATE sync_deliveries
      SET lease_expires_at = ?, last_error = NULL
      WHERE peer_device_id = ? AND change_id = ?
    `).run(leaseExpiresAt, peerDeviceId, changeId)
    db.prepare("UPDATE sync_queue SET sync_status = 'pending' WHERE id = ?").run(changeId)
  })
  defer()
}

export function failSyncDelivery(
  db: Database.Database,
  peerDeviceId: string,
  changeId: string,
  error: string,
  options: SyncDeliveryFailureOptions = {}
): number {
  if (typeof error !== 'string' || !error.trim()) throw new Error('A synchronization failure reason is required.')
  const now = options.now ?? new Date()
  const fail = db.transaction(() => {
    const row = db.prepare(`
      SELECT attempt_count, delivery_status FROM sync_deliveries
      WHERE peer_device_id = ? AND change_id = ?
    `).get(peerDeviceId, changeId) as { attempt_count: number; delivery_status: string } | undefined
    if (!row || row.delivery_status !== 'processing') {
      throw new Error('Only a currently leased synchronization event can be marked failed.')
    }
    const retryDelayMs = options.retryDelayMs ?? Math.min(15 * 60_000, 1_000 * (2 ** Math.min(row.attempt_count - 1, 10)))
    if (!Number.isSafeInteger(retryDelayMs) || retryDelayMs < 0 || retryDelayMs > 24 * 60 * 60_000) {
      throw new Error('Synchronization retry delay is invalid.')
    }
    const nextAttempt = toSqliteTimestamp(new Date(now.getTime() + retryDelayMs))
    db.prepare(`
      UPDATE sync_deliveries
      SET delivery_status = 'failed', next_attempt_at = ?,
          lease_expires_at = NULL, last_error = ?
      WHERE peer_device_id = ? AND change_id = ?
    `).run(nextAttempt, error.trim().slice(0, 500), peerDeviceId, changeId)
    db.prepare("UPDATE sync_queue SET sync_status = 'failed' WHERE id = ?").run(changeId)
    return retryDelayMs
  })
  return fail()
}
