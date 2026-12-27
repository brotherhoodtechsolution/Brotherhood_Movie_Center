import { randomUUID } from 'node:crypto'

const DRIVE_API = 'https://www.googleapis.com/drive/v3'
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3'
const WORKSPACE_FILE_NAME = 'brotherhood-movie-center-workspace-v1.json'
const WORKSPACE_MIME_TYPE = 'application/json'
const PRODUCT_ID = 'brotherhood-movie-center'
const MAX_RESPONSE_BYTES = 64 * 1024
const DRIVE_ID_PATTERN = /^[A-Za-z0-9_-]{10,256}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface GoogleDriveAutomaticWorkspace {
  fileId: string
  workspaceId: string
  protocolVersion: 1
  createdTime?: string
  /** True only when this call created and verified the workspace manifest. */
  created?: boolean
}

function assertToken(token: string): void {
  if (typeof token !== 'string' || token.length < 20 || token.length > 8192 || /[\r\n]/.test(token)) {
    throw new Error('Google Drive access token is invalid.')
  }
}

async function readJson<T>(response: Response): Promise<T> {
  const declaredLength = response.headers.get('content-length')
  if (declaredLength && (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_RESPONSE_BYTES)) {
    throw new Error('Google Drive workspace response exceeds the size limit.')
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Google Drive returned an empty workspace response.')
  const chunks: Buffer[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel()
        throw new Error('Google Drive workspace response exceeds the size limit.')
      }
      chunks.push(Buffer.from(value))
    }
    const bytes = Buffer.concat(chunks, total)
    try { return JSON.parse(bytes.toString('utf8')) as T }
    catch { throw new Error('Google Drive returned invalid workspace metadata.') }
    finally { bytes.fill(0) }
  } finally {
    for (const chunk of chunks) chunk.fill(0)
    reader.releaseLock()
  }
}

async function assertOk(response: Response, action: string): Promise<void> {
  if (response.ok) return
  const status = response.status
  try { await response.body?.cancel() } catch { /* response cleanup is best effort */ }
  if (status === 401) throw new Error('Google Drive authorization expired or was revoked. Reconnect the account.')
  if (status === 403) throw new Error('Google Drive denied access to its private application data area.')
  if (status === 429 || status >= 500) throw new Error('Google Drive is temporarily unavailable (HTTP ' + status + '). Retry later.')
  throw new Error('Google Drive workspace ' + action + ' failed (HTTP ' + status + ').')
}

function parseWorkspace(value: unknown): GoogleDriveAutomaticWorkspace {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Google Drive workspace metadata is invalid.')
  }
  const file = value as Record<string, unknown>
  const props = file.appProperties
  if (!props || typeof props !== 'object' || Array.isArray(props)) {
    throw new Error('Google Drive workspace properties are missing.')
  }
  const app = props as Record<string, unknown>
  if (typeof file.id !== 'string' || !DRIVE_ID_PATTERN.test(file.id) ||
      file.name !== WORKSPACE_FILE_NAME || file.mimeType !== WORKSPACE_MIME_TYPE ||
      app.productId !== PRODUCT_ID || app.protocolVersion !== '1' ||
      typeof app.workspaceId !== 'string' || !UUID_PATTERN.test(app.workspaceId) ||
      (file.trashed !== undefined && file.trashed !== false) ||
      (file.createdTime !== undefined &&
        (typeof file.createdTime !== 'string' || !Number.isFinite(Date.parse(file.createdTime))))) {
    throw new Error('Google Drive workspace metadata failed validation.')
  }
  return {
    fileId: file.id,
    workspaceId: app.workspaceId,
    protocolVersion: 1,
    ...(typeof file.createdTime === 'string' ? { createdTime: file.createdTime } : {})
  }
}

async function verifyWorkspaceManifest(
  workspace: GoogleDriveAutomaticWorkspace,
  accessToken: string,
  fetcher: typeof fetch
): Promise<void> {
  const url = new URL(DRIVE_API + '/files/' + encodeURIComponent(workspace.fileId))
  url.searchParams.set('alt', 'media')
  const response = await fetcher(url, {
    headers: { authorization: 'Bearer ' + accessToken },
    signal: AbortSignal.timeout(15_000)
  })
  await assertOk(response, 'manifest verification')
  const manifest = await readJson<unknown>(response)
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Google Drive workspace manifest is invalid.')
  }
  const value = manifest as Record<string, unknown>
  if (value.productId !== PRODUCT_ID || value.protocolVersion !== 1 ||
      value.workspaceId !== workspace.workspaceId ||
      typeof value.createdAt !== 'string' || !Number.isFinite(Date.parse(value.createdAt))) {
    throw new Error('Google Drive workspace manifest does not match its verified Drive metadata.')
  }
}

async function listWorkspaces(accessToken: string, fetcher: typeof fetch): Promise<GoogleDriveAutomaticWorkspace[]> {
  const url = new URL(DRIVE_API + '/files')
  url.searchParams.set('spaces', 'appDataFolder')
  url.searchParams.set('q', "name = '" + WORKSPACE_FILE_NAME + "' and 'appDataFolder' in parents and trashed = false")
  url.searchParams.set('pageSize', '10')
  url.searchParams.set('fields', 'nextPageToken,files(id,name,mimeType,appProperties,createdTime,trashed)')
  const response = await fetcher(url, {
    headers: { authorization: 'Bearer ' + accessToken },
    signal: AbortSignal.timeout(15_000)
  })
  await assertOk(response, 'discovery')
  const data = await readJson<{ files?: unknown; nextPageToken?: unknown }>(response)
  if (!Array.isArray(data.files) || data.files.length > 10 ||
      data.nextPageToken !== undefined) {
    throw new Error('Google Drive workspace discovery returned an invalid, oversized, or incomplete result.')
  }
  return data.files.map(parseWorkspace)
}

/**
 * Finds the account's single hidden workspace, creating it only when none exists.
 * Drive does not provide a uniqueness constraint: if concurrent first-time setup
 * creates duplicates, this function stops and asks for recovery instead of choosing one.
 */
export async function discoverOrCreateGoogleDriveAutomaticWorkspace(input: {
  accessToken: string
  expectedWorkspaceId?: string
  fetcher?: typeof fetch
}): Promise<GoogleDriveAutomaticWorkspace> {
  assertToken(input.accessToken)
  if (input.expectedWorkspaceId !== undefined && !UUID_PATTERN.test(input.expectedWorkspaceId)) {
    throw new Error('The saved Google Drive workspace identity is invalid.')
  }
  const fetcher = input.fetcher ?? fetch
  const existing = await listWorkspaces(input.accessToken, fetcher)
  if (existing.length > 1) {
    throw new Error('More than one Brotherhood Movie Center cloud workspace exists in this Google account. Automatic sync is paused to protect your data.')
  }
  if (existing.length === 1) {
    if (input.expectedWorkspaceId && existing[0].workspaceId !== input.expectedWorkspaceId) {
      assertGoogleDriveAutomaticWorkspaceMatchesSaved(input.expectedWorkspaceId, existing[0].workspaceId)
    }
    await verifyWorkspaceManifest(existing[0], input.accessToken, fetcher)
    return { ...existing[0], created: false }
  }
  if (input.expectedWorkspaceId) {
    throw new Error('The saved Google Drive workspace was not found in this account. The app will not create a replacement workspace or risk separating your business data.')
  }

  const workspaceId = randomUUID()
  const manifest = {
    productId: PRODUCT_ID,
    protocolVersion: 1,
    workspaceId,
    createdAt: new Date().toISOString()
  }
  const boundary = 'bmc_workspace_' + randomUUID().replace(/-/g, '')
  const metadata = {
    name: WORKSPACE_FILE_NAME,
    mimeType: WORKSPACE_MIME_TYPE,
    parents: ['appDataFolder'],
    appProperties: {
      productId: PRODUCT_ID,
      protocolVersion: '1',
      workspaceId
    }
  }
  const head = Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' +
    JSON.stringify(metadata) + '\r\n--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n', 'utf8')
  const payload = Buffer.from(JSON.stringify(manifest), 'utf8')
  const tail = Buffer.from('\r\n--' + boundary + '--', 'utf8')
  const body = Buffer.concat([head, payload, tail])
  try {
    const url = new URL(DRIVE_UPLOAD_API + '/files')
    url.searchParams.set('uploadType', 'multipart')
    url.searchParams.set('fields', 'id,name,mimeType,appProperties,createdTime,trashed')
    const response = await fetcher(url, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + input.accessToken,
        'content-type': 'multipart/related; boundary=' + boundary
      },
      body,
      signal: AbortSignal.timeout(20_000)
    })
    await assertOk(response, 'creation')
    const created = parseWorkspace(await readJson<unknown>(response))
    if (created.workspaceId !== workspaceId) {
      throw new Error('Google Drive created a workspace with an unexpected identity.')
    }

    // Re-list after creation to detect a concurrent first-time setup.
    const confirmed = await listWorkspaces(input.accessToken, fetcher)
    if (confirmed.length !== 1 || confirmed[0].fileId !== created.fileId ||
        confirmed[0].workspaceId !== created.workspaceId) {
      throw new Error('Google Drive workspace creation was concurrent or ambiguous. Automatic sync is paused; no workspace was selected.')
    }
    await verifyWorkspaceManifest(created, input.accessToken, fetcher)
    return { ...created, created: true }
  } finally {
    body.fill(0)
    head.fill(0)
    payload.fill(0)
    tail.fill(0)
  }
}

/** Prevents an account reconnect from silently switching an initialized local workspace. */
export function assertGoogleDriveAutomaticWorkspaceMatchesSaved(
  savedWorkspaceId: string | undefined,
  discoveredWorkspaceId: string
): void {
  if (savedWorkspaceId && savedWorkspaceId !== discoveredWorkspaceId) {
    throw new Error('This computer is already connected to a different Google Drive workspace. Disconnect the current account first; disconnecting only removes this computer\'s connection and does not delete cloud data.')
  }
}
