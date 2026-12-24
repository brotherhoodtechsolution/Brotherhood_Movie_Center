import type { PeerCertificate } from 'node:tls'
import {
  openLanSyncFrame,
  type LanFrameSignatureVerifier
} from './sync-lan-protocol.ts'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { verifyDeviceMessage } from './sync-device-key-storage.ts'
import { getLanPeerTransportKeys } from './sync-lan-key-storage.ts'
import { applyIncomingSyncChange, type IncomingSyncChange, type SyncApplyResult } from './sync-incoming.ts'

const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface LanIncomingFrameProcessorOptions {
  localDeviceId: string
  loadIncomingKey: (peerDeviceId: string) => Promise<Buffer>
  verifySignature: LanFrameSignatureVerifier
  applyChange: (change: IncomingSyncChange) => SyncApplyResult
}

/**
 * Builds the HTTPS server's durable frame callback. The TLS certificate's
 * client CN is bound to the signed frame sender; the frame is authenticated,
 * decrypted, sequence-checked, and committed by the SQLite inbox before the
 * server is allowed to acknowledge it.
 */
export function createLanIncomingFrameProcessor(
  options: LanIncomingFrameProcessorOptions
): (
  frame: unknown,
  peerCertificate: PeerCertificate
) => Promise<{ status: 'applied' | 'duplicate' | 'conflict'; changeId: string }> {
  if (!DEVICE_ID_PATTERN.test(options.localDeviceId)) {
    throw new Error('Local LAN sync device identity is invalid.')
  }

  return async (frame, peerCertificate) => {
    const subject = peerCertificate?.subject as Record<string, unknown> | undefined
    const commonName = subject?.CN
    if (typeof commonName !== 'string' ||
        !commonName.startsWith('Brotherhood Movie Center client ')) {
      throw new Error('LAN client certificate identity is invalid.')
    }
    const peerDeviceId = commonName.slice('Brotherhood Movie Center client '.length)
    if (!DEVICE_ID_PATTERN.test(peerDeviceId) || peerDeviceId === options.localDeviceId) {
      throw new Error('LAN client certificate identity is invalid.')
    }

    const transportKey = await options.loadIncomingKey(peerDeviceId)
    if (!Buffer.isBuffer(transportKey) || transportKey.length !== 32) {
      transportKey?.fill?.(0)
      throw new Error('LAN incoming transport key is unavailable.')
    }

    let opened: ReturnType<typeof openLanSyncFrame> | undefined
    try {
      opened = openLanSyncFrame(
        frame,
        transportKey,
        options.localDeviceId,
        (senderDeviceId, message, signature) =>
          senderDeviceId === peerDeviceId &&
          options.verifySignature(senderDeviceId, message, signature)
      )

      let parsed: unknown
      try {
        parsed = JSON.parse(opened.payload.toString('utf8'))
      } catch {
        throw new Error('LAN sync payload is not valid JSON.')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('LAN sync payload must contain one change object.')
      }
      const change = parsed as IncomingSyncChange
      if (change.originDeviceId !== peerDeviceId ||
          change.deviceSequence !== opened.header.sequence) {
        throw new Error('LAN frame sender or sequence does not match its encrypted change.')
      }

      const result = options.applyChange(change)
      return {
        status: result.status,
        changeId: result.changeId
      }
    } finally {
      opened?.payload.fill(0)
      transportKey.fill(0)
    }
  }
}

/**
 * Production adapter using this installation's encrypted per-peer key vault,
 * active Ed25519 credential registry, and transactional SQLite inbox.
 * It does not start a listener or expose transport keys to the renderer.
 */
export function createDatabaseLanIncomingFrameProcessor(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  platform: NodeJS.Platform = process.platform
): ReturnType<typeof createLanIncomingFrameProcessor> {
  const local = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!local?.setting_value) throw new Error('Local sync device identity is missing.')

  return createLanIncomingFrameProcessor({
    localDeviceId: local.setting_value,
    loadIncomingKey: async (peerDeviceId) => {
      const keys = await getLanPeerTransportKeys(
        db, safeStorage, storageDirectory, peerDeviceId, platform
      )
      return keys.incomingKey
    },
    verifySignature: (deviceId, message, signature) =>
      verifyDeviceMessage(db, deviceId, message, signature),
    applyChange: (change) => applyIncomingSyncChange(db, change)
  })
}
