import type Database from 'better-sqlite3'
import { createHash, createPublicKey, type KeyObject } from 'node:crypto'
import type { AuthenticatedPairingPeerIdentity } from './sync-pairing-authenticated.ts'
import {
  activateDeviceCredential,
  registerDeviceCredential,
  type RegisteredDeviceCredential
} from './sync-device-credentials.ts'

const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/

function requireAdministrator(db: Database.Database, userId: number): void {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error('An authenticated administrator is required.')
  }
  const user = db.prepare(
    'SELECT app_role, is_active FROM users WHERE id = ?'
  ).get(userId) as { app_role: string; is_active: number } | undefined
  if (!user || user.is_active !== 1 || user.app_role !== 'admin') {
    throw new Error('Only an active administrator can manage paired devices.')
  }
}

function validatePeerIdentity(
  identity: AuthenticatedPairingPeerIdentity
): { deviceId: string; publicKeyDerBase64: string; fingerprint: string } {
  if (!identity || identity.pendingApprovalRequired !== true ||
      typeof identity.deviceId !== 'string' || !DEVICE_ID_PATTERN.test(identity.deviceId) ||
      typeof identity.publicKeyDerBase64 !== 'string' ||
      typeof identity.keyFingerprint !== 'string' || !FINGERPRINT_PATTERN.test(identity.keyFingerprint)) {
    throw new Error('Authenticated pairing identity is invalid.')
  }
  if (identity.publicKeyDerBase64.length > 2048 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(identity.publicKeyDerBase64)) {
    throw new Error('Paired device public key encoding is invalid.')
  }
  const der = Buffer.from(identity.publicKeyDerBase64, 'base64')
  if (!der.length || der.toString('base64') !== identity.publicKeyDerBase64) {
    throw new Error('Paired device public key encoding is invalid.')
  }
  let key: KeyObject
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    throw new Error('Paired device public key is invalid.')
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Paired device credential must use Ed25519.')
  }
  const fingerprint = createHash('sha256').update(der).digest('hex')
  if (fingerprint !== identity.keyFingerprint) {
    throw new Error('Paired device public key fingerprint does not match.')
  }
  return {
    deviceId: identity.deviceId,
    publicKeyDerBase64: identity.publicKeyDerBase64,
    fingerprint
  }
}

/**
 * Records the peer identity returned by a completed authenticated handshake.
 * The peer and credential remain pending; this function never grants trust.
 * Call only after the pairing coordinator has successfully verified the final
 * acknowledgement and while an authenticated administrator is initiating pairing.
 */
export function registerAuthenticatedPairingPeer(
  db: Database.Database,
  identity: AuthenticatedPairingPeerIdentity,
  deviceName: string,
  initiatedByUserId: number,
  now = new Date().toISOString()
): RegisteredDeviceCredential {
  requireAdministrator(db, initiatedByUserId)
  const peer = validatePeerIdentity(identity)
  if (typeof deviceName !== 'string' || !deviceName.trim() || deviceName.trim().length > 80) {
    throw new Error('Device name must contain 1 to 80 characters.')
  }

  const register = db.transaction(() => {
    const existing = db.prepare(
      'SELECT status FROM devices WHERE id = ?'
    ).get(peer.deviceId) as { status: string } | undefined
    if (existing?.status === 'revoked') {
      throw new Error('A revoked device cannot be paired again.')
    }
    if (existing && existing.status !== 'bootstrap_pending' && existing.status !== 'pending_approval') {
      throw new Error('This device is already registered; review its existing trust state.')
    }

    if (!existing) {
      db.prepare(
        "INSERT INTO devices(id, device_name, registered_at, status) VALUES (?, ?, ?, 'pending_approval')"
      ).run(peer.deviceId, deviceName.trim(), now)
    } else {
      db.prepare(
        "UPDATE devices SET device_name = ?, status = 'pending_approval' WHERE id = ?"
      ).run(deviceName.trim(), peer.deviceId)
    }

    const credential = registerDeviceCredential(db, peer.deviceId, peer.publicKeyDerBase64)
    db.prepare(
      "INSERT INTO sync_state(device_id, sync_status) VALUES (?, 'pending_approval') ON CONFLICT(device_id) DO UPDATE SET sync_status = 'pending_approval'"
    ).run(peer.deviceId)
    db.prepare(
      "INSERT INTO audit_logs(user_id, action, entity, details, created_at) VALUES (?, 'pairing-pending-approval', 'devices', ?, ?)"
    ).run(initiatedByUserId, JSON.stringify({
      deviceId: peer.deviceId,
      credentialId: credential.credentialId,
      keyFingerprint: peer.fingerprint
    }), now)
    return credential
  })
  return register()
}

/** Explicitly approves a pending peer credential. Only an active administrator may do so. */
export function approvePairedDevice(
  db: Database.Database,
  credentialId: string,
  approvedByUserId: number,
  now = new Date().toISOString()
): void {
  requireAdministrator(db, approvedByUserId)
  if (typeof credentialId !== 'string' || !DEVICE_ID_PATTERN.test(credentialId)) {
    throw new Error('Device credential identifier is invalid.')
  }
  const approve = db.transaction(() => {
    const credential = db.prepare(
      'SELECT device_id, status FROM device_credentials WHERE credential_id = ?'
    ).get(credentialId) as { device_id: string; status: string } | undefined
    if (!credential || credential.status !== 'pending') {
      throw new Error('Only an existing pending device credential can be approved.')
    }
    const device = db.prepare(
      'SELECT status FROM devices WHERE id = ?'
    ).get(credential.device_id) as { status: string } | undefined
    if (!device || device.status !== 'pending_approval') {
      throw new Error('Device is not awaiting administrator approval.')
    }
    activateDeviceCredential(db, credentialId, now)
    db.prepare("UPDATE devices SET status = 'active' WHERE id = ?").run(credential.device_id)
    db.prepare(
      "INSERT INTO sync_state(device_id, sync_status) VALUES (?, 'idle') ON CONFLICT(device_id) DO UPDATE SET sync_status = 'idle'"
    ).run(credential.device_id)
    db.prepare(
      "INSERT INTO audit_logs(user_id, action, entity, details, created_at) VALUES (?, 'pairing-approved', 'devices', ?, ?)"
    ).run(approvedByUserId, JSON.stringify({
      deviceId: credential.device_id,
      credentialId
    }), now)
  })
  approve()
}
