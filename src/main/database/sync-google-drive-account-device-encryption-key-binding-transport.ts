import { createHash } from 'node:crypto'
import {
  verifyGoogleDriveAccountDeviceEncryptionKeyBinding,
  type GoogleDriveAccountDeviceEncryptionKeyBinding
} from './sync-google-drive-account-device-encryption-key-binding.ts'
import type { GoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding.ts'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'

const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const PRODUCT = 'brotherhood-movie-center'
const PREFIX = 'bmc-device-encryption-key-v1-'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const DRIVE_ID = /^[A-Za-z0-9_-]{10,256}$/
const HASH = /^[a-f0-9]{64}$/
const MAX_BYTES = 16 * 1024
const MAX_PAGES = 100
const MAX_RECORDS = 10_000

export interface GoogleDriveAccountDeviceEncryptionKeyBindingReference {
  fileId: string
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  bindingId: string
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
  throw new Error('Account encryption-key binding contains an unsupported value.')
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
    throw new Error('Google Drive account encryption-key binding exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty account encryption-key binding response.')
  const chunks: Buffer[] = []
  let size = 0
  try {
    while (true) {
      const part = await reader.read()
      if (part.done) break
      size += part.value.byteLength
      if (size > MAX_BYTES) {
        await reader.cancel()
        throw new Error('Google Drive account encryption-key binding exceeds the size limit.')
      }
      chunks.push(Buffer.from(part.value))
    }
    try { return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as T } catch {
      throw new Error('Google Drive returned invalid account encryption-key binding JSON.')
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
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable. Retry account encryption-key publication later.')
  throw new Error('Google Drive account encryption-key ' + action + ' failed (HTTP ' + status + ').')
}

function fileName(binding: GoogleDriveAccountDeviceEncryptionKeyBinding): string {
  return PREFIX + binding.deviceId + '-g' + binding.registrationGeneration + '-' + binding.bindingId + '.json'
}

function validateBinding(
  value: unknown,
  registration: GoogleDriveAccountDeviceRegistration,
  signingBinding: GoogleDriveAccountDeviceCredentialBinding
): GoogleDriveAccountDeviceEncryptionKeyBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Account encryption-key binding is invalid.')
  }
  const item = value as Record<string, unknown>
  if (item.protocolVersion !== 1 || typeof item.bindingId !== 'string' || !UUID.test(item.bindingId) ||
      typeof item.workspaceId !== 'string' || !UUID.test(item.workspaceId) ||
      typeof item.deviceId !== 'string' || !UUID.test(item.deviceId) ||
      !Number.isSafeInteger(item.registrationGeneration) || Number(item.registrationGeneration) < 1 ||
      typeof item.registrationDigest !== 'string' || !HASH.test(item.registrationDigest) ||
      typeof item.signingBindingId !== 'string' || !UUID.test(item.signingBindingId) ||
      typeof item.signingKeyFingerprintSha256 !== 'string' || !HASH.test(item.signingKeyFingerprintSha256) ||
      typeof item.encryptionPublicKeyDerBase64 !== 'string' || item.encryptionPublicKeyDerBase64.length > 2048 ||
      typeof item.encryptionKeyFingerprintSha256 !== 'string' || !HASH.test(item.encryptionKeyFingerprintSha256) ||
      typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt)) ||
      typeof item.signatureBase64Url !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(item.signatureBase64Url)) {
    throw new Error('Account encryption-key binding failed protocol validation.')
  }
  const binding = item as unknown as GoogleDriveAccountDeviceEncryptionKeyBinding
  if (!verifyGoogleDriveAccountDeviceEncryptionKeyBinding({ registration, signingBinding, binding })) {
    throw new Error('Account encryption-key binding signature or registration identity is invalid.')
  }
  return binding
}

function parseMetadata(value: unknown, workspaceId: string): GoogleDriveAccountDeviceEncryptionKeyBindingReference {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Google Drive account encryption-key metadata is invalid.')
  }
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    throw new Error('Google Drive account encryption-key metadata is missing app properties.')
  }
  const app = props as Record<string, unknown>
  const deviceId = app.deviceId
  const generation = Number(app.registrationGeneration)
  const bindingId = app.bindingId
  if (typeof file.id !== 'string' || !DRIVE_ID.test(file.id) ||
      file.mimeType !== 'application/json' ||
      typeof deviceId !== 'string' || !UUID.test(deviceId) ||
      !/^\d{1,8}$/.test(String(app.registrationGeneration)) ||
      !Number.isSafeInteger(generation) || generation < 1 ||
      typeof bindingId !== 'string' || !UUID.test(bindingId) ||
      file.name !== PREFIX + deviceId + '-g' + generation + '-' + bindingId + '.json' ||
      app.productId !== PRODUCT || app.workspaceId !== workspaceId ||
      app.recordType !== 'device-encryption-key-binding' ||
      typeof app.digest !== 'string' || !HASH.test(app.digest) ||
      (file.trashed !== undefined && file.trashed !== false)) {
    throw new Error('Google Drive account encryption-key metadata failed validation.')
  }
  return { fileId: file.id, workspaceId, deviceId, registrationGeneration: generation, bindingId, digest: app.digest }
}

async function listPage(input: {
  accessToken: string
  workspaceId: string
  pageToken?: string
  fetcher: typeof fetch
}): Promise<{ files: unknown[]; nextPageToken?: string }> {
  const url = new URL(API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "name contains '" + PREFIX + "' and 'appDataFolder' in parents and trashed = false")
  url.searchParams.set('pageSize', '20')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,trashed)')
  if (input.pageToken) url.searchParams.set('pageToken', input.pageToken)
  const response = await input.fetcher(url, {
    headers: { authorization: 'Bearer ' + input.accessToken },
    signal: AbortSignal.timeout(15000)
  })
  await check(response, 'listing')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 20 ||
      (data.nextPageToken !== undefined &&
        (typeof data.nextPageToken !== 'string' || data.nextPageToken.length < 1 ||
          data.nextPageToken.length > 2048 ||
          Array.from(data.nextPageToken).some(character =>
            character.charCodeAt(0) === 10 || character.charCodeAt(0) === 13)))) {
    throw new Error('Google Drive account encryption-key listing is invalid or incomplete.')
  }
  return { files: data.files, nextPageToken: data.nextPageToken as string | undefined }
}

export async function listGoogleDriveAccountDeviceEncryptionKeyBindings(input: {
  accessToken: string
  workspaceId: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceEncryptionKeyBindingReference[]> {
  assertToken(input.accessToken)
  if (!UUID.test(input.workspaceId)) throw new Error('Automatic sync workspace identity is invalid.')
  const fetcher = input.fetcher ?? fetch
  const results = new Map<string, GoogleDriveAccountDeviceEncryptionKeyBindingReference>()
  const fileIds = new Set<string>()
  const pageTokens = new Set<string>()
  let pageToken: string | undefined
  let totalBytes = 0
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const data = await listPage({ accessToken: input.accessToken, workspaceId: input.workspaceId, pageToken, fetcher })
    totalBytes += Buffer.byteLength(JSON.stringify(data.files), 'utf8')
    if (totalBytes > 8 * 1024 * 1024) throw new Error('Google Drive account encryption-key listing exceeds the safe size limit.')
    for (const file of data.files) {
      const reference = parseMetadata(file, input.workspaceId)
      const identity = reference.deviceId + ':' + reference.registrationGeneration
      if (fileIds.has(reference.fileId) || results.has(identity)) {
        throw new Error('Duplicate account encryption-key bindings exist. Automatic sync is paused.')
      }
      fileIds.add(reference.fileId)
      results.set(identity, reference)
      if (results.size > MAX_RECORDS) throw new Error('Account encryption-key binding count exceeds the safe limit.')
    }
    pageToken = data.nextPageToken
    if (!pageToken) return [...results.values()].sort((a, b) =>
      a.deviceId.localeCompare(b.deviceId) || a.registrationGeneration - b.registrationGeneration)
    if (pageTokens.has(pageToken) || page === MAX_PAGES - 1) {
      throw new Error('Google Drive account encryption-key pagination is incomplete or repeated.')
    }
    pageTokens.add(pageToken)
  }
  throw new Error('Google Drive account encryption-key listing could not be completed.')
}

export async function downloadGoogleDriveAccountDeviceEncryptionKeyBinding(input: {
  accessToken: string
  reference: GoogleDriveAccountDeviceEncryptionKeyBindingReference
  registration: GoogleDriveAccountDeviceRegistration
  signingBinding: GoogleDriveAccountDeviceCredentialBinding
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceEncryptionKeyBinding> {
  assertToken(input.accessToken)
  const reference = input.reference
  if (!UUID.test(reference.workspaceId) || !UUID.test(reference.deviceId) ||
      !UUID.test(reference.bindingId) || !Number.isSafeInteger(reference.registrationGeneration) ||
      reference.registrationGeneration < 1 || !DRIVE_ID.test(reference.fileId) || !HASH.test(reference.digest) ||
      reference.workspaceId !== input.registration.workspaceId ||
      reference.deviceId !== input.registration.deviceId ||
      reference.registrationGeneration !== input.registration.registrationGeneration) {
    throw new Error('Google Drive account encryption-key reference is invalid or does not match its registration.')
  }
  const fetcher = input.fetcher ?? fetch
  const url = new URL(API + '/files/' + encodeURIComponent(reference.fileId))
  url.searchParams.set('alt', 'media')
  const response = await fetcher(url, {
    headers: { authorization: 'Bearer ' + input.accessToken },
    signal: AbortSignal.timeout(15000)
  })
  await check(response, 'download')
  const binding = validateBinding(await readJson<unknown>(response), input.registration, input.signingBinding)
  if (binding.bindingId !== reference.bindingId || binding.workspaceId !== reference.workspaceId ||
      binding.deviceId !== reference.deviceId ||
      binding.registrationGeneration !== reference.registrationGeneration || digest(binding) !== reference.digest) {
    throw new Error('Downloaded Google Drive account encryption-key binding failed its identity or content integrity check.')
  }
  return binding
}

/** Publishes one immutable, signed X25519 public-key binding for this registered device. */
export async function publishGoogleDriveAccountDeviceEncryptionKeyBinding(input: {
  accessToken: string
  registration: GoogleDriveAccountDeviceRegistration
  signingBinding: GoogleDriveAccountDeviceCredentialBinding
  binding: GoogleDriveAccountDeviceEncryptionKeyBinding
  fetcher?: typeof fetch
}): Promise<GoogleDriveAccountDeviceEncryptionKeyBindingReference> {
  assertToken(input.accessToken)
  const fetcher = input.fetcher ?? fetch
  const binding = validateBinding(input.binding, input.registration, input.signingBinding)
  const contentDigest = digest(binding)
  const references = await listGoogleDriveAccountDeviceEncryptionKeyBindings({
    accessToken: input.accessToken, workspaceId: binding.workspaceId, fetcher
  })
  const matching = references.filter(reference =>
    reference.deviceId === binding.deviceId && reference.registrationGeneration === binding.registrationGeneration)
  if (matching.length > 1) throw new Error('Multiple account encryption-key bindings exist for one device registration. Sync is paused.')
  if (matching.length === 1) {
    const existing = matching[0]
    if (existing.bindingId !== binding.bindingId || existing.digest !== contentDigest) {
      throw new Error('A different immutable encryption key is already bound to this device registration. Recovery is required.')
    }
    await downloadGoogleDriveAccountDeviceEncryptionKeyBinding({
      accessToken: input.accessToken, reference: existing, registration: input.registration,
      signingBinding: input.signingBinding, fetcher
    })
    return existing
  }

  const boundary = 'bmc_device_encryption_key_' + contentDigest.slice(0, 24)
  const metadata = {
    name: fileName(binding), mimeType: 'application/json', parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT, workspaceId: binding.workspaceId,
      recordType: 'device-encryption-key-binding', deviceId: binding.deviceId,
      registrationGeneration: String(binding.registrationGeneration),
      bindingId: binding.bindingId, digest: contentDigest
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n')
  const body = Buffer.from(canonical(binding), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--')
  if (head.byteLength + body.byteLength + tail.byteLength > MAX_BYTES) {
    head.fill(0); body.fill(0); tail.fill(0)
    throw new Error('Account encryption-key binding exceeds the size limit.')
  }
  const multipart = Buffer.concat([head, body, tail])
  try {
    const url = new URL(UPLOAD + '/files')
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('fields', 'id,name,mimeType,appProperties,trashed')
    const response = await fetcher(url, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + input.accessToken, 'content-type': 'multipart/related; boundary=' + boundary },
      body: multipart,
      signal: AbortSignal.timeout(20000)
    })
    await check(response, 'upload')
    const uploaded = parseMetadata(await readJson<unknown>(response), binding.workspaceId)
    if (uploaded.deviceId !== binding.deviceId ||
        uploaded.registrationGeneration !== binding.registrationGeneration ||
        uploaded.bindingId !== binding.bindingId || uploaded.digest !== contentDigest) {
      throw new Error('Google Drive uploaded account encryption-key metadata does not match its signed identity.')
    }
    const confirmed = await listGoogleDriveAccountDeviceEncryptionKeyBindings({
      accessToken: input.accessToken, workspaceId: binding.workspaceId, fetcher
    })
    const exact = confirmed.filter(reference =>
      reference.deviceId === binding.deviceId && reference.registrationGeneration === binding.registrationGeneration)
    if (exact.length !== 1 || exact[0].fileId !== uploaded.fileId || exact[0].digest !== contentDigest) {
      throw new Error('Google Drive account encryption-key publication is ambiguous. Retry later.')
    }
    await downloadGoogleDriveAccountDeviceEncryptionKeyBinding({
      accessToken: input.accessToken, reference: exact[0], registration: input.registration,
      signingBinding: input.signingBinding, fetcher
    })
    return exact[0]
  } finally {
    multipart.fill(0); head.fill(0); body.fill(0); tail.fill(0)
  }
}
