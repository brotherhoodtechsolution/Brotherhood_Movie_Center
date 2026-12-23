import type Database from 'better-sqlite3'
import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { signLocalDeviceMessage } from './sync-device-key-storage.ts'
import {
  clearLanKeyExchangeState,
  createLanKeyExchangeOffer,
  createLanKeyExchangeResponse,
  acceptLanKeyExchangeResponse,
  completeLanKeyExchangeResponse,
  verifyLanKeyExchangeAcknowledgement,
  type LanKeyExchangeIdentity,
  type LanKeyExchangeOffer,
  type LanKeyExchangeResponse,
  type LanKeyExchangeConfirmation,
  type LanKeyExchangeAcknowledgement,
  type LanKeyExchangeOfferState,
  type LanKeyExchangeResponseState,
  type LanKeyExchangeConfirmationState
} from './sync-lan-key-exchange.ts'
import { provisionLanPeerTransportKeys } from './sync-lan-key-storage.ts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_ACTIVE_EXCHANGES = 5
const MAX_MESSAGE_BYTES = 64 * 1024

export interface LanKeyExchangeOfferResult {
  offer: LanKeyExchangeOffer
  localDeviceId: string
}

export interface LanKeyExchangeResponseResult {
  response: LanKeyExchangeResponse
  peerDeviceId: string
  peerFingerprint: string
}

export interface LanKeyExchangeConfirmationResult {
  confirmation: LanKeyExchangeConfirmation
  peerDeviceId: string
  peerFingerprint: string
}

export interface LanKeyExchangeStoredResult {
  success: true
  peerDeviceId: string
  keyId: string
  createdAt: string
}

function validateExchangeId(value: string): void {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new Error('LAN key exchange identifier is invalid.')
  }
}

function validateMessage(value: unknown, label: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + ' must be a valid LAN key exchange message.')
  }
  let encoded: string
  try {
    encoded = JSON.stringify(value)
  } catch {
    throw new Error(label + ' must be a valid LAN key exchange message.')
  }
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > MAX_MESSAGE_BYTES) {
    throw new Error(label + ' exceeds the maximum allowed size.')
  }
}

function getApprovedIdentity(db: Database.Database, deviceId: string): LanKeyExchangeIdentity {
  if (typeof deviceId !== 'string' || !UUID_PATTERN.test(deviceId)) {
    throw new Error('LAN key exchange device identity is invalid.')
  }
  const row = db.prepare(`
    SELECT d.status AS device_status, s.sync_status,
           c.credential_id, c.key_fingerprint_sha256
    FROM devices d
    INNER JOIN sync_state s ON s.device_id = d.id
    INNER JOIN device_credentials c ON c.device_id = d.id
    WHERE d.id = ? AND c.status = 'active'
    ORDER BY c.activated_at DESC
    LIMIT 1
  `).get(deviceId) as {
    device_status: string
    sync_status: string
    credential_id: string
    key_fingerprint_sha256: string
  } | undefined
  if (!row || row.device_status !== 'active' ||
      !['idle', 'synced'].includes(row.sync_status) ||
      !UUID_PATTERN.test(row.credential_id) ||
      !/^[0-9a-f]{64}$/.test(row.key_fingerprint_sha256)) {
    throw new Error('LAN key exchange requires an approved active device outside bootstrap or recovery review.')
  }
  return {
    deviceId,
    credentialId: row.credential_id,
    keyFingerprint: row.key_fingerprint_sha256
  }
}

function verifyApprovedPeer(
  db: Database.Database,
  deviceId: string,
  credentialId: string,
  fingerprint: string,
  message: Uint8Array,
  signature: string
): boolean {
  let publicKeyDer: Buffer | undefined
  let signatureBytes: Buffer | undefined
  let payload: Buffer | undefined
  try {
    const current = getApprovedIdentity(db, deviceId)
    // Credential IDs are database-local; the stable cross-device identity
    // binding is the Ed25519 public-key fingerprint.
    if (!UUID_PATTERN.test(credentialId) || current.keyFingerprint !== fingerprint ||
        typeof signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false
    const row = db.prepare(`
      SELECT c.public_key_der_base64, c.key_fingerprint_sha256
      FROM device_credentials c
      INNER JOIN devices d ON d.id = c.device_id
      WHERE c.device_id = ? AND c.status = 'active' AND d.status = 'active'
      LIMIT 1
    `).get(deviceId) as {
      public_key_der_base64: string
      key_fingerprint_sha256: string
    } | undefined
    if (!row) return false
    publicKeyDer = Buffer.from(row.public_key_der_base64, 'base64')
    if (publicKeyDer.toString('base64') !== row.public_key_der_base64 ||
        createHash('sha256').update(publicKeyDer).digest('hex') !== fingerprint) return false
    const publicKey = createPublicKey({ key: publicKeyDer, format: 'der', type: 'spki' })
    signatureBytes = Buffer.from(signature, 'base64url')
    if (signatureBytes.toString('base64url') !== signature || signatureBytes.length !== 64) return false
    payload = Buffer.concat([
      Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8'),
      Buffer.from(message)
    ])
    return cryptoVerify(null, payload, publicKey, signatureBytes)
  } catch {
    return false
  } finally {
    publicKeyDer?.fill(0)
    signatureBytes?.fill(0)
    payload?.fill(0)
  }
}

/**
 * Main-process coordinator for manual, post-approval LAN key exchange.
 * Session keys remain in memory and are persisted only through the encrypted
 * local vault after the final authenticated acknowledgement is verified.
 */
export class LanKeyExchangeSessionManager {
  private readonly offers = new Map<string, LanKeyExchangeOfferState>()
  private readonly responses = new Map<string, LanKeyExchangeResponseState>()
  private readonly confirmations = new Map<string, LanKeyExchangeConfirmationState>()
  private readonly creatingResponses = new Set<string>()
  private pendingOfferCreations = 0
  private readonly db: Database.Database
  private readonly safeStorage: SecureStorageAdapter
  private readonly storageDirectory: string
  private readonly platform: NodeJS.Platform

  constructor(
    db: Database.Database,
    safeStorage: SecureStorageAdapter,
    storageDirectory: string,
    platform: NodeJS.Platform = process.platform
  ) {
    this.db = db
    this.safeStorage = safeStorage
    this.storageDirectory = storageDirectory
    this.platform = platform
  }

  private cleanupExpired(now: number): void {
    for (const [id, state] of this.offers) {
      if (now > state.offer.expiresAt) {
        clearLanKeyExchangeState(state)
        this.offers.delete(id)
      }
    }
    for (const [id, state] of this.responses) {
      if (now > state.offer.expiresAt) {
        clearLanKeyExchangeState(state)
        this.responses.delete(id)
      }
    }
    for (const [id, state] of this.confirmations) {
      if (now > state.offer.expiresAt) {
        clearLanKeyExchangeState(state)
        this.confirmations.delete(id)
      }
    }
  }

  private assertCapacity(): void {
    if (this.offers.size + this.responses.size + this.confirmations.size +
        this.creatingResponses.size + this.pendingOfferCreations >= MAX_ACTIVE_EXCHANGES) {
      throw new Error('Too many LAN key exchanges are active. Cancel an existing exchange and try again.')
    }
  }

  private sign = (message: Uint8Array): Promise<string> =>
    signLocalDeviceMessage(
      this.db, this.safeStorage, this.storageDirectory, message, this.platform
    )

  private verify = (
    deviceId: string,
    credentialId: string,
    fingerprint: string,
    message: Uint8Array,
    signature: string
  ): boolean => verifyApprovedPeer(
    this.db, deviceId, credentialId, fingerprint, message, signature
  )

  async createOffer(now = Date.now()): Promise<LanKeyExchangeOfferResult> {
    this.cleanupExpired(now)
    this.assertCapacity()
    this.pendingOfferCreations += 1
    try {
      const row = this.db.prepare(
        "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
      ).get() as { setting_value: string } | undefined
      if (!row?.setting_value) throw new Error('Local device identity is missing.')
      const identity = getApprovedIdentity(this.db, row.setting_value)
      const created = await createLanKeyExchangeOffer(identity, this.sign, now)
      try {
        const current = getApprovedIdentity(this.db, identity.deviceId)
        if (current.credentialId !== identity.credentialId ||
            current.keyFingerprint !== identity.keyFingerprint) {
          throw new Error('Local device credential changed during LAN key exchange setup.')
        }
      } catch (error) {
        clearLanKeyExchangeState(created.state)
        throw error
      }
      this.offers.set(created.offer.exchangeId, created.state)
      return { offer: created.offer, localDeviceId: identity.deviceId }
    } finally {
      this.pendingOfferCreations -= 1
    }
  }

  async createResponse(
    offer: LanKeyExchangeOffer,
    now = Date.now()
  ): Promise<LanKeyExchangeResponseResult> {
    this.cleanupExpired(now)
    validateMessage(offer, 'LAN key exchange offer')
    validateExchangeId(offer.exchangeId)
    if (this.responses.has(offer.exchangeId) || this.confirmations.has(offer.exchangeId) ||
        this.creatingResponses.has(offer.exchangeId)) {
      throw new Error('A LAN key exchange with this identifier is already active.')
    }
    this.assertCapacity()
    this.creatingResponses.add(offer.exchangeId)
    try {
      const row = this.db.prepare(
        "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
      ).get() as { setting_value: string } | undefined
      if (!row?.setting_value) throw new Error('Local device identity is missing.')
      const identity = getApprovedIdentity(this.db, row.setting_value)
      const created = await createLanKeyExchangeResponse(
        offer, identity, this.verify, this.sign, now
      )
      try {
        const currentLocal = getApprovedIdentity(this.db, identity.deviceId)
        const currentPeer = getApprovedIdentity(this.db, created.state.peer.deviceId)
        if (currentLocal.credentialId !== identity.credentialId ||
            currentLocal.keyFingerprint !== identity.keyFingerprint ||
            currentPeer.keyFingerprint !== created.state.peer.keyFingerprint) {
          throw new Error('A device credential changed during LAN key exchange setup.')
        }
        created.state.peer.credentialId = currentPeer.credentialId
      } catch (error) {
        clearLanKeyExchangeState(created.state)
        throw error
      }
      this.responses.set(offer.exchangeId, created.state)
      return {
        response: created.response,
        peerDeviceId: created.state.peer.deviceId,
        peerFingerprint: created.state.peer.keyFingerprint
      }
    } finally {
      this.creatingResponses.delete(offer.exchangeId)
    }
  }

  async acceptResponse(
    exchangeId: string,
    response: LanKeyExchangeResponse,
    now = Date.now()
  ): Promise<LanKeyExchangeConfirmationResult> {
    this.cleanupExpired(now)
    validateExchangeId(exchangeId)
    validateMessage(response, 'LAN key exchange response')
    const state = this.offers.get(exchangeId)
    if (!state) throw new Error('LAN key exchange offer was not found or has expired.')
    this.offers.delete(exchangeId)
    try {
      const peer = getApprovedIdentity(
        this.db, response.responder?.deviceId
      )
      if (peer.keyFingerprint !== response.responder.keyFingerprint) {
        throw new Error('LAN key exchange peer credential changed after approval.')
      }
      const accepted = await acceptLanKeyExchangeResponse(
        state, response, this.verify, this.sign, now
      )
      try {
        const currentLocal = getApprovedIdentity(this.db, state.offer.initiator.deviceId)
        const currentPeer = getApprovedIdentity(this.db, accepted.state.peer.deviceId)
        if (currentLocal.credentialId !== state.offer.initiator.credentialId ||
            currentLocal.keyFingerprint !== state.offer.initiator.keyFingerprint ||
            currentPeer.keyFingerprint !== accepted.state.peer.keyFingerprint) {
          throw new Error('A device credential changed during LAN key exchange confirmation.')
        }
        accepted.state.peer.credentialId = currentPeer.credentialId
      } catch (error) {
        clearLanKeyExchangeState(accepted.state)
        throw error
      }
      this.confirmations.set(exchangeId, accepted.state)
      return {
        confirmation: accepted.confirmation,
        peerDeviceId: peer.deviceId,
        peerFingerprint: peer.keyFingerprint
      }
    } catch (error) {
      clearLanKeyExchangeState(state)
      throw error
    }
  }

  async completeResponse(
    exchangeId: string,
    confirmation: LanKeyExchangeConfirmation,
    now = Date.now()
  ): Promise<{ acknowledgement: LanKeyExchangeAcknowledgement; stored: LanKeyExchangeStoredResult }> {
    this.cleanupExpired(now)
    validateExchangeId(exchangeId)
    validateMessage(confirmation, 'LAN key exchange confirmation')
    const state = this.responses.get(exchangeId)
    if (!state) throw new Error('LAN key exchange response was not found or has expired.')
    this.responses.delete(exchangeId)
    let sharedSecret: Buffer | undefined
    try {
      getApprovedIdentity(this.db, state.peer.deviceId)
      const completed = await completeLanKeyExchangeResponse(
        state, confirmation, this.verify, this.sign, now
      )
      sharedSecret = completed.sharedSecret
      const stored = await provisionLanPeerTransportKeys(
        this.db, this.safeStorage, this.storageDirectory,
        state.peer.deviceId, state.peer.credentialId, sharedSecret,
        new Date(now).toISOString(), this.platform
      )
      return {
        acknowledgement: completed.acknowledgement,
        stored: {
          success: true,
          peerDeviceId: state.peer.deviceId,
          keyId: stored.keyId,
          createdAt: stored.createdAt
        }
      }
    } catch (error) {
      clearLanKeyExchangeState(state)
      throw error
    } finally {
      sharedSecret?.fill(0)
    }
  }

  async verifyAcknowledgement(
    exchangeId: string,
    acknowledgement: LanKeyExchangeAcknowledgement,
    now = Date.now()
  ): Promise<LanKeyExchangeStoredResult> {
    this.cleanupExpired(now)
    validateExchangeId(exchangeId)
    validateMessage(acknowledgement, 'LAN key exchange acknowledgement')
    const state = this.confirmations.get(exchangeId)
    if (!state) throw new Error('LAN key exchange confirmation was not found or has expired.')
    this.confirmations.delete(exchangeId)
    let sharedSecret: Buffer | undefined
    try {
      getApprovedIdentity(this.db, state.peer.deviceId)
      sharedSecret = verifyLanKeyExchangeAcknowledgement(
        state, acknowledgement, this.verify, now
      )
      const stored = await provisionLanPeerTransportKeys(
        this.db, this.safeStorage, this.storageDirectory,
        state.peer.deviceId, state.peer.credentialId, sharedSecret,
        new Date(now).toISOString(), this.platform
      )
      return {
        success: true,
        peerDeviceId: state.peer.deviceId,
        keyId: stored.keyId,
        createdAt: stored.createdAt
      }
    } catch (error) {
      clearLanKeyExchangeState(state)
      throw error
    } finally {
      sharedSecret?.fill(0)
    }
  }

  cancel(exchangeId: string): void {
    validateExchangeId(exchangeId)
    const offer = this.offers.get(exchangeId)
    if (offer) clearLanKeyExchangeState(offer)
    const response = this.responses.get(exchangeId)
    if (response) clearLanKeyExchangeState(response)
    const confirmation = this.confirmations.get(exchangeId)
    if (confirmation) clearLanKeyExchangeState(confirmation)
    this.offers.delete(exchangeId)
    this.responses.delete(exchangeId)
    this.confirmations.delete(exchangeId)
  }
}
