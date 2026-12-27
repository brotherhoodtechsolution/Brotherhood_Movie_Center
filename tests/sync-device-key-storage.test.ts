import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCipheriv, createDecipheriv, createHash, generateKeyPairSync, randomBytes } from 'node:crypto'
import Database from 'better-sqlite3'
import { test } from 'node:test'
import { ensureLocalDeviceSigningKey, type SecureStorageAdapter } from '../src/main/database/sync-device-key-storage.ts'

const DEVICE_ID = '95f78a37-5041-43c1-80a3-99b7729e58fd'

function createDatabase(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE device_credentials(
      credential_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      algorithm TEXT NOT NULL,
      public_key_der_base64 TEXT NOT NULL,
      key_fingerprint_sha256 TEXT NOT NULL,
      status TEXT NOT NULL,
      activated_at TEXT
    );
    INSERT INTO app_settings(setting_key, setting_value) VALUES ('sync_device_id', '${DEVICE_ID}');
    INSERT INTO devices(id, status) VALUES ('${DEVICE_ID}', 'active');
  `)
  return db
}

function createTestSafeStorage(): SecureStorageAdapter {
  const key = Buffer.alloc(32, 0x42)
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'test',
    encryptStringAsync: async value => {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
    },
    decryptStringAsync: async value => {
      const iv = value.subarray(0, 12)
      const tag = value.subarray(12, 28)
      const ciphertext = value.subarray(28)
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      const result = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
      return { result, shouldReEncrypt: false }
    }
  }
}

test('device signing key restores a registered legacy Windows key through synchronous safeStorage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-device-key-sync-fallback-'))
  const primaryDirectory = join(root, 'user-data', 'secure-sync')
  const recoveryDirectory = join(root, 'documents', 'Backups', 'secure-sync')
  const recoveryDeviceDirectory = join(recoveryDirectory, DEVICE_ID)
  mkdirSync(recoveryDeviceDirectory, { recursive: true })
  const db = createDatabase()
  const pair = generateKeyPairSync('ed25519')
  const privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const fingerprint = createHash('sha256')
    .update(Buffer.from(publicKeyDerBase64, 'base64'))
    .digest('hex')
  db.prepare(`
    INSERT INTO device_credentials (
      credential_id, device_id, algorithm, public_key_der_base64,
      key_fingerprint_sha256, status, activated_at
    ) VALUES (?, ?, 'Ed25519', ?, ?, 'active', CURRENT_TIMESTAMP)
  `).run('legacy-credential', DEVICE_ID, publicKeyDerBase64, fingerprint)
  writeFileSync(join(recoveryDeviceDirectory, 'device-signing-key.json'), JSON.stringify({
    version: 1,
    deviceId: DEVICE_ID,
    publicKeyDerBase64,
    encryptedPrivateKeyBase64: Buffer.from(privateKeyPem, 'utf8').toString('base64')
  }), 'utf8')
  const legacyStorage: SecureStorageAdapter = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'test',
    encryptStringAsync: async value => Buffer.from(value, 'utf8'),
    decryptStringAsync: async () => {
      throw new Error('Async decryption does not support this legacy payload.')
    },
    decryptString: value => value.toString('utf8')
  }

  try {
    const result = await ensureLocalDeviceSigningKey(
      db, legacyStorage, primaryDirectory, 'win32', recoveryDirectory
    )
    assert.equal(result.deviceId, DEVICE_ID)
    assert.equal(result.keyFingerprint, fingerprint)
    assert.equal(existsSync(join(primaryDirectory, 'device-signing-key.json')), true)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('device signing key migrates a matching legacy development-profile envelope without altering its source', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-device-key-legacy-profile-'))
  const primaryDirectory = join(root, 'user-data', 'secure-sync')
  const legacyDirectory = join(root, 'user-data', 'BrotherHoodMovieCenter', 'secure-sync')
  mkdirSync(legacyDirectory, { recursive: true })
  const db = createDatabase()
  const safeStorage = createTestSafeStorage()
  const pair = generateKeyPairSync('ed25519')
  const privateKeyPem = pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString()
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const fingerprint = createHash('sha256')
    .update(Buffer.from(publicKeyDerBase64, 'base64'))
    .digest('hex')
  db.prepare(`
    INSERT INTO device_credentials (
      credential_id, device_id, algorithm, public_key_der_base64,
      key_fingerprint_sha256, status, activated_at
    ) VALUES (?, ?, 'Ed25519', ?, ?, 'active', CURRENT_TIMESTAMP)
  `).run('legacy-profile-credential', DEVICE_ID, publicKeyDerBase64, fingerprint)
  const encryptedPrivateKey = await safeStorage.encryptStringAsync(privateKeyPem)
  const legacyEnvelope = JSON.stringify({
    version: 1,
    deviceId: DEVICE_ID,
    publicKeyDerBase64,
    encryptedPrivateKeyBase64: encryptedPrivateKey.toString('base64')
  })
  const legacyPath = join(legacyDirectory, 'device-signing-key.json')
  writeFileSync(legacyPath, legacyEnvelope, 'utf8')

  try {
    const result = await ensureLocalDeviceSigningKey(
      db, safeStorage, primaryDirectory, 'win32', undefined, [legacyDirectory]
    )
    const canonicalPath = join(primaryDirectory, 'device-signing-key.json')
    assert.equal(result.deviceId, DEVICE_ID)
    assert.equal(result.keyFingerprint, fingerprint)
    assert.equal(existsSync(canonicalPath), true)
    assert.equal(readFileSync(legacyPath, 'utf8'), legacyEnvelope)
    assert.equal(
      JSON.parse(readFileSync(canonicalPath, 'utf8')).publicKeyDerBase64,
      publicKeyDerBase64
    )
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('device signing key is mirrored encrypted and restored only for the matching registered identity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-device-key-'))
  const primaryDirectory = join(root, 'user-data', 'secure-sync')
  const recoveryDirectory = join(root, 'documents', 'Backups', 'secure-sync')
  mkdirSync(primaryDirectory, { recursive: true })
  const db = createDatabase()

  try {
    const first = await ensureLocalDeviceSigningKey(
      db, createTestSafeStorage(), primaryDirectory, 'win32', recoveryDirectory
    )
    const backupPath = join(recoveryDirectory, DEVICE_ID, 'device-signing-key.json')
    const primaryPath = join(primaryDirectory, 'device-signing-key.json')
    assert.equal(existsSync(backupPath), true)
    assert.equal(existsSync(primaryPath), true)

    const backupBefore = readFileSync(backupPath, 'utf8')
    unlinkSync(primaryPath)

    const restored = await ensureLocalDeviceSigningKey(
      db, createTestSafeStorage(), primaryDirectory, 'win32', recoveryDirectory
    )
    assert.equal(restored.deviceId, first.deviceId)
    assert.equal(restored.publicKeyDerBase64, first.publicKeyDerBase64)
    assert.equal(existsSync(primaryPath), true)
    assert.equal(readFileSync(backupPath, 'utf8'), backupBefore)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('device signing key recovery refuses a backup whose public key differs from the active credential', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-device-key-mismatch-'))
  const primaryDirectory = join(root, 'user-data', 'secure-sync')
  const recoveryDirectory = join(root, 'documents', 'Backups', 'secure-sync')
  const db = createDatabase()

  try {
    const first = await ensureLocalDeviceSigningKey(
      db, createTestSafeStorage(), primaryDirectory, 'win32', recoveryDirectory
    )
    const primaryPath = join(primaryDirectory, 'device-signing-key.json')
    const backupPath = join(recoveryDirectory, DEVICE_ID, 'device-signing-key.json')
    const envelope = JSON.parse(readFileSync(backupPath, 'utf8')) as {
      publicKeyDerBase64: string
      encryptedPrivateKeyBase64: string
      [key: string]: unknown
    }
    const other = generateKeyPairSync('ed25519').publicKey
      .export({ format: 'der', type: 'spki' }).toString('base64')
    envelope.publicKeyDerBase64 = other
    writeFileSync(backupPath, JSON.stringify(envelope), 'utf8')
    unlinkSync(primaryPath)

    await assert.rejects(
      ensureLocalDeviceSigningKey(db, createTestSafeStorage(), primaryDirectory, 'win32', recoveryDirectory),
      /does not match this device's active registered credential/
    )
    assert.equal(existsSync(primaryPath), false)
    assert.equal(first.deviceId, DEVICE_ID)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('recovery backup follows safe-storage ciphertext rotation for the same signing identity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-device-key-rotation-'))
  const primaryDirectory = join(root, 'user-data', 'secure-sync')
  const recoveryDirectory = join(root, 'documents', 'Backups', 'secure-sync')
  const db = createDatabase()

  try {
    const safeStorage = createTestSafeStorage()
    await ensureLocalDeviceSigningKey(db, safeStorage, primaryDirectory, 'win32', recoveryDirectory)
    const backupPath = join(recoveryDirectory, DEVICE_ID, 'device-signing-key.json')
    const before = JSON.parse(readFileSync(backupPath, 'utf8')) as {
      encryptedPrivateKeyBase64: string
    }
    const rotatingStorage: SecureStorageAdapter = {
      ...safeStorage,
      decryptStringAsync: async value => {
        const decrypted = await safeStorage.decryptStringAsync(value)
        return { ...decrypted, shouldReEncrypt: true }
      }
    }

    await ensureLocalDeviceSigningKey(db, rotatingStorage, primaryDirectory, 'win32', recoveryDirectory)
    const after = JSON.parse(readFileSync(backupPath, 'utf8')) as {
      encryptedPrivateKeyBase64: string
    }
    assert.notEqual(after.encryptedPrivateKeyBase64, before.encryptedPrivateKeyBase64)
    await ensureLocalDeviceSigningKey(db, safeStorage, primaryDirectory, 'win32', recoveryDirectory)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('missing primary and recovery keys never generate a replacement for a registered device', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-device-key-missing-'))
  const primaryDirectory = join(root, 'user-data', 'secure-sync')
  const recoveryDirectory = join(root, 'documents', 'Backups', 'secure-sync')
  const db = createDatabase()

  try {
    await ensureLocalDeviceSigningKey(db, createTestSafeStorage(), primaryDirectory, 'win32')
    unlinkSync(join(primaryDirectory, 'device-signing-key.json'))
    await assert.rejects(
      ensureLocalDeviceSigningKey(db, createTestSafeStorage(), primaryDirectory, 'win32', recoveryDirectory),
      /Registered local credential exists but its private key file is missing/
    )
    assert.equal(existsSync(join(primaryDirectory, 'device-signing-key.json')), false)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
