import { createHash } from 'node:crypto'
import {
  verifyGoogleDriveAccountDeviceRetirementAcknowledgement,
  type GoogleDriveAccountDeviceRetirementAcknowledgement
} from './sync-google-drive-account-device-retirement-acknowledgement.ts'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-device-retirement-ack-v1-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const HASH = /^[a-f0-9]{64}$/
const MAX_BYTES = 16 * 1024
const MAX_PAGES = 100
const MAX_RECORDS = 10000

export interface GoogleDriveAccountDeviceRetirementAcknowledgementReference {
  fileId: string
  workspaceId: string
  acknowledgementId: string
  acknowledgingDeviceId: string
  acknowledgingRegistrationGeneration: number
  retiredDeviceId: string
  retiredRegistrationGeneration: number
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
  throw new Error('Retirement acknowledgement contains an unsupported value.')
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
    throw new Error('Google Drive retirement acknowledgement exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty retirement acknowledgement response.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) {
        await reader.cancel()
        throw new Error('Google Drive retirement acknowledgement exceeds the size limit.')
      }
      chunks.push(Buffer.from(part.value))
    }
    const bytes = Buffer.concat(chunks, size)
    try { return JSON.parse(bytes.toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid retirement acknowledgement JSON.') }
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
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry retirement acknowledgement ' + action + ' later.')
  throw new Error('Google Drive retirement acknowledgement ' + action + ' failed (HTTP ' + status + ').')
}
function fileName(value: GoogleDriveAccountDeviceRetirementAcknowledgement): string {
  return PREFIX + value.retiredDeviceId + '-g' + value.retiredRegistrationGeneration +
    '-' + value.acknowledgingDeviceId + '-g' + value.acknowledgingRegistrationGeneration + '-' +
    value.acknowledgementId + '.json'
}
function parseReference(value: unknown, workspaceId: string): GoogleDriveAccountDeviceRetirementAcknowledgementReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Google Drive retirement acknowledgement metadata is invalid.')
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) throw new Error('Google Drive retirement acknowledgement metadata is missing app properties.')
  const app = props as Record<string, unknown>
  const ackGeneration = Number(app.acknowledgingRegistrationGeneration)
  const retiredGeneration = Number(app.retiredRegistrationGeneration)
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) || file.mimeType !== 'application/json' ||
      typeof app.acknowledgementId !== 'string' || !UUID.test(app.acknowledgementId) ||
      typeof app.acknowledgingDeviceId !== 'string' || !UUID.test(app.acknowledgingDeviceId) ||
      typeof app.retiredDeviceId !== 'string' || !UUID.test(app.retiredDeviceId) ||
      app.acknowledgingDeviceId === app.retiredDeviceId ||
      !/^\d{1,8}$/.test(String(app.acknowledgingRegistrationGeneration)) ||
      !Number.isSafeInteger(ackGeneration) || ackGeneration < 1 ||
      !/^\d{1,8}$/.test(String(app.retiredRegistrationGeneration)) ||
      !Number.isSafeInteger(retiredGeneration) || retiredGeneration < 1 ||
      typeof app.finalizationId !== 'string' || !UUID.test(app.finalizationId) ||
      file.name !== PREFIX + app.retiredDeviceId + '-g' + retiredGeneration + '-' +
        app.acknowledgingDeviceId + '-g' + ackGeneration + '-' + app.acknowledgementId + '.json' ||
      app.productId !== PRODUCT || app.workspaceId !== workspaceId ||
      app.recordType !== 'device-retirement-acknowledgement' ||
      typeof app.digest !== 'string' || !HASH.test(app.digest) ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive retirement acknowledgement metadata failed validation.')
  }
  return {
    fileId: file.id, workspaceId, acknowledgementId: app.acknowledgementId,
    acknowledgingDeviceId: app.acknowledgingDeviceId,
    acknowledgingRegistrationGeneration: ackGeneration,
    retiredDeviceId: app.retiredDeviceId,
    retiredRegistrationGeneration: retiredGeneration,
    finalizationId: app.finalizationId, digest: app.digest
  }
}
function validate(
  value: unknown,
  registration: GoogleDriveAccountDeviceRegistration,
  binding: GoogleDriveAccountDeviceCredentialBinding
): GoogleDriveAccountDeviceRetirementAcknowledgement {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Account retirement acknowledgement is invalid.')
  const item = value as Record<string, unknown>
  if (item.protocolVersion !== 1 ||
      typeof item.acknowledgementId !== 'string' || !UUID.test(item.acknowledgementId) ||
      typeof item.workspaceId !== 'string' || !UUID.test(item.workspaceId) ||
      typeof item.acknowledgingDeviceId !== 'string' || !UUID.test(item.acknowledgingDeviceId) ||
      !Number.isSafeInteger(item.acknowledgingRegistrationGeneration) ||
      typeof item.credentialBindingId !== 'string' || !UUID.test(item.credentialBindingId) ||
      typeof item.credentialFingerprintSha256 !== 'string' || !HASH.test(item.credentialFingerprintSha256) ||
      typeof item.retiredDeviceId !== 'string' || !UUID.test(item.retiredDeviceId) ||
      !Number.isSafeInteger(item.retiredRegistrationGeneration) ||
      typeof item.finalizationId !== 'string' || !UUID.test(item.finalizationId) ||
      typeof item.finalizationDigest !== 'string' || !HASH.test(item.finalizationDigest) ||
      !Number.isSafeInteger(item.finalSequence) || Number(item.finalSequence) < 0 ||
      typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt)) ||
      typeof item.signatureBase64Url !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(item.signatureBase64Url)) {
    throw new Error('Account retirement acknowledgement failed protocol validation.')
  }
  const acknowledgement = item as unknown as GoogleDriveAccountDeviceRetirementAcknowledgement
  if (!verifyGoogleDriveAccountDeviceRetirementAcknowledgement({
    acknowledgingRegistration: registration, credentialBinding: binding, acknowledgement
  })) throw new Error('Account retirement acknowledgement signature or registered identity is invalid.')
  return acknowledgement
}

/** Downloads and verifies a retirement acknowledgement against the active signer's registration. */
export async function downloadGoogleDriveAccountDeviceRetirementAcknowledgement(input: {
  accessToken: string
  reference: GoogleDriveAccountDeviceRetirementAcknowledgementReference
  acknowledgingRegistration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRetirementAcknowledgement> {
  assertToken(input.accessToken)
  const ref = input.reference
  if (!UUID.test(ref.workspaceId) || !UUID.test(ref.acknowledgementId) ||
      !UUID.test(ref.acknowledgingDeviceId) || !UUID.test(ref.retiredDeviceId) ||
      !Number.isSafeInteger(ref.acknowledgingRegistrationGeneration) || ref.acknowledgingRegistrationGeneration < 1 ||
      !Number.isSafeInteger(ref.retiredRegistrationGeneration) || ref.retiredRegistrationGeneration < 1 ||
      !UUID.test(ref.finalizationId) || !DRIVE_ID.test(ref.fileId) || !HASH.test(ref.digest) ||
      ref.workspaceId !== input.acknowledgingRegistration.workspaceId ||
      ref.acknowledgingDeviceId !== input.acknowledgingRegistration.deviceId ||
      ref.acknowledgingRegistrationGeneration !== input.acknowledgingRegistration.registrationGeneration) {
    throw new Error('Google Drive retirement acknowledgement reference does not match its acknowledging registration.')
  }
  const url = new URL(API + '/files/' + encodeURIComponent(ref.fileId))
  url.searchParams.set('alt', 'media')
  const response = await (input.fetcher ?? fetch)(url, {
    headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000)
  })
  await check(response, 'download')
  const acknowledgement = validate(await readJson<unknown>(response), input.acknowledgingRegistration, input.credentialBinding)
  if (acknowledgement.acknowledgementId !== ref.acknowledgementId ||
      acknowledgement.workspaceId !== ref.workspaceId ||
      acknowledgement.acknowledgingDeviceId !== ref.acknowledgingDeviceId ||
      acknowledgement.acknowledgingRegistrationGeneration !== ref.acknowledgingRegistrationGeneration ||
      acknowledgement.retiredDeviceId !== ref.retiredDeviceId ||
      acknowledgement.retiredRegistrationGeneration !== ref.retiredRegistrationGeneration ||
      acknowledgement.finalizationId !== ref.finalizationId || digest(acknowledgement) !== ref.digest) {
    throw new Error('Downloaded retirement acknowledgement failed its immutable identity or digest check.')
  }
  return acknowledgement
}

/** Publishes one immutable signed retirement acknowledgement; retries are idempotent. */
export async function publishGoogleDriveAccountDeviceRetirementAcknowledgement(input: {
  accessToken: string
  acknowledgingRegistration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  acknowledgement: GoogleDriveAccountDeviceRetirementAcknowledgement
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRetirementAcknowledgementReference> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const acknowledgement = validate(input.acknowledgement, input.acknowledgingRegistration, input.credentialBinding)
  const contentDigest = digest(acknowledgement)
  const references = await listGoogleDriveAccountDeviceRetirementAcknowledgements({
    accessToken: input.accessToken, workspaceId: acknowledgement.workspaceId, fetcher
  })
  const matches = references.filter(ref =>
    ref.retiredDeviceId === acknowledgement.retiredDeviceId &&
    ref.retiredRegistrationGeneration === acknowledgement.retiredRegistrationGeneration &&
    ref.acknowledgingDeviceId === acknowledgement.acknowledgingDeviceId &&
    ref.acknowledgingRegistrationGeneration === acknowledgement.acknowledgingRegistrationGeneration)
  if (matches.length > 1) throw new Error('Duplicate retirement acknowledgements exist for this device pair. Sync is paused.')
  if (matches.length === 1) {
    if (matches[0].acknowledgementId !== acknowledgement.acknowledgementId ||
        matches[0].finalizationId !== acknowledgement.finalizationId ||
        matches[0].digest !== contentDigest) {
      throw new Error('A different immutable retirement acknowledgement already exists for this device pair.')
    }
    await downloadGoogleDriveAccountDeviceRetirementAcknowledgement({
      accessToken: input.accessToken, reference: matches[0],
      acknowledgingRegistration: input.acknowledgingRegistration,
      credentialBinding: input.credentialBinding, fetcher
    })
    return matches[0]
  }
  const boundary = 'bmc_retirement_ack_' + contentDigest.slice(0, 24)
  const metadata = {
    name: fileName(acknowledgement), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT, workspaceId: acknowledgement.workspaceId,
      recordType: 'device-retirement-acknowledgement',
      acknowledgementId: acknowledgement.acknowledgementId,
      acknowledgingDeviceId: acknowledgement.acknowledgingDeviceId,
      acknowledgingRegistrationGeneration: String(acknowledgement.acknowledgingRegistrationGeneration),
      retiredDeviceId: acknowledgement.retiredDeviceId,
      retiredRegistrationGeneration: String(acknowledgement.retiredRegistrationGeneration),
      finalizationId: acknowledgement.finalizationId, digest: contentDigest
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(acknowledgement), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.byteLength + body.byteLength + tail.byteLength > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0)
    throw new Error('Account retirement acknowledgement exceeds the size limit.')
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
    const uploaded = parseReference(await readJson<unknown>(response), acknowledgement.workspaceId)
    if (uploaded.acknowledgementId !== acknowledgement.acknowledgementId ||
        uploaded.acknowledgingDeviceId !== acknowledgement.acknowledgingDeviceId ||
        uploaded.retiredDeviceId !== acknowledgement.retiredDeviceId ||
        uploaded.finalizationId !== acknowledgement.finalizationId || uploaded.digest !== contentDigest) {
      throw new Error('Google Drive uploaded retirement acknowledgement metadata does not match its signed identity.')
    }
    const confirmed = await listGoogleDriveAccountDeviceRetirementAcknowledgements({
      accessToken: input.accessToken, workspaceId: acknowledgement.workspaceId, fetcher
    })
    const matchesAfterUpload = confirmed.filter(ref =>
      ref.retiredDeviceId === acknowledgement.retiredDeviceId &&
      ref.retiredRegistrationGeneration === acknowledgement.retiredRegistrationGeneration &&
      ref.acknowledgingDeviceId === acknowledgement.acknowledgingDeviceId &&
      ref.acknowledgingRegistrationGeneration === acknowledgement.acknowledgingRegistrationGeneration)
    if (matchesAfterUpload.length !== 1 || matchesAfterUpload[0].fileId !== uploaded.fileId ||
        matchesAfterUpload[0].digest !== contentDigest) {
      throw new Error('Google Drive retirement acknowledgement publication is ambiguous. Retry later.')
    }
    await downloadGoogleDriveAccountDeviceRetirementAcknowledgement({
      accessToken: input.accessToken, reference: matchesAfterUpload[0],
      acknowledgingRegistration: input.acknowledgingRegistration,
      credentialBinding: input.credentialBinding, fetcher
    })
    return matchesAfterUpload[0]
  } finally {
    multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0)
  }
}

/** Lists immutable retirement acknowledgements; pagination and duplicate identities fail closed. */
export async function listGoogleDriveAccountDeviceRetirementAcknowledgements(input: {
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceRetirementAcknowledgementReference[]> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const results = new Map<string, GoogleDriveAccountDeviceRetirementAcknowledgementReference>()
  const fileIds = new Set<string>()
  const pageTokens = new Set<string>()
  let pageToken: string | undefined
  let totalBytes = 0
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const url = new URL(API + '/files')
    url.searchParams.set('spaces', 'appDataFolder')
    url.searchParams.set('q', "'appDataFolder' in parents and trashed = false and appProperties has { key='productId' and value='" +
      PRODUCT + "' } and appProperties has { key='workspaceId' and value='" + input.workspaceId +
      "' } and appProperties has { key='recordType' and value='device-retirement-acknowledgement' }")
    url.searchParams.set('pageSize', '100')
    url.searchParams.set('orderBy', 'name')
    url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
    if (pageToken) url.searchParams.set('pageToken', pageToken)
    const response = await fetcher(url, {
      headers: { authorization: 'Bearer ' + input.accessToken }, signal: AbortSignal.timeout(15000)
    })
    await check(response, 'listing')
    const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
    if (!Array.isArray(data.files) || data.files.length > 100 ||
        (data.nextPageToken !== undefined &&
          (typeof data.nextPageToken !== 'string' || !data.nextPageToken ||
            data.nextPageToken.length > 2048 || /[\r\n]/.test(data.nextPageToken)))) {
      throw new Error('Google Drive retirement acknowledgement listing is invalid or incomplete.')
    }
    totalBytes += Buffer.byteLength(JSON.stringify(data.files), 'utf8')
    if (totalBytes > 8 * 1024 * 1024) throw new Error('Google Drive retirement acknowledgement listing exceeds the safe size limit.')
    for (const file of data.files) {
      const ref = parseReference(file, input.workspaceId)
      const identity = ref.retiredDeviceId + ':' + ref.retiredRegistrationGeneration + ':' +
        ref.acknowledgingDeviceId + ':' + ref.acknowledgingRegistrationGeneration
      if (fileIds.has(ref.fileId) || results.has(identity)) {
        throw new Error('Duplicate retirement acknowledgement identities exist. Automatic sync is paused.')
      }
      fileIds.add(ref.fileId)
      results.set(identity, ref)
      if (results.size > MAX_RECORDS) throw new Error('Retirement acknowledgement history exceeds the safe inspection limit.')
    }
    pageToken = data.nextPageToken as string | undefined
    if (!pageToken) return [...results.values()].sort((a, b) =>
      a.retiredDeviceId.localeCompare(b.retiredDeviceId) ||
      a.retiredRegistrationGeneration - b.retiredRegistrationGeneration ||
      a.acknowledgingDeviceId.localeCompare(b.acknowledgingDeviceId) ||
      a.acknowledgingRegistrationGeneration - b.acknowledgingRegistrationGeneration)
    if (pageTokens.has(pageToken) || page === MAX_PAGES - 1) {
      throw new Error('Google Drive retirement acknowledgement pagination is incomplete or repeated.')
    }
    pageTokens.add(pageToken)
  }
  throw new Error('Google Drive retirement acknowledgement listing could not be completed.')
}
