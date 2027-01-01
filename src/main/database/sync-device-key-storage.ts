import type Database from 'better-sqlite3'
import {
  createHash,
  sign as cryptoSign,
  verify as cryptoVerify,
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

export interface SecureStorageAdapter {
  isAsyncEncryptionAvailable(): Promise<boolean>
  getSelectedStorageBackend(): string
  encryptStringAsync(value: string): Promise<Buffer>
  decryptStringAsync(value: Buffer): Promise<{ result: string; shouldReEncrypt: boolean }>
  /** Legacy Windows DPAPI ciphertext may only be readable through Electron's sync API. */
  decryptString?(value: Buffer): string
}

interface StoredDeviceKeyEnvelope {
  version: 1
  deviceId: string
  publicKeyDerBase64: string
  encryptedPrivateKeyBase64: string
}

export interface LocalDeviceKeyInfo {
  deviceId: string
  publicKeyDerBase64: string
  keyFingerprint: string
  credentialId: string
  storage: 'electron-safe-storage'
}

const KEY_FILE_NAME = 'device-signing-key.json'
const MAX_ENVELOPE_BYTES = 16 * 1024
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

async function assertSecureStorageAvailable(
  safeStorage: SecureStorageAdapter,
  platform: NodeJS.Platform
): Promise<void> {
  if (!await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('OS-backed secure storage is unavailable. Device signing is disabled.')
  }
  if (platform === 'linux') {
    const backend = safeStorage.getSelectedStorageBackend()
    if (!['gnome_libsecret', 'gnome_keyring', 'gnome_any', 'kwallet', 'kwallet5', 'kwallet6'].includes(backend)) {
      throw new Error('The selected secure-storage backend is not sufficiently protected. Device signing is disabled.')
    }
  } else if (platform !== 'win32' && platform !== 'darwin') {
    throw new Error('This operating system does not have a supported secure-storage provider.')
  }
}

function getLocalDeviceId(db: Database.Database): string {
  const setting = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!setting?.setting_value) throw new Error('Local device identity is missing.')
  return setting.setting_value
}

function validatePublicKey(encoded: string): { key: KeyObject; fingerprint: string } {
  if (typeof encoded !== 'string' || encoded.length > 2048 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error('Stored device public key encoding is invalid.')
  }
  const der = Buffer.from(encoded, 'base64')
  if (!der.length || der.toString('base64') !== encoded) {
    throw new Error('Stored device public key encoding is invalid.')
  }
  const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Stored device key is not Ed25519.')
  }
  return { key, fingerprint: createHash('sha256').update(der).digest('hex') }
}

function assertSafeDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Device key storage directory is not a safe directory.')
  }
  if (process.platform !== 'win32') chmodSync(directory, 0o700)
}

function readEnvelope(filePath: string, deviceId: string): StoredDeviceKeyEnvelope | null {
  if (!existsSync(filePath)) return null
  const stat = lstatSync(filePath)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_ENVELOPE_BYTES) {
    throw new Error('Stored device key file is not a valid regular file.')
  }
  if (process.platform !== 'win32') chmodSync(filePath, 0o600)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    throw new Error('Stored device key file is corrupt.')
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('Stored device key file is invalid.')
  const value = parsed as Record<string, unknown>
  if (value.version !== 1 || value.deviceId !== deviceId ||
      typeof value.publicKeyDerBase64 !== 'string' ||
      typeof value.encryptedPrivateKeyBase64 !== 'string' ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.encryptedPrivateKeyBase64)) {
    throw new Error('Stored device key file has an unsupported or mismatched format.')
  }
  const encrypted = Buffer.from(value.encryptedPrivateKeyBase64, 'base64')
  if (!encrypted.length || encrypted.toString('base64') !== value.encryptedPrivateKeyBase64) {
    throw new Error('Stored device key ciphertext is invalid.')
  }
  validatePublicKey(value.publicKeyDerBase64)
  return value as unknown as StoredDeviceKeyEnvelope
}

async function createEncryptedEnvelope(
  deviceId: string,
  safeStorage: SecureStorageAdapter
): Promise<StoredDeviceKeyEnvelope> {
  const pair = generateKeyPairSync('ed25519')
  const privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const encrypted = await safeStorage.encryptStringAsync(privateKeyPem)
  if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
    throw new Error('Secure storage did not return encrypted key data.')
  }
  return {
    version: 1,
    deviceId,
    publicKeyDerBase64: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64'),
    encryptedPrivateKeyBase64: encrypted.toString('base64')
  }
}

async function decryptAndValidatePrivateKey(
  envelope: StoredDeviceKeyEnvelope,
  safeStorage: SecureStorageAdapter
): Promise<{ privateKey: KeyObject; rotatedCiphertext?: string }> {
  let decrypted: { result: string; shouldReEncrypt: boolean }
  const encryptedPayload = Buffer.from(envelope.encryptedPrivateKeyBase64, 'base64')
  try {
    decrypted = await safeStorage.decryptStringAsync(encryptedPayload)
  } catch (asyncError) {
    // Electron's async safeStorage API can reject older Windows DPAPI payloads
    // that remain readable through the synchronous API. Try that compatibility
    // path before declaring the registered device identity unrecoverable.
    if (!safeStorage.decryptString) {
      throw new Error('Device private key cannot be decrypted by this computer. Sync identity recovery is required.', {
        cause: asyncError
      })
    }
    try {
      decrypted = {
        result: safeStorage.decryptString(encryptedPayload),
        shouldReEncrypt: false
      }
    } catch {
      throw new Error('Device private key cannot be decrypted by this computer. Sync identity recovery is required.', {
        cause: asyncError
      })
    }
  }
  let privateKey: KeyObject
  try {
    privateKey = createPrivateKey(decrypted.result)
  } catch {
    throw new Error('Decrypted device private key is invalid.')
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('Decrypted device private key is not Ed25519.')
  }
  const derivedPublic = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
  const expectedPublic = Buffer.from(envelope.publicKeyDerBase64, 'base64')
  if (!derivedPublic.equals(expectedPublic)) {
    throw new Error('Stored device public and private keys do not match.')
  }
  if (!decrypted.shouldReEncrypt) return { privateKey }
  const encrypted = await safeStorage.encryptStringAsync(decrypted.result)
  if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
    throw new Error('Secure storage could not rotate the encrypted device key.')
  }
  return { privateKey, rotatedCiphertext: encrypted.toString('base64') }
}

function persistEnvelope(directory: string, envelope: StoredDeviceKeyEnvelope, replace = false): void {
  const filePath = join(directory, KEY_FILE_NAME)
  if (existsSync(filePath) && !replace) throw new Error('Device key file already exists; refusing to replace it.')
  const temporaryPath = join(directory, `.device-key-${randomUUID()}.tmp`)
  const content = JSON.stringify(envelope)
  if (Buffer.byteLength(content, 'utf8') > MAX_ENVELOPE_BYTES) {
    throw new Error('Encrypted device key envelope is unexpectedly large.')
  }
  try {
    writeFileSync(temporaryPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    renameSync(temporaryPath, filePath)
  } catch (error) {
    try {
      if (existsSync(temporaryPath)) {
        unlinkSync(temporaryPath)
      }
    } catch {
      // Preserve the original storage error.
    }
    throw error
  }
}

function recoveryEnvelopePath(recoveryDirectory: string, deviceId: string): string {
  return join(recoveryDirectory, deviceId, KEY_FILE_NAME)
}

function hasMatchingActiveCredential(
  db: Database.Database,
  deviceId: string,
  fingerprint: string
): boolean {
  const row = db.prepare(`
    SELECT key_fingerprint_sha256
    FROM device_credentials
    WHERE device_id = ? AND status = 'active'
    LIMIT 1
  `).get(deviceId) as { key_fingerprint_sha256: string } | undefined
  return Boolean(row && row.key_fingerprint_sha256 === fingerprint)
}

/**
 * Mirrors only the encrypted OS-bound envelope. The recovery copy is scoped
 * by device ID and is never allowed to replace a different credential.
 */
function mirrorRecoveryEnvelope(
  recoveryDirectory: string | undefined,
  envelope: StoredDeviceKeyEnvelope
): void {
  if (!recoveryDirectory) return
  const directory = join(recoveryDirectory, envelope.deviceId)
  assertSafeDirectory(directory)
  const filePath = recoveryEnvelopePath(recoveryDirectory, envelope.deviceId)
  if (existsSync(filePath)) {
    const existing = readEnvelope(filePath, envelope.deviceId)
    if (existing?.publicKeyDerBase64 !== envelope.publicKeyDerBase64) {
      throw new Error('A different signing identity already exists in the recovery backup. The backup was preserved.')
    }
    if (existing.encryptedPrivateKeyBase64 !== envelope.encryptedPrivateKeyBase64) {
      persistEnvelope(directory, envelope, true)
    }
    return
  }
  persistEnvelope(directory, envelope)
}

function registerLocalCredential(
  db: Database.Database,
  deviceId: string,
  publicKeyDerBase64: string
): string {
  const parsed = validatePublicKey(publicKeyDerBase64)
  const device = db.prepare('SELECT status FROM devices WHERE id = ?').get(deviceId) as
    { status: string } | undefined
  if (!device || device.status === 'revoked') {
    throw new Error('Local device is missing or revoked; refusing to create a signing identity.')
  }
  const credentials = db.prepare(`
    SELECT credential_id, key_fingerprint_sha256, status
    FROM device_credentials WHERE device_id = ?
  `).all(deviceId) as { credential_id: string; key_fingerprint_sha256: string; status: string }[]
  const active = credentials.find((item) => item.status === 'active')
  if (active) {
    if (active.key_fingerprint_sha256 !== parsed.fingerprint) {
      throw new Error('Local signing key does not match the registered active credential.')
    }
    return active.credential_id
  }
  const matchingPending = credentials.find((item) =>
    item.status === 'pending' && item.key_fingerprint_sha256 === parsed.fingerprint
  )
  if (credentials.some((item) => item.status === 'revoked') ||
      credentials.some((item) => item.status === 'pending' && item.key_fingerprint_sha256 !== parsed.fingerprint)) {
    throw new Error('Existing local credential state requires administrator recovery review.')
  }
  if (matchingPending) {
    db.prepare(`
      UPDATE device_credentials SET status = 'active', activated_at = CURRENT_TIMESTAMP
      WHERE credential_id = ? AND status = 'pending'
    `).run(matchingPending.credential_id)
    return matchingPending.credential_id
  }
  const credentialId = randomUUID()
  db.prepare(`
    INSERT INTO device_credentials (
      credential_id, device_id, algorithm, public_key_der_base64,
      key_fingerprint_sha256, status, activated_at
    ) VALUES (?, ?, 'Ed25519', ?, ?, 'active', CURRENT_TIMESTAMP)
  `).run(credentialId, deviceId, publicKeyDerBase64, parsed.fingerprint)
  return credentialId
}

/**
 * Creates or loads this installation's Ed25519 identity. The private key is
 * encrypted by Electron safeStorage and never returned or written to SQLite.
 * If encryption is unavailable, this function fails closed.
 */
export async function ensureLocalDeviceSigningKey(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  platform: NodeJS.Platform = process.platform,
  recoveryDirectory?: string,
  legacyStorageDirectories: readonly string[] = []
): Promise<LocalDeviceKeyInfo> {
  await assertSecureStorageAvailable(safeStorage, platform)
  const deviceId = getLocalDeviceId(db)
  assertSafeDirectory(storageDirectory)
  const filePath = join(storageDirectory, KEY_FILE_NAME)
  let envelope = readEnvelope(filePath, deviceId)

  // Older development builds stored the key below userData/BrotherHoodMovieCenter.
  // Import only an envelope for this exact device whose public-key fingerprint
  // matches its active DB credential and whose private key decrypts successfully.
  // The source envelope is intentionally left untouched.
  if (!envelope) {
    for (const legacyDirectory of legacyStorageDirectories) {
      const legacyPath = join(legacyDirectory, KEY_FILE_NAME)
      if (!existsSync(legacyPath)) continue
      const legacyEnvelope = readEnvelope(legacyPath, deviceId)
      if (!legacyEnvelope) continue
      const legacyFingerprint = validatePublicKey(legacyEnvelope.publicKeyDerBase64).fingerprint
      if (!hasMatchingActiveCredential(db, deviceId, legacyFingerprint)) {
        throw new Error('The legacy device signing key does not match this device\'s active registered credential. No identity was changed.')
      }
      await decryptAndValidatePrivateKey(legacyEnvelope, safeStorage)
      persistEnvelope(storageDirectory, legacyEnvelope)
      envelope = legacyEnvelope
      break
    }
  }

  if (!envelope && recoveryDirectory) {
    const recoveryDeviceDirectory = join(recoveryDirectory, deviceId)
    assertSafeDirectory(recoveryDeviceDirectory)
    const backupPath = recoveryEnvelopePath(recoveryDirectory, deviceId)
    if (existsSync(backupPath)) {
      const backupEnvelope = readEnvelope(backupPath, deviceId)
      if (!backupEnvelope) throw new Error('The device signing-key recovery backup is unavailable.')
      const backupFingerprint = validatePublicKey(backupEnvelope.publicKeyDerBase64).fingerprint
      if (!hasMatchingActiveCredential(db, deviceId, backupFingerprint)) {
        throw new Error('The recovery key does not match this device\'s active registered credential. No identity was changed.')
      }
      await decryptAndValidatePrivateKey(backupEnvelope, safeStorage)
      persistEnvelope(storageDirectory, backupEnvelope)
      envelope = backupEnvelope
    }
  }
  if (!envelope) {
    const existing = db.prepare(`
      SELECT credential_id FROM device_credentials
      WHERE device_id = ? AND status IN ('active', 'pending', 'revoked')
    `).get(deviceId)
    if (existing) {
      throw new Error('Registered local credential exists but its private key file is missing. No matching recovery backup was found; recovery review is required.')
    }
    envelope = await createEncryptedEnvelope(deviceId, safeStorage)
    persistEnvelope(storageDirectory, envelope)
  }
  const loadedKey = await decryptAndValidatePrivateKey(envelope, safeStorage)
  if (loadedKey.rotatedCiphertext) {
    envelope = { ...envelope, encryptedPrivateKeyBase64: loadedKey.rotatedCiphertext }
    persistEnvelope(storageDirectory, envelope, true)
  }
  const parsed = validatePublicKey(envelope.publicKeyDerBase64)
  const credentialId = registerLocalCredential(db, deviceId, envelope.publicKeyDerBase64)
  try {
    mirrorRecoveryEnvelope(recoveryDirectory, envelope)
  } catch (error) {
    // A recovery-copy problem must not disable an otherwise valid signing key.
    console.warn('Device signing-key recovery backup could not be refreshed:', error)
  }
  return {
    deviceId,
    publicKeyDerBase64: envelope.publicKeyDerBase64,
    keyFingerprint: parsed.fingerprint,
    credentialId,
    storage: 'electron-safe-storage'
  }
}


const SIGNATURE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const MAX_SIGNED_MESSAGE_BYTES = 1024 * 1024

export type DeviceSignatureContext = 'BMC-DEVICE-SIGNATURE-V1:' | 'BMC-WORKSPACE-RESET-RECORD-V1:' | 'BMC-ACCOUNT-ENCRYPTION-KEY-BINDING-V1:' | 'BMC-ACCOUNT-USER-EVENT-V1:' | 'BMC-ACCOUNT-ACKNOWLEDGEMENT-V2:' | 'BMC-ACCOUNT-DEVICE-RETIREMENT-FINALIZATION-V1:' | 'BMC-ACCOUNT-DEVICE-RETIREMENT-ACKNOWLEDGEMENT-V1:' | 'BMC-ACCOUNT-DEVICE-RETIREMENT-EVENT-V2:' | 'BMC-WORKSPACE-RESET-ACK-V1:' | 'BMC-WORKSPACE-RESET-APPLIED-ACK-V1:'

function signaturePayload(message: Uint8Array, context: DeviceSignatureContext = 'BMC-DEVICE-SIGNATURE-V1:'): Buffer {
  if (!(message instanceof Uint8Array) || message.byteLength === 0 ||
      message.byteLength > MAX_SIGNED_MESSAGE_BYTES) {
    throw new Error('Device signature message must contain between 1 byte and 1 MiB.')
  }
  const prefix = context === 'BMC-DEVICE-SIGNATURE-V1:'
    ? SIGNATURE_CONTEXT
    : Buffer.from(context, 'utf8')
  return Buffer.concat([prefix, Buffer.from(message)])
}

/**
 * Signs a protocol message with this installation's private key. The private
 * key is decrypted only in the main process and is never returned to callers.
 */
export async function signLocalDeviceMessage(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  message: Uint8Array,
  platform: NodeJS.Platform = process.platform,
  context: DeviceSignatureContext = 'BMC-DEVICE-SIGNATURE-V1:'
): Promise<string> {
  await assertSecureStorageAvailable(safeStorage, platform)
  const deviceId = getLocalDeviceId(db)
  const envelope = readEnvelope(join(storageDirectory, KEY_FILE_NAME), deviceId)
  if (!envelope) throw new Error('Local device signing key is missing; recovery review is required.')
  const parsedPublicKey = validatePublicKey(envelope.publicKeyDerBase64)
  const credential = db.prepare(`
    SELECT c.key_fingerprint_sha256
    FROM device_credentials c
    INNER JOIN devices d ON d.id = c.device_id
    WHERE c.device_id = ? AND c.status = 'active' AND d.status = 'active'
  `).get(deviceId) as { key_fingerprint_sha256: string } | undefined
  if (!credential || credential.key_fingerprint_sha256 !== parsedPublicKey.fingerprint) {
    throw new Error('Local device signing credential is not active or does not match its private key.')
  }
  const loaded = await decryptAndValidatePrivateKey(envelope, safeStorage)
  if (loaded.rotatedCiphertext) {
    persistEnvelope(storageDirectory, {
      ...envelope,
      encryptedPrivateKeyBase64: loaded.rotatedCiphertext
    }, true)
  }
  const payload = signaturePayload(message, context)
  try {
    return cryptoSign(null, payload, loaded.privateKey).toString('base64url')
  } finally {
    payload.fill(0)
  }
}

/**
 * Verifies a peer signature against its currently active, non-revoked public
 * credential. A valid signature updates last_authenticated_at.
 */
export function verifyDeviceMessage(
  db: Database.Database,
  deviceId: string,
  message: Uint8Array,
  signatureBase64Url: string,
  now = new Date().toISOString(),
  context: DeviceSignatureContext = 'BMC-DEVICE-SIGNATURE-V1:'
): boolean {
  if (typeof deviceId !== 'string' || !UUID_PATTERN.test(deviceId)) return false
  if (typeof signatureBase64Url !== 'string' ||
      !/^[A-Za-z0-9_-]{86}$/.test(signatureBase64Url)) return false
  let signature: Buffer
  try {
    signature = Buffer.from(signatureBase64Url, 'base64url')
    if (signature.toString('base64url') !== signatureBase64Url || signature.length !== 64) return false
  } catch {
    return false
  }
  let payload: Buffer
  try {
    payload = signaturePayload(message, context)
  } catch {
    return false
  }
  try {
    const row = db.prepare(`
      SELECT c.public_key_der_base64, c.key_fingerprint_sha256, c.credential_id
      FROM device_credentials c
      INNER JOIN devices d ON d.id = c.device_id
      WHERE c.device_id = ? AND c.status = 'active' AND d.status = 'active'
      LIMIT 1
    `).get(deviceId) as { public_key_der_base64: string; key_fingerprint_sha256: string; credential_id: string } | undefined
    if (!row) return false
    const parsedPublicKey = validatePublicKey(row.public_key_der_base64)
    if (parsedPublicKey.fingerprint !== row.key_fingerprint_sha256) return false
    const valid = cryptoVerify(null, payload, parsedPublicKey.key, signature)
    if (valid) {
      db.prepare(`
        UPDATE device_credentials SET last_authenticated_at = ?
        WHERE credential_id = ? AND status = 'active'
      `).run(now, row.credential_id)
    }
    return valid
  } catch {
    return false
  } finally {
    payload.fill(0)
    signature.fill(0)
  }
}

/**
 * Verifies a peer signature against one exact active credential. This is used
 * when a security decision must bind the proof to the credential recorded by
 * the caller, rather than whichever active credential happens to be selected.
 */
export function verifyDeviceMessageForCredential(
  db: Database.Database,
  deviceId: string,
  credentialId: string,
  message: Uint8Array,
  signatureBase64Url: string,
  now = new Date().toISOString()
): boolean {
  if (typeof deviceId !== 'string' || !UUID_PATTERN.test(deviceId) ||
      typeof credentialId !== 'string' || !credentialId || credentialId.length > 128) return false;
  if (typeof signatureBase64Url !== 'string' ||
      !/^[A-Za-z0-9_-]{86}$/.test(signatureBase64Url)) return false;
  let signature: Buffer;
  try {
    signature = Buffer.from(signatureBase64Url, 'base64url');
    if (signature.toString('base64url') !== signatureBase64Url || signature.length !== 64) return false;
  } catch {
    return false;
  }
  let payload: Buffer;
  try {
    payload = signaturePayload(message);
  } catch {
    signature.fill(0);
    return false;
  }
  try {
    const row = db.prepare(`
      SELECT c.public_key_der_base64, c.key_fingerprint_sha256, c.credential_id
      FROM device_credentials c
      INNER JOIN devices d ON d.id = c.device_id
      WHERE c.device_id = ? AND c.credential_id = ?
        AND c.status = 'active' AND d.status = 'active'
    `).get(deviceId, credentialId) as {
      public_key_der_base64: string
      key_fingerprint_sha256: string
      credential_id: string
    } | undefined;
    if (!row) return false;
    const parsedPublicKey = validatePublicKey(row.public_key_der_base64);
    if (parsedPublicKey.fingerprint !== row.key_fingerprint_sha256) return false;
    const valid = cryptoVerify(null, payload, parsedPublicKey.key, signature);
    if (valid) {
      db.prepare(`
        UPDATE device_credentials SET last_authenticated_at = ?
        WHERE credential_id = ? AND device_id = ? AND status = 'active'
      `).run(now, row.credential_id, deviceId);
    }
    return valid;
  } catch {
    return false;
  } finally {
    payload.fill(0);
    signature.fill(0);
  }
}
