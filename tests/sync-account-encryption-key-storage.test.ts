import assert from 'node:assert/strict'
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { test } from 'node:test'
import type { SecureStorageAdapter } from '../src/main/database/sync-device-key-storage.ts'
import {
  ensureLocalAccountEncryptionKey,
  loadLocalAccountEncryptionPrivateKey
} from '../src/main/database/sync-account-encryption-key-storage.ts'

const DEVICE_ID = '95f78a37-5041-43c1-80a3-99b7729e58fd'

function createDatabase(deviceId = DEVICE_ID): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE sync_account_encryption_key_state(
      device_id TEXT PRIMARY KEY,
      protocol_version INTEGER NOT NULL,
      public_key_fingerprint_sha256 TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `)
  db.prepare("INSERT INTO app_settings(setting_key, setting_value) VALUES ('sync_device_id', ?)").run(deviceId)
  db.prepare("INSERT INTO devices(id, status) VALUES (?, 'active')").run(deviceId)
  return db
}

function createTestSafeStorage(): SecureStorageAdapter {
  const key = Buffer.alloc(32, 0x51)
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
      const decipher = createDecipheriv('aes-256-gcm', key, iv)
      decipher.setAuthTag(tag)
      return {
        result: Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8'),
        shouldReEncrypt: false
      }
    }
  }
}

test('account encryption key is X25519, encrypted at rest, and reloadable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-account-encryption-key-'))
  const db = createDatabase()
  const safeStorage = createTestSafeStorage()
  const storageDirectory = join(root, 'user-data', 'secure-sync')
  try {
    const first = await ensureLocalAccountEncryptionKey({
      db, safeStorage, storageDirectory, platform: 'win32'
    })
    const path = join(storageDirectory, 'account-encryption-key.json')
    const envelope = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
    assert.equal(first.deviceId, DEVICE_ID)
    assert.match(first.publicKeyDerBase64, /^[A-Za-z0-9+/]+=*$/)
    assert.equal(first.storage, 'electron-safe-storage')
    assert.equal(envelope.algorithm, 'X25519')
    assert.equal(envelope.deviceId, DEVICE_ID)
    assert.notEqual(envelope.encryptedPrivateKeyBase64, undefined)
    assert.equal(JSON.stringify(envelope).includes('BEGIN PRIVATE KEY'), false)

    const loaded = await loadLocalAccountEncryptionPrivateKey({
      db, safeStorage, storageDirectory, platform: 'win32'
    })
    assert.equal(loaded.asymmetricKeyType, 'x25519')
    const second = await ensureLocalAccountEncryptionKey({
      db, safeStorage, storageDirectory, platform: 'win32'
    })
    assert.equal(second.publicKeyDerBase64, first.publicKeyDerBase64)
    assert.equal(second.keyFingerprintSha256, first.keyFingerprintSha256)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('account encryption key recovery restores only the same device identity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-account-encryption-recovery-'))
  const db = createDatabase()
  const safeStorage = createTestSafeStorage()
  const storageDirectory = join(root, 'user-data', 'secure-sync')
  const recoveryDirectory = join(root, 'documents', 'Backups', 'secure-sync')
  try {
    const first = await ensureLocalAccountEncryptionKey({
      db, safeStorage, storageDirectory, recoveryDirectory, platform: 'win32'
    })
    const backup = join(recoveryDirectory, DEVICE_ID, 'account-encryption-key.json')
    const primary = join(storageDirectory, 'account-encryption-key.json')
    assert.equal(existsSync(backup), true)
    const backupBefore = readFileSync(backup, 'utf8')
    unlinkSync(primary)

    const restored = await ensureLocalAccountEncryptionKey({
      db, safeStorage, storageDirectory, recoveryDirectory, platform: 'win32'
    })
    assert.equal(restored.publicKeyDerBase64, first.publicKeyDerBase64)
    assert.equal(readFileSync(backup, 'utf8'), backupBefore)
    assert.equal(existsSync(primary), true)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('account encryption key refuses a recovery envelope for another device', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-account-encryption-device-mismatch-'))
  const db = createDatabase()
  const storageDirectory = join(root, 'user-data', 'secure-sync')
  const recoveryDirectory = join(root, 'documents', 'Backups', 'secure-sync')
  try {
    const safeStorage = createTestSafeStorage()
    await ensureLocalAccountEncryptionKey({
      db, safeStorage, storageDirectory, recoveryDirectory, platform: 'win32'
    })
    const primary = join(storageDirectory, 'account-encryption-key.json')
    const backup = join(recoveryDirectory, DEVICE_ID, 'account-encryption-key.json')
    const envelope = JSON.parse(readFileSync(backup, 'utf8')) as Record<string, unknown>
    envelope.deviceId = '0e6c3a31-c2a1-4e0d-91a0-9b5f2a5d27ab'
    writeFileSync(backup, JSON.stringify(envelope), 'utf8')
    unlinkSync(primary)

    await assert.rejects(
      ensureLocalAccountEncryptionKey({
        db, safeStorage, storageDirectory, recoveryDirectory, platform: 'win32'
      }),
      /unsupported or mismatched format/
    )
    assert.equal(existsSync(primary), false)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('account encryption key refuses access when the local device is revoked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-account-encryption-revoked-'))
  const db = createDatabase()
  try {
    db.prepare("UPDATE devices SET status = 'revoked' WHERE id = ?").run(DEVICE_ID)
    await assert.rejects(
      ensureLocalAccountEncryptionKey({
        db, safeStorage: createTestSafeStorage(),
        storageDirectory: join(root, 'secure-sync'), platform: 'win32'
      }),
      /Local device is not active/
    )
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('missing primary and recovery copies never generate a replacement for a recorded identity', async () => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-account-encryption-missing-'))
  const db = createDatabase()
  const storageDirectory = join(root, 'user-data', 'secure-sync')
  const recoveryDirectory = join(root, 'documents', 'Backups', 'secure-sync')
  try {
    await ensureLocalAccountEncryptionKey({
      db, safeStorage: createTestSafeStorage(), storageDirectory, recoveryDirectory, platform: 'win32'
    })
    unlinkSync(join(storageDirectory, 'account-encryption-key.json'))
    rmSync(recoveryDirectory, { recursive: true, force: true })
    await assert.rejects(
      ensureLocalAccountEncryptionKey({
        db, safeStorage: createTestSafeStorage(), storageDirectory, recoveryDirectory, platform: 'win32'
      }),
      /account encryption identity exists but its private key and recovery copy are missing/
    )
    assert.equal(existsSync(join(storageDirectory, 'account-encryption-key.json')), false)
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
