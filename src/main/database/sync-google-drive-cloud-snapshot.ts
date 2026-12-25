import { createHash } from 'node:crypto'
import {
  assertValidSyncBootstrapSnapshot,
  type SyncBootstrapSnapshot
} from './sync-bootstrap.ts'

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT_ID = 'brotherhood-movie-center'
const FILE_PREFIX = 'bmc-initial-snapshot-v1-'
const MIME_TYPE = 'application/json'
const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024
const MAX_LIST_BYTES = 64 * 1024
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[a-f0-9]{64}$/

export interface GoogleDriveCloudSnapshotReference {
  fileId: string
  workspaceId: string
  snapshotId: string
  sourceDeviceId: string
  sourceLastSequence: number
  contentSha256: string
  fileSha256: string
  size: number
}

function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) {
    throw new Error('Google Drive access token is invalid.')
  }
}

async function readBounded(response: Response, maximum: number): Promise<Buffer> {
  const declared = response.headers.get('content-length')
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    throw new Error('Google Drive snapshot response exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty snapshot response.')
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > maximum) {
        await reader.cancel()
        throw new Error('Google Drive snapshot response exceeds the size limit.')
      }
      chunks.push(Buffer.from(part.value))
    }
    return Buffer.concat(chunks, total)
  } finally {
    for (const chunk of chunks) chunk.fill(0)
    reader.releaseLock()
  }
}

async function check(response: Response, action: string): Promise<void> {
  if (response.ok) return
  const status = response.status
  try { await response.body?.cancel() } catch { /* best-effort cleanup */ }
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.')
  if (status === 403) throw new Error('Google Drive denied access to the private automatic sync workspace.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry the snapshot ' + action + ' later.')
  throw new Error('Google Drive snapshot ' + action + ' failed (HTTP ' + status + ').')
}

function parseReference(value: unknown, workspaceId: string): GoogleDriveCloudSnapshotReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive snapshot metadata is invalid.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive snapshot properties are missing.')
  const app = props as Record<string, unknown>
  const size = Number(file.size)
  const sequence = Number(app.sourceLastSequence)
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) ||
      file.name !== FILE_PREFIX + workspaceId + '.json' || file.mimeType !== MIME_TYPE ||
      app.productId !== PRODUCT_ID || app.protocolVersion !== '1' ||
      app.recordType !== 'initial_snapshot' || app.workspaceId !== workspaceId ||
      typeof app.snapshotId !== 'string' || !UUID.test(app.snapshotId) ||
      typeof app.sourceDeviceId !== 'string' || !UUID.test(app.sourceDeviceId) ||
      !/^\d{1,16}$/.test(String(app.sourceLastSequence)) || !Number.isSafeInteger(sequence) || sequence < 0 ||
      typeof app.contentSha256 !== 'string' || !SHA256.test(app.contentSha256) ||
      typeof app.fileSha256 !== 'string' || !SHA256.test(app.fileSha256) ||
      !Number.isSafeInteger(size) || size < 1 || size > MAX_SNAPSHOT_BYTES ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive initial snapshot metadata failed validation.')
  }
  return {
    fileId: file.id, workspaceId, snapshotId: app.snapshotId,
    sourceDeviceId: app.sourceDeviceId, sourceLastSequence: sequence,
    contentSha256: app.contentSha256, fileSha256: app.fileSha256, size
  }
}

async function listSnapshots(input: {
  accessToken: string
  workspaceId: string
  fetcher: typeof fetch
}): Promise<GoogleDriveCloudSnapshotReference[]> {
  const url = new URL(DRIVE_API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='recordType' and value='initial_snapshot' } and appProperties has { key='workspaceId' and value='" + input.workspaceId + "' }")
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,appProperties,trashed)')
  const response = await input.fetcher(url, {
    headers: { authorization: 'Bearer ' + input.accessToken },
    signal: AbortSignal.timeout(20_000)
  })
  await check(response, 'discovery')
  const bytes = await readBounded(response, MAX_LIST_BYTES)
  try {
    let data: { files?: unknown; nextPageToken?: unknown }
    try { data = JSON.parse(bytes.toString('utf8')) as typeof data }
    catch { throw new Error('Google Drive returned invalid snapshot discovery JSON.') }
    if (!Array.isArray(data.files) || data.files.length > 10 || data.nextPageToken !== undefined) {
      throw new Error('Google Drive snapshot discovery is incomplete or ambiguous.')
    }
    return data.files.map((file) => parseReference(file, input.workspaceId))
  } finally { bytes.fill(0) }
}

/** Discovers the single immutable initial snapshot without creating or changing it. */
export async function discoverGoogleDriveCloudSnapshot(input: {
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveCloudSnapshotReference | null> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const snapshots = await listSnapshots({
    accessToken: input.accessToken,
    workspaceId: input.workspaceId,
    fetcher: input.fetcher ?? fetch
  })
  if (snapshots.length > 1) {
    throw new Error('Multiple initial snapshots exist in this cloud workspace. Automatic sync is paused.')
  }
  return snapshots[0] ?? null
}

/**
 * Publishes one immutable initial snapshot for a workspace. Concurrent creation
 * is detected after upload and fails closed; it never chooses one snapshot.
 */
export async function publishGoogleDriveCloudSnapshot(input: {
  accessToken: string
  workspaceId: string
  snapshot: SyncBootstrapSnapshot
  fetcher?: typeof fetch
}): Promise<GoogleDriveCloudSnapshotReference> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  assertValidSyncBootstrapSnapshot(input.snapshot)
  const fetcher = input.fetcher ?? fetch
  const existing = await listSnapshots({ accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher })
  if (existing.length > 1) throw new Error('Multiple initial snapshots exist in this cloud workspace. Automatic sync is paused.')
  const serialized = Buffer.from(JSON.stringify(input.snapshot), 'utf8')
  if (serialized.length > MAX_SNAPSHOT_BYTES) {
    serialized.fill(0)
    throw new Error('Initial business snapshot exceeds the supported cloud size limit.')
  }
  const fileSha256 = createHash('sha256').update(serialized).digest('hex')
  if (existing.length === 1) {
    serialized.fill(0)
    const found = existing[0]
    if (found.snapshotId !== input.snapshot.snapshotId ||
        found.sourceDeviceId !== input.snapshot.sourceDeviceId ||
        found.sourceLastSequence !== input.snapshot.sourceLastSequence ||
        found.contentSha256 !== input.snapshot.contentSha256 ||
        found.fileSha256 !== fileSha256) {
      throw new Error('The cloud workspace already has a different initial snapshot. It will not be overwritten.')
    }
    await downloadGoogleDriveCloudSnapshot({
      accessToken: input.accessToken,
      reference: found,
      fetcher
    })
    return found
  }

  const boundary = 'bmc_snapshot_' + input.snapshot.snapshotId.replace(/-/g, '')
  const metadata = {
    name: FILE_PREFIX + input.workspaceId + '.json',
    mimeType: MIME_TYPE,
    parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT_ID,
      protocolVersion: '1',
      recordType: 'initial_snapshot',
      workspaceId: input.workspaceId,
      snapshotId: input.snapshot.snapshotId,
      sourceDeviceId: input.snapshot.sourceDeviceId,
      sourceLastSequence: String(input.snapshot.sourceLastSequence),
      contentSha256: input.snapshot.contentSha256,
      fileSha256
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n', 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--', 'utf8')
  const body = Buffer.concat([head, serialized, tail])
  try {
    const url = new URL(DRIVE_UPLOAD_API + '/files')
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('fields', 'id,name,mimeType,size,appProperties,trashed')
    const response = await fetcher(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + input.accessToken,
        'content-type': 'multipart/related; boundary=' + boundary
      },
      body,
      signal: AbortSignal.timeout(120_000)
    })
    await check(response, 'upload')
    const uploadedBytes = await readBounded(response, MAX_LIST_BYTES)
    let uploaded: GoogleDriveCloudSnapshotReference
    try {
      let value: unknown
      try { value = JSON.parse(uploadedBytes.toString('utf8')) }
      catch { throw new Error('Google Drive returned invalid snapshot upload metadata.') }
      uploaded = parseReference(value, input.workspaceId)
    } finally { uploadedBytes.fill(0) }
    if (uploaded.snapshotId !== input.snapshot.snapshotId ||
        uploaded.sourceDeviceId !== input.snapshot.sourceDeviceId ||
        uploaded.sourceLastSequence !== input.snapshot.sourceLastSequence ||
        uploaded.contentSha256 !== input.snapshot.contentSha256 ||
        uploaded.fileSha256 !== fileSha256 || uploaded.size !== serialized.length) {
      throw new Error('Google Drive upload response does not match the submitted initial snapshot.')
    }
    const confirmed = await listSnapshots({ accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher })
    if (confirmed.length !== 1 || confirmed[0].fileId !== uploaded.fileId) {
      throw new Error('Initial snapshot publication was concurrent or ambiguous. Automatic sync is paused.')
    }
    const verified = await downloadGoogleDriveCloudSnapshot({
      accessToken: input.accessToken,
      reference: confirmed[0],
      fetcher
    })
    if (verified.snapshotId !== input.snapshot.snapshotId ||
        verified.contentSha256 !== input.snapshot.contentSha256) {
      throw new Error('The uploaded initial snapshot did not pass its post-upload content verification.')
    }
    return confirmed[0]
  } finally {
    serialized.fill(0)
    head.fill(0)
    tail.fill(0)
    body.fill(0)
  }
}

/** Downloads and verifies the immutable initial snapshot before exposing it to an importer. */
export async function downloadGoogleDriveCloudSnapshot(input: {
  accessToken: string
  reference: GoogleDriveCloudSnapshotReference
  fetcher?: typeof fetch
}): Promise<SyncBootstrapSnapshot> {
  assertToken(input.accessToken)
  if (!UUID.test(input.reference.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const ref = parseReference({
    id: input.reference.fileId,
    name: FILE_PREFIX + input.reference.workspaceId + '.json',
    mimeType: MIME_TYPE,
    size: String(input.reference.size),
    appProperties: {
      productId: PRODUCT_ID, protocolVersion: '1', recordType: 'initial_snapshot',
      workspaceId: input.reference.workspaceId, snapshotId: input.reference.snapshotId,
      sourceDeviceId: input.reference.sourceDeviceId,
      sourceLastSequence: String(input.reference.sourceLastSequence),
      contentSha256: input.reference.contentSha256, fileSha256: input.reference.fileSha256
    },
    trashed: false
  }, input.reference.workspaceId)
  const url = new URL(DRIVE_API + '/files/' + encodeURIComponent(ref.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: { authorization: 'Bearer ' + input.accessToken },
    signal: AbortSignal.timeout(120_000)
  })
  await check(response, 'download')
  const bytes = await readBounded(response, MAX_SNAPSHOT_BYTES)
  try {
    if (bytes.length !== ref.size || createHash('sha256').update(bytes).digest('hex') !== ref.fileSha256) {
      throw new Error('Downloaded Google Drive snapshot failed its size or file integrity check.')
    }
    let snapshot: unknown
    try { snapshot = JSON.parse(bytes.toString('utf8')) }
    catch { throw new Error('Downloaded Google Drive snapshot is not valid JSON.') }
    assertValidSyncBootstrapSnapshot(snapshot)
    const value = snapshot as SyncBootstrapSnapshot
    if (value.snapshotId !== ref.snapshotId || value.sourceDeviceId !== ref.sourceDeviceId ||
        value.sourceLastSequence !== ref.sourceLastSequence || value.contentSha256 !== ref.contentSha256) {
      throw new Error('Downloaded snapshot content does not match its verified Drive metadata.')
    }
    return value
  } finally { bytes.fill(0) }
}
