import { createHash, X509Certificate } from 'node:crypto'

const ATTESTATION_VERSION = 1 as const
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/
const SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/
const MAX_CERTIFICATE_BYTES = 64 * 1024
const SIGNATURE_CONTEXT = 'BMC-LAN-TLS-CA-ATTESTATION-V1:'

export interface LanTlsCaAttestation {
  version: typeof ATTESTATION_VERSION
  deviceId: string
  certificatePem: string
  certificateSha256: string
  signature: string
}

export interface VerifiedLanTlsCaAttestation {
  deviceId: string
  certificatePem: string
  certificateSha256: string
  validFrom: string
  validTo: string
}

export type LanTlsAttestationSigner = (message: Uint8Array) => Promise<string>
export type LanTlsAttestationVerifier = (
  deviceId: string,
  message: Uint8Array,
  signature: string
) => boolean

function assertDeviceId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !DEVICE_ID_PATTERN.test(value)) {
    throw new Error('LAN TLS attestation device identity is invalid.')
  }
}

function parseSelfSignedCa(certificatePem: unknown): {
  pem: string
  certificate: X509Certificate
  fingerprint: string
} {
  if (typeof certificatePem !== 'string' ||
      Buffer.byteLength(certificatePem, 'utf8') === 0 ||
      Buffer.byteLength(certificatePem, 'utf8') > MAX_CERTIFICATE_BYTES) {
    throw new Error('LAN TLS CA certificate must be a bounded PEM certificate.')
  }

  let certificate: X509Certificate
  try {
    certificate = new X509Certificate(certificatePem)
  } catch {
    throw new Error('LAN TLS CA certificate is not valid X.509 PEM.')
  }

  const pem = certificate.toString()
  if (certificatePem.trim() !== pem.trim() ||
      !certificate.ca ||
      certificate.subject !== certificate.issuer ||
      !certificate.verify(certificate.publicKey)) {
    throw new Error('LAN TLS trust anchor must be one valid self-signed CA certificate.')
  }

  const validFrom = Date.parse(certificate.validFrom)
  const validTo = Date.parse(certificate.validTo)
  if (!Number.isFinite(validFrom) || !Number.isFinite(validTo) ||
      validFrom >= validTo || Date.now() < validFrom || Date.now() > validTo) {
    throw new Error('LAN TLS CA certificate is not currently valid.')
  }

  return {
    pem,
    certificate,
    fingerprint: createHash('sha256').update(certificate.raw).digest('hex')
  }
}

function attestationMessage(deviceId: string, certificateSha256: string): Buffer {
  return Buffer.from(JSON.stringify([
    SIGNATURE_CONTEXT,
    ATTESTATION_VERSION,
    deviceId.toLowerCase(),
    certificateSha256
  ]), 'utf8')
}

/**
 * Binds a self-signed per-device TLS CA certificate to the installation's
 * long-term Ed25519 identity. Signing must be provided by the main process.
 * Creating an attestation does not itself approve or trust the CA.
 */
export async function createLanTlsCaAttestation(
  deviceId: string,
  certificatePem: string,
  signer: LanTlsAttestationSigner
): Promise<LanTlsCaAttestation> {
  assertDeviceId(deviceId)
  if (typeof signer !== 'function') {
    throw new Error('LAN TLS CA attestation requires the local device signer.')
  }
  const parsed = parseSelfSignedCa(certificatePem)
  const message = attestationMessage(deviceId, parsed.fingerprint)
  try {
    const signature = await signer(message)
    if (typeof signature !== 'string' || !SIGNATURE_PATTERN.test(signature)) {
      throw new Error('LAN TLS CA attestation signer returned an invalid signature.')
    }
    const bytes = Buffer.from(signature, 'base64url')
    if (bytes.length !== 64 || bytes.toString('base64url') !== signature) {
      bytes.fill(0)
      throw new Error('LAN TLS CA attestation signer returned an invalid signature.')
    }
    bytes.fill(0)
    return {
      version: ATTESTATION_VERSION,
      deviceId,
      certificatePem: parsed.pem,
      certificateSha256: parsed.fingerprint,
      signature
    }
  } finally {
    message.fill(0)
  }
}

/**
 * Verifies the CA certificate and its Ed25519 identity signature. The caller
 * must separately compare deviceId/fingerprint with the approved peer record
 * and require administrator approval before adding this CA to a TLS trust set.
 */
export function verifyLanTlsCaAttestation(
  value: unknown,
  verifySignature: LanTlsAttestationVerifier
): VerifiedLanTlsCaAttestation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('LAN TLS CA attestation must be an object.')
  }
  const item = value as Record<string, unknown>
  const expectedKeys = ['version', 'deviceId', 'certificatePem', 'certificateSha256', 'signature'].sort()
  if (Object.keys(item).sort().join(',') !== expectedKeys.join(',') ||
      item.version !== ATTESTATION_VERSION ||
      typeof item.certificateSha256 !== 'string' ||
      !FINGERPRINT_PATTERN.test(item.certificateSha256) ||
      typeof item.signature !== 'string' ||
      !SIGNATURE_PATTERN.test(item.signature)) {
    throw new Error('LAN TLS CA attestation has an invalid shape.')
  }
  assertDeviceId(item.deviceId)
  if (typeof verifySignature !== 'function') {
    throw new Error('LAN TLS CA attestation requires an active-device signature verifier.')
  }

  const parsed = parseSelfSignedCa(item.certificatePem)
  if (parsed.fingerprint !== item.certificateSha256) {
    throw new Error('LAN TLS CA certificate fingerprint does not match its attestation.')
  }

  const message = attestationMessage(item.deviceId, parsed.fingerprint)
  try {
    let verified = false
    try {
      verified = verifySignature(item.deviceId, message, item.signature)
    } catch {
      verified = false
    }
    if (!verified) {
      throw new Error('LAN TLS CA attestation is not signed by the claimed active device identity.')
    }
  } finally {
    message.fill(0)
  }

  return {
    deviceId: item.deviceId,
    certificatePem: parsed.pem,
    certificateSha256: parsed.fingerprint,
    validFrom: parsed.certificate.validFrom,
    validTo: parsed.certificate.validTo
  }
}
