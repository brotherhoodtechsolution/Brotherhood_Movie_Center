import assert from 'node:assert/strict'
import test from 'node:test'
import {
  GOOGLE_DRIVE_APPDATA_SCOPE,
  GOOGLE_DRIVE_OAUTH_SCOPE,
  GOOGLE_DRIVE_PROJECT_NUMBER,
  GOOGLE_OPENID_SCOPE,
  assertGoogleAccountSubjectMatchesSaved,
  fetchGoogleAccountSubject,
  createGoogleDriveOAuthRequest,
  exchangeGoogleDriveAuthorizationCode,
  parseGoogleDrivePickerCallback,
  refreshGoogleDriveAccessToken
} from '../src/main/database/sync-google-drive-oauth.ts'

const redirectUri = 'http://127.0.0.1:49152/oauth2callback'

test('Google Drive OAuth request uses desktop PKCE and the least-privilege Picker flow', () => {
  const request = createGoogleDriveOAuthRequest(redirectUri)
  const url = new URL(request.authorizationUrl)
  assert.equal(url.origin + url.pathname, 'https://accounts.google.com/o/oauth2/v2/auth')
  assert.equal(url.searchParams.get('client_id'), '387652633630-8s24ni8n9b2b6bufhecli5rnur6o8938.apps.googleusercontent.com')
  assert.equal(url.searchParams.get('scope'), GOOGLE_DRIVE_OAUTH_SCOPE)
  assert.ok(url.searchParams.get('scope')?.split(' ').includes(GOOGLE_DRIVE_APPDATA_SCOPE))
  assert.equal(url.searchParams.get('redirect_uri'), redirectUri)
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('access_type'), 'offline')
  assert.equal(url.searchParams.get('prompt'), 'consent select_account')
  assert.equal(url.searchParams.get('trigger_onepick'), 'true')
  assert.equal(url.searchParams.get('allow_folder_selection'), 'true')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(request.codeVerifier.length, 43)
  assert.equal(request.codeChallenge.length, 43)
  assert.equal(request.state.length, 43)
  assert.equal(GOOGLE_DRIVE_PROJECT_NUMBER, '387652633630')
})

test('account-only Google OAuth requests OpenID identity without changing the legacy Picker scope', () => {
  const accountRequest = new URL(createGoogleDriveOAuthRequest(redirectUri, undefined, { picker: false }).authorizationUrl)
  const scopes = accountRequest.searchParams.get('scope')?.split(' ') ?? []
  assert.ok(scopes.includes(GOOGLE_OPENID_SCOPE))
  assert.ok(scopes.includes(GOOGLE_DRIVE_APPDATA_SCOPE))
  assert.ok(scopes.includes('https://www.googleapis.com/auth/drive.file'))
  const pickerRequest = new URL(createGoogleDriveOAuthRequest(redirectUri).authorizationUrl)
  assert.equal(pickerRequest.searchParams.get('scope')?.split(' ').includes(GOOGLE_OPENID_SCOPE), false)
})

test('Google account identity uses the stable subject and rejects malformed responses', async () => {
  const subject = await fetchGoogleAccountSubject('access_token_value_that_is_long_enough', async (input, init) => {
    assert.equal(String(input), 'https://openidconnect.googleapis.com/v1/userinfo')
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer access_token_value_that_is_long_enough')
    return new Response(JSON.stringify({ sub: 'google-stable-subject-123' }), { status: 200 })
  })
  assert.equal(subject, 'google-stable-subject-123')
  assert.doesNotThrow(() => assertGoogleAccountSubjectMatchesSaved(undefined, subject))
  assert.doesNotThrow(() => assertGoogleAccountSubjectMatchesSaved(subject, subject))
  assert.throws(() => assertGoogleAccountSubjectMatchesSaved(subject, 'another-google-subject'), /different Google account/)
  await assert.rejects(fetchGoogleAccountSubject('access_token_value_that_is_long_enough', async () =>
    new Response(JSON.stringify({ sub: '' }), { status: 200 })), /stable account identifier/)
})

test('Google Drive OAuth rejects non-loopback redirect URIs', () => {
  assert.throws(() => createGoogleDriveOAuthRequest('https://example.com/callback'), /loopback/)
  assert.throws(() => createGoogleDriveOAuthRequest('http://0.0.0.0:49152/callback'), /loopback/)
  assert.throws(() => createGoogleDriveOAuthRequest('http://127.0.0.1/callback'), /loopback/)
})

test('Google Picker callback validates exact redirect, state, and a single selected folder', () => {
  const request = createGoogleDriveOAuthRequest(redirectUri)
  const callback = new URL(redirectUri)
  callback.searchParams.set('state', request.state)
  callback.searchParams.set('code', '4/0AbCdEfGhIjKlMnOpQrStUvWxYz')
  callback.searchParams.set('picked_file_ids', 'folder_123456789')
  const parsed = parseGoogleDrivePickerCallback(callback.toString(), redirectUri, request.state)
  assert.equal(parsed.authorizationCode, '4/0AbCdEfGhIjKlMnOpQrStUvWxYz')
  assert.deepEqual(parsed.pickedFileIds, ['folder_123456789'])
})

test('Google Picker callback rejects state mismatch, other hosts, and multiple selections', () => {
  const request = createGoogleDriveOAuthRequest(redirectUri)
  const callback = new URL(redirectUri)
  callback.searchParams.set('state', 'wrong-state')
  callback.searchParams.set('code', '4/0AbCdEfGhIjKlMnOpQrStUvWxYz')
  callback.searchParams.set('picked_file_ids', 'folder_123456789')
  assert.throws(() => parseGoogleDrivePickerCallback(callback.toString(), redirectUri, request.state), /state/)
  callback.searchParams.set('state', request.state)
  callback.hostname = 'example.com'
  assert.throws(() => parseGoogleDrivePickerCallback(callback.toString(), redirectUri, request.state), /redirect URI/)
  callback.hostname = '127.0.0.1'
  callback.searchParams.set('picked_file_ids', 'folder_123456789,folder_987654321')
  assert.throws(() => parseGoogleDrivePickerCallback(callback.toString(), redirectUri, request.state), /exactly one/)
})

test('Google Picker callback rejects duplicate security parameters', () => {
  const request = createGoogleDriveOAuthRequest(redirectUri)
  const callback = new URL(redirectUri)
  callback.searchParams.append('state', request.state)
  callback.searchParams.append('state', request.state)
  callback.searchParams.set('code', '4/0AbCdEfGhIjKlMnOpQrStUvWxYz')
  callback.searchParams.set('picked_file_ids', 'folder_123456789')
  assert.throws(() => parseGoogleDrivePickerCallback(callback.toString(), redirectUri, request.state), /ambiguous/)
})

test('Google OAuth code exchange validates token response and does not require a client secret', async () => {
  let requestBody = ''
  const tokens = await exchangeGoogleDriveAuthorizationCode({
    authorizationCode: '4/0AbCdEfGhIjKlMnOpQrStUvWxYz',
    redirectUri,
    codeVerifier: 'a'.repeat(43)
  }, async (_input, init) => {
    requestBody = String(init?.body)
    return new Response(JSON.stringify({
      access_token: 'access_token_value_that_is_long_enough',
      refresh_token: 'refresh_token_value_that_is_long_enough',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: GOOGLE_DRIVE_OAUTH_SCOPE
    }), { status: 200 })
  })
  assert.equal(tokens.accessToken, 'access_token_value_that_is_long_enough')
  assert.equal(tokens.refreshToken, 'refresh_token_value_that_is_long_enough')
  assert.equal(new URLSearchParams(requestBody).has('client_secret'), false)
  assert.equal(new URLSearchParams(requestBody).get('code_verifier'), 'a'.repeat(43))
})

test('Google OAuth rejects missing Drive scope and preserves refresh token on refresh', async () => {
  await assert.rejects(
    exchangeGoogleDriveAuthorizationCode({
      authorizationCode: '4/0AbCdEfGhIjKlMnOpQrStUvWxYz',
      redirectUri,
      codeVerifier: 'a'.repeat(43)
    }, async () => new Response(JSON.stringify({
      access_token: 'access_token_value_that_is_long_enough',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'openid'
    }), { status: 200 })),
    /Drive authorization/
  )
  const refreshed = await refreshGoogleDriveAccessToken(
    'refresh_token_value_that_is_long_enough',
    undefined,
    async () => new Response(JSON.stringify({
      access_token: 'new_access_token_value_that_is_long_enough',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: GOOGLE_DRIVE_OAUTH_SCOPE
    }), { status: 200 })
  )
  assert.equal(refreshed.refreshToken, 'refresh_token_value_that_is_long_enough')
});
