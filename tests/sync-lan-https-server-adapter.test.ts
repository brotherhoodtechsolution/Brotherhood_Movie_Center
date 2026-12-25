import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { createHash, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { generateLanTlsCa, issueLanTlsCertificate } from '../src/main/database/sync-lan-tls-certificates.ts'
import { storeLanTlsCaMaterial } from '../src/main/database/sync-lan-tls-ca-storage.ts'
import { lanTlsCaTrustMigration } from '../src/main/database/migrations/014_lan_tls_ca_trust.ts'
import { createDatabaseLanHttpsServerOptions } from '../src/main/database/sync-lan-https-server-adapter.ts'
import type { SecureStorageAdapter } from '../src/main/database/sync-device-key-storage.ts'

const LOCAL_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PEER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const PEER_CREDENTIAL_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function secureStorage(): SecureStorageAdapter {
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'win32',
    encryptStringAsync: async (value) => Buffer.from(value, 'utf8'),
    decryptStringAsync: async (value) => ({ result: value.toString('utf8'), shouldReEncrypt: false })
  }
}

function createDatabase(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE users(id INTEGER PRIMARY KEY, app_role TEXT NOT NULL, is_active INTEGER NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE sync_state(device_id TEXT PRIMARY KEY, sync_status TEXT NOT NULL);
    CREATE TABLE device_credentials(
      credential_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, algorithm TEXT NOT NULL,
      public_key_der_base64 TEXT NOT NULL, key_fingerprint_sha256 TEXT NOT NULL,
      status TEXT NOT NULL, activated_at TEXT, last_authenticated_at TEXT
    );
    CREATE TABLE audit_logs(user_id INTEGER, action TEXT, entity TEXT, details TEXT, created_at TEXT);
  `)
  db.prepare('INSERT INTO app_settings VALUES (?, ?)').run('sync_device_id', LOCAL_ID)
  db.prepare('INSERT INTO users VALUES (1, ?, 1)').run('admin')
  db.prepare('INSERT INTO devices VALUES (?, ?)').run(LOCAL_ID, 'active')
  db.prepare('INSERT INTO devices VALUES (?, ?)').run(PEER_ID, 'active')
  db.prepare('INSERT INTO sync_state VALUES (?, ?)').run(LOCAL_ID, 'idle')
  db.prepare('INSERT INTO sync_state VALUES (?, ?)').run(PEER_ID, 'idle')
  const peerIdentity = generateKeyPairSync('ed25519')
  const publicKey = peerIdentity.publicKey.export({ format: 'der', type: 'spki' })
  const publicKeyBase64 = publicKey.toString('base64')
  const fingerprint = createHash('sha256').update(publicKey).digest('hex')
  db.prepare('INSERT INTO device_credentials VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run(PEER_CREDENTIAL_ID, PEER_ID, 'Ed25519', publicKeyBase64, fingerprint, 'active', '2026-01-01T00:00:00.000Z')
  lanTlsCaTrustMigration.up(db)
  return db
}

test('database LAN HTTPS adapter builds pinned mutual-TLS configuration without opening a listener', async () => {
  const db = createDatabase()
  const directory = (await import('node:fs')).mkdtempSync(
    (await import('node:path')).join((await import('node:os')).tmpdir(), 'bmc-lan-server-adapter-')
  )
  const storage = secureStorage()
  try {
    const localCa = await generateLanTlsCa(LOCAL_ID)
    await storeLanTlsCaMaterial(storage, directory, LOCAL_ID, localCa.certificatePem, localCa.privateKeyPem, 'win32')

    const peerCa = await generateLanTlsCa(PEER_ID)
    const peerCertificate = new X509Certificate(peerCa.certificatePem)
    db.prepare(`
      INSERT INTO device_tls_ca_trust
        (certificate_sha256, device_id, credential_id, certificate_pem, status, approved_by_user_id, approved_at)
      VALUES (?, ?, ?, ?, 'active', 1, ?)
    `).run(
      createHash('sha256').update(peerCertificate.raw).digest('hex'),
      PEER_ID,
      PEER_CREDENTIAL_ID,
      peerCa.certificatePem,
      '2026-01-01T00:00:00.000Z'
    )

    const options = await createDatabaseLanHttpsServerOptions(
      db, storage, directory,
      { interfaceName: 'Wi-Fi', address: '192.168.1.20', port: 4444 },
      'win32'
    )
    const certificateChain = options.tls.cert as string
    const firstCertificate = certificateChain.split('-----END CERTIFICATE-----', 1)[0] + '-----END CERTIFICATE-----'
    const serverLeaf = new X509Certificate(firstCertificate)
    assert.equal(serverLeaf.subject, `CN=Brotherhood Movie Center server ${LOCAL_ID}`)
    assert.match(serverLeaf.subjectAltName ?? '', /IP Address:192[.]168[.]1[.]20/)
    assert.equal(options.tls.ca instanceof Array, true)
    assert.equal(options.tls.ca.length, 1)
    assert.equal(typeof options.authorizePeer, 'function')
    assert.equal(typeof options.processFrame, 'function')

    const peerClient = await issueLanTlsCertificate(
      PEER_ID, 'client', peerCa.certificatePem, peerCa.privateKeyPem,
      { dnsNames: ['peer.local'] }
    )
    assert.equal(options.authorizePeer(new X509Certificate(peerClient.certificatePem) as import('node:tls').PeerCertificate), true)
  } finally {
    db.close()
    ;(await import('node:fs')).rmSync(directory, { recursive: true, force: true })
  }
})

test('database LAN HTTPS adapter refuses to prepare a listener without approved peer trust', async () => {
  const db = createDatabase()
  try {
    await assert.rejects(
      () => createDatabaseLanHttpsServerOptions(
        db, secureStorage(), 'unused',
        { interfaceName: 'Wi-Fi', address: '192.168.1.20', port: 4444 },
        'win32'
      ),
      /No administrator-approved LAN TLS peer certificates/
    )
  } finally {
    db.close()
  }
})
