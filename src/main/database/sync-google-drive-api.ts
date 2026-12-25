import { createHash, randomBytes } from 'node:crypto'

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'
const PACKAGE_MIME_TYPE = 'application/octet-stream'
const MAX_PACKAGE_BYTES = 4 * 1024 * 1024
const MAX_METADATA_BYTES = 64 * 1024
const MAX_LIST_RESPONSE_BYTES = 1024 * 1024
const MAX_PAGE_SIZE = 100
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]{10,256}$/

export type GoogleDriveSyncPackageType = 'change' | 'ack'

export interface GoogleDriveSyncPackageMetadata {
  id: string
  packageType: GoogleDriveSyncPackageType
  name: string
  size: number
  senderDeviceId: string
  recipientDeviceId: string
  changeId: string
  sequence: number
  contentSha256?: string
  createdTime?: string
}

export interface GoogleDriveSyncPackagePage {
  files: GoogleDriveSyncPackageMetadata[]
  nextPageToken?: string
}

export interface GoogleDriveSyncPackageDescriptor {
  senderDeviceId: string
  recipientDeviceId: string
  changeId: string
  sequence: number
  packageType?: GoogleDriveSyncPackageType
}

function assertAccessToken(value: string): void {
  if (typeof value !== 'string' || value.length < 20 || value.length > 8192 || /[\r\n]/.test(value)) {
    throw new Error('Google Drive access token is invalid.')
  }
}
function assertDriveId(value: string, label: string): void {
  if (typeof value !== 'string' || !DRIVE_ID_PATTERN.test(value)) throw new Error('Google Drive ' + label + ' is invalid.')
}
function assertUuid(value: string, label: string): void {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) throw new Error('Google Drive sync ' + label + ' is invalid.')
}
function assertSequence(value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error('Google Drive sync sequence is invalid.')
}
function authHeaders(accessToken: string): Record<string, string> {
  assertAccessToken(accessToken)
  return { authorization: 'Bearer ' + accessToken }
}
async function readBounded(response: Response, limit: number): Promise<Buffer> {
  const declaredLength = response.headers.get('content-length')
  if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > limit)) {
    throw new Error('Google Drive response exceeds the configured size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty response body.')
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > limit) {
        await reader.cancel()
        throw new Error('Google Drive response exceeds the configured size limit.')
      }
      chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks, total)
  } finally {
    for (const chunk of chunks) chunk.fill(0)
    reader.releaseLock()
  }
}
async function readJson<T>(response: Response, limit = MAX_METADATA_BYTES): Promise<T> {
  const body = await readBounded(response, limit)
  try { return JSON.parse(body.toString('utf8')) as T }
  catch { throw new Error('Google Drive returned invalid JSON metadata.') }
  finally { body.fill(0) }
}
async function assertResponse(response: Response, action: string): Promise<void> {
  if (response.ok) return
  const status = response.status
  try { await response.body?.cancel() } catch { /* ignore response cleanup errors */ }
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.')
  if (status === 403) throw new Error('Google Drive denied access. Check folder permissions and API configuration.')
  if (status === 404) throw new Error('The selected Google Drive folder or synchronization package no longer exists.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable (HTTP ' + status + '). Retry later.')
  throw new Error('Google Drive ' + action + ' failed (HTTP ' + status + ').')
}
function parsePackageMetadata(value: unknown): GoogleDriveSyncPackageMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive package metadata is invalid.')
  const item = value as Record<string, unknown>
  const props = item.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive package properties are missing.')
  const p = props as Record<string, unknown>
  assertDriveId(item.id as string, 'package ID')
  assertUuid(p.senderDeviceId as string, 'sender identity')
  assertUuid(p.recipientDeviceId as string, 'recipient identity')
  assertUuid(p.changeId as string, 'change identity')
  const packageType = p.packageType === undefined ? 'change' : p.packageType
  if ((packageType !== 'change' && packageType !== 'ack') || p.protocolVersion !== '1' || typeof p.sequence !== 'string' || !/^[1-9][0-9]*$/.test(p.sequence)) {
    throw new Error('Google Drive package protocol metadata is invalid.')
  }
  const sequence = Number(p.sequence)
  assertSequence(sequence)
  if (p.contentSha256 !== undefined &&
      (typeof p.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(p.contentSha256))) {
    throw new Error('Google Drive package content digest is invalid.')
  }
  const expectedName = 'bmc-sync-v1-' + p.changeId + (packageType === 'ack' ? '-ack' : '') + '.bmc'
  if (typeof item.name !== 'string' || item.name !== expectedName ||
      item.mimeType !== PACKAGE_MIME_TYPE || !Number.isSafeInteger(Number(item.size)) ||
      Number(item.size) < 1 || Number(item.size) > MAX_PACKAGE_BYTES ||
      (item.createdTime !== undefined && (typeof item.createdTime !== 'string' || !Number.isFinite(Date.parse(item.createdTime))))) {
    throw new Error('Google Drive package metadata failed validation.')
  }
  return {
    id: item.id as string,
    packageType,
    name: item.name,
    size: Number(item.size),
    senderDeviceId: p.senderDeviceId as string,
    recipientDeviceId: p.recipientDeviceId as string,
    changeId: p.changeId as string,
    sequence,
    ...(typeof p.contentSha256 === 'string' ? { contentSha256: p.contentSha256 } : {}),
    ...(typeof item.createdTime === 'string' ? { createdTime: item.createdTime } : {})
  }
}

function validateNormalizedPackageMetadata(value: GoogleDriveSyncPackageMetadata): GoogleDriveSyncPackageMetadata {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Google Drive package metadata is invalid.')
  }
  assertDriveId(value.id, 'package ID')
  assertUuid(value.senderDeviceId, 'sender identity')
  assertUuid(value.recipientDeviceId, 'recipient identity')
  assertUuid(value.changeId, 'change identity')
  const packageType = value.packageType ?? 'change'
  if (packageType !== 'change' && packageType !== 'ack') {
    throw new Error('Google Drive package protocol metadata is invalid.')
  }
  assertSequence(value.sequence)
  if (value.contentSha256 !== undefined &&
      (typeof value.contentSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.contentSha256))) {
    throw new Error('Google Drive package content digest is invalid.')
  }
  const expectedName = 'bmc-sync-v1-' + value.changeId +
    (packageType === 'ack' ? '-ack' : '') + '.bmc'
  if (value.name !== expectedName || !Number.isSafeInteger(value.size) ||
      value.size < 1 || value.size > MAX_PACKAGE_BYTES ||
      (value.createdTime !== undefined &&
        (typeof value.createdTime !== 'string' || !Number.isFinite(Date.parse(value.createdTime))))) {
    throw new Error('Google Drive package metadata failed validation.')
  }
  return { ...value, packageType }
}

export interface GoogleDriveSyncFolder {
  id: string
  name: string
}

/** Confirms that the user-selected Drive item is an accessible, non-trashed folder. */
export async function verifyGoogleDriveSyncFolder(input: {
  accessToken: string
  folderId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveSyncFolder> {
  assertDriveId(input.folderId, 'folder ID')
  const url = new URL(DRIVE_API + '/files/' + encodeURIComponent(input.folderId))
  url.searchParams.set('fields', 'id,name,mimeType,trashed')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: authHeaders(input.accessToken),
    signal: AbortSignal.timeout(15_000)
  })
  await assertResponse(response, 'folder verification')
  const value = await readJson<unknown>(response)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Google Drive folder metadata is invalid.')
  }
  const folder = value as Record<string, unknown>
  if (folder.id !== input.folderId || folder.mimeType !== 'application/vnd.google-apps.folder' ||
      folder.trashed !== false || typeof folder.name !== 'string' || !folder.name.trim() || folder.name.length > 255) {
    throw new Error('Choose an existing, accessible Google Drive folder that is not in the trash.')
  }
  return { id: input.folderId, name: folder.name }
}

/** Lists only encrypted package files addressed to this exact local device in the selected folder. */
export async function listGoogleDriveSyncPackages(input: {
  accessToken: string
  folderId: string
  recipientDeviceId: string
  senderDeviceId?: string
  pageToken?: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveSyncPackagePage> {
  assertDriveId(input.folderId, 'folder ID')
  assertUuid(input.recipientDeviceId, 'recipient identity')
  if (input.senderDeviceId !== undefined) assertUuid(input.senderDeviceId, 'sender identity')
  if (input.pageToken !== undefined && (input.pageToken.length > 4096 || /[\r\n]/.test(input.pageToken))) {
    throw new Error('Google Drive page token is invalid.')
  }
  const q = "'" + input.folderId + "' in parents and trashed = false and appProperties has { key='recipientDeviceId' and value='" + input.recipientDeviceId + "' }" +
    (input.senderDeviceId ? " and appProperties has { key='senderDeviceId' and value='" + input.senderDeviceId + "' }" : "")
  const url = new URL(DRIVE_API + '/files')
  url.searchParams.set('q', q)
  url.searchParams.set('pageSize', String(MAX_PAGE_SIZE))
  url.searchParams.set('orderBy', 'createdTime')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,appProperties,createdTime)')
  if (input.pageToken) url.searchParams.set('pageToken', input.pageToken)
  const response = await (input.fetcher ?? fetch)(url, {
    headers: authHeaders(input.accessToken),
    signal: AbortSignal.timeout(20_000)
  })
  await assertResponse(response, 'package listing')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response, MAX_LIST_RESPONSE_BYTES)
  if (!Array.isArray(data.files) || data.files.length > MAX_PAGE_SIZE ||
      (data.nextPageToken !== undefined && (typeof data.nextPageToken !== 'string' || data.nextPageToken.length > 4096))) {
    throw new Error('Google Drive package listing has an invalid shape.')
  }
  const files = data.files.map(parsePackageMetadata)
  if (files.some((file) => file.recipientDeviceId !== input.recipientDeviceId)) {
    throw new Error('Google Drive returned a package addressed to a different device.')
  }
  return { files, ...(typeof data.nextPageToken === 'string' ? { nextPageToken: data.nextPageToken } : {}) }
}

/** Finds a prior upload for the exact change so a retry after a lost response is idempotent. */
async function findExistingGoogleDriveSyncPackage(input: {
  accessToken: string
  folderId: string
  descriptor: GoogleDriveSyncPackageDescriptor
  encryptedPackage: Uint8Array
  fetcher: typeof fetch
}): Promise<GoogleDriveSyncPackageMetadata | null> {
  const url = new URL(DRIVE_API + '/files')
  const packageType = input.descriptor.packageType ?? 'change'
  const q = "'" + input.folderId + "' in parents and trashed = false" +
    " and appProperties has { key='changeId' and value='" + input.descriptor.changeId + "' }" +
    " and appProperties has { key='senderDeviceId' and value='" + input.descriptor.senderDeviceId + "' }" +
    " and appProperties has { key='recipientDeviceId' and value='" + input.descriptor.recipientDeviceId + "' }"
  url.searchParams.set('q', q)
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,appProperties,createdTime)')
  const response = await input.fetcher(url, {
    headers: authHeaders(input.accessToken),
    signal: AbortSignal.timeout(20_000)
  })
  await assertResponse(response, 'duplicate package lookup')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response, MAX_LIST_RESPONSE_BYTES)
  if (!Array.isArray(data.files) || data.files.length > 10 || data.nextPageToken !== undefined) {
    throw new Error('Google Drive duplicate lookup returned an ambiguous result set.')
  }
  const matches = data.files.map(parsePackageMetadata)
    .filter((file) => file.packageType === packageType)
  if (matches.length > 1) {
    throw new Error('Multiple Google Drive files exist for the same synchronization package; manual review is required.')
  }
  if (matches.length === 0) return null
  const existing = matches[0]
  if (existing.packageType !== (input.descriptor.packageType ?? 'change') ||
      existing.senderDeviceId !== input.descriptor.senderDeviceId ||
      existing.recipientDeviceId !== input.descriptor.recipientDeviceId ||
      existing.changeId !== input.descriptor.changeId ||
      existing.sequence !== input.descriptor.sequence ||
      existing.contentSha256 !== createHash('sha256').update(input.encryptedPackage).digest('hex')) {
    throw new Error('An existing Google Drive package conflicts with this synchronization change.')
  }
  return existing
}

/** Uploads one bounded encrypted package. A deterministic package name supports duplicate lookup after retries. */
export async function uploadGoogleDriveSyncPackage(input: {
  accessToken: string
  folderId: string
  descriptor: GoogleDriveSyncPackageDescriptor
  encryptedPackage: Uint8Array
  fetcher?: typeof fetch
}): Promise<GoogleDriveSyncPackageMetadata> {
  assertDriveId(input.folderId, 'folder ID')
  assertUuid(input.descriptor.senderDeviceId, 'sender identity')
  assertUuid(input.descriptor.recipientDeviceId, 'recipient identity')
  assertUuid(input.descriptor.changeId, 'change identity')
  assertSequence(input.descriptor.sequence)
  if (!(input.encryptedPackage instanceof Uint8Array) || input.encryptedPackage.byteLength < 1 ||
      input.encryptedPackage.byteLength > MAX_PACKAGE_BYTES) {
    throw new Error('Encrypted Google Drive package size is invalid.')
  }
  const existing = await findExistingGoogleDriveSyncPackage({
    accessToken: input.accessToken,
    folderId: input.folderId,
    descriptor: input.descriptor,
    encryptedPackage: input.encryptedPackage,
    fetcher: input.fetcher ?? fetch
  })
  if (existing) {
    if (existing.size !== input.encryptedPackage.byteLength) {
      throw new Error('An existing Google Drive package has a different size from the retried change.')
    }
    return existing
  }
  const boundary = 'bmc_' + randomBytes(18).toString('hex')
  const packageType = input.descriptor.packageType ?? 'change'
  const name = 'bmc-sync-v1-' + input.descriptor.changeId + (packageType === 'ack' ? '-ack' : '') + '.bmc'
  const contentSha256 = createHash('sha256').update(input.encryptedPackage).digest('hex')
  const metadata = {
    name,
    mimeType: PACKAGE_MIME_TYPE,
    parents: [input.folderId],
    appProperties: {
      protocolVersion: '1',
      packageType,
      senderDeviceId: input.descriptor.senderDeviceId,
      recipientDeviceId: input.descriptor.recipientDeviceId,
      changeId: input.descriptor.changeId,
      sequence: String(input.descriptor.sequence),
      contentSha256
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: ' + PACKAGE_MIME_TYPE + '\r\n\r\n', 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--', 'utf8')
  const body = Buffer.concat([head, Buffer.from(input.encryptedPackage), tail])
  try {
    const url = new URL(DRIVE_UPLOAD_API + '/files')
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('fields', 'id,name,mimeType,size,appProperties,createdTime')
    const response = await (input.fetcher ?? fetch)(url, {
      method: 'POST',
      headers: { ...authHeaders(input.accessToken), 'content-type': 'multipart/related; boundary=' + boundary },
      body,
      signal: AbortSignal.timeout(30_000)
    })
    await assertResponse(response, 'package upload')
    const result = parsePackageMetadata(await readJson<unknown>(response))
    if (result.packageType !== packageType || result.name !== name || result.senderDeviceId !== input.descriptor.senderDeviceId ||
        result.recipientDeviceId !== input.descriptor.recipientDeviceId ||
        result.changeId !== input.descriptor.changeId || result.sequence !== input.descriptor.sequence ||
        result.size !== input.encryptedPackage.byteLength || result.contentSha256 !== contentSha256) {
      throw new Error('Google Drive upload response does not match the submitted encrypted package.')
    }
    return result
  } finally {
    body.fill(0)
    head.fill(0)
    tail.fill(0)
  }
}

/** Removes a package only after its durable protocol counterpart has been recorded. */
export async function deleteGoogleDriveSyncPackage(input: {
  accessToken: string
  file: GoogleDriveSyncPackageMetadata
  expectedRecipientDeviceId: string
  fetcher?: typeof fetch
}): Promise<void> {
  const file = validateNormalizedPackageMetadata(input.file)
  assertUuid(input.expectedRecipientDeviceId, 'recipient identity')
  if (file.recipientDeviceId !== input.expectedRecipientDeviceId) {
    throw new Error('Google Drive package is not addressed to this device.')
  }
  const url = new URL(DRIVE_API + '/files/' + encodeURIComponent(file.id))
  const response = await (input.fetcher ?? fetch)(url, {
    method: 'DELETE',
    headers: authHeaders(input.accessToken),
    signal: AbortSignal.timeout(20_000)
  })
  await assertResponse(response, 'package cleanup')
}

/** Downloads raw bytes only; caller must authenticate/decrypt the package before applying it. */
export async function downloadGoogleDriveSyncPackage(input: {
  accessToken: string
  file: GoogleDriveSyncPackageMetadata
  expectedRecipientDeviceId: string
  fetcher?: typeof fetch
}): Promise<Buffer> {
  const file = validateNormalizedPackageMetadata(input.file)
  assertUuid(input.expectedRecipientDeviceId, 'recipient identity')
  if (file.recipientDeviceId !== input.expectedRecipientDeviceId) {
    throw new Error('Google Drive package is not addressed to this device.')
  }
  const url = new URL(DRIVE_API + '/files/' + encodeURIComponent(file.id))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: authHeaders(input.accessToken),
    signal: AbortSignal.timeout(30_000)
  })
  await assertResponse(response, 'package download')
  const bytes = await readBounded(response, MAX_PACKAGE_BYTES)
  if (bytes.byteLength !== file.size) {
    bytes.fill(0)
    throw new Error('Downloaded Google Drive package size does not match its metadata.')
  }
  if (file.contentSha256 && createHash('sha256').update(bytes).digest('hex') !== file.contentSha256) {
    bytes.fill(0)
    throw new Error('Downloaded Google Drive package content digest does not match its metadata.')
  }
  return bytes
}
