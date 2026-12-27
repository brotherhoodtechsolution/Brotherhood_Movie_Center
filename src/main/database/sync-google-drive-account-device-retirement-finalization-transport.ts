import { createHash } from 'node:crypto'
import {
  verifyGoogleDriveAccountDeviceRetirementFinalization,
  type GoogleDriveAccountDeviceRetirementFinalization
} from './sync-google-drive-account-device-retirement-finalization.ts'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-device-retirement-finalization-v1-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const HASH = /^[a-f0-9]{64}$/
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const MAX_BYTES = 16 * 1024
const MAX_PAGES = 100
const MAX_RECORDS = 10000

export interface GoogleDriveAccountDeviceRetirementFinalizationReference {
  fileId: string
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  finalizationId: string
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
  throw new Error('Retirement finalization contains an unsupported value.')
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
  const length = response.headers.get('content-length')
  if (length && (!/^\d+$/.test(length) || Number(length) > MAX_BYTES)) {
    throw new Error('Google Drive retirement finalization exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty retirement finalization response.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) {
        await reader.cancel()
        throw new Error('Google Drive retirement finalization exceeds the size limit.')
      }
      chunks.push(Buffer.from(part.value))
    }
    const bytes = Buffer.concat(chunks, size)
    try {
      return JSON.parse(bytes.toString('utf8')) as T
    } catch {
      throw new Error('Google Drive returned invalid retirement finalization JSON.')
    } finally {
      bytes.fill(0)
    }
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
  if (status === 429 || status >= 500) {
    throw new Error('Google Drive is temporarily unavailable. Retry retirement finalization ' + action + ' later.')
  }
  throw new Error('Google Drive retirement finalization ' + action + ' failed (HTTP ' + status + ').')
}

function fileName(finalization: GoogleDriveAccountDeviceRetirementFinalization): string {
  return PREFIX + finalization.deviceId + '-g' + finalization.registrationGeneration +
    '-' + finalization.finalizationId + '.json'
}

function validateFinalization(
  value: unknown,
  registration: GoogleDriveAccountDeviceRegistration,
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
): GoogleDriveAccountDeviceRetirementFinalization {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Account device retirement finalization is invalid.')
  }
  const item = value as Record<string, unknown>
  if (item.protocolVersion !== 1 ||
      typeof item.finalizationId !== 'string' || !UUID.test(item.finalizationId) ||
      typeof item.workspaceId !== 'string' || !UUID.test(item.workspaceId) ||
      typeof item.deviceId !== 'string' || !UUID.test(item.deviceId) ||
      !Number.isSafeInteger(item.registrationGeneration) || Number(item.registrationGeneration) < 1 ||
      typeof item.registrationDigest !== 'string' || !HASH.test(item.registrationDigest) ||
      typeof item.credentialBindingId !== 'string' || !UUID.test(item.credentialBindingId) ||
      !Number.isSafeInteger(item.priorCheckpointSequence) || Number(item.priorCheckpointSequence) < 0 ||
      !Number.isSafeInteger(item.finalSequence) || Number(item.finalSequence) < 0 ||
      typeof item.journalDigest !== 'string' || !HASH.test(item.journalDigest) ||
      typeof item.finalizedAt !== 'string' || !Number.isFinite(Date.parse(item.finalizedAt)) ||
      typeof item.signatureBase64Url !== 'string' || !SIGNATURE.test(item.signatureBase64Url)) {
    throw new Error('Account device retirement finalization failed protocol validation.')
  }
  const finalization = item as unknown as GoogleDriveAccountDeviceRetirementFinalization
  if (!verifyGoogleDriveAccountDeviceRetirementFinalization({
    registration, credentialBinding, finalization
  })) {
    throw new Error('Account device retirement finalization signature or registration identity is invalid.')
  }
  return finalization
}

function parseReference(
  value: unknown,
  workspaceId: string
): GoogleDriveAccountDeviceRetirementFinalizationReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Google Drive retirement finalization metadata is invalid.')
  }
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    throw new Error('Google Drive retirement finalization metadata is missing app properties.')
  }
  const app = props as Record<string, unknown>
  const generation = Number(app.registrationGeneration)
  const deviceId = app.deviceId
  const finalizationId = app.finalizationId
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) ||
      file.mimeType !== 'application/json' ||
      typeof deviceId !== 'string' || !UUID.test(deviceId) ||
      !/^\d{1,8}$/.test(String(app.registrationGeneration)) ||
      !Number.isSafeInteger(generation) || generation < 1 ||
      typeof finalizationId !== 'string' || !UUID.test(finalizationId) ||
      file.name !== PREFIX + deviceId + '-g' + generation + '-' + finalizationId + '.json' ||
      app.productId !== PRODUCT || app.workspaceId !== workspaceId ||
      app.recordType !== 'device-retirement-finalization' ||
      typeof app.digest !== 'string' || !HASH.test(app.digest) ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive retirement finalization metadata failed validation.')
  }
  return {
    fileId: file.id, workspaceId, deviceId, registrationGeneration: generation,
    finalizationId, digest: app.digest
  }
}

async function listByFinalization(input: {
  accessToken: string
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  fetcher: typeof fetch
}): Promise<GoogleDriveAccountDeviceRetirementFinalizationReference[]> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" +
    PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId +
    "' } and appProperties has { key='recordType' and value='device-retirement-finalization' } and appProperties has { key='deviceId' and value='" +
    input.deviceId + "' } and appProperties has { key='registrationGeneration' and value='" +
    String(input.registrationGeneration) + "' }")
  url.searchParams.set('pageSize', '20')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  const response = await input.fetcher(url, {
    headers: { authorization: 'Bearer ' + input.accessToken },
    signal: AbortSignal.timeout(15000)
  })
  await check(response, 'discovery')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 20 || data.nextPageToken !== undefined) {
    throw new Error('Google Drive retirement finalization discovery is incomplete.')
  }
  return data.files.map(file => parseReference(file, input.workspaceId))
}

/** Downloads a finalization and verifies its immutable reference, content digest and device signature. */
export async function downloadGoogleDriveAccountDeviceRetirementFinalization(input: {
  accessToken: string
  reference: GoogleDriveAccountDeviceRetirementFinalizationReference
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRetirementFinalization> {
  assertToken(input.accessToken)
  const reference = input.reference
  if (!UUID.test(reference.workspaceId) || !UUID.test(reference.deviceId) ||
      !UUID.test(reference.finalizationId) || !Number.isSafeInteger(reference.registrationGeneration) ||
      reference.registrationGeneration < 1 || !DRIVE_ID.test(reference.fileId) ||
      !HASH.test(reference.digest) ||
      reference.workspaceId !== input.registration.workspaceId ||
      reference.deviceId !== input.registration.deviceId ||
      reference.registrationGeneration !== input.registration.registrationGeneration) {
    throw new Error('Google Drive retirement finalization reference is invalid or does not match its registration.')
  }
  const url = new URL(API + '/files/' + encodeURIComponent(reference.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: { authorization: 'Bearer ' + input.accessToken },
    signal: AbortSignal.timeout(15000)
  })
  await check(response, 'download')
  const finalization = validateFinalization(
    await readJson<unknown>(response), input.registration, input.credentialBinding
  )
  if (finalization.finalizationId !== reference.finalizationId ||
      finalization.workspaceId !== reference.workspaceId ||
      finalization.deviceId !== reference.deviceId ||
      finalization.registrationGeneration !== reference.registrationGeneration ||
      digest(finalization) !== reference.digest) {
    throw new Error('Downloaded Google Drive retirement finalization failed its identity or content integrity check.')
  }
  return finalization
}

/** Publishes one immutable, device-signed finalization record; retries must reproduce identical content. */
export async function publishGoogleDriveAccountDeviceRetirementFinalization(input: {
  accessToken: string
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRetirementFinalizationReference> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const finalization = validateFinalization(
    input.finalization, input.registration, input.credentialBinding
  )
  const contentDigest = digest(finalization)
  const matching = await listByFinalization({
    accessToken: input.accessToken, workspaceId: finalization.workspaceId,
    deviceId: finalization.deviceId,
    registrationGeneration: finalization.registrationGeneration, fetcher
  })
  if (matching.length > 1) {
    throw new Error('Multiple retirement finalizations exist for one device generation. Automatic sync is paused.')
  }
  if (matching.length === 1) {
    if (matching[0].finalizationId !== finalization.finalizationId ||
        matching[0].digest !== contentDigest) {
      throw new Error('A different immutable retirement finalization already exists for this device generation.')
    }
    await downloadGoogleDriveAccountDeviceRetirementFinalization({
      accessToken: input.accessToken, reference: matching[0],
      registration: input.registration, credentialBinding: input.credentialBinding, fetcher
    })
    return matching[0]
  }

  const boundary = 'bmc_retirement_finalization_' + contentDigest.slice(0, 24)
  const metadata = {
    name: fileName(finalization), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT, workspaceId: finalization.workspaceId,
      recordType: 'device-retirement-finalization', deviceId: finalization.deviceId,
      registrationGeneration: String(finalization.registrationGeneration),
      finalizationId: finalization.finalizationId, digest: contentDigest
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(finalization), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.byteLength + body.byteLength + tail.byteLength > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0)
    throw new Error('Account device retirement finalization exceeds the size limit.')
  }
  const multipart = Buffer.concat([head, body, tail])
  try {
    const url = new URL(UPLOAD + '/files')
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('fields', 'id,name,mimeType,appProperties,trashed')
    const response = await fetcher(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + input.accessToken,
        'content-type': 'multipart/related; boundary=' + boundary
      },
      body: multipart,
      signal: AbortSignal.timeout(20000)
    })
    await check(response, 'upload')
    const uploaded = parseReference(await readJson<unknown>(response), finalization.workspaceId)
    if (uploaded.deviceId !== finalization.deviceId ||
        uploaded.registrationGeneration !== finalization.registrationGeneration ||
        uploaded.finalizationId !== finalization.finalizationId || uploaded.digest !== contentDigest) {
      throw new Error('Google Drive uploaded retirement finalization metadata does not match its signed identity.')
    }
    const confirmed = await listByFinalization({
      accessToken: input.accessToken, workspaceId: finalization.workspaceId,
      deviceId: finalization.deviceId,
      registrationGeneration: finalization.registrationGeneration, fetcher
    })
    if (confirmed.length !== 1 || confirmed[0].fileId !== uploaded.fileId ||
        confirmed[0].digest !== contentDigest) {
      throw new Error('Google Drive retirement finalization publication is ambiguous. Retry later.')
    }
    await downloadGoogleDriveAccountDeviceRetirementFinalization({
      accessToken: input.accessToken, reference: confirmed[0],
      registration: input.registration, credentialBinding: input.credentialBinding, fetcher
    })
    return confirmed[0]
  } finally {
    multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0)
  }
}

/** Lists all finalization records, rejecting incomplete pagination and duplicate generations. */
export async function listGoogleDriveAccountDeviceRetirementFinalizations(input: {
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRetirementFinalizationReference[]> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const results = new Map<string, GoogleDriveAccountDeviceRetirementFinalizationReference>()
  const fileIds = new Set<string>()
  const pageTokens = new Set<string>()
  let pageToken: string | undefined
  let totalBytes = 0
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(API + '/files')
    url.searchParams.set('spaces', 'appDataFolder')
    url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" +
      PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId +
      "' } and appProperties has { key='recordType' and value='device-retirement-finalization' }")
    url.searchParams.set('pageSize', '100')
    url.searchParams.set('orderBy', 'name')
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await fetcher(url, {
      headers: { authorization: 'Bearer ' + input.accessToken },
      signal: AbortSignal.timeout(15000)
    })
    await check(response, 'listing')
    const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
    if (!Array.isArray(data.files) || data.files.length > 100 ||
        (data.nextPageToken !== undefined &&
          (typeof data.nextPageToken !== 'string' || !data.nextPageToken ||
            data.nextPageToken.length > 2048 || /[\r\n]/.test(data.nextPageToken)))) {
      throw new Error('Google Drive retirement finalization listing is invalid or incomplete.')
    }
    totalBytes += Buffer.byteLength(JSON.stringify(data.files), 'utf8')
    if (totalBytes > 8 * 1024 * 1024) {
      throw new Error('Google Drive retirement finalization listing exceeds the safe size limit.')
    }
    for (const file of data.files) {
      const reference = parseReference(file, input.workspaceId)
      const identity = reference.deviceId + ':' + reference.registrationGeneration
      if (fileIds.has(reference.fileId) || results.has(identity)) {
        throw new Error('Duplicate account retirement finalizations exist. Automatic sync is paused.')
      }
      fileIds.add(reference.fileId)
      results.set(identity, reference)
      if (results.size > MAX_RECORDS) {
        throw new Error('Account retirement finalization count exceeds the safe limit.')
      }
    }
    pageToken = data.nextPageToken as string | undefined
    if (!pageToken) {
      return [...results.values()].sort((a, b) =>
        a.deviceId.localeCompare(b.deviceId) ||
        a.registrationGeneration - b.registrationGeneration)
    }
    if (pageTokens.has(pageToken) || page === MAX_PAGES - 1) {
      throw new Error('Google Drive retirement finalization pagination is incomplete or repeated.')
    }
    pageTokens.add(pageToken)
  }
  throw new Error('Google Drive retirement finalization listing could not be completed.')
}
