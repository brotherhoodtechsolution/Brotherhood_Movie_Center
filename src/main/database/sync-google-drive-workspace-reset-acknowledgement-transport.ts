import { createHash } from 'node:crypto'
import type { GoogleDriveWorkspaceResetAcknowledgement } from './sync-google-drive-workspace-reset-acknowledgement.ts'
import type { GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-workspace-reset-ack-v1-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const HASH = /^[a-f0-9]{64}$/
const MAX_BYTES = 16 * 1024
const MAX_PAGES = 100
const MAX_RECORDS = 1000

export interface GoogleDriveWorkspaceResetAcknowledgementReference {
  fileId: string
  workspaceId: string
  resetId: string
  generation: number
  finalSequence: number
  deviceId: string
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
  throw new Error('Workspace reset acknowledgement contains an unsupported value.')
}
function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}
function validate(value: unknown, reset: GoogleDriveWorkspaceResetRecord): GoogleDriveWorkspaceResetAcknowledgement {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Workspace reset acknowledgement is invalid.')
  const row = value as Record<string, unknown>
  if (row.protocolVersion !== 1 || row.workspaceId !== reset.workspaceId ||
      row.resetId !== reset.resetId || row.generation !== reset.generation ||
      !Number.isSafeInteger(row.finalSequence) || Number(row.finalSequence) < 0 ||
      typeof row.deviceId !== 'string' || !UUID.test(row.deviceId) ||
      !reset.requiredDeviceIds.includes(row.deviceId) ||
      typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt)) ||
      typeof row.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(row.signature)) {
    throw new Error('Workspace reset acknowledgement failed transport validation.')
  }
  return row as unknown as GoogleDriveWorkspaceResetAcknowledgement
}
function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) {
    throw new Error('Google Drive access token is invalid.')
  }
}
async function readJson<T>(response: Response): Promise<T> {
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) throw new Error('Google Drive acknowledgement response exceeds the size limit.')
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty acknowledgement response.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) { await reader.cancel(); throw new Error('Google Drive acknowledgement response exceeds the size limit.') }
      chunks.push(Buffer.from(part.value))
    }
    const bytes = Buffer.concat(chunks, size)
    try { return JSON.parse(bytes.toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid acknowledgement JSON.') }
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
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked.')
  if (status === 403) throw new Error('Google Drive denied access to workspace reset acknowledgements.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable; retry acknowledgement ' + action + ' later.')
  throw new Error('Google Drive acknowledgement ' + action + ' failed (HTTP ' + status + ').')
}
function fileName(row: Pick<GoogleDriveWorkspaceResetAcknowledgement, 'resetId' | 'deviceId'>): string {
  return PREFIX + row.resetId + '-' + row.deviceId + '.json'
}
function parseReference(value: unknown, reset: GoogleDriveWorkspaceResetRecord): GoogleDriveWorkspaceResetAcknowledgementReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive acknowledgement metadata is invalid.')
  const file = value as Record<string, unknown>
  const app = file.appProperties
  if (!app || typeof app !== 'object' || Array.isArray(app)) throw new Error('Google Drive acknowledgement metadata is missing app properties.')
  const props = app as Record<string, unknown>
  const generation = Number(props.generation)
  const finalSequence = Number(props.finalSequence)
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) || file.mimeType !== 'application/json' ||
      props.productId !== PRODUCT || props.recordType !== 'workspace-reset-ack' ||
      props.workspaceId !== reset.workspaceId || props.resetId !== reset.resetId ||
      !/^\d{1,10}$/.test(String(props.generation)) || generation !== reset.generation ||
      !/^\d{1,16}$/.test(String(props.finalSequence)) || !Number.isSafeInteger(finalSequence) || finalSequence < 0 ||
      typeof props.deviceId !== 'string' || !reset.requiredDeviceIds.includes(props.deviceId) ||
      file.name !== PREFIX + reset.resetId + '-' + props.deviceId + '.json' ||
      typeof props.digest !== 'string' || !HASH.test(props.digest) ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive acknowledgement metadata failed validation.')
  }
  return { fileId: file.id, workspaceId: reset.workspaceId, resetId: reset.resetId,
    generation, finalSequence, deviceId: props.deviceId, digest: props.digest }
}
async function find(
  reset: GoogleDriveWorkspaceResetRecord,
  deviceId: string,
  token: string,
  fetcher: typeof fetch
): Promise<GoogleDriveWorkspaceResetAcknowledgementReference[]> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "name = '" + fileName({ resetId: reset.resetId, deviceId }) +
    "' and 'appDataFolder' in parents and trashed = false")
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  const response = await fetcher(url, { headers: { authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(15000) })
  await check(response, 'discovery')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 10 || data.nextPageToken !== undefined) {
    throw new Error('Google Drive acknowledgement discovery is incomplete.')
  }
  return data.files.map(file => parseReference(file, reset))
}
export async function downloadGoogleDriveWorkspaceResetAcknowledgement(input: {
  accessToken: string
  reset: GoogleDriveWorkspaceResetRecord
  reference: GoogleDriveWorkspaceResetAcknowledgementReference
  fetcher?: typeof fetch
}): Promise<GoogleDriveWorkspaceResetAcknowledgement> {
  assertToken(input.accessToken)
  const ref = input.reference
  if (!UUID.test(ref.workspaceId) || !UUID.test(ref.resetId) || !UUID.test(ref.deviceId) ||
      !input.reset.requiredDeviceIds.includes(ref.deviceId) ||
      ref.workspaceId !== input.reset.workspaceId || ref.resetId !== input.reset.resetId ||
      !Number.isSafeInteger(ref.generation) || ref.generation !== input.reset.generation ||
      !Number.isSafeInteger(ref.finalSequence) || ref.finalSequence < 0 ||
      !DRIVE_ID.test(ref.fileId) || !HASH.test(ref.digest)) throw new Error('Google Drive acknowledgement reference is invalid.')
  const url = new URL(API + '/files/' + encodeURIComponent(ref.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000)
  })
  await check(response, 'download')
  const acknowledgement = validate(await readJson<unknown>(response), input.reset)
  if (acknowledgement.deviceId !== ref.deviceId || acknowledgement.finalSequence !== ref.finalSequence || digest(acknowledgement) !== ref.digest) {
    throw new Error('Downloaded acknowledgement does not match its listing reference or digest.')
  }
  return acknowledgement
}
export async function publishGoogleDriveWorkspaceResetAcknowledgement(input: {
  accessToken: string
  reset: GoogleDriveWorkspaceResetRecord
  acknowledgement: GoogleDriveWorkspaceResetAcknowledgement
  fetcher?: typeof fetch
}): Promise<GoogleDriveWorkspaceResetAcknowledgementReference> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const acknowledgement = validate(input.acknowledgement, input.reset)
  const recordDigest = digest(acknowledgement)
  const existing = await find(input.reset, acknowledgement.deviceId, input.accessToken, fetcher)
  if (existing.length > 1) throw new Error('Duplicate workspace reset acknowledgement identities exist. Reset is paused.')
  if (existing[0]) {
    if (existing[0].digest !== recordDigest) throw new Error('A different acknowledgement already exists for this device and reset.')
    await downloadGoogleDriveWorkspaceResetAcknowledgement({
      accessToken: input.accessToken, reset: input.reset, reference: existing[0], fetcher
    })
    return existing[0]
  }
  const boundary = 'bmc_reset_ack_' + input.reset.resetId.replace(/-/g, '') + '_' + acknowledgement.deviceId.replace(/-/g, '')
  const metadata = {
    name: fileName(acknowledgement), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: { productId: PRODUCT, recordType: 'workspace-reset-ack', workspaceId: input.reset.workspaceId,
      resetId: input.reset.resetId, generation: String(input.reset.generation), finalSequence: String(acknowledgement.finalSequence), deviceId: acknowledgement.deviceId, digest: recordDigest }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(acknowledgement), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.byteLength + body.byteLength + tail.byteLength > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0)
    throw new Error('Workspace reset acknowledgement exceeds the size limit.')
  }
  const multipart = Buffer.concat([head, body, tail])
  try {
    const url = new URL(UPLOAD + '/files')
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('fields', 'id,name,mimeType,appProperties,trashed')
    const response = await fetcher(url, {
      method: 'POST', headers: { authorization: 'Bearer ' + input.accessToken,
        'content-type': 'multipart/related; boundary=' + boundary },
      body: multipart, signal: AbortSignal.timeout(20000)
    })
    await check(response, 'upload')
    const uploaded = parseReference(await readJson<unknown>(response), input.reset)
    if (uploaded.deviceId !== acknowledgement.deviceId || uploaded.finalSequence !== acknowledgement.finalSequence || uploaded.digest !== recordDigest) {
      throw new Error('Drive upload response does not match the acknowledgement.')
    }
    const confirmed = await find(input.reset, acknowledgement.deviceId, input.accessToken, fetcher)
    if (confirmed.length !== 1 || confirmed[0]?.digest !== recordDigest) throw new Error('Acknowledgement publication is ambiguous. Retry later.')
    await downloadGoogleDriveWorkspaceResetAcknowledgement({
      accessToken: input.accessToken, reset: input.reset, reference: confirmed[0], fetcher
    })
    return confirmed[0]
  } finally {
    multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0)
  }
}
export async function listGoogleDriveWorkspaceResetAcknowledgements(input: {
  accessToken: string
  reset: GoogleDriveWorkspaceResetRecord
  fetcher?: typeof fetch
}): Promise<GoogleDriveWorkspaceResetAcknowledgementReference[]> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const results = new Map<string, GoogleDriveWorkspaceResetAcknowledgementReference>()
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(API + '/files')
    url.searchParams.set('spaces', 'appDataFolder')
    url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" +
      PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.reset.workspaceId +
      "' } and appProperties has { key='resetId' and value='" + input.reset.resetId +
      "' } and appProperties has { key='recordType' and value='workspace-reset-ack' }")
    url.searchParams.set('pageSize', '100')
    url.searchParams.set('orderBy', 'name')
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken },
      signal: AbortSignal.timeout(15000) })
    await check(response, 'listing')
    const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
    if (!Array.isArray(data.files) || data.files.length > 100) throw new Error('Google Drive acknowledgement listing is invalid or oversized.')
    for (const file of data.files) {
      const ref = parseReference(file, input.reset)
      const prior = results.get(ref.deviceId)
      if (prior && (prior.digest !== ref.digest || prior.fileId !== ref.fileId)) {
        throw new Error('Conflicting duplicate workspace reset acknowledgements exist. Reset is paused.')
      }
      results.set(ref.deviceId, ref)
      if (results.size > MAX_RECORDS) throw new Error('Workspace reset acknowledgement count exceeds the safe limit.')
    }
    if (data.nextPageToken !== undefined && (typeof data.nextPageToken !== 'string' || !data.nextPageToken || data.nextPageToken.length > 4096 || /[\r\n]/.test(data.nextPageToken))) {
      throw new Error('Google Drive returned an invalid workspace reset pagination token.')
    }
    pageToken = data.nextPageToken as string | undefined
    if (!pageToken) return [...results.values()].sort((a, b) => a.deviceId.localeCompare(b.deviceId))
    if (page === MAX_PAGES - 1) throw new Error('Google Drive acknowledgement listing exceeds the safe pagination limit.')
  }
  throw new Error('Google Drive acknowledgement listing could not be completed.')
}
