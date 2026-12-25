import type Database from 'better-sqlite3'

/**
 * Runs a synchronous remote-apply batch atomically while local capture and
 * tombstone triggers are disabled. A thrown error rolls back both data and
 * the guard flag, so the database cannot remain stuck in apply mode.
 */
export function withSyncApplyContext<T>(
  db: Database.Database,
  apply: () => T
): T {
  if (db.inTransaction) {
    throw new Error('Sync apply must own its transaction boundary.')
  }

  const run = db.transaction(() => {
    const context = db.prepare(
      'SELECT active FROM sync_apply_context WHERE id = 1'
    ).get() as { active: number } | undefined

    if (!context) {
      throw new Error('Sync apply context is not initialized. Run database migrations first.')
    }
    if (context.active !== 0) {
      throw new Error('A sync apply operation is already active.')
    }

    db.prepare(
      'UPDATE sync_apply_context SET active = 1, updated_at = CURRENT_TIMESTAMP WHERE id = 1'
    ).run()

    const result = apply()
    if (result !== null && typeof result === 'object' && 'then' in result) {
      throw new Error('Sync apply callback must be synchronous.')
    }

    db.prepare(
      'UPDATE sync_apply_context SET active = 0, updated_at = CURRENT_TIMESTAMP WHERE id = 1'
    ).run()

    return result
  })

  return run()
}
