import { createHash } from 'node:crypto'
import type { GoogleDriveAccountDeviceAcknowledgement } from './sync-google-drive-account-acknowledgement.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-ack-v1-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const MAX_BYTES = 32 * 1024

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object') {
    const item = value as Record<string, unknown>
    return '{' + Object.keys(item).sort().map((key) => JSON.stringify(key) + ':' + canonical(item[key])).join(',') + '}'
  }
  throw new Error('Account acknowledgement contains an unsupported value.')
}
function hash(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}
function validate(value: unknown): GoogleDriveAccountDeviceAcknowledgement {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Account acknowledgement is invalid.')
  const item = value as Record<string, unknown>
  if (item.protocolVersion !== 1 || typeof item.workspaceId !== 'string' || !UUID.test(item.workspaceId) ||
      typeof item.acknowledgingDeviceId !== 'string' || !UUID.test(item.acknowledgingDeviceId) ||
      typeof item.originDeviceId !== 'string' || !UUID.test(item.originDeviceId) ||
      item.acknowledgingDeviceId === item.originDeviceId ||
      !Number.isSafeInteger(item.highestContiguousSequence) || Number(item.highestContiguousSequence) < 1 ||
      typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt))) {
    throw new Error('Account acknowledgement failed protocol validation.')
  }
  return item as unknown as GoogleDriveAccountDeviceAcknowledgement
}
function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) {
    throw new Error('Google Drive access token is invalid.')
  }
}
async function readJson<T>(response: Response): Promise<T> {
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) throw new Error('Google Drive acknowledgement exceeds the size limit.')
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty acknowledgement.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) { await reader.cancel(); throw new Error('Google Drive acknowledgement exceeds the size limit.') }
      chunks.push(Buffer.from(part.value))
    }
    try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid acknowledgement JSON.') }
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
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry acknowledgement publication later.')
  throw new Error('Google Drive acknowledgement ' + action + ' failed (HTTP ' + status + ').')
}
function fileName(item: GoogleDriveAccountDeviceAcknowledgement): string {
  return PREFIX + item.acknowledgingDeviceId + '-' + item.originDeviceId + '-' + item.highestContiguousSequence + '.json'
}
function parseMetadata(value: unknown, item: GoogleDriveAccountDeviceAcknowledgement, digest: string): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive acknowledgement metadata is invalid.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive acknowledgement metadata is missing app properties.')
  const app = props as Record<string, unknown>
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) || file.name !== fileName(item) ||
      file.mimeType !== 'application/json' || app.productId !== PRODUCT ||
      app.workspaceId !== item.workspaceId || app.recordType !== 'acknowledgement' ||
      app.acknowledgingDeviceId !== item.acknowledgingDeviceId ||
      app.originDeviceId !== item.originDeviceId ||
      app.highestContiguousSequence !== String(item.highestContiguousSequence) ||
      app.digest !== digest || (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive acknowledgement metadata failed validation.')
  }
  return file.id
}
async function findExisting(input: {
  accessToken: string; item: GoogleDriveAccountDeviceAcknowledgement; digest: string; fetcher: typeof fetch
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
    throw new Error('Google Drive acknowledgement discovery is incomplete.')
  }
  return data.files.map((file) => parseMetadata(file, input.item, input.digest))
}
async function verifyFile(input: {
  accessToken: string; fileId: string; item: GoogleDriveAccountDeviceAcknowledgement;
  digest: string; fetcher: typeof fetch
}): Promise<void> {
  const url = new URL(API + '/files/' + encodeURIComponent(input.fileId))
  url.searchParams.set('alt', 'media')
  const response = await input.fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'download')
  const downloaded = validate(await readJson<unknown>(response))
  if (downloaded.workspaceId !== input.item.workspaceId ||
      downloaded.acknowledgingDeviceId !== input.item.acknowledgingDeviceId ||
      downloaded.originDeviceId !== input.item.originDeviceId ||
      downloaded.highestContiguousSequence !== input.item.highestContiguousSequence ||
      hash(downloaded) !== input.digest) {
    throw new Error('Downloaded Google Drive acknowledgement failed its identity or integrity check.')
  }
}

/** Publishes one immutable, deterministic acknowledgement record and verifies its body. */
export async function publishGoogleDriveAccountDeviceAcknowledgement(input: {
  accessToken: string
  acknowledgement: GoogleDriveAccountDeviceAcknowledgement
  fetcher?: typeof fetch
}): Promise<{ fileId: string; digest: string }> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const item = validate(input.acknowledgement)
  const digest = hash(item)
  const existing = await findExisting({ accessToken: input.accessToken, item, digest, fetcher })
  if (existing.length > 1) throw new Error('Duplicate acknowledgement records exist for this device sequence. Retention is paused.')
  if (existing.length === 1) {
    await verifyFile({ accessToken: input.accessToken, fileId: existing[0], item, digest, fetcher })
    return { fileId: existing[0], digest }
  }

  const boundary = 'bmc_ack_' + digest.slice(0, 24)
  const metadata = {
    name: fileName(item), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT, workspaceId: item.workspaceId, recordType: 'acknowledgement',
      acknowledgingDeviceId: item.acknowledgingDeviceId, originDeviceId: item.originDeviceId,
      highestContiguousSequence: String(item.highestContiguousSequence), digest
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(item), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.byteLength + body.byteLength + tail.byteLength > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0)
    throw new Error('Account acknowledgement exceeds the size limit.')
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
    const uploadedId = parseMetadata(await readJson<unknown>(response), item, digest)
    const confirmed = await findExisting({ accessToken: input.accessToken, item, digest, fetcher })
    if (confirmed.length !== 1 || confirmed[0] !== uploadedId) {
      throw new Error('Google Drive acknowledgement publication is ambiguous. Retry later.')
    }
    await verifyFile({ accessToken: input.accessToken, fileId: uploadedId, item, digest, fetcher })
    return { fileId: uploadedId, digest }
  } finally {
    multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0)
  }
}
export interface GoogleDriveAccountAcknowledgementReference {
  fileId: string
  workspaceId: string
  acknowledgingDeviceId: string
  originDeviceId: string
  highestContiguousSequence: number
  digest: string
}

function parseAcknowledgementReference(value: unknown, workspaceId: string): GoogleDriveAccountAcknowledgementReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive acknowledgement listing contains invalid metadata.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive acknowledgement metadata is missing app properties.')
  const app = props as Record<string, unknown>
  const sequence = Number(app.highestContiguousSequence)
  const ackDevice = app.acknowledgingDeviceId
  const originDevice = app.originDeviceId
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) || file.mimeType !== 'application/json' ||
      typeof ackDevice !== 'string' || !UUID.test(ackDevice) ||
      typeof originDevice !== 'string' || !UUID.test(originDevice) || ackDevice === originDevice ||
      !/^\\d{1,16}$/.test(String(app.highestContiguousSequence)) || !Number.isSafeInteger(sequence) || sequence < 1 ||
      file.name !== PREFIX + ackDevice + '-' + originDevice + '-' + sequence + '.json' ||
      app.productId !== PRODUCT || app.workspaceId !== workspaceId || app.recordType !== 'acknowledgement' ||
      typeof app.digest !== 'string' || !/^[a-f0-9]{64}$/.test(app.digest) ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive acknowledgement metadata failed validation.')
  }
  return {
    fileId: file.id, workspaceId, acknowledgingDeviceId: ackDevice,
    originDeviceId: originDevice, highestContiguousSequence: sequence, digest: app.digest
  }
}

export async function listGoogleDriveAccountDeviceAcknowledgements(input: {
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountAcknowledgementReference[]> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const results: GoogleDriveAccountAcknowledgementReference[] = []
  const seen = new Set<string>()
  let pageToken: string | undefined
  for (let page = 0; page < 100; page += 1) {
    const url = new URL(API + '/files')
    url.searchParams.set('spaces', 'appDataFolder')
    url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" +
      PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId +
      "' } and appProperties has { key='recordType' and value='acknowledgement' }")
    url.searchParams.set('pageSize', '100')
    url.searchParams.set('orderBy', 'name')
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
    await check(response, 'listing')
    const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
    if (!Array.isArray(data.files) || data.files.length > 100 ||
        (data.nextPageToken !== undefined && (typeof data.nextPageToken !== 'string' || data.nextPageToken.length > 4096))) {
      throw new Error('Google Drive acknowledgement listing is invalid.')
    }
    for (const file of data.files) {
      const reference = parseAcknowledgementReference(file, input.workspaceId)
      const key = reference.acknowledgingDeviceId + ':' + reference.originDeviceId + ':' + reference.highestContiguousSequence
      if (seen.has(key)) throw new Error('Google Drive contains duplicate acknowledgement records for one device sequence.')
      seen.add(key)
      results.push(reference)
      if (results.length > 10_000) throw new Error('Google Drive acknowledgement history exceeds the safe inspection limit.')
    }
    pageToken = typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined
    if (!pageToken) return results
  }
  throw new Error('Google Drive acknowledgement listing exceeds the safe pagination limit.')
}

export async function downloadGoogleDriveAccountDeviceAcknowledgement(input: {
  accessToken: string
  reference: GoogleDriveAccountAcknowledgementReference
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceAcknowledgement> {
  assertToken(input.accessToken)
  const reference = input.reference
  if (!UUID.test(reference.workspaceId) || !UUID.test(reference.acknowledgingDeviceId) ||
      !UUID.test(reference.originDeviceId) || reference.acknowledgingDeviceId === reference.originDeviceId ||
      !DRIVE_ID.test(reference.fileId) || !Number.isSafeInteger(reference.highestContiguousSequence) ||
      reference.highestContiguousSequence < 1 || !/^[a-f0-9]{64}$/.test(reference.digest)) {
    throw new Error('Google Drive acknowledgement reference is invalid.')
  }
  const url = new URL(API + '/files/' + encodeURIComponent(reference.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'download')
  const item = validate(await readJson<unknown>(response))
  if (item.workspaceId !== reference.workspaceId || item.acknowledgingDeviceId !== reference.acknowledgingDeviceId ||
      item.originDeviceId !== reference.originDeviceId ||
      item.highestContiguousSequence !== reference.highestContiguousSequence || hash(item) !== reference.digest) {
    throw new Error('Downloaded Google Drive acknowledgement failed its identity or integrity check.')
  }
  return item
}

