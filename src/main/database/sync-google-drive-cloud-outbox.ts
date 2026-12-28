import type Database from 'better-sqlite3'
import {
  publishGoogleDriveCloudChange,
  type GoogleDriveCloudChange,
  type GoogleDriveCloudChangeReference
} from './sync-google-drive-cloud-journal.ts'

interface LocalQueueRow {
  id: string
  origin_device_id: string | null
  device_sequence: number
  protocol_version: number
  entity_type: string
  entity_sync_id: string
  operation: string
  entity_version: number
  payload: string
  created_at: string
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ENTITY_SYNC_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const CHANGE_ID = /^[a-f0-9]{32}$/i
const ENTITY_TYPES = new Set(['business_day', 'transaction', 'expense', 'bill_payment', 'business_profile', 'order'])

function readLocalDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) {
    throw new Error('Local synchronization device identity is unavailable.')
  }
  return row.setting_value
}

/** Converts one durable SQLite journal row without changing its queue state. */
export function mapLocalQueueRowToCloudChange(
  row: LocalQueueRow,
  workspaceId: string,
  expectedDeviceId: string
): GoogleDriveCloudChange {
  if (!UUID.test(workspaceId) || !UUID.test(expectedDeviceId) ||
      !CHANGE_ID.test(row.id) || row.origin_device_id !== expectedDeviceId ||
      !Number.isSafeInteger(row.device_sequence) || row.device_sequence < 1 ||
      row.protocol_version !== 1 || !ENTITY_TYPES.has(row.entity_type) ||
      !ENTITY_SYNC_ID.test(row.entity_sync_id) ||
      !['INSERT', 'UPDATE', 'DELETE'].includes(row.operation) ||
      !Number.isSafeInteger(row.entity_version) || row.entity_version < 1) {
    throw new Error('A local synchronization queue entry has invalid cloud publication metadata.')
  }
  let payload: unknown
  try { payload = JSON.parse(row.payload) } catch {
    throw new Error('A local synchronization queue entry contains invalid JSON.')
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('A local synchronization queue entry contains an invalid payload.')
  }
  const record = payload as Record<string, unknown>
  if (record.syncId !== row.entity_sync_id || record.version !== row.entity_version) {
    throw new Error('A local synchronization queue entry does not match its payload identity or version.')
  }
  const timestamp = new Date(row.created_at.replace(' ', 'T') + (row.created_at.endsWith('Z') ? '' : 'Z'))
  if (!Number.isFinite(timestamp.getTime())) throw new Error('A local synchronization queue entry has an invalid creation timestamp.')
  return {
    protocolVersion: 1,
    workspaceId,
    changeId: row.id,
    originDeviceId: expectedDeviceId,
    deviceSequence: row.device_sequence,
    entityType: row.entity_type,
    entitySyncId: row.entity_sync_id,
    operation: row.operation as GoogleDriveCloudChange['operation'],
    entityVersion: row.entity_version,
    payload: record,
    createdAt: timestamp.toISOString()
  }
}

function saveCloudPublication(
  db: Database.Database,
  change: GoogleDriveCloudChange,
  reference: GoogleDriveCloudChangeReference
): void {
  const save = db.transaction(() => {
    db.prepare(`
      INSERT OR IGNORE INTO sync_cloud_publications(
        change_id, origin_device_id, device_sequence, drive_file_id, content_digest
      ) VALUES (?, ?, ?, ?, ?)
    `).run(change.changeId, change.originDeviceId, change.deviceSequence, reference.fileId, reference.digest)
    const stored = db.prepare(`
      SELECT origin_device_id, device_sequence, drive_file_id, content_digest
      FROM sync_cloud_publications WHERE change_id = ?
    `).get(change.changeId) as {
      origin_device_id: string; device_sequence: number; drive_file_id: string; content_digest: string
    } | undefined
    if (!stored || stored.origin_device_id !== change.originDeviceId ||
        stored.device_sequence !== change.deviceSequence || stored.drive_file_id !== reference.fileId ||
        stored.content_digest !== reference.digest) {
      throw new Error('The cloud publication ledger conflicts with the verified Google Drive record.')
    }
  })
  save()
}

export type GoogleDriveCloudOutboxResult =
  | { status: 'idle' }
  | { status: 'published'; changeId: string; reference: GoogleDriveCloudChangeReference }

/**
 * Publishes one local event in strict per-device sequence order.
 * The publication ledger is written only after Drive confirms and re-downloads
 * the exact record. A crash before the ledger write is safe: Drive publication
 * is idempotent for the same device sequence and payload.
 */
export async function publishNextGoogleDriveCloudChange(input: {
  db: Database.Database
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveCloudOutboxResult> {
  const deviceId = readLocalDeviceId(input.db)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const row = input.db.prepare(`
    SELECT q.id, q.origin_device_id, q.device_sequence, q.protocol_version,
      q.entity_type, q.entity_sync_id, q.operation, q.entity_version,
      q.payload, q.created_at
    FROM sync_queue q
    LEFT JOIN sync_cloud_publications p ON p.change_id = q.id
    LEFT JOIN sync_cloud_snapshot_source_baselines b
      ON b.workspace_id = ? AND b.origin_device_id = q.device_id
    WHERE q.device_id = ? AND p.change_id IS NULL
      AND (b.origin_device_id IS NULL OR q.device_sequence > b.last_sequence)
    ORDER BY q.device_sequence ASC
    LIMIT 1
  `).get(input.workspaceId, deviceId) as LocalQueueRow | undefined
  if (!row) return { status: 'idle' }

  const change = mapLocalQueueRowToCloudChange(row, input.workspaceId, deviceId)
  const reference = await publishGoogleDriveCloudChange({
    accessToken: input.accessToken,
    change,
    ...(input.fetcher ? { fetcher: input.fetcher } : {})
  })
  saveCloudPublication(input.db, change, reference)
  return { status: 'published', changeId: change.changeId, reference }
}

/**
 * Publishes a bounded sequence-ordered batch with limited parallel uploads.
 * Every record is still individually downloaded and verified before its local
 * publication ledger entry is committed. Failed records remain retryable.
 */
export async function publishGoogleDriveCloudChangesBatch(input: {
  db: Database.Database
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
  limit?: number
  concurrency?: number
  publish?: typeof publishGoogleDriveCloudChange
}): Promise<{ publishedCount: number }> {
  const deviceId = readLocalDeviceId(input.db)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const limit = input.limit ?? 20
  const concurrency = input.concurrency ?? 4
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
      !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new Error('Cloud outbox batch limits are invalid.')
  }
  const rows = input.db.prepare(`
    SELECT q.id, q.origin_device_id, q.device_sequence, q.protocol_version,
      q.entity_type, q.entity_sync_id, q.operation, q.entity_version,
      q.payload, q.created_at
    FROM sync_queue q
    LEFT JOIN sync_cloud_publications p ON p.change_id = q.id
    LEFT JOIN sync_cloud_snapshot_source_baselines b
      ON b.workspace_id = ? AND b.origin_device_id = q.device_id
    WHERE q.device_id = ? AND p.change_id IS NULL
      AND (b.origin_device_id IS NULL OR q.device_sequence > b.last_sequence)
    ORDER BY q.device_sequence ASC
    LIMIT ?
  `).all(input.workspaceId, deviceId, limit) as LocalQueueRow[]
  const changes = rows.map(row => mapLocalQueueRowToCloudChange(row, input.workspaceId, deviceId))
  if (changes.length === 0) return { publishedCount: 0 }

  const publish = input.publish ?? publishGoogleDriveCloudChange
  let nextIndex = 0
  let publishedCount = 0
  let failed = false
  let firstError: unknown
  const worker = async (): Promise<void> => {
    while (!failed) {
      const index = nextIndex
      nextIndex += 1
      if (index >= changes.length) return
      const change = changes[index]
      try {
        const reference = await publish({
          accessToken: input.accessToken,
          change,
          ...(input.fetcher ? { fetcher: input.fetcher } : {})
        })
        saveCloudPublication(input.db, change, reference)
        publishedCount += 1
      } catch (error) {
        if (!failed) {
          failed = true
          firstError = error
        }
      }
    }
  }
  await Promise.all(Array.from(
    { length: Math.min(concurrency, changes.length) },
    () => worker()
  ))
  if (failed) throw firstError
  return { publishedCount }
}
