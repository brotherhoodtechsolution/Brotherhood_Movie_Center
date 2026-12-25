import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import {
  createAuthenticatedSyncPairingOffer,
  createAuthenticatedSyncPairingResponse,
  acceptAuthenticatedSyncPairingResponse,
  verifyAuthenticatedSyncPairingConfirmation,
  completeAuthenticatedSyncPairing,
  type AuthenticatedSyncPairingOffer,
  type AuthenticatedSyncPairingResponse,
  type AuthenticatedSyncPairingConfirmation,
  type AuthenticatedSyncPairingAcknowledgement,
  type AuthenticatedPairingOfferState,
  type AuthenticatedPairingResponseState,
  type AuthenticatedPairingConfirmationState,
  type AuthenticatedPairingPeerIdentity
} from './sync-pairing-authenticated.ts'
import { registerAuthenticatedPairingPeer } from './sync-pairing-approval.ts'
import { deleteBootstrapPairingSecret, storeBootstrapPairingSecret } from './sync-bootstrap-pairing-secret.ts'

const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/
const MAX_ACTIVE_SESSIONS = 5
const MAX_TRANSFER_BYTES = 64 * 1024

export interface PairingPeerPreview {
  deviceId: string
  keyFingerprint: string
  pendingApprovalRequired: true
}

export interface PairingOfferResult {
  offer: AuthenticatedSyncPairingOffer
  pairingCode: string
  localDeviceId: string
  expiresAt: number
}

export interface PairingResponseResult {
  response: AuthenticatedSyncPairingResponse
  peer: PairingPeerPreview
  expiresAt: number
}

export interface PairingConfirmationResult {
  peer: PairingPeerPreview
  expiresAt: number
}

export interface PairingRegistrationResult {
  deviceId: string
  credentialId: string
  keyFingerprint: string
  status: 'pending'
  approvalRequired: true
}

function localDeviceId(db: Database.Database): string {
  const row = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!row?.setting_value || !DEVICE_ID_PATTERN.test(row.setting_value)) {
    throw new Error('This computer has no valid local sync identity.')
  }
  return row.setting_value
}

function preview(identity: AuthenticatedPairingPeerIdentity): PairingPeerPreview {
  return {
    deviceId: identity.deviceId,
    keyFingerprint: identity.keyFingerprint,
    pendingApprovalRequired: true
  }
}

function validateTransfer(value: unknown, label: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + ' must be a valid pairing message.')
  }
  let serialized: string
  try {
    serialized = JSON.stringify(value)
  } catch {
    throw new Error(label + ' must be a valid pairing message.')
  }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized, 'utf8') > MAX_TRANSFER_BYTES) {
    throw new Error(label + ' exceeds the maximum allowed size.')
  }
}

function validateOfferId(value: string): void {
  if (typeof value !== 'string' || !DEVICE_ID_PATTERN.test(value)) {
    throw new Error('Pairing session identifier is invalid.')
  }
}

function validateFingerprint(value: string, expected: string): void {
  if (typeof value !== 'string' || !FINGERPRINT_PATTERN.test(value) ||
      value.toLowerCase() !== expected.toLowerCase()) {
    throw new Error('The peer fingerprint was not confirmed. Compare the full fingerprint on both computers before continuing.')
  }
}

function clearOfferState(state: AuthenticatedPairingOfferState): void {
  state.offerState.consumed = true
  state.offerState.pairingCode.fill(0)
}

function clearResponseState(state: AuthenticatedPairingResponseState): void {
  state.responseState.consumed = true
  state.responseState.sessionKey.fill(0)
  state.responseState.proofKey.fill(0)
}

function clearConfirmationState(state: AuthenticatedPairingConfirmationState): void {
  state.confirmationState.consumed = true
  state.confirmationState.sessionKey.fill(0)
  state.confirmationState.proofKey.fill(0)
}

/**
 * Holds short-lived handshake state in memory. After the authenticated exchange
 * and fingerprint confirmation, the shared secret is stored only as OS-encrypted,
 * peer-bound bootstrap material. Retrieval requires explicit administrator approval.
 */
export class SyncPairingSessionManager {
  private readonly offers = new Map<string, AuthenticatedPairingOfferState>()
  private readonly responses = new Map<string, AuthenticatedPairingResponseState>()
  private readonly confirmations = new Map<string, AuthenticatedPairingConfirmationState>()
  private readonly confirmedPeerFingerprints = new Set<string>()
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
      if (now > state.offer.offer.expiresAt) {
        clearOfferState(state)
        this.offers.delete(id)
      }
    }
    for (const [id, state] of this.responses) {
      if (now > state.expiresAt) {
        clearResponseState(state)
        this.responses.delete(id)
      }
    }
    for (const [id, state] of this.confirmations) {
      if (now > state.expiresAt) {
        clearConfirmationState(state)
        this.confirmations.delete(id)
        this.confirmedPeerFingerprints.delete(id)
      }
    }
  }

  private assertCapacity(map: { size: number }): void {
    if (map.size >= MAX_ACTIVE_SESSIONS) {
      throw new Error('Too many pairing sessions are active. Cancel an existing session and try again.')
    }
  }

  async createOffer(now = Date.now()): Promise<PairingOfferResult> {
    this.cleanupExpired(now)
    this.assertCapacity(this.offers)
    const deviceId = localDeviceId(this.db)
    const created = await createAuthenticatedSyncPairingOffer(
      this.db, this.safeStorage, this.storageDirectory, deviceId, now,
      3 * 60 * 1000, this.platform
    )
    const offerId = created.offer.offer.offerId
    if (this.offers.has(offerId)) {
      clearOfferState(created.state)
      throw new Error('Pairing offer identifier collision.')
    }
    this.offers.set(offerId, created.state)
    return {
      offer: created.offer,
      pairingCode: created.pairingCode,
      localDeviceId: deviceId,
      expiresAt: created.offer.offer.expiresAt
    }
  }

  async createResponse(
    offer: AuthenticatedSyncPairingOffer,
    pairingCode: string,
    now = Date.now()
  ): Promise<PairingResponseResult> {
    this.cleanupExpired(now)
    validateTransfer(offer, 'Pairing offer')
    if (typeof pairingCode !== 'string' || pairingCode.length > 64) {
      throw new Error('Pairing code is invalid.')
    }
    const offerId = offer.offer?.offerId
    if (typeof offerId !== 'string') throw new Error('Pairing offer identifier is missing.')
    validateOfferId(offerId)
    if (this.responses.has(offerId) || this.confirmations.has(offerId)) {
      throw new Error('A pairing session with this offer identifier already exists.')
    }
    this.assertCapacity(this.responses)
    const deviceId = localDeviceId(this.db)
    const created = await createAuthenticatedSyncPairingResponse(
      this.db, this.safeStorage, this.storageDirectory, offer, pairingCode,
      deviceId, now, this.platform
    )
    this.responses.set(offerId, created.state)
    return {
      response: created.response,
      peer: preview(created.state.peerIdentity),
      expiresAt: created.state.expiresAt
    }
  }

  async acceptResponse(
    offerId: string,
    response: AuthenticatedSyncPairingResponse,
    now = Date.now()
  ): Promise<PairingConfirmationResult> {
    this.cleanupExpired(now)
    validateOfferId(offerId)
    validateTransfer(response, 'Pairing response')
    const state = this.offers.get(offerId)
    if (!state) throw new Error('Pairing offer was not found or has expired. Create a new offer.')
    this.assertCapacity(this.confirmations)
    this.offers.delete(offerId)
    try {
      const accepted = await acceptAuthenticatedSyncPairingResponse(
        this.db, this.safeStorage, this.storageDirectory, state, response, now, this.platform
      )
      this.confirmations.set(offerId, accepted.state)
      return {
        peer: preview(accepted.state.peerIdentity),
        expiresAt: accepted.state.expiresAt
      }
    } catch (error) {
      clearOfferState(state)
      const confirmation = this.confirmations.get(offerId)
      if (confirmation) {
        clearConfirmationState(confirmation)
        this.confirmations.delete(offerId)
      }
      throw error
    }
  }

  confirmResponseFingerprint(offerId: string, confirmedFingerprint: string, now = Date.now()): AuthenticatedSyncPairingConfirmation {
    this.cleanupExpired(now)
    validateOfferId(offerId)
    const state = this.confirmations.get(offerId)
    if (!state) throw new Error('Pairing confirmation was not found or has expired. Start pairing again.')
    validateFingerprint(confirmedFingerprint, state.peerIdentity.keyFingerprint)
    this.confirmedPeerFingerprints.add(offerId)
    return state.confirmation
  }

  async verifyConfirmation(
    offerId: string,
    confirmation: AuthenticatedSyncPairingConfirmation,
    deviceName: string,
    confirmedFingerprint: string,
    adminUserId: number,
    now = Date.now()
  ): Promise<{ acknowledgement: AuthenticatedSyncPairingAcknowledgement; registration: PairingRegistrationResult }> {
    this.cleanupExpired(now)
    validateOfferId(offerId)
    validateTransfer(confirmation, 'Pairing confirmation')
    const state = this.responses.get(offerId)
    if (!state) throw new Error('Pairing response was not found or has expired. Start pairing again.')
    validateFingerprint(confirmedFingerprint, state.peerIdentity.keyFingerprint)
    this.responses.delete(offerId)
    let sessionKey: Buffer | undefined
    try {
      const verified = await verifyAuthenticatedSyncPairingConfirmation(
        this.db, this.safeStorage, this.storageDirectory, state, confirmation, now, this.platform
      )
      sessionKey = verified.sessionKey
      await storeBootstrapPairingSecret(
        this.db, this.safeStorage, state.peerIdentity.deviceId,
        state.peerIdentity.keyFingerprint, sessionKey, this.platform
      )
      try {
        const credential = registerAuthenticatedPairingPeer(
          this.db, state.peerIdentity, deviceName, adminUserId
        )
        return {
          acknowledgement: verified.acknowledgement,
          registration: {
            deviceId: credential.deviceId,
            credentialId: credential.credentialId,
            keyFingerprint: credential.keyFingerprint,
            status: 'pending',
            approvalRequired: true
          }
        }
      } catch (error) {
        deleteBootstrapPairingSecret(this.db, state.peerIdentity.deviceId)
        throw error
      }
    } catch (error) {
      clearResponseState(state)
      throw error
    } finally {
      sessionKey?.fill(0)
    }
  }

  async completeAcknowledgement(
    offerId: string,
    acknowledgement: AuthenticatedSyncPairingAcknowledgement,
    deviceName: string,
    confirmedFingerprint: string,
    adminUserId: number,
    now = Date.now()
  ): Promise<PairingRegistrationResult> {
    this.cleanupExpired(now)
    validateOfferId(offerId)
    validateTransfer(acknowledgement, 'Pairing acknowledgement')
    const state = this.confirmations.get(offerId)
    if (!state) throw new Error('Pairing confirmation was not found or has expired. Start pairing again.')
    if (!this.confirmedPeerFingerprints.has(offerId)) {
      throw new Error('Verify the peer fingerprint before completing device pairing.')
    }
    validateFingerprint(confirmedFingerprint, state.peerIdentity.keyFingerprint)
    this.confirmations.delete(offerId)
    this.confirmedPeerFingerprints.delete(offerId)
    let sessionKey: Buffer | undefined
    try {
      const completed = completeAuthenticatedSyncPairing(state, acknowledgement, now)
      sessionKey = completed.sessionKey
      await storeBootstrapPairingSecret(
        this.db, this.safeStorage, completed.peerIdentity.deviceId,
        completed.peerIdentity.keyFingerprint, sessionKey, this.platform
      )
      try {
        const credential = registerAuthenticatedPairingPeer(
          this.db, completed.peerIdentity, deviceName, adminUserId
        )
        return {
          deviceId: credential.deviceId,
          credentialId: credential.credentialId,
          keyFingerprint: credential.keyFingerprint,
          status: 'pending',
          approvalRequired: true
        }
      } catch (error) {
        deleteBootstrapPairingSecret(this.db, completed.peerIdentity.deviceId)
        throw error
      }
    } catch (error) {
      clearConfirmationState(state)
      throw error
    } finally {
      sessionKey?.fill(0)
    }
  }

  cancel(offerId: string): void {
    validateOfferId(offerId)
    const offer = this.offers.get(offerId)
    if (offer) {
      clearOfferState(offer)
      this.offers.delete(offerId)
    }
    const response = this.responses.get(offerId)
    if (response) {
      clearResponseState(response)
      this.responses.delete(offerId)
    }
    const confirmation = this.confirmations.get(offerId)
    if (confirmation) {
      clearConfirmationState(confirmation)
      this.confirmations.delete(offerId)
    }
    this.confirmedPeerFingerprints.delete(offerId)
  }
}
