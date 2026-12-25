import type Database from 'better-sqlite3'
import { validateLanPeerEndpoint, type LanPeerEndpoint } from './sync-lan-https-client.ts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface StoredLanPeerEndpoint extends LanPeerEndpoint {
  peerDeviceId: string
  deviceName: string
}

function assertPeerCanUseLan(db: Database.Database, peerDeviceId: string): void {
  if (typeof peerDeviceId !== 'string' || !UUID_PATTERN.test(peerDeviceId)) {
    throw new Error('LAN peer device identity is invalid.')
  }
  const peer = db.prepare(`
    SELECT d.id
    FROM devices d
    JOIN sync_state s ON s.device_id = d.id
    JOIN sync_peer_delivery_state delivery ON delivery.peer_device_id = d.id
    WHERE d.id = ? AND d.status = 'active'
      AND s.sync_status IN ('idle', 'synced')
      AND delivery.bootstrap_status = 'ready'
      AND EXISTS (
        SELECT 1
        FROM device_tls_ca_trust trust
        JOIN device_credentials credential
          ON credential.credential_id = trust.credential_id
         AND credential.device_id = trust.device_id
        WHERE trust.device_id = d.id
          AND trust.status = 'active'
          AND credential.status = 'active'
      )
  `).get(peerDeviceId)
  if (!peer) {
    throw new Error('LAN endpoint can be configured only for an active, bootstrapped peer with approved TLS trust.')
  }
}

/** Save one explicitly supplied private IPv4 endpoint for an approved, bootstrapped peer. */
export function saveLanPeerEndpoint(
  db: Database.Database,
  peerDeviceId: string,
  endpointInput: LanPeerEndpoint,
  actorId: number
): StoredLanPeerEndpoint {
  const endpoint = validateLanPeerEndpoint(endpointInput)
  if (!Number.isSafeInteger(actorId) || actorId < 1) {
    throw new Error('A valid administrator identity is required to save a LAN peer endpoint.')
  }
  const save = db.transaction(() => {
    assertPeerCanUseLan(db, peerDeviceId)
    db.prepare(`
      INSERT INTO sync_lan_peer_endpoints(peer_device_id, address, port, updated_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(peer_device_id) DO UPDATE SET
        address = excluded.address,
        port = excluded.port,
        updated_at = CURRENT_TIMESTAMP
    `).run(peerDeviceId, endpoint.address, endpoint.port)
    db.prepare(`
      INSERT INTO audit_logs(user_id, action, entity, details)
      VALUES (?, 'lan-peer-endpoint-saved', 'sync', ?)
    `).run(actorId, JSON.stringify({
      peerDeviceId,
      address: endpoint.address,
      port: endpoint.port
    }))
    const peer = db.prepare(`
      SELECT d.id AS peerDeviceId, d.device_name AS deviceName,
             endpoint.address, endpoint.port
      FROM sync_lan_peer_endpoints endpoint
      JOIN devices d ON d.id = endpoint.peer_device_id
      WHERE endpoint.peer_device_id = ?
    `).get(peerDeviceId) as StoredLanPeerEndpoint
    return peer
  })
  return save()
}

/** Return only endpoints whose peer remains active, bootstrapped, and TLS-trusted. */
export function listLanPeerEndpoints(db: Database.Database): StoredLanPeerEndpoint[] {
  const rows = db.prepare(`
    SELECT d.id AS peerDeviceId, d.device_name AS deviceName,
           endpoint.address, endpoint.port
    FROM sync_lan_peer_endpoints endpoint
    JOIN devices d ON d.id = endpoint.peer_device_id
    JOIN sync_state s ON s.device_id = d.id
    JOIN sync_peer_delivery_state delivery ON delivery.peer_device_id = d.id
    WHERE d.status = 'active'
      AND s.sync_status IN ('idle', 'synced')
      AND delivery.bootstrap_status = 'ready'
      AND EXISTS (
        SELECT 1
        FROM device_tls_ca_trust trust
        JOIN device_credentials credential
          ON credential.credential_id = trust.credential_id
         AND credential.device_id = trust.device_id
        WHERE trust.device_id = d.id
          AND trust.status = 'active'
          AND credential.status = 'active'
      )
    ORDER BY d.device_name COLLATE NOCASE, d.id
  `).all() as StoredLanPeerEndpoint[]
  return rows.map((row) => ({
    ...row,
    ...validateLanPeerEndpoint({ address: row.address, port: row.port })
  }))
}
