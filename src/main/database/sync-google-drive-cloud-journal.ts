import { createHash } from 'node:crypto'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-change-v1-'
const MAX_BYTES = 512 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const ENTITY_SYNC_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ID = /^[a-f0-9]{32}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/

export interface GoogleDriveCloudChange {
  protocolVersion: 1
  workspaceId: string
  changeId: string
  originDeviceId: string
  deviceSequence: number
  entityType: string
  entitySyncId: string
  operation: 'INSERT' | 'UPDATE' | 'DELETE'
  entityVersion: number
  payload: Record<string, unknown>
  createdAt: string
}
export interface GoogleDriveCloudChangeReference {
  fileId: string
  changeId: string
  originDeviceId: string
  deviceSequence: number
  digest: string
}

function canonical(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object') {
    const item = value as Record<string, unknown>
    return '{' + Object.keys(item).sort().map((key) => JSON.stringify(key) + ':' + canonical(item[key])).join(',') + '}'
  }
  throw new Error('Cloud sync payload contains a value that cannot be serialized safely.')
}
function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) throw new Error('Google Drive access token is invalid.')
}
function validateChange(value: unknown, workspaceId: string): GoogleDriveCloudChange {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Cloud sync change is invalid.')
  const item = value as Record<string, unknown>
  if (item.protocolVersion !== 1 || item.workspaceId !== workspaceId || !UUID.test(workspaceId) ||
      typeof item.changeId !== 'string' || !ID.test(item.changeId) ||
      typeof item.originDeviceId !== 'string' || !UUID.test(item.originDeviceId) ||
      !Number.isSafeInteger(item.deviceSequence) || Number(item.deviceSequence) < 1 ||
      typeof item.entityType !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(item.entityType) ||
      typeof item.entitySyncId !== 'string' || !ENTITY_SYNC_ID.test(item.entitySyncId) ||
      !['INSERT', 'UPDATE', 'DELETE'].includes(String(item.operation)) ||
      !Number.isSafeInteger(item.entityVersion) || Number(item.entityVersion) < 1 ||
      !item.payload || typeof item.payload !== 'object' || Array.isArray(item.payload) ||
      typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt))) {
    throw new Error('Cloud sync change failed protocol validation.')
  }
  if (Buffer.byteLength(canonical(item.payload), 'utf8') > MAX_BYTES / 2) throw new Error('Cloud sync payload exceeds the size limit.')
  return item as unknown as GoogleDriveCloudChange
}
function digest(value: GoogleDriveCloudChange): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}
async function readJson<T>(response: Response): Promise<T> {
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) throw new Error('Google Drive cloud change exceeds the size limit.')
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty cloud change.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) { await reader.cancel(); throw new Error('Google Drive cloud change exceeds the size limit.') }
      chunks.push(Buffer.from(part.value))
    }
    const bytes = Buffer.concat(chunks, size)
    try { return JSON.parse(bytes.toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid cloud change JSON.') }
    finally { bytes.fill(0) }
  } finally {
    for (const chunk of chunks) chunk.fill(0)
    reader.releaseLock()
  }
}
async function check(response: Response, action: string): Promise<void> {
  if (response.ok) return
  const status = response.status
  try { await response.body?.cancel() } catch { /* best-effort cleanup */ }
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.')
  if (status === 403) throw new Error('Google Drive denied access to the automatic sync workspace.')
  if (status === 410) throw new Error('Google Drive change-feed token expired; full journal reconciliation is required.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable (HTTP ' + status + '). Retry later.')
  throw new Error('Google Drive cloud change ' + action + ' failed (HTTP ' + status + ').')
}
function parseReference(value: unknown, workspaceId: string): GoogleDriveCloudChangeReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive change metadata is invalid.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive change metadata is missing app properties.')
  const app = props as Record<string, unknown>
  const sequence = Number(app.deviceSequence)
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) || file.mimeType !== 'application/json' ||
      file.name !== PREFIX + String(app.originDeviceId) + '-' + String(app.deviceSequence) + '.json' ||
      app.productId !== PRODUCT || app.workspaceId !== workspaceId || app.recordType !== 'change' ||
      typeof app.changeId !== 'string' || !ID.test(app.changeId) ||
      typeof app.originDeviceId !== 'string' || !UUID.test(app.originDeviceId) ||
      !/^\d{1,16}$/.test(String(app.deviceSequence)) || !Number.isSafeInteger(sequence) || sequence < 1 ||
      typeof app.digest !== 'string' || !/^[a-f0-9]{64}$/.test(app.digest) ||
      (file.trashed !== undefined && file.trashed !== false)) throw new Error('Google Drive change metadata failed validation.')
  return { fileId: file.id, changeId: app.changeId, originDeviceId: app.originDeviceId, deviceSequence: sequence, digest: app.digest }
}
async function listForSequence(change: GoogleDriveCloudChange, accessToken: string, fetcher: typeof fetch): Promise<GoogleDriveCloudChangeReference[]> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "name = '" + PREFIX + change.originDeviceId + '-' + change.deviceSequence + ".json' and 'appDataFolder' in parents and trashed = false")
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  const response = await fetcher(url, { headers: { authorization: 'Bearer ' + accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'discovery')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 10 || data.nextPageToken !== undefined) throw new Error('Google Drive change discovery is incomplete or invalid.')
  return data.files.map((file) => parseReference(file, change.workspaceId))
}
export async function downloadGoogleDriveCloudChange(input: {
  accessToken: string; workspaceId: string; reference: GoogleDriveCloudChangeReference; fetcher?: typeof fetch
}): Promise<GoogleDriveCloudChange> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId) || !DRIVE_ID.test(input.reference.fileId) || !ID.test(input.reference.changeId) ||
      !UUID.test(input.reference.originDeviceId) || !Number.isSafeInteger(input.reference.deviceSequence) ||
      input.reference.deviceSequence < 1 || !/^[a-f0-9]{64}$/.test(input.reference.digest)) throw new Error('Google Drive cloud change reference is invalid.')
  const url = new URL(API + '/files/' + encodeURIComponent(input.reference.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'download')
  const change = validateChange(await readJson<unknown>(response), input.workspaceId)
  if (change.changeId !== input.reference.changeId || change.originDeviceId !== input.reference.originDeviceId ||
      change.deviceSequence !== input.reference.deviceSequence || digest(change) !== input.reference.digest) throw new Error('Downloaded cloud change failed its identity or integrity check.')
  return change
}
export async function publishGoogleDriveCloudChange(input: {
  accessToken: string; change: GoogleDriveCloudChange; fetcher?: typeof fetch
}): Promise<GoogleDriveCloudChangeReference> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const change = validateChange(input.change, input.change.workspaceId)
  const content = canonical(change)
  const bytes = Buffer.from(content, 'utf8')
  if (bytes.byteLength > MAX_BYTES) { bytes.fill(0); throw new Error('Cloud sync change exceeds the size limit.') }
  const hash = digest(change)
  try {
    const existing = await listForSequence(change, input.accessToken, fetcher)
    if (existing.length > 1) throw new Error('Duplicate cloud journal records exist for one device sequence. Sync is paused for recovery.')
    if (existing.length === 1) {
      if (existing[0].changeId !== change.changeId || existing[0].digest !== hash) throw new Error('A different cloud change already occupies this device sequence. Sync is paused.')
      await downloadGoogleDriveCloudChange({ accessToken: input.accessToken, workspaceId: change.workspaceId, reference: existing[0], fetcher })
      return existing[0]
    }
    const boundary = 'bmc_change_' + change.changeId
    const metadata = {
      name: PREFIX + change.originDeviceId + '-' + change.deviceSequence + '.json',
      mimeType: 'application/json', parents: ['appDataFolder'],
      appProperties: { productId: PRODUCT, workspaceId: change.workspaceId, recordType: 'change',
        changeId: change.changeId, originDeviceId: change.originDeviceId, deviceSequence: String(change.deviceSequence), digest: hash }
    }
    const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(metadata) +
      '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n', 'utf8')
    const tail = Buffer.from('\r\n--' + boundary + '--', 'utf8')
    const multipart = Buffer.concat([head, bytes, tail])
    try {
      const url = new URL(UPLOAD + '/files')
      url.searchParams.set('uploadType', 'multipart')
      url.searchParams.set('fields', 'id,name,mimeType,appProperties,trashed')
      const response = await fetcher(url, { method: 'POST', headers: {
        authorization: 'Bearer ' + input.accessToken, 'content-type': 'multipart/related; boundary=' + boundary
      }, body: multipart, signal: AbortSignal.timeout(20000) })
      await check(response, 'upload')
      const uploaded = parseReference(await readJson<unknown>(response), change.workspaceId)
      if (uploaded.changeId !== change.changeId || uploaded.digest !== hash ||
          uploaded.originDeviceId !== change.originDeviceId || uploaded.deviceSequence !== change.deviceSequence) throw new Error('Drive upload response does not match the published change.')
      const confirmed = await listForSequence(change, input.accessToken, fetcher)
      if (confirmed.length !== 1 || confirmed[0].fileId !== uploaded.fileId) throw new Error('Cloud journal publication is ambiguous. The local change remains queued.')
      await downloadGoogleDriveCloudChange({ accessToken: input.accessToken, workspaceId: change.workspaceId, reference: confirmed[0], fetcher })
      return confirmed[0]
    } finally { multipart.fill(0); head.fill(0); tail.fill(0) }
  } finally { bytes.fill(0) }
}
export interface GoogleDriveCloudChangesPage {
  changes: GoogleDriveCloudChangeReference[]
  nextPageToken?: string
  newStartPageToken?: string
}

/**
 * Captures a durable Drive change-feed boundary. Call this before the initial
 * full journal reconciliation; persist it only after that reconciliation has
 * completed successfully.
 */
export async function getGoogleDriveCloudChangesStartPageToken(input: {
  accessToken: string; fetcher?: typeof fetch
}): Promise<string> {
  assertToken(input.accessToken)
  const url = new URL(API + '/changes/startPageToken')
  url.searchParams.set('fields', 'startPageToken')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: { authorization: 'Bearer ' + input.accessToken },
    signal: AbortSignal.timeout(15000)
  })
  await check(response, 'change-feed token request')
  const data = await readJson<{ startPageToken?: unknown }>(response)
  if (typeof data.startPageToken !== 'string' || data.startPageToken.length < 1 ||
      data.startPageToken.length > 4096 || /[\r\n]/.test(data.startPageToken)) {
    throw new Error('Google Drive returned an invalid change-feed start token.')
  }
  return data.startPageToken
}

/**
 * Reads one page of Drive changes for appDataFolder. Any removed item fails
 * closed: without its prior metadata we cannot prove it was unrelated to the
 * append-only account journal. The caller must apply the whole page before
 * durably advancing its saved page token.
 */
export async function listGoogleDriveCloudChangesPage(input: {
  accessToken: string
  workspaceId: string
  pageToken: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveCloudChangesPage> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId) || typeof input.pageToken !== 'string' ||
      input.pageToken.length < 1 || input.pageToken.length > 4096 ||
      /[\r\n]/.test(input.pageToken)) {
    throw new Error('Google Drive change-feed query is invalid.')
  }
  const url = new URL(API + '/changes')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('pageSize', '1000')
  url.searchParams.set('includeRemoved', 'true')
  url.searchParams.set('pageToken', input.pageToken)
  url.searchParams.set('fields', 'nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,appProperties,trashed))')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: { authorization: 'Bearer ' + input.accessToken },
    signal: AbortSignal.timeout(15000)
  })
  await check(response, 'change-feed listing')
  const data = await readJson<{
    changes?: unknown
    nextPageToken?: unknown
    newStartPageToken?: unknown
  }>(response)
  if (!Array.isArray(data.changes) || data.changes.length > 1000 ||
      (data.nextPageToken !== undefined &&
        (typeof data.nextPageToken !== 'string' || data.nextPageToken.length < 1 || data.nextPageToken.length > 4096)) ||
      (data.newStartPageToken !== undefined &&
        (typeof data.newStartPageToken !== 'string' || data.newStartPageToken.length < 1 || data.newStartPageToken.length > 4096)) ||
      (data.nextPageToken !== undefined && data.newStartPageToken !== undefined)) {
    throw new Error('Google Drive change-feed page is invalid or ambiguous.')
  }
  const changes: GoogleDriveCloudChangeReference[] = []
  for (const raw of data.changes) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Google Drive returned a malformed change-feed entry.')
    }
    const item = raw as Record<string, unknown>
    if (item.removed === true) {
      throw new Error('Google Drive reports a removed appDataFolder item. Account journal integrity cannot be verified; synchronization is paused.')
    }
    if (item.removed !== undefined && item.removed !== false) {
      throw new Error('Google Drive returned an invalid removed-item flag.')
    }
    if (!item.file || typeof item.file !== 'object' || Array.isArray(item.file)) continue
    const file = item.file as Record<string, unknown>
    const props = file.appProperties
    if (!props || typeof props !== 'object' || Array.isArray(props)) continue
    const app = props as Record<string, unknown>
    if (app.productId !== PRODUCT || app.workspaceId !== input.workspaceId || app.recordType !== 'change') continue
    changes.push(parseReference(file, input.workspaceId))
  }
  const seen = new Set<string>()
  for (const item of changes) {
    const key = item.originDeviceId + ':' + item.deviceSequence
    if (seen.has(key)) throw new Error('Drive change-feed page contains duplicate journal sequences.')
    seen.add(key)
  }
  return {
    changes,
    ...(typeof data.nextPageToken === 'string' ? { nextPageToken: data.nextPageToken } : {}),
    ...(typeof data.newStartPageToken === 'string' ? { newStartPageToken: data.newStartPageToken } : {})
  }
}

export async function listGoogleDriveCloudChanges(input: {
  accessToken: string; workspaceId: string; pageToken?: string; fetcher?: typeof fetch
}): Promise<{ changes: GoogleDriveCloudChangeReference[]; nextPageToken?: string }> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId) || (input.pageToken !== undefined &&
      (input.pageToken.length > 4096 || /[\r\n]/.test(input.pageToken)))) throw new Error('Google Drive cloud journal query is invalid.')
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" + PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId + "' } and appProperties has { key='recordType' and value='change' }")
  url.searchParams.set('pageSize', '100')
  url.searchParams.set('orderBy', 'name')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  if (input.pageToken) url.searchParams.set('pageToken', input.pageToken)
  const response = await (input.fetcher ?? fetch)(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'listing')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 100 ||
      (data.nextPageToken !== undefined && (typeof data.nextPageToken !== 'string' || data.nextPageToken.length > 4096))) throw new Error('Google Drive cloud journal listing is invalid.')
  const changes = data.files.map((file) => parseReference(file, input.workspaceId))
  const seen = new Set<string>()
  for (const item of changes) {
    const key = item.originDeviceId + ':' + item.deviceSequence
    if (seen.has(key)) throw new Error('Cloud journal contains duplicate device sequence records. Automatic sync is paused.')
    seen.add(key)
  }
  return { changes, ...(typeof data.nextPageToken === 'string' ? { nextPageToken: data.nextPageToken } : {}) }
}
