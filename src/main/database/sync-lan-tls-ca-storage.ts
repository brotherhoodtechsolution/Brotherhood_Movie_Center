import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  X509Certificate,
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
import { join, parse, resolve, sep } from 'node:path'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'

const FILE_NAME = 'lan-tls-ca.json'
const MAX_ENVELOPE_BYTES = 96 * 1024
const MAX_CERTIFICATE_BYTES = 64 * 1024
const MAX_PRIVATE_KEY_BYTES = 16 * 1024
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/
const LINUX_BACKENDS = ['gnome_libsecret', 'gnome_keyring', 'gnome_any', 'kwallet', 'kwallet5', 'kwallet6']

interface StoredLanTlsCa {
  version: 1
  deviceId: string
  certificatePem: string
  certificateSha256: string
  encryptedPrivateKeyBase64: string
}

export interface LanTlsCaMaterial {
  deviceId: string
  certificatePem: string
  certificateSha256: string
  privateKeyPem: string
  validFrom: string
  validTo: string
}

async function assertSecureStorage(
  safeStorage: SecureStorageAdapter,
  platform: NodeJS.Platform
): Promise<void> {
  if (!await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('OS-backed secure storage is unavailable. LAN TLS CA keys cannot be stored.')
  }
  if (platform === 'linux') {
    if (!LINUX_BACKENDS.includes(safeStorage.getSelectedStorageBackend())) {
      throw new Error('The selected secure-storage backend is not sufficiently protected.')
    }
  } else if (platform !== 'win32' && platform !== 'darwin') {
    throw new Error('This operating system does not have a supported secure-storage provider.')
  }
}

function assertDeviceId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new Error('LAN TLS CA device identity is invalid.')
  }
}

function validateMaterial(
  deviceId: string,
  certificatePem: string,
  privateKeyPem: string
): { certificate: X509Certificate; privateKey: KeyObject; fingerprint: string } {
  assertDeviceId(deviceId)
  if (typeof certificatePem !== 'string' || Buffer.byteLength(certificatePem, 'utf8') === 0 ||
      Buffer.byteLength(certificatePem, 'utf8') > MAX_CERTIFICATE_BYTES) {
    throw new Error('LAN TLS CA certificate is missing or exceeds its size limit.')
  }
  if (typeof privateKeyPem !== 'string' || Buffer.byteLength(privateKeyPem, 'utf8') === 0 ||
      Buffer.byteLength(privateKeyPem, 'utf8') > MAX_PRIVATE_KEY_BYTES) {
    throw new Error('LAN TLS CA private key is missing or exceeds its size limit.')
  }

  let certificate: X509Certificate
  let privateKey: KeyObject
  try {
    certificate = new X509Certificate(certificatePem)
    privateKey = createPrivateKey(privateKeyPem)
  } catch {
    throw new Error('LAN TLS CA certificate or private key is invalid.')
  }
  if (certificate.toString().trim() !== certificatePem.trim() ||
      !certificate.ca || certificate.subject !== certificate.issuer ||
      !certificate.verify(certificate.publicKey)) {
    throw new Error('LAN TLS trust anchor must be one valid self-signed CA certificate.')
  }
  const validFrom = Date.parse(certificate.validFrom)
  const validTo = Date.parse(certificate.validTo)
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) ||
      validFrom >= validTo || Date.now() < validFrom || Date.now() > validTo) {
    throw new Error('LAN TLS CA certificate is not currently valid.')
  }
  if (privateKey.asymmetricKeyType !== certificate.publicKey.asymmetricKeyType ||
      !createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
        .equals(certificate.publicKey.export({ format: 'der', type: 'spki' }))) {
    throw new Error('LAN TLS CA private key does not match its certificate.')
  }
  return {
    certificate,
    privateKey,
    fingerprint: createHash('sha256').update(certificate.raw).digest('hex')
  }
}

function safeDirectory(directory: string, platform: NodeJS.Platform): void {
  if (typeof directory !== 'string' || !directory.trim()) {
    throw new Error('LAN TLS CA storage directory path is invalid.')
  }
  const absoluteDirectory = resolve(directory)
  const root = parse(absoluteDirectory).root
  const segments = absoluteDirectory.slice(root.length).split(sep).filter(Boolean)
  let current = root

  for (const segment of segments) {
    current = join(current, segment)
    try {
      mkdirSync(current, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const stat = lstatSync(current)
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error('LAN TLS CA storage path contains an unsafe directory or symbolic link.')
    }
    if (platform !== 'win32') chmodSync(current, 0o700)
  }
}

function readEnvelope(filePath: string, deviceId: string, platform: NodeJS.Platform): StoredLanTlsCa | null {
  if (!existsSync(filePath)) return null
  const stat = lstatSync(filePath)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_ENVELOPE_BYTES) {
    throw new Error('Stored LAN TLS CA file is not a valid regular file.')
  }
  if (platform !== 'win32') chmodSync(filePath, 0o600)
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    throw new Error('Stored LAN TLS CA file is corrupt.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Stored LAN TLS CA envelope is invalid.')
  }
  const item = parsed as Record<string, unknown>
  const keys = ['version', 'deviceId', 'certificatePem', 'certificateSha256', 'encryptedPrivateKeyBase64'].sort()
  if (Object.keys(item).sort().join(',') !== keys.join(',') ||
      item.version !== 1 || item.deviceId !== deviceId ||
      typeof item.certificatePem !== 'string' ||
      typeof item.certificateSha256 !== 'string' || !FINGERPRINT_PATTERN.test(item.certificateSha256) ||
      typeof item.encryptedPrivateKeyBase64 !== 'string' ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.encryptedPrivateKeyBase64)) {
    throw new Error('Stored LAN TLS CA envelope has an unsupported or mismatched format.')
  }
  return item as unknown as StoredLanTlsCa
}

/** Stores a matching self-signed CA certificate and private key encrypted by OS-backed Electron safeStorage. */
export async function storeLanTlsCaMaterial(
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  deviceId: string,
  certificatePem: string,
  privateKeyPem: string,
  platform: NodeJS.Platform = process.platform
): Promise<{ deviceId: string; certificateSha256: string }> {
  await assertSecureStorage(safeStorage, platform)
  const validated = validateMaterial(deviceId, certificatePem, privateKeyPem)
  const directory = storageDirectory
  safeDirectory(directory, platform)
  const filePath = join(directory, FILE_NAME)
  if (existsSync(filePath)) {
    throw new Error('LAN TLS CA material already exists; explicit rotation and approval are required.')
  }
  const encrypted = await safeStorage.encryptStringAsync(privateKeyPem)
  if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
    throw new Error('OS secure storage did not return encrypted LAN TLS CA key data.')
  }
  const envelope: StoredLanTlsCa = {
    version: 1,
    deviceId,
    certificatePem: validated.certificate.toString(),
    certificateSha256: validated.fingerprint,
    encryptedPrivateKeyBase64: encrypted.toString('base64')
  }
  encrypted.fill(0)
  const serialized = JSON.stringify(envelope)
  if (Buffer.byteLength(serialized, 'utf8') > MAX_ENVELOPE_BYTES) {
    throw new Error('Encrypted LAN TLS CA envelope exceeds its maximum size.')
  }
  const temporaryPath = join(directory, '.lan-tls-ca-' + randomUUID() + '.tmp')
  try {
    writeFileSync(temporaryPath, serialized, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    renameSync(temporaryPath, filePath)
  } catch (error) {
    try {
      if (existsSync(temporaryPath)) unlinkSync(temporaryPath)
    } catch {
      // Preserve the original storage error.
    }
    throw error
  }
  return { deviceId, certificateSha256: validated.fingerprint }
}


/** Loads the CA key only into trusted main-process memory and rechecks its certificate binding. */
export async function loadLanTlsCaMaterial(
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  deviceId: string,
  platform: NodeJS.Platform = process.platform
): Promise<LanTlsCaMaterial> {
  await assertSecureStorage(safeStorage, platform)
  assertDeviceId(deviceId)
  safeDirectory(storageDirectory, platform)
  const envelope = readEnvelope(join(storageDirectory, FILE_NAME), deviceId, platform)
  if (!envelope) throw new Error('LAN TLS CA material is missing; secure provisioning is required.')
  const encrypted = Buffer.from(envelope.encryptedPrivateKeyBase64, 'base64')
  try {
    if (!encrypted.length || encrypted.toString('base64') !== envelope.encryptedPrivateKeyBase64) {
      throw new Error('Stored LAN TLS CA ciphertext is invalid.')
    }
    let decrypted: { result: string; shouldReEncrypt: boolean }
    try {
      decrypted = await safeStorage.decryptStringAsync(encrypted)
    } catch {
      throw new Error('Stored LAN TLS CA key cannot be decrypted by this computer.')
    }
    const validated = validateMaterial(deviceId, envelope.certificatePem, decrypted.result)
    if (validated.fingerprint !== envelope.certificateSha256) {
      throw new Error('Stored LAN TLS CA certificate fingerprint does not match its envelope.')
    }
    if (decrypted.shouldReEncrypt) {
      const rotated = await safeStorage.encryptStringAsync(decrypted.result)
      if (!Buffer.isBuffer(rotated) || rotated.length === 0) {
        throw new Error('OS secure storage could not rotate the LAN TLS CA key.')
      }
      const updated = JSON.stringify({
        ...envelope,
        encryptedPrivateKeyBase64: rotated.toString('base64')
      })
      rotated.fill(0)
      if (Buffer.byteLength(updated, 'utf8') > MAX_ENVELOPE_BYTES) {
        throw new Error('Rotated LAN TLS CA envelope exceeds its maximum size.')
      }
      const temporaryPath = join(storageDirectory, '.lan-tls-ca-rotate-' + randomUUID() + '.tmp')
      try {
        writeFileSync(temporaryPath, updated, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        renameSync(temporaryPath, join(storageDirectory, FILE_NAME))
      } catch (error) {
        try {
          if (existsSync(temporaryPath)) unlinkSync(temporaryPath)
        } catch {
          // Preserve the original storage error.
        }
        throw error
      }
    }
    return {
      deviceId,
      certificatePem: validated.certificate.toString(),
      certificateSha256: validated.fingerprint,
      privateKeyPem: decrypted.result,
      validFrom: validated.certificate.validFrom,
      validTo: validated.certificate.validTo
    }
  } finally {
    encrypted.fill(0)
  }
}
