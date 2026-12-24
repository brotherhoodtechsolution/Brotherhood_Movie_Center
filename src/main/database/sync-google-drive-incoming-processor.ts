import {
  openLanSyncFrame,
  type LanFrameSignatureVerifier
} from './sync-lan-protocol.ts'
import type { IncomingSyncChange, SyncApplyResult } from './sync-incoming.ts'
import { applyIncomingSyncChange } from './sync-incoming.ts'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { verifyDeviceMessage } from './sync-device-key-storage.ts'
import { getLanPeerTransportKeys } from './sync-lan-key-storage.ts'
import type { GoogleDriveSyncPackageMetadata } from './sync-google-drive-api.ts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface GoogleDriveIncomingPackageProcessorOptions {
  localDeviceId: string
  loadIncomingKey: (senderDeviceId: string) => Promise<Buffer>
  verifySignature: LanFrameSignatureVerifier
  applyChange: (change: IncomingSyncChange) => SyncApplyResult
}

/**
 * Authenticates and applies one Drive-delivered change using the same signed,
 * directional AES-GCM frame and SQLite inbox as LAN delivery. Drive may retain
 * a package for days, so its signed creation time is checked for validity but
 * not freshness; replay/order protection remains the durable inbox sequence.
 */
export function createGoogleDriveIncomingPackageProcessor(
  options: GoogleDriveIncomingPackageProcessorOptions
): (
  metadata: GoogleDriveSyncPackageMetadata,
  encryptedPackage: Uint8Array
) => Promise<SyncApplyResult> {
  if (!UUID_PATTERN.test(options.localDeviceId)) {
    throw new Error('Local Google Drive sync device identity is invalid.')
  }

  return async (metadata, encryptedPackage) => {
    if (!metadata || metadata.packageType !== 'change' || !UUID_PATTERN.test(metadata.senderDeviceId) ||
        !UUID_PATTERN.test(metadata.recipientDeviceId) ||
        !UUID_PATTERN.test(metadata.changeId) ||
        !Number.isSafeInteger(metadata.sequence) || metadata.sequence < 1 ||
        !Number.isSafeInteger(metadata.size) || metadata.size < 1 ||
        metadata.recipientDeviceId !== options.localDeviceId) {
      throw new Error('Google Drive package routing metadata is invalid.')
    }
    if (!(encryptedPackage instanceof Uint8Array) ||
        encryptedPackage.byteLength < 1 || encryptedPackage.byteLength > 4 * 1024 * 1024 ||
        encryptedPackage.byteLength !== metadata.size) {
      throw new Error('Google Drive encrypted package size is invalid.')
    }

    let frame: unknown
    try {
      frame = JSON.parse(Buffer.from(encryptedPackage).toString('utf8'))
    } catch {
      throw new Error('Google Drive encrypted package is not a valid sync frame.')
    }
    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      throw new Error('Google Drive encrypted package frame is invalid.')
    }
    const createdAt = (frame as Record<string, unknown>).createdAt
    if (!Number.isSafeInteger(createdAt) || Number(createdAt) < 0) {
      throw new Error('Google Drive sync frame timestamp is invalid.')
    }

    const transportKey = await options.loadIncomingKey(metadata.senderDeviceId)
    if (!Buffer.isBuffer(transportKey) || transportKey.length !== 32) {
      transportKey?.fill?.(0)
      throw new Error('Google Drive incoming transport key is unavailable.')
    }

    let opened: ReturnType<typeof openLanSyncFrame> | undefined
    try {
      opened = openLanSyncFrame(
        frame,
        transportKey,
        options.localDeviceId,
        (senderDeviceId, message, signature) =>
          senderDeviceId === metadata.senderDeviceId &&
          options.verifySignature(senderDeviceId, message, signature),
        Number(createdAt),
        0
      )
      if (opened.header.senderDeviceId !== metadata.senderDeviceId ||
          opened.header.recipientDeviceId !== metadata.recipientDeviceId ||
          opened.header.sequence !== metadata.sequence) {
        throw new Error('Google Drive package metadata does not match its authenticated frame.')
      }

      let parsed: unknown
      try {
        parsed = JSON.parse(opened.payload.toString('utf8'))
      } catch {
        throw new Error('Google Drive sync payload is not valid JSON.')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Google Drive sync payload must contain one change object.')
      }
      const change = parsed as IncomingSyncChange
      if (change.originDeviceId !== metadata.senderDeviceId ||
          change.changeId !== metadata.changeId ||
          change.deviceSequence !== metadata.sequence) {
        throw new Error('Google Drive package routing metadata does not match its encrypted change.')
      }
      return options.applyChange(change)
    } finally {
      opened?.payload.fill(0)
      transportKey.fill(0)
    }
  }
}

/** Production adapter backed by this installation's approved peer keys and transactional SQLite inbox. */
export function createDatabaseGoogleDriveIncomingPackageProcessor(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  platform: NodeJS.Platform = process.platform
): ReturnType<typeof createGoogleDriveIncomingPackageProcessor> {
  const local = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!local?.setting_value) throw new Error('Local sync device identity is missing.')

  return createGoogleDriveIncomingPackageProcessor({
    localDeviceId: local.setting_value,
    loadIncomingKey: async (senderDeviceId) => {
      const keys = await getLanPeerTransportKeys(
        db, safeStorage, storageDirectory, senderDeviceId, platform
      )
      keys.outgoingKey.fill(0)
      return keys.incomingKey
    },
    verifySignature: (deviceId, message, signature) =>
      verifyDeviceMessage(db, deviceId, message, signature),
    applyChange: (change) => applyIncomingSyncChange(db, change)
  })
}
