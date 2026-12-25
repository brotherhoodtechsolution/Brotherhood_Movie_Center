import type Database from 'better-sqlite3'
import type { PeerCertificate } from 'node:tls'
import { createHash, X509Certificate } from 'node:crypto'
import { verifyLanTlsCaAttestation, type LanTlsCaAttestation } from './sync-lan-tls-identity.ts'
import { verifyDeviceMessageForCredential } from './sync-device-key-storage.ts'

const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/

function requireAdministrator(db: Database.Database, userId: number): void {
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error('An authenticated administrator is required.')
  }
  const user = db.prepare('SELECT app_role, is_active FROM users WHERE id = ?').get(userId) as
    { app_role: string; is_active: number } | undefined
  if (!user || user.is_active !== 1 || user.app_role !== 'admin') {
    throw new Error('Only an active administrator can approve LAN TLS trust.')
  }
}

/**
 * Verifies the CA attestation against the current active device credential,
 * then records an administrator-approved trust anchor. It never adds a CA
 * merely because its certificate is self-signed or its signature is valid.
 */
export function approveAttestedLanTlsCa(
  db: Database.Database,
  attestation: unknown,
  approvedByUserId: number,
  now = new Date().toISOString()
): { deviceId: string; certificateSha256: string; credentialId: string } {
  requireAdministrator(db, approvedByUserId)
  const candidate = attestation as Partial<LanTlsCaAttestation> | null
  if (!candidate || typeof candidate.deviceId !== 'string' || !DEVICE_ID_PATTERN.test(candidate.deviceId)) {
    throw new Error('LAN TLS CA attestation device identity is invalid.')
  }
  const device = db.prepare('SELECT status FROM devices WHERE id = ?').get(candidate.deviceId) as
    { status: string } | undefined
  if (!device || device.status !== 'active') {
    throw new Error('Only an active paired device can receive LAN TLS trust.')
  }
  const syncState = db.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?').get(candidate.deviceId) as
    { sync_status: string } | undefined
  if (!syncState || !['idle', 'synced'].includes(syncState.sync_status)) {
    throw new Error('Device bootstrap or recovery review must be completed before TLS trust approval.')
  }
  const credential = db.prepare(`
    SELECT c.credential_id
    FROM device_credentials c
    INNER JOIN devices d ON d.id = c.device_id
    WHERE c.device_id = ? AND c.status = 'active' AND d.status = 'active'
  `).get(candidate.deviceId) as { credential_id: string } | undefined
  if (!credential) throw new Error('The attesting device has no active signing credential.')
  const verified = verifyLanTlsCaAttestation(
    candidate,
    (deviceId, message, signature) => verifyDeviceMessageForCredential(
      db, deviceId, credential.credential_id, message, signature
    )
  )
  if (db.prepare('SELECT 1 FROM device_tls_ca_trust WHERE certificate_sha256 = ?').get(verified.certificateSha256)) {
    throw new Error('This LAN TLS CA fingerprint has already been registered; rotation requires a new CA.')
  }
  const persistApproval = db.transaction(() => {
    db.prepare(`
      INSERT INTO device_tls_ca_trust (
        certificate_sha256, device_id, credential_id, certificate_pem,
        status, approved_by_user_id, approved_at
      ) VALUES (?, ?, ?, ?, 'active', ?, ?)
    `).run(verified.certificateSha256, verified.deviceId, credential.credential_id,
      verified.certificatePem, approvedByUserId, now)
    db.prepare(`
      INSERT INTO audit_logs(user_id, action, entity, details, created_at)
      VALUES (?, 'lan-tls-ca-approved', 'device_tls_ca_trust', ?, ?)
    `).run(approvedByUserId, JSON.stringify({
      deviceId: verified.deviceId,
      credentialId: credential.credential_id,
      certificateSha256: verified.certificateSha256
    }), now)
  })
  persistApproval()
  return {
    deviceId: verified.deviceId,
    certificateSha256: verified.certificateSha256,
    credentialId: credential.credential_id
  }
}

/** Revokes a CA trust anchor permanently; re-approval requires a newly issued CA fingerprint. */
export function revokeLanTlsCaTrust(
  db: Database.Database,
  certificateSha256: string,
  revokedByUserId: number,
  reason: string,
  now = new Date().toISOString()
): void {
  requireAdministrator(db, revokedByUserId)
  if (typeof certificateSha256 !== 'string' || !FINGERPRINT_PATTERN.test(certificateSha256) ||
      typeof reason !== 'string' || !reason.trim() || reason.trim().length > 500) {
    throw new Error('A valid CA fingerprint and short revocation reason are required.')
  }
  const revoke = db.transaction(() => {
    const row = db.prepare(`
      SELECT device_id, status FROM device_tls_ca_trust WHERE certificate_sha256 = ?
    `).get(certificateSha256) as { device_id: string; status: string } | undefined
    if (!row || row.status !== 'active') {
      throw new Error('Only an active LAN TLS CA trust anchor can be revoked.')
    }
    db.prepare(`
      UPDATE device_tls_ca_trust SET status = 'revoked', revoked_at = ?
      WHERE certificate_sha256 = ? AND status = 'active'
    `).run(now, certificateSha256)
    db.prepare(`
      INSERT INTO audit_logs(user_id, action, entity, details, created_at)
      VALUES (?, 'lan-tls-ca-revoked', 'device_tls_ca_trust', ?, ?)
    `).run(revokedByUserId, JSON.stringify({
      deviceId: row.device_id, certificateSha256, reason: reason.trim()
    }), now)
  })
  revoke()
}

/** Returns only currently approved anchors belonging to active, approved peers. */
export function listActiveLanTlsCaTrust(
  db: Database.Database,
  now = Date.now()
): Array<{
  deviceId: string
  credentialId: string
  certificatePem: string
  certificateSha256: string
}> {
  const rows = db.prepare(`
    SELECT t.device_id AS deviceId, t.credential_id AS credentialId,
      t.certificate_pem AS certificatePem, t.certificate_sha256 AS certificateSha256
    FROM device_tls_ca_trust t
    INNER JOIN devices d ON d.id = t.device_id AND d.status = 'active'
    INNER JOIN device_credentials c ON c.credential_id = t.credential_id
      AND c.device_id = t.device_id AND c.status = 'active'
    INNER JOIN sync_state s ON s.device_id = t.device_id AND s.sync_status IN ('idle', 'synced')
    WHERE t.status = 'active'
    ORDER BY t.device_id, t.approved_at
  `).all() as Array<{
    deviceId: string
    credentialId: string
    certificatePem: string
    certificateSha256: string
  }>
  return rows.filter((row) => {
    try {
      const certificate = new X509Certificate(row.certificatePem)
      const validFrom = Date.parse(certificate.validFrom)
      const validTo = Date.parse(certificate.validTo)
      const fingerprint = createHash('sha256').update(certificate.raw).digest('hex')
      return certificate.ca &&
        certificate.subject === certificate.issuer &&
        certificate.verify(certificate.publicKey) &&
        Number.isFinite(validFrom) &&
        Number.isFinite(validTo) &&
        validFrom < validTo &&
        now >= validFrom &&
        now <= validTo &&
        fingerprint === row.certificateSha256
    } catch {
      return false
    }
  })
}

/**
 * Authorizes a presented TLS client leaf against an administrator-approved
 * CA, its paired device identity, and the active credential recorded at
 * approval time. Any malformed certificate or registry error rejects access.
 */
export function authorizeLanTlsPeerCertificate(
  db: Database.Database,
  peerCertificate: { raw?: Buffer },
  now = Date.now()
): boolean {
  try {
    if (!peerCertificate || !Buffer.isBuffer(peerCertificate.raw) ||
        peerCertificate.raw.length === 0 || peerCertificate.raw.length > 64 * 1024 ||
        !Number.isFinite(now)) return false

    const leaf = new X509Certificate(peerCertificate.raw)
    if (leaf.ca || !leaf.subject.startsWith('CN=Brotherhood Movie Center client ')) return false

    const deviceId = leaf.subject.slice('CN=Brotherhood Movie Center client '.length)
    if (!DEVICE_ID_PATTERN.test(deviceId) ||
        leaf.subject !== `CN=Brotherhood Movie Center client ${deviceId}`) return false

    const validFrom = Date.parse(leaf.validFrom)
    const validTo = Date.parse(leaf.validTo)
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) ||
        validFrom >= validTo || now < validFrom || now > validTo ||
        !leaf.keyUsage?.includes('1.3.6.1.5.5.7.3.2')) return false

    const trusted = listActiveLanTlsCaTrust(db, now).find((item) => item.deviceId === deviceId)
    if (!trusted) return false
    const ca = new X509Certificate(trusted.certificatePem)
    return leaf.issuer === ca.subject && leaf.verify(ca.publicKey)
  } catch {
    return false
  }
}

/**
 * Adapts the live database authorization check to the HTTPS server callback.
 * The registry is queried for every TLS request so revocation/device-state
 * changes take effect without rebuilding a cached trust decision.
 */
export function createLanTlsPeerAuthorizer(
  db: Database.Database
): (certificate: PeerCertificate) => boolean {
  return (certificate) => authorizeLanTlsPeerCertificate(db, certificate)
}
