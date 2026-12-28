import { createHash } from 'node:crypto'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-registry-event-v1-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const HASH = /^[a-f0-9]{64}$/
const MAX_BYTES = 32 * 1024
const MAX_PAGES = 100
const MAX_RECORDS = 10000

export interface GoogleDriveAccountDeviceRegistryEvent {
  protocolVersion: 1
  workspaceId: string
  eventId: string
  deviceId: string
  registrationGeneration: number
  eventType: 'device_registered' | 'device_retired'
  registrationDigest: string
  occurredAt: string
}
export interface GoogleDriveAccountDeviceRegistryEventReference {
  fileId: string
  workspaceId: string
  eventId: string
  deviceId: string
  registrationGeneration: number
  eventType: GoogleDriveAccountDeviceRegistryEvent['eventType']
  digest: string
}
function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('Account registry event contains an unsupported value.')
}
function hash(value: unknown): string { return createHash('sha256').update(canonical(value), 'utf8').digest('hex') }
function validate(value: unknown, workspaceId?: string): GoogleDriveAccountDeviceRegistryEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Account registry event is invalid.')
  const item = value as Record<string, unknown>
  if (item.protocolVersion !== 1 || typeof item.workspaceId !== 'string' || !UUID.test(item.workspaceId) ||
      (workspaceId !== undefined && item.workspaceId !== workspaceId) ||
      typeof item.eventId !== 'string' || !UUID.test(item.eventId) ||
      typeof item.deviceId !== 'string' || !UUID.test(item.deviceId) ||
      !Number.isSafeInteger(item.registrationGeneration) || Number(item.registrationGeneration) < 1 ||
      !['device_registered', 'device_retired'].includes(String(item.eventType)) ||
      typeof item.registrationDigest !== 'string' || !HASH.test(item.registrationDigest) ||
      typeof item.occurredAt !== 'string' || !Number.isFinite(Date.parse(item.occurredAt))) {
    throw new Error('Account registry event failed protocol validation.')
  }
  return item as unknown as GoogleDriveAccountDeviceRegistryEvent
}
function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) throw new Error('Google Drive access token is invalid.')
}
async function readJson<T>(response: Response): Promise<T> {
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) throw new Error('Google Drive registry event exceeds the size limit.')
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty registry event response.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) { await reader.cancel(); throw new Error('Google Drive registry event exceeds the size limit.') }
      chunks.push(Buffer.from(part.value))
    }
    const bytes = Buffer.concat(chunks, size)
    try { return JSON.parse(bytes.toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid registry event JSON.') }
    finally { bytes.fill(0) }
  } finally { for (const chunk of chunks) chunk.fill(0); reader.releaseLock() }
}
async function check(response: Response, action: string): Promise<void> {
  if (response.ok) return
  const status = response.status
  try { await response.body?.cancel() } catch { /* best effort */ }
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.')
  if (status === 403) throw new Error('Google Drive denied access to the automatic sync workspace.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry registry event ' + action + ' later.')
  throw new Error('Google Drive registry event ' + action + ' failed (HTTP ' + status + ').')
}
function name(event: GoogleDriveAccountDeviceRegistryEvent): string {
  return PREFIX + event.eventId + '.json'
}
function parseReference(value: unknown, workspaceId: string): GoogleDriveAccountDeviceRegistryEventReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive registry event metadata is invalid.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive registry event metadata is missing app properties.')
  const app = props as Record<string, unknown>
  const generation = Number(app.registrationGeneration)
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) || file.mimeType !== 'application/json' ||
      typeof app.eventId !== 'string' || !UUID.test(app.eventId) ||
      typeof app.deviceId !== 'string' || !UUID.test(app.deviceId) ||
      !/^\d{1,8}$/.test(String(app.registrationGeneration)) || !Number.isSafeInteger(generation) || generation < 1 ||
      !['device_registered', 'device_retired'].includes(String(app.eventType)) ||
      file.name !== PREFIX + app.eventId + '.json' || app.productId !== PRODUCT ||
      app.workspaceId !== workspaceId || app.recordType !== 'device-registry-event' ||
      typeof app.digest !== 'string' || !HASH.test(app.digest) ||
      (file.trashed !== undefined && file.trashed !== false)) throw new Error('Google Drive registry event metadata failed validation.')
  return { fileId: file.id, workspaceId, eventId: app.eventId, deviceId: app.deviceId,
    registrationGeneration: generation, eventType: app.eventType as GoogleDriveAccountDeviceRegistryEvent['eventType'], digest: app.digest }
}
function selectIdenticalEventReferences(
  references: readonly GoogleDriveAccountDeviceRegistryEventReference[]
): GoogleDriveAccountDeviceRegistryEventReference | null {
  if (references.length === 0) return null
  const first = references[0]
  if (!first) return null
  const identityFields = [
    ['workspaceId', (reference: GoogleDriveAccountDeviceRegistryEventReference) => reference.workspaceId],
    ['eventId', (reference: GoogleDriveAccountDeviceRegistryEventReference) => reference.eventId],
    ['deviceId', (reference: GoogleDriveAccountDeviceRegistryEventReference) => reference.deviceId],
    ['registrationGeneration', (reference: GoogleDriveAccountDeviceRegistryEventReference) => reference.registrationGeneration],
    ['eventType', (reference: GoogleDriveAccountDeviceRegistryEventReference) => reference.eventType],
    ['digest', (reference: GoogleDriveAccountDeviceRegistryEventReference) => reference.digest]
  ] as const
  const conflictingFields = identityFields
    .filter(([, read]) => references.some(reference => read(reference) !== read(first)))
    .map(([field]) => field)
  if (conflictingFields.length > 0) {
    throw new Error(
      'Conflicting duplicate account registry event identities exist. Automatic sync is paused for recovery. ' +
      'Read-only diagnostic: event ' + first.eventId + '; conflicting metadata fields: ' +
      conflictingFields.join(', ') + '. No cloud records were changed.'
    )
  }
  return [...references].sort((left, right) => left.fileId.localeCompare(right.fileId))[0] ?? null
}
async function listByEvent(event: GoogleDriveAccountDeviceRegistryEvent, accessToken: string, fetcher: typeof fetch): Promise<GoogleDriveAccountDeviceRegistryEventReference[]> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "name = '" + name(event) + "' and 'appDataFolder' in parents and trashed = false")
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  const response = await fetcher(url, { headers: { authorization: 'Bearer ' + accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'discovery')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 10 || data.nextPageToken !== undefined) throw new Error('Google Drive registry event discovery is incomplete.')
  return data.files.map(file => parseReference(file, event.workspaceId))
}
export async function downloadGoogleDriveAccountDeviceRegistryEvent(input: {
  accessToken: string; reference: GoogleDriveAccountDeviceRegistryEventReference; fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRegistryEvent> {
  assertToken(input.accessToken)
  const ref = input.reference
  if (!UUID.test(ref.workspaceId) || !UUID.test(ref.eventId) || !UUID.test(ref.deviceId) ||
      !Number.isSafeInteger(ref.registrationGeneration) || ref.registrationGeneration < 1 ||
      !DRIVE_ID.test(ref.fileId) || !HASH.test(ref.digest)) throw new Error('Google Drive registry event reference is invalid.')
  const url = new URL(API + '/files/' + encodeURIComponent(ref.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'download')
  const event = validate(await readJson<unknown>(response), ref.workspaceId)
  if (event.eventId !== ref.eventId || event.deviceId !== ref.deviceId ||
      event.registrationGeneration !== ref.registrationGeneration || event.eventType !== ref.eventType ||
      hash(event) !== ref.digest) throw new Error('Downloaded registry event does not match its listing reference or digest.')
  return event
}
export async function publishGoogleDriveAccountDeviceRegistryEvent(input: {
  accessToken: string; event: GoogleDriveAccountDeviceRegistryEvent; fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRegistryEventReference> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const event = validate(input.event)
  const digest = hash(event)
  const existing = await listByEvent(event, input.accessToken, fetcher)
  const existingReference = selectIdenticalEventReferences(existing)
  if (existingReference) {
    if (existingReference.digest !== digest) throw new Error('A different registry event already uses this event identity.')
    await downloadGoogleDriveAccountDeviceRegistryEvent({ accessToken: input.accessToken, reference: existingReference, fetcher })
    return existingReference
  }
  const boundary = 'bmc_registry_' + event.eventId.replace(/-/g, '')
  const metadata = { name: name(event), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: { productId: PRODUCT, workspaceId: event.workspaceId, recordType: 'device-registry-event',
      eventId: event.eventId, deviceId: event.deviceId, registrationGeneration: String(event.registrationGeneration),
      eventType: event.eventType, digest } }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(event), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.byteLength + body.byteLength + tail.byteLength > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0); throw new Error('Account registry event exceeds the size limit.')
  }
  const multipart = Buffer.concat([head, body, tail])
  try {
    const url = new URL(UPLOAD + '/files')
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('fields', 'id,name,mimeType,appProperties,trashed')
    const response = await fetcher(url, { method: 'POST', headers: {
      authorization: 'Bearer ' + input.accessToken, 'content-type': 'multipart/related; boundary=' + boundary
    }, body: multipart, signal: AbortSignal.timeout(20000) })
    await check(response, 'upload')
    const uploaded = parseReference(await readJson<unknown>(response), event.workspaceId)
    if (uploaded.eventId !== event.eventId || uploaded.digest !== digest ||
        uploaded.deviceId !== event.deviceId || uploaded.registrationGeneration !== event.registrationGeneration ||
        uploaded.eventType !== event.eventType) throw new Error('Drive upload response does not match the published registry event.')
    const confirmed = await listByEvent(event, input.accessToken, fetcher)
    const confirmedReference = selectIdenticalEventReferences(confirmed)
    if (!confirmedReference || confirmedReference.digest !== digest) {
      throw new Error('Registry event publication is ambiguous. Retry later.')
    }
    await downloadGoogleDriveAccountDeviceRegistryEvent({ accessToken: input.accessToken, reference: confirmedReference, fetcher })
    return confirmedReference
  } finally { multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0) }
}
export async function listGoogleDriveAccountDeviceRegistryEvents(input: {
  accessToken: string; workspaceId: string; fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRegistryEventReference[]> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const results = new Map<string, GoogleDriveAccountDeviceRegistryEventReference>()
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(API + '/files')
    url.searchParams.set('spaces', 'appDataFolder')
    url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" + PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId + "' } and appProperties has { key='recordType' and value='device-registry-event' }")
    url.searchParams.set('pageSize', '100')
    url.searchParams.set('orderBy', 'name')
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
    await check(response, 'listing')
    const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
    if (!Array.isArray(data.files) || data.files.length > 100) throw new Error('Google Drive registry event listing is invalid or oversized.')
    for (const file of data.files) {
      const ref = parseReference(file, input.workspaceId)
      const existing = results.get(ref.eventId)
      if (existing) {
        // Drive can contain duplicate immutable files after an interrupted or
        // concurrent retry. Collapse only byte-identity claims that agree on
        // every signed event field and content digest. The selected reference
        // is still downloaded and its body digest-verified by the registry
        // reconciler. Any disagreement remains a hard recovery condition.
        const selected = selectIdenticalEventReferences([existing, ref])
        if (selected?.fileId === ref.fileId) results.set(ref.eventId, ref)
      } else {
        results.set(ref.eventId, ref)
      }
      if (results.size > MAX_RECORDS) throw new Error('Account registry event count exceeds the safe limit.')
    }
    pageToken = typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined
    if (!pageToken) return [...results.values()].sort((a, b) => a.eventId.localeCompare(b.eventId))
    if (page === MAX_PAGES - 1) throw new Error('Google Drive registry event listing exceeds the safe pagination limit.')
  }
  throw new Error('Google Drive registry event listing could not be completed.')
}
