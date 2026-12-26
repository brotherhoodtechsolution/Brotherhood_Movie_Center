import {
  createHash,
  createPublicKey,
  verify as cryptoVerify,
  type KeyObject
} from 'node:crypto'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import {
  verifyGoogleDriveAccountDeviceCredentialBinding,
  type GoogleDriveAccountDeviceCredentialBinding
} from './sync-google-drive-account-device-credential-binding.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH = /^[a-f0-9]{64}$/
const SIGNATURE_CONTEXT = Buffer.from('BMC-ACCOUNT-ACKNOWLEDGEMENT-V2:', 'utf8')

export interface GoogleDriveAccountDeviceAcknowledgementV2Body {
  protocolVersion: 2
  workspaceId: string
  acknowledgingDeviceId: string
  registrationGeneration: number
  credentialBindingId: string
  credentialFingerprintSha256: string
  originDeviceId: string
  highestContiguousSequence: number
  createdAt: string
}

export interface GoogleDriveAccountDeviceAcknowledgementV2 extends GoogleDriveAccountDeviceAcknowledgementV2Body {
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
  throw new Error('Account acknowledgement contains an unsupported value.')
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
    throw new Error('Device credential public key is invalid.')
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    der.fill(0)
    throw new Error('Device credential public key must use Ed25519.')
  }
  return { key, der, fingerprint: createHash('sha256').update(der).digest('hex') }
}

function bodyFrom(value: GoogleDriveAccountDeviceAcknowledgementV2): GoogleDriveAccountDeviceAcknowledgementV2Body {
  return {
    protocolVersion: 2,
    workspaceId: value.workspaceId,
    acknowledgingDeviceId: value.acknowledgingDeviceId,
    registrationGeneration: value.registrationGeneration,
    credentialBindingId: value.credentialBindingId,
    credentialFingerprintSha256: value.credentialFingerprintSha256,
    originDeviceId: value.originDeviceId,
    highestContiguousSequence: value.highestContiguousSequence,
    createdAt: value.createdAt
  }
}

export function buildGoogleDriveAccountDeviceAcknowledgementV2Body(input: {
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  originDeviceId: string
  highestContiguousSequence: number
  createdAt: string
}): GoogleDriveAccountDeviceAcknowledgementV2Body {
  const { registration, credentialBinding } = input
  if (!registration || registration.protocolVersion !== 1 ||
      !UUID.test(registration.workspaceId) || !UUID.test(registration.deviceId) ||
      !Number.isSafeInteger(registration.registrationGeneration) || registration.registrationGeneration < 1 ||
      !Number.isFinite(Date.parse(registration.registeredAt)) ||
      !verifyGoogleDriveAccountDeviceCredentialBinding({ registration, binding: credentialBinding })) {
    throw new Error('Cannot acknowledge with an invalid account device registration or signed credential.')
  }
  if (!UUID.test(input.originDeviceId) || input.originDeviceId === registration.deviceId ||
      !Number.isSafeInteger(input.highestContiguousSequence) || input.highestContiguousSequence < 1) {
    throw new Error('Account acknowledgement origin or sequence is invalid.')
  }
  const createdAt = new Date(input.createdAt).toISOString()
  if (Date.parse(createdAt) < Date.parse(registration.registeredAt)) {
    throw new Error('Account acknowledgement cannot predate its device registration.')
  }
  const publicKey = decodePublicKey(credentialBinding.publicKeyDerBase64)
  try {
    if (publicKey.fingerprint !== credentialBinding.keyFingerprintSha256 ||
        credentialBinding.workspaceId !== registration.workspaceId ||
        credentialBinding.deviceId !== registration.deviceId ||
        credentialBinding.registrationGeneration !== registration.registrationGeneration) {
      throw new Error('Account acknowledgement credential does not match its device registration.')
    }
  } finally {
    publicKey.der.fill(0)
  }
  return {
    protocolVersion: 2,
    workspaceId: registration.workspaceId,
    acknowledgingDeviceId: registration.deviceId,
    registrationGeneration: registration.registrationGeneration,
    credentialBindingId: credentialBinding.bindingId,
    credentialFingerprintSha256: credentialBinding.keyFingerprintSha256,
    originDeviceId: input.originDeviceId,
    highestContiguousSequence: input.highestContiguousSequence,
    createdAt
  }
}

export async function createGoogleDriveAccountDeviceAcknowledgementV2(input: {
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  originDeviceId: string
  highestContiguousSequence: number
  createdAt: string
  signMessage: (message: Uint8Array) => Promise<string>
}): Promise<GoogleDriveAccountDeviceAcknowledgementV2> {
  const body = buildGoogleDriveAccountDeviceAcknowledgementV2Body(input)
  const payload = Buffer.concat([SIGNATURE_CONTEXT, Buffer.from(canonical(body), 'utf8')])
  try {
    const signatureBase64Url = await input.signMessage(payload)
    if (typeof signatureBase64Url !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signatureBase64Url)) {
      throw new Error('Device signer returned an invalid Ed25519 acknowledgement signature.')
    }
    return { ...body, signatureBase64Url }
  } finally {
    payload.fill(0)
  }
}

export function verifyGoogleDriveAccountDeviceAcknowledgementV2(input: {
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  acknowledgement: GoogleDriveAccountDeviceAcknowledgementV2
}): boolean {
  const { registration, credentialBinding, acknowledgement } = input
  try {
    if (!acknowledgement || acknowledgement.protocolVersion !== 2 ||
        acknowledgement.workspaceId !== registration.workspaceId ||
        acknowledgement.acknowledgingDeviceId !== registration.deviceId ||
        acknowledgement.registrationGeneration !== registration.registrationGeneration ||
        acknowledgement.credentialBindingId !== credentialBinding.bindingId ||
        acknowledgement.credentialFingerprintSha256 !== credentialBinding.keyFingerprintSha256 ||
        !UUID.test(acknowledgement.originDeviceId) ||
        acknowledgement.originDeviceId === acknowledgement.acknowledgingDeviceId ||
        !Number.isSafeInteger(acknowledgement.highestContiguousSequence) ||
        acknowledgement.highestContiguousSequence < 1 ||
        !Number.isFinite(Date.parse(acknowledgement.createdAt)) ||
        Date.parse(acknowledgement.createdAt) < Date.parse(registration.registeredAt) ||
        !HASH.test(acknowledgement.credentialFingerprintSha256) ||
        typeof acknowledgement.signatureBase64Url !== 'string' ||
        !/^[A-Za-z0-9_-]{86}$/.test(acknowledgement.signatureBase64Url) ||
        !verifyGoogleDriveAccountDeviceCredentialBinding({ registration, binding: credentialBinding })) return false

    const parsed = decodePublicKey(credentialBinding.publicKeyDerBase64)
    try {
      if (parsed.fingerprint !== acknowledgement.credentialFingerprintSha256) return false
      const signature = Buffer.from(acknowledgement.signatureBase64Url, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== acknowledgement.signatureBase64Url) {
        signature.fill(0)
        return false
      }
      const payload = Buffer.concat([SIGNATURE_CONTEXT, Buffer.from(canonical(bodyFrom(acknowledgement)), 'utf8')])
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
