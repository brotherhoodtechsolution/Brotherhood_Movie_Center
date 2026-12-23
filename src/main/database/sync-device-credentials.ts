import type Database from 'better-sqlite3'
import {
  createHash,
  createPublicKey,
  randomUUID,
  type KeyObject
} from 'node:crypto'

export interface RegisteredDeviceCredential {
  credentialId: string
  deviceId: string
  keyFingerprint: string
  status: 'pending' | 'active' | 'revoked'
}

function parseEd25519PublicKey(encoded: string): { der: Buffer; fingerprint: string } {
  if (typeof encoded !== 'string' || encoded.length > 2048 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error('Device public key encoding is invalid.')
  }
  const der = Buffer.from(encoded, 'base64')
  if (!der.length || der.toString('base64') !== encoded) {
    throw new Error('Device public key encoding is invalid.')
  }
  let key: KeyObject
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    throw new Error('Device public key is invalid.')
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Device credential must use Ed25519.')
  }
  return {
    der,
    fingerprint: createHash('sha256').update(der).digest('hex')
  }
}

/** Stores only a validated public key. New credentials are never trusted automatically. */
export function registerDeviceCredential(
  db: Database.Database,
  deviceId: string,
  publicKeyDerBase64: string
): RegisteredDeviceCredential {
  const parsed = parseEd25519PublicKey(publicKeyDerBase64)
  const device = db.prepare('SELECT status FROM devices WHERE id = ?').get(deviceId) as
    { status: string } | undefined
  if (!device) throw new Error('Cannot register a credential for an unknown device.')
  if (device.status === 'revoked') throw new Error('A revoked device cannot be paired again.')

  const credentialId = randomUUID()
  db.prepare(`
    INSERT INTO device_credentials (
      credential_id, device_id, algorithm, public_key_der_base64,
      key_fingerprint_sha256, status
    ) VALUES (?, ?, 'Ed25519', ?, ?, 'pending')
  `).run(credentialId, deviceId, publicKeyDerBase64, parsed.fingerprint)

  return {
    credentialId,
    deviceId,
    keyFingerprint: parsed.fingerprint,
    status: 'pending'
  }
}

/** Explicit administrator approval is required to activate a pending credential. */
export function activateDeviceCredential(
  db: Database.Database,
  credentialId: string,
  now = new Date().toISOString()
): void {
  const activate = db.transaction(() => {
    const credential = db.prepare(`
      SELECT device_id, status FROM device_credentials WHERE credential_id = ?
    `).get(credentialId) as { device_id: string; status: string } | undefined
    if (!credential) throw new Error('Device credential was not found.')
    if (credential.status !== 'pending') {
      throw new Error('Only a pending device credential can be approved.')
    }
    const device = db.prepare('SELECT status FROM devices WHERE id = ?').get(credential.device_id) as
      { status: string } | undefined
    if (!device || device.status === 'revoked') {
      throw new Error('A revoked or missing device cannot be approved.')
    }
    const active = db.prepare(`
      SELECT credential_id FROM device_credentials
      WHERE device_id = ? AND status = 'active'
    `).get(credential.device_id)
    if (active) throw new Error('This device already has an active credential.')
    db.prepare(`
      UPDATE device_credentials
      SET status = 'active', activated_at = ?
      WHERE credential_id = ? AND status = 'pending'
    `).run(now, credentialId)
  })
  activate()
}

/** Revocation is durable, disables the device in the local peer registry, and is never undone here. */
export function revokeDevice(
  db: Database.Database,
  deviceId: string,
  reason: string,
  now = new Date().toISOString()
): void {
  if (typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500) {
    throw new Error('A short revocation reason is required.')
  }
  const localDevice = db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'").get() as
    { setting_value: string } | undefined
  if (localDevice?.setting_value === deviceId) {
    throw new Error('This computer cannot revoke its own local device identity.')
  }
  const revoke = db.transaction(() => {
    const device = db.prepare('SELECT id FROM devices WHERE id = ?').get(deviceId)
    if (!device) throw new Error('Device was not found.')
    const credentials = db.prepare(`
      SELECT credential_id FROM device_credentials
      WHERE device_id = ? AND status IN ('pending', 'active')
    `).all(deviceId) as { credential_id: string }[]
    for (const credential of credentials) {
      db.prepare(`
        UPDATE device_credentials
        SET status = 'revoked', revoked_at = ?
        WHERE credential_id = ? AND status IN ('pending', 'active')
      `).run(now, credential.credential_id)
      db.prepare(`
        INSERT INTO device_revocation_events(id, device_id, credential_id, reason, revoked_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(randomUUID(), deviceId, credential.credential_id, reason.trim(), now)
    }
    if (credentials.length === 0) {
      db.prepare(`
        INSERT INTO device_revocation_events(id, device_id, reason, revoked_at)
        VALUES (?, ?, ?, ?)
      `).run(randomUUID(), deviceId, reason.trim(), now)
    }
    db.prepare("UPDATE devices SET status = 'revoked' WHERE id = ?").run(deviceId)
    db.prepare(`
      INSERT INTO sync_state(device_id, sync_status)
      VALUES (?, 'revoked')
      ON CONFLICT(device_id) DO UPDATE SET sync_status = 'revoked'
    `).run(deviceId)
  })
  revoke()
}
