import type Database from 'better-sqlite3'
import {
  applyIncomingSyncChange,
  SyncDependencyPendingError,
  type IncomingSyncChange,
  type SyncApplyResult
} from './sync-incoming.ts'
import {
  downloadGoogleDriveCloudChange,
  getGoogleDriveCloudChangesStartPageToken,
  listGoogleDriveCloudChanges,
  listGoogleDriveCloudChangesPage,
  type GoogleDriveCloudChangeReference
} from './sync-google-drive-cloud-journal.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_PAGES = 100
const MAX_RECORDS = 10_000

export interface GoogleDriveCloudReceiveResult {
  discovered: number
  applied: number
  conflicts: number
  waitingForSequence: number
  skippedOwnChanges: number
  pendingCount?: number
  /** True when a bounded Drive scan has more pages, even if no journal rows were staged yet. */
  feedScanPending?: boolean
}

function localDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) {
    throw new Error('Local synchronization device identity is unavailable.')
  }
  return row.setting_value
}

function ensureCloudOrigin(db: Database.Database, workspaceId: string, originDeviceId: string, firstSequence: number): void {
  const existing = db.prepare('SELECT status FROM devices WHERE id = ?')
    .get(originDeviceId) as { status: string } | undefined
  const cursor = db.prepare(`
    SELECT last_applied_sequence FROM sync_cloud_receive_cursors
    WHERE workspace_id = ? AND origin_device_id = ?
  `).get(workspaceId, originDeviceId) as { last_applied_sequence: number } | undefined
  if (cursor) {
    if (!existing || existing.status !== 'cloud') {
      throw new Error('Account cloud origin registration is inconsistent. Sync is paused for recovery.')
    }
    return
  }
  if (existing) {
    throw new Error('A cloud journal origin conflicts with an existing non-account device identity. Sync is paused for recovery.')
  }
  if (firstSequence !== 1) {
    throw new Error('Cloud journal is missing the first change for a newly discovered device. Sync is paused rather than skipping history.')
  }
  const register = db.transaction(() => {
    db.prepare(`
      INSERT INTO devices(id, device_name, status)
      VALUES (?, 'Google Drive account device', 'cloud')
    `).run(originDeviceId)
    db.prepare(`
      INSERT INTO sync_state(device_id, last_server_sequence, sync_status)
      VALUES (?, 0, 'idle')
    `).run(originDeviceId)
    db.prepare(`
      INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence)
      VALUES (?, ?, 0)
    `).run(workspaceId, originDeviceId)
  })
  register()
}

function readCursor(db: Database.Database, workspaceId: string, originDeviceId: string): number {
  const row = db.prepare(`
    SELECT last_applied_sequence FROM sync_cloud_receive_cursors
    WHERE workspace_id = ? AND origin_device_id = ?
  `).get(workspaceId, originDeviceId) as { last_applied_sequence: number } | undefined
  if (!row || !Number.isSafeInteger(row.last_applied_sequence) || row.last_applied_sequence < 0) {
    throw new Error('Account cloud receive cursor is missing or invalid.')
  }
  return row.last_applied_sequence
}

function toIncomingChange(change: {
  changeId: string
  originDeviceId: string
  deviceSequence: number
  protocolVersion: 1
  entityType: string
  entitySyncId: string
  operation: 'INSERT' | 'UPDATE' | 'DELETE'
  entityVersion: number
  payload: Record<string, unknown>
}): IncomingSyncChange {
  return {
    changeId: change.changeId,
    originDeviceId: change.originDeviceId,
    deviceSequence: change.deviceSequence,
    protocolVersion: change.protocolVersion,
    entityType: change.entityType as IncomingSyncChange['entityType'],
    entitySyncId: change.entitySyncId,
    operation: change.operation,
    entityVersion: change.entityVersion,
    payload: change.payload
  }
}

/**
 * Pulls the private account journal and applies each origin strictly in sequence.
 * Gaps and conflicts stop that origin; no later change is applied out of order.
 */
export async function receiveGoogleDriveAccountCloudChanges(input: {
  db: Database.Database
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
  applyChange?: (change: IncomingSyncChange, workspaceId: string) => SyncApplyResult
  registeredDeviceIds?: ReadonlySet<string>
}): Promise<GoogleDriveCloudReceiveResult> {
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const localId = localDeviceId(input.db)
  const fetcher = input.fetcher ?? fetch
  const feedSettingKey = 'google_drive_auto_changes_page_token_' + input.workspaceId
  const savedFeedToken = input.db.prepare(
    'SELECT setting_value FROM app_settings WHERE setting_key = ?'
  ).get(feedSettingKey) as { setting_value: string } | undefined

  type FeedWindow = {
    scan_kind: 'initial_journal' | 'change_feed'
    start_page_token: string
    next_page_token: string
    final_page_token: string | null
    phase: 'collecting' | 'applying'
  }
  const readWindow = (): FeedWindow | undefined => input.db.prepare(
    'SELECT scan_kind, start_page_token, next_page_token, final_page_token, phase FROM sync_cloud_receive_feed_windows WHERE workspace_id = ?'
  ).get(input.workspaceId) as FeedWindow | undefined

  let window = readWindow()
  if (!window) {
    if (savedFeedToken?.setting_value) {
      input.db.prepare('INSERT INTO sync_cloud_receive_feed_windows (workspace_id, scan_kind, start_page_token, next_page_token, phase) VALUES (?, \'change_feed\', ?, ?, \'collecting\')')
        .run(input.workspaceId, savedFeedToken.setting_value, savedFeedToken.setting_value)
    } else {
      const initialToken = await getGoogleDriveCloudChangesStartPageToken({ accessToken: input.accessToken, fetcher })
      input.db.prepare('INSERT INTO sync_cloud_receive_feed_windows (workspace_id, scan_kind, start_page_token, next_page_token, phase) VALUES (?, \'initial_journal\', ?, \'\', \'collecting\')')
        .run(input.workspaceId, initialToken)
    }
    window = readWindow()
  }
  if (!window) throw new Error('Google Drive feed staging state could not be initialized.')

  const stagePage = (items: GoogleDriveCloudChangeReference[], nextPageToken: string | null, finalPageToken: string | null): void => {
    const stage = input.db.transaction(() => {
      const insert = input.db.prepare('INSERT OR IGNORE INTO sync_cloud_receive_feed_staging (workspace_id, file_id, change_id, origin_device_id, device_sequence, content_digest) VALUES (?, ?, ?, ?, ?, ?)')
      const findSequence = input.db.prepare('SELECT file_id, change_id, content_digest FROM sync_cloud_receive_feed_staging WHERE workspace_id = ? AND origin_device_id = ? AND device_sequence = ?')
      for (const item of items) {
        insert.run(input.workspaceId, item.fileId, item.changeId, item.originDeviceId, item.deviceSequence, item.digest)
        const stored = findSequence.get(input.workspaceId, item.originDeviceId, item.deviceSequence) as {
          file_id: string; change_id: string; content_digest: string
        } | undefined
        if (!stored || stored.file_id !== item.fileId || stored.change_id !== item.changeId || stored.content_digest !== item.digest) {
          throw new Error('Cloud feed contains conflicting duplicate device sequence records. Automatic sync is paused.')
        }
      }
      if (nextPageToken !== null) {
        input.db.prepare('UPDATE sync_cloud_receive_feed_windows SET next_page_token = ?, updated_at = CURRENT_TIMESTAMP WHERE workspace_id = ? AND phase = \'collecting\'')
          .run(nextPageToken, input.workspaceId)
      } else {
        input.db.prepare('UPDATE sync_cloud_receive_feed_windows SET next_page_token = \'\', final_page_token = ?, phase = \'applying\', updated_at = CURRENT_TIMESTAMP WHERE workspace_id = ? AND phase = \'collecting\'')
          .run(finalPageToken, input.workspaceId)
      }
    })
    stage()
  }

  if (window.phase === 'collecting') {
    for (let page = 0; page < MAX_PAGES; page += 1) {
      window = readWindow()
      if (!window || window.phase !== 'collecting') break
      try {
        if (window.scan_kind === 'change_feed') {
          const pageResult = await listGoogleDriveCloudChangesPage({
            accessToken: input.accessToken, workspaceId: input.workspaceId,
            pageToken: window.next_page_token, fetcher
          })
          if (pageResult.nextPageToken) stagePage(pageResult.changes, pageResult.nextPageToken, null)
          else {
            if (!pageResult.newStartPageToken) throw new Error('Google Drive did not return a final change-feed token. The local cursor was not advanced.')
            stagePage(pageResult.changes, null, pageResult.newStartPageToken)
          }
        } else {
          const pageResult = await listGoogleDriveCloudChanges({
            accessToken: input.accessToken, workspaceId: input.workspaceId,
            ...(window.next_page_token ? { pageToken: window.next_page_token } : {}), fetcher
          })
          if (pageResult.nextPageToken) stagePage(pageResult.changes, pageResult.nextPageToken, null)
          else stagePage(pageResult.changes, null, window.start_page_token)
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (window.scan_kind === 'change_feed' && /change-feed token expired/i.test(message)) {
          const reset = input.db.transaction(() => {
            input.db.prepare('DELETE FROM sync_cloud_receive_feed_staging WHERE workspace_id = ?').run(input.workspaceId)
            input.db.prepare('DELETE FROM sync_cloud_receive_feed_windows WHERE workspace_id = ?').run(input.workspaceId)
            input.db.prepare('DELETE FROM app_settings WHERE setting_key = ?').run(feedSettingKey)
          })
          reset()
          return receiveGoogleDriveAccountCloudChanges(input)
        }
        throw error
      }
      window = readWindow()
      if (!window || window.phase === 'applying') break
      if (page === MAX_PAGES - 1) {
        const staged = input.db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_feed_staging WHERE workspace_id = ?')
          .get(input.workspaceId) as { count: number }
        return { discovered: staged.count, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0, pendingCount: staged.count, feedScanPending: true }
      }
    }
  }

  window = readWindow()
  if (!window || window.phase !== 'applying' || !window.final_page_token) {
    throw new Error('Google Drive feed staging window is incomplete. The saved cloud cursor was not advanced.')
  }
  const finalPageToken = window.final_page_token
  // Rotate the starting origin between bounded batches. Without this cursor, a
  // blocked origin with more than MAX_RECORDS staged entries can permanently
  // starve every later origin because the same first rows are selected each poll.
  const fairOriginSettingKey = 'google_drive_auto_receive_fair_origin_' + input.workspaceId
  const fairOrigin = input.db.prepare(
    'SELECT setting_value FROM app_settings WHERE setting_key = ?'
  ).get(fairOriginSettingKey) as { setting_value: string } | undefined
  const references = input.db.prepare(`
    SELECT file_id AS fileId, change_id AS changeId, origin_device_id AS originDeviceId,
      device_sequence AS deviceSequence, content_digest AS digest
    FROM sync_cloud_receive_feed_staging
    WHERE workspace_id = ?
    ORDER BY
      CASE WHEN origin_device_id > ? THEN 0 ELSE 1 END,
      origin_device_id, device_sequence
    LIMIT ?
  `).all(input.workspaceId, fairOrigin?.setting_value ?? '', MAX_RECORDS) as GoogleDriveCloudChangeReference[]
  const result: GoogleDriveCloudReceiveResult = {
    discovered: references.length, applied: 0, conflicts: 0, waitingForSequence: 0, skippedOwnChanges: 0, pendingCount: 0
  }
  const byOrigin = new Map<string, GoogleDriveCloudChangeReference[]>()
  for (const ref of references) {
    if (ref.originDeviceId !== localId && input.registeredDeviceIds && !input.registeredDeviceIds.has(ref.originDeviceId)) {
      throw new Error('Cloud journal contains a change from an unregistered computer. Automatic sync is paused for account recovery.')
    }
    if (ref.originDeviceId === localId) {
      result.skippedOwnChanges += 1
      continue
    }
    const group = byOrigin.get(ref.originDeviceId) ?? []
    group.push(ref)
    byOrigin.set(ref.originDeviceId, group)
  }

  const cursors = new Map<string, number>()
  for (const [originDeviceId, changes] of byOrigin) {
    const registry = input.db.prepare(`
      SELECT status FROM sync_cloud_account_device_registrations
      WHERE workspace_id = ? AND device_id = ?
    `).get(input.workspaceId, originDeviceId) as { status: string } | undefined
    const retirement = input.db.prepare(`
      SELECT final_sequence FROM sync_cloud_account_device_retirement_coverage
      WHERE workspace_id = ? AND device_id = ?
    `).get(input.workspaceId, originDeviceId) as { final_sequence: number } | undefined
    if (registry?.status === 'retired') {
      if (!retirement || !Number.isSafeInteger(retirement.final_sequence) ||
          retirement.final_sequence < 0 ||
          changes.some(change => change.deviceSequence > retirement.final_sequence)) {
        throw new Error('A retired computer published a change after its verified final sequence. Automatic sync is paused for recovery.')
      }
    } else if (retirement) {
      throw new Error('Retired-origin coverage conflicts with the current account registry status.')
    }
    const cursorExists = input.db.prepare('SELECT 1 AS present FROM sync_cloud_receive_cursors WHERE workspace_id = ? AND origin_device_id = ?')
      .get(input.workspaceId, originDeviceId)
    if (!cursorExists) ensureCloudOrigin(input.db, input.workspaceId, originDeviceId, changes[0].deviceSequence)
    const registeredOrigin = input.db.prepare('SELECT status FROM devices WHERE id = ?').get(originDeviceId) as { status: string } | undefined
    if (!registeredOrigin || registeredOrigin.status !== 'cloud') {
      throw new Error('Account cloud origin is missing its cloud-device identity. Sync is paused for recovery.')
    }
    let cursor = readCursor(input.db, input.workspaceId, originDeviceId)
    const originState = input.db.prepare('SELECT last_server_sequence, sync_status FROM sync_state WHERE device_id = ?')
      .get(originDeviceId) as { last_server_sequence: number; sync_status: string } | undefined
    if (!originState || !Number.isSafeInteger(originState.last_server_sequence) || originState.last_server_sequence !== cursor) {
      throw new Error('Account cloud origin cursor and synchronization state disagree. Sync is paused for recovery.')
    }
    if (originState.sync_status !== 'idle') {
      if (originState.sync_status === 'conflict') result.conflicts += 1
      else result.waitingForSequence += 1
      cursors.set(originDeviceId, cursor)
      continue
    }
    for (const ref of changes) {
      if (ref.deviceSequence <= cursor) continue
      if (ref.deviceSequence !== cursor + 1) {
        result.waitingForSequence += 1
        break
      }
      const cloudChange = await downloadGoogleDriveCloudChange({
        accessToken: input.accessToken, workspaceId: input.workspaceId, reference: ref, fetcher
      })
      const apply = input.applyChange ?? ((change, workspaceId) => applyIncomingSyncChange(input.db, change, workspaceId))
      let applied: SyncApplyResult
      try {
        applied = apply(toIncomingChange(cloudChange), input.workspaceId)
      } catch (error) {
        // Missing parents are temporary cross-origin ordering dependencies, not
        // permanent failures. Keep this origin's cursor unchanged and continue
        // processing other origins so the parent can arrive in this cycle.
        if (error instanceof SyncDependencyPendingError) {
          result.waitingForSequence += 1
          break
        }
        throw error
      }
      if (applied.status === 'conflict') {
        result.conflicts += 1
        break
      }
      if (applied.status === 'applied') result.applied += 1
      cursor = readCursor(input.db, input.workspaceId, originDeviceId)
      if (cursor !== ref.deviceSequence) throw new Error('Cloud change application did not advance its durable receive cursor.')
    }
    cursors.set(originDeviceId, cursor)
  }

  const finish = input.db.transaction(() => {
    if (result.skippedOwnChanges > 0) {
      input.db.prepare('DELETE FROM sync_cloud_receive_feed_staging WHERE workspace_id = ? AND origin_device_id = ?')
        .run(input.workspaceId, localId)
    }
    for (const [originDeviceId, cursor] of cursors) {
      input.db.prepare('DELETE FROM sync_cloud_receive_feed_staging WHERE workspace_id = ? AND origin_device_id = ? AND device_sequence <= ?')
        .run(input.workspaceId, originDeviceId, cursor)
    }
    const remaining = input.db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_receive_feed_staging WHERE workspace_id = ?')
      .get(input.workspaceId) as { count: number }
    const lastSelectedOrigin = references.at(-1)?.originDeviceId
    if (remaining.count > 0 && lastSelectedOrigin) {
      input.db.prepare(`
        INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)
        ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value
      `).run(fairOriginSettingKey, lastSelectedOrigin)
    }
    if (remaining.count === 0 && result.conflicts === 0 && result.waitingForSequence === 0) {
      input.db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?) ON CONFLICT(setting_key) DO UPDATE SET setting_value = excluded.setting_value')
        .run(feedSettingKey, finalPageToken)
      input.db.prepare('DELETE FROM app_settings WHERE setting_key = ?').run(fairOriginSettingKey)
      input.db.prepare('DELETE FROM sync_cloud_receive_feed_windows WHERE workspace_id = ?').run(input.workspaceId)
    }
    return remaining.count
  })
  result.pendingCount = finish()
  return result
}
