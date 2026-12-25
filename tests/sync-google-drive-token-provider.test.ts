import assert from 'node:assert/strict'
import test from 'node:test'
import { getGoogleDriveAccessToken, getGoogleDriveAutomaticAccessToken } from '../src/main/database/sync-google-drive-token-provider.ts'
import type { SecureStorageAdapter } from '../src/main/database/sync-device-key-storage.ts'

const encrypted = Buffer.from('encrypted-refresh-token')
const refreshToken = 'refresh_token_value_long_enough_for_google_oauth'

function setup(
  options: { backend?: string; platform?: NodeJS.Platform; shouldReEncrypt?: boolean; settingName?: string } = {}
): {
  db: import('better-sqlite3').Database
  safeStorage: SecureStorageAdapter
  getUpdated: () => string
} {
  const settingName = options.settingName ?? 'google_drive_refresh_token_encrypted'
  const settings = new Map<string, string>([[settingName, encrypted.toString('base64')]])
  let updated = ''
  const db = {
    prepare: () => ({
      get: (key: string) => ({ setting_value: settings.get(key) }),
      run: (value: string, key: string) => { updated = value; settings.set(key, value) }
    })
  } as unknown as import('better-sqlite3').Database
  const safeStorage: SecureStorageAdapter = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => options.backend ?? 'gnome_libsecret',
    encryptStringAsync: async () => Buffer.from('replacement-encrypted-token'),
    decryptStringAsync: async (value) => {
      assert.deepEqual(value, encrypted)
      return { result: refreshToken, shouldReEncrypt: options.shouldReEncrypt ?? false }
    }
  }
  return { db, safeStorage, getUpdated: () => updated }
}

test('token provider decrypts refresh token, refreshes access token, and never returns refresh token', async () => {
  const fixture = setup()
  let body = ''
  const token = await getGoogleDriveAccessToken(fixture.db, fixture.safeStorage, 'linux', async (_url, init) => {
    body = String(init?.body)
    return new Response(JSON.stringify({
      access_token: 'new_google_access_token_value_long_enough',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata'
    }), { status: 200 })
  })
  assert.equal(token, 'new_google_access_token_value_long_enough')
  assert.match(body, /grant_type=refresh_token/)
  assert.match(body, /refresh_token=refresh_token_value_long_enough_for_google_oauth/)
})

test('token provider re-encrypts credentials when OS storage requests migration', async () => {
  const fixture = setup({ shouldReEncrypt: true })
  await getGoogleDriveAccessToken(fixture.db, fixture.safeStorage, 'linux', async () => new Response(JSON.stringify({
    access_token: 'new_google_access_token_value_long_enough',
    expires_in: 3600,
    token_type: 'Bearer',
    scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata'
  }), { status: 200 }))
  assert.equal(fixture.getUpdated(), Buffer.from('replacement-encrypted-token').toString('base64'))
})

test('token provider fails closed on weak Linux keyring and missing credentials', async () => {
  const weak = setup({ backend: 'basic_text' })
  await assert.rejects(getGoogleDriveAccessToken(weak.db, weak.safeStorage, 'linux'), /not sufficiently protected/)
  const missing = setup()
  const db = { prepare: () => ({ get: () => undefined }) } as unknown as import('better-sqlite3').Database
  await assert.rejects(getGoogleDriveAccessToken(db, missing.safeStorage, 'linux'), /not connected/)
})

test('automatic token provider reads the hidden-workspace account credential', async () => {
  const fixture = setup({ settingName: 'google_drive_auto_refresh_token_encrypted' })
  const token = await getGoogleDriveAutomaticAccessToken(fixture.db, fixture.safeStorage, 'linux', async (_url, init) => {
    assert.match(String(init?.body), /grant_type=refresh_token/)
    return new Response(JSON.stringify({
      access_token: 'automatic_google_access_token_long_enough',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata'
    }), { status: 200 })
  })
  assert.equal(token, 'automatic_google_access_token_long_enough')
})

test('automatic token provider does not fall back to the legacy folder credential', async () => {
  const fixture = setup()
  await assert.rejects(
    getGoogleDriveAutomaticAccessToken(fixture.db, fixture.safeStorage, 'linux'),
    /not connected/
  )
})
