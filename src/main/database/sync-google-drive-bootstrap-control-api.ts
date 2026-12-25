import { createHash } from 'node:crypto'
import {
  getSyncBootstrapFinalizationMessageDigest,
  type SyncBootstrapFinalizationMessage
} from './sync-bootstrap-finalization.ts'

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'
const MIME_TYPE = 'application/json'
const MAX_CONTROL_BYTES = 16 * 1024
const MAX_LIST_BYTES = 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const SHA256 = /^[0-9a-f]{64}$/

export interface GoogleDriveBootstrapControlFile {
  id: string
  name: string
  size: number
  snapshotId: string
  sourceDeviceId: string
  recipientDeviceId: string
  messageType: SyncBootstrapFinalizationMessage['messageType']
  messageDigest: string
  contentSha256: string
  createdTime?: string
}

function assertUuid(value: string, label: string): void {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Bootstrap control ' + label + ' is invalid.')
}
function assertDriveId(value: string): void {
  if (typeof value !== 'string' || !DRIVE_ID.test(value)) throw new Error('Google Drive bootstrap control file ID is invalid.')
}
function assertToken(value: string): void {
  if (typeof value !== 'string' || value.length < 20 || value.length > 8192 || /[\r\n]/.test(value)) {
    throw new Error('Google Drive access token is invalid.')
  }
}
function authHeaders(token: string): Record<string, string> {
  assertToken(token)
  return { authorization: 'Bearer ' + token }
}
function expectedName(snapshotId: string, messageType: string, digest: string): string {
  return 'bmc-bootstrap-control-v1-' + snapshotId + '-' + messageType + '-' + digest + '.json'
}
function parseFile(value: unknown): GoogleDriveBootstrapControlFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive bootstrap control metadata is invalid.')
  const item = value as Record<string, unknown>
  const raw = item.appProperties
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Google Drive bootstrap control properties are missing.')
  const p = raw as Record<string, unknown>
  assertDriveId(item.id as string)
  assertUuid(p.snapshotId as string, 'snapshot identity')
  assertUuid(p.sourceDeviceId as string, 'source identity')
  assertUuid(p.recipientDeviceId as string, 'recipient identity')
  const types = ['source_confirmation', 'recipient_acknowledgement', 'source_finalization', 'recipient_final_acknowledgement', 'source_ready_acknowledgement']
  if (p.protocolVersion !== '1' || p.packageType !== 'bootstrap-control' ||
      typeof p.messageType !== 'string' || !types.includes(p.messageType) ||
      typeof p.messageDigest !== 'string' || !SHA256.test(p.messageDigest) ||
      typeof p.contentSha256 !== 'string' || !SHA256.test(p.contentSha256) ||
      item.name !== expectedName(p.snapshotId as string, p.messageType, p.messageDigest) ||
      item.mimeType !== MIME_TYPE || !Number.isSafeInteger(Number(item.size)) ||
      Number(item.size) < 1 || Number(item.size) > MAX_CONTROL_BYTES ||
      (item.createdTime !== undefined && (typeof item.createdTime !== 'string' || !Number.isFinite(Date.parse(item.createdTime))))) {
    throw new Error('Google Drive bootstrap control metadata failed validation.')
  }
  return {
    id: item.id as string,
    name: item.name as string,
    size: Number(item.size),
    snapshotId: p.snapshotId as string,
    sourceDeviceId: p.sourceDeviceId as string,
    recipientDeviceId: p.recipientDeviceId as string,
    messageType: p.messageType as GoogleDriveBootstrapControlFile['messageType'],
    messageDigest: p.messageDigest,
    contentSha256: p.contentSha256,
    ...(typeof item.createdTime === 'string' ? { createdTime: item.createdTime } : {})
  }
}
async function readBounded(response: Response, limit: number): Promise<Buffer> {
  const declared = response.headers.get('content-length')
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    throw new Error('Google Drive bootstrap control response exceeds its size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty bootstrap control response.')
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > limit) {
        await reader.cancel()
        throw new Error('Google Drive bootstrap control response exceeds its size limit.')
      }
      chunks.push(Buffer.from(part.value))
    }
    return Buffer.concat(chunks, total)
  } finally {
    for (const chunk of chunks) chunk.fill(0)
    reader.releaseLock()
  }
}
async function readJson(response: Response, limit = 64 * 1024): Promise<unknown> {
  const bytes = await readBounded(response, limit)
  try { return JSON.parse(bytes.toString('utf8')) as unknown }
  catch { throw new Error('Google Drive returned invalid bootstrap control metadata.') }
  finally { bytes.fill(0) }
}
async function checkResponse(response: Response, action: string): Promise<void> {
  if (response.ok) return
  const status = response.status
  try { await response.body?.cancel() } catch { /* best-effort response cleanup */ }
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.')
  if (status === 403) throw new Error('Google Drive denied access to the bootstrap folder.')
  if (status === 404) throw new Error('The Google Drive bootstrap control message no longer exists.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry the bootstrap confirmation.')
  throw new Error('Google Drive bootstrap control ' + action + ' failed (HTTP ' + status + ').')
}
function validateFolderId(value: string): void {
  if (typeof value !== 'string' || !DRIVE_ID.test(value)) throw new Error('Google Drive folder ID is invalid.')
}
function queryFor(input: {
  folderId: string
  snapshotId?: string
  sourceDeviceId?: string
  recipientDeviceId?: string
  messageType?: string
  messageDigest?: string
}): string {
  const parts = ["'" + input.folderId + "' in parents", 'trashed = false',
    "appProperties has { key='packageType' and value='bootstrap-control' }",
    "appProperties has { key='protocolVersion' and value='1' }"]
  for (const [key, value] of Object.entries({
    snapshotId: input.snapshotId,
    sourceDeviceId: input.sourceDeviceId,
    recipientDeviceId: input.recipientDeviceId,
    messageType: input.messageType,
    messageDigest: input.messageDigest
  })) {
    if (value !== undefined) parts.push("appProperties has { key='" + key + "' and value='" + value + "' }")
  }
  return parts.join(' and ')
}

/** Uploads one small signed control message with deterministic, replay-safe identity. */
export async function uploadGoogleDriveBootstrapControlMessage(input: {
  accessToken: string
  folderId: string
  message: SyncBootstrapFinalizationMessage
  fetcher?: typeof fetch
}): Promise<GoogleDriveBootstrapControlFile> {
  validateFolderId(input.folderId)
  const fetcher = input.fetcher ?? fetch
  const messageDigest = getSyncBootstrapFinalizationMessageDigest(input.message)
  const bytes = Buffer.from(JSON.stringify(input.message), 'utf8')
  const contentSha256 = createHash('sha256').update(bytes).digest('hex')
  try {
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_CONTROL_BYTES) {
      throw new Error('Bootstrap control message exceeds its size limit.')
    }
    const listUrl = new URL(DRIVE_API + '/files')
    listUrl.searchParams.set('q', queryFor({
      folderId: input.folderId,
      snapshotId: input.message.snapshotId,
      sourceDeviceId: input.message.sourceDeviceId,
      recipientDeviceId: input.message.recipientDeviceId,
      messageType: input.message.messageType,
      messageDigest
    }))
    listUrl.searchParams.set('pageSize', '10')
    listUrl.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,appProperties,createdTime)')
    const findExisting = async (): Promise<GoogleDriveBootstrapControlFile | null> => {
      const existingResponse = await fetcher(listUrl, {
        headers: authHeaders(input.accessToken), signal: AbortSignal.timeout(20_000)
      })
      await checkResponse(existingResponse, 'duplicate lookup')
      const existingData = await readJson(existingResponse, MAX_LIST_BYTES) as { files?: unknown; nextPageToken?: unknown }
      if (!Array.isArray(existingData.files) || existingData.files.length > 10 || existingData.nextPageToken !== undefined) {
        throw new Error('Google Drive bootstrap control duplicate lookup is ambiguous.')
      }
      const existing = existingData.files.map(parseFile)
      if (existing.length > 1) throw new Error('Duplicate bootstrap control messages require manual review.')
      if (existing.length === 0) return null
      const file = existing[0]
      if (file.messageDigest !== messageDigest || file.contentSha256 !== contentSha256 || file.size !== bytes.length) {
        throw new Error('An existing Google Drive bootstrap control message conflicts with this message.')
      }
      return file
    }
    const existing = await findExisting()
    if (existing) return existing

    const metadata = {
      name: expectedName(input.message.snapshotId, input.message.messageType, messageDigest),
      mimeType: MIME_TYPE,
      parents: [input.folderId],
      appProperties: {
        protocolVersion: '1',
        packageType: 'bootstrap-control',
        snapshotId: input.message.snapshotId,
        sourceDeviceId: input.message.sourceDeviceId,
        recipientDeviceId: input.message.recipientDeviceId,
        messageType: input.message.messageType,
        messageDigest,
        contentSha256
      }
    }
    const boundary = 'bmc-control-' + messageDigest
    const body = Buffer.concat([
      Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n', 'utf8'),
      bytes,
      Buffer.from('\r\n--' + boundary + '--', 'utf8')
    ])
    try {
      const url = new URL(DRIVE_UPLOAD_API + '/files')
      url.searchParams.set('uploadType', 'multipart')
      url.searchParams.set('fields', 'id,name,mimeType,size,appProperties,createdTime')
      let response: Response
      try {
        response = await fetcher(url, {
          method: 'POST',
          headers: {
            ...authHeaders(input.accessToken),
            'content-type': 'multipart/related; boundary=' + boundary,
            'content-length': String(body.length)
          },
          body,
          signal: AbortSignal.timeout(20_000)
        })
      } catch (uploadError) {
        // Drive may have committed the object even when the client never receives
        // the response. Resolve the deterministic identity before considering retry.
        try {
          const recovered = await findExisting()
          if (recovered) return recovered
        } catch (lookupError) {
          if (lookupError instanceof Error &&
              (lookupError.message.includes('conflicts with this message') ||
               lookupError.message.includes('Duplicate bootstrap control messages') ||
               lookupError.message.includes('ambiguous'))) {
            throw lookupError
          }
        }
        throw uploadError
      }
      await checkResponse(response, 'upload')
      const file = parseFile(await readJson(response))
      if (file.snapshotId !== input.message.snapshotId ||
          file.sourceDeviceId !== input.message.sourceDeviceId ||
          file.recipientDeviceId !== input.message.recipientDeviceId ||
          file.messageType !== input.message.messageType ||
          file.messageDigest !== messageDigest || file.contentSha256 !== contentSha256 ||
          file.size !== bytes.length) {
        throw new Error('Google Drive upload response does not match the submitted control message.')
      }
      return file
    } finally {
      body.fill(0)
    }
  } finally {
    bytes.fill(0)
  }
}

/** Lists bounded control messages addressed to this exact local device and source peer. */
export async function listGoogleDriveBootstrapControlMessages(input: {
  accessToken: string
  folderId: string
  recipientDeviceId: string
  sourceDeviceId: string
  snapshotId?: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveBootstrapControlFile[]> {
  validateFolderId(input.folderId)
  assertUuid(input.recipientDeviceId, 'recipient identity')
  assertUuid(input.sourceDeviceId, 'source identity')
  if (input.recipientDeviceId === input.sourceDeviceId) throw new Error('Bootstrap control peers must be different devices.')
  if (input.snapshotId !== undefined) assertUuid(input.snapshotId, 'snapshot identity')
  const url = new URL(DRIVE_API + '/files')
  url.searchParams.set('q', queryFor({
    folderId: input.folderId,
    recipientDeviceId: input.recipientDeviceId,
    sourceDeviceId: input.sourceDeviceId,
    snapshotId: input.snapshotId
  }))
  url.searchParams.set('pageSize', '50')
  url.searchParams.set('orderBy', 'createdTime')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,appProperties,createdTime)')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: authHeaders(input.accessToken), signal: AbortSignal.timeout(20_000)
  })
  await checkResponse(response, 'listing')
  const data = await readJson(response, MAX_LIST_BYTES) as { files?: unknown; nextPageToken?: unknown }
  if (!Array.isArray(data.files) || data.files.length > 50 || data.nextPageToken !== undefined) {
    throw new Error('Google Drive returned too many bootstrap control messages; manual review is required.')
  }
  return data.files.map(parseFile).filter((file) =>
    file.recipientDeviceId === input.recipientDeviceId &&
    file.sourceDeviceId === input.sourceDeviceId &&
    (input.snapshotId === undefined || file.snapshotId === input.snapshotId)
  )
}

/** Downloads and hashes one exact control object before parsing its signed payload. */
export async function downloadGoogleDriveBootstrapControlMessage(input: {
  accessToken: string
  file: GoogleDriveBootstrapControlFile
  expectedSourceDeviceId: string
  expectedRecipientDeviceId: string
  fetcher?: typeof fetch
}): Promise<SyncBootstrapFinalizationMessage> {
  assertDriveId(input.file.id)
  assertUuid(input.expectedSourceDeviceId, 'source identity')
  assertUuid(input.expectedRecipientDeviceId, 'recipient identity')
  if (input.file.sourceDeviceId !== input.expectedSourceDeviceId ||
      input.file.recipientDeviceId !== input.expectedRecipientDeviceId) {
    throw new Error('Bootstrap control message is addressed to a different peer.')
  }
  const response = await (input.fetcher ?? fetch)(
    new URL(DRIVE_API + '/files/' + encodeURIComponent(input.file.id) + '?alt=media'),
    { headers: authHeaders(input.accessToken), signal: AbortSignal.timeout(20_000) }
  )
  await checkResponse(response, 'download')
  const bytes = await readBounded(response, MAX_CONTROL_BYTES)
  try {
    if (bytes.length !== input.file.size ||
        createHash('sha256').update(bytes).digest('hex') !== input.file.contentSha256) {
      throw new Error('Downloaded bootstrap control message failed its size or digest check.')
    }
    let value: unknown
    try { value = JSON.parse(bytes.toString('utf8')) as unknown }
    catch { throw new Error('Downloaded bootstrap control message is not valid JSON.') }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Downloaded bootstrap control message has an invalid shape.')
    }
    const message = value as SyncBootstrapFinalizationMessage
    if (getSyncBootstrapFinalizationMessageDigest(message) !== input.file.messageDigest ||
        message.snapshotId !== input.file.snapshotId ||
        message.sourceDeviceId !== input.expectedSourceDeviceId ||
        message.recipientDeviceId !== input.expectedRecipientDeviceId ||
        message.messageType !== input.file.messageType) {
      throw new Error('Downloaded bootstrap control message does not match its Drive descriptor.')
    }
    return message
  } finally {
    bytes.fill(0)
  }
}

/** Deletes only an exact, validated control object after its protocol step is durably accepted. */
export async function deleteGoogleDriveBootstrapControlMessage(input: {
  accessToken: string
  file: GoogleDriveBootstrapControlFile
  fetcher?: typeof fetch
}): Promise<void> {
  assertDriveId(input.file.id)
  const response = await (input.fetcher ?? fetch)(
    new URL(DRIVE_API + '/files/' + encodeURIComponent(input.file.id)),
    { method: 'DELETE', headers: authHeaders(input.accessToken), signal: AbortSignal.timeout(20_000) }
  )
  if (response.status === 404) return
  await checkResponse(response, 'cleanup')
  try { await response.body?.cancel() } catch { /* best-effort response cleanup */ }
}
