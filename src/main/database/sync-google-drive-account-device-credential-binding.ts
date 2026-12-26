import {
  createHash,
  createPublicKey,
  verify as cryptoVerify,
  type KeyObject
} from 'node:crypto'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH = /^[a-f0-9]{64}$/
const SIGNATURE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')

export interface GoogleDriveAccountDeviceCredentialBindingBody {
  protocolVersion: 1
  bindingId: string
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  registrationDigest: string
  publicKeyDerBase64: string
  keyFingerprintSha256: string
  createdAt: string
}

export interface GoogleDriveAccountDeviceCredentialBinding extends GoogleDriveAccountDeviceCredentialBindingBody {
  signatureBase64Url: string
}

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('Device credential binding contains an unsupported value.')
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function registrationDigest(registration: GoogleDriveAccountDeviceRegistration): string {
  return sha256(canonical(registration))
}

function bindingId(input: {
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  keyFingerprintSha256: string
}): string {
  const raw = createHash('sha256')
    .update('BMC-ACCOUNT-DEVICE-CREDENTIAL-BINDING-V1:', 'utf8')
    .update(canonical(input), 'utf8')
    .digest('hex')
  const hex = raw.slice(0, 32).split('')
  hex[12] = '5'
  hex[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)
  const value = hex.join('')
  return value.slice(0, 8) + '-' + value.slice(8, 12) + '-' + value.slice(12, 16) + '-' + value.slice(16, 20) + '-' + value.slice(20)
}

function decodePublicKey(encoded: string): { key: KeyObject; der: Buffer; fingerprint: string } {
  if (typeof encoded !== 'string' || encoded.length > 2048 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error('Device credential public key encoding is invalid.')
  }
  const der = Buffer.from(encoded, 'base64')
  if (!der.length || der.toString('base64') !== encoded) {
    der.fill(0)
    throw new Error('Device credential public key encoding is invalid.')
  }
  let key: KeyObject
  try {
    key = createPublicKey({ key: der, format: 'der', type: 'spki' })
  } catch {
    der.fill(0)
    throw new Error('Device credential public key is not a valid SubjectPublicKeyInfo key.')
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    der.fill(0)
    throw new Error('Device credential public key must use Ed25519.')
  }
  return { key, der, fingerprint: sha256(der) }
}

export function buildGoogleDriveAccountDeviceCredentialBindingBody(input: {
  registration: GoogleDriveAccountDeviceRegistration
  publicKeyDerBase64: string
  createdAt: string
}): GoogleDriveAccountDeviceCredentialBindingBody {
  const registration = input.registration
  if (!registration || registration.protocolVersion !== 1 ||
      !UUID.test(registration.workspaceId) || !UUID.test(registration.deviceId) ||
      !Number.isSafeInteger(registration.registrationGeneration) || registration.registrationGeneration < 1 ||
      !Number.isFinite(Date.parse(registration.registeredAt))) {
    throw new Error('Cannot bind a credential to an invalid account device registration.')
  }
  const createdAt = new Date(input.createdAt).toISOString()
  if (Date.parse(createdAt) < Date.parse(registration.registeredAt)) {
    throw new Error('Device credential binding cannot predate its account registration.')
  }
  const parsed = decodePublicKey(input.publicKeyDerBase64)
  parsed.der.fill(0)
  const fingerprint = parsed.fingerprint
  const identity = {
    workspaceId: registration.workspaceId,
    deviceId: registration.deviceId,
    registrationGeneration: registration.registrationGeneration,
    keyFingerprintSha256: fingerprint
  }
  return {
    protocolVersion: 1,
    bindingId: bindingId(identity),
    workspaceId: registration.workspaceId,
    deviceId: registration.deviceId,
    registrationGeneration: registration.registrationGeneration,
    registrationDigest: registrationDigest(registration),
    publicKeyDerBase64: input.publicKeyDerBase64,
    keyFingerprintSha256: fingerprint,
    createdAt
  }
}

/** Builds a binding body and signs its canonical bytes with the caller's device-key operation. */
export async function createGoogleDriveAccountDeviceCredentialBinding(input: {
  registration: GoogleDriveAccountDeviceRegistration
  publicKeyDerBase64: string
  createdAt: string
  signMessage: (message: Uint8Array) => Promise<string>
}): Promise<GoogleDriveAccountDeviceCredentialBinding> {
  const body = buildGoogleDriveAccountDeviceCredentialBindingBody(input)
  const message = Buffer.from(canonical(body), 'utf8')
  try {
    const signatureBase64Url = await input.signMessage(message)
    if (typeof signatureBase64Url !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signatureBase64Url)) {
      throw new Error('Device credential signer returned an invalid Ed25519 signature.')
    }
    return { ...body, signatureBase64Url }
  } finally {
    message.fill(0)
  }
}

/**
 * Verifies both the registration-to-key binding and proof of private-key
 * possession. The caller must obtain the registration from the independently
 * reconciled immutable account registry.
 */
export function verifyGoogleDriveAccountDeviceCredentialBinding(input: {
  registration: GoogleDriveAccountDeviceRegistration
  binding: GoogleDriveAccountDeviceCredentialBinding
}): boolean {
  const { registration, binding } = input
  try {
    if (!registration || !binding || binding.protocolVersion !== 1 ||
        binding.workspaceId !== registration.workspaceId ||
        binding.deviceId !== registration.deviceId ||
        binding.registrationGeneration !== registration.registrationGeneration ||
        binding.registrationDigest !== registrationDigest(registration) ||
        !HASH.test(binding.registrationDigest) ||
        !HASH.test(binding.keyFingerprintSha256) ||
        !UUID.test(binding.bindingId) ||
        !Number.isFinite(Date.parse(binding.createdAt)) ||
        Date.parse(binding.createdAt) < Date.parse(registration.registeredAt) ||
        typeof binding.signatureBase64Url !== 'string' ||
        !/^[A-Za-z0-9_-]{86}$/.test(binding.signatureBase64Url)) return false

    const parsed = decodePublicKey(binding.publicKeyDerBase64)
    try {
      if (parsed.fingerprint !== binding.keyFingerprintSha256 ||
          binding.bindingId !== bindingId({
            workspaceId: binding.workspaceId,
            deviceId: binding.deviceId,
            registrationGeneration: binding.registrationGeneration,
            keyFingerprintSha256: binding.keyFingerprintSha256
          })) return false

      const signature = Buffer.from(binding.signatureBase64Url, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== binding.signatureBase64Url) {
        signature.fill(0)
        return false
      }
      const body: GoogleDriveAccountDeviceCredentialBindingBody = {
        protocolVersion: binding.protocolVersion,
        bindingId: binding.bindingId,
        workspaceId: binding.workspaceId,
        deviceId: binding.deviceId,
        registrationGeneration: binding.registrationGeneration,
        registrationDigest: binding.registrationDigest,
        publicKeyDerBase64: binding.publicKeyDerBase64,
        keyFingerprintSha256: binding.keyFingerprintSha256,
        createdAt: binding.createdAt
      }
      const payload = Buffer.concat([SIGNATURE_CONTEXT, Buffer.from(canonical(body), 'utf8')])
      try {
        return cryptoVerify(null, payload, parsed.key, signature)
      } finally {
        payload.fill(0)
        signature.fill(0)
      }
    } finally {
      parsed.der.fill(0)
    }
  } catch {
    return false
  }
}
