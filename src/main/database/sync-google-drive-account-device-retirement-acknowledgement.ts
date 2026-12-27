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
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const SIGNATURE_CONTEXT = Buffer.from('BMC-ACCOUNT-DEVICE-RETIREMENT-ACKNOWLEDGEMENT-V1:', 'utf8')

export interface GoogleDriveAccountDeviceRetirementAcknowledgementBody {
  protocolVersion: 1
  acknowledgementId: string
  workspaceId: string
  acknowledgingDeviceId: string
  acknowledgingRegistrationGeneration: number
  credentialBindingId: string
  credentialFingerprintSha256: string
  retiredDeviceId: string
  retiredRegistrationGeneration: number
  finalizationId: string
  finalizationDigest: string
  finalSequence: number
  createdAt: string
}

export interface GoogleDriveAccountDeviceRetirementAcknowledgement
  extends GoogleDriveAccountDeviceRetirementAcknowledgementBody {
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
  throw new Error('Retirement acknowledgement contains an unsupported value.')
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

function bodyFrom(value: GoogleDriveAccountDeviceRetirementAcknowledgement): GoogleDriveAccountDeviceRetirementAcknowledgementBody {
  return {
    protocolVersion: 1,
    acknowledgementId: value.acknowledgementId,
    workspaceId: value.workspaceId,
    acknowledgingDeviceId: value.acknowledgingDeviceId,
    acknowledgingRegistrationGeneration: value.acknowledgingRegistrationGeneration,
    credentialBindingId: value.credentialBindingId,
    credentialFingerprintSha256: value.credentialFingerprintSha256,
    retiredDeviceId: value.retiredDeviceId,
    retiredRegistrationGeneration: value.retiredRegistrationGeneration,
    finalizationId: value.finalizationId,
    finalizationDigest: value.finalizationDigest,
    finalSequence: value.finalSequence,
    createdAt: value.createdAt
  }
}

function stableId(body: Omit<GoogleDriveAccountDeviceRetirementAcknowledgementBody, 'acknowledgementId' | 'createdAt'>): string {
  const raw = createHash('sha256').update('BMC-ACCOUNT-DEVICE-RETIREMENT-ACK-ID-V1:', 'utf8')
    .update(canonical(body), 'utf8').digest('hex').slice(0, 32).split('')
  raw[12] = '5'
  raw[16] = ((Number.parseInt(raw[16], 16) & 0x3) | 0x8).toString(16)
  const value = raw.join('')
  return value.slice(0, 8) + '-' + value.slice(8, 12) + '-' + value.slice(12, 16) + '-' +
    value.slice(16, 20) + '-' + value.slice(20)
}

export function buildGoogleDriveAccountDeviceRetirementAcknowledgementBody(input: {
  acknowledgingRegistration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  retiredDeviceId: string
  retiredRegistrationGeneration: number
  finalizationId: string
  finalizationDigest: string
  finalSequence: number
  createdAt: string
}): GoogleDriveAccountDeviceRetirementAcknowledgementBody {
  const { acknowledgingRegistration: registration, credentialBinding } = input
  if (!registration || registration.protocolVersion !== 1 ||
      !UUID.test(registration.workspaceId) || !UUID.test(registration.deviceId) ||
      !Number.isSafeInteger(registration.registrationGeneration) || registration.registrationGeneration < 1 ||
      !Number.isFinite(Date.parse(registration.registeredAt)) ||
      !verifyGoogleDriveAccountDeviceCredentialBinding({ registration, binding: credentialBinding })) {
    throw new Error('Retirement acknowledgement requires a verified active device registration and signed credential.')
  }
  if (!UUID.test(input.retiredDeviceId) || input.retiredDeviceId === registration.deviceId ||
      !Number.isSafeInteger(input.retiredRegistrationGeneration) || input.retiredRegistrationGeneration < 1 ||
      !UUID.test(input.finalizationId) || !HASH.test(input.finalizationDigest) ||
      !Number.isSafeInteger(input.finalSequence) || input.finalSequence < 0) {
    throw new Error('Retirement acknowledgement target or finalization identity is invalid.')
  }
  const createdAt = new Date(input.createdAt).toISOString()
  if (Date.parse(createdAt) < Date.parse(registration.registeredAt)) {
    throw new Error('Retirement acknowledgement cannot predate the acknowledging device registration.')
  }
  const parsed = decodePublicKey(credentialBinding.publicKeyDerBase64)
  try {
    if (parsed.fingerprint !== credentialBinding.keyFingerprintSha256 ||
        credentialBinding.workspaceId !== registration.workspaceId ||
        credentialBinding.deviceId !== registration.deviceId ||
        credentialBinding.registrationGeneration !== registration.registrationGeneration) {
      throw new Error('Retirement acknowledgement credential does not match its device registration.')
    }
  } finally {
    parsed.der.fill(0)
  }
  const identity = {
    protocolVersion: 1 as const,
    workspaceId: registration.workspaceId,
    acknowledgingDeviceId: registration.deviceId,
    acknowledgingRegistrationGeneration: registration.registrationGeneration,
    credentialBindingId: credentialBinding.bindingId,
    credentialFingerprintSha256: credentialBinding.keyFingerprintSha256,
    retiredDeviceId: input.retiredDeviceId,
    retiredRegistrationGeneration: input.retiredRegistrationGeneration,
    finalizationId: input.finalizationId,
    finalizationDigest: input.finalizationDigest,
    finalSequence: input.finalSequence
  }
  return { ...identity, acknowledgementId: stableId(identity), createdAt }
}

export async function createGoogleDriveAccountDeviceRetirementAcknowledgement(input: {
  acknowledgingRegistration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  retiredDeviceId: string
  retiredRegistrationGeneration: number
  finalizationId: string
  finalizationDigest: string
  finalSequence: number
  createdAt: string
  signMessage: (message: Uint8Array) => Promise<string>
}): Promise<GoogleDriveAccountDeviceRetirementAcknowledgement> {
  const body = buildGoogleDriveAccountDeviceRetirementAcknowledgementBody(input)
  const payload = Buffer.concat([SIGNATURE_CONTEXT, Buffer.from(canonical(body), 'utf8')])
  try {
    const signatureBase64Url = await input.signMessage(payload)
    if (typeof signatureBase64Url !== 'string' || !SIGNATURE.test(signatureBase64Url)) {
      throw new Error('Device signer returned an invalid retirement acknowledgement signature.')
    }
    return { ...body, signatureBase64Url }
  } finally {
    payload.fill(0)
  }
}

export function verifyGoogleDriveAccountDeviceRetirementAcknowledgement(input: {
  acknowledgingRegistration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  acknowledgement: GoogleDriveAccountDeviceRetirementAcknowledgement
}): boolean {
  const { acknowledgingRegistration: registration, credentialBinding, acknowledgement } = input
  try {
    if (!registration || !credentialBinding || !acknowledgement ||
        acknowledgement.protocolVersion !== 1 ||
        acknowledgement.workspaceId !== registration.workspaceId ||
        acknowledgement.acknowledgingDeviceId !== registration.deviceId ||
        acknowledgement.acknowledgingRegistrationGeneration !== registration.registrationGeneration ||
        acknowledgement.credentialBindingId !== credentialBinding.bindingId ||
        acknowledgement.credentialFingerprintSha256 !== credentialBinding.keyFingerprintSha256 ||
        !UUID.test(acknowledgement.retiredDeviceId) ||
        acknowledgement.retiredDeviceId === acknowledgement.acknowledgingDeviceId ||
        !Number.isSafeInteger(acknowledgement.retiredRegistrationGeneration) ||
        acknowledgement.retiredRegistrationGeneration < 1 ||
        !UUID.test(acknowledgement.finalizationId) ||
        !HASH.test(acknowledgement.finalizationDigest) ||
        !Number.isSafeInteger(acknowledgement.finalSequence) || acknowledgement.finalSequence < 0 ||
        !UUID.test(acknowledgement.acknowledgementId) ||
        !Number.isFinite(Date.parse(acknowledgement.createdAt)) ||
        Date.parse(acknowledgement.createdAt) < Date.parse(registration.registeredAt) ||
        !SIGNATURE.test(acknowledgement.signatureBase64Url) ||
        !verifyGoogleDriveAccountDeviceCredentialBinding({ registration, binding: credentialBinding })) return false

    const identity = {
      protocolVersion: 1 as const,
      workspaceId: acknowledgement.workspaceId,
      acknowledgingDeviceId: acknowledgement.acknowledgingDeviceId,
      acknowledgingRegistrationGeneration: acknowledgement.acknowledgingRegistrationGeneration,
      credentialBindingId: acknowledgement.credentialBindingId,
      credentialFingerprintSha256: acknowledgement.credentialFingerprintSha256,
      retiredDeviceId: acknowledgement.retiredDeviceId,
      retiredRegistrationGeneration: acknowledgement.retiredRegistrationGeneration,
      finalizationId: acknowledgement.finalizationId,
      finalizationDigest: acknowledgement.finalizationDigest,
      finalSequence: acknowledgement.finalSequence
    }
    if (acknowledgement.acknowledgementId !== stableId(identity)) return false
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
