import assert from 'node:assert/strict'
import Database from 'better-sqlite3'
import test from 'node:test'
import type { SecureStorageAdapter } from '../src/main/database/sync-device-key-storage.ts'
import {
  clearBootstrapUploadSession,
  getBootstrapUploadSession,
  saveBootstrapUploadSession,
  type BootstrapUploadSessionBinding
} from '../src/main/database/sync-bootstrap-upload-session.ts'

const source = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const recipient = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const snapshot = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const sessionUrl = 'https://www.googleapis.com/upload/drive/v3/files?upload_id=private-session-token'
const binding: BootstrapUploadSessionBinding = {
  snapshotId: snapshot,
  sourceDeviceId: source,
  recipientDeviceId: recipient,
  transferSha256: 'a'.repeat(64),
  totalBytes: 4096
}

function fixture(): { db: Database.Database; safeStorage: SecureStorageAdapter } {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL, updated_at TEXT);
  `)
  db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run('sync_device_id', source)
  const safeStorage = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value: string) => Buffer.from(value, 'utf8').map((byte) => byte ^ 0x5a),
    decryptStringAsync: async (value: Buffer) => ({
      result: Buffer.from(value.map((byte) => byte ^ 0x5a)).toString('utf8'),
      shouldReEncrypt: false
    })
  }
  return { db, safeStorage }
}

test('upload session is stored only as OS-encrypted data and recovers for the exact transfer binding', async () => {
  const { db, safeStorage } = fixture()
  try {
    await saveBootstrapUploadSession({ db, safeStorage, binding, sessionUrl })
    const row = db.prepare('SELECT setting_value FROM app_settings WHERE setting_key LIKE ?')
      .get('sync_bootstrap_upload_session:%') as { setting_value: string }
    assert.equal(Buffer.from(row.setting_value, 'base64').toString('utf8').includes('private-session-token'), false)
    assert.equal(await getBootstrapUploadSession({ db, safeStorage, binding }), sessionUrl)
  } finally { db.close() }
})

test('upload session cannot be recovered for a different digest, recipient, or local device', async () => {
  const { db, safeStorage } = fixture()
  try {
    await saveBootstrapUploadSession({ db, safeStorage, binding, sessionUrl })
    await assert.rejects(getBootstrapUploadSession({
      db, safeStorage, binding: { ...binding, transferSha256: 'b'.repeat(64) }
    }), /does not match the prepared transfer/)
    await assert.rejects(getBootstrapUploadSession({
      db, safeStorage, binding: { ...binding, recipientDeviceId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }
    }), /does not match the prepared transfer/)
  } finally { db.close() }
})

test('expired upload session is cleared and requires a fresh Drive session', async () => {
  const { db, safeStorage } = fixture()
  try {
    await saveBootstrapUploadSession({
      db, safeStorage, binding, sessionUrl,
      createdAt: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString()
    })
    assert.equal(await getBootstrapUploadSession({ db, safeStorage, binding }), null)
    const row = db.prepare('SELECT setting_value FROM app_settings WHERE setting_key LIKE ?')
      .get('sync_bootstrap_upload_session:%')
    assert.equal(row, undefined)
  } finally { db.close() }
})

test('upload session re-encryption validates and replaces ciphertext safely', async () => {
  const { db, safeStorage } = fixture()
  try {
    await saveBootstrapUploadSession({ db, safeStorage, binding, sessionUrl })
    const before = db.prepare('SELECT setting_value FROM app_settings WHERE setting_key LIKE ?')
      .get('sync_bootstrap_upload_session:%') as { setting_value: string }
    const rotatingStorage: SecureStorageAdapter = {
      ...safeStorage,
      decryptStringAsync: async (value) => {
        const decrypted = await safeStorage.decryptStringAsync(value)
        return { ...decrypted, shouldReEncrypt: true }
      }
    }
    assert.equal(await getBootstrapUploadSession({ db, safeStorage: rotatingStorage, binding }), sessionUrl)
    const after = db.prepare('SELECT setting_value FROM app_settings WHERE setting_key LIKE ?')
      .get('sync_bootstrap_upload_session:%') as { setting_value: string }
    assert.notEqual(after.setting_value, before.setting_value)
    assert.equal(await getBootstrapUploadSession({ db, safeStorage, binding }), sessionUrl)
  } finally { db.close() }
})

test('upload session refuses oversized ciphertext during key rotation without replacing stored data', async () => {
  const { db, safeStorage } = fixture()
  try {
    await saveBootstrapUploadSession({ db, safeStorage, binding, sessionUrl })
    const before = db.prepare('SELECT setting_value FROM app_settings WHERE setting_key LIKE ?')
      .get('sync_bootstrap_upload_session:%') as { setting_value: string }
    const invalidRotatingStorage: SecureStorageAdapter = {
      ...safeStorage,
      decryptStringAsync: async (value) => {
        const decrypted = await safeStorage.decryptStringAsync(value)
        return { ...decrypted, shouldReEncrypt: true }
      },
      encryptStringAsync: async () => Buffer.alloc(16 * 1024 + 1)
    }
    await assert.rejects(
      getBootstrapUploadSession({ db, safeStorage: invalidRotatingStorage, binding }),
      /valid rotated upload-session data/
    )
    const after = db.prepare('SELECT setting_value FROM app_settings WHERE setting_key LIKE ?')
      .get('sync_bootstrap_upload_session:%') as { setting_value: string }
    assert.equal(after.setting_value, before.setting_value)
  } finally { db.close() }
})

test('upload session rejects unsafe URLs and can be explicitly cleared', async () => {
  const { db, safeStorage } = fixture()
  try {
    await assert.rejects(saveBootstrapUploadSession({
      db, safeStorage, binding, sessionUrl: 'https://attacker.example/session'
    }), /unsafe/)
    await saveBootstrapUploadSession({ db, safeStorage, binding, sessionUrl })
    clearBootstrapUploadSession(db, snapshot)
    assert.equal(await getBootstrapUploadSession({ db, safeStorage, binding }), null)
  } finally { db.close() }
})
