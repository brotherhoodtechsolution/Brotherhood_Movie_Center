import {
  assertValidGoogleDriveAccountOwnerRecord,
  digestGoogleDriveAccountOwnerRecord,
  selectGoogleDriveAccountOwnerRecord,
  type GoogleDriveAccountOwnerCandidate,
  type GoogleDriveAccountOwnerRecord
} from './sync-google-drive-account-owner.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-workspace-owner-v1-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const SHA256 = /^[a-f0-9]{64}$/
const MAX_BYTES = 16 * 1024
const MAX_PAGES = 10
const MAX_RECORDS = 10

export interface GoogleDriveAccountOwnerReference extends GoogleDriveAccountOwnerCandidate {}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const object = value as Record<string, unknown>
    return '{' + Object.keys(object).sort().map(key => JSON.stringify(key) + ':' + canonical(object[key])).join(',') + '}'
  }
  throw new Error('Workspace owner record contains an unsupported value.')
}
function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) {
    throw new Error('Google Drive access token is invalid.')
  }
}
async function readBytes(response: Response): Promise<Buffer> {
  const length = response.headers.get('content-length')
  if (length && (!/^\\d+$/.test(length) || Number(length) > MAX_BYTES)) {
    throw new Error('Google Drive workspace owner response exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty workspace owner response.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) {
        await reader.cancel()
        throw new Error('Google Drive workspace owner response exceeds the size limit.')
      }
      chunks.push(Buffer.from(part.value))
    }
    return Buffer.concat(chunks, size)
  } finally {
    for (const chunk of chunks) chunk.fill(0)
    reader.releaseLock()
  }
}
async function readJson<T>(response: Response): Promise<T> {
  const bytes = await readBytes(response)
  try {
    try { return JSON.parse(bytes.toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid workspace owner JSON.') }
  } finally { bytes.fill(0) }
}
async function check(response: Response, action: string): Promise<void> {
  if (response.ok) return
  const status = response.status
  try { await response.body?.cancel() } catch { /* best effort */ }
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.')
  if (status === 403) throw new Error('Google Drive denied access to the private automatic sync workspace.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry workspace owner ' + action + ' later.')
  throw new Error('Google Drive workspace owner ' + action + ' failed (HTTP ' + status + ').')
}
function fileName(workspaceId: string): string { return PREFIX + workspaceId + '.json' }
function parseReference(value: unknown, workspaceId: string): GoogleDriveAccountOwnerReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive workspace owner metadata is invalid.')
  const file = value as Record<string, unknown>
  const properties = file.appProperties
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) {
    throw new Error('Google Drive workspace owner metadata is missing app properties.')
  }
  const app = properties as Record<string, unknown>
  const recordDigest = app.digest
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) ||
      file.name !== fileName(workspaceId) || file.mimeType !== 'application/json' ||
      app.productId !== PRODUCT || app.protocolVersion !== '1' ||
      app.recordType !== 'workspace-owner' || app.workspaceId !== workspaceId ||
      typeof recordDigest !== 'string' || !SHA256.test(recordDigest) ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive workspace owner metadata failed validation.')
  }
  return { fileId: file.id, record: undefined as unknown as GoogleDriveAccountOwnerRecord, contentSha256: recordDigest }
}
async function listReferences(input: {
  accessToken: string
  workspaceId: string
  fetcher: typeof fetch
}): Promise<Array<{ fileId: string; contentSha256: string }>> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and name = '" + fileName(input.workspaceId) + "'")
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  const results: Array<{ fileId: string; contentSha256: string }> = []
  const seenTokens = new Set<string>()
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    else url.searchParams.delete('pageToken')
    const response = await input.fetcher(url, {
      headers: { authorization: 'Bearer ' + input.accessToken },
      signal: AbortSignal.timeout(15000)
    })
    await check(response, 'discovery')
    const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
    if (!Array.isArray(data.files) || data.files.length > 10) {
      throw new Error('Google Drive workspace owner discovery page is invalid.')
    }
    for (const file of data.files) {
      const reference = parseReference(file, input.workspaceId)
      if (results.some(item => item.fileId === reference.fileId)) {
        throw new Error('Duplicate Google Drive workspace owner references exist. Automatic setup is paused.')
      }
      results.push({ fileId: reference.fileId, contentSha256: reference.contentSha256 })
      if (results.length > MAX_RECORDS) throw new Error('Google Drive returned too many workspace owner records.')
    }
    if (data.nextPageToken === undefined) return results
    if (typeof data.nextPageToken !== 'string' || !data.nextPageToken ||
        data.nextPageToken.length > 2048 || seenTokens.has(data.nextPageToken)) {
      throw new Error('Google Drive workspace owner pagination is invalid.')
    }
    seenTokens.add(data.nextPageToken)
    pageToken = data.nextPageToken
  }
  throw new Error('Google Drive workspace owner discovery exceeded the page limit.')
}
async function downloadCandidate(input: {
  accessToken: string
  fileId: string
  contentSha256: string
  workspaceId: string
  fetcher: typeof fetch
}): Promise<GoogleDriveAccountOwnerReference> {
  const url = new URL(API + '/files/' + encodeURIComponent(input.fileId))
  url.searchParams.set('alt', 'media')
  const response = await input.fetcher(url, {
    headers: { authorization: 'Bearer ' + input.accessToken },
    signal: AbortSignal.timeout(15000)
  })
  await check(response, 'download')
  const record = await readJson<unknown>(response)
  assertValidGoogleDriveAccountOwnerRecord(record)
  if (record.workspaceId !== input.workspaceId ||
      digestGoogleDriveAccountOwnerRecord(record) !== input.contentSha256) {
    throw new Error('Downloaded Google Drive workspace owner record failed identity or integrity verification.')
  }
  return { fileId: input.fileId, record, contentSha256: input.contentSha256 }
}

/** Lists and downloads every owner candidate; conflicting records are never selected. */
export async function discoverGoogleDriveAccountOwner(input: {
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountOwnerReference | null> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const references = await listReferences({ accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher })
  if (references.length === 0) return null
  const candidates: GoogleDriveAccountOwnerReference[] = []
  for (const reference of references) {
    candidates.push(await downloadCandidate({
      accessToken: input.accessToken, workspaceId: input.workspaceId,
      fileId: reference.fileId, contentSha256: reference.contentSha256, fetcher
    }))
  }
  return selectGoogleDriveAccountOwnerRecord(candidates)
}

/** Creates the immutable first-owner record and verifies the exact Drive content. */
export async function publishGoogleDriveAccountOwner(input: {
  accessToken: string
  record: GoogleDriveAccountOwnerRecord
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountOwnerReference> {
  assertToken(input.accessToken)
  assertValidGoogleDriveAccountOwnerRecord(input.record)
  const fetcher = input.fetcher ?? fetch
  const record = input.record
  const contentSha256 = digestGoogleDriveAccountOwnerRecord(record)
  const existing = await discoverGoogleDriveAccountOwner({
    accessToken: input.accessToken, workspaceId: record.workspaceId, fetcher
  })
  if (existing) {
    if (canonical(existing.record) !== canonical(record)) {
      throw new Error('A different Google Drive workspace owner is already registered. Ownership cannot be changed during ordinary setup.')
    }
    return existing
  }
  const boundary = 'bmc_owner_' + contentSha256.slice(0, 24)
  const metadata = {
    name: fileName(record.workspaceId), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT, protocolVersion: '1', recordType: 'workspace-owner',
      workspaceId: record.workspaceId, digest: contentSha256
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(record), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.length + body.length + tail.length > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0)
    throw new Error('Google Drive workspace owner record exceeds the size limit.')
  }
  const multipart = Buffer.concat([head, body, tail])
  try {
    const url = new URL(UPLOAD + '/files')
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('fields', 'id,name,mimeType,appProperties,trashed')
    const response = await fetcher(url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + input.accessToken, 'content-type': 'multipart/related; boundary=' + boundary },
      body: multipart,
      signal: AbortSignal.timeout(20000)
    })
    await check(response, 'publication')
    // The upload response is not an authority for ownership. Google Drive may
    // include expanded metadata in this response, so do not buffer or parse it.
    // The bounded listing + content digest verification below is the source of
    // truth and confirms that the immutable record is actually readable.
    try { await response.body?.cancel() } catch { /* best effort */ }
    const verified = await discoverGoogleDriveAccountOwner({
      accessToken: input.accessToken, workspaceId: record.workspaceId, fetcher
    })
    if (!verified || verified.contentSha256 !== contentSha256 ||
        canonical(verified.record) !== canonical(record)) {
      throw new Error('Google Drive workspace owner publication could not be verified unambiguously.')
    }
    return verified
  } finally {
    multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0)
  }
}
