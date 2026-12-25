import { createHash, randomUUID } from 'node:crypto'
import type { SyncBootstrapReviewReceipt } from './sync-bootstrap-review.ts'

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'
const MIME_TYPE = 'application/json'
const MAX_RECEIPT_BYTES = 16 * 1024
const MAX_LIST_BYTES = 256 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const SHA256 = /^[0-9a-f]{64}$/

export interface GoogleDriveBootstrapReviewReceiptFile {
  id: string
  name: string
  size: number
  snapshotId: string
  sourceDeviceId: string
  recipientDeviceId: string
  sourceLastSequence: number
  recipientCredentialId: string
  contentSha256: string
  createdTime?: string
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
function assertUuid(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !UUID.test(value)) throw new Error('Bootstrap review ' + label + ' is invalid.')
}
function assertDriveId(value: string, label: string): void {
  if (typeof value !== 'string' || !DRIVE_ID.test(value)) throw new Error('Google Drive ' + label + ' is invalid.')
}
function expectedName(snapshotId: string): string {
  return 'bmc-bootstrap-review-v1-' + snapshotId + '.json'
}
function validateReceipt(value: SyncBootstrapReviewReceipt): Buffer {
  const receiptKeys = ['protocolVersion', 'reviewStatus', 'snapshotId', 'sourceDeviceId',
    'recipientDeviceId', 'sourceLastSequence', 'snapshotContentSha256', 'encryptedPackageSha256',
    'recipientCredentialId', 'reviewedAt', 'imported', 'signature'].sort()
  if (!value || typeof value !== 'object' ||
      Object.keys(value).sort().join(',') !== receiptKeys.join(',') ||
      value.protocolVersion !== 1 || value.reviewStatus !== 'accepted' ||
      typeof value.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(value.signature)) {
    throw new Error('Bootstrap review receipt is invalid.')
  }
  assertUuid(value.snapshotId, 'snapshot identity')
  assertUuid(value.sourceDeviceId, 'source identity')
  assertUuid(value.recipientDeviceId, 'recipient identity')
  assertUuid(value.recipientCredentialId, 'recipient credential')
  if (value.sourceDeviceId === value.recipientDeviceId ||
      !Number.isSafeInteger(value.sourceLastSequence) || value.sourceLastSequence < 0 ||
      !SHA256.test(value.snapshotContentSha256) || !SHA256.test(value.encryptedPackageSha256) ||
      typeof value.reviewedAt !== 'string' || value.reviewedAt.length > 64 ||
      !Number.isFinite(Date.parse(value.reviewedAt))) {
    throw new Error('Bootstrap review receipt context is invalid.')
  }
  const counts = value.imported
  const countKeys = ['businessDays', 'transactions', 'expenses', 'payments', 'tombstones'].sort()
  if (!counts || typeof counts !== 'object' || Array.isArray(counts) ||
      Object.keys(counts).sort().join(',') !== countKeys.join(',')) {
    throw new Error('Bootstrap review receipt counts are invalid.')
  }
  for (const key of ['businessDays', 'transactions', 'expenses', 'payments', 'tombstones'] as const) {
    if (!Number.isSafeInteger(counts[key]) || counts[key] < 0) {
      throw new Error('Bootstrap review receipt counts are invalid.')
    }
  }
  const bytes = Buffer.from(JSON.stringify(value), 'utf8')
  if (bytes.length < 1 || bytes.length > MAX_RECEIPT_BYTES) {
    bytes.fill(0)
    throw new Error('Bootstrap review receipt exceeds its size limit.')
  }
  return bytes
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
async function checkResponse(response: Response, action: string): Promise<void> {
  if (response.ok) return
  const status = response.status
  try { await response.body?.cancel() } catch { /* best-effort response cleanup */ }
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.')
  if (status === 403) throw new Error('Google Drive denied access to the bootstrap folder.')
  if (status === 404) throw new Error('Google Drive bootstrap review receipt was not found.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry the review acknowledgement.')
  throw new Error('Google Drive bootstrap review ' + action + ' failed (HTTP ' + status + ').')
}
function parseFile(value: unknown): GoogleDriveBootstrapReviewReceiptFile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Google Drive bootstrap review metadata is invalid.')
  }
  const item = value as Record<string, unknown>
  const props = item.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    throw new Error('Google Drive bootstrap review properties are missing.')
  }
  const p = props as Record<string, unknown>
  assertDriveId(item.id as string, 'review receipt file ID')
  assertUuid(p.snapshotId, 'snapshot identity')
  assertUuid(p.sourceDeviceId, 'source identity')
  assertUuid(p.recipientDeviceId, 'recipient identity')
  assertUuid(p.recipientCredentialId, 'recipient credential')
  const sequence = typeof p.sourceLastSequence === 'string' && /^(0|[1-9][0-9]*)$/.test(p.sourceLastSequence)
    ? Number(p.sourceLastSequence) : NaN
  if (p.protocolVersion !== '1' || p.packageType !== 'bootstrap-review' ||
      !Number.isSafeInteger(sequence) || sequence < 0 ||
      typeof p.contentSha256 !== 'string' || !SHA256.test(p.contentSha256) ||
      item.name !== expectedName(p.snapshotId as string) || item.mimeType !== MIME_TYPE ||
      !Number.isSafeInteger(Number(item.size)) || Number(item.size) < 1 ||
      Number(item.size) > MAX_RECEIPT_BYTES ||
      (item.createdTime !== undefined && (typeof item.createdTime !== 'string' ||
        !Number.isFinite(Date.parse(item.createdTime))))) {
    throw new Error('Google Drive bootstrap review metadata failed validation.')
  }
  return {
    id: item.id as string,
    name: item.name as string,
    size: Number(item.size),
    snapshotId: p.snapshotId as string,
    sourceDeviceId: p.sourceDeviceId as string,
    recipientDeviceId: p.recipientDeviceId as string,
    sourceLastSequence: sequence,
    recipientCredentialId: p.recipientCredentialId as string,
    contentSha256: p.contentSha256,
    ...(typeof item.createdTime === 'string' ? { createdTime: item.createdTime } : {})
  }
}
async function findExisting(input: {
  accessToken: string
  folderId: string
  receipt: SyncBootstrapReviewReceipt
  digest: string
  fetcher: typeof fetch
}): Promise<GoogleDriveBootstrapReviewReceiptFile | null> {
  const q = "'" + input.folderId + "' in parents and trashed = false" +
    " and appProperties has { key='packageType' and value='bootstrap-review' }" +
    " and appProperties has { key='snapshotId' and value='" + input.receipt.snapshotId + "' }"
  const url = new URL(DRIVE_API + '/files')
  url.searchParams.set('q', q)
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,appProperties,createdTime)')
  const response = await input.fetcher(url, {
    headers: authHeaders(input.accessToken), signal: AbortSignal.timeout(20_000)
  })
  await checkResponse(response, 'duplicate lookup')
  const data = await readBounded(response, MAX_LIST_BYTES)
  let parsed: unknown
  try { parsed = JSON.parse(data.toString('utf8')) } finally { data.fill(0) }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Google Drive bootstrap review listing is invalid.')
  }
  const listing = parsed as { files?: unknown; nextPageToken?: unknown }
  if (!Array.isArray(listing.files) || listing.files.length > 10 || listing.nextPageToken !== undefined) {
    throw new Error('Google Drive bootstrap review lookup is ambiguous.')
  }
  const files = listing.files.map(parseFile)
  if (files.length > 1) throw new Error('Multiple review receipts exist for this snapshot; manual review is required.')
  if (!files.length) return null
  const file = files[0]
  if (file.snapshotId !== input.receipt.snapshotId ||
      file.sourceDeviceId !== input.receipt.sourceDeviceId ||
      file.recipientDeviceId !== input.receipt.recipientDeviceId ||
      file.sourceLastSequence !== input.receipt.sourceLastSequence ||
      file.recipientCredentialId !== input.receipt.recipientCredentialId ||
      file.contentSha256 !== input.digest) {
    throw new Error('An existing Google Drive review receipt conflicts with this acknowledgement.')
  }
  return file
}

/** Uploads a signed review receipt as a small, dedicated Drive object with no secret material in metadata. */
export async function uploadGoogleDriveBootstrapReviewReceipt(input: {
  accessToken: string
  folderId: string
  receipt: SyncBootstrapReviewReceipt
  fetcher?: typeof fetch
}): Promise<GoogleDriveBootstrapReviewReceiptFile> {
  assertDriveId(input.folderId, 'folder ID')
  const fetcher = input.fetcher ?? fetch
  const bytes = validateReceipt(input.receipt)
  const digest = createHash('sha256').update(bytes).digest('hex')
  try {
    const existing = await findExisting({
      accessToken: input.accessToken, folderId: input.folderId,
      receipt: input.receipt, digest, fetcher
    })
    if (existing) {
      if (existing.size !== bytes.length) throw new Error('Existing review receipt size differs from the retried acknowledgement.')
      return existing
    }

    const boundary = 'bmc_' + randomUUID().replaceAll('-', '')
    const metadata = {
      name: expectedName(input.receipt.snapshotId),
      mimeType: MIME_TYPE,
      parents: [input.folderId],
      appProperties: {
        protocolVersion: '1',
        packageType: 'bootstrap-review',
        snapshotId: input.receipt.snapshotId,
        sourceDeviceId: input.receipt.sourceDeviceId,
        recipientDeviceId: input.receipt.recipientDeviceId,
        sourceLastSequence: String(input.receipt.sourceLastSequence),
        recipientCredentialId: input.receipt.recipientCredentialId,
        contentSha256: digest
      }
    }
    const body = Buffer.concat([
      Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
        JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: ' + MIME_TYPE +
        '\r\n\r\n', 'utf8'),
      bytes,
      Buffer.from('\r\n--' + boundary + '--', 'utf8')
    ])
    try {
      const url = new URL(DRIVE_UPLOAD_API + '/files')
      url.searchParams.set('uploadType', 'multipart')
      url.searchParams.set('fields', 'id,name,mimeType,size,appProperties,createdTime')
      const response = await fetcher(url, {
        method: 'POST',
        headers: {
          ...authHeaders(input.accessToken),
          'content-type': 'multipart/related; boundary=' + boundary,
          'content-length': String(body.length)
        },
        body,
        signal: AbortSignal.timeout(30_000)
      })
      await checkResponse(response, 'receipt upload')
      const responseBytes = await readBounded(response, MAX_LIST_BYTES)
      let result: unknown
      try { result = JSON.parse(responseBytes.toString('utf8')) } finally { responseBytes.fill(0) }
      const file = parseFile(result)
      if (file.snapshotId !== input.receipt.snapshotId ||
          file.sourceDeviceId !== input.receipt.sourceDeviceId ||
          file.recipientDeviceId !== input.receipt.recipientDeviceId ||
          file.sourceLastSequence !== input.receipt.sourceLastSequence ||
          file.recipientCredentialId !== input.receipt.recipientCredentialId ||
          file.contentSha256 !== digest || file.size !== bytes.length) {
        throw new Error('Google Drive review upload response does not match the signed acknowledgement.')
      }
      return file
    } finally {
      body.fill(0)
    }
  } finally {
    bytes.fill(0)
  }
}

/** Lists signed receipt metadata for one exact source device and recipient. */
export async function listGoogleDriveBootstrapReviewReceipts(input: {
  accessToken: string
  folderId: string
  sourceDeviceId: string
  recipientDeviceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveBootstrapReviewReceiptFile[]> {
  assertDriveId(input.folderId, 'folder ID')
  assertUuid(input.sourceDeviceId, 'source identity')
  assertUuid(input.recipientDeviceId, 'recipient identity')
  const q = "'" + input.folderId + "' in parents and trashed = false" +
    " and appProperties has { key='packageType' and value='bootstrap-review' }" +
    " and appProperties has { key='sourceDeviceId' and value='" + input.sourceDeviceId + "' }" +
    " and appProperties has { key='recipientDeviceId' and value='" + input.recipientDeviceId + "' }"
  const url = new URL(DRIVE_API + '/files')
  url.searchParams.set('q', q)
  url.searchParams.set('pageSize', '100')
  url.searchParams.set('orderBy', 'createdTime')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,appProperties,createdTime)')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: authHeaders(input.accessToken), signal: AbortSignal.timeout(20_000)
  })
  await checkResponse(response, 'receipt listing')
  const data = await readBounded(response, MAX_LIST_BYTES)
  let parsed: unknown
  try { parsed = JSON.parse(data.toString('utf8')) } finally { data.fill(0) }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Google Drive bootstrap review listing is invalid.')
  }
  const listing = parsed as { files?: unknown; nextPageToken?: unknown }
  if (!Array.isArray(listing.files) || listing.files.length > 100 || listing.nextPageToken !== undefined) {
    throw new Error('Google Drive bootstrap review listing is too large or incomplete.')
  }
  const files = listing.files.map(parseFile)
  if (files.some((file) => file.sourceDeviceId !== input.sourceDeviceId ||
      file.recipientDeviceId !== input.recipientDeviceId)) {
    throw new Error('Google Drive returned a review receipt for a different peer.')
  }
  return files
}

/** Downloads a receipt only after exact peer, credential, length and SHA-256 checks. */
export async function downloadGoogleDriveBootstrapReviewReceipt(input: {
  accessToken: string
  file: GoogleDriveBootstrapReviewReceiptFile
  expectedSourceDeviceId: string
  expectedRecipientDeviceId: string
  expectedRecipientCredentialId: string
  fetcher?: typeof fetch
}): Promise<Buffer> {
  const file = parseFile({
    id: input.file.id,
    name: input.file.name,
    mimeType: MIME_TYPE,
    size: String(input.file.size),
    appProperties: {
      protocolVersion: '1',
      packageType: 'bootstrap-review',
      snapshotId: input.file.snapshotId,
      sourceDeviceId: input.file.sourceDeviceId,
      recipientDeviceId: input.file.recipientDeviceId,
      sourceLastSequence: String(input.file.sourceLastSequence),
      recipientCredentialId: input.file.recipientCredentialId,
      contentSha256: input.file.contentSha256
    },
    ...(input.file.createdTime ? { createdTime: input.file.createdTime } : {})
  })
  assertUuid(input.expectedSourceDeviceId, 'expected source identity')
  assertUuid(input.expectedRecipientDeviceId, 'expected recipient identity')
  assertUuid(input.expectedRecipientCredentialId, 'expected recipient credential')
  if (file.sourceDeviceId !== input.expectedSourceDeviceId ||
      file.recipientDeviceId !== input.expectedRecipientDeviceId ||
      file.recipientCredentialId !== input.expectedRecipientCredentialId) {
    throw new Error('Google Drive review receipt does not match the expected peer and signing credential.')
  }
  const url = new URL(DRIVE_API + '/files/' + encodeURIComponent(file.id))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: authHeaders(input.accessToken), signal: AbortSignal.timeout(30_000)
  })
  await checkResponse(response, 'receipt download')
  const bytes = await readBounded(response, MAX_RECEIPT_BYTES)
  if (bytes.length !== file.size ||
      createHash('sha256').update(bytes).digest('hex') !== file.contentSha256) {
    bytes.fill(0)
    throw new Error('Downloaded bootstrap review receipt failed its size or SHA-256 integrity check.')
  }
  return bytes
}
