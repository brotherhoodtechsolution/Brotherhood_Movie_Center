import {
  createHash,
  createPublicKey,
  verify as cryptoVerify,
  type KeyObject
} from 'node:crypto'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding.ts'
import {
  verifyGoogleDriveAccountDeviceRetirementFinalization,
  type GoogleDriveAccountDeviceRetirementFinalization
} from './sync-google-drive-account-device-retirement-finalization.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const HASH = /^[a-f0-9]{64}$/
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const SIGNATURE_CONTEXT = Buffer.from('BMC-ACCOUNT-DEVICE-RETIREMENT-EVENT-V2:', 'utf8')

export interface GoogleDriveAccountDeviceRetirementEventV2Body {
  protocolVersion: 2
  eventId: string
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  registrationDigest: string
  credentialBindingId: string
  finalizationId: string
  finalizationDigest: string
  finalSequence: number
  occurredAt: string
}

export interface GoogleDriveAccountDeviceRetirementEventV2
  extends GoogleDriveAccountDeviceRetirementEventV2Body {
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
  throw new Error('Retirement event contains an unsupported value.')
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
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
  try { key = createPublicKey({ key: der, format: 'der', type: 'spki' }) }
  catch {
    der.fill(0)
    throw new Error('Device credential public key is invalid.')
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    der.fill(0)
    throw new Error('Device credential public key must use Ed25519.')
  }
  return { key, der, fingerprint: createHash('sha256').update(der).digest('hex') }
}

function stableEventId(input: {
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  finalizationId: string
  finalizationDigest: string
}): string {
  const hex = createHash('sha256')
    .update('BMC-ACCOUNT-DEVICE-RETIREMENT-EVENT-ID-V2:', 'utf8')
    .update(canonical(input), 'utf8').digest('hex').slice(0, 32).split('')
  hex[12] = '5'
  hex[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)
  const value = hex.join('')
  return value.slice(0, 8) + '-' + value.slice(8, 12) + '-' + value.slice(12, 16) + '-' +
    value.slice(16, 20) + '-' + value.slice(20)
}

function bodyFrom(event: GoogleDriveAccountDeviceRetirementEventV2): GoogleDriveAccountDeviceRetirementEventV2Body {
  return {
    protocolVersion: 2,
    eventId: event.eventId,
    workspaceId: event.workspaceId,
    deviceId: event.deviceId,
    registrationGeneration: event.registrationGeneration,
    registrationDigest: event.registrationDigest,
    credentialBindingId: event.credentialBindingId,
    finalizationId: event.finalizationId,
    finalizationDigest: event.finalizationDigest,
    finalSequence: event.finalSequence,
    occurredAt: event.occurredAt
  }
}

export function buildGoogleDriveAccountDeviceRetirementEventV2Body(input: {
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
  occurredAt: string
}): GoogleDriveAccountDeviceRetirementEventV2Body {
  const { registration, credentialBinding, finalization } = input
  if (!registration || registration.protocolVersion !== 1 ||
      !UUID.test(registration.workspaceId) || !UUID.test(registration.deviceId) ||
      !Number.isSafeInteger(registration.registrationGeneration) || registration.registrationGeneration < 1 ||
      !Number.isFinite(Date.parse(registration.registeredAt)) ||
      !verifyGoogleDriveAccountDeviceRetirementFinalization({
        registration, credentialBinding, finalization
      })) {
    throw new Error('A retirement event requires a verified finalization for this registered device.')
  }
  const occurredAt = new Date(input.occurredAt).toISOString()
  if (Date.parse(occurredAt) < Date.parse(finalization.finalizedAt)) {
    throw new Error('A retirement event cannot predate its finalization record.')
  }
  const finalizationDigest = digest(finalization)
  const identity = {
    workspaceId: registration.workspaceId,
    deviceId: registration.deviceId,
    registrationGeneration: registration.registrationGeneration,
    finalizationId: finalization.finalizationId,
    finalizationDigest
  }
  const eventId = stableEventId(identity)
  return {
    protocolVersion: 2,
    eventId,
    workspaceId: registration.workspaceId,
    deviceId: registration.deviceId,
    registrationGeneration: registration.registrationGeneration,
    registrationDigest: digest(registration),
    credentialBindingId: credentialBinding.bindingId,
    finalizationId: finalization.finalizationId,
    finalizationDigest,
    finalSequence: finalization.finalSequence,
    occurredAt
  }
}

export async function createGoogleDriveAccountDeviceRetirementEventV2(input: {
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
  occurredAt: string
  signMessage: (message: Uint8Array) => Promise<string>
}): Promise<GoogleDriveAccountDeviceRetirementEventV2> {
  const body = buildGoogleDriveAccountDeviceRetirementEventV2Body(input)
  const payload = Buffer.from(canonical(body), 'utf8')
  try {
    const signatureBase64Url = await input.signMessage(payload)
    if (typeof signatureBase64Url !== 'string' || !SIGNATURE.test(signatureBase64Url)) {
      throw new Error('Device signer returned an invalid retirement event signature.')
    }
    return { ...body, signatureBase64Url }
  } finally {
    payload.fill(0)
  }
}

export function verifyGoogleDriveAccountDeviceRetirementEventV2(input: {
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
  event: GoogleDriveAccountDeviceRetirementEventV2
}): boolean {
  const { registration, credentialBinding, finalization, event } = input
  try {
    if (!event || event.protocolVersion !== 2 ||
        event.workspaceId !== registration.workspaceId ||
        event.deviceId !== registration.deviceId ||
        event.registrationGeneration !== registration.registrationGeneration ||
        event.registrationDigest !== digest(registration) ||
        event.credentialBindingId !== credentialBinding.bindingId ||
        event.finalizationId !== finalization.finalizationId ||
        event.finalizationDigest !== digest(finalization) ||
        event.finalSequence !== finalization.finalSequence ||
        !UUID.test(event.eventId) ||
        !Number.isFinite(Date.parse(event.occurredAt)) ||
        Date.parse(event.occurredAt) < Date.parse(finalization.finalizedAt) ||
        !SIGNATURE.test(event.signatureBase64Url) ||
        !verifyGoogleDriveAccountDeviceRetirementFinalization({
          registration, credentialBinding, finalization
        })) return false
    if (event.eventId !== stableEventId({
      workspaceId: event.workspaceId,
      deviceId: event.deviceId,
      registrationGeneration: event.registrationGeneration,
      finalizationId: event.finalizationId,
      finalizationDigest: event.finalizationDigest
    })) return false
    const parsed = decodePublicKey(credentialBinding.publicKeyDerBase64)
    try {
      if (parsed.fingerprint !== credentialBinding.keyFingerprintSha256) return false
      const signature = Buffer.from(event.signatureBase64Url, 'base64url')
      if (signature.length !== 64 || signature.toString('base64url') !== event.signatureBase64Url) {
        signature.fill(0)
        return false
      }
      const payload = Buffer.concat([SIGNATURE_CONTEXT, Buffer.from(canonical(bodyFrom(event)), 'utf8')])
      try { return cryptoVerify(null, payload, parsed.key, signature) }
      finally { payload.fill(0); signature.fill(0) }
    } finally {
      parsed.der.fill(0)
    }
  } catch {
    return false
  }
}
