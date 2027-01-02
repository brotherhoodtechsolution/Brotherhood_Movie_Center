import { createHash } from 'node:crypto'
import type { GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-workspace-reset-v1-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const HASH = /^[a-f0-9]{64}$/
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const MAX_BYTES = 32 * 1024
const MAX_PAGES = 100
const MAX_RECORDS = 10000

export interface GoogleDriveWorkspaceResetReference {
  fileId: string
  workspaceId: string
  resetId: string
  generation: number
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
  throw new Error('Workspace reset record contains an unsupported value.')
}
function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}
function validateRecord(value: unknown, workspaceId?: string): GoogleDriveWorkspaceResetRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Workspace reset record is invalid.')
  const row = value as Record<string, unknown>
  if (row.protocolVersion !== 1 ||
      typeof row.workspaceId !== 'string' || !UUID.test(row.workspaceId) ||
      (workspaceId !== undefined && row.workspaceId !== workspaceId) ||
      typeof row.resetId !== 'string' || !UUID.test(row.resetId) ||
      !Number.isSafeInteger(row.generation) || Number(row.generation) < 1 ||
      !Number.isSafeInteger(row.previousGeneration) || Number(row.previousGeneration) !== Number(row.generation) - 1 ||
      typeof row.registryDigest !== 'string' || !HASH.test(row.registryDigest) ||
      typeof row.initiatorDeviceId !== 'string' || !UUID.test(row.initiatorDeviceId) ||
      !Array.isArray(row.requiredDeviceIds) || row.requiredDeviceIds.length < 1 ||
      row.requiredDeviceIds.length > 1000 ||
      row.requiredDeviceIds.some(id => typeof id !== 'string' || !UUID.test(id)) ||
      new Set(row.requiredDeviceIds).size !== row.requiredDeviceIds.length ||
      !row.requiredDeviceIds.includes(row.initiatorDeviceId) ||
      typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt)) ||
      typeof row.signature !== 'string' || !SIGNATURE.test(row.signature)) {
    throw new Error('Workspace reset record failed transport validation.')
  }
  return row as unknown as GoogleDriveWorkspaceResetRecord
}
function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) {
    throw new Error('Google Drive access token is invalid.')
  }
}
async function readJson<T>(response: Response): Promise<T> {
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) {
    throw new Error('Google Drive workspace reset response exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty workspace reset response.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) {
        await reader.cancel()
        throw new Error('Google Drive workspace reset response exceeds the size limit.')
      }
      chunks.push(Buffer.from(part.value))
    }
    const bytes = Buffer.concat(chunks, size)
    try { return JSON.parse(bytes.toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid workspace reset JSON.') }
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
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry workspace reset ' + action + ' later.')
  throw new Error('Google Drive workspace reset ' + action + ' failed (HTTP ' + status + ').')
}
function fileName(record: Pick<GoogleDriveWorkspaceResetRecord, 'resetId'>): string {
  return PREFIX + record.resetId + '.json'
}
function parseReference(value: unknown, workspaceId: string): GoogleDriveWorkspaceResetReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive workspace reset metadata is invalid.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive workspace reset metadata is missing app properties.')
  const app = props as Record<string, unknown>
  const generation = Number(app.generation)
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) ||
      file.mimeType !== 'application/json' ||
      typeof app.resetId !== 'string' || !UUID.test(app.resetId) ||
      !/^\d{1,10}$/.test(String(app.generation)) || !Number.isSafeInteger(generation) || generation < 1 ||
      file.name !== PREFIX + app.resetId + '.json' ||
      app.productId !== PRODUCT || app.workspaceId !== workspaceId ||
      app.recordType !== 'workspace-reset' ||
      typeof app.digest !== 'string' || !HASH.test(app.digest) ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive workspace reset metadata failed validation.')
  }
  return { fileId: file.id, workspaceId, resetId: app.resetId, generation, digest: app.digest }
}
function selectReference(references: readonly GoogleDriveWorkspaceResetReference[]): GoogleDriveWorkspaceResetReference | null {
  if (references.length === 0) return null
  const first = references[0]
  if (!first) return null
  if (references.some(item => item.workspaceId !== first.workspaceId ||
      item.resetId !== first.resetId || item.generation !== first.generation || item.digest !== first.digest)) {
    throw new Error('Conflicting duplicate workspace reset identities exist. Automatic sync is paused for recovery; no cloud records were changed.')
  }
  return [...references].sort((a, b) => a.fileId.localeCompare(b.fileId))[0] ?? null
}
async function findByResetId(
  workspaceId: string, resetId: string, accessToken: string, fetcher: typeof fetch
): Promise<GoogleDriveWorkspaceResetReference[]> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "name = '" + PREFIX + resetId + ".json' and 'appDataFolder' in parents and trashed = false")
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  const response = await fetcher(url, { headers: { authorization: 'Bearer ' + accessToken }, signal: AbortSignal.timeout(15000) })
  await check(response, 'discovery')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 10 || data.nextPageToken !== undefined) {
    throw new Error('Google Drive workspace reset discovery is incomplete.')
  }
  return data.files.map(file => parseReference(file, workspaceId))
}
export async function downloadGoogleDriveWorkspaceResetRecord(input: {
  accessToken: string
  reference: GoogleDriveWorkspaceResetReference
  fetcher?: typeof fetch
}): Promise<GoogleDriveWorkspaceResetRecord> {
  assertToken(input.accessToken)
  const ref = input.reference
  if (!UUID.test(ref.workspaceId) || !UUID.test(ref.resetId) ||
      !Number.isSafeInteger(ref.generation) || ref.generation < 1 ||
      !DRIVE_ID.test(ref.fileId) || !HASH.test(ref.digest)) {
    throw new Error('Google Drive workspace reset reference is invalid.')
  }
  const url = new URL(API + '/files/' + encodeURIComponent(ref.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000)
  })
  await check(response, 'download')
  const record = validateRecord(await readJson<unknown>(response), ref.workspaceId)
  if (record.resetId !== ref.resetId || record.generation !== ref.generation || digest(record) !== ref.digest) {
    throw new Error('Downloaded workspace reset record does not match its listing reference or digest.')
  }
  return record
}
export async function publishGoogleDriveWorkspaceResetRecord(input: {
  accessToken: string
  record: GoogleDriveWorkspaceResetRecord
  fetcher?: typeof fetch
}): Promise<GoogleDriveWorkspaceResetReference> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const record = validateRecord(input.record)
  const recordDigest = digest(record)
  const existing = selectReference(await findByResetId(record.workspaceId, record.resetId, input.accessToken, fetcher))
  if (existing) {
    if (existing.digest !== recordDigest) throw new Error('A different workspace reset record already uses this reset identity.')
    await downloadGoogleDriveWorkspaceResetRecord({ accessToken: input.accessToken, reference: existing, fetcher })
    return existing
  }
  const boundary = 'bmc_workspace_reset_' + record.resetId.replace(/-/g, '')
  const metadata = {
    name: fileName(record), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT, workspaceId: record.workspaceId, recordType: 'workspace-reset',
      resetId: record.resetId, generation: String(record.generation), digest: recordDigest
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(record), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.byteLength + body.byteLength + tail.byteLength > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0)
    throw new Error('Workspace reset record exceeds the size limit.')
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
    const uploaded = parseReference(await readJson<unknown>(response), record.workspaceId)
    if (uploaded.resetId !== record.resetId || uploaded.generation !== record.generation ||
        uploaded.digest !== recordDigest) throw new Error('Drive upload response does not match the published workspace reset record.')
    const confirmed = selectReference(await findByResetId(record.workspaceId, record.resetId, input.accessToken, fetcher))
    if (!confirmed || confirmed.digest !== recordDigest) throw new Error('Workspace reset publication is ambiguous. Retry later.')
    await downloadGoogleDriveWorkspaceResetRecord({ accessToken: input.accessToken, reference: confirmed, fetcher })
    return confirmed
  } finally {
    multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0)
  }
}
export async function listGoogleDriveWorkspaceResetRecords(input: {
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveWorkspaceResetReference[]> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const results = new Map<string, GoogleDriveWorkspaceResetReference>()
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(API + '/files')
    url.searchParams.set('spaces', 'appDataFolder')
    url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" +
      PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId +
      "' } and appProperties has { key='recordType' and value='workspace-reset' }")
    url.searchParams.set('pageSize', '100')
    url.searchParams.set('orderBy', 'name')
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await fetcher(url, {
      headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000)
    })
    await check(response, 'listing')
    const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
    if (!Array.isArray(data.files) || data.files.length > 100) throw new Error('Google Drive workspace reset listing is invalid or oversized.')
    for (const file of data.files) {
      const ref = parseReference(file, input.workspaceId)
      const prior = results.get(ref.resetId)
      if (prior) {
        const selected = selectReference([prior, ref])
        if (selected?.fileId === ref.fileId) results.set(ref.resetId, ref)
      } else {
        results.set(ref.resetId, ref)
      }
      if (results.size > MAX_RECORDS) throw new Error('Workspace reset record count exceeds the safe limit.')
    }
    if (data.nextPageToken !== undefined && (typeof data.nextPageToken !== 'string' || !data.nextPageToken || data.nextPageToken.length > 4096 || /[\r\n]/.test(data.nextPageToken))) {
      throw new Error('Google Drive returned an invalid workspace reset pagination token.')
    }
    pageToken = data.nextPageToken as string | undefined
    if (!pageToken) return [...results.values()].sort((a, b) => a.generation - b.generation)
    if (page === MAX_PAGES - 1) throw new Error('Google Drive workspace reset listing exceeds the safe pagination limit.')
  }
  throw new Error('Google Drive workspace reset listing could not be completed.')
}
