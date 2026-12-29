import { createHash } from 'node:crypto'
import type { AccountUserSyncEvent } from './sync-account-user-event.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-account-user-event-v1-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const HASH = /^[a-f0-9]{64}$/
const MAX_BYTES = 640 * 1024
const MAX_PAGES = 100
const MAX_RECORDS = 10_000

export interface AccountUserSyncEventReference {
  fileId: string
  workspaceId: string
  eventId: string
  senderDeviceId: string
  recipientDeviceId: string
  accountSyncId: string
  revision: number
  digestSha256: string
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('Account user event contains an unsupported value.')
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}

function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) {
    throw new Error('Google Drive access token is invalid.')
  }
}

async function readJson<T>(response: Response): Promise<T> {
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) {
    throw new Error('Google Drive account user event exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty account user event response.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) { await reader.cancel(); throw new Error('Google Drive account user event exceeds the size limit.') }
      chunks.push(Buffer.from(part.value))
    }
    try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid account user event JSON.') }
  } finally {
    for (const chunk of chunks) chunk.fill(0)
    reader.releaseLock()
  }
}

async function check(response: Response, action: string): Promise<void> {
  if (response.ok) return
  const status = response.status
  try { await response.body?.cancel() } catch { /* best effort */ }
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.')
  if (status === 403) throw new Error('Google Drive denied access to the automatic sync workspace.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry account user event ' + action + ' later.')
  throw new Error('Google Drive account user event ' + action + ' failed (HTTP ' + status + ').')
}

function fileName(event: AccountUserSyncEvent): string {
  return PREFIX + event.recipientDeviceId + '-' + event.eventId + '.json'
}

function parseMetadata(value: unknown, workspaceId: string, recipientDeviceId: string): AccountUserSyncEventReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive account user event metadata is invalid.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive account user event metadata is missing app properties.')
  const app = props as Record<string, unknown>
  const eventId = app.eventId
  const senderDeviceId = app.senderDeviceId
  const accountSyncId = app.accountSyncId
  const revision = Number(app.revision)
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) || file.mimeType !== 'application/json' ||
      typeof eventId !== 'string' || !UUID.test(eventId) ||
      typeof senderDeviceId !== 'string' || !UUID.test(senderDeviceId) || senderDeviceId === recipientDeviceId ||
      typeof accountSyncId !== 'string' || !UUID.test(accountSyncId) ||
      !/^\d{1,12}$/.test(String(app.revision)) || !Number.isSafeInteger(revision) || revision < 1 ||
      file.name !== PREFIX + recipientDeviceId + '-' + eventId + '.json' ||
      app.productId !== PRODUCT || app.workspaceId !== workspaceId ||
      app.recordType !== 'account-user-event' || app.recipientDeviceId !== recipientDeviceId ||
      app.senderDeviceId !== senderDeviceId || app.eventId !== eventId || app.accountSyncId !== accountSyncId ||
      app.revision !== String(revision) || typeof app.digest !== 'string' || !HASH.test(app.digest) ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive account user event metadata failed validation.')
  }
  return { fileId: file.id, workspaceId, eventId, senderDeviceId, recipientDeviceId, accountSyncId, revision, digestSha256: app.digest as string }
}

async function listPage(input: {
  accessToken: string
  workspaceId: string
  recipientDeviceId: string
  pageToken?: string
  fetcher: typeof fetch
}): Promise<{ files: unknown[]; nextPageToken?: string }> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "name contains '" + PREFIX + "' and 'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" + PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId + "' } and appProperties has { key='recordType' and value='account-user-event' } and appProperties has { key='recipientDeviceId' and value='" + input.recipientDeviceId + "' }")
  url.searchParams.set('pageSize', '20')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  if (input.pageToken) url.searchParams.set('pageToken', input.pageToken)
  const response = await input.fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'listing')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 20 ||
      (data.nextPageToken !== undefined && (typeof data.nextPageToken !== 'string' || data.nextPageToken.length < 1 || data.nextPageToken.length > 2048))) {
    throw new Error('Google Drive account user event listing is invalid or incomplete.')
  }
  return { files: data.files, nextPageToken: data.nextPageToken as string | undefined }
}

export async function listGoogleDriveAccountUserSyncEvents(input: {
  accessToken: string
  workspaceId: string
  recipientDeviceId: string
  fetcher?: typeof fetch
}): Promise<AccountUserSyncEventReference[]> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId) || !UUID.test(input.recipientDeviceId)) throw new Error('Account user event listing identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const results = new Map<string, AccountUserSyncEventReference>()
  const fileIds = new Set<string>()
  const pageTokens = new Set<string>()
  let pageToken: string | undefined
  let totalBytes = 0
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = await listPage({ accessToken: input.accessToken, workspaceId: input.workspaceId, recipientDeviceId: input.recipientDeviceId, pageToken, fetcher })
    totalBytes += Buffer.byteLength(JSON.stringify(data.files), 'utf8')
    if (totalBytes > 8 * 1024 * 1024) throw new Error('Google Drive account user event listing exceeds the safe size limit.')
    for (const file of data.files) {
      const reference = parseMetadata(file, input.workspaceId, input.recipientDeviceId)
      if (fileIds.has(reference.fileId) || results.has(reference.eventId)) throw new Error('Duplicate account user events exist. Account synchronization is paused.')
      fileIds.add(reference.fileId)
      results.set(reference.eventId, reference)
      if (results.size > MAX_RECORDS) throw new Error('Account user event count exceeds the safe limit.')
    }
    pageToken = data.nextPageToken
    if (!pageToken) return [...results.values()].sort((a, b) => a.eventId.localeCompare(b.eventId))
    if (pageTokens.has(pageToken) || page === MAX_PAGES - 1) throw new Error('Google Drive account user event pagination is incomplete or repeated.')
    pageTokens.add(pageToken)
  }
  throw new Error('Google Drive account user event listing could not be completed.')
}

export async function downloadGoogleDriveAccountUserSyncEvent(input: {
  accessToken: string
  reference: AccountUserSyncEventReference
  fetcher?: typeof fetch
}): Promise<AccountUserSyncEvent> {
  assertToken(input.accessToken)
  const ref = input.reference
  if (!UUID.test(ref.workspaceId) || !UUID.test(ref.eventId) || !UUID.test(ref.senderDeviceId) ||
      !UUID.test(ref.recipientDeviceId) || !UUID.test(ref.accountSyncId) || ref.senderDeviceId === ref.recipientDeviceId ||
      !Number.isSafeInteger(ref.revision) || ref.revision < 1 || !DRIVE_ID.test(ref.fileId) || !HASH.test(ref.digestSha256)) {
    throw new Error('Account user event reference is invalid.')
  }
  const url = new URL(API + '/files/' + encodeURIComponent(ref.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'download')
  const event = await readJson<AccountUserSyncEvent>(response)
  if (event.protocolVersion !== 1 || event.eventId !== ref.eventId || event.workspaceId !== ref.workspaceId ||
      event.senderDeviceId !== ref.senderDeviceId || event.recipientDeviceId !== ref.recipientDeviceId ||
      event.accountSyncId !== ref.accountSyncId || event.revision !== ref.revision || digest(event) !== ref.digestSha256) {
    throw new Error('Downloaded account user event failed its identity or content integrity check.')
  }
  return event
}

/** Publishes one immutable encrypted event for one exact recipient device. */
export async function publishGoogleDriveAccountUserSyncEvent(input: {
  accessToken: string
  event: AccountUserSyncEvent
  fetcher?: typeof fetch
}): Promise<AccountUserSyncEventReference> {
  assertToken(input.accessToken)
  const event = input.event
  if (!event || event.protocolVersion !== 1 || !UUID.test(event.workspaceId) || !UUID.test(event.eventId) ||
      !UUID.test(event.senderDeviceId) || !UUID.test(event.recipientDeviceId) || event.senderDeviceId === event.recipientDeviceId ||
      !UUID.test(event.accountSyncId) || !Number.isSafeInteger(event.revision) || event.revision < 1) {
    throw new Error('Account user event cannot be published because its identity is invalid.')
  }
  const fetcher = input.fetcher ?? fetch
  const contentDigest = digest(event)
  const references = await listGoogleDriveAccountUserSyncEvents({
    accessToken: input.accessToken, workspaceId: event.workspaceId, recipientDeviceId: event.recipientDeviceId, fetcher
  })
  const existing = references.filter(ref => ref.eventId === event.eventId)
  if (existing.length > 1) throw new Error('Duplicate account user event publication exists. Account synchronization is paused.')
  if (existing.length === 1) {
    if (existing[0].digestSha256 !== contentDigest) throw new Error('A different immutable account user event already uses this event identity.')
    await downloadGoogleDriveAccountUserSyncEvent({ accessToken: input.accessToken, reference: existing[0], fetcher })
    return existing[0]
  }
  const boundary = 'bmc_account_user_event_' + contentDigest.slice(0, 24)
  const metadata = {
    name: fileName(event), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: { productId: PRODUCT, workspaceId: event.workspaceId, recordType: 'account-user-event',
      eventId: event.eventId, senderDeviceId: event.senderDeviceId, recipientDeviceId: event.recipientDeviceId,
      accountSyncId: event.accountSyncId, revision: String(event.revision), digest: contentDigest }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(event), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.byteLength + body.byteLength + tail.byteLength > MAX_BYTES) { head.fill(0); body.fill(0); tail.fill(0); throw new Error('Encrypted account user event exceeds the upload size limit.') }
  const multipart = Buffer.concat([head, body, tail])
  try {
    const url = new URL(UPLOAD + '/files')
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('fields', 'id,name,mimeType,appProperties,trashed')
    const response = await fetcher(url, { method: 'POST', headers: { authorization: 'Bearer ' + input.accessToken, 'content-type': 'multipart/related; boundary=' + boundary }, body: multipart, signal: AbortSignal.timeout(20000) })
    await check(response, 'upload')
    const uploaded = parseMetadata(await readJson<unknown>(response), event.workspaceId, event.recipientDeviceId)
    if (uploaded.eventId !== event.eventId || uploaded.digestSha256 !== contentDigest) throw new Error('Google Drive uploaded account user event metadata does not match its content.')
    const confirmed = await listGoogleDriveAccountUserSyncEvents({ accessToken: input.accessToken, workspaceId: event.workspaceId, recipientDeviceId: event.recipientDeviceId, fetcher })
    const exact = confirmed.filter(ref => ref.eventId === event.eventId)
    if (exact.length !== 1 || exact[0].fileId !== uploaded.fileId || exact[0].digestSha256 !== contentDigest) throw new Error('Google Drive account user event publication is ambiguous. Retry later.')
    await downloadGoogleDriveAccountUserSyncEvent({ accessToken: input.accessToken, reference: exact[0], fetcher })
    return exact[0]
  } finally { multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0) }
}