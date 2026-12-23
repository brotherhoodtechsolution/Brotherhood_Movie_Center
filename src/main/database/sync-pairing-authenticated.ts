import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import {
  createPairingIdentityProof,
  verifyPairingIdentityProof,
  type PairingIdentityProof
} from './sync-pairing-identity.ts'
import {
  createSyncPairingOffer,
  createSyncPairingResponse,
  acceptSyncPairingResponse,
  verifySyncPairingConfirmation,
  completeSyncPairing,
  type SyncPairingOffer,
  type SyncPairingOfferState,
  type SyncPairingResponse,
  type SyncPairingResponseState,
  type SyncPairingConfirmationState
} from './sync-pairing.ts'

export interface AuthenticatedPairingPeerIdentity {
  deviceId: string
  publicKeyDerBase64: string
  keyFingerprint: string
  pendingApprovalRequired: true
}

export interface AuthenticatedSyncPairingOffer {
  offer: SyncPairingOffer
  identityProof: PairingIdentityProof
}

export interface AuthenticatedSyncPairingResponse {
  response: SyncPairingResponse
  identityProof: PairingIdentityProof
}

export interface AuthenticatedSyncPairingConfirmation {
  confirmation: { offerId: string; proof: string }
  identityProof: PairingIdentityProof
}

export interface AuthenticatedSyncPairingAcknowledgement {
  acknowledgement: { offerId: string; proof: string }
  identityProof: PairingIdentityProof
}

export interface AuthenticatedPairingOfferState {
  offerState: SyncPairingOfferState
  offer: AuthenticatedSyncPairingOffer
}

export interface AuthenticatedPairingResponseState {
  responseState: SyncPairingResponseState
  response: AuthenticatedSyncPairingResponse
  peerIdentity: AuthenticatedPairingPeerIdentity
  createdAt: number
  expiresAt: number
}

export interface AuthenticatedPairingConfirmationState {
  confirmationState: SyncPairingConfirmationState
  confirmation: AuthenticatedSyncPairingConfirmation
  peerIdentity: AuthenticatedPairingPeerIdentity
  createdAt: number
  expiresAt: number
}

export interface AuthenticatedPairingCompletion {
  sessionKey: Buffer
  peerIdentity: AuthenticatedPairingPeerIdentity
}

function offerTranscript(offer: SyncPairingOffer): Buffer {
  return Buffer.from(JSON.stringify([
    'BMC-SYNC-PAIRING-OFFER',
    offer.version,
    offer.offerId,
    offer.receiverDeviceId,
    offer.receiverPublicKey,
    offer.receiverNonce,
    offer.createdAt,
    offer.expiresAt
  ]), 'utf8')
}

function peerIdentity(proof: PairingIdentityProof): AuthenticatedPairingPeerIdentity {
  return {
    deviceId: proof.deviceId,
    publicKeyDerBase64: proof.publicKeyDerBase64,
    keyFingerprint: proof.keyFingerprint,
    pendingApprovalRequired: true
  }
}

function clearState(state: { sessionKey: Buffer; proofKey: Buffer; consumed: boolean }): void {
  state.consumed = true
  state.sessionKey.fill(0)
  state.proofKey.fill(0)
}

/** Creates an ephemeral offer and signs its complete public transcript with the receiver's long-term device key. */
export async function createAuthenticatedSyncPairingOffer(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  receiverDeviceId: string,
  now = Date.now(),
  lifetimeMs = 3 * 60 * 1000,
  platform: NodeJS.Platform = process.platform
): Promise<{ offer: AuthenticatedSyncPairingOffer; pairingCode: string; state: AuthenticatedPairingOfferState }> {
  const created = createSyncPairingOffer(receiverDeviceId, now, lifetimeMs)
  try {
    const transcript = offerTranscript(created.offer)
    try {
      const identityProof = await createPairingIdentityProof(
        db, safeStorage, storageDirectory, 'offer', transcript, platform
      )
      if (identityProof.deviceId !== receiverDeviceId) {
        throw new Error('Local signing identity does not match the pairing receiver device.')
      }
      return {
        offer: { offer: created.offer, identityProof },
        pairingCode: created.pairingCode,
        state: {
          offerState: created.state,
          offer: { offer: created.offer, identityProof }
        }
      }
    } finally {
      transcript.fill(0)
    }
  } catch (error) {
    created.state.pairingCode.fill(0)
    created.state.consumed = true
    throw error
  }
}

/** Verifies the receiver's proof-of-possession, then signs the full X25519 transcript in the response. */
export async function createAuthenticatedSyncPairingResponse(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  offer: AuthenticatedSyncPairingOffer,
  pairingCode: string,
  sourceDeviceId: string,
  now = Date.now(),
  platform: NodeJS.Platform = process.platform
): Promise<{ response: AuthenticatedSyncPairingResponse; state: AuthenticatedPairingResponseState }> {
  const transcript = offerTranscript(offer.offer)
  try {
    if (!verifyPairingIdentityProof(
      offer.identityProof, 'offer', transcript, offer.offer.receiverDeviceId
    )) throw new Error('Pairing offer device identity proof is invalid.')
  } finally {
    transcript.fill(0)
  }

  const created = createSyncPairingResponse(offer.offer, pairingCode, sourceDeviceId, now)
  const transcriptBytes = Buffer.from(created.state.transcript, 'utf8')
  try {
    const identityProof = await createPairingIdentityProof(
      db, safeStorage, storageDirectory, 'response', transcriptBytes, platform
    )
    if (identityProof.deviceId !== sourceDeviceId) {
      created.state.sessionKey.fill(0)
      created.state.proofKey.fill(0)
      created.state.consumed = true
      throw new Error('Local signing identity does not match the pairing source device.')
    }
    return {
      response: { response: created.response, identityProof },
      state: {
        responseState: created.state,
        response: { response: created.response, identityProof },
        peerIdentity: peerIdentity(offer.identityProof),
        createdAt: offer.offer.createdAt,
        expiresAt: offer.offer.expiresAt
      }
    }
  } catch (error) {
    created.state.sessionKey.fill(0)
    created.state.proofKey.fill(0)
    created.state.consumed = true
    throw error
  } finally {
    transcriptBytes.fill(0)
  }
}

/** Authenticates the source's long-term identity and HMAC proof before producing a signed confirmation. */
export async function acceptAuthenticatedSyncPairingResponse(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  offerState: AuthenticatedPairingOfferState,
  response: AuthenticatedSyncPairingResponse,
  now = Date.now(),
  platform: NodeJS.Platform = process.platform
): Promise<{ confirmation: AuthenticatedSyncPairingConfirmation; state: AuthenticatedPairingConfirmationState }> {
  const created = acceptSyncPairingResponse(
    offerState.offerState, response.response, now
  )
  const transcript = Buffer.from(created.state.transcript, 'utf8')
  try {
    if (!verifyPairingIdentityProof(
      response.identityProof, 'response', transcript, response.response.sourceDeviceId
    )) throw new Error('Pairing response device identity proof is invalid.')
    const identityProof = await createPairingIdentityProof(
      db, safeStorage, storageDirectory, 'confirmation', transcript, platform
    )
    if (identityProof.deviceId !== offerState.offer.offer.receiverDeviceId) {
      throw new Error('Local signing identity does not match the pairing receiver device.')
    }
    const confirmation = {
      confirmation: created.confirmation,
      identityProof
    }
    return {
      confirmation,
      state: {
        confirmationState: created.state,
        confirmation,
        peerIdentity: peerIdentity(response.identityProof),
        createdAt: offerState.offer.offer.createdAt,
        expiresAt: offerState.offer.offer.expiresAt
      }
    }
  } catch (error) {
    clearState(created.state)
    throw error
  } finally {
    transcript.fill(0)
  }
}

/** Verifies the receiver's signed confirmation, then returns a signed final acknowledgement. */
export async function verifyAuthenticatedSyncPairingConfirmation(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  responseState: AuthenticatedPairingResponseState,
  confirmation: AuthenticatedSyncPairingConfirmation,
  now = Date.now(),
  platform: NodeJS.Platform = process.platform
): Promise<{ acknowledgement: AuthenticatedSyncPairingAcknowledgement; sessionKey: Buffer }> {
  if (!Number.isSafeInteger(now) || now < responseState.createdAt - 30_000 || now > responseState.expiresAt) {
    clearState(responseState.responseState)
    throw new Error('Pairing offer has expired.')
  }
  const transcript = Buffer.from(responseState.responseState.transcript, 'utf8')
  try {
    if (!verifyPairingIdentityProof(
      confirmation.identityProof, 'confirmation', transcript,
      responseState.peerIdentity.deviceId
    )) throw new Error('Pairing confirmation device identity proof is invalid.')
    const completed = verifySyncPairingConfirmation(
      responseState.responseState, confirmation.confirmation
    )
    try {
      const identityProof = await createPairingIdentityProof(
        db, safeStorage, storageDirectory, 'acknowledgement', transcript, platform
      )
      if (identityProof.deviceId !== responseState.response.response.sourceDeviceId) {
        completed.sessionKey.fill(0)
        throw new Error('Local signing identity does not match the pairing source device.')
      }
      return {
        acknowledgement: {
          acknowledgement: completed.acknowledgement,
          identityProof
        },
        sessionKey: completed.sessionKey
      }
    } catch (error) {
      completed.sessionKey.fill(0)
      throw error
    }
  } finally {
    transcript.fill(0)
  }
}

/** Receiver verifies the source's signed acknowledgement before releasing its session key. */
export function completeAuthenticatedSyncPairing(
  confirmationState: AuthenticatedPairingConfirmationState,
  acknowledgement: AuthenticatedSyncPairingAcknowledgement,
  now = Date.now()
): AuthenticatedPairingCompletion {
  if (!Number.isSafeInteger(now) || now < confirmationState.createdAt - 30_000 || now > confirmationState.expiresAt) {
    clearState(confirmationState.confirmationState)
    throw new Error('Pairing offer has expired.')
  }
  const transcript = Buffer.from(confirmationState.confirmationState.transcript, 'utf8')
  try {
    if (!verifyPairingIdentityProof(
      acknowledgement.identityProof, 'acknowledgement', transcript,
      confirmationState.peerIdentity.deviceId
    )) {
      clearState(confirmationState.confirmationState)
      throw new Error('Pairing acknowledgement device identity proof is invalid.')
    }
    return {
      sessionKey: completeSyncPairing(
        confirmationState.confirmationState, acknowledgement.acknowledgement
      ),
      peerIdentity: confirmationState.peerIdentity
    }
  } finally {
    transcript.fill(0)
  }
}
