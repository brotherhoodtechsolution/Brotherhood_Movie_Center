import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { refreshGoogleDriveAccessToken } from './sync-google-drive-oauth.ts'

const TOKEN_SETTING = 'google_drive_refresh_token_encrypted'

/** Decrypts the OS-protected refresh token and obtains a short-lived Drive access token. */
export async function getGoogleDriveAccessToken(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  platform: NodeJS.Platform = process.platform,
  fetcher: typeof fetch = fetch
): Promise<string> {
  if (!['win32', 'darwin', 'linux'].includes(platform) ||
      !await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('OS-backed secure storage is unavailable; Google Drive sync is disabled.')
  }
  if (platform === 'linux' &&
      !['gnome_libsecret', 'gnome_keyring', 'gnome_any', 'kwallet', 'kwallet5', 'kwallet6'].includes(safeStorage.getSelectedStorageBackend())) {
    throw new Error('The selected secure-storage backend is not sufficiently protected.')
  }
  const row = db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get(TOKEN_SETTING) as { setting_value: string } | undefined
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
          .run(replacement.toString('base64'), TOKEN_SETTING)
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
