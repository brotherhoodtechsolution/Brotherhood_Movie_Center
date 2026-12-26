import type Database from 'better-sqlite3'

export interface PendingGoogleDriveSyncConflict {
  id: string
  entityType: string
  operation: 'INSERT' | 'UPDATE' | 'DELETE'
  localVersion: number | null
  incomingVersion: number
  reason: string
  detectedAt: string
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
  return db.prepare(`
    SELECT
      id,
      entity_type AS entityType,
      operation,
      local_version AS localVersion,
      incoming_version AS incomingVersion,
      reason,
      detected_at AS detectedAt
    FROM sync_conflict_records
    WHERE resolution_status = 'pending'
    ORDER BY detected_at DESC, id
    LIMIT ?
  `).all(limit) as PendingGoogleDriveSyncConflict[]
}

export function countPendingGoogleDriveSyncConflicts(db: Database.Database): number {
  const row = db.prepare(`
    SELECT COUNT(*) AS count
    FROM sync_conflict_records
    WHERE resolution_status = 'pending'
  `).get() as { count: number }
  return row.count
}
