import { createHash, randomBytes } from 'node:crypto'

export const GOOGLE_DRIVE_DESKTOP_CLIENT_ID =
  '387652633630-8s24ni8n9b2b6bufhecli5rnur6o8938.apps.googleusercontent.com'
export const GOOGLE_DRIVE_PROJECT_NUMBER = '387652633630'
export const GOOGLE_DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
export const GOOGLE_DRIVE_APPDATA_SCOPE = 'https://www.googleapis.com/auth/drive.appdata'
export const GOOGLE_OPENID_SCOPE = 'openid'
export const GOOGLE_DRIVE_REQUIRED_SCOPES = [GOOGLE_DRIVE_FILE_SCOPE, GOOGLE_DRIVE_APPDATA_SCOPE] as const
export const GOOGLE_DRIVE_OAUTH_SCOPE = GOOGLE_DRIVE_REQUIRED_SCOPES.join(' ')

const AUTHORIZATION_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth'
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token'
const MAX_TOKEN_RESPONSE_BYTES = 32 * 1024

function getGoogleDriveClientSecret(): string | undefined {
  const value = process.env.GOOGLE_DRIVE_CLIENT_SECRET
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

export interface GoogleDriveOAuthRequest {
  state: string
  codeVerifier: string
  codeChallenge: string
  authorizationUrl: string
}

export interface GoogleDrivePickerCallback {
  authorizationCode: string
  pickedFileIds: string[]
}

export interface GoogleDriveOAuthTokens {
  accessToken: string
  refreshToken?: string
  expiresIn: number
  tokenType: 'Bearer'
  scope: string
}

function assertLoopbackRedirectUri(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error('Google Drive OAuth requires a valid loopback redirect URI.')
  }
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash ||
      !/^\/(?:[A-Za-z0-9_-]{1,64})?$/.test(url.pathname) ||
      !url.port || Number(url.port) < 1 || Number(url.port) > 65535) {
    throw new Error('Google Drive OAuth redirect URI must use an explicit local loopback address and port.')
  }
  return url
}

function assertClientId(clientId: string): void {
  if (typeof clientId !== 'string' || !/^[0-9]+-[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
    throw new Error('Google OAuth Desktop Client ID is invalid.')
  }
}

export function createGoogleDriveOAuthRequest(
  redirectUri: string,
  clientId = GOOGLE_DRIVE_DESKTOP_CLIENT_ID,
  options: { picker?: boolean } = {}
): GoogleDriveOAuthRequest {
  assertClientId(clientId)
  const redirect = assertLoopbackRedirectUri(redirectUri)
  const state = randomBytes(32).toString('base64url')
  const codeVerifier = randomBytes(32).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url')
  const authorization = new URL(AUTHORIZATION_ENDPOINT)
  authorization.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirect.toString(),
    response_type: 'code',
    scope: options.picker === false ? [...GOOGLE_DRIVE_REQUIRED_SCOPES, GOOGLE_OPENID_SCOPE].join(' ') : GOOGLE_DRIVE_OAUTH_SCOPE,
    access_type: 'offline',
    prompt: 'consent select_account',
    ...(options.picker === false ? {} : {
      trigger_onepick: 'true',
      allow_folder_selection: 'true'
    }),
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256'
  }).toString()
  return { state, codeVerifier, codeChallenge, authorizationUrl: authorization.toString() }
}

export interface GoogleDriveOAuthCallback {
  authorizationCode: string
}

export function parseGoogleDriveOAuthCallback(
  callbackUrl: string,
  expectedRedirectUri: string,
  expectedState: string
): GoogleDriveOAuthCallback {
  const expected = assertLoopbackRedirectUri(expectedRedirectUri)
  let actual: URL
  try {
    actual = new URL(callbackUrl)
  } catch {
    throw new Error('Google Drive authorization returned an invalid callback URL.')
  }
  if (actual.origin !== expected.origin || actual.pathname !== expected.pathname ||
      actual.username || actual.password || actual.hash) {
    throw new Error('Google Drive authorization callback did not match the local redirect URI.')
  }
  if (actual.searchParams.getAll('state').length !== 1 ||
      actual.searchParams.getAll('code').length !== 1 ||
      actual.searchParams.has('picked_file_ids')) {
    throw new Error('Google Drive account authorization callback contains ambiguous or unexpected parameters.')
  }
  const returnedState = actual.searchParams.get('state')
  if (!returnedState || returnedState !== expectedState) {
    throw new Error('Google Drive authorization state validation failed.')
  }
  const oauthError = actual.searchParams.get('error')
  if (oauthError) throw new Error('Google Drive authorization was not completed: ' + oauthError.slice(0, 80))
  const authorizationCode = actual.searchParams.get('code')
  if (!authorizationCode || authorizationCode.length > 4096 ||
      !/^[A-Za-z0-9/_=-]+$/.test(authorizationCode)) {
    throw new Error('Google Drive authorization callback did not contain a valid authorization code.')
  }
  return { authorizationCode }
}

export function parseGoogleDrivePickerCallback(
  callbackUrl: string,
  expectedRedirectUri: string,
  expectedState: string
): GoogleDrivePickerCallback {
  const expected = assertLoopbackRedirectUri(expectedRedirectUri)
  let actual: URL
  try {
    actual = new URL(callbackUrl)
  } catch {
    throw new Error('Google Drive authorization returned an invalid callback URL.')
  }
  if (actual.origin !== expected.origin || actual.pathname !== expected.pathname ||
      actual.username || actual.password || actual.hash) {
    throw new Error('Google Drive authorization callback did not match the local redirect URI.')
  }
  if (actual.searchParams.getAll('state').length !== 1 || actual.searchParams.getAll('code').length !== 1 || actual.searchParams.getAll('picked_file_ids').length > 1) {
    throw new Error('Google Drive authorization callback contains ambiguous parameters.')
  }
  const returnedState = actual.searchParams.get('state')
  if (!returnedState || returnedState !== expectedState) {
    throw new Error('Google Drive authorization state validation failed.')
  }
  const oauthError = actual.searchParams.get('error')
  if (oauthError) throw new Error('Google Drive authorization was not completed: ' + oauthError.slice(0, 80))
  const authorizationCode = actual.searchParams.get('code')
  if (!authorizationCode || authorizationCode.length > 4096 ||
      !/^[A-Za-z0-9/_=-]+$/.test(authorizationCode)) {
    throw new Error('Google Drive authorization callback did not contain a valid authorization code.')
  }
  const rawIds = actual.searchParams.get('picked_file_ids') ?? ''
  const pickedFileIds = rawIds ? rawIds.split(',') : []
  if (pickedFileIds.length !== 1 || pickedFileIds[0].length > 256 ||
      !/^[A-Za-z0-9_-]+$/.test(pickedFileIds[0])) {
    throw new Error('Select exactly one Google Drive folder for synchronization.')
  }
  return { authorizationCode, pickedFileIds }
}

function parseTokenResponse(value: unknown): GoogleDriveOAuthTokens {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Google OAuth returned an invalid token response.')
  }
  const data = value as Record<string, unknown>
  const returnedScope = typeof data.scope === 'string' ? data.scope : ''
  if (typeof data.access_token !== 'string' || data.access_token.length < 20 ||
      data.access_token.length > 8192 || data.token_type !== 'Bearer' ||
      !Number.isSafeInteger(data.expires_in) || Number(data.expires_in) < 60 ||
      !GOOGLE_DRIVE_REQUIRED_SCOPES.every((requiredScope) => returnedScope.split(/\s+/).includes(requiredScope)) ||
      (data.refresh_token !== undefined &&
        (typeof data.refresh_token !== 'string' || data.refresh_token.length > 8192))) {
    throw new Error('Google OAuth token response is missing required Drive authorization fields.')
  }
  return {
    accessToken: data.access_token,
    ...(typeof data.refresh_token === 'string' ? { refreshToken: data.refresh_token } : {}),
    expiresIn: Number(data.expires_in),
    tokenType: 'Bearer',
    scope: returnedScope
  }
}

async function requestToken(
  body: URLSearchParams,
  fetcher: typeof fetch
): Promise<GoogleDriveOAuthTokens> {
  const response = await fetcher(TOKEN_ENDPOINT, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    signal: AbortSignal.timeout(15_000)
  })
  const text = await response.text()
  if (text.length > MAX_TOKEN_RESPONSE_BYTES) {
    throw new Error('Google OAuth token response exceeded the allowed size.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error('Google OAuth returned an unreadable token response.')
  }
  if (!response.ok) {
    const details = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {}
    const errorCode = typeof details.error === 'string' && /^[a-z0-9_]{1,64}$/i.test(details.error)
      ? details.error
      : 'unknown_error'
    const description = typeof details.error_description === 'string'
      ? Array.from(details.error_description, (character) => {
        const code = character.charCodeAt(0)
        return code < 32 || code === 127 ? ' ' : character
      }).join('').replace(/\s+/g, ' ').trim().slice(0, 240)
      : ''
    throw new Error(
      'Google OAuth token request failed (HTTP ' + response.status + ', ' + errorCode + ').' +
      (description ? ' ' + description : '')
    )
  }
  return parseTokenResponse(parsed)
}

export async function exchangeGoogleDriveAuthorizationCode(
  input: {
    authorizationCode: string
    redirectUri: string
    codeVerifier: string
    clientId?: string
  },
  fetcher: typeof fetch = fetch
): Promise<GoogleDriveOAuthTokens> {
  assertClientId(input.clientId ?? GOOGLE_DRIVE_DESKTOP_CLIENT_ID)
  assertLoopbackRedirectUri(input.redirectUri)
  if (typeof input.authorizationCode !== 'string' || input.authorizationCode.length > 4096 ||
      typeof input.codeVerifier !== 'string' || !/^[A-Za-z0-9._~-]{43,128}$/.test(input.codeVerifier)) {
    throw new Error('Google OAuth authorization code or PKCE verifier is invalid.')
  }
  return requestToken(new URLSearchParams({
    client_id: input.clientId ?? GOOGLE_DRIVE_DESKTOP_CLIENT_ID,
    code: input.authorizationCode,
    code_verifier: input.codeVerifier,
    grant_type: 'authorization_code',
    redirect_uri: input.redirectUri,
    ...(getGoogleDriveClientSecret() ? { client_secret: getGoogleDriveClientSecret()! } : {})
  }), fetcher)
}

export async function fetchGoogleAccountSubject(
  accessToken: string,
  fetcher: typeof fetch = fetch
): Promise<string> {
  if (typeof accessToken !== 'string' || accessToken.length < 20 || accessToken.length > 8192) {
    throw new Error('Google account identity cannot be verified with an invalid access token.')
  }
  const response = await fetcher('https://openidconnect.googleapis.com/v1/userinfo', {
    headers: { authorization: 'Bearer ' + accessToken },
    signal: AbortSignal.timeout(15_000)
  })
  const text = await response.text()
  if (text.length > 16 * 1024) throw new Error('Google account identity response exceeded the allowed size.')
  if (!response.ok) throw new Error('Google account identity could not be verified. Reconnect and approve the account identity permission.')
  let value: unknown
  try { value = JSON.parse(text) } catch {
    throw new Error('Google account identity response was unreadable.')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Google account identity response was invalid.')
  }
  const subject = (value as Record<string, unknown>).sub
  if (typeof subject !== 'string' || subject.length < 1 || subject.length > 255 || !/^[\\x21-\\x7E]+$/.test(subject)) {
    throw new Error('Google did not return a valid stable account identifier.')
  }
  return subject
}

export function assertGoogleAccountSubjectMatchesSaved(
  savedSubject: string | undefined,
  authorizedSubject: string
): void {
  if (typeof authorizedSubject !== 'string' || authorizedSubject.length < 1 || authorizedSubject.length > 255 || !/^[\\x21-\\x7E]+$/.test(authorizedSubject)) {
    throw new Error('Google account identity is invalid.')
  }
  if (savedSubject && savedSubject !== authorizedSubject) {
    throw new Error('This computer is already connected to a different Google account. Disconnect the current account first; disconnecting does not delete local business data or cloud data.')
  }
}

export async function refreshGoogleDriveAccessToken(
  refreshToken: string,
  clientId = GOOGLE_DRIVE_DESKTOP_CLIENT_ID,
  fetcher: typeof fetch = fetch
): Promise<GoogleDriveOAuthTokens> {
  assertClientId(clientId)
  if (typeof refreshToken !== 'string' || refreshToken.length < 20 || refreshToken.length > 8192) {
    throw new Error('Stored Google Drive refresh token is invalid.')
  }
  const tokens = await requestToken(new URLSearchParams({
    client_id: clientId,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
    ...(getGoogleDriveClientSecret() ? { client_secret: getGoogleDriveClientSecret()! } : {})
  }), fetcher)
  return { ...tokens, refreshToken }
}
