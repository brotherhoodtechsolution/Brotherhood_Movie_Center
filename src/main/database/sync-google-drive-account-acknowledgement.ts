import type Database from 'better-sqlite3'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface GoogleDriveAccountDeviceAcknowledgement {
  protocolVersion: 1
  workspaceId: string
  acknowledgingDeviceId: string
  originDeviceId: string
  highestContiguousSequence: number
  createdAt: string
}

function readLocalDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) {
    throw new Error('Local synchronization device identity is unavailable.')
  }
  return row.setting_value
}

/**
 * Builds acknowledgements only from durable, conflict-free account receive
 * cursors. This is deliberately read-only: it never advances a cursor, resolves
 * a conflict, or deletes cloud history.
 */
export function buildGoogleDriveAccountDeviceAcknowledgements(input: {
  db: Database.Database
  workspaceId: string
  createdAt?: string
}): GoogleDriveAccountDeviceAcknowledgement[] {
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const createdAt = input.createdAt ?? new Date().toISOString()
  if (!Number.isFinite(Date.parse(createdAt))) throw new Error('Acknowledgement timestamp is invalid.')

  const acknowledgingDeviceId = readLocalDeviceId(input.db)
  const rows = input.db.prepare(`
    SELECT cursor.origin_device_id, cursor.last_applied_sequence, cursor.updated_at,
           state.last_server_sequence, state.sync_status, device.status
    FROM sync_cloud_receive_cursors AS cursor
    INNER JOIN sync_state AS state
      ON state.device_id = cursor.origin_device_id
    INNER JOIN devices AS device
      ON device.id = cursor.origin_device_id
    WHERE cursor.workspace_id = ?
    ORDER BY cursor.origin_device_id
  `).all(input.workspaceId) as Array<{
    origin_device_id: string
    last_applied_sequence: number
    updated_at: string
    last_server_sequence: number
    sync_status: string
    status: string
  }>

  const hasPendingConflict = input.db.prepare(`
    SELECT 1 AS present
    FROM sync_conflict_records
    WHERE origin_device_id = ? AND resolution_status = 'pending'
    LIMIT 1
  `)

  const acknowledgements: GoogleDriveAccountDeviceAcknowledgement[] = []
  for (const row of rows) {
    if (!UUID.test(row.origin_device_id) || row.origin_device_id === acknowledgingDeviceId) continue
    if (row.status !== 'cloud' || row.sync_status !== 'idle') continue
    if (!Number.isSafeInteger(row.last_applied_sequence) || row.last_applied_sequence < 1 ||
        !Number.isSafeInteger(row.last_server_sequence) ||
        row.last_server_sequence !== row.last_applied_sequence) continue
    if (hasPendingConflict.get(row.origin_device_id)) continue

    const cursorTimestamp = row.updated_at.replace(' ', 'T') + (/[zZ]|[+-]\\d{2}:?\\d{2}$/.test(row.updated_at) ? '' : 'Z')
    const cursorDate = new Date(cursorTimestamp)
    if (!Number.isFinite(cursorDate.getTime())) continue
    acknowledgements.push({
      protocolVersion: 1,
      workspaceId: input.workspaceId,
      acknowledgingDeviceId,
      originDeviceId: row.origin_device_id,
      highestContiguousSequence: row.last_applied_sequence,
      createdAt: input.createdAt ?? new Date(row.updated_at.replace(' ', 'T') + (/[zZ]|[+-]\\d{2}:?\\d{2}$/.test(row.updated_at) ? '' : 'Z')).toISOString()
    })
  }
  return acknowledgements
}
