import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import {
  deleteBootstrapPairingSecret,
  getApprovedBootstrapPairingSecret,
  storeBootstrapPairingSecret
} from '../src/main/database/sync-bootstrap-pairing-secret.ts'
import type { SecureStorageAdapter } from '../src/main/database/sync-device-key-storage.ts'

const LOCAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PEER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const FINGERPRINT = 'a'.repeat(64)

function createDatabase(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE devices (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL
    );
    CREATE TABLE device_credentials (
      credential_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      status TEXT NOT NULL,
      key_fingerprint_sha256 TEXT NOT NULL,
      activated_at TEXT
    );
  `)
  db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)').run('sync_device_id', LOCAL)
  db.prepare('INSERT INTO devices (id, status) VALUES (?, ?)').run(PEER, 'pending_approval')
  db.prepare('INSERT INTO device_credentials (credential_id, device_id, status, key_fingerprint_sha256) VALUES (?, ?, ?, ?)')
    .run('credential-peer', PEER, 'pending', FINGERPRINT)
  return db
}

function secureStorage(): SecureStorageAdapter {
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'basic_text',
    encryptStringAsync: async (value) => Buffer.from('os-encrypted:' + value, 'utf8'),
    decryptStringAsync: async (value) => {
      const text = value.toString('utf8')
      if (!text.startsWith('os-encrypted:')) throw new Error('invalid ciphertext')
      return { result: text.slice('os-encrypted:'.length), shouldReEncrypt: false }
    }
  }
}

test('pairing secret is persisted encrypted and remains unavailable until peer approval', async () => {
  const db = createDatabase()
  const key = Buffer.alloc(32, 7)
  try {
    await storeBootstrapPairingSecret(db, secureStorage(), PEER, FINGERPRINT, key, 'win32')
    const stored = db.prepare('SELECT setting_value FROM app_settings WHERE setting_key = ?')
      .get('sync_bootstrap_pairing_secret:' + PEER) as { setting_value: string }
    assert.ok(stored.setting_value)
    assert.equal(Buffer.from(stored.setting_value, 'base64').toString('utf8').startsWith('os-encrypted:'), true)
    await assert.rejects(
      () => getApprovedBootstrapPairingSecret(db, secureStorage(), PEER, 'win32'),
      /until this peer is approved/
    )

    db.prepare("UPDATE devices SET status = 'active' WHERE id = ?").run(PEER)
    db.prepare("UPDATE device_credentials SET status = 'active', activated_at = CURRENT_TIMESTAMP WHERE device_id = ?").run(PEER)
    const recovered = await getApprovedBootstrapPairingSecret(db, secureStorage(), PEER, 'win32')
    assert.deepEqual(recovered, key)
    recovered.fill(0)
  } finally {
    key.fill(0)
    db.close()
  }
})

test('pairing secret rejects a replaced credential and supports explicit erasure', async () => {
  const db = createDatabase()
  const key = Buffer.alloc(32, 9)
  try {
    await storeBootstrapPairingSecret(db, secureStorage(), PEER, FINGERPRINT, key, 'win32')
    db.prepare("UPDATE devices SET status = 'active' WHERE id = ?").run(PEER)
    db.prepare("UPDATE device_credentials SET status = 'active', key_fingerprint_sha256 = ? WHERE device_id = ?")
      .run('b'.repeat(64), PEER)
    await assert.rejects(
      () => getApprovedBootstrapPairingSecret(db, secureStorage(), PEER, 'win32'),
      /does not match the approved peer identity/
    )
    deleteBootstrapPairingSecret(db, PEER)
    assert.equal(db.prepare('SELECT 1 FROM app_settings WHERE setting_key = ?')
      .get('sync_bootstrap_pairing_secret:' + PEER), undefined)
  } finally {
    key.fill(0)
    db.close()
  }
})

test('pairing secret refuses unavailable or weak OS secure storage', async () => {
  const db = createDatabase()
  try {
    const weakStorage = {
      ...secureStorage(),
      getSelectedStorageBackend: () => 'basic_text'
    }
    await assert.rejects(
      () => storeBootstrapPairingSecret(db, weakStorage, PEER, FINGERPRINT, Buffer.alloc(32), 'linux'),
      /not sufficiently protected/
    )
  } finally {
    db.close()
  }
})
