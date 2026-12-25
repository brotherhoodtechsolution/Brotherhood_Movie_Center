import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import {
  createHash,
  generateKeyPairSync,
  sign,
  X509Certificate
} from 'node:crypto'
import { lanTlsCaTrustMigration } from '../src/main/database/migrations/014_lan_tls_ca_trust.ts'
import { generateLanTlsCa, issueLanTlsCertificate } from '../src/main/database/sync-lan-tls-certificates.ts'
import { authorizeLanTlsPeerCertificate, approveAttestedLanTlsCa, createLanTlsPeerAuthorizer } from '../src/main/database/sync-lan-tls-trust.ts'
import { createLanTlsCaAttestation } from '../src/main/database/sync-lan-tls-identity.ts'

const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function database(publicKeyDerBase64: string): Database.Database {
  const db = new Database(':memory:')
  const fingerprint = createHash('sha256').update(Buffer.from(publicKeyDerBase64, 'base64')).digest('hex')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY, app_role TEXT NOT NULL, is_active INTEGER NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE device_credentials(credential_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, algorithm TEXT NOT NULL, public_key_der_base64 TEXT NOT NULL, key_fingerprint_sha256 TEXT NOT NULL, status TEXT NOT NULL, activated_at TEXT, last_authenticated_at TEXT);
    CREATE TABLE sync_state(device_id TEXT PRIMARY KEY, sync_status TEXT NOT NULL);
    CREATE TABLE audit_logs(user_id INTEGER, action TEXT, entity TEXT, details TEXT, created_at TEXT);
  `)
  db.prepare('INSERT INTO users VALUES (1, ?, 1)').run('admin')
  db.prepare('INSERT INTO devices VALUES (?, ?)').run(DEVICE_ID, 'active')
  db.prepare('INSERT INTO device_credentials VALUES (?, ?, ?, ?, ?, ?, ?, NULL)')
    .run('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', DEVICE_ID, 'Ed25519', publicKeyDerBase64, fingerprint, 'active', '2026-01-01T00:00:00.000Z')
  db.prepare('INSERT INTO sync_state VALUES (?, ?)').run(DEVICE_ID, 'idle')
  lanTlsCaTrustMigration.up(db)
  return db
}

test('LAN TLS peer authorization requires an approved CA and client-auth leaf for the paired device', async () => {
  const identity = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = identity.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const db = database(publicKeyDerBase64)
  try {
    const ca = await generateLanTlsCa(DEVICE_ID)
    const attestation = await createLanTlsCaAttestation(
      DEVICE_ID,
      ca.certificatePem,
      async (message) => sign(
        null,
        Buffer.concat([Buffer.from('BMC-DEVICE-SIGNATURE-V1:'), Buffer.from(message)]),
        identity.privateKey
      ).toString('base64url')
    )
    approveAttestedLanTlsCa(db, attestation, 1)

    const client = await issueLanTlsCertificate(
      DEVICE_ID,
      'client',
      ca.certificatePem,
      ca.privateKeyPem,
      { dnsNames: ['device.local'], ipAddresses: ['127.0.0.1'] }
    )
    const clientLeaf = new X509Certificate(client.certificatePem)
    assert.equal(authorizeLanTlsPeerCertificate(db, clientLeaf), true)
    const liveAuthorizer = createLanTlsPeerAuthorizer(db)
    assert.equal(liveAuthorizer(clientLeaf), true)
    db.prepare("UPDATE devices SET status = 'revoked' WHERE id = ?").run(DEVICE_ID)
    assert.equal(liveAuthorizer(clientLeaf), false)

    const server = await issueLanTlsCertificate(
      DEVICE_ID,
      'server',
      ca.certificatePem,
      ca.privateKeyPem,
      { dnsNames: ['device.local'] }
    )
    assert.equal(authorizeLanTlsPeerCertificate(db, new X509Certificate(server.certificatePem)), false)
    assert.equal(authorizeLanTlsPeerCertificate(db, { raw: Buffer.from('not a certificate') }), false)
  } finally {
    db.close()
  }
})

test('LAN TLS peer authorization rejects a valid client leaf when its CA has not been approved', async () => {
  const identity = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = identity.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const db = database(publicKeyDerBase64)
  try {
    const ca = await generateLanTlsCa(DEVICE_ID)
    const client = await issueLanTlsCertificate(
      DEVICE_ID,
      'client',
      ca.certificatePem,
      ca.privateKeyPem,
      { dnsNames: ['device.local'] }
    )
    assert.equal(authorizeLanTlsPeerCertificate(db, new X509Certificate(client.certificatePem)), false)
  } finally {
    db.close()
  }
})
