import {
  createHash,
  createPublicKey,
  verify as cryptoVerify
} from 'node:crypto'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import {
  verifyGoogleDriveAccountDeviceCredentialBinding,
  type GoogleDriveAccountDeviceCredentialBinding
} from './sync-google-drive-account-device-credential-binding.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH = /^[a-f0-9]{64}$/
const SIGNATURE_CONTEXT = Buffer.from('BMC-ACCOUNT-ENCRYPTION-KEY-BINDING-V1:', 'utf8')

export interface GoogleDriveAccountDeviceEncryptionKeyBindingBody {
  protocolVersion: 1
  bindingId: string
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  registrationDigest: string
  signingBindingId: string
  signingKeyFingerprintSha256: string
  encryptionPublicKeyDerBase64: string
  encryptionKeyFingerprintSha256: string
  createdAt: string
}

export interface GoogleDriveAccountDeviceEncryptionKeyBinding
  extends GoogleDriveAccountDeviceEncryptionKeyBindingBody {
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
  throw new Error('Account encryption-key binding contains an unsupported value.')
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function registrationDigest(registration: GoogleDriveAccountDeviceRegistration): string {
  return sha256(canonical(registration))
}

function parseEncryptionPublicKey(encoded: string): { fingerprint: string } {
  if (typeof encoded !== 'string' || encoded.length > 2048 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error('Account encryption public-key encoding is invalid.')
  }
  const der = Buffer.from(encoded, 'base64')
  try {
    if (!der.length || der.toString('base64') !== encoded) throw new Error('invalid base64')
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'x25519') throw new Error('wrong key type')
    return { fingerprint: sha256(der) }
  } catch {
    throw new Error('Account encryption public key must be a valid X25519 SubjectPublicKeyInfo key.')
  } finally {
    der.fill(0)
  }
}

function deterministicBindingId(input: {
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  signingBindingId: string
  encryptionKeyFingerprintSha256: string
}): string {
  const digest = createHash('sha256')
    .update('BMC-ACCOUNT-ENCRYPTION-KEY-BINDING-V1:', 'utf8')
    .update(canonical(input), 'utf8')
    .digest('hex')
  const hex = digest.slice(0, 32).split('')
  hex[12] = '5'
  hex[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)
  const value = hex.join('')
  return value.slice(0, 8) + '-' + value.slice(8, 12) + '-' + value.slice(12, 16) + '-' +
    value.slice(16, 20) + '-' + value.slice(20)
}

function assertSigningBinding(
  registration: GoogleDriveAccountDeviceRegistration,
  signingBinding: GoogleDriveAccountDeviceCredentialBinding
): void {
  if (!verifyGoogleDriveAccountDeviceCredentialBinding({ registration, binding: signingBinding })) {
    throw new Error('Account encryption key cannot be bound to an invalid device signing credential.')
  }
}

export function buildGoogleDriveAccountDeviceEncryptionKeyBindingBody(input: {
  registration: GoogleDriveAccountDeviceRegistration
  signingBinding: GoogleDriveAccountDeviceCredentialBinding
  encryptionPublicKeyDerBase64: string
  createdAt: string
}): GoogleDriveAccountDeviceEncryptionKeyBindingBody {
  const { registration, signingBinding } = input
  assertSigningBinding(registration, signingBinding)
  if (!registration || !UUID.test(registration.workspaceId) || !UUID.test(registration.deviceId) ||
      !Number.isSafeInteger(registration.registrationGeneration) || registration.registrationGeneration < 1) {
    throw new Error('Cannot bind an account encryption key to an invalid device registration.')
  }
  const createdAt = new Date(input.createdAt).toISOString()
  if (Date.parse(createdAt) < Date.parse(registration.registeredAt)) {
    throw new Error('Account encryption key binding cannot predate its device registration.')
  }
  const parsed = parseEncryptionPublicKey(input.encryptionPublicKeyDerBase64)
  const identity = {
    workspaceId: registration.workspaceId,
    deviceId: registration.deviceId,
    registrationGeneration: registration.registrationGeneration,
    signingBindingId: signingBinding.bindingId,
    encryptionKeyFingerprintSha256: parsed.fingerprint
  }
  return {
    protocolVersion: 1,
    bindingId: deterministicBindingId(identity),
    workspaceId: registration.workspaceId,
    deviceId: registration.deviceId,
    registrationGeneration: registration.registrationGeneration,
    registrationDigest: registrationDigest(registration),
    signingBindingId: signingBinding.bindingId,
    signingKeyFingerprintSha256: signingBinding.keyFingerprintSha256,
    encryptionPublicKeyDerBase64: input.encryptionPublicKeyDerBase64,
    encryptionKeyFingerprintSha256: parsed.fingerprint,
    createdAt
  }
}

/** Signs the X25519 public key with the registered Ed25519 device identity. */
export async function createGoogleDriveAccountDeviceEncryptionKeyBinding(input: {
  registration: GoogleDriveAccountDeviceRegistration
  signingBinding: GoogleDriveAccountDeviceCredentialBinding
  encryptionPublicKeyDerBase64: string
  createdAt: string
  signMessage: (message: Uint8Array) => Promise<string>
}): Promise<GoogleDriveAccountDeviceEncryptionKeyBinding> {
  const body = buildGoogleDriveAccountDeviceEncryptionKeyBindingBody(input)
  const message = Buffer.concat([SIGNATURE_CONTEXT, Buffer.from(canonical(body), 'utf8')])
  try {
    const signatureBase64Url = await input.signMessage(message)
    if (typeof signatureBase64Url !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signatureBase64Url)) {
      throw new Error('Account encryption key signer returned an invalid Ed25519 signature.')
    }
    return { ...body, signatureBase64Url }
  } finally {
    message.fill(0)
  }
}

/** Verifies the encryption-key binding against the immutable registration and its already-verified signing binding. */
export function verifyGoogleDriveAccountDeviceEncryptionKeyBinding(input: {
  registration: GoogleDriveAccountDeviceRegistration
  signingBinding: GoogleDriveAccountDeviceCredentialBinding
  binding: GoogleDriveAccountDeviceEncryptionKeyBinding
}): boolean {
  const { registration, signingBinding, binding } = input
  try {
    if (!registration || !signingBinding || !binding || binding.protocolVersion !== 1 ||
        binding.workspaceId !== registration.workspaceId ||
        binding.deviceId !== registration.deviceId ||
        binding.registrationGeneration !== registration.registrationGeneration ||
        binding.registrationDigest !== registrationDigest(registration) ||
        !HASH.test(binding.registrationDigest) ||
        binding.signingBindingId !== signingBinding.bindingId ||
        binding.signingKeyFingerprintSha256 !== signingBinding.keyFingerprintSha256 ||
        !UUID.test(binding.bindingId) ||
        !Number.isFinite(Date.parse(binding.createdAt)) ||
        Date.parse(binding.createdAt) < Date.parse(registration.registeredAt) ||
        typeof binding.signatureBase64Url !== 'string' ||
        !/^[A-Za-z0-9_-]{86}$/.test(binding.signatureBase64Url)) return false

    assertSigningBinding(registration, signingBinding)
    const parsed = parseEncryptionPublicKey(binding.encryptionPublicKeyDerBase64)
    if (parsed.fingerprint !== binding.encryptionKeyFingerprintSha256 ||
        !HASH.test(binding.encryptionKeyFingerprintSha256) ||
        binding.bindingId !== deterministicBindingId({
          workspaceId: binding.workspaceId,
          deviceId: binding.deviceId,
          registrationGeneration: binding.registrationGeneration,
          signingBindingId: binding.signingBindingId,
          encryptionKeyFingerprintSha256: binding.encryptionKeyFingerprintSha256
        })) return false

    const signature = Buffer.from(binding.signatureBase64Url, 'base64url')
    if (signature.length !== 64 || signature.toString('base64url') !== binding.signatureBase64Url) {
      signature.fill(0)
      return false
    }
    const body: GoogleDriveAccountDeviceEncryptionKeyBindingBody = {
      protocolVersion: binding.protocolVersion,
      bindingId: binding.bindingId,
      workspaceId: binding.workspaceId,
      deviceId: binding.deviceId,
      registrationGeneration: binding.registrationGeneration,
      registrationDigest: binding.registrationDigest,
      signingBindingId: binding.signingBindingId,
      signingKeyFingerprintSha256: binding.signingKeyFingerprintSha256,
      encryptionPublicKeyDerBase64: binding.encryptionPublicKeyDerBase64,
      encryptionKeyFingerprintSha256: binding.encryptionKeyFingerprintSha256,
      createdAt: binding.createdAt
    }
    const payload = Buffer.concat([SIGNATURE_CONTEXT, Buffer.from(canonical(body), 'utf8')])
    const signingPublicDer = Buffer.from(signingBinding.publicKeyDerBase64, 'base64')
    try {
      const signingPublicKey = createPublicKey({ key: signingPublicDer, format: 'der', type: 'spki' })
      return cryptoVerify(null, payload, signingPublicKey, signature)
    } finally {
      payload.fill(0)
      signature.fill(0)
      signingPublicDer.fill(0)
    }
  } catch {
    return false
  }
}
