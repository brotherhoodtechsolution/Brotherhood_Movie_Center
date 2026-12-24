import {
  createLanSyncFrame,
  openLanSyncFrame,
  type LanFrameSignatureVerifier,
  type LanFrameSigner
} from './sync-lan-protocol.ts'
import type { GoogleDriveSyncPackageMetadata } from './sync-google-drive-api.ts'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { signLocalDeviceMessage, verifyDeviceMessage } from './sync-device-key-storage.ts'
import { getLanPeerTransportKeys } from './sync-lan-key-storage.ts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export type GoogleDriveAcknowledgementStatus = 'applied' | 'duplicate' | 'conflict'

export interface GoogleDriveSyncAcknowledgement {
  protocolVersion: 1
  messageType: 'ack'
  changeId: string
  changeSequence: number
  status: GoogleDriveAcknowledgementStatus
}

/** Builds a signed and encrypted receipt for one exact incoming change. */
export async function createGoogleDriveSyncAcknowledgementPackage(input: {
  senderDeviceId: string
  recipientDeviceId: string
  changeId: string
  changeSequence: number
  status: GoogleDriveAcknowledgementStatus
  outgoingKey: Uint8Array
  sign: LanFrameSigner
  now?: number
}): Promise<Buffer> {
  if (!UUID_PATTERN.test(input.senderDeviceId) ||
      !UUID_PATTERN.test(input.recipientDeviceId) ||
      input.senderDeviceId === input.recipientDeviceId ||
      !UUID_PATTERN.test(input.changeId) ||
      !Number.isSafeInteger(input.changeSequence) || input.changeSequence < 1 ||
      !['applied', 'duplicate', 'conflict'].includes(input.status)) {
    throw new Error('Google Drive acknowledgement identity or outcome is invalid.')
  }
  const payload = Buffer.from(JSON.stringify({
    protocolVersion: 1,
    messageType: 'ack',
    changeId: input.changeId,
    changeSequence: input.changeSequence,
    status: input.status
  } satisfies GoogleDriveSyncAcknowledgement), 'utf8')
  try {
    const frame = await createLanSyncFrame(
      payload,
      input.outgoingKey,
      input.senderDeviceId,
      input.recipientDeviceId,
      input.changeSequence,
      input.sign,
      input.now
    )
    return Buffer.from(JSON.stringify(frame), 'utf8')
  } finally {
    payload.fill(0)
  }
}

/**
 * Verifies a downloaded acknowledgement against the active peer signature,
 * directional key, Drive routing metadata, and the original queued change.
 */
export function verifyGoogleDriveSyncAcknowledgementPackage(input: {
  metadata: GoogleDriveSyncPackageMetadata
  encryptedPackage: Uint8Array
  localDeviceId: string
  expectedPeerDeviceId: string
  expectedChangeId: string
  expectedChangeSequence: number
  incomingKey: Uint8Array
  verifySignature: LanFrameSignatureVerifier
}): GoogleDriveSyncAcknowledgement {
  const { metadata } = input
  if (!metadata || metadata.packageType !== 'ack' ||
      !UUID_PATTERN.test(input.localDeviceId) ||
      !UUID_PATTERN.test(input.expectedPeerDeviceId) ||
      input.localDeviceId === input.expectedPeerDeviceId ||
      metadata.senderDeviceId !== input.expectedPeerDeviceId ||
      metadata.recipientDeviceId !== input.localDeviceId ||
      metadata.changeId !== input.expectedChangeId ||
      metadata.sequence !== input.expectedChangeSequence ||
      !Number.isSafeInteger(input.expectedChangeSequence) || input.expectedChangeSequence < 1 ||
      !Number.isSafeInteger(metadata.size) || metadata.size < 1 ||
      !(input.encryptedPackage instanceof Uint8Array) ||
      input.encryptedPackage.byteLength !== metadata.size ||
      input.encryptedPackage.byteLength < 1 ||
      input.encryptedPackage.byteLength > 4 * 1024 * 1024) {
    throw new Error('Google Drive acknowledgement routing metadata is invalid.')
  }

  let frame: unknown
  try {
    frame = JSON.parse(Buffer.from(input.encryptedPackage).toString('utf8'))
  } catch {
    throw new Error('Google Drive acknowledgement package is not a valid sync frame.')
  }
  if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
    throw new Error('Google Drive acknowledgement frame is invalid.')
  }
  const createdAt = (frame as Record<string, unknown>).createdAt
  if (!Number.isSafeInteger(createdAt) || Number(createdAt) < 0) {
    throw new Error('Google Drive acknowledgement timestamp is invalid.')
  }

  const opened = openLanSyncFrame(
    frame,
    input.incomingKey,
    input.localDeviceId,
    (senderDeviceId, message, signature) =>
      senderDeviceId === input.expectedPeerDeviceId &&
      input.verifySignature(senderDeviceId, message, signature),
    Number(createdAt),
    0
  )
  try {
    if (opened.header.senderDeviceId !== metadata.senderDeviceId ||
        opened.header.recipientDeviceId !== metadata.recipientDeviceId ||
        opened.header.sequence !== input.expectedChangeSequence) {
      throw new Error('Google Drive acknowledgement metadata does not match its authenticated frame.')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(opened.payload.toString('utf8'))
    } catch {
      throw new Error('Google Drive acknowledgement payload is not valid JSON.')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Google Drive acknowledgement payload has an invalid shape.')
    }
    const value = parsed as Record<string, unknown>
    if (Object.keys(value).sort().join(',') !==
        ['protocolVersion', 'messageType', 'changeId', 'changeSequence', 'status'].sort().join(',') ||
        value.protocolVersion !== 1 || value.messageType !== 'ack' ||
        value.changeId !== input.expectedChangeId ||
        value.changeSequence !== input.expectedChangeSequence ||
        !['applied', 'duplicate', 'conflict'].includes(String(value.status))) {
      throw new Error('Google Drive acknowledgement does not confirm the expected change.')
    }
    return value as unknown as GoogleDriveSyncAcknowledgement
  } finally {
    opened.payload.fill(0)
  }
}

/** Production adapter: uses the encrypted, approved per-peer key vault and local device identity. */
export async function createDatabaseGoogleDriveSyncAcknowledgementPackage(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  peerDeviceId: string
  changeId: string
  changeSequence: number
  status: GoogleDriveAcknowledgementStatus
  platform?: NodeJS.Platform
}): Promise<{
  senderDeviceId: string
  recipientDeviceId: string
  changeId: string
  sequence: number
  packageType: 'ack'
  encryptedPackage: Buffer
}> {
  const keys = await getLanPeerTransportKeys(
    input.db, input.safeStorage, input.storageDirectory, input.peerDeviceId,
    input.platform ?? process.platform
  )
  try {
    const encryptedPackage = await createGoogleDriveSyncAcknowledgementPackage({
      senderDeviceId: keys.localDeviceId,
      recipientDeviceId: keys.peerDeviceId,
      changeId: input.changeId,
      changeSequence: input.changeSequence,
      status: input.status,
      outgoingKey: keys.outgoingKey,
      sign: (message) => signLocalDeviceMessage(
        input.db, input.safeStorage, input.storageDirectory, message,
        input.platform ?? process.platform
      )
    })
    return {
      senderDeviceId: keys.localDeviceId,
      recipientDeviceId: keys.peerDeviceId,
      changeId: input.changeId,
      sequence: input.changeSequence,
      packageType: 'ack',
      encryptedPackage
    }
  } finally {
    keys.outgoingKey.fill(0)
    keys.incomingKey.fill(0)
  }
}

/** Production adapter: verifies against the currently active registered peer credential. */
export async function verifyDatabaseGoogleDriveSyncAcknowledgementPackage(input: {
  db: Database.Database
  safeStorage: SecureStorageAdapter
  storageDirectory: string
  metadata: GoogleDriveSyncPackageMetadata
  encryptedPackage: Uint8Array
  peerDeviceId: string
  expectedChangeId: string
  expectedChangeSequence: number
  platform?: NodeJS.Platform
}): Promise<GoogleDriveSyncAcknowledgement> {
  const keys = await getLanPeerTransportKeys(
    input.db, input.safeStorage, input.storageDirectory, input.peerDeviceId,
    input.platform ?? process.platform
  )
  try {
    return verifyGoogleDriveSyncAcknowledgementPackage({
      metadata: input.metadata,
      encryptedPackage: input.encryptedPackage,
      localDeviceId: keys.localDeviceId,
      expectedPeerDeviceId: keys.peerDeviceId,
      expectedChangeId: input.expectedChangeId,
      expectedChangeSequence: input.expectedChangeSequence,
      incomingKey: keys.incomingKey,
      verifySignature: (senderDeviceId, message, signature) =>
        senderDeviceId === keys.peerDeviceId &&
        verifyDeviceMessage(input.db, senderDeviceId, message, signature)
    })
  } finally {
    keys.outgoingKey.fill(0)
    keys.incomingKey.fill(0)
  }
}
