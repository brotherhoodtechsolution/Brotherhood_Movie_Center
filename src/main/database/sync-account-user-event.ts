import { createHash, createPublicKey, randomUUID, verify as cryptoVerify, type KeyObject } from 'node:crypto'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import {
  verifyGoogleDriveAccountDeviceCredentialBinding,
  type GoogleDriveAccountDeviceCredentialBinding
} from './sync-google-drive-account-device-credential-binding.ts'
import {
  verifyGoogleDriveAccountDeviceEncryptionKeyBinding,
  type GoogleDriveAccountDeviceEncryptionKeyBinding
} from './sync-google-drive-account-device-encryption-key-binding.ts'
import {
  openAccountCredentialEnvelope,
  sealAccountCredentialEnvelope,
  type AccountCredentialEnvelopeContext
} from './sync-account-credential-envelope.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH = /^[a-f0-9]{64}$/
const PASSWORD_HASH = /^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/i
const SIGNATURE_CONTEXT = Buffer.from('BMC-ACCOUNT-USER-EVENT-V1:', 'utf8')

export interface AccountUserSyncPayload {
  syncId: string
  revision: number
  parentRevision: number
  parentDigestSha256: string | null
  snapshot: boolean
  actorSyncId: string
  action: 'snapshot' | 'create' | 'update' | 'username' | 'password' | 'password-reset' | 'admin-recovery'
  username: string
  role: 'admin' | 'manager' | 'cashier'
  isActive: boolean
  passwordHash: string
  createdAt: string
  updatedAt: string
}

export interface AccountUserSyncEventBody {
  protocolVersion: 1
  eventId: string
  workspaceId: string
  senderDeviceId: string
  senderRegistrationGeneration: number
  senderSigningBindingId: string
  senderSigningKeyFingerprintSha256: string
  recipientDeviceId: string
  recipientRegistrationGeneration: number
  recipientEncryptionBindingId: string
  recipientEncryptionKeyFingerprintSha256: string
  accountSyncId: string
  revision: number
  envelopeDigestSha256: string
  createdAt: string
}

export interface AccountUserSyncEvent extends AccountUserSyncEventBody {
  encryptedEnvelopeBase64: string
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
  throw new Error('Account user event contains an unsupported value.')
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function validateAccountUserSyncPayload(value: unknown): AccountUserSyncPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Account user payload is invalid.')
  const item = value as Record<string, unknown>
  if (Object.keys(item).sort().join(',') !==
      ['syncId', 'revision', 'parentRevision', 'parentDigestSha256', 'snapshot', 'actorSyncId', 'action', 'username', 'role', 'isActive', 'passwordHash', 'createdAt', 'updatedAt'].sort().join(',') ||
      typeof item.syncId !== 'string' || !UUID.test(item.syncId) ||
      !Number.isSafeInteger(item.revision) || Number(item.revision) < 1 ||
      !Number.isSafeInteger(item.parentRevision) || Number(item.parentRevision) < 0 ||
      Number(item.parentRevision) >= Number(item.revision) ||
      (item.parentRevision === 0 ? item.parentDigestSha256 !== null : typeof item.parentDigestSha256 !== 'string' || !HASH.test(item.parentDigestSha256)) ||
      typeof item.snapshot !== 'boolean' ||
      typeof item.actorSyncId !== 'string' || !UUID.test(item.actorSyncId) ||
      !['snapshot', 'create', 'update', 'username', 'password', 'password-reset', 'admin-recovery'].includes(String(item.action)) ||
      (item.snapshot !== (item.action === 'snapshot')) ||
      (item.snapshot && (item.parentRevision !== 0 || item.parentDigestSha256 !== null)) ||
      (!item.snapshot && Number(item.revision) !== Number(item.parentRevision) + 1) ||
      typeof item.username !== 'string' || item.username.trim() !== item.username ||
      item.username.length < 1 || item.username.length > 64 ||
      !['admin', 'manager', 'cashier'].includes(String(item.role)) ||
      typeof item.isActive !== 'boolean' ||
      typeof item.passwordHash !== 'string' || !PASSWORD_HASH.test(item.passwordHash) ||
      typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt)) ||
      typeof item.updatedAt !== 'string' || !Number.isFinite(Date.parse(item.updatedAt))) {
    throw new Error('Account user payload failed protocol validation.')
  }
  return item as unknown as AccountUserSyncPayload
}

export function digestAccountUserSyncPayload(value: unknown): string {
  const payload = validateAccountUserSyncPayload(value)
  const state = {
    syncId: payload.syncId,
    username: payload.username,
    role: payload.role,
    isActive: payload.isActive,
    passwordHash: payload.passwordHash,
    createdAt: payload.createdAt,
    updatedAt: payload.updatedAt
  }
  return createHash('sha256').update(canonical(state), 'utf8').digest('hex')
}

function validateEvent(value: unknown): AccountUserSyncEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Account user event is invalid.')
  const item = value as Record<string, unknown>
  const expected = [
    'protocolVersion', 'eventId', 'workspaceId', 'senderDeviceId', 'senderRegistrationGeneration',
    'senderSigningBindingId', 'senderSigningKeyFingerprintSha256', 'recipientDeviceId',
    'recipientRegistrationGeneration', 'recipientEncryptionBindingId',
    'recipientEncryptionKeyFingerprintSha256', 'accountSyncId', 'revision',
    'envelopeDigestSha256', 'createdAt', 'encryptedEnvelopeBase64', 'signatureBase64Url'
  ].sort()
  if (Object.keys(item).sort().join(',') !== expected.join(',') || item.protocolVersion !== 1 ||
      typeof item.eventId !== 'string' || !UUID.test(item.eventId) ||
      typeof item.workspaceId !== 'string' || !UUID.test(item.workspaceId) ||
      typeof item.senderDeviceId !== 'string' || !UUID.test(item.senderDeviceId) ||
      typeof item.recipientDeviceId !== 'string' || !UUID.test(item.recipientDeviceId) ||
      item.senderDeviceId === item.recipientDeviceId ||
      !Number.isSafeInteger(item.senderRegistrationGeneration) || Number(item.senderRegistrationGeneration) < 1 ||
      !Number.isSafeInteger(item.recipientRegistrationGeneration) || Number(item.recipientRegistrationGeneration) < 1 ||
      typeof item.senderSigningBindingId !== 'string' || !UUID.test(item.senderSigningBindingId) ||
      typeof item.recipientEncryptionBindingId !== 'string' || !UUID.test(item.recipientEncryptionBindingId) ||
      typeof item.senderSigningKeyFingerprintSha256 !== 'string' || !HASH.test(item.senderSigningKeyFingerprintSha256) ||
      typeof item.recipientEncryptionKeyFingerprintSha256 !== 'string' || !HASH.test(item.recipientEncryptionKeyFingerprintSha256) ||
      typeof item.accountSyncId !== 'string' || !UUID.test(item.accountSyncId) ||
      !Number.isSafeInteger(item.revision) || Number(item.revision) < 1 ||
      typeof item.envelopeDigestSha256 !== 'string' || !HASH.test(item.envelopeDigestSha256) ||
      typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt)) ||
      typeof item.encryptedEnvelopeBase64 !== 'string' || item.encryptedEnvelopeBase64.length < 1 || item.encryptedEnvelopeBase64.length > 512 * 1024 ||
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.encryptedEnvelopeBase64) ||
      typeof item.signatureBase64Url !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(item.signatureBase64Url)) {
    throw new Error('Account user event failed protocol validation.')
  }
  return item as unknown as AccountUserSyncEvent
}

export function digestAccountUserSyncEvent(value: unknown): string {
  return createHash('sha256').update(canonical(validateEvent(value)), 'utf8').digest('hex')
}

function bodyOf(event: AccountUserSyncEvent): AccountUserSyncEventBody {
  return {
    protocolVersion: event.protocolVersion,
    eventId: event.eventId,
    workspaceId: event.workspaceId,
    senderDeviceId: event.senderDeviceId,
    senderRegistrationGeneration: event.senderRegistrationGeneration,
    senderSigningBindingId: event.senderSigningBindingId,
    senderSigningKeyFingerprintSha256: event.senderSigningKeyFingerprintSha256,
    recipientDeviceId: event.recipientDeviceId,
    recipientRegistrationGeneration: event.recipientRegistrationGeneration,
    recipientEncryptionBindingId: event.recipientEncryptionBindingId,
    recipientEncryptionKeyFingerprintSha256: event.recipientEncryptionKeyFingerprintSha256,
    accountSyncId: event.accountSyncId,
    revision: event.revision,
    envelopeDigestSha256: event.envelopeDigestSha256,
    createdAt: event.createdAt
  }
}

function contextOf(event: AccountUserSyncEvent): AccountCredentialEnvelopeContext {
  return {
    workspaceId: event.workspaceId,
    senderDeviceId: event.senderDeviceId,
    recipientDeviceId: event.recipientDeviceId,
    accountSyncId: event.accountSyncId,
    revision: event.revision
  }
}

export async function createAccountUserSyncEvent(input: {
  workspaceId: string
  senderRegistration: GoogleDriveAccountDeviceRegistration
  senderSigningBinding: GoogleDriveAccountDeviceCredentialBinding
  recipientRegistration: GoogleDriveAccountDeviceRegistration
  recipientSigningBinding: GoogleDriveAccountDeviceCredentialBinding
  recipientEncryptionBinding: GoogleDriveAccountDeviceEncryptionKeyBinding
  payload: AccountUserSyncPayload
  createdAt: string
  signMessage: (message: Uint8Array) => Promise<string>
}): Promise<AccountUserSyncEvent> {
  const payload = validateAccountUserSyncPayload(input.payload)
  if (!UUID.test(input.workspaceId) || input.senderRegistration.workspaceId !== input.workspaceId ||
      input.recipientRegistration.workspaceId !== input.workspaceId ||
      input.senderRegistration.deviceId === input.recipientRegistration.deviceId ||
      payload.syncId !== input.payload.syncId ||
      !verifyGoogleDriveAccountDeviceCredentialBinding({ registration: input.senderRegistration, binding: input.senderSigningBinding }) ||
      !verifyGoogleDriveAccountDeviceCredentialBinding({ registration: input.recipientRegistration, binding: input.recipientSigningBinding }) ||
      !verifyGoogleDriveAccountDeviceEncryptionKeyBinding({
        registration: input.recipientRegistration, signingBinding: input.recipientSigningBinding, binding: input.recipientEncryptionBinding
      })) {
    throw new Error('Account user event sender or recipient device identity is not trusted.')
  }
  const createdAt = new Date(input.createdAt).toISOString()
  const plaintext = Buffer.from(canonical(payload), 'utf8')
  const context: AccountCredentialEnvelopeContext = {
    workspaceId: input.workspaceId,
    senderDeviceId: input.senderRegistration.deviceId,
    recipientDeviceId: input.recipientRegistration.deviceId,
    accountSyncId: payload.syncId,
    revision: payload.revision
  }
  let encrypted: Buffer | undefined
  try {
    encrypted = sealAccountCredentialEnvelope({
      plaintext, recipientPublicKeyDerBase64: input.recipientEncryptionBinding.encryptionPublicKeyDerBase64, context
    })
    const body: AccountUserSyncEventBody = {
      protocolVersion: 1, eventId: randomUUID(), workspaceId: input.workspaceId,
      senderDeviceId: input.senderRegistration.deviceId,
      senderRegistrationGeneration: input.senderRegistration.registrationGeneration,
      senderSigningBindingId: input.senderSigningBinding.bindingId,
      senderSigningKeyFingerprintSha256: input.senderSigningBinding.keyFingerprintSha256,
      recipientDeviceId: input.recipientRegistration.deviceId,
      recipientRegistrationGeneration: input.recipientRegistration.registrationGeneration,
      recipientEncryptionBindingId: input.recipientEncryptionBinding.bindingId,
      recipientEncryptionKeyFingerprintSha256: input.recipientEncryptionBinding.encryptionKeyFingerprintSha256,
      accountSyncId: payload.syncId, revision: payload.revision,
      envelopeDigestSha256: digest(encrypted), createdAt
    }
    const message = Buffer.from(canonical(body), 'utf8')
    try {
      const signatureBase64Url = await input.signMessage(message)
      if (typeof signatureBase64Url !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signatureBase64Url)) {
        throw new Error('Account user event signer returned an invalid Ed25519 signature.')
      }
      return { ...body, encryptedEnvelopeBase64: encrypted.toString('base64'), signatureBase64Url }
    } finally { message.fill(0) }
  } finally { plaintext.fill(0); encrypted?.fill(0) }
}

export function verifyAccountUserSyncEvent(input: {
  event: unknown
  senderRegistration: GoogleDriveAccountDeviceRegistration
  senderSigningBinding: GoogleDriveAccountDeviceCredentialBinding
  recipientRegistration: GoogleDriveAccountDeviceRegistration
  recipientSigningBinding: GoogleDriveAccountDeviceCredentialBinding
  recipientEncryptionBinding: GoogleDriveAccountDeviceEncryptionKeyBinding
}): AccountUserSyncEvent {
  const event = validateEvent(input.event)
  if (!verifyGoogleDriveAccountDeviceCredentialBinding({ registration: input.senderRegistration, binding: input.senderSigningBinding }) ||
      !verifyGoogleDriveAccountDeviceCredentialBinding({ registration: input.recipientRegistration, binding: input.recipientSigningBinding }) ||
      !verifyGoogleDriveAccountDeviceEncryptionKeyBinding({
        registration: input.recipientRegistration, signingBinding: input.recipientSigningBinding, binding: input.recipientEncryptionBinding
      }) ||
      event.workspaceId !== input.senderRegistration.workspaceId ||
      event.workspaceId !== input.recipientRegistration.workspaceId ||
      event.senderDeviceId !== input.senderRegistration.deviceId ||
      event.senderRegistrationGeneration !== input.senderRegistration.registrationGeneration ||
      event.senderSigningBindingId !== input.senderSigningBinding.bindingId ||
      event.senderSigningKeyFingerprintSha256 !== input.senderSigningBinding.keyFingerprintSha256 ||
      event.recipientDeviceId !== input.recipientRegistration.deviceId ||
      event.recipientRegistrationGeneration !== input.recipientRegistration.registrationGeneration ||
      event.recipientEncryptionBindingId !== input.recipientEncryptionBinding.bindingId ||
      event.recipientEncryptionKeyFingerprintSha256 !== input.recipientEncryptionBinding.encryptionKeyFingerprintSha256 ||
      event.envelopeDigestSha256 !== digest(Buffer.from(event.encryptedEnvelopeBase64, 'base64'))) {
    throw new Error('Account user event signature, recipient, or device registration is invalid.')
  }
  const signature = Buffer.from(event.signatureBase64Url, 'base64url')
  if (signature.length !== 64 || signature.toString('base64url') !== event.signatureBase64Url) {
    signature.fill(0)
    throw new Error('Account user event signature encoding is invalid.')
  }
  const message = Buffer.from(canonical(bodyOf(event)), 'utf8')
  const signed = Buffer.concat([SIGNATURE_CONTEXT, message])
  const publicDer = Buffer.from(input.senderSigningBinding.publicKeyDerBase64, 'base64')
  try {
    const publicKey = createPublicKey({ key: publicDer, format: 'der', type: 'spki' })
    if (publicKey.asymmetricKeyType !== 'ed25519' || !cryptoVerify(null, signed, publicKey, signature)) {
      throw new Error('Account user event signature is invalid.')
    }
  } finally { signature.fill(0); message.fill(0); signed.fill(0); publicDer.fill(0) }
  return event
}

export function decryptAccountUserSyncEvent(input: {
  event: AccountUserSyncEvent
  recipientPrivateKey: KeyObject
  expectedRecipientDeviceId: string
}): AccountUserSyncPayload {
  if (input.event.recipientDeviceId !== input.expectedRecipientDeviceId) {
    throw new Error('Account user event is addressed to a different computer.')
  }
  const encrypted = Buffer.from(input.event.encryptedEnvelopeBase64, 'base64')
  let plaintext: Buffer | undefined
  try {
    plaintext = openAccountCredentialEnvelope({
      envelopeBytes: encrypted, recipientPrivateKey: input.recipientPrivateKey,
      expectedContext: contextOf(input.event)
    })
    const payload = validateAccountUserSyncPayload(JSON.parse(plaintext.toString('utf8')))
    if (payload.syncId !== input.event.accountSyncId || payload.revision !== input.event.revision) {
      throw new Error('Decrypted account user payload does not match its signed event identity.')
    }
    return payload
  } finally { encrypted.fill(0); plaintext?.fill(0) }
}