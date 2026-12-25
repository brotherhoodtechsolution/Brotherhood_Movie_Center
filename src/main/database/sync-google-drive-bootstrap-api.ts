import { createHash } from 'node:crypto'

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'
const MIME_TYPE = 'application/octet-stream'
const MAX_BOOTSTRAP_BYTES = 352 * 1024 * 1024
const CHUNK_BYTES = 8 * 1024 * 1024
const MAX_LIST_BYTES = 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const SHA256 = /^[0-9a-f]{64}$/

export interface GoogleDriveBootstrapFile {
  id: string
  name: string
  size: number
  snapshotId: string
  sourceDeviceId: string
  recipientDeviceId: string
  sourceLastSequence: number
  contentSha256: string
  createdTime?: string
}

export interface GoogleDriveBootstrapDescriptor {
  snapshotId: string
  sourceDeviceId: string
  recipientDeviceId: string
  sourceLastSequence: number
}

function assertUuid(value: string, label: string): void {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Bootstrap ' + label + ' is invalid.')
}
function assertDriveId(value: string, label: string): void {
  if (typeof value !== 'string' || !DRIVE_ID.test(value)) throw new Error('Google Drive ' + label + ' is invalid.')
}
function assertToken(value: string): void {
  if (typeof value !== 'string' || value.length < 20 || value.length > 8192 || /[\r\n]/.test(value)) {
    throw new Error('Google Drive access token is invalid.')
  }
}
function headers(token: string): Record<string, string> {
  assertToken(token)
  return { authorization: 'Bearer ' + token }
}
function expectedName(snapshotId: string): string {
  return 'bmc-bootstrap-v1-' + snapshotId + '.bmc'
}
function validateDescriptor(value: GoogleDriveBootstrapDescriptor): void {
  if (!value || typeof value !== 'object') throw new Error('Bootstrap transfer descriptor is invalid.')
  assertUuid(value.snapshotId, 'snapshot identity')
  assertUuid(value.sourceDeviceId, 'source identity')
  assertUuid(value.recipientDeviceId, 'recipient identity')
  if (value.sourceDeviceId === value.recipientDeviceId ||
      !Number.isSafeInteger(value.sourceLastSequence) || value.sourceLastSequence < 0) {
    throw new Error('Bootstrap transfer descriptor is invalid.')
  }
}
function parseFile(value: unknown): GoogleDriveBootstrapFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive bootstrap metadata is invalid.')
  const item = value as Record<string, unknown>
  const props = item.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive bootstrap properties are missing.')
  const p = props as Record<string, unknown>
  assertDriveId(item.id as string, 'bootstrap file ID')
  assertUuid(p.snapshotId as string, 'snapshot identity')
  assertUuid(p.sourceDeviceId as string, 'source identity')
  assertUuid(p.recipientDeviceId as string, 'recipient identity')
  const sequence = typeof p.sourceLastSequence === 'string' && /^(0|[1-9][0-9]*)$/.test(p.sourceLastSequence)
    ? Number(p.sourceLastSequence) : NaN
  if (p.protocolVersion !== '1' || p.packageType !== 'bootstrap' ||
      !Number.isSafeInteger(sequence) || sequence < 0 ||
      typeof p.contentSha256 !== 'string' || !SHA256.test(p.contentSha256) ||
      item.name !== expectedName(p.snapshotId as string) || item.mimeType !== MIME_TYPE ||
      !Number.isSafeInteger(Number(item.size)) || Number(item.size) < 1 ||
      Number(item.size) > MAX_BOOTSTRAP_BYTES ||
      (item.createdTime !== undefined && (typeof item.createdTime !== 'string' || !Number.isFinite(Date.parse(item.createdTime))))) {
    throw new Error('Google Drive bootstrap metadata failed validation.')
  }
  return {
    id: item.id as string,
    name: item.name as string,
    size: Number(item.size),
    snapshotId: p.snapshotId as string,
    sourceDeviceId: p.sourceDeviceId as string,
    recipientDeviceId: p.recipientDeviceId as string,
    sourceLastSequence: sequence,
    contentSha256: p.contentSha256,
    ...(typeof item.createdTime === 'string' ? { createdTime: item.createdTime } : {})
  }
}
async function readBounded(response: Response, limit: number): Promise<Buffer> {
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > limit)) {
    throw new Error('Google Drive response exceeds its configured size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty response body.')
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > limit) {
        await reader.cancel()
        throw new Error('Google Drive response exceeds its configured size limit.')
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
  catch { throw new Error('Google Drive returned invalid bootstrap metadata.') }
  finally { bytes.fill(0) }
}
async function checkResponse(response: Response, action: string): Promise<void> {
  if (response.ok) return
  const status = response.status
  try { await response.body?.cancel() } catch { /* best-effort response cleanup */ }
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.')
  if (status === 403) throw new Error('Google Drive denied access to the bootstrap folder.')
  if (status === 404 || status === 410) throw new Error('Google Drive bootstrap transfer session or file expired. Start the transfer again.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry the bootstrap transfer.')
  throw new Error('Google Drive bootstrap ' + action + ' failed (HTTP ' + status + ').')
}
function validateSessionUrl(value: string): URL {
  let url: URL
  try { url = new URL(value) } catch { throw new Error('Google Drive returned an invalid resumable upload session.') }
  if (url.protocol !== 'https:' || !/(^|\.)googleapis\.com$/i.test(url.hostname) ||
      url.username || url.password || url.hash) {
    throw new Error('Google Drive returned an unsafe resumable upload session.')
  }
  return url
}
function confirmedOffset(response: Response, total: number): number {
  const range = response.headers.get('range')
  // Drive omits Range when a resumable session has received no bytes yet.
  if (!range) return 0
  const match = /^bytes=0-(\d+)$/.exec(range)
  if (!match) throw new Error('Google Drive returned an invalid resumable upload range.')
  const offset = Number(match[1]) + 1
  if (!Number.isSafeInteger(offset) || offset < 1 || offset > total ||
      (offset !== total && offset % (256 * 1024) !== 0)) {
    throw new Error('Google Drive returned an unsupported resumable upload offset.')
  }
  return offset
}
async function findExisting(input: {
  accessToken: string
  folderId: string
  descriptor: GoogleDriveBootstrapDescriptor
  digest: string
  fetcher: typeof fetch
}): Promise<GoogleDriveBootstrapFile | null> {
  const q = "'" + input.folderId + "' in parents and trashed = false" +
    " and appProperties has { key='snapshotId' and value='" + input.descriptor.snapshotId + "' }" +
    " and appProperties has { key='sourceDeviceId' and value='" + input.descriptor.sourceDeviceId + "' }" +
    " and appProperties has { key='recipientDeviceId' and value='" + input.descriptor.recipientDeviceId + "' }"
  const url = new URL(DRIVE_API + '/files')
  url.searchParams.set('q', q)
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,appProperties,createdTime)')
  const response = await input.fetcher(url, { headers: headers(input.accessToken), signal: AbortSignal.timeout(20_000) })
  await checkResponse(response, 'duplicate lookup')
  const data = await readJson(response, MAX_LIST_BYTES) as { files?: unknown; nextPageToken?: unknown }
  if (!Array.isArray(data.files) || data.files.length > 10 || data.nextPageToken !== undefined) {
    throw new Error('Google Drive bootstrap duplicate lookup is ambiguous.')
  }
  const matches = data.files.map(parseFile)
  if (matches.length > 1) throw new Error('Multiple bootstrap files exist for this snapshot; manual review is required.')
  if (!matches.length) return null
  const file = matches[0]
  if (file.snapshotId !== input.descriptor.snapshotId ||
      file.sourceDeviceId !== input.descriptor.sourceDeviceId ||
      file.recipientDeviceId !== input.descriptor.recipientDeviceId ||
      file.sourceLastSequence !== input.descriptor.sourceLastSequence ||
      file.contentSha256 !== input.digest) {
    throw new Error('An existing Google Drive bootstrap file conflicts with this snapshot.')
  }
  return file
}

/**
 * Uploads an encrypted bootstrap envelope through Drive's resumable protocol.
 * The session URL is kept only in this function's memory and is never returned or logged.
 * A retry performs deterministic duplicate lookup before creating another file.
 */
export async function uploadGoogleDriveBootstrapPackage(input: {
  accessToken: string
  folderId: string
  descriptor: GoogleDriveBootstrapDescriptor
  encryptedPackage: Uint8Array
  resumeSessionUrl?: string
  onSessionCreated?: (sessionUrl: string) => Promise<void> | void
  onSessionCompleted?: () => Promise<void> | void
  fetcher?: typeof fetch
}): Promise<GoogleDriveBootstrapFile> {
  assertDriveId(input.folderId, 'folder ID')
  validateDescriptor(input.descriptor)
  if (!(input.encryptedPackage instanceof Uint8Array) || input.encryptedPackage.byteLength < 1 ||
      input.encryptedPackage.byteLength > MAX_BOOTSTRAP_BYTES) {
    throw new Error('Encrypted bootstrap package size is invalid.')
  }
  const fetcher = input.fetcher ?? fetch
  const bytes = Buffer.from(input.encryptedPackage)
  const digest = createHash('sha256').update(bytes).digest('hex')
  try {
    const existing = await findExisting({
      accessToken: input.accessToken, folderId: input.folderId,
      descriptor: input.descriptor, digest, fetcher
    })
    if (existing) {
      if (existing.size !== bytes.length) throw new Error('Existing bootstrap file size differs from the retried package.')
      return existing
    }

  const metadata = {
    name: expectedName(input.descriptor.snapshotId),
    mimeType: MIME_TYPE,
    parents: [input.folderId],
    appProperties: {
      protocolVersion: '1',
      packageType: 'bootstrap',
      snapshotId: input.descriptor.snapshotId,
      sourceDeviceId: input.descriptor.sourceDeviceId,
      recipientDeviceId: input.descriptor.recipientDeviceId,
      sourceLastSequence: String(input.descriptor.sourceLastSequence),
      contentSha256: digest
    }
  }
    let sessionUrl: URL | null = input.resumeSessionUrl
      ? validateSessionUrl(input.resumeSessionUrl)
      : null
    let offset = 0
    let completed: GoogleDriveBootstrapFile | null = null

    // A persisted session must be probed before sending any bytes. This recovers
    // Drive's authoritative offset after a process restart and avoids replaying
    // already accepted chunks.
    if (sessionUrl) {
      const probe = await fetcher(sessionUrl, {
        method: 'PUT',
        headers: { 'content-length': '0', 'content-range': 'bytes */' + bytes.length },
        signal: AbortSignal.timeout(20_000)
      })
      if (probe.status === 308) {
        offset = confirmedOffset(probe, bytes.length)
      } else if (probe.ok) {
        completed = parseFile(await readJson(probe))
        offset = bytes.length
      } else if (probe.status === 404 || probe.status === 410) {
        sessionUrl = null
      } else {
        await checkResponse(probe, 'resumable upload recovery check')
      }
    }

    if (!sessionUrl) {
      const startUrl = new URL(DRIVE_UPLOAD_API + '/files')
      startUrl.searchParams.set('uploadType', 'resumable')
      startUrl.searchParams.set('fields', 'id,name,mimeType,size,appProperties,createdTime')
      const start = await fetcher(startUrl, {
        method: 'POST',
        headers: {
          ...headers(input.accessToken),
          'content-type': 'application/json; charset=UTF-8',
          'x-upload-content-type': MIME_TYPE,
          'x-upload-content-length': String(bytes.length)
        },
        body: JSON.stringify(metadata),
        signal: AbortSignal.timeout(20_000)
      })
      if (!start.ok) await checkResponse(start, 'resumable session creation')
      const location = start.headers.get('location')
      if (!location) throw new Error('Google Drive did not return a resumable upload session.')
      sessionUrl = validateSessionUrl(location)
      await input.onSessionCreated?.(sessionUrl.toString())
    }
    let attempts = 0
    while (offset < bytes.length && attempts < 4) {
      const end = Math.min(offset + CHUNK_BYTES, bytes.length)
      const chunk = bytes.subarray(offset, end)
      let response: Response
      try {
        response = await fetcher(sessionUrl, {
          method: 'PUT',
          headers: {
            'content-type': MIME_TYPE,
            'content-length': String(chunk.length),
            'content-range': 'bytes ' + offset + '-' + (end - 1) + '/' + bytes.length
          },
          body: chunk,
          signal: AbortSignal.timeout(90_000)
        })
      } catch {
        attempts += 1
        const probe = await fetcher(sessionUrl, {
          method: 'PUT',
          headers: { 'content-length': '0', 'content-range': 'bytes */' + bytes.length },
          signal: AbortSignal.timeout(20_000)
        })
        if (probe.status === 308) {
          const confirmed = confirmedOffset(probe, bytes.length)
          if (confirmed < offset || confirmed > end) throw new Error('Google Drive resumable upload position is inconsistent.')
          if (confirmed > offset) attempts = 0
          offset = confirmed
          continue
        }
        if (probe.ok) {
          completed = parseFile(await readJson(probe))
          break
        }
        await checkResponse(probe, 'resumable upload status check')
        throw new Error('Google Drive could not confirm the interrupted bootstrap upload.')
      }
      if (response.status === 308) {
        const confirmed = confirmedOffset(response, bytes.length)
        if (confirmed <= offset || confirmed > end) throw new Error('Google Drive did not confirm the uploaded bootstrap chunk.')
        offset = confirmed
        attempts = 0
        continue
      }
      if (!response.ok) await checkResponse(response, 'resumable chunk upload')
      completed = parseFile(await readJson(response))
      offset = bytes.length
    }
    if (!completed) throw new Error('Google Drive bootstrap upload could not be completed. Retry to resume through the idempotent file lookup.')
    if (completed.name !== expectedName(input.descriptor.snapshotId) ||
        completed.snapshotId !== input.descriptor.snapshotId ||
        completed.sourceDeviceId !== input.descriptor.sourceDeviceId ||
        completed.recipientDeviceId !== input.descriptor.recipientDeviceId ||
        completed.sourceLastSequence !== input.descriptor.sourceLastSequence ||
        completed.size !== bytes.length || completed.contentSha256 !== digest) {
      throw new Error('Google Drive upload response does not match the submitted bootstrap snapshot.')
    }
    await input.onSessionCompleted?.()
    return completed
  } finally {
    bytes.fill(0)
  }
}

/** Lists only bootstrap packages addressed to the exact local device and optionally from one approved source. */
export async function listGoogleDriveBootstrapPackages(input: {
  accessToken: string
  folderId: string
  recipientDeviceId: string
  sourceDeviceId?: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveBootstrapFile[]> {
  assertDriveId(input.folderId, 'folder ID')
  assertUuid(input.recipientDeviceId, 'recipient identity')
  if (input.sourceDeviceId !== undefined) assertUuid(input.sourceDeviceId, 'source identity')
  const q = "'" + input.folderId + "' in parents and trashed = false" +
    " and appProperties has { key='packageType' and value='bootstrap' }" +
    " and appProperties has { key='recipientDeviceId' and value='" + input.recipientDeviceId + "' }" +
    (input.sourceDeviceId ? " and appProperties has { key='sourceDeviceId' and value='" + input.sourceDeviceId + "' }" : '')
  const url = new URL(DRIVE_API + '/files')
  url.searchParams.set('q', q)
  url.searchParams.set('pageSize', '100')
  url.searchParams.set('orderBy', 'createdTime')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,appProperties,createdTime)')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: headers(input.accessToken), signal: AbortSignal.timeout(20_000)
  })
  await checkResponse(response, 'bootstrap listing')
  const data = await readJson(response, MAX_LIST_BYTES) as { files?: unknown; nextPageToken?: unknown }
  if (!Array.isArray(data.files) || data.files.length > 100 || data.nextPageToken !== undefined) {
    throw new Error('Google Drive bootstrap listing is too large or incomplete.')
  }
  const files = data.files.map(parseFile)
  if (files.some((file) => file.recipientDeviceId !== input.recipientDeviceId ||
      (input.sourceDeviceId !== undefined && file.sourceDeviceId !== input.sourceDeviceId))) {
    throw new Error('Google Drive returned a bootstrap package for a different peer.')
  }
  return files
}

/** Downloads bounded bytes and verifies the exact file length and SHA-256 before returning them. */
export async function downloadGoogleDriveBootstrapPackage(input: {
  accessToken: string
  file: GoogleDriveBootstrapFile
  expectedSourceDeviceId: string
  expectedRecipientDeviceId: string
  fetcher?: typeof fetch
}): Promise<Buffer> {
  const file = parseFile({
    id: input.file.id,
    name: input.file.name,
    mimeType: MIME_TYPE,
    size: String(input.file.size),
    appProperties: {
      protocolVersion: '1', packageType: 'bootstrap',
      snapshotId: input.file.snapshotId,
      sourceDeviceId: input.file.sourceDeviceId,
      recipientDeviceId: input.file.recipientDeviceId,
      sourceLastSequence: String(input.file.sourceLastSequence),
      contentSha256: input.file.contentSha256
    },
    ...(input.file.createdTime ? { createdTime: input.file.createdTime } : {})
  })
  assertUuid(input.expectedSourceDeviceId, 'expected source identity')
  assertUuid(input.expectedRecipientDeviceId, 'expected recipient identity')
  if (file.sourceDeviceId !== input.expectedSourceDeviceId ||
      file.recipientDeviceId !== input.expectedRecipientDeviceId) {
    throw new Error('Google Drive bootstrap package does not match the approved source and local recipient.')
  }
  const url = new URL(DRIVE_API + '/files/' + encodeURIComponent(file.id))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: headers(input.accessToken), signal: AbortSignal.timeout(120_000)
  })
  await checkResponse(response, 'bootstrap download')
  const declared = response.headers.get('content-length')
  if (declared && (!/^\d+$/.test(declared) || Number(declared) !== file.size)) {
    throw new Error('Downloaded bootstrap package length differs from Drive metadata.')
  }
  const bytes = await readBounded(response, Math.min(file.size, MAX_BOOTSTRAP_BYTES))
  if (bytes.length !== file.size ||
      createHash('sha256').update(bytes).digest('hex') !== file.contentSha256) {
    bytes.fill(0)
    throw new Error('Downloaded bootstrap package failed its size or SHA-256 integrity check.')
  }
  return bytes
}
