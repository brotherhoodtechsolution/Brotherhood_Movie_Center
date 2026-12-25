import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/
const SETTING_PREFIX = 'sync_bootstrap_pairing_secret:'

interface PairingSecretEnvelope {
  version: 1
  localDeviceId: string
  peerDeviceId: string
  peerFingerprint: string
  sessionKeyBase64: string
}

function localDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID_PATTERN.test(row.setting_value)) {
    throw new Error('Local synchronization identity is unavailable.')
  }
  return row.setting_value
}

async function assertSecureStorage(
  safeStorage: SecureStorageAdapter,
  platform: NodeJS.Platform
): Promise<void> {
  if (!['win32', 'darwin', 'linux'].includes(platform) ||
      !await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('OS-backed secure storage is unavailable. Bootstrap pairing secrets cannot be persisted.')
  }
  if (platform === 'linux' &&
      !['gnome_libsecret', 'gnome_keyring', 'gnome_any', 'kwallet', 'kwallet5', 'kwallet6'].includes(safeStorage.getSelectedStorageBackend())) {
    throw new Error('The selected secure-storage backend is not sufficiently protected.')
  }
}

/**
 * Persists the authenticated X25519 pairing secret encrypted by this computer's
 * OS key store. The secret is not usable until the peer's exact credential is
 * administrator-approved. It is stored separately from LAN transport keys.
 */
export async function storeBootstrapPairingSecret(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  peerDeviceId: string,
  peerFingerprint: string,
  sessionKey: Uint8Array,
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  if (!UUID_PATTERN.test(peerDeviceId) || !FINGERPRINT_PATTERN.test(peerFingerprint) ||
      !(sessionKey instanceof Uint8Array) || sessionKey.byteLength !== 32) {
    throw new Error('Authenticated bootstrap pairing secret is invalid.')
  }
  await assertSecureStorage(safeStorage, platform)
  const envelope: PairingSecretEnvelope = {
    version: 1,
    localDeviceId: localDeviceId(db),
    peerDeviceId,
    peerFingerprint,
    sessionKeyBase64: Buffer.from(sessionKey).toString('base64')
  }
  const encrypted = await safeStorage.encryptStringAsync(JSON.stringify(envelope))
  if (!Buffer.isBuffer(encrypted) || encrypted.length === 0 || encrypted.length > 16 * 1024) {
    encrypted?.fill?.(0)
    throw new Error('OS secure storage did not return valid encrypted pairing data.')
  }
  try {
    db.prepare(`
      INSERT INTO app_settings (setting_key, setting_value, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(setting_key) DO UPDATE SET
        setting_value = excluded.setting_value,
        updated_at = CURRENT_TIMESTAMP
    `).run(SETTING_PREFIX + peerDeviceId, encrypted.toString('base64'))
  } finally {
    encrypted.fill(0)
  }
}

/**
 * Releases a stored pairing secret only while the same peer device and exact
 * Ed25519 credential are active. Pending, revoked, replaced, or mismatched
 * credentials cannot retrieve it.
 */
export async function getApprovedBootstrapPairingSecret(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  peerDeviceId: string,
  platform: NodeJS.Platform = process.platform
): Promise<Buffer> {
  if (!UUID_PATTERN.test(peerDeviceId)) throw new Error('Bootstrap peer identity is invalid.')
  await assertSecureStorage(safeStorage, platform)
  const localId = localDeviceId(db)
  const peer = db.prepare(`
    SELECT d.status AS deviceStatus, c.status AS credentialStatus,
      c.key_fingerprint_sha256 AS fingerprint
    FROM devices d
    JOIN device_credentials c ON c.device_id = d.id
    WHERE d.id = ? AND c.status = 'active' AND d.status = 'active'
    ORDER BY c.activated_at DESC, c.credential_id DESC
    LIMIT 1
  `).get(peerDeviceId) as {
    deviceStatus: string; credentialStatus: string; fingerprint: string
  } | undefined
  if (!peer || peer.deviceStatus !== 'active' || peer.credentialStatus !== 'active' ||
      !FINGERPRINT_PATTERN.test(peer.fingerprint)) {
    throw new Error('Bootstrap pairing secret is unavailable until this peer is approved.')
  }
  const row = db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?')
    .get(SETTING_PREFIX + peerDeviceId) as { setting_value: string } | undefined
  if (!row?.setting_value || row.setting_value.length > 32768 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(row.setting_value)) {
    throw new Error('No valid bootstrap pairing secret is stored for this peer.')
  }
  const encrypted = Buffer.from(row.setting_value, 'base64')
  if (!encrypted.length || encrypted.toString('base64') !== row.setting_value) {
    encrypted.fill(0)
    throw new Error('Stored bootstrap pairing secret is corrupt.')
  }
  let decrypted: { result: string; shouldReEncrypt: boolean }
  try {
    decrypted = await safeStorage.decryptStringAsync(encrypted)
  } catch {
    throw new Error('Stored bootstrap pairing secret cannot be decrypted by this computer.')
  } finally {
    encrypted.fill(0)
  }
  let envelope: PairingSecretEnvelope
  try {
    const parsed: unknown = JSON.parse(decrypted.result)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid envelope')
    }
    envelope = parsed as PairingSecretEnvelope
  } catch {
    throw new Error('Stored bootstrap pairing secret has an invalid format.')
  }
  if (envelope.version !== 1 || envelope.localDeviceId !== localId ||
      envelope.peerDeviceId !== peerDeviceId || envelope.peerFingerprint !== peer.fingerprint ||
      typeof envelope.sessionKeyBase64 !== 'string' ||
      !/^[A-Za-z0-9+/]{43}=$/.test(envelope.sessionKeyBase64)) {
    throw new Error('Stored bootstrap pairing secret does not match the approved peer identity.')
  }
  const key = Buffer.from(envelope.sessionKeyBase64, 'base64')
  if (key.length !== 32 || key.toString('base64') !== envelope.sessionKeyBase64) {
    key.fill(0)
    throw new Error('Stored bootstrap pairing secret has an invalid key length.')
  }
  if (decrypted.shouldReEncrypt) {
    const replacement = await safeStorage.encryptStringAsync(decrypted.result)
    try {
      db.prepare('UPDATE app_settings SET setting_value = ?, updated_at = CURRENT_TIMESTAMP WHERE setting_key = ?')
        .run(replacement.toString('base64'), SETTING_PREFIX + peerDeviceId)
    } finally {
      replacement.fill(0)
    }
  }
  return key
}

export function deleteBootstrapPairingSecret(db: Database.Database, peerDeviceId: string): void {
  if (!UUID_PATTERN.test(peerDeviceId)) throw new Error('Bootstrap peer identity is invalid.')
  db.prepare('DELETE FROM app_settings WHERE setting_key = ?').run(SETTING_PREFIX + peerDeviceId)
}
