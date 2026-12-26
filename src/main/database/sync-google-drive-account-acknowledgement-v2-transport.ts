import { createHash } from 'node:crypto'
import type { GoogleDriveAccountDeviceAcknowledgementV2 } from './sync-google-drive-account-acknowledgement-v2.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-ack-v2-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const HASH = /^[a-f0-9]{64}$/
const MAX_BYTES = 32 * 1024

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('Signed account acknowledgement contains an unsupported value.')
}
function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}
function validate(value: unknown): GoogleDriveAccountDeviceAcknowledgementV2 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Signed account acknowledgement is invalid.')
  const item = value as Record<string, unknown>
  if (item.protocolVersion !== 2 || typeof item.workspaceId !== 'string' || !UUID.test(item.workspaceId) ||
      typeof item.acknowledgingDeviceId !== 'string' || !UUID.test(item.acknowledgingDeviceId) ||
      typeof item.originDeviceId !== 'string' || !UUID.test(item.originDeviceId) ||
      item.acknowledgingDeviceId === item.originDeviceId ||
      !Number.isSafeInteger(item.registrationGeneration) || Number(item.registrationGeneration) < 1 ||
      typeof item.credentialBindingId !== 'string' || !UUID.test(item.credentialBindingId) ||
      typeof item.credentialFingerprintSha256 !== 'string' || !HASH.test(item.credentialFingerprintSha256) ||
      !Number.isSafeInteger(item.highestContiguousSequence) || Number(item.highestContiguousSequence) < 1 ||
      typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt)) ||
      typeof item.signatureBase64Url !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(item.signatureBase64Url)) {
    throw new Error('Signed account acknowledgement failed protocol validation.')
  }
  const signature = Buffer.from(item.signatureBase64Url, 'base64url')
  const validSignatureEncoding = signature.length === 64 && signature.toString('base64url') === item.signatureBase64Url
  signature.fill(0)
  if (!validSignatureEncoding) throw new Error('Signed account acknowledgement signature encoding is invalid.')
  return item as unknown as GoogleDriveAccountDeviceAcknowledgementV2
}
function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) {
    throw new Error('Google Drive access token is invalid.')
  }
}
async function readJson<T>(response: Response): Promise<T> {
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) {
    throw new Error('Signed account acknowledgement exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty signed acknowledgement.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) {
        await reader.cancel()
        throw new Error('Signed account acknowledgement exceeds the size limit.')
      }
      chunks.push(Buffer.from(part.value))
    }
    try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid signed acknowledgement JSON.') }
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
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry signed acknowledgement publication later.')
  throw new Error('Google Drive signed acknowledgement ' + action + ' failed (HTTP ' + status + ').')
}
function fileName(item: GoogleDriveAccountDeviceAcknowledgementV2): string {
  return PREFIX + item.acknowledgingDeviceId + '-' + item.originDeviceId + '-' + item.highestContiguousSequence + '.json'
}

export interface GoogleDriveAccountAcknowledgementV2Reference {
  fileId: string
  workspaceId: string
  acknowledgingDeviceId: string
  registrationGeneration: number
  credentialBindingId: string
  credentialFingerprintSha256: string
  originDeviceId: string
  highestContiguousSequence: number
  digest: string
}
function metadataMatches(file: Record<string, unknown>, expected: {
  workspaceId: string
  acknowledgingDeviceId: string
  registrationGeneration: number
  credentialBindingId: string
  credentialFingerprintSha256: string
  originDeviceId: string
  highestContiguousSequence: number
  digest: string
}): string {
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive signed acknowledgement metadata is missing app properties.')
  const app = props as Record<string, unknown>
  const name = PREFIX + expected.acknowledgingDeviceId + '-' + expected.originDeviceId + '-' + expected.highestContiguousSequence + '.json'
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) || file.name !== name ||
      file.mimeType !== 'application/json' || app.productId !== PRODUCT ||
      app.workspaceId !== expected.workspaceId || app.recordType !== 'acknowledgement_v2' ||
      app.protocolVersion !== '2' || app.acknowledgingDeviceId !== expected.acknowledgingDeviceId ||
      app.registrationGeneration !== String(expected.registrationGeneration) ||
      app.credentialBindingId !== expected.credentialBindingId ||
      app.credentialFingerprintSha256 !== expected.credentialFingerprintSha256 ||
      app.originDeviceId !== expected.originDeviceId ||
      app.highestContiguousSequence !== String(expected.highestContiguousSequence) ||
      app.digest !== expected.digest || (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive signed acknowledgement metadata failed validation.')
  }
  return file.id
}
function parseReference(value: unknown, workspaceId: string): GoogleDriveAccountAcknowledgementV2Reference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive signed acknowledgement listing contains invalid metadata.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive signed acknowledgement metadata is missing app properties.')
  const app = props as Record<string, unknown>
  const expected = {
    workspaceId,
    acknowledgingDeviceId: app.acknowledgingDeviceId,
    registrationGeneration: Number(app.registrationGeneration),
    credentialBindingId: app.credentialBindingId,
    credentialFingerprintSha256: app.credentialFingerprintSha256,
    originDeviceId: app.originDeviceId,
    highestContiguousSequence: Number(app.highestContiguousSequence),
    digest: app.digest
  }
  if (typeof expected.acknowledgingDeviceId !== 'string' || !UUID.test(expected.acknowledgingDeviceId) ||
      typeof expected.originDeviceId !== 'string' || !UUID.test(expected.originDeviceId) ||
      expected.acknowledgingDeviceId === expected.originDeviceId ||
      !Number.isSafeInteger(expected.registrationGeneration) || expected.registrationGeneration < 1 ||
      typeof expected.credentialBindingId !== 'string' || !UUID.test(expected.credentialBindingId) ||
      typeof expected.credentialFingerprintSha256 !== 'string' || !HASH.test(expected.credentialFingerprintSha256) ||
      !/^\d{1,16}$/.test(String(app.highestContiguousSequence)) ||
      !Number.isSafeInteger(expected.highestContiguousSequence) || expected.highestContiguousSequence < 1 ||
      typeof expected.digest !== 'string' || !HASH.test(expected.digest) ||
      app.productId !== PRODUCT || app.workspaceId !== workspaceId || app.recordType !== 'acknowledgement_v2' ||
      app.protocolVersion !== '2') {
    throw new Error('Google Drive signed acknowledgement metadata failed validation.')
  }
  const validatedExpected = {
    workspaceId,
    acknowledgingDeviceId: expected.acknowledgingDeviceId as string,
    registrationGeneration: expected.registrationGeneration,
    credentialBindingId: expected.credentialBindingId as string,
    credentialFingerprintSha256: expected.credentialFingerprintSha256 as string,
    originDeviceId: expected.originDeviceId as string,
    highestContiguousSequence: expected.highestContiguousSequence,
    digest: expected.digest as string
  }
  const fileId = metadataMatches(file, validatedExpected)
  return { fileId, ...validatedExpected }
}
async function findExisting(input: {
  accessToken: string
  acknowledgement: GoogleDriveAccountDeviceAcknowledgementV2
  digest: string
  fetcher: typeof fetch
}): Promise<string[]> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "name = '" + fileName(input.acknowledgement) + "' and 'appDataFolder' in parents and trashed = false")
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  const response = await input.fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'discovery')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 10 || data.nextPageToken !== undefined) {
    throw new Error('Google Drive signed acknowledgement discovery is incomplete.')
  }
  return data.files.map(file => metadataMatches(file as Record<string, unknown>, {
    workspaceId: input.acknowledgement.workspaceId,
    acknowledgingDeviceId: input.acknowledgement.acknowledgingDeviceId,
    registrationGeneration: input.acknowledgement.registrationGeneration,
    credentialBindingId: input.acknowledgement.credentialBindingId,
    credentialFingerprintSha256: input.acknowledgement.credentialFingerprintSha256,
    originDeviceId: input.acknowledgement.originDeviceId,
    highestContiguousSequence: input.acknowledgement.highestContiguousSequence,
    digest: input.digest
  }))
}
async function verifyFile(input: {
  accessToken: string
  fileId: string
  acknowledgement: GoogleDriveAccountDeviceAcknowledgementV2
  digest: string
  fetcher: typeof fetch
}): Promise<void> {
  const url = new URL(API + '/files/' + encodeURIComponent(input.fileId))
  url.searchParams.set('alt', 'media')
  const response = await input.fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'download')
  const item = validate(await readJson<unknown>(response))
  if (item.workspaceId !== input.acknowledgement.workspaceId ||
      item.acknowledgingDeviceId !== input.acknowledgement.acknowledgingDeviceId ||
      item.registrationGeneration !== input.acknowledgement.registrationGeneration ||
      item.credentialBindingId !== input.acknowledgement.credentialBindingId ||
      item.credentialFingerprintSha256 !== input.acknowledgement.credentialFingerprintSha256 ||
      item.originDeviceId !== input.acknowledgement.originDeviceId ||
      item.highestContiguousSequence !== input.acknowledgement.highestContiguousSequence ||
      digest(item) !== input.digest) {
    throw new Error('Downloaded Google Drive signed acknowledgement failed its identity or integrity check.')
  }
}

/** Publishes one immutable v2 signed acknowledgement and verifies the uploaded body. */
export async function publishGoogleDriveAccountDeviceAcknowledgementV2(input: {
  accessToken: string
  acknowledgement: GoogleDriveAccountDeviceAcknowledgementV2
  fetcher?: typeof fetch
}): Promise<{ fileId: string; digest: string }> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const item = validate(input.acknowledgement)
  const contentDigest = digest(item)
  const existing = await findExisting({ accessToken: input.accessToken, acknowledgement: item, digest: contentDigest, fetcher })
  if (existing.length > 1) throw new Error('Duplicate signed acknowledgement records exist for this device sequence. Verification is paused.')
  if (existing.length === 1) {
    await verifyFile({ accessToken: input.accessToken, fileId: existing[0], acknowledgement: item, digest: contentDigest, fetcher })
    return { fileId: existing[0], digest: contentDigest }
  }
  const boundary = 'bmc_ack_v2_' + contentDigest.slice(0, 24)
  const metadata = {
    name: fileName(item), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT, workspaceId: item.workspaceId, recordType: 'acknowledgement_v2',
      protocolVersion: '2', acknowledgingDeviceId: item.acknowledgingDeviceId,
      registrationGeneration: String(item.registrationGeneration),
      credentialBindingId: item.credentialBindingId,
      credentialFingerprintSha256: item.credentialFingerprintSha256,
      originDeviceId: item.originDeviceId,
      highestContiguousSequence: String(item.highestContiguousSequence),
      digest: contentDigest
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(item), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.byteLength + body.byteLength + tail.byteLength > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0)
    throw new Error('Signed account acknowledgement exceeds the size limit.')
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
    const uploadedId = metadataMatches(await readJson<unknown>(response) as Record<string, unknown>, {
      workspaceId: item.workspaceId, acknowledgingDeviceId: item.acknowledgingDeviceId,
      registrationGeneration: item.registrationGeneration, credentialBindingId: item.credentialBindingId,
      credentialFingerprintSha256: item.credentialFingerprintSha256, originDeviceId: item.originDeviceId,
      highestContiguousSequence: item.highestContiguousSequence, digest: contentDigest
    })
    const confirmed = await findExisting({ accessToken: input.accessToken, acknowledgement: item, digest: contentDigest, fetcher })
    if (confirmed.length !== 1 || confirmed[0] !== uploadedId) {
      throw new Error('Google Drive signed acknowledgement publication is ambiguous. Retry later.')
    }
    await verifyFile({ accessToken: input.accessToken, fileId: uploadedId, acknowledgement: item, digest: contentDigest, fetcher })
    return { fileId: uploadedId, digest: contentDigest }
  } finally {
    multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0)
  }
}

export async function listGoogleDriveAccountDeviceAcknowledgementsV2(input: {
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountAcknowledgementV2Reference[]> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const results: GoogleDriveAccountAcknowledgementV2Reference[] = []
  const seen = new Set<string>()
  let pageToken: string | undefined
  for (let page = 0; page < 100; page += 1) {
    const url = new URL(API + '/files')
    url.searchParams.set('spaces', 'appDataFolder')
    url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" +
      PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId +
      "' } and appProperties has { key='recordType' and value='acknowledgement_v2' }")
    url.searchParams.set('pageSize', '100')
    url.searchParams.set('orderBy', 'name')
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
    await check(response, 'listing')
    const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
    if (!Array.isArray(data.files) || data.files.length > 100 ||
        (data.nextPageToken !== undefined && (typeof data.nextPageToken !== 'string' || data.nextPageToken.length > 4096))) {
      throw new Error('Google Drive signed acknowledgement listing is invalid.')
    }
    for (const file of data.files) {
      const reference = parseReference(file, input.workspaceId)
      const key = reference.acknowledgingDeviceId + ':' + reference.originDeviceId + ':' + reference.highestContiguousSequence
      if (seen.has(key)) throw new Error('Google Drive contains duplicate signed acknowledgement records for one device sequence.')
      seen.add(key)
      results.push(reference)
      if (results.length > 10_000) throw new Error('Google Drive signed acknowledgement history exceeds the safe inspection limit.')
    }
    pageToken = typeof data.nextPageToken === 'string' ? data.nextPageToken : undefined
    if (!pageToken) return results
  }
  throw new Error('Google Drive signed acknowledgement listing exceeds the safe pagination limit.')
}

export async function downloadGoogleDriveAccountDeviceAcknowledgementV2(input: {
  accessToken: string
  reference: GoogleDriveAccountAcknowledgementV2Reference
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceAcknowledgementV2> {
  assertToken(input.accessToken)
  const reference = input.reference
  if (!UUID.test(reference.workspaceId) || !UUID.test(reference.acknowledgingDeviceId) ||
      !UUID.test(reference.originDeviceId) || reference.acknowledgingDeviceId === reference.originDeviceId ||
      !DRIVE_ID.test(reference.fileId) || !Number.isSafeInteger(reference.registrationGeneration) ||
      reference.registrationGeneration < 1 || !UUID.test(reference.credentialBindingId) ||
      !HASH.test(reference.credentialFingerprintSha256) ||
      !Number.isSafeInteger(reference.highestContiguousSequence) || reference.highestContiguousSequence < 1 ||
      !HASH.test(reference.digest)) {
    throw new Error('Google Drive signed acknowledgement reference is invalid.')
  }
  const url = new URL(API + '/files/' + encodeURIComponent(reference.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'download')
  const item = validate(await readJson<unknown>(response))
  if (item.workspaceId !== reference.workspaceId ||
      item.acknowledgingDeviceId !== reference.acknowledgingDeviceId ||
      item.registrationGeneration !== reference.registrationGeneration ||
      item.credentialBindingId !== reference.credentialBindingId ||
      item.credentialFingerprintSha256 !== reference.credentialFingerprintSha256 ||
      item.originDeviceId !== reference.originDeviceId ||
      item.highestContiguousSequence !== reference.highestContiguousSequence ||
      digest(item) !== reference.digest) {
    throw new Error('Downloaded Google Drive signed acknowledgement does not match its immutable reference.')
  }
  return item
}
