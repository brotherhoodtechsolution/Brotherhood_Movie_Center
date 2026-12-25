import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { lanTlsCaTrustMigration } from '../src/main/database/migrations/014_lan_tls_ca_trust.ts'
import { createLanTlsCaAttestation } from '../src/main/database/sync-lan-tls-identity.ts'
import {
  approveAttestedLanTlsCa,
  listActiveLanTlsCaTrust,
  revokeLanTlsCaTrust
} from '../src/main/database/sync-lan-tls-trust.ts'

const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CREDENTIAL_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CA_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBWTCCAQugAwIBAgIUKPX/h9gOGCpVXiWWLgZOk0IBekIwBQYDK2VwMBoxGDAW
BgNVBAMMD0JNQyBUZXN0IExBTiBDQTAeFw0yNjEyMjMyMDA0NDNaFw0zNjEyMjAy
MDA0NDNaMBoxGDAWBgNVBAMMD0JNQyBUZXN0IExBTiBDQTAqMAUGAytlcAMhACVX
zYgF1qK6F6L53rqrHq2B02bYZ9R48rGGGL4+cSWYo2MwYTAdBgNVHQ4EFgQUvF0N
7bSTOEQkJ/TCJzxsWiRD/KUwHwYDVR0jBBgwFoAUvF0N7bSTOEQkJ/TCJzxsWiRD
/KUwDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAQYwBQYDK2VwA0EAZzzk
KIA9m9K98dQ1xLSzQ6R7f2SAsIAfRvshkj/ZjH8KIe9aNpfQYB7WbuoAluzE70ZF
CkV+EyLl0/R5vVWfDQ==
-----END CERTIFICATE-----`

function database(publicKeyDerBase64: string): Database.Database {
  const db = new Database(':memory:')
  const keyFingerprint = createHash('sha256').update(Buffer.from(publicKeyDerBase64, 'base64')).digest('hex')
  db.pragma('foreign_keys = ON')
  db.exec(`
    CREATE TABLE users(id INTEGER PRIMARY KEY, app_role TEXT NOT NULL, is_active INTEGER NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE device_credentials(credential_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, algorithm TEXT NOT NULL, public_key_der_base64 TEXT NOT NULL, key_fingerprint_sha256 TEXT NOT NULL, status TEXT NOT NULL, activated_at TEXT, last_authenticated_at TEXT);
    CREATE TABLE sync_state(device_id TEXT PRIMARY KEY, sync_status TEXT NOT NULL);
    CREATE TABLE audit_logs(user_id INTEGER, action TEXT, entity TEXT, details TEXT, created_at TEXT);
  `)
  db.prepare('INSERT INTO users VALUES (1, ?, 1)').run('admin')
  db.prepare('INSERT INTO users VALUES (2, ?, 1)').run('manager')
  db.prepare('INSERT INTO devices VALUES (?, ?)').run(DEVICE_ID, 'active')
  db.prepare('INSERT INTO device_credentials VALUES (?, ?, ?, ?, ?, ?, ?, NULL)').run(CREDENTIAL_ID, DEVICE_ID, 'Ed25519', publicKeyDerBase64, keyFingerprint, 'active', '2026-01-01T00:00:00.000Z')
  db.prepare('INSERT INTO sync_state VALUES (?, ?)').run(DEVICE_ID, 'idle')
  lanTlsCaTrustMigration.up(db)
  return db
}

test('LAN TLS CA trust requires administrator approval and binds the active device credential', async () => {
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const db = database(publicKeyDerBase64)
  try {
    const attestation = await createLanTlsCaAttestation(
      DEVICE_ID,
      CA_CERTIFICATE,
      async (message) => sign(null, Buffer.concat([Buffer.from('BMC-DEVICE-SIGNATURE-V1:'), Buffer.from(message)]), pair.privateKey).toString('base64url')
    )
    assert.throws(
      () => approveAttestedLanTlsCa(db, attestation, 2),
      /Only an active administrator/
    )
    const approved = approveAttestedLanTlsCa(db, attestation, 1)
    assert.equal(approved.deviceId, DEVICE_ID)
    assert.equal(approved.credentialId, CREDENTIAL_ID)
    assert.equal(listActiveLanTlsCaTrust(db).length, 1)
    assert.throws(
      () => approveAttestedLanTlsCa(db, attestation, 1),
      /already been registered/
    )
  } finally {
    db.close()
  }
})

test('LAN TLS CA trust rejects devices in bootstrap or recovery review and supports permanent revocation', async () => {
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const db = database(publicKeyDerBase64)
  try {
    const attestation = await createLanTlsCaAttestation(
      DEVICE_ID,
      CA_CERTIFICATE,
      async (message) => sign(null, Buffer.concat([Buffer.from('BMC-DEVICE-SIGNATURE-V1:'), Buffer.from(message)]), pair.privateKey).toString('base64url')
    )
    db.prepare('UPDATE sync_state SET sync_status = ? WHERE device_id = ?').run('recovery_required', DEVICE_ID)
    assert.throws(
      () => approveAttestedLanTlsCa(db, attestation, 1),
      /bootstrap or recovery review/
    )
    db.prepare('UPDATE sync_state SET sync_status = ? WHERE device_id = ?').run('idle', DEVICE_ID)
    const approved = approveAttestedLanTlsCa(db, attestation, 1)
    revokeLanTlsCaTrust(db, approved.certificateSha256, 1, 'Device CA rotated')
    assert.equal(listActiveLanTlsCaTrust(db).length, 0)
    assert.throws(
      () => revokeLanTlsCaTrust(db, approved.certificateSha256, 1, 'Repeated revoke'),
      /Only an active/
    )
  } finally {
    db.close()
  }
})


test('LAN TLS CA trust rejects an attestation signed by a different device credential', async () => {
  const registeredPair = generateKeyPairSync('ed25519')
  const unregisteredPair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = registeredPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const db = database(publicKeyDerBase64)
  try {
    const attestation = await createLanTlsCaAttestation(
      DEVICE_ID,
      CA_CERTIFICATE,
      async (message) => sign(
        null,
        Buffer.concat([Buffer.from('BMC-DEVICE-SIGNATURE-V1:'), Buffer.from(message)]),
        unregisteredPair.privateKey
      ).toString('base64url')
    )
    assert.throws(
      () => approveAttestedLanTlsCa(db, attestation, 1),
      /not signed by the claimed active device identity/
    )
    assert.equal(listActiveLanTlsCaTrust(db).length, 0)
  } finally {
    db.close()
  }
})


test('LAN TLS trust listing rejects expired, not-yet-valid and altered CA anchors', async () => {
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const db = database(publicKeyDerBase64)
  try {
    const attestation = await createLanTlsCaAttestation(
      DEVICE_ID,
      CA_CERTIFICATE,
      async (message) => sign(
        null,
        Buffer.concat([Buffer.from('BMC-DEVICE-SIGNATURE-V1:'), Buffer.from(message)]),
        pair.privateKey
      ).toString('base64url')
    )
    approveAttestedLanTlsCa(db, attestation, 1)
    assert.equal(listActiveLanTlsCaTrust(db, Date.parse('2026-12-23T20:04:42.000Z')).length, 0)
    assert.equal(listActiveLanTlsCaTrust(db, Date.parse('2036-12-21T00:00:00.000Z')).length, 0)
    assert.equal(listActiveLanTlsCaTrust(db).length, 1)

    db.prepare('UPDATE device_tls_ca_trust SET certificate_pem = ? WHERE certificate_sha256 = ?')
      .run('not a certificate', attestation.certificateSha256)
    assert.equal(listActiveLanTlsCaTrust(db).length, 0)
  } finally {
    db.close()
  }
})
