import type Database from 'better-sqlite3'

export interface LocalSyncIdentitySnapshot {
  deviceId: string
  nextSequence: number
}

/**
 * Captures this installation's identity before replacing its database.
 * Restores are blocked while unacknowledged local or incoming sync work exists.
 */
export function captureLocalSyncIdentity(
  db: Database.Database
): LocalSyncIdentitySnapshot {
  const setting = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined

  if (!setting?.setting_value) {
    throw new Error('This computer has no registered sync identity. Restore is paused for safety.')
  }

  const counter = db.prepare(
    'SELECT next_sequence FROM sync_device_counters WHERE device_id = ?'
  ).get(setting.setting_value) as { next_sequence: number } | undefined

  if (!counter) {
    throw new Error('This computer sync sequence is missing. Restore is paused for safety.')
  }

  const pendingOutgoing = db.prepare(`
    SELECT COUNT(*) AS count
    FROM sync_queue
    WHERE sync_status IN ('pending', 'processing', 'failed')
  `).get() as { count: number }

  const pendingIncoming = db.prepare(`
    SELECT COUNT(*) AS count
    FROM sync_inbox
    WHERE apply_status IN ('received', 'failed', 'conflict')
  `).get() as { count: number }

  const unresolvedConflicts = db.prepare(`
    SELECT COUNT(*) AS count
    FROM sync_conflicts
    WHERE resolution_status = 'pending'
  `).get() as { count: number }

  if (pendingOutgoing.count || pendingIncoming.count || unresolvedConflicts.count) {
    throw new Error(
      'Database restore is paused because synchronization has unacknowledged changes or unresolved conflicts. Resolve or safely export that sync work before restoring.'
    )
  }

  return {
    deviceId: setting.setting_value,
    nextSequence: counter.next_sequence
  }
}

/**
 * Rebinds a restored database to this physical installation. Sequence numbers
 * never move backwards, and sync remains paused until post-restore review.
 */
export function restoreLocalSyncIdentity(
  db: Database.Database,
  snapshot: LocalSyncIdentitySnapshot
): void {
  if (!snapshot.deviceId || !Number.isSafeInteger(snapshot.nextSequence) || snapshot.nextSequence < 0) {
    throw new Error('Invalid local sync identity snapshot.')
  }

  const restore = db.transaction(() => {
    db.prepare(`
      INSERT INTO app_settings(setting_key, setting_value)
      VALUES ('sync_device_id', ?)
      ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value
    `).run(snapshot.deviceId)

    db.prepare(`
      INSERT OR IGNORE INTO devices(id, device_name)
      VALUES (?, 'Local Computer')
    `).run(snapshot.deviceId)

    db.prepare(`
      UPDATE devices
      SET status = 'active', last_seen_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(snapshot.deviceId)

    db.prepare(`
      INSERT INTO sync_device_counters(device_id, next_sequence)
      VALUES (?, ?)
      ON CONFLICT(device_id) DO UPDATE SET
        next_sequence = MAX(sync_device_counters.next_sequence, excluded.next_sequence)
    `).run(snapshot.deviceId, snapshot.nextSequence)

    db.prepare(`
      INSERT OR IGNORE INTO sync_state(device_id, sync_status)
      VALUES (?, 'recovery_required')
    `).run(snapshot.deviceId)

    db.prepare(`
      UPDATE sync_state
      SET sync_status = 'recovery_required'
      WHERE device_id = ?
    `).run(snapshot.deviceId)
  })

  restore()
}
