import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  signLocalDeviceMessage,
  verifyDeviceMessageForCredential,
  type SecureStorageAdapter
} from './sync-device-key-storage.ts'
import type { SyncBootstrapReviewContext } from './sync-bootstrap-review.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/
const SIGNATURE = /^[A-Za-z0-9_-]{86}$/
const MESSAGE_TYPES = [
  'source_confirmation',
  'recipient_acknowledgement',
  'source_finalization',
  'recipient_final_acknowledgement',
  'source_ready_acknowledgement'
] as const

export type SyncBootstrapFinalizationMessageType = typeof MESSAGE_TYPES[number]

export interface SyncBootstrapFinalizationMessage extends SyncBootstrapReviewContext {
  protocolVersion: 1
  messageType: SyncBootstrapFinalizationMessageType
  receiptDigest: string
  previousMessageDigest: string
  signerDeviceId: string
  signerCredentialId: string
  createdAt: string
  signature: string
}

function assertContext(value: SyncBootstrapReviewContext): void {
  if (!value || typeof value !== 'object' ||
      !UUID.test(value.snapshotId) || !UUID.test(value.sourceDeviceId) ||
      !UUID.test(value.recipientDeviceId) || value.sourceDeviceId === value.recipientDeviceId ||
      !Number.isSafeInteger(value.sourceLastSequence) || value.sourceLastSequence < 0 ||
      !SHA256.test(value.snapshotContentSha256) || !SHA256.test(value.encryptedPackageSha256)) {
    throw new Error('Bootstrap finalization context is invalid.')
  }
}

function assertDigest(value: string, label: string): void {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    throw new Error('Bootstrap finalization ' + label + ' is invalid.')
  }
}

function assertCredentialId(value: string): void {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128 ||
      Array.from(value).some((character) => {
        const code = character.charCodeAt(0)
        return code <= 31 || code === 127
      })) {
    throw new Error('Bootstrap finalization signing credential is invalid.')
  }
}

function signerForType(type: SyncBootstrapFinalizationMessageType, context: SyncBootstrapReviewContext): string {
  return type === 'source_confirmation' || type === 'source_finalization' || type === 'source_ready_acknowledgement'
    ? context.sourceDeviceId
    : context.recipientDeviceId
}

function canonicalPayload(message: Omit<SyncBootstrapFinalizationMessage, 'signature'>): Buffer {
  return Buffer.from(JSON.stringify({
    protocolVersion: 1,
    messageType: message.messageType,
    snapshotId: message.snapshotId,
    sourceDeviceId: message.sourceDeviceId,
    recipientDeviceId: message.recipientDeviceId,
    sourceLastSequence: message.sourceLastSequence,
    snapshotContentSha256: message.snapshotContentSha256,
    encryptedPackageSha256: message.encryptedPackageSha256,
    receiptDigest: message.receiptDigest,
    previousMessageDigest: message.previousMessageDigest,
    signerDeviceId: message.signerDeviceId,
    signerCredentialId: message.signerCredentialId,
    createdAt: message.createdAt
  }), 'utf8')
}

function parseMessage(value: unknown): SyncBootstrapFinalizationMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Bootstrap finalization message is invalid.')
  }
  const item = value as Record<string, unknown>
  const keys = [
    'protocolVersion', 'messageType', 'snapshotId', 'sourceDeviceId', 'recipientDeviceId',
    'sourceLastSequence', 'snapshotContentSha256', 'encryptedPackageSha256',
    'receiptDigest', 'previousMessageDigest', 'signerDeviceId', 'signerCredentialId',
    'createdAt', 'signature'
  ].sort()
  if (Object.keys(item).sort().join(',') !== keys.join(',') ||
      item.protocolVersion !== 1 ||
      !MESSAGE_TYPES.includes(item.messageType as SyncBootstrapFinalizationMessageType) ||
      typeof item.snapshotId !== 'string' || typeof item.sourceDeviceId !== 'string' ||
      typeof item.recipientDeviceId !== 'string' ||
      typeof item.sourceLastSequence !== 'number' ||
      typeof item.snapshotContentSha256 !== 'string' ||
      typeof item.encryptedPackageSha256 !== 'string' ||
      typeof item.receiptDigest !== 'string' ||
      typeof item.previousMessageDigest !== 'string' ||
      typeof item.signerDeviceId !== 'string' ||
      typeof item.signerCredentialId !== 'string' ||
      typeof item.createdAt !== 'string' || item.createdAt.length > 64 ||
      !Number.isFinite(Date.parse(item.createdAt)) ||
      typeof item.signature !== 'string' || !SIGNATURE.test(item.signature)) {
    throw new Error('Bootstrap finalization message has an invalid shape.')
  }
  const message = item as unknown as SyncBootstrapFinalizationMessage
  assertContext(message)
  assertDigest(message.receiptDigest, 'review receipt digest')
  assertDigest(message.previousMessageDigest, 'preceding message digest')
  assertCredentialId(message.signerCredentialId)
  if (message.signerDeviceId !== signerForType(message.messageType, message)) {
    throw new Error('Bootstrap finalization message is signed by the wrong peer.')
  }
  return message
}

/** Signs one link in the five-message, two-device finalization chain. */
export async function createSyncBootstrapFinalizationMessage(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  platform?: NodeJS.Platform
  context: SyncBootstrapReviewContext
  messageType: SyncBootstrapFinalizationMessageType
  receiptDigest: string
  previousMessageDigest: string
  signerCredentialId: string
  createdAt?: string
}): Promise<SyncBootstrapFinalizationMessage> {
  assertContext(input.context)
  if (!MESSAGE_TYPES.includes(input.messageType)) throw new Error('Bootstrap finalization message type is invalid.')
  assertDigest(input.receiptDigest, 'review receipt digest')
  assertDigest(input.previousMessageDigest, 'preceding message digest')
  assertCredentialId(input.signerCredentialId)
  const signerDeviceId = signerForType(input.messageType, input.context)
  const local = input.db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (local?.setting_value !== signerDeviceId) {
    throw new Error('This computer is not the authorized signer for this bootstrap finalization step.')
  }
  const credentials = input.db.prepare(`
    SELECT credential_id FROM device_credentials
    WHERE device_id = ? AND status = 'active'
    ORDER BY activated_at DESC, credential_id DESC
  `).all(signerDeviceId) as { credential_id: string }[]
  if (credentials.length !== 1 || credentials[0].credential_id !== input.signerCredentialId) {
    throw new Error('The active signing credential changed or is ambiguous; bootstrap recovery review is required.')
  }
  const createdAt = input.createdAt ?? new Date().toISOString()
  if (typeof createdAt !== 'string' || createdAt.length > 64 || !Number.isFinite(Date.parse(createdAt))) {
    throw new Error('Bootstrap finalization timestamp is invalid.')
  }
  const payload: Omit<SyncBootstrapFinalizationMessage, 'signature'> = {
    protocolVersion: 1,
    messageType: input.messageType,
    ...input.context,
    receiptDigest: input.receiptDigest,
    previousMessageDigest: input.previousMessageDigest,
    signerDeviceId,
    signerCredentialId: input.signerCredentialId,
    createdAt
  }
  const bytes = canonicalPayload(payload)
  if (bytes.byteLength > 16 * 1024) {
    bytes.fill(0)
    throw new Error('Bootstrap finalization message exceeds its size limit.')
  }
  try {
    const signature = await signLocalDeviceMessage(
      input.db, input.safeStorage, input.storageDirectory, bytes, input.platform
    )
    return { ...payload, signature }
  } finally {
    bytes.fill(0)
  }
}

/**
 * Verifies an exact message-chain link against the expected active peer
 * credential. Call inside the same SQLite transaction that persists the
 * accepted message: credential authentication timestamps are updated here.
 */
export function verifySyncBootstrapFinalizationMessage(input: {
  db: Database.Database
  message: unknown
  expectedContext: SyncBootstrapReviewContext
  expectedMessageType: SyncBootstrapFinalizationMessageType
  expectedSignerCredentialId: string
  expectedReceiptDigest: string
  expectedPreviousMessageDigest: string
}): SyncBootstrapFinalizationMessage {
  const { db } = input
  if (!db.inTransaction) {
    throw new Error('Bootstrap finalization signatures must be verified inside a database transaction.')
  }
  assertContext(input.expectedContext)
  assertDigest(input.expectedReceiptDigest, 'expected review receipt digest')
  assertDigest(input.expectedPreviousMessageDigest, 'expected preceding message digest')
  assertCredentialId(input.expectedSignerCredentialId)
  const message = parseMessage(input.message)
  const expected = input.expectedContext
  if (message.messageType !== input.expectedMessageType ||
      message.snapshotId !== expected.snapshotId ||
      message.sourceDeviceId !== expected.sourceDeviceId ||
      message.recipientDeviceId !== expected.recipientDeviceId ||
      message.sourceLastSequence !== expected.sourceLastSequence ||
      message.snapshotContentSha256 !== expected.snapshotContentSha256 ||
      message.encryptedPackageSha256 !== expected.encryptedPackageSha256 ||
      message.receiptDigest !== input.expectedReceiptDigest ||
      message.previousMessageDigest !== input.expectedPreviousMessageDigest ||
      message.signerDeviceId !== signerForType(input.expectedMessageType, expected) ||
      message.signerCredentialId !== input.expectedSignerCredentialId) {
    throw new Error('Bootstrap finalization message does not match the expected peer, snapshot, receipt, or chain step.')
  }
  const peer = db.prepare('SELECT status FROM devices WHERE id = ?').get(message.signerDeviceId) as
    { status: string } | undefined
  if (!peer || peer.status !== 'active') {
    throw new Error('Bootstrap finalization signer is not an active approved peer.')
  }
  const bytes = canonicalPayload({
    protocolVersion: 1,
    messageType: message.messageType,
    snapshotId: message.snapshotId,
    sourceDeviceId: message.sourceDeviceId,
    recipientDeviceId: message.recipientDeviceId,
    sourceLastSequence: message.sourceLastSequence,
    snapshotContentSha256: message.snapshotContentSha256,
    encryptedPackageSha256: message.encryptedPackageSha256,
    receiptDigest: message.receiptDigest,
    previousMessageDigest: message.previousMessageDigest,
    signerDeviceId: message.signerDeviceId,
    signerCredentialId: message.signerCredentialId,
    createdAt: message.createdAt
  })
  if (bytes.byteLength > 16 * 1024) {
    bytes.fill(0)
    throw new Error('Bootstrap finalization message exceeds its size limit.')
  }
  try {
    if (!verifyDeviceMessageForCredential(
      db, message.signerDeviceId, message.signerCredentialId, bytes, message.signature
    )) {
      throw new Error('Bootstrap finalization signature is invalid or its exact credential is no longer active.')
    }
  } finally {
    bytes.fill(0)
  }
  return message
}

/** Stable chain digest; signatures are verified separately and excluded from the digest. */
export function getSyncBootstrapFinalizationMessageDigest(value: unknown): string {
  const message = parseMessage(value)
  const bytes = canonicalPayload({
    protocolVersion: 1,
    messageType: message.messageType,
    snapshotId: message.snapshotId,
    sourceDeviceId: message.sourceDeviceId,
    recipientDeviceId: message.recipientDeviceId,
    sourceLastSequence: message.sourceLastSequence,
    snapshotContentSha256: message.snapshotContentSha256,
    encryptedPackageSha256: message.encryptedPackageSha256,
    receiptDigest: message.receiptDigest,
    previousMessageDigest: message.previousMessageDigest,
    signerDeviceId: message.signerDeviceId,
    signerCredentialId: message.signerCredentialId,
    createdAt: message.createdAt
  })
  try { return createHash('sha256').update(bytes).digest('hex') }
  finally { bytes.fill(0) }
}
