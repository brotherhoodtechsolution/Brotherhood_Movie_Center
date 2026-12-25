import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import {
  listLanPeerEndpoints,
  saveLanPeerEndpoint
} from '../src/main/database/sync-lan-peer-endpoints.ts'

const localId = '11111111-1111-4111-8111-111111111111'
const peerId = '22222222-2222-4222-8222-222222222222'

function database(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE devices (
      id TEXT PRIMARY KEY,
      device_name TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE sync_state (
      device_id TEXT PRIMARY KEY,
      sync_status TEXT NOT NULL
    );
    CREATE TABLE sync_peer_delivery_state (
      peer_device_id TEXT PRIMARY KEY,
      bootstrap_status TEXT NOT NULL
    );
    CREATE TABLE device_credentials (
      credential_id TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE device_tls_ca_trust (
      certificate_sha256 TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      credential_id TEXT NOT NULL,
      status TEXT NOT NULL
    );
    CREATE TABLE sync_lan_peer_endpoints (
      peer_device_id TEXT PRIMARY KEY,
      address TEXT NOT NULL,
      port INTEGER NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE audit_logs (
      user_id INTEGER,
      action TEXT,
      entity TEXT,
      details TEXT
    );
  `)
  db.prepare('INSERT INTO devices(id, device_name, status) VALUES (?, ?, ?)').run(localId, 'Local PC', 'active')
  db.prepare('INSERT INTO devices(id, device_name, status) VALUES (?, ?, ?)').run(peerId, 'Office PC', 'active')
  db.prepare('INSERT INTO sync_state(device_id, sync_status) VALUES (?, ?)').run(peerId, 'idle')
  db.prepare('INSERT INTO sync_peer_delivery_state(peer_device_id, bootstrap_status) VALUES (?, ?)').run(peerId, 'ready')
  db.prepare('INSERT INTO device_credentials(credential_id, device_id, status) VALUES (?, ?, ?)').run('credential-1', peerId, 'active')
  db.prepare('INSERT INTO device_tls_ca_trust(certificate_sha256, device_id, credential_id, status) VALUES (?, ?, ?, ?)').run('a'.repeat(64), peerId, 'credential-1', 'active')
  return db
}

test('saves and lists an explicit endpoint only for an active trusted bootstrapped peer', () => {
  const db = database()
  try {
    assert.deepEqual(saveLanPeerEndpoint(
      db, peerId, { address: '192.168.1.25', port: 8765 }, 7
    ), {
      peerDeviceId: peerId,
      deviceName: 'Office PC',
      address: '192.168.1.25',
      port: 8765
    })
    assert.deepEqual(listLanPeerEndpoints(db), [{
      peerDeviceId: peerId,
      deviceName: 'Office PC',
      address: '192.168.1.25',
      port: 8765
    }])
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'lan-peer-endpoint-saved'").get() as { count: number }).count,
      1
    )
  } finally {
    db.close()
  }
})

test('replaces a peer endpoint and records each administrator change', () => {
  const db = database()
  try {
    saveLanPeerEndpoint(db, peerId, { address: '192.168.1.25', port: 8765 }, 7)
    saveLanPeerEndpoint(db, peerId, { address: '10.0.0.8', port: 9000 }, 8)
    assert.deepEqual(listLanPeerEndpoints(db), [{
      peerDeviceId: peerId,
      deviceName: 'Office PC',
      address: '10.0.0.8',
      port: 9000
    }])
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'lan-peer-endpoint-saved'").get() as { count: number }).count,
      2
    )
  } finally {
    db.close()
  }
})

test('rejects public addresses and peers without current bootstrap or TLS approval', () => {
  const db = database()
  try {
    assert.throws(
      () => saveLanPeerEndpoint(db, peerId, { address: '8.8.8.8', port: 8765 }, 7),
      /private unicast/
    )
    db.prepare("UPDATE sync_peer_delivery_state SET bootstrap_status = 'pending' WHERE peer_device_id = ?").run(peerId)
    assert.throws(
      () => saveLanPeerEndpoint(db, peerId, { address: '192.168.1.25', port: 8765 }, 7),
      /active, bootstrapped peer/
    )
    db.prepare("UPDATE sync_peer_delivery_state SET bootstrap_status = 'ready' WHERE peer_device_id = ?").run(peerId)
    db.prepare("UPDATE device_tls_ca_trust SET status = 'revoked' WHERE device_id = ?").run(peerId)
    assert.throws(
      () => saveLanPeerEndpoint(db, peerId, { address: '192.168.1.25', port: 8765 }, 7),
      /active, bootstrapped peer/
    )
  } finally {
    db.close()
  }
})

test('endpoint listing immediately excludes a peer after revocation or deactivation', () => {
  const db = database()
  try {
    saveLanPeerEndpoint(db, peerId, { address: '192.168.1.25', port: 8765 }, 7)
    db.prepare("UPDATE device_tls_ca_trust SET status = 'revoked' WHERE device_id = ?").run(peerId)
    assert.deepEqual(listLanPeerEndpoints(db), [])
    db.prepare("UPDATE device_tls_ca_trust SET status = 'active' WHERE device_id = ?").run(peerId)
    db.prepare("UPDATE devices SET status = 'revoked' WHERE id = ?").run(peerId)
    assert.deepEqual(listLanPeerEndpoints(db), [])
  } finally {
    db.close()
  }
})

test('endpoint and audit record roll back together when audit logging fails', () => {
  const db = database()
  try {
    db.exec(`
      CREATE TRIGGER reject_endpoint_audit BEFORE INSERT ON audit_logs
      BEGIN
        SELECT RAISE(ABORT, 'audit log unavailable');
      END;
    `)
    assert.throws(
      () => saveLanPeerEndpoint(db, peerId, { address: '192.168.1.25', port: 8765 }, 7),
      /audit log unavailable/
    )
    assert.equal(
      (db.prepare('SELECT COUNT(*) AS count FROM sync_lan_peer_endpoints').get() as { count: number }).count,
      0
    )
  } finally {
    db.close()
  }
})
