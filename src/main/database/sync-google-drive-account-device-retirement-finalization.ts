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
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const DEVICE_SIGNATURE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const SIGNATURE_CONTEXT = Buffer.from('BMC-ACCOUNT-DEVICE-RETIREMENT-FINALIZATION-V1:', 'utf8')

export interface GoogleDriveAccountDeviceRetirementFinalizationBody {
  protocolVersion: 1
  finalizationId: string
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  registrationDigest: string
  credentialBindingId: string
  priorCheckpointSequence: number
  finalSequence: number
  journalDigest: string
  finalizedAt: string
}

export interface GoogleDriveAccountDeviceRetirementFinalization
  extends GoogleDriveAccountDeviceRetirementFinalizationBody {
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
  throw new Error('Retirement finalization contains an unsupported value.')
}

function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function registrationDigest(registration: GoogleDriveAccountDeviceRegistration): string {
  return sha256(canonical(registration))
}

function stableFinalizationId(input: {
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  priorCheckpointSequence: number
  finalSequence: number
  journalDigest: string
}): string {
  const hex = createHash('sha256')
    .update('BMC-ACCOUNT-DEVICE-RETIREMENT-FINALIZATION-ID-V1:', 'utf8')
    .update(canonical(input), 'utf8')
    .digest('hex')
    .slice(0, 32)
    .split('')
  hex[12] = '5'
  hex[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)
  const value = hex.join('')
  return value.slice(0, 8) + '-' + value.slice(8, 12) + '-' + value.slice(12, 16) + '-' +
    value.slice(16, 20) + '-' + value.slice(20)
}

function validSequence(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

export function buildGoogleDriveAccountDeviceRetirementFinalizationBody(input: {
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  priorCheckpointSequence: number
  finalSequence: number
  journalDigest: string
  finalizedAt: string
}): GoogleDriveAccountDeviceRetirementFinalizationBody {
  const { registration, credentialBinding } = input
  if (!registration || registration.protocolVersion !== 1 ||
      !UUID.test(registration.workspaceId) || !UUID.test(registration.deviceId) ||
      !Number.isSafeInteger(registration.registrationGeneration) ||
      registration.registrationGeneration < 1 ||
      !Number.isFinite(Date.parse(registration.registeredAt))) {
    throw new Error('Cannot finalize an invalid account device registration.')
  }
  if (!verifyGoogleDriveAccountDeviceCredentialBinding({ registration, binding: credentialBinding })) {
    throw new Error('Retirement finalization requires this registration’s verified signed device credential.')
  }
  if (!validSequence(input.priorCheckpointSequence) || !validSequence(input.finalSequence) ||
      input.finalSequence < input.priorCheckpointSequence) {
    throw new Error('Retirement finalization sequence range is invalid.')
  }
  if (!HASH.test(input.journalDigest)) {
    throw new Error('Retirement finalization journal digest is invalid.')
  }
  const finalizedAt = new Date(input.finalizedAt).toISOString()
  if (Date.parse(finalizedAt) < Date.parse(registration.registeredAt) ||
      Date.parse(finalizedAt) < Date.parse(credentialBinding.createdAt)) {
    throw new Error('Retirement finalization cannot predate the device registration or signing credential.')
  }
  const identity = {
    workspaceId: registration.workspaceId,
    deviceId: registration.deviceId,
    registrationGeneration: registration.registrationGeneration,
    priorCheckpointSequence: input.priorCheckpointSequence,
    finalSequence: input.finalSequence,
    journalDigest: input.journalDigest
  }
  return {
    protocolVersion: 1,
    finalizationId: stableFinalizationId(identity),
    workspaceId: registration.workspaceId,
    deviceId: registration.deviceId,
    registrationGeneration: registration.registrationGeneration,
    registrationDigest: registrationDigest(registration),
    credentialBindingId: credentialBinding.bindingId,
    priorCheckpointSequence: input.priorCheckpointSequence,
    finalSequence: input.finalSequence,
    journalDigest: input.journalDigest,
    finalizedAt
  }
}

/**
 * Creates a device-signed, retry-stable finalization statement. The caller must
 * freeze local writes and independently prove contiguous cloud publication
 * coverage before supplying finalSequence and journalDigest.
 */
export async function createGoogleDriveAccountDeviceRetirementFinalization(input: {
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  priorCheckpointSequence: number
  finalSequence: number
  journalDigest: string
  finalizedAt: string
  signMessage: (message: Uint8Array) => Promise<string>
}): Promise<GoogleDriveAccountDeviceRetirementFinalization> {
  const body = buildGoogleDriveAccountDeviceRetirementFinalizationBody(input)
  const message = Buffer.concat([SIGNATURE_CONTEXT, Buffer.from(canonical(body), 'utf8')])
  try {
    const signatureBase64Url = await input.signMessage(message)
    if (typeof signatureBase64Url !== 'string' || !SIGNATURE.test(signatureBase64Url)) {
      throw new Error('Device signer returned an invalid retirement finalization signature.')
    }
    return { ...body, signatureBase64Url }
  } finally {
    message.fill(0)
  }
}

/** Verifies the finalization against the immutable registration and its signed device-key binding. */
export function verifyGoogleDriveAccountDeviceRetirementFinalization(input: {
  registration: GoogleDriveAccountDeviceRegistration
  credentialBinding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
}): boolean {
  const { registration, credentialBinding, finalization } = input
  try {
    if (!registration || !credentialBinding || !finalization ||
        finalization.protocolVersion !== 1 ||
        finalization.workspaceId !== registration.workspaceId ||
        finalization.deviceId !== registration.deviceId ||
        finalization.registrationGeneration !== registration.registrationGeneration ||
        finalization.registrationDigest !== registrationDigest(registration) ||
        finalization.credentialBindingId !== credentialBinding.bindingId ||
        !validSequence(finalization.priorCheckpointSequence) ||
        !validSequence(finalization.finalSequence) ||
        finalization.finalSequence < finalization.priorCheckpointSequence ||
        !HASH.test(finalization.journalDigest) ||
        !UUID.test(finalization.finalizationId) ||
        !Number.isFinite(Date.parse(finalization.finalizedAt)) ||
        Date.parse(finalization.finalizedAt) < Date.parse(registration.registeredAt) ||
        Date.parse(finalization.finalizedAt) < Date.parse(credentialBinding.createdAt) ||
        !SIGNATURE.test(finalization.signatureBase64Url) ||
        !verifyGoogleDriveAccountDeviceCredentialBinding({ registration, binding: credentialBinding })) {
      return false
    }
    const expectedId = stableFinalizationId({
      workspaceId: finalization.workspaceId,
      deviceId: finalization.deviceId,
      registrationGeneration: finalization.registrationGeneration,
      priorCheckpointSequence: finalization.priorCheckpointSequence,
      finalSequence: finalization.finalSequence,
      journalDigest: finalization.journalDigest
    })
    if (finalization.finalizationId !== expectedId) return false
    const publicKey = createPublicKey({
      key: Buffer.from(credentialBinding.publicKeyDerBase64, 'base64'),
      format: 'der',
      type: 'spki'
    })
    const body: GoogleDriveAccountDeviceRetirementFinalizationBody = {
      protocolVersion: finalization.protocolVersion,
      finalizationId: finalization.finalizationId,
      workspaceId: finalization.workspaceId,
      deviceId: finalization.deviceId,
      registrationGeneration: finalization.registrationGeneration,
      registrationDigest: finalization.registrationDigest,
      credentialBindingId: finalization.credentialBindingId,
      priorCheckpointSequence: finalization.priorCheckpointSequence,
      finalSequence: finalization.finalSequence,
      journalDigest: finalization.journalDigest,
      finalizedAt: finalization.finalizedAt
    }
    const signature = Buffer.from(finalization.signatureBase64Url, 'base64url')
    if (signature.length !== 64 || signature.toString('base64url') !== finalization.signatureBase64Url) {
      signature.fill(0)
      return false
    }
    const message = Buffer.concat([DEVICE_SIGNATURE_CONTEXT, SIGNATURE_CONTEXT, Buffer.from(canonical(body), 'utf8')])
    try {
      return cryptoVerify(null, message, publicKey, signature)
    } finally {
      message.fill(0)
      signature.fill(0)
    }
  } catch {
    return false
  }
}
