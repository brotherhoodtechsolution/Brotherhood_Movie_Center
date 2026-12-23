import type Database from 'better-sqlite3'
import { createHash, createPublicKey, randomUUID } from 'node:crypto'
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
import { deriveLanTransportKey } from './sync-lan-protocol.ts'

const FILE_NAME = 'lan-transport-keys.json'
const MAX_FILE_BYTES = 64 * 1024
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/
const ALLOWED_LINUX_BACKENDS = [
  'gnome_libsecret', 'gnome_keyring', 'gnome_any', 'kwallet', 'kwallet5', 'kwallet6'
]

interface StoredPeerKeys {
  keyId: string
  localDeviceId: string
  peerDeviceId: string
  peerCredentialId: string
  peerFingerprint: string
  outgoingKeyBase64: string
  incomingKeyBase64: string
  createdAt: string
}

interface StoredVault {
  version: 1
  deviceId: string
  peers: StoredPeerKeys[]
}

export interface LanPeerTransportKeys {
  keyId: string
  localDeviceId: string
  peerDeviceId: string
  peerCredentialId: string
  peerFingerprint: string
  outgoingKey: Buffer
  incomingKey: Buffer
  createdAt: string
}

function assertUuid(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new Error('LAN transport ' + label + ' is invalid.')
  }
}

async function assertSecureStorage(
  safeStorage: SecureStorageAdapter,
  platform: NodeJS.Platform
): Promise<void> {
  if (!await safeStorage.isAsyncEncryptionAvailable()) {
    throw new Error('OS-backed secure storage is unavailable. LAN transport keys cannot be stored.')
  }
  if (platform === 'linux') {
    if (!ALLOWED_LINUX_BACKENDS.includes(safeStorage.getSelectedStorageBackend())) {
      throw new Error('The selected secure-storage backend is not sufficiently protected.')
    }
  } else if (platform !== 'win32' && platform !== 'darwin') {
    throw new Error('This operating system does not have a supported secure-storage provider.')
  }
}

function localId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  assertUuid(row?.setting_value, 'local device identity')
  return row.setting_value
}

/** A peer is usable only after explicit approval and outside bootstrap/recovery review. */
function assertPeerReady(
  db: Database.Database,
  deviceId: string,
  credentialId?: string
): { credentialId: string; fingerprint: string } {
  assertUuid(deviceId, 'peer identity')
  const row = db.prepare(`
    SELECT d.status AS device_status, s.sync_status,
           c.credential_id, c.public_key_der_base64,
           c.key_fingerprint_sha256, c.status AS credential_status
    FROM devices d
    LEFT JOIN sync_state s ON s.device_id = d.id
    LEFT JOIN device_credentials c ON c.device_id = d.id AND c.status = 'active'
    WHERE d.id = ?
    LIMIT 1
  `).get(deviceId) as {
    device_status: string
    sync_status: string | null
    credential_id: string | null
    public_key_der_base64: string | null
    key_fingerprint_sha256: string | null
    credential_status: string | null
  } | undefined
  if (!row || row.device_status !== 'active' || row.credential_status !== 'active' ||
      !row.credential_id || !row.public_key_der_base64 || !row.key_fingerprint_sha256 ||
      !['idle', 'synced'].includes(row.sync_status ?? '')) {
    throw new Error('LAN transport requires an approved, active device outside bootstrap or recovery review.')
  }
  if (credentialId !== undefined && row.credential_id !== credentialId) {
    throw new Error('LAN transport peer credential has changed; provision keys again after review.')
  }
  if (!FINGERPRINT_PATTERN.test(row.key_fingerprint_sha256)) {
    throw new Error('LAN transport peer credential fingerprint is invalid.')
  }
  let publicKeyDer: Buffer | undefined
  try {
    publicKeyDer = Buffer.from(row.public_key_der_base64, 'base64')
    if (!publicKeyDer.length || publicKeyDer.toString('base64') !== row.public_key_der_base64) {
      throw new Error('invalid encoding')
    }
    const publicKey = createPublicKey({ key: publicKeyDer, format: 'der', type: 'spki' })
    if (publicKey.asymmetricKeyType !== 'ed25519' ||
        createHash('sha256').update(publicKeyDer).digest('hex') !== row.key_fingerprint_sha256) {
      throw new Error('fingerprint mismatch')
    }
  } catch {
    throw new Error('LAN transport peer credential public key or fingerprint is invalid.')
  } finally {
    publicKeyDer?.fill(0)
  }
  return { credentialId: row.credential_id, fingerprint: row.key_fingerprint_sha256 }
}

function assertLocalReady(db: Database.Database, deviceId: string): void {
  const result = assertPeerReady(db, deviceId)
  if (!result.credentialId) throw new Error('Local device credential is not active.')
}

function assertSafeDirectory(directory: string, platform: NodeJS.Platform): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('LAN transport key directory is not a safe directory.')
  }
  if (platform !== 'win32') chmodSync(directory, 0o700)
}

function validateVault(value: unknown, deviceId: string): StoredVault {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Stored LAN transport key vault is invalid.')
  }
  const vault = value as Record<string, unknown>
  if (vault.version !== 1 || vault.deviceId !== deviceId || !Array.isArray(vault.peers) ||
      vault.peers.length > 128) {
    throw new Error('Stored LAN transport key vault has an unsupported or mismatched format.')
  }
  const seen = new Set<string>()
  const peers: StoredPeerKeys[] = []
  for (const item of vault.peers) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error('Stored LAN transport peer entry is invalid.')
    }
    const peer = item as Record<string, unknown>
    const keys = [
      'keyId', 'localDeviceId', 'peerDeviceId', 'peerCredentialId',
      'peerFingerprint', 'outgoingKeyBase64', 'incomingKeyBase64', 'createdAt'
    ]
    if (Object.keys(peer).sort().join(',') !== keys.sort().join(',') ||
        typeof peer.keyId !== 'string' || !UUID_PATTERN.test(peer.keyId) ||
        peer.localDeviceId !== deviceId || typeof peer.peerDeviceId !== 'string' ||
        !UUID_PATTERN.test(peer.peerDeviceId) || peer.peerDeviceId === deviceId ||
        typeof peer.peerCredentialId !== 'string' || !UUID_PATTERN.test(peer.peerCredentialId) ||
        typeof peer.peerFingerprint !== 'string' || !FINGERPRINT_PATTERN.test(peer.peerFingerprint) ||
        typeof peer.createdAt !== 'string' || !Number.isFinite(Date.parse(peer.createdAt))) {
      throw new Error('Stored LAN transport peer metadata is invalid.')
    }
    const peerId = peer.peerDeviceId.toLowerCase()
    if (seen.has(peerId)) throw new Error('Stored LAN transport vault contains duplicate peers.')
    seen.add(peerId)
    for (const field of ['outgoingKeyBase64', 'incomingKeyBase64'] as const) {
      if (typeof peer[field] !== 'string' ||
          !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(peer[field])) {
        throw new Error('Stored LAN transport key encoding is invalid.')
      }
      const decoded = Buffer.from(peer[field], 'base64')
      if (decoded.length !== 32 || decoded.toString('base64') !== peer[field]) {
        decoded.fill(0)
        throw new Error('Stored LAN transport key length or encoding is invalid.')
      }
      decoded.fill(0)
    }
    peers.push(peer as unknown as StoredPeerKeys)
  }
  return { version: 1, deviceId, peers }
}

async function readVault(
  directory: string,
  deviceId: string,
  safeStorage: SecureStorageAdapter,
  platform: NodeJS.Platform
): Promise<StoredVault> {
  assertSafeDirectory(directory, platform)
  const filePath = join(directory, FILE_NAME)
  if (!existsSync(filePath)) return { version: 1, deviceId, peers: [] }
  const stat = lstatSync(filePath)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_FILE_BYTES) {
    throw new Error('Stored LAN transport key file is not a valid regular file.')
  }
  if (platform !== 'win32') chmodSync(filePath, 0o600)
  let envelope: unknown
  try {
    envelope = JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    throw new Error('Stored LAN transport key file is corrupt.')
  }
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('Stored LAN transport key envelope is invalid.')
  }
  const value = envelope as Record<string, unknown>
  if (Object.keys(value).sort().join(',') !== ['version', 'deviceId', 'encryptedVaultBase64'].sort().join(',') ||
      value.version !== 1 || value.deviceId !== deviceId ||
      typeof value.encryptedVaultBase64 !== 'string' ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.encryptedVaultBase64)) {
    throw new Error('Stored LAN transport key envelope has an unsupported or mismatched format.')
  }
  const encrypted = Buffer.from(value.encryptedVaultBase64, 'base64')
  try {
    if (!encrypted.length || encrypted.toString('base64') !== value.encryptedVaultBase64) {
      throw new Error('Stored LAN transport key ciphertext is invalid.')
    }
    let decrypted: { result: string; shouldReEncrypt: boolean }
    try {
      decrypted = await safeStorage.decryptStringAsync(encrypted)
    } catch {
      throw new Error('Stored LAN transport keys cannot be decrypted by this computer.')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(decrypted.result)
    } catch {
      throw new Error('Decrypted LAN transport key vault is corrupt.')
    }
    const vault = validateVault(parsed, deviceId)
    if (decrypted.shouldReEncrypt) {
      const rotated = await safeStorage.encryptStringAsync(decrypted.result)
      if (!Buffer.isBuffer(rotated) || rotated.length === 0) {
        throw new Error('OS secure storage could not rotate the LAN transport key vault.')
      }
      const rotatedEnvelope = JSON.stringify({
        version: 1,
        deviceId,
        encryptedVaultBase64: rotated.toString('base64')
      })
      rotated.fill(0)
      if (Buffer.byteLength(rotatedEnvelope, 'utf8') > MAX_FILE_BYTES) {
        throw new Error('Rotated LAN transport key vault exceeds its maximum size.')
      }
      const temporaryPath = join(directory, '.lan-transport-rotate-' + randomUUID() + '.tmp')
      try {
        writeFileSync(temporaryPath, rotatedEnvelope, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        renameSync(temporaryPath, filePath)
      } catch (error) {
        try {
          if (existsSync(temporaryPath)) unlinkSync(temporaryPath)
        } catch {
          // Preserve the original storage error.
        }
        throw error
      }
    }
    return vault
  } finally {
    encrypted.fill(0)
  }
}

async function writeVault(
  directory: string,
  vault: StoredVault,
  safeStorage: SecureStorageAdapter,
  platform: NodeJS.Platform
): Promise<void> {
  assertSafeDirectory(directory, platform)
  const plaintext = JSON.stringify(vault)
  const encrypted = await safeStorage.encryptStringAsync(plaintext)
  if (!Buffer.isBuffer(encrypted) || encrypted.length === 0) {
    throw new Error('OS secure storage did not return encrypted LAN transport keys.')
  }
  const envelope = JSON.stringify({
    version: 1,
    deviceId: vault.deviceId,
    encryptedVaultBase64: encrypted.toString('base64')
  })
  encrypted.fill(0)
  if (Buffer.byteLength(envelope, 'utf8') > MAX_FILE_BYTES) {
    throw new Error('LAN transport key vault exceeds its maximum size.')
  }
  const filePath = join(directory, FILE_NAME)
  const temporaryPath = join(directory, '.lan-transport-' + randomUUID() + '.tmp')
  try {
    writeFileSync(temporaryPath, envelope, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    renameSync(temporaryPath, filePath)
  } catch (error) {
    try {
      if (existsSync(temporaryPath)) unlinkSync(temporaryPath)
    } catch {
      // Preserve the original storage error.
    }
    throw error
  }
}

/**
 * Provisions a pair of directional LAN keys from a 32-byte secret delivered by
 * a future post-approval provisioning exchange. This function does not perform
 * that exchange and must only be called by trusted main-process code.
 */
export async function provisionLanPeerTransportKeys(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  peerDeviceId: string,
  peerCredentialId: string,
  sharedSecret: Uint8Array,
  now = new Date().toISOString(),
  platform: NodeJS.Platform = process.platform
): Promise<{ keyId: string; peerDeviceId: string; peerFingerprint: string; createdAt: string }> {
  await assertSecureStorage(safeStorage, platform)
  const localDeviceId = localId(db)
  assertLocalReady(db, localDeviceId)
  const peer = assertPeerReady(db, peerDeviceId, peerCredentialId)
  if (!(sharedSecret instanceof Uint8Array) || sharedSecret.byteLength !== 32) {
    throw new Error('LAN peer provisioning secret must be exactly 32 bytes.')
  }
  if (!Number.isFinite(Date.parse(now))) throw new Error('LAN transport key creation time is invalid.')
  const outgoing = deriveLanTransportKey(sharedSecret, localDeviceId, peerDeviceId)
  const incoming = deriveLanTransportKey(sharedSecret, peerDeviceId, localDeviceId)
  try {
    const vault = await readVault(storageDirectory, localDeviceId, safeStorage, platform)
    const entry: StoredPeerKeys = {
      keyId: randomUUID(),
      localDeviceId,
      peerDeviceId,
      peerCredentialId: peer.credentialId,
      peerFingerprint: peer.fingerprint,
      outgoingKeyBase64: outgoing.toString('base64'),
      incomingKeyBase64: incoming.toString('base64'),
      createdAt: now
    }
    vault.peers = vault.peers.filter((item) => item.peerDeviceId !== peerDeviceId)
    vault.peers.push(entry)
    await writeVault(storageDirectory, vault, safeStorage, platform)
    return {
      keyId: entry.keyId,
      peerDeviceId,
      peerFingerprint: peer.fingerprint,
      createdAt: now
    }
  } finally {
    outgoing.fill(0)
    incoming.fill(0)
  }
}

/** Loads keys only while both devices and the exact peer credential remain approved and active. */
export async function getLanPeerTransportKeys(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  peerDeviceId: string,
  platform: NodeJS.Platform = process.platform
): Promise<LanPeerTransportKeys> {
  await assertSecureStorage(safeStorage, platform)
  const localDeviceId = localId(db)
  assertLocalReady(db, localDeviceId)
  const peer = assertPeerReady(db, peerDeviceId)
  const vault = await readVault(storageDirectory, localDeviceId, safeStorage, platform)
  const entry = vault.peers.find((item) => item.peerDeviceId === peerDeviceId)
  if (!entry || entry.peerCredentialId !== peer.credentialId ||
      entry.peerFingerprint !== peer.fingerprint) {
    throw new Error('No active LAN transport key exists for this approved peer; pairing or key rotation is required.')
  }
  return {
    keyId: entry.keyId,
    localDeviceId,
    peerDeviceId,
    peerCredentialId: entry.peerCredentialId,
    peerFingerprint: entry.peerFingerprint,
    outgoingKey: Buffer.from(entry.outgoingKeyBase64, 'base64'),
    incomingKey: Buffer.from(entry.incomingKeyBase64, 'base64'),
    createdAt: entry.createdAt
  }
}

/** Removes the local encrypted copy. Revocation also blocks retrieval immediately via the database gate. */
export async function removeLanPeerTransportKeys(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  peerDeviceId: string,
  platform: NodeJS.Platform = process.platform
): Promise<void> {
  await assertSecureStorage(safeStorage, platform)
  const localDeviceId = localId(db)
  assertUuid(peerDeviceId, 'peer identity')
  if (peerDeviceId === localDeviceId) throw new Error('Cannot remove a LAN key for the local device.')
  const vault = await readVault(storageDirectory, localDeviceId, safeStorage, platform)
  const retained = vault.peers.filter((item) => item.peerDeviceId !== peerDeviceId)
  if (retained.length === vault.peers.length) return
  vault.peers = retained
  await writeVault(storageDirectory, vault, safeStorage, platform)
}
