import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'

const PREFIX = 'sync_bootstrap_upload_session:'
const MAX_ENCRYPTED_BYTES = 16 * 1024
const MAX_SESSION_AGE_MS = 6 * 24 * 60 * 60 * 1000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/

export interface BootstrapUploadSessionBinding {
  snapshotId: string
  sourceDeviceId: string
  recipientDeviceId: string
  transferSha256: string
  totalBytes: number
}

interface StoredSession extends BootstrapUploadSessionBinding {
  version: 1
  sessionUrl: string
  createdAt: string
}

function settingKey(snapshotId: string): string {
  if (!UUID.test(snapshotId)) throw new Error('Bootstrap upload session snapshot identity is invalid.')
  return PREFIX + snapshotId
}

function localDeviceId(db: Database.Database): string {
  const row = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as
    { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) throw new Error('Local synchronization identity is unavailable.')
  return row.setting_value
}

function validateBinding(value: BootstrapUploadSessionBinding): void {
  if (!value || !UUID.test(value.snapshotId) || !UUID.test(value.sourceDeviceId) ||
      !UUID.test(value.recipientDeviceId) || value.sourceDeviceId === value.recipientDeviceId ||
      !SHA256.test(value.transferSha256) || !Number.isSafeInteger(value.totalBytes) ||
      value.totalBytes < 1 || value.totalBytes > 352 * 1024 * 1024) {
    throw new Error('Bootstrap upload session binding is invalid.')
  }
}

function validateSessionUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length < 20 || value.length > 8192) {
    throw new Error('Stored Google Drive upload session is invalid.')
  }
  let url: URL
  try { url = new URL(value) } catch { throw new Error('Stored Google Drive upload session is invalid.') }
  if (url.protocol !== 'https:' || !/(^|\.)googleapis\.com$/i.test(url.hostname) ||
      url.username || url.password || url.hash) {
    throw new Error('Stored Google Drive upload session is unsafe.')
  }
  return url.toString()
}

async function assertSecureStorage(safeStorage: SecureStorageAdapter): Promise<void> {
  if (!await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('OS-backed secure storage is unavailable; bootstrap upload recovery is disabled.')
  }
  if (process.platform === 'linux' &&
      !['gnome_libsecret', 'gnome_keyring', 'gnome_any', 'kwallet', 'kwallet5', 'kwallet6'].includes(safeStorage.getSelectedStorageBackend())) {
    throw new Error('The selected secure-storage backend is not sufficiently protected.')
  }
}

/** Stores the resumable bearer URL only as OS-encrypted ciphertext, bound to the exact transfer. */
export async function saveBootstrapUploadSession(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  binding: BootstrapUploadSessionBinding
  sessionUrl: string
  createdAt?: string
}): Promise<void> {
  validateBinding(input.binding)
  if (localDeviceId(input.db) !== input.binding.sourceDeviceId) throw new Error('Bootstrap upload session belongs to a different local source device.')
  const sessionUrl = validateSessionUrl(input.sessionUrl)
  const createdAt = input.createdAt ?? new Date().toISOString()
  if (!Number.isFinite(Date.parse(createdAt)) || Date.parse(createdAt) > Date.now() + 60_000) {
    throw new Error('Bootstrap upload session creation time is invalid.')
  }
  await assertSecureStorage(input.safeStorage)
  const envelope: StoredSession = { version: 1, ...input.binding, sessionUrl, createdAt }
  const encrypted = await input.safeStorage.encryptStringAsync(JSON.stringify(envelope))
  if (!Buffer.isBuffer(encrypted) || encrypted.length < 1 || encrypted.length > MAX_ENCRYPTED_BYTES) {
    encrypted?.fill?.(0)
    throw new Error('OS secure storage did not return valid encrypted upload-session data.')
  }
  try {
    input.db.prepare(`
      INSERT INTO app_settings (setting_key, setting_value, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(setting_key) DO UPDATE SET
        setting_value = excluded.setting_value, updated_at = CURRENT_TIMESTAMP
    `).run(settingKey(input.binding.snapshotId), encrypted.toString('base64'))
  } finally {
    encrypted.fill(0)
  }
}

/** Decrypts only a fresh session whose entire source/peer/snapshot/digest/size binding matches. */
export async function getBootstrapUploadSession(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  binding: BootstrapUploadSessionBinding
}): Promise<string | null> {
  validateBinding(input.binding)
  if (localDeviceId(input.db) !== input.binding.sourceDeviceId) throw new Error('Bootstrap upload session belongs to a different local source device.')
  await assertSecureStorage(input.safeStorage)
  const key = settingKey(input.binding.snapshotId)
  const row = input.db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?').get(key) as
    { setting_value: string } | undefined
  if (!row) return null
  if (row.setting_value.length > 32768 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(row.setting_value)) {
    throw new Error('Stored Google Drive upload session ciphertext is corrupt.')
  }
  const encrypted = Buffer.from(row.setting_value, 'base64')
  if (!encrypted.length || encrypted.toString('base64') !== row.setting_value) {
    encrypted.fill(0)
    throw new Error('Stored Google Drive upload session ciphertext is corrupt.')
  }
  let decrypted: { result: string; shouldReEncrypt: boolean }
  try { decrypted = await input.safeStorage.decryptStringAsync(encrypted) }
  catch { throw new Error('Stored Google Drive upload session cannot be decrypted by this computer.') }
  finally { encrypted.fill(0) }

  let parsed: unknown
  try { parsed = JSON.parse(decrypted.result) as unknown }
  catch { throw new Error('Stored Google Drive upload session has an invalid format.') }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stored Google Drive upload session has an invalid format.')
  }
  const stored = parsed as StoredSession
  if (stored.version !== 1 || stored.snapshotId !== input.binding.snapshotId ||
      stored.sourceDeviceId !== input.binding.sourceDeviceId ||
      stored.recipientDeviceId !== input.binding.recipientDeviceId ||
      stored.transferSha256 !== input.binding.transferSha256 ||
      stored.totalBytes !== input.binding.totalBytes ||
      typeof stored.createdAt !== 'string' || !Number.isFinite(Date.parse(stored.createdAt))) {
    throw new Error('Stored Google Drive upload session does not match the prepared transfer.')
  }
  const age = Date.now() - Date.parse(stored.createdAt)
  if (age < -60_000 || age > MAX_SESSION_AGE_MS) {
    input.db.prepare('DELETE FROM app_settings WHERE setting_key = ?').run(key)
    return null
  }
  const sessionUrl = validateSessionUrl(stored.sessionUrl)
  if (decrypted.shouldReEncrypt) {
    const rotated = await input.safeStorage.encryptStringAsync(decrypted.result)
    if (!Buffer.isBuffer(rotated) || rotated.length < 1 || rotated.length > MAX_ENCRYPTED_BYTES) {
      rotated?.fill?.(0)
      throw new Error('OS secure storage did not return valid rotated upload-session data.')
    }
    try {
      input.db.prepare('UPDATE app_settings SET setting_value = ?, updated_at = CURRENT_TIMESTAMP WHERE setting_key = ?')
        .run(rotated.toString('base64'), key)
    } finally { rotated.fill(0) }
  }
  return sessionUrl
}

/** Removes encrypted resumable-session capability after completion or explicit cancellation. */
export function clearBootstrapUploadSession(db: Database.Database, snapshotId: string): void {
  db.prepare('DELETE FROM app_settings WHERE setting_key = ?').run(settingKey(snapshotId))
}
