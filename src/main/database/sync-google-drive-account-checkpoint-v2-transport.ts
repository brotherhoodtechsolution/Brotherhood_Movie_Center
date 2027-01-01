import { createHash } from 'node:crypto'
import {
  assertValidAccountCloudCheckpointV2,
  type AccountCloudCheckpointV2
} from './sync-google-drive-account-checkpoint-v2.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-account-checkpoint-v2-'
const MAX_BYTES = 256 * 1024 * 1024
const MAX_LIST_BYTES = 2 * 1024 * 1024
const MAX_TOTAL_LIST_BYTES = 32 * 1024 * 1024
const MAX_LIST_PAGES = 100
const MAX_LIST_RECORDS = 10000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const SHA256 = /^[a-f0-9]{64}$/

export interface GoogleDriveAccountCheckpointV2Reference {
  fileId: string
  workspaceId: string
  checkpointId: string
  registryDigest: string
  resetGeneration:number
  resetId:string|null
  fileSha256: string
  contentSha256: string
  size: number
}

function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) {
    throw new Error('Google Drive access token is invalid.')
  }
}

async function readBytes(response: Response, maximum: number): Promise<Buffer> {
  const declared = response.headers.get('content-length')
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    throw new Error('Google Drive checkpoint response exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty checkpoint response.')
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      total += part.value.byteLength
      if (total > maximum) {
        await reader.cancel()
        throw new Error('Google Drive checkpoint response exceeds the size limit.')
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
  try { await response.body?.cancel() } catch { /* best effort */ }
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.')
  if (status === 403) throw new Error('Google Drive denied access to the private automatic sync workspace.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry checkpoint ' + action + ' later.')
  throw new Error('Google Drive checkpoint ' + action + ' failed (HTTP ' + status + ').')
}

function fileName(workspaceId: string, checkpointId: string): string {
  return PREFIX + workspaceId + '-' + checkpointId + '.json'
}

function parseReference(value: unknown, workspaceId: string, checkpointId?: string): GoogleDriveAccountCheckpointV2Reference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive checkpoint metadata is invalid.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive checkpoint properties are missing.')
  const app = props as Record<string, unknown>
  const size=Number(file.size),resetGeneration=app.resetGeneration===undefined?0:Number(app.resetGeneration),resetId:string|null=app.resetId===undefined||app.resetId===''?null:typeof app.resetId==='string'?app.resetId:'invalid'
  if(!Number.isSafeInteger(resetGeneration)||resetGeneration<0||(resetGeneration===0&&resetId!==null)||(resetGeneration>0&&(typeof resetId!=='string'||!UUID.test(resetId)))||typeof file.id !== 'string' || !DRIVE_ID.test(file.id) ||
      file.name !== fileName(workspaceId, String(app.checkpointId)) ||
      file.mimeType !== 'application/json' || app.productId !== PRODUCT ||
      app.protocolVersion !== '2' || app.recordType !== 'account_checkpoint_candidate' ||
      app.workspaceId !== workspaceId || typeof app.checkpointId !== 'string' ||
      !UUID.test(app.checkpointId) || (checkpointId !== undefined && app.checkpointId !== checkpointId) ||
      typeof app.registryDigest !== 'string' || !SHA256.test(app.registryDigest) ||
      typeof app.contentSha256 !== 'string' || !SHA256.test(app.contentSha256) ||
      typeof app.fileSha256 !== 'string' || !SHA256.test(app.fileSha256) ||
      !Number.isSafeInteger(size) || size < 1 || size > MAX_BYTES ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive account checkpoint metadata failed validation.')
  }
  return {
    fileId: file.id, workspaceId, checkpointId: app.checkpointId,
    registryDigest:app.registryDigest,resetGeneration,resetId,contentSha256:app.contentSha256,fileSha256:app.fileSha256,size
  }
}

async function listCandidates(input: {
  accessToken: string
  workspaceId: string
  fetcher: typeof fetch
}): Promise<GoogleDriveAccountCheckpointV2Reference[]> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='recordType' and value='account_checkpoint_candidate' } and appProperties has { key='workspaceId' and value='" + input.workspaceId + "' }")
  url.searchParams.set('pageSize', '100')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,size,appProperties,trashed)')

  const references: GoogleDriveAccountCheckpointV2Reference[] = []
  const seenFileIds = new Set<string>()
  const seenCheckpointIds = new Set<string>()
  const seenPageTokens = new Set<string>()
  let pageToken: string | undefined
  let totalBytes = 0

  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    else url.searchParams.delete('pageToken')

    const response = await input.fetcher(url, {
      headers: { authorization: 'Bearer ' + input.accessToken },
      signal: AbortSignal.timeout(20_000)
    })
    await check(response, 'discovery')
    const bytes = await readBytes(response, MAX_LIST_BYTES)
    totalBytes += bytes.length
    try {
      if (totalBytes > MAX_TOTAL_LIST_BYTES) {
        throw new Error('Google Drive checkpoint discovery exceeded the total listing size limit; publication is paused.')
      }
      let data: { files?: unknown; nextPageToken?: unknown }
      try { data = JSON.parse(bytes.toString('utf8')) as typeof data }
      catch { throw new Error('Google Drive returned invalid checkpoint discovery JSON.') }
      if (!Array.isArray(data.files) || data.files.length > 100) {
        throw new Error('Google Drive checkpoint discovery page is invalid; publication is paused.')
      }
      for (const file of data.files) {
        const reference = parseReference(file, input.workspaceId)
        if (seenFileIds.has(reference.fileId) || seenCheckpointIds.has(reference.checkpointId)) {
          throw new Error('Duplicate Google Drive checkpoint candidate identity was found; publication is paused.')
        }
        seenFileIds.add(reference.fileId)
        seenCheckpointIds.add(reference.checkpointId)
        references.push(reference)
        if (references.length > MAX_LIST_RECORDS) {
          throw new Error('Google Drive checkpoint discovery exceeded the record limit; publication is paused.')
        }
      }

      if (data.nextPageToken === undefined) return references
      if (typeof data.nextPageToken !== 'string' || !data.nextPageToken ||
          data.nextPageToken.length > 2048 || Array.from(data.nextPageToken).some(character => character.charCodeAt(0) === 10 || character.charCodeAt(0) === 13) ||
          seenPageTokens.has(data.nextPageToken)) {
        throw new Error('Google Drive checkpoint pagination token is invalid or repeated; publication is paused.')
      }
      seenPageTokens.add(data.nextPageToken)
      pageToken = data.nextPageToken
    } finally {
      bytes.fill(0)
    }
  }

  throw new Error('Google Drive checkpoint discovery exceeded the page limit; publication is paused.')
}

/** Lists immutable v2 candidates. Candidates are not authoritative until a manifest references one. */
export async function discoverGoogleDriveAccountCheckpointV2Candidates(input: {
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountCheckpointV2Reference[]> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  return listCandidates({
    accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher: input.fetcher ?? fetch
  })
}

/** Uploads one immutable candidate, then downloads and validates it. Does not publish a manifest. */
export async function publishGoogleDriveAccountCheckpointV2Candidate(input: {
  accessToken: string
  checkpoint: AccountCloudCheckpointV2
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountCheckpointV2Reference> {
  assertToken(input.accessToken)
  assertValidAccountCloudCheckpointV2(input.checkpoint)
  const fetcher = input.fetcher ?? fetch
  const { workspaceId, checkpointId, contentSha256 } = input.checkpoint
  const serialized = Buffer.from(JSON.stringify(input.checkpoint), 'utf8')
  if (serialized.length > MAX_BYTES) {
    serialized.fill(0)
    throw new Error('Account cloud checkpoint exceeds the supported size limit.')
  }
  const fileSha256 = createHash('sha256').update(serialized).digest('hex')
  try {
    const existing = await listCandidates({ accessToken: input.accessToken, workspaceId, fetcher })
    const sameId = existing.filter(item => item.checkpointId === checkpointId)
    if (sameId.length > 1) throw new Error('Duplicate cloud checkpoint candidates exist for this checkpoint ID.')
    if (sameId.length === 1) {
      const found = sameId[0]
      if (found.registryDigest !== input.checkpoint.registryDigest || found.contentSha256 !== contentSha256 || found.fileSha256 !== fileSha256 || found.size !== serialized.length) {
        throw new Error('An immutable cloud checkpoint candidate already exists with different content.')
      }
      await downloadGoogleDriveAccountCheckpointV2Candidate({ accessToken: input.accessToken, reference: found, fetcher })
      return found
    }

    const boundary = 'bmc_checkpoint_v2_' + checkpointId.replace(/-/g, '')
    const metadata = {
      name: fileName(workspaceId, checkpointId), mimeType: 'application/json', parents: ['appDataFolder'],
      appProperties: {
        productId: PRODUCT, protocolVersion: '2', recordType: 'account_checkpoint_candidate',
        workspaceId,checkpointId,registryDigest:input.checkpoint.registryDigest,resetGeneration:String(input.checkpoint.resetGeneration??0),resetId:input.checkpoint.resetId??'',contentSha256,fileSha256
      }
    }
    const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
      JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
    const tail = Buffer.from('\r\n--' + boundary + '--')
    const body = Buffer.concat([head, serialized, tail])
    try {
      const url = new URL(UPLOAD + '/files')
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
      const uploadedBytes = await readBytes(response, MAX_LIST_BYTES)
      let uploaded: GoogleDriveAccountCheckpointV2Reference
      try {
        let value: unknown
        try { value = JSON.parse(uploadedBytes.toString('utf8')) }
        catch { throw new Error('Google Drive returned invalid checkpoint upload metadata.') }
        uploaded = parseReference(value, workspaceId, checkpointId)
      } finally { uploadedBytes.fill(0) }
      if(uploaded.registryDigest!==input.checkpoint.registryDigest||uploaded.resetGeneration!==(input.checkpoint.resetGeneration??0)||uploaded.resetId!==(input.checkpoint.resetId??null)||
          uploaded.contentSha256 !== contentSha256 || uploaded.fileSha256 !== fileSha256 ||
          uploaded.size !== serialized.length) {
        throw new Error('Google Drive upload response does not match the submitted checkpoint.')
      }
      const confirmed = await listCandidates({ accessToken: input.accessToken, workspaceId, fetcher })
      const matches = confirmed.filter(item => item.checkpointId === checkpointId)
      if (matches.length !== 1 || matches[0].fileId !== uploaded.fileId) {
        throw new Error('Checkpoint candidate upload is concurrent or ambiguous. No manifest was changed.')
      }
      await downloadGoogleDriveAccountCheckpointV2Candidate({ accessToken: input.accessToken, reference: matches[0], fetcher })
      return matches[0]
    } finally {
      head.fill(0)
      tail.fill(0)
      body.fill(0)
    }
  } finally { serialized.fill(0) }
}

/** Downloads a candidate and validates both transport integrity and the v2 checkpoint digest. */
export async function downloadGoogleDriveAccountCheckpointV2Candidate(input: {
  accessToken: string
  reference: GoogleDriveAccountCheckpointV2Reference
  fetcher?: typeof fetch
}): Promise<AccountCloudCheckpointV2> {
  assertToken(input.accessToken)
  const ref = input.reference
  if (!UUID.test(ref.workspaceId) || !UUID.test(ref.checkpointId) ||
      !DRIVE_ID.test(ref.fileId) || !SHA256.test(ref.registryDigest) || !SHA256.test(ref.fileSha256) ||
      !SHA256.test(ref.contentSha256) || !Number.isSafeInteger(ref.size) ||
      ref.size < 1 || ref.size > MAX_BYTES) {
    throw new Error('Google Drive checkpoint reference is invalid.')
  }
  const url = new URL(API + '/files/' + encodeURIComponent(ref.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: { authorization: 'Bearer ' + input.accessToken },
    signal: AbortSignal.timeout(120_000)
  })
  await check(response, 'download')
  const bytes = await readBytes(response, MAX_BYTES)
  try {
    if (bytes.length !== ref.size || createHash('sha256').update(bytes).digest('hex') !== ref.fileSha256) {
      throw new Error('Downloaded Google Drive checkpoint failed its size or file integrity check.')
    }
    let value: unknown
    try { value = JSON.parse(bytes.toString('utf8')) }
    catch { throw new Error('Downloaded Google Drive checkpoint is not valid JSON.') }
    assertValidAccountCloudCheckpointV2(value)
    const checkpoint=value as AccountCloudCheckpointV2
    if((checkpoint.resetGeneration??0)!==ref.resetGeneration||(checkpoint.resetId??null)!==ref.resetId)throw new Error('Google Drive checkpoint reset metadata does not match its verified body.')
    if (checkpoint.workspaceId !== ref.workspaceId || checkpoint.checkpointId !== ref.checkpointId ||
        checkpoint.registryDigest !== ref.registryDigest || checkpoint.contentSha256 !== ref.contentSha256) {
      throw new Error('Downloaded checkpoint content does not match its verified Drive metadata.')
    }
    return checkpoint
  } finally { bytes.fill(0) }
}
