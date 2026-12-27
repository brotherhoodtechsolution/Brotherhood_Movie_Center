import { createHash } from 'node:crypto'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-device-v1-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const MAX_BYTES = 32 * 1024
const MAX_PAGES = 100
const MAX_RECORDS = 10_000
const SUPPORTED_ENTITY_TYPES = [
  'bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'
]

export interface GoogleDriveAccountDeviceRegistrationReference {
  fileId: string
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  digest: string
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object') {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('Account device registration contains an unsupported value.')
}
function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}
function validate(value: unknown): GoogleDriveAccountDeviceRegistration {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Account device registration is invalid.')
  const item = value as Record<string, unknown>
  if (item.protocolVersion !== 1 || typeof item.workspaceId !== 'string' || !UUID.test(item.workspaceId) ||
      typeof item.deviceId !== 'string' || !UUID.test(item.deviceId) ||
      !Number.isSafeInteger(item.registrationGeneration) || Number(item.registrationGeneration) < 1 ||
      typeof item.deviceName !== 'string' || item.deviceName.trim().length < 1 || item.deviceName.length > 120 ||
      !Array.isArray(item.supportedEntityTypes) ||
      JSON.stringify(item.supportedEntityTypes) !== JSON.stringify(SUPPORTED_ENTITY_TYPES) ||
      typeof item.registeredAt !== 'string' || !Number.isFinite(Date.parse(item.registeredAt))) {
    throw new Error('Account device registration failed protocol validation.')
  }
  return item as unknown as GoogleDriveAccountDeviceRegistration
}
function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) {
    throw new Error('Google Drive access token is invalid.')
  }
}
async function readJson<T>(response: Response): Promise<T> {
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) throw new Error('Google Drive device registration exceeds the size limit.')
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty device registration response.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) { await reader.cancel(); throw new Error('Google Drive device registration exceeds the size limit.') }
      chunks.push(Buffer.from(part.value))
    }
    try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid device registration JSON.') }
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
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry device registration later.')
  throw new Error('Google Drive device registration ' + action + ' failed (HTTP ' + status + ').')
}
function fileName(item: GoogleDriveAccountDeviceRegistration): string {
  return PREFIX + item.deviceId + '-g' + item.registrationGeneration + '.json'
}
function parseMetadata(value: unknown, item: GoogleDriveAccountDeviceRegistration, expectedDigest: string): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive device registration metadata is invalid.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive device registration metadata is missing app properties.')
  const app = props as Record<string, unknown>
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) || file.name !== fileName(item) ||
      file.mimeType !== 'application/json' || app.productId !== PRODUCT ||
      app.workspaceId !== item.workspaceId || app.recordType !== 'device-registration' ||
      app.deviceId !== item.deviceId ||
      app.registrationGeneration !== String(item.registrationGeneration) ||
      app.digest !== expectedDigest || (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive device registration metadata failed validation.')
  }
  return file.id
}
async function findExisting(input: {
  accessToken: string
  item: GoogleDriveAccountDeviceRegistration
  digest: string
  fetcher: typeof fetch
}): Promise<string[]> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "name = '" + fileName(input.item) + "' and 'appDataFolder' in parents and trashed = false")
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  const response = await input.fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'discovery')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 10 || data.nextPageToken !== undefined) {
    throw new Error('Google Drive device registration discovery is incomplete.')
  }
  return data.files.map(file => parseMetadata(file, input.item, input.digest))
}
async function verifyFile(input: {
  accessToken: string
  fileId: string
  item: GoogleDriveAccountDeviceRegistration
  digest: string
  fetcher: typeof fetch
}): Promise<void> {
  const url = new URL(API + '/files/' + encodeURIComponent(input.fileId))
  url.searchParams.set('alt', 'media')
  const response = await input.fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'download')
  const downloaded = validate(await readJson<unknown>(response))
  if (canonical(downloaded) !== canonical(input.item) || digest(downloaded) !== input.digest) {
    throw new Error('Downloaded Google Drive device registration failed its identity or integrity check.')
  }
}

/** Publishes one immutable, deterministic account device registration. */
export async function publishGoogleDriveAccountDeviceRegistration(input: {
  accessToken: string
  registration: GoogleDriveAccountDeviceRegistration
  fetcher?: typeof fetch
}): Promise<{ fileId: string; digest: string }> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const item = validate(input.registration)
  const contentDigest = digest(item)
  const existing = await findExisting({ accessToken: input.accessToken, item, digest: contentDigest, fetcher })
  if (existing.length > 1) throw new Error('Duplicate account device registrations exist for this generation. Automatic sync is paused.')
  if (existing.length === 1) {
    await verifyFile({ accessToken: input.accessToken, fileId: existing[0], item, digest: contentDigest, fetcher })
    return { fileId: existing[0], digest: contentDigest }
  }

  const boundary = 'bmc_device_' + contentDigest.slice(0, 24)
  const metadata = {
    name: fileName(item), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT, workspaceId: item.workspaceId, recordType: 'device-registration',
      deviceId: item.deviceId, registrationGeneration: String(item.registrationGeneration),
      digest: contentDigest
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(item), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.byteLength + body.byteLength + tail.byteLength > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0)
    throw new Error('Account device registration exceeds the size limit.')
  }
  const multipart = Buffer.concat([head, body, tail])
  try {
    const url = new URL(UPLOAD + '/files')
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('fields', 'id,name,mimeType,appProperties,trashed')
    const response = await fetcher(url, { method: 'POST', headers: {
      authorization: 'Bearer ' + input.accessToken,
      'content-type': 'multipart/related; boundary=' + boundary
    }, body: multipart, signal: AbortSignal.timeout(20000) })
    await check(response, 'upload')
    const uploadedId = parseMetadata(await readJson<unknown>(response), item, contentDigest)
    const confirmed = await findExisting({ accessToken: input.accessToken, item, digest: contentDigest, fetcher })
    if (confirmed.length !== 1 || confirmed[0] !== uploadedId) {
      throw new Error('Google Drive device registration publication is ambiguous. Retry later.')
    }
    await verifyFile({ accessToken: input.accessToken, fileId: uploadedId, item, digest: contentDigest, fetcher })
    return { fileId: uploadedId, digest: contentDigest }
  } finally {
    multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0)
  }
}

function parseReference(value: unknown, workspaceId: string): GoogleDriveAccountDeviceRegistrationReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive device registration listing contains invalid metadata.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive device registration metadata is missing app properties.')
  const app = props as Record<string, unknown>
  const deviceId = app.deviceId
  const generation = Number(app.registrationGeneration)
  const invalid: string[] = []
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id)) invalid.push('id')
  if (file.mimeType !== 'application/json') invalid.push('mimeType')
  if (typeof deviceId !== 'string' || !UUID.test(deviceId)) invalid.push('appProperties.deviceId')
  if (!/^\d{1,8}$/.test(String(app.registrationGeneration)) || !Number.isSafeInteger(generation) || generation < 1) {
    invalid.push('appProperties.registrationGeneration')
  }
  if (typeof deviceId === 'string' && UUID.test(deviceId) &&
      file.name !== PREFIX + deviceId + '-g' + generation + '.json') invalid.push('name')
  if (app.productId !== PRODUCT) invalid.push('appProperties.productId')
  if (app.workspaceId !== workspaceId) invalid.push('appProperties.workspaceId')
  if (app.recordType !== 'device-registration') invalid.push('appProperties.recordType')
  if (typeof app.digest !== 'string' || !/^[a-f0-9]{64}$/.test(app.digest)) invalid.push('appProperties.digest')
  if (file.trashed !== undefined && file.trashed !== false) invalid.push('trashed')
  if (invalid.length) {
    // Report field names only; never include Drive IDs or metadata values in logs.
    throw new Error('Google Drive device registration listing metadata failed validation (invalid fields: ' + invalid.join(', ') + ').')
  }
  return { fileId: file.id as string, workspaceId, deviceId: deviceId as string, registrationGeneration: generation, digest: app.digest as string }
}

/** Lists the account's registrations with strict pagination and duplicate checks. */
export async function listGoogleDriveAccountDeviceRegistrations(input: {
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRegistrationReference[]> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const results = new Map<string, GoogleDriveAccountDeviceRegistrationReference>()
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(API + '/files')
    url.searchParams.set('spaces', 'appDataFolder')
    url.searchParams.set('q', "name contains '" + PREFIX + "' and 'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" + PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId + "' } and appProperties has { key='recordType' and value='device-registration' }")
    url.searchParams.set('pageSize', '20')
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
    await check(response, 'listing')
    const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
    if (!Array.isArray(data.files) || data.files.length > 20) throw new Error('Google Drive device registration listing is invalid or oversized.')
    for (const file of data.files) {
      const ref = parseReference(file, input.workspaceId)
      const key = ref.deviceId + ':' + ref.registrationGeneration
      if (results.has(key)) throw new Error('Duplicate account device registrations exist for one device generation. Automatic sync is paused.')
      results.set(key, ref)
      if (results.size > MAX_RECORDS) throw new Error('Account device registration count exceeds the safe limit.')
    }
    pageToken = typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined
    if (!pageToken) return [...results.values()].sort((a, b) =>
      a.deviceId.localeCompare(b.deviceId) || a.registrationGeneration - b.registrationGeneration)
    if (page === MAX_PAGES - 1) throw new Error('Google Drive device registration listing exceeds the safe pagination limit.')
  }
  throw new Error('Google Drive device registration listing could not be completed.')
}

/** Downloads and verifies the complete immutable registration behind a listing reference. */
export async function downloadGoogleDriveAccountDeviceRegistration(input: {
  accessToken: string
  reference: GoogleDriveAccountDeviceRegistrationReference
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRegistration> {
  assertToken(input.accessToken)
  const ref = input.reference
  if (!UUID.test(ref.workspaceId) || !UUID.test(ref.deviceId) ||
      !Number.isSafeInteger(ref.registrationGeneration) || ref.registrationGeneration < 1 ||
      !DRIVE_ID.test(ref.fileId) || !/^[a-f0-9]{64}$/.test(ref.digest)) {
    throw new Error('Google Drive device registration reference is invalid.')
  }
  const url = new URL(API + '/files/' + encodeURIComponent(ref.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000)
  })
  await check(response, 'download')
  const registration = validate(await readJson<unknown>(response))
  if (registration.workspaceId !== ref.workspaceId || registration.deviceId !== ref.deviceId ||
      registration.registrationGeneration !== ref.registrationGeneration || digest(registration) !== ref.digest) {
    throw new Error('Downloaded Google Drive device registration does not match its listing reference.')
  }
  return registration
}
