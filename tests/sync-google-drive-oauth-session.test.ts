import assert from 'node:assert/strict'
import test from 'node:test'
import { authorizeGoogleDriveAccount, authorizeGoogleDriveFolder } from '../src/main/database/sync-google-drive-oauth-session.ts'

test('desktop Picker opens system browser, receives one folder, and exchanges PKCE code', async () => {
  let openedUrl = ''
  let tokenRequestBody = ''
  const result = await authorizeGoogleDriveFolder(async (url) => {
    openedUrl = url
    const authorization = new URL(url)
    assert.equal(authorization.searchParams.get('trigger_onepick'), 'true')
    assert.equal(authorization.searchParams.get('allow_folder_selection'), 'true')
    assert.equal(authorization.searchParams.get('mimetypes'), 'application/vnd.google-apps.folder')
    const redirectUri = authorization.searchParams.get('redirect_uri')
    assert.ok(redirectUri)
    const callback = new URL(redirectUri)
    callback.searchParams.set('state', authorization.searchParams.get('state')!)
    callback.searchParams.set('code', '4/0AbCdEfGhIjKlMnOpQrStUvWxYz')
    callback.searchParams.set('picked_file_ids', 'folder_123456789')
    const response = await fetch(callback)
    assert.equal(response.status, 200)
  }, async (_url, init) => {
    tokenRequestBody = String(init?.body)
    return new Response(JSON.stringify({
      access_token: 'access_token_value_that_is_long_enough',
      refresh_token: 'refresh_token_value_that_is_long_enough',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata'
    }), { status: 200 })
  })
  assert.ok(openedUrl.startsWith('https://accounts.google.com/o/oauth2/v2/auth?'))
  assert.equal(result.folderId, 'folder_123456789')
  assert.equal(result.tokens.refreshToken, 'refresh_token_value_that_is_long_enough')
  assert.equal(new URLSearchParams(tokenRequestBody).has('client_secret'), false)
})

test('desktop Picker rejects an invalid callback state and closes its listener', async () => {
  await assert.rejects(authorizeGoogleDriveFolder(async (url) => {
    const authorization = new URL(url)
    const callback = new URL(authorization.searchParams.get('redirect_uri')!)
    callback.searchParams.set('state', 'attacker-controlled-state')
    callback.searchParams.set('code', '4/0AbCdEfGhIjKlMnOpQrStUvWxYz')
    callback.searchParams.set('picked_file_ids', 'folder_123456789')
    const response = await fetch(callback)
    assert.equal(response.status, 400)
  }, async () => {
    throw new Error('Token exchange must not occur for invalid state')
  }), /state validation/)
})

test('account-only authorization does not invoke Drive Picker or request a folder', async () => {
  let openedUrl = ''
  let tokenRequestBody = ''
  const result = await authorizeGoogleDriveAccount(async (url) => {
    openedUrl = url
    const authorization = new URL(url)
    assert.equal(authorization.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata openid')
    assert.equal(authorization.searchParams.has('trigger_onepick'), false)
    assert.equal(authorization.searchParams.has('allow_folder_selection'), false)
    assert.equal(authorization.searchParams.has('mimetypes'), false)
    const redirectUri = authorization.searchParams.get('redirect_uri')
    assert.ok(redirectUri)
    const callback = new URL(redirectUri)
    callback.searchParams.set('state', authorization.searchParams.get('state')!)
    callback.searchParams.set('code', '4/0AbCdEfGhIjKlMnOpQrStUvWxYz')
    const response = await fetch(callback)
    assert.equal(response.status, 200)
  }, async (_url, init) => {
    if (String(_url) === 'https://openidconnect.googleapis.com/v1/userinfo') {
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer access_token_value_that_is_long_enough')
      return new Response(JSON.stringify({ sub: 'google-stable-subject-123' }), { status: 200 })
    }
    tokenRequestBody = String(init?.body)
    return new Response(JSON.stringify({
      access_token: 'access_token_value_that_is_long_enough',
      refresh_token: 'refresh_token_value_that_is_long_enough',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata openid'
    }), { status: 200 })
  })
  assert.ok(openedUrl.startsWith('https://accounts.google.com/o/oauth2/v2/auth?'))
  assert.equal(result.tokens.refreshToken, 'refresh_token_value_that_is_long_enough')
  assert.equal(result.googleSubject, 'google-stable-subject-123')
  assert.equal(new URLSearchParams(tokenRequestBody).has('client_secret'), false)
})

test('account-only authorization rejects callbacks containing Picker folder IDs', async () => {
  await assert.rejects(authorizeGoogleDriveAccount(async (url) => {
    const authorization = new URL(url)
    const callback = new URL(authorization.searchParams.get('redirect_uri')!)
    callback.searchParams.set('state', authorization.searchParams.get('state')!)
    callback.searchParams.set('code', '4/0AbCdEfGhIjKlMnOpQrStUvWxYz')
    callback.searchParams.set('picked_file_ids', 'folder_123456789')
    const response = await fetch(callback)
    assert.equal(response.status, 400)
  }, async () => {
    throw new Error('Token exchange must not occur for a Picker callback')
  }), /unexpected parameters/)
})
