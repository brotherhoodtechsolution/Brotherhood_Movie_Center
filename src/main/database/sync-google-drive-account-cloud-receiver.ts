import type Database from 'better-sqlite3'
import {
  applyIncomingSyncChange,
  type IncomingSyncChange,
  type SyncApplyResult
} from './sync-incoming.ts'
import {
  downloadGoogleDriveCloudChange,
  listGoogleDriveCloudChanges,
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
  const references = new Map<string, GoogleDriveCloudChangeReference>()
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const result = await listGoogleDriveCloudChanges({
      accessToken: input.accessToken, workspaceId: input.workspaceId,
      ...(pageToken ? { pageToken } : {}), fetcher
    })
    for (const ref of result.changes) {
      const key = ref.originDeviceId + ':' + ref.deviceSequence
      const prior = references.get(key)
      if (prior && (prior.fileId !== ref.fileId || prior.digest !== ref.digest || prior.changeId !== ref.changeId)) {
        throw new Error('Cloud journal contains conflicting duplicate device sequence records. Automatic sync is paused.')
      }
      references.set(key, ref)
      if (references.size > MAX_RECORDS) throw new Error('Cloud journal backlog exceeds the safe processing limit. Sync is paused.')
    }
    pageToken = result.nextPageToken
    if (!pageToken) break
    if (page === MAX_PAGES - 1) throw new Error('Cloud journal listing exceeds the safe pagination limit. Sync is paused.')
  }

  const result: GoogleDriveCloudReceiveResult = {
    discovered: references.size, applied: 0, conflicts: 0,
    waitingForSequence: 0, skippedOwnChanges: 0
  }
  const byOrigin = new Map<string, GoogleDriveCloudChangeReference[]>()
  for (const ref of references.values()) {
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

  for (const [originDeviceId, changes] of byOrigin) {
    changes.sort((a, b) => a.deviceSequence - b.deviceSequence)
    const cursorExists = input.db.prepare(`
      SELECT 1 AS present FROM sync_cloud_receive_cursors
      WHERE workspace_id = ? AND origin_device_id = ?
    `).get(input.workspaceId, originDeviceId)
    if (!cursorExists) {
      ensureCloudOrigin(input.db, input.workspaceId, originDeviceId, changes[0].deviceSequence)
    }
    const registeredOrigin = input.db.prepare(
      'SELECT status FROM devices WHERE id = ?'
    ).get(originDeviceId) as { status: string } | undefined
    if (!registeredOrigin || registeredOrigin.status !== 'cloud') {
      throw new Error('Account cloud origin is missing its cloud-device identity. Sync is paused for recovery.')
    }
    let cursor = readCursor(input.db, input.workspaceId, originDeviceId)
    const originState = input.db.prepare(
      'SELECT last_server_sequence, sync_status FROM sync_state WHERE device_id = ?'
    ).get(originDeviceId) as { last_server_sequence: number; sync_status: string } | undefined
    if (!originState || !Number.isSafeInteger(originState.last_server_sequence) ||
        originState.last_server_sequence !== cursor) {
      throw new Error('Account cloud origin cursor and synchronization state disagree. Sync is paused for recovery.')
    }
    if (changes.every((item) => item.deviceSequence <= cursor)) continue
    if (originState.sync_status !== 'idle') {
      if (originState.sync_status === 'conflict') result.conflicts += 1
      else result.waitingForSequence += 1
      continue
    }

    for (const ref of changes) {
      if (ref.deviceSequence <= cursor) continue
      if (ref.deviceSequence !== cursor + 1) {
        result.waitingForSequence += 1
        break
      }
      const cloudChange = await downloadGoogleDriveCloudChange({
        accessToken: input.accessToken,
        workspaceId: input.workspaceId,
        reference: ref,
        fetcher
      })
      const apply = input.applyChange ?? ((change, workspaceId) =>
        applyIncomingSyncChange(input.db, change, workspaceId))
      const applied = apply(toIncomingChange(cloudChange), input.workspaceId)
      if (applied.status === 'conflict') {
        result.conflicts += 1
        break
      }
      if (applied.status === 'applied') result.applied += 1
      cursor = readCursor(input.db, input.workspaceId, originDeviceId)
      if (cursor !== ref.deviceSequence) {
        throw new Error('Cloud change application did not advance its durable receive cursor.')
      }
    }
  }
  return result
}
