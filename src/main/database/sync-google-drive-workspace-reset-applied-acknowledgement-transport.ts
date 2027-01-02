import { createHash } from 'node:crypto'
import {
  assertValidGoogleDriveWorkspaceResetAppliedAcknowledgement,
  type GoogleDriveWorkspaceResetAppliedAcknowledgement
} from './sync-google-drive-workspace-reset-applied-acknowledgement.ts'
import type { GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-workspace-reset-applied-v1-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const HASH = /^[a-f0-9]{64}$/
const MAX_BYTES = 16 * 1024
const MAX_PAGES = 100
const MAX_RECORDS = 1000

export interface GoogleDriveWorkspaceResetAppliedAcknowledgementReference {
  fileId: string
  workspaceId: string
  resetId: string
  generation: number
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
  throw new Error('Workspace reset applied acknowledgement contains an unsupported value.')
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
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty reset applied acknowledgement response.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) {
        await reader.cancel()
        throw new Error('Google Drive reset applied acknowledgement response exceeds the size limit.')
      }
      chunks.push(Buffer.from(part.value))
    }
    const bytes = Buffer.concat(chunks, size)
    try { return JSON.parse(bytes.toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid reset applied acknowledgement JSON.') }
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
  if (status === 403) throw new Error('Google Drive denied access to reset applied acknowledgements.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable; retry reset applied acknowledgement ' + action + ' later.')
  throw new Error('Google Drive reset applied acknowledgement ' + action + ' failed (HTTP ' + status + ').')
}
function fileName(item: Pick<GoogleDriveWorkspaceResetAppliedAcknowledgement, 'resetId' | 'deviceId'>): string {
  return PREFIX + item.resetId + '-' + item.deviceId + '.json'
}
function parseReference(value: unknown, reset: GoogleDriveWorkspaceResetRecord): GoogleDriveWorkspaceResetAppliedAcknowledgementReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive reset applied acknowledgement metadata is invalid.')
  const file = value as Record<string, unknown>
  const app = file.appProperties
  if (!app || typeof app !== 'object' || Array.isArray(app)) throw new Error('Google Drive reset applied acknowledgement metadata is missing app properties.')
  const props = app as Record<string, unknown>
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) || file.mimeType !== 'application/json' ||
      props.productId !== PRODUCT || props.recordType !== 'workspace-reset-applied-ack' ||
      props.workspaceId !== reset.workspaceId || props.resetId !== reset.resetId ||
      !/^\d{1,10}$/.test(String(props.generation)) || Number(props.generation) !== reset.generation ||
      typeof props.deviceId !== 'string' || !UUID.test(props.deviceId) ||
      !reset.requiredDeviceIds.includes(props.deviceId) ||
      file.name !== fileName({ resetId: reset.resetId, deviceId: props.deviceId }) ||
      typeof props.digest !== 'string' || !HASH.test(props.digest) ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive reset applied acknowledgement metadata failed validation.')
  }
  return {
    fileId: file.id, workspaceId: reset.workspaceId, resetId: reset.resetId,
    generation: reset.generation, deviceId: props.deviceId, digest: props.digest
  }
}

export async function listGoogleDriveWorkspaceResetAppliedAcknowledgements(input: {
  accessToken: string
  reset: GoogleDriveWorkspaceResetRecord
  fetcher?: typeof fetch
}): Promise<GoogleDriveWorkspaceResetAppliedAcknowledgementReference[]> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const results: GoogleDriveWorkspaceResetAppliedAcknowledgementReference[] = []
  const pageTokens = new Set<string>()
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(API + '/files')
    url.searchParams.set('spaces', 'appDataFolder')
    url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" + PRODUCT + "' } and appProperties has { key='recordType' and value='workspace-reset-applied-ack' } and appProperties has { key='workspaceId' and value='" + input.reset.workspaceId + "' } and appProperties has { key='resetId' and value='" + input.reset.resetId + "' }")
    url.searchParams.set('pageSize', '100')
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await fetcher(url, { headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000) })
    await check(response, 'discovery')
    const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
    if (!Array.isArray(data.files) || data.files.length > 100) throw new Error('Google Drive reset applied acknowledgement listing is invalid.')
    for (const file of data.files) results.push(parseReference(file, input.reset))
    if (results.length > MAX_RECORDS) throw new Error('Google Drive reset applied acknowledgement history exceeds its record limit.')
    if (data.nextPageToken === undefined) return results
    if (typeof data.nextPageToken !== 'string' || !data.nextPageToken ||
        data.nextPageToken.length > 4096 || /[\r\n]/.test(data.nextPageToken) ||
        pageTokens.has(data.nextPageToken)) {
      throw new Error('Google Drive reset applied acknowledgement pagination is invalid.')
    }
    pageTokens.add(data.nextPageToken)
    pageToken = data.nextPageToken
  }
  throw new Error('Google Drive reset applied acknowledgement listing exceeded its page limit.')
}

export async function downloadGoogleDriveWorkspaceResetAppliedAcknowledgement(input: {
  accessToken: string
  reset: GoogleDriveWorkspaceResetRecord
  reference: GoogleDriveWorkspaceResetAppliedAcknowledgementReference
  fetcher?: typeof fetch
}): Promise<GoogleDriveWorkspaceResetAppliedAcknowledgement> {
  assertToken(input.accessToken)
  const ref = input.reference
  if (!UUID.test(ref.workspaceId) || !UUID.test(ref.resetId) || !UUID.test(ref.deviceId) ||
      !input.reset.requiredDeviceIds.includes(ref.deviceId) ||
      ref.workspaceId !== input.reset.workspaceId || ref.resetId !== input.reset.resetId ||
      ref.generation !== input.reset.generation || !DRIVE_ID.test(ref.fileId) || !HASH.test(ref.digest)) {
    throw new Error('Google Drive reset applied acknowledgement reference is invalid.')
  }
  const url = new URL(API + '/files/' + encodeURIComponent(ref.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000)
  })
  await check(response, 'download')
  const item = await readJson<unknown>(response)
  assertValidGoogleDriveWorkspaceResetAppliedAcknowledgement(item, input.reset)
  if (item.deviceId !== ref.deviceId || digest(item) !== ref.digest) {
    throw new Error('Downloaded reset applied acknowledgement does not match its listing reference or digest.')
  }
  return item
}

export async function publishGoogleDriveWorkspaceResetAppliedAcknowledgement(input: {
  accessToken: string
  reset: GoogleDriveWorkspaceResetRecord
  acknowledgement: GoogleDriveWorkspaceResetAppliedAcknowledgement
  fetcher?: typeof fetch
}): Promise<GoogleDriveWorkspaceResetAppliedAcknowledgementReference> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  assertValidGoogleDriveWorkspaceResetAppliedAcknowledgement(input.acknowledgement, input.reset)
  const itemDigest = digest(input.acknowledgement)
  const existing = (await listGoogleDriveWorkspaceResetAppliedAcknowledgements({
    accessToken: input.accessToken, reset: input.reset, fetcher
  })).filter(item => item.deviceId === input.acknowledgement.deviceId)
  if (existing.length > 1) throw new Error('Duplicate reset applied acknowledgement identities exist. Reset is paused.')
  if (existing[0]) {
    if (existing[0].digest !== itemDigest) throw new Error('A different reset applied acknowledgement already exists for this device.')
    await downloadGoogleDriveWorkspaceResetAppliedAcknowledgement({
      accessToken: input.accessToken, reset: input.reset, reference: existing[0], fetcher
    })
    return existing[0]
  }
  const boundary = 'bmc_reset_applied_' + input.reset.resetId.replace(/-/g, '') + '_' + input.acknowledgement.deviceId.replace(/-/g, '')
  const metadata = {
    name: fileName(input.acknowledgement), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT, recordType: 'workspace-reset-applied-ack',
      workspaceId: input.reset.workspaceId, resetId: input.reset.resetId,
      generation: String(input.reset.generation), deviceId: input.acknowledgement.deviceId, digest: itemDigest
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(input.acknowledgement), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.length + body.length + tail.length > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0)
    throw new Error('Workspace reset applied acknowledgement exceeds the size limit.')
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
    const uploaded = parseReference(await readJson<unknown>(response), input.reset)
    if (uploaded.deviceId !== input.acknowledgement.deviceId || uploaded.digest !== itemDigest) {
      throw new Error('Drive upload response does not match the signed reset applied acknowledgement.')
    }
    const confirmed = (await listGoogleDriveWorkspaceResetAppliedAcknowledgements({
      accessToken: input.accessToken, reset: input.reset, fetcher
    })).filter(item => item.deviceId === input.acknowledgement.deviceId)
    if (confirmed.length !== 1 || confirmed[0]!.digest !== itemDigest) {
      throw new Error('Google Drive did not confirm the immutable reset applied acknowledgement.')
    }
    await downloadGoogleDriveWorkspaceResetAppliedAcknowledgement({
      accessToken: input.accessToken, reset: input.reset, reference: confirmed[0]!, fetcher
    })
    return confirmed[0]!
  } finally {
    head.fill(0); body.fill(0); tail.fill(0); multipart.fill(0)
  }
}
