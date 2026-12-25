import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { refreshGoogleDriveAccessToken } from './sync-google-drive-oauth.ts'

const TOKEN_SETTING = 'google_drive_refresh_token_encrypted'
const AUTOMATIC_TOKEN_SETTING = 'google_drive_auto_refresh_token_encrypted'

async function getAccessTokenForSetting(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  settingName: string,
  platform: NodeJS.Platform,
  fetcher: typeof fetch
): Promise<string> {
  if (!['win32', 'darwin', 'linux'].includes(platform) ||
      !await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('OS-backed secure storage is unavailable; Google Drive sync is disabled.')
  }
  if (platform === 'linux' &&
      !['gnome_libsecret', 'gnome_keyring', 'gnome_any', 'kwallet', 'kwallet5', 'kwallet6'].includes(safeStorage.getSelectedStorageBackend())) {
    throw new Error('The selected Linux keyring is not sufficiently protected.')
  }
  const row = db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get(settingName) as { setting_value: string } | undefined
  if (!row?.setting_value || row.setting_value.length > 32768 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(row.setting_value)) {
    throw new Error('Google Drive is not connected on this computer.')
  }
  const encrypted = Buffer.from(row.setting_value, 'base64')
  if (!encrypted.length || encrypted.toString('base64') !== row.setting_value) {
    encrypted.fill(0)
    throw new Error('Stored Google Drive credentials are corrupt; reconnect the account.')
  }
  let refreshToken: string
  try {
    const decrypted = await safeStorage.decryptStringAsync(encrypted)
    refreshToken = decrypted.result
    if (decrypted.shouldReEncrypt) {
      const replacement = await safeStorage.encryptStringAsync(refreshToken)
      try {
        db.prepare('UPDATE app_settings SET setting_value = ?, updated_at = CURRENT_TIMESTAMP WHERE setting_key = ?')
          .run(replacement.toString('base64'), settingName)
      } finally {
        replacement.fill(0)
      }
    }
  } finally {
    encrypted.fill(0)
  }
  try {
    const tokens = await refreshGoogleDriveAccessToken(refreshToken, undefined, fetcher)
    return tokens.accessToken
  } finally {
    refreshToken = ''
  }
}

/** Uses the legacy user-selected-folder credential while that workflow remains supported. */
export function getGoogleDriveAccessToken(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  platform: NodeJS.Platform = process.platform,
  fetcher: typeof fetch = fetch
): Promise<string> {
  return getAccessTokenForSetting(db, safeStorage, TOKEN_SETTING, platform, fetcher)
}

/** Refreshes the account-only OAuth credential used by the hidden automatic workspace. */
export function getGoogleDriveAutomaticAccessToken(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  platform: NodeJS.Platform = process.platform,
  fetcher: typeof fetch = fetch
): Promise<string> {
  return getAccessTokenForSetting(db, safeStorage, AUTOMATIC_TOKEN_SETTING, platform, fetcher)
}
