import type Database from 'better-sqlite3'
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  type KeyObject
} from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'

const FILE_NAME = 'account-encryption-key.json'
const MAX_FILE_BYTES = 16 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const LINUX_BACKENDS = ['gnome_libsecret', 'gnome_keyring', 'gnome_any', 'kwallet', 'kwallet5', 'kwallet6']

interface StoredKeyEnvelope {
  version: 1
  algorithm: 'X25519'
  deviceId: string
  publicKeyDerBase64: string
  encryptedPrivateKeyBase64: string
}

export interface LocalAccountEncryptionKeyInfo {
  deviceId: string
  publicKeyDerBase64: string
  keyFingerprintSha256: string
  storage: 'electron-safe-storage'
}

async function assertSecureStorage(safeStorage: SecureStorageAdapter, platform: NodeJS.Platform): Promise<void> {
  if (!await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('OS-backed secure storage is unavailable. Account encryption is disabled.')
  }
  if (platform === 'linux') {
    if (!LINUX_BACKENDS.includes(safeStorage.getSelectedStorageBackend())) {
      throw new Error('The selected secure-storage backend is not sufficiently protected. Account encryption is disabled.')
    }
  } else if (platform !== 'win32' && platform !== 'darwin') {
    throw new Error('This operating system does not have a supported secure-storage provider.')
  }
}

function storedKeyFingerprint(db: Database.Database, deviceId: string): string | undefined {
  const row = db.prepare(`
    SELECT public_key_fingerprint_sha256 AS fingerprint
    FROM sync_account_encryption_key_state
    WHERE device_id = ? AND protocol_version = 1
  `).get(deviceId) as { fingerprint: string } | undefined
  return row?.fingerprint
}

function localDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !UUID.test(row.setting_value)) {
    throw new Error('Local device identity is missing or invalid.')
  }
  const device = db.prepare('SELECT status FROM devices WHERE id = ?').get(row.setting_value) as
    { status: string } | undefined
  if (!device || device.status !== 'active') {
    throw new Error('Local device is not active. Account encryption key access is blocked.')
  }
  return row.setting_value
}

function publicKeyInfo(encoded: string): { key: KeyObject; fingerprint: string } {
  if (typeof encoded !== 'string' || encoded.length > 2048 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error('Account encryption public key encoding is invalid.')
  }
  const der = Buffer.from(encoded, 'base64')
  if (!der.length || der.toString('base64') !== encoded) {
    der.fill(0)
    throw new Error('Account encryption public key encoding is invalid.')
  }
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'x25519') throw new Error('Account encryption public key must use X25519.')
    return { key, fingerprint: createHash('sha256').update(der).digest('hex') }
  } finally {
    der.fill(0)
  }
}


function safeDirectory(directory: string, platform: NodeJS.Platform): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Account encryption key directory is not a safe directory.')
  if (platform !== 'win32') chmodSync(directory, 0o700)
}

function readEnvelope(filePath: string, deviceId: string, platform: NodeJS.Platform): StoredKeyEnvelope | null {
  if (!existsSync(filePath)) return null
  const stat = lstatSync(filePath)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) {
    throw new Error('Stored account encryption key file is not a valid regular file.')
  }
  if (platform !== 'win32') chmodSync(filePath, 0o600)
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(filePath, 'utf8')) } catch {
    throw new Error('Stored account encryption key file is corrupt.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stored account encryption key envelope is invalid.')
  }
  const value = parsed as Record<string, unknown>
  if (Object.keys(value).sort().join(',') !==
      ['version', 'algorithm', 'deviceId', 'publicKeyDerBase64', 'encryptedPrivateKeyBase64'].sort().join(',') ||
      value.version !== 1 || value.algorithm !== 'X25519' || value.deviceId !== deviceId ||
      typeof value.publicKeyDerBase64 !== 'string' ||
      typeof value.encryptedPrivateKeyBase64 !== 'string' ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.encryptedPrivateKeyBase64)) {
    throw new Error('Stored account encryption key envelope has an unsupported or mismatched format.')
  }
  const encrypted = Buffer.from(value.encryptedPrivateKeyBase64, 'base64')
  try {
    if (!encrypted.length || encrypted.toString('base64') !== value.encryptedPrivateKeyBase64) {
      throw new Error('Stored account encryption private-key ciphertext is invalid.')
    }
  } finally { encrypted.fill(0) }
  publicKeyInfo(value.publicKeyDerBase64)
  return value as unknown as StoredKeyEnvelope
}

function persist(directory: string, envelope: StoredKeyEnvelope, platform: NodeJS.Platform, replace = false): void {
  const path = join(directory, FILE_NAME)
  if (existsSync(path) && !replace) throw new Error('Account encryption key file already exists; refusing to replace it.')
  const content = JSON.stringify(envelope)
  if (Buffer.byteLength(content, 'utf8') > MAX_FILE_BYTES) throw new Error('Account encryption key envelope is unexpectedly large.')
  const temporary = join(directory, '.account-encryption-' + randomUUID() + '.tmp')
  try {
    writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    renameSync(temporary, path)
    if (platform !== 'win32') chmodSync(path, 0o600)
  } catch (error) {
    try { if (existsSync(temporary)) unlinkSync(temporary) } catch { /* Preserve original error. */ }
    throw error
  }
}

async function decryptAndValidate(
  envelope: StoredKeyEnvelope,
  safeStorage: SecureStorageAdapter
): Promise<{ privateKey: KeyObject; rotatedCiphertext?: string }> {
  const ciphertext = Buffer.from(envelope.encryptedPrivateKeyBase64, 'base64')
  let decrypted: { result: string; shouldReEncrypt: boolean }
  try {
    decrypted = await safeStorage.decryptStringAsync(ciphertext)
  } catch (error) {
    throw new Error('Account encryption private key cannot be decrypted by this computer. Device recovery is required.', { cause: error })
  } finally { ciphertext.fill(0) }
  let privateKey: KeyObject
  try { privateKey = createPrivateKey(decrypted.result) } catch {
    throw new Error('Decrypted account encryption private key is invalid.')
  }
  if (privateKey.asymmetricKeyType !== 'x25519') throw new Error('Decrypted account encryption private key is not X25519.')
  const derived = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
  const expected = Buffer.from(envelope.publicKeyDerBase64, 'base64')
  try {
    if (!derived.equals(expected)) throw new Error('Stored account encryption public and private keys do not match.')
  } finally { expected.fill(0) }
  if (!decrypted.shouldReEncrypt) return { privateKey }
  const rotated = await safeStorage.encryptStringAsync(decrypted.result)
  if (!Buffer.isBuffer(rotated) || rotated.length === 0) throw new Error('OS secure storage could not rotate the account encryption key.')
  try { return { privateKey, rotatedCiphertext: rotated.toString('base64') } } finally { rotated.fill(0) }
}

function mirrorRecovery(directory: string | undefined, envelope: StoredKeyEnvelope, platform: NodeJS.Platform): void {
  if (!directory) return
  const targetDirectory = join(directory, envelope.deviceId)
  safeDirectory(targetDirectory, platform)
  const path = join(targetDirectory, FILE_NAME)
  if (existsSync(path)) {
    const existing = readEnvelope(path, envelope.deviceId, platform)
    if (existing?.publicKeyDerBase64 !== envelope.publicKeyDerBase64) {
      throw new Error('A different account encryption identity exists in the recovery backup. The backup was preserved.')
    }
    if (existing.encryptedPrivateKeyBase64 !== envelope.encryptedPrivateKeyBase64) {
      persist(targetDirectory, envelope, platform, true)
    }
    return
  }
  persist(targetDirectory, envelope, platform)
}

/** Creates or restores the local X25519 key. The private key is only stored encrypted by OS safeStorage. */
export async function ensureLocalAccountEncryptionKey(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  recoveryDirectory?: string
  platform?: NodeJS.Platform
}): Promise<LocalAccountEncryptionKeyInfo> {
  const platform = input.platform ?? process.platform
  await assertSecureStorage(input.safeStorage, platform)
  const deviceId = localDeviceId(input.db)
  safeDirectory(input.storageDirectory, platform)
  const registeredFingerprint = storedKeyFingerprint(input.db, deviceId)
  let envelope = readEnvelope(join(input.storageDirectory, FILE_NAME), deviceId, platform)
  if (envelope && registeredFingerprint &&
      publicKeyInfo(envelope.publicKeyDerBase64).fingerprint !== registeredFingerprint) {
    throw new Error('Local account encryption key does not match its recorded device identity. Recovery review is required.')
  }
  if (!envelope && input.recoveryDirectory) {
    const backupDirectory = join(input.recoveryDirectory, deviceId)
    safeDirectory(backupDirectory, platform)
    const backup = readEnvelope(join(backupDirectory, FILE_NAME), deviceId, platform)
    if (backup) {
      const backupFingerprint = publicKeyInfo(backup.publicKeyDerBase64).fingerprint
      if (registeredFingerprint && backupFingerprint !== registeredFingerprint) {
        throw new Error('Account encryption recovery key does not match its recorded device identity.')
      }
      await decryptAndValidate(backup, input.safeStorage)
      persist(input.storageDirectory, backup, platform)
      envelope = backup
    }
  }
  if (!envelope && registeredFingerprint) {
    throw new Error('Registered account encryption identity exists but its private key and recovery copy are missing. No replacement key was generated.')
  }
  if (!envelope) {
    const pair = generateKeyPairSync('x25519')
    const privatePem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
    const encrypted = await input.safeStorage.encryptStringAsync(privatePem)
    if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) throw new Error('OS secure storage did not encrypt the account private key.')
    envelope = {
      version: 1,
      algorithm: 'X25519',
      deviceId,
      publicKeyDerBase64: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
      encryptedPrivateKeyBase64: encrypted.toString('base64')
    }
    encrypted.fill(0)
    persist(input.storageDirectory, envelope, platform)
  }
  const loaded = await decryptAndValidate(envelope, input.safeStorage)
  if (loaded.rotatedCiphertext) {
    envelope = { ...envelope, encryptedPrivateKeyBase64: loaded.rotatedCiphertext }
    persist(input.storageDirectory, envelope, platform, true)
  }
  try { mirrorRecovery(input.recoveryDirectory, envelope, platform) } catch (error) {
    console.warn('Account encryption-key recovery backup could not be refreshed:', error)
  }
  const info = publicKeyInfo(envelope.publicKeyDerBase64)
  if (registeredFingerprint && registeredFingerprint !== info.fingerprint) {
    throw new Error('Account encryption key does not match its recorded device identity.')
  }
  if (!registeredFingerprint) {
    input.db.prepare(`
      INSERT INTO sync_account_encryption_key_state (
        device_id, protocol_version, public_key_fingerprint_sha256
      ) VALUES (?, 1, ?)
    `).run(deviceId, info.fingerprint)
  }
  return {
    deviceId,
    publicKeyDerBase64: envelope.publicKeyDerBase64,
    keyFingerprintSha256: info.fingerprint,
    storage: 'electron-safe-storage'
  }
}

/** Loads the private X25519 key only inside the Electron main process. */
export async function loadLocalAccountEncryptionPrivateKey(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  platform?: NodeJS.Platform
}): Promise<KeyObject> {
  const platform = input.platform ?? process.platform
  await assertSecureStorage(input.safeStorage, platform)
  const deviceId = localDeviceId(input.db)
  const envelope = readEnvelope(join(input.storageDirectory, FILE_NAME), deviceId, platform)
  if (!envelope) throw new Error('Local account encryption key is missing; recovery is required.')
  const expectedFingerprint = storedKeyFingerprint(input.db, deviceId)
  if (!expectedFingerprint ||
      publicKeyInfo(envelope.publicKeyDerBase64).fingerprint !== expectedFingerprint) {
    throw new Error('Local account encryption key does not match its recorded device identity.')
  }
  const loaded = await decryptAndValidate(envelope, input.safeStorage)
  if (loaded.rotatedCiphertext) {
    persist(input.storageDirectory, { ...envelope, encryptedPrivateKeyBase64: loaded.rotatedCiphertext }, platform, true)
  }
  return loaded.privateKey
}
