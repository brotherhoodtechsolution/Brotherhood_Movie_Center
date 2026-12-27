import { createHash } from 'node:crypto'
import {
  verifyGoogleDriveAccountDeviceRetirementEventV2,
  type GoogleDriveAccountDeviceRetirementEventV2
} from './sync-google-drive-account-device-retirement-event-v2.ts'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding.ts'
import type { GoogleDriveAccountDeviceRetirementFinalization } from './sync-google-drive-account-device-retirement-finalization.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-device-retirement-event-v2-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const HASH = /^[a-f0-9]{64}$/
const MAX_BYTES = 16 * 1024
const MAX_PAGES = 100
const MAX_RECORDS = 10000

export interface GoogleDriveAccountDeviceRetirementEventV2Reference {
  fileId: string
  workspaceId: string
  eventId: string
  deviceId: string
  registrationGeneration: number
  finalizationId: string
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
  throw new Error('Retirement event contains an unsupported value.')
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
    throw new Error('Google Drive retirement event exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty retirement event response.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) {
        await reader.cancel()
        throw new Error('Google Drive retirement event exceeds the size limit.')
      }
      chunks.push(Buffer.from(part.value))
    }
    const bytes = Buffer.concat(chunks, size)
    try { return JSON.parse(bytes.toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid retirement event JSON.') }
    finally { bytes.fill(0) }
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
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry retirement event ' + action + ' later.')
  throw new Error('Google Drive retirement event ' + action + ' failed (HTTP ' + status + ').')
}
function fileName(event: GoogleDriveAccountDeviceRetirementEventV2): string {
  return PREFIX + event.deviceId + '-g' + event.registrationGeneration + '-' + event.eventId + '.json'
}
function parseReference(value: unknown, workspaceId: string): GoogleDriveAccountDeviceRetirementEventV2Reference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive retirement event metadata is invalid.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive retirement event metadata is missing app properties.')
  const app = props as Record<string, unknown>
  const generation = Number(app.registrationGeneration)
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) || file.mimeType !== 'application/json' ||
      typeof app.eventId !== 'string' || !UUID.test(app.eventId) ||
      typeof app.deviceId !== 'string' || !UUID.test(app.deviceId) ||
      !/^\d{1,8}$/.test(String(app.registrationGeneration)) ||
      !Number.isSafeInteger(generation) || generation < 1 ||
      typeof app.finalizationId !== 'string' || !UUID.test(app.finalizationId) ||
      file.name !== PREFIX + app.deviceId + '-g' + generation + '-' + app.eventId + '.json' ||
      app.productId !== PRODUCT || app.workspaceId !== workspaceId ||
      app.recordType !== 'device-retirement-event-v2' || app.protocolVersion !== '2' ||
      typeof app.digest !== 'string' || !HASH.test(app.digest) ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive retirement event metadata failed validation.')
  }
  return {
    fileId: file.id, workspaceId, eventId: app.eventId, deviceId: app.deviceId,
    registrationGeneration: generation, finalizationId: app.finalizationId, digest: app.digest
  }
}
function validate(
  value: unknown,
  registration: GoogleDriveAccountDeviceRegistration,
  binding: GoogleDriveAccountDeviceCredentialBinding,
  finalization: GoogleDriveAccountDeviceRetirementFinalization
): GoogleDriveAccountDeviceRetirementEventV2 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Account retirement event is invalid.')
  const item = value as Record<string, unknown>
  if (item.protocolVersion !== 2 || typeof item.eventId !== 'string' || !UUID.test(item.eventId) ||
      typeof item.workspaceId !== 'string' || !UUID.test(item.workspaceId) ||
      typeof item.deviceId !== 'string' || !UUID.test(item.deviceId) ||
      !Number.isSafeInteger(item.registrationGeneration) ||
      typeof item.registrationDigest !== 'string' || !HASH.test(item.registrationDigest) ||
      typeof item.credentialBindingId !== 'string' || !UUID.test(item.credentialBindingId) ||
      typeof item.finalizationId !== 'string' || !UUID.test(item.finalizationId) ||
      typeof item.finalizationDigest !== 'string' || !HASH.test(item.finalizationDigest) ||
      !Number.isSafeInteger(item.finalSequence) || Number(item.finalSequence) < 0 ||
      typeof item.occurredAt !== 'string' || !Number.isFinite(Date.parse(item.occurredAt)) ||
      typeof item.signatureBase64Url !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(item.signatureBase64Url)) {
    throw new Error('Account retirement event failed protocol validation.')
  }
  const event = item as unknown as GoogleDriveAccountDeviceRetirementEventV2
  if (!verifyGoogleDriveAccountDeviceRetirementEventV2({
    registration, credentialBinding: binding, finalization, event
  })) throw new Error('Account retirement event signature or finalization identity is invalid.')
  return event
}

/** Downloads a versioned retirement event and verifies its device signature and finalization binding. */
export async function downloadGoogleDriveAccountDeviceRetirementEventV2(input: {
  accessToken: string
  reference: GoogleDriveAccountDeviceRetirementEventV2Reference
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRetirementEventV2> {
  assertToken(input.accessToken)
  const ref = input.reference
  if (!UUID.test(ref.workspaceId) || !UUID.test(ref.eventId) || !UUID.test(ref.deviceId) ||
      !Number.isSafeInteger(ref.registrationGeneration) || ref.registrationGeneration < 1 ||
      !UUID.test(ref.finalizationId) || !DRIVE_ID.test(ref.fileId) || !HASH.test(ref.digest) ||
      ref.workspaceId !== input.registration.workspaceId || ref.deviceId !== input.registration.deviceId ||
      ref.registrationGeneration !== input.registration.registrationGeneration ||
      ref.finalizationId !== input.finalization.finalizationId) {
    throw new Error('Google Drive retirement event reference does not match its registration or finalization.')
  }
  const url = new URL(API + '/files/' + encodeURIComponent(ref.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000)
  })
  await check(response, 'download')
  const event = validate(await readJson<unknown>(response), input.registration, input.credentialBinding, input.finalization)
  if (event.eventId !== ref.eventId || event.workspaceId !== ref.workspaceId ||
      event.deviceId !== ref.deviceId || event.registrationGeneration !== ref.registrationGeneration ||
      event.finalizationId !== ref.finalizationId || digest(event) !== ref.digest) {
    throw new Error('Downloaded retirement event failed its immutable reference or content digest check.')
  }
  return event
}

async function listByGeneration(input: {
  accessToken: string
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  fetcher: typeof fetch
}): Promise<GoogleDriveAccountDeviceRetirementEventV2Reference[]> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" +
    PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId +
    "' } and appProperties has { key='recordType' and value='device-retirement-event-v2' } and appProperties has { key='deviceId' and value='" +
    input.deviceId + "' } and appProperties has { key='registrationGeneration' and value='" +
    String(input.registrationGeneration) + "' }")
  url.searchParams.set('pageSize', '20')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  const response = await input.fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'discovery')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 20 || data.nextPageToken !== undefined) {
    throw new Error('Google Drive retirement event discovery is incomplete.')
  }
  return data.files.map(file => parseReference(file, input.workspaceId))
}

/** Publishes one immutable v2 retirement event; a generation cannot be retired twice. */
export async function publishGoogleDriveAccountDeviceRetirementEventV2(input: {
  accessToken: string
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
  event: GoogleDriveAccountDeviceRetirementEventV2
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRetirementEventV2Reference> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const event = validate(input.event, input.registration, input.credentialBinding, input.finalization)
  const contentDigest = digest(event)
  const existing = await listByGeneration({
    accessToken: input.accessToken, workspaceId: event.workspaceId,
    deviceId: event.deviceId, registrationGeneration: event.registrationGeneration, fetcher
  })
  if (existing.length > 1) throw new Error('Multiple retirement events exist for one device generation. Sync is paused.')
  if (existing.length === 1) {
    if (existing[0].eventId !== event.eventId || existing[0].finalizationId !== event.finalizationId ||
        existing[0].digest !== contentDigest) {
      throw new Error('A different immutable retirement event already exists for this device generation.')
    }
    await downloadGoogleDriveAccountDeviceRetirementEventV2({
      accessToken: input.accessToken, reference: existing[0],
      registration: input.registration, credentialBinding: input.credentialBinding,
      finalization: input.finalization, fetcher
    })
    return existing[0]
  }
  const boundary = 'bmc_retirement_event_v2_' + contentDigest.slice(0, 24)
  const metadata = {
    name: fileName(event), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT, workspaceId: event.workspaceId,
      recordType: 'device-retirement-event-v2', protocolVersion: '2',
      eventId: event.eventId, deviceId: event.deviceId,
      registrationGeneration: String(event.registrationGeneration),
      finalizationId: event.finalizationId, digest: contentDigest
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(event), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.byteLength + body.byteLength + tail.byteLength > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0)
    throw new Error('Account retirement event exceeds the size limit.')
  }
  const multipart = Buffer.concat([head, body, tail])
  try {
    const url = new URL(UPLOAD + '/files')
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('fields', 'id,name,mimeType,appProperties,trashed')
    const response = await fetcher(url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + input.accessToken, 'content-type': 'multipart/related; boundary=' + boundary },
      body: multipart, signal: AbortSignal.timeout(20000)
    })
    await check(response, 'upload')
    const uploaded = parseReference(await readJson<unknown>(response), event.workspaceId)
    if (uploaded.eventId !== event.eventId || uploaded.deviceId !== event.deviceId ||
        uploaded.registrationGeneration !== event.registrationGeneration ||
        uploaded.finalizationId !== event.finalizationId || uploaded.digest !== contentDigest) {
      throw new Error('Google Drive uploaded retirement event metadata does not match its signed identity.')
    }
    const confirmed = await listByGeneration({
      accessToken: input.accessToken, workspaceId: event.workspaceId,
      deviceId: event.deviceId, registrationGeneration: event.registrationGeneration, fetcher
    })
    if (confirmed.length !== 1 || confirmed[0].fileId !== uploaded.fileId ||
        confirmed[0].digest !== contentDigest) {
      throw new Error('Google Drive retirement event publication is ambiguous. Retry later.')
    }
    await downloadGoogleDriveAccountDeviceRetirementEventV2({
      accessToken: input.accessToken, reference: confirmed[0],
      registration: input.registration, credentialBinding: input.credentialBinding,
      finalization: input.finalization, fetcher
    })
    return confirmed[0]
  } finally {
    multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0)
  }
}

/** Lists every immutable v2 retirement event and rejects duplicate device generations. */
export async function listGoogleDriveAccountDeviceRetirementEventsV2(input: {
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRetirementEventV2Reference[]> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const results = new Map<string, GoogleDriveAccountDeviceRetirementEventV2Reference>()
  const fileIds = new Set<string>()
  const pageTokens = new Set<string>()
  let pageToken: string | undefined
  let totalBytes = 0
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(API + '/files')
    url.searchParams.set('spaces', 'appDataFolder')
    url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" +
      PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId +
      "' } and appProperties has { key='recordType' and value='device-retirement-event-v2' }")
    url.searchParams.set('pageSize', '100')
    url.searchParams.set('orderBy', 'name')
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
    await check(response, 'listing')
    const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
    if (!Array.isArray(data.files) || data.files.length > 100 ||
        (data.nextPageToken !== undefined &&
          (typeof data.nextPageToken !== 'string' || !data.nextPageToken ||
            data.nextPageToken.length > 2048 || /[\r\n]/.test(data.nextPageToken)))) {
      throw new Error('Google Drive retirement event listing is invalid or incomplete.')
    }
    totalBytes += Buffer.byteLength(JSON.stringify(data.files), 'utf8')
    if (totalBytes > 8 * 1024 * 1024) throw new Error('Google Drive retirement event listing exceeds the safe size limit.')
    for (const file of data.files) {
      const reference = parseReference(file, input.workspaceId)
      const identity = reference.deviceId + ':' + reference.registrationGeneration
      if (fileIds.has(reference.fileId) || results.has(identity)) {
        throw new Error('Duplicate retirement events exist for one device generation. Sync is paused.')
      }
      fileIds.add(reference.fileId)
      results.set(identity, reference)
      if (results.size > MAX_RECORDS) throw new Error('Retirement event history exceeds the safe inspection limit.')
    }
    pageToken = data.nextPageToken as string | undefined
    if (!pageToken) return [...results.values()].sort((a, b) =>
      a.deviceId.localeCompare(b.deviceId) || a.registrationGeneration - b.registrationGeneration)
    if (pageTokens.has(pageToken) || page === MAX_PAGES - 1) {
      throw new Error('Google Drive retirement event pagination is incomplete or repeated.')
    }
    pageTokens.add(pageToken)
  }
  throw new Error('Google Drive retirement event listing could not be completed.')
}
