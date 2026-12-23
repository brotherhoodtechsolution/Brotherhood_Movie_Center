import {
  createHash,
  createHmac,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
  type KeyObject
} from 'node:crypto'

const PAIRING_VERSION = 1
const PAIRING_CODE_BYTES = 32
const NONCE_BYTES = 32
const MAX_OFFER_LIFETIME_MS = 5 * 60 * 1000
const CLOCK_SKEW_MS = 30 * 1000
const KEY_BYTES = 32
const PROOF_BYTES = 32
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface SyncPairingOffer {
  version: typeof PAIRING_VERSION
  offerId: string
  receiverDeviceId: string
  receiverPublicKey: string
  receiverNonce: string
  createdAt: number
  expiresAt: number
}

export interface SyncPairingResponse {
  version: typeof PAIRING_VERSION
  offerId: string
  sourceDeviceId: string
  sourcePublicKey: string
  sourceNonce: string
  proof: string
}

export interface SyncPairingConfirmation {
  offerId: string
  proof: string
}

export interface SyncPairingAcknowledgement {
  offerId: string
  proof: string
}

export interface SyncPairingOfferState {
  offer: SyncPairingOffer
  pairingCode: Buffer
  privateKey: KeyObject
  consumed: boolean
}

export interface SyncPairingResponseState {
  offerId: string
  transcript: string
  sessionKey: Buffer
  proofKey: Buffer
  consumed: boolean
}

export interface SyncPairingConfirmationState {
  offerId: string
  transcript: string
  sessionKey: Buffer
  proofKey: Buffer
  consumed: boolean
}

function encode(value: Uint8Array): string {
  return Buffer.from(value).toString('base64url')
}

function decode(value: unknown, length: number | null, label: string): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Pairing ' + label + ' is invalid.')
  }
  const bytes = Buffer.from(value, 'base64url')
  if (bytes.toString('base64url') !== value || (length !== null && bytes.length !== length)) {
    throw new Error('Pairing ' + label + ' is invalid.')
  }
  return bytes
}

function decodePairingCode(value: string): Buffer {
  return decode(value, PAIRING_CODE_BYTES, 'code')
}

function publicKeyFromEncoded(value: string): KeyObject {
  let key: KeyObject
  try {
    key = createPublicKey({ key: decode(value, null, 'public key'), format: 'der', type: 'spki' })
  } catch {
    throw new Error('Pairing public key is invalid.')
  }
  if (key.asymmetricKeyType !== 'x25519') throw new Error('Pairing public key must use X25519.')
  return key
}

function validateOffer(offer: SyncPairingOffer, now: number): void {
  if (!offer || offer.version !== PAIRING_VERSION ||
      !UUID_PATTERN.test(offer.offerId) ||
      !UUID_PATTERN.test(offer.receiverDeviceId) ||
      !Number.isSafeInteger(offer.createdAt) ||
      !Number.isSafeInteger(offer.expiresAt) ||
      offer.expiresAt <= offer.createdAt ||
      offer.expiresAt - offer.createdAt > MAX_OFFER_LIFETIME_MS ||
      now < offer.createdAt - CLOCK_SKEW_MS ||
      now > offer.expiresAt) {
    throw new Error('Pairing offer is invalid or has expired.')
  }
  decode(offer.receiverNonce, NONCE_BYTES, 'receiver nonce')
  publicKeyFromEncoded(offer.receiverPublicKey)
}

function validateDeviceId(deviceId: string): void {
  if (typeof deviceId !== 'string' || !UUID_PATTERN.test(deviceId)) {
    throw new Error('Pairing device identity is invalid.')
  }
}

function transcriptFor(offer: SyncPairingOffer, response: Omit<SyncPairingResponse, 'proof'>): string {
  return JSON.stringify([
    'BMC-SYNC-PAIRING',
    PAIRING_VERSION,
    offer.offerId,
    offer.receiverDeviceId,
    offer.receiverPublicKey,
    offer.receiverNonce,
    offer.createdAt,
    offer.expiresAt,
    response.sourceDeviceId,
    response.sourcePublicKey,
    response.sourceNonce
  ])
}

function deriveKeys(sharedSecret: Buffer, pairingCode: Buffer, transcript: string): { sessionKey: Buffer; proofKey: Buffer } {
  const transcriptHash = createHash('sha256').update(transcript, 'utf8').digest()
  const material = Buffer.from(hkdfSync(
    'sha256',
    sharedSecret,
    pairingCode,
    Buffer.concat([Buffer.from('BMC-SYNC-PAIRING-V1:'), transcriptHash]),
    KEY_BYTES + PROOF_BYTES
  ))
  const result = {
    sessionKey: Buffer.from(material.subarray(0, KEY_BYTES)),
    proofKey: Buffer.from(material.subarray(KEY_BYTES))
  }
  material.fill(0)
  transcriptHash.fill(0)
  return result
}

function proof(key: Buffer, label: string, transcript: string): Buffer {
  return createHmac('sha256', key).update(label, 'utf8').update(transcript, 'utf8').digest()
}

function encodedProof(key: Buffer, label: string, transcript: string): string {
  const value = proof(key, label, transcript)
  try {
    return encode(value)
  } finally {
    value.fill(0)
  }
}

function verifyProof(key: Buffer, label: string, transcript: string, encodedProof: string): void {
  const supplied = decode(encodedProof, PROOF_BYTES, 'proof')
  const expected = proof(key, label, transcript)
  const valid = timingSafeEqual(expected, supplied)
  expected.fill(0)
  supplied.fill(0)
  if (!valid) throw new Error('Device pairing authentication failed.')
}

/** Creates a three-minute, one-time pairing offer and a separate 256-bit QR secret. */
export function createSyncPairingOffer(
  receiverDeviceId: string,
  now = Date.now(),
  lifetimeMs = 3 * 60 * 1000
): { offer: SyncPairingOffer; pairingCode: string; state: SyncPairingOfferState } {
  validateDeviceId(receiverDeviceId)
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(lifetimeMs) ||
      lifetimeMs < 30 * 1000 || lifetimeMs > MAX_OFFER_LIFETIME_MS) {
    throw new Error('Pairing offer lifetime is invalid.')
  }
  const pair = generateKeyPairSync('x25519')
  const pairingCode = randomBytes(PAIRING_CODE_BYTES)
  const offer: SyncPairingOffer = {
    version: PAIRING_VERSION,
    offerId: randomUUID(),
    receiverDeviceId,
    receiverPublicKey: encode(pair.publicKey.export({ format: 'der', type: 'spki' })),
    receiverNonce: encode(randomBytes(NONCE_BYTES)),
    createdAt: now,
    expiresAt: now + lifetimeMs
  }
  return {
    offer,
    pairingCode: encode(pairingCode),
    state: { offer, pairingCode, privateKey: pair.privateKey, consumed: false }
  }
}

/** Builds the source device's authenticated response. The QR code secret is never sent in this response. */
export function createSyncPairingResponse(
  offer: SyncPairingOffer,
  pairingCodeText: string,
  sourceDeviceId: string,
  now = Date.now()
): { response: SyncPairingResponse; state: SyncPairingResponseState } {
  validateOffer(offer, now)
  validateDeviceId(sourceDeviceId)
  if (sourceDeviceId === offer.receiverDeviceId) throw new Error('A device cannot pair with itself.')
  const pairingCode = decodePairingCode(pairingCodeText)
  const pair = generateKeyPairSync('x25519')
  const sourcePublicKey = encode(pair.publicKey.export({ format: 'der', type: 'spki' }))
  const sourceNonce = encode(randomBytes(NONCE_BYTES))
  const unsignedResponse = {
    version: PAIRING_VERSION as typeof PAIRING_VERSION,
    offerId: offer.offerId,
    sourceDeviceId,
    sourcePublicKey,
    sourceNonce
  }
  const transcript = transcriptFor(offer, unsignedResponse)
  const receiverPublicKey = publicKeyFromEncoded(offer.receiverPublicKey)
  const sharedSecret = diffieHellman({ privateKey: pair.privateKey, publicKey: receiverPublicKey })
  try {
    const keys = deriveKeys(sharedSecret, pairingCode, transcript)
    const response: SyncPairingResponse = {
      ...unsignedResponse,
      proof: encodedProof(keys.proofKey, 'source-proof:', transcript)
    }
    return {
      response,
      state: { offerId: offer.offerId, transcript, ...keys, consumed: false }
    }
  } finally {
    sharedSecret.fill(0)
    pairingCode.fill(0)
  }
}

/** Verifies the source device and creates the receiver's authenticated confirmation. */
export function acceptSyncPairingResponse(
  offerState: SyncPairingOfferState,
  response: SyncPairingResponse,
  now = Date.now()
): { confirmation: SyncPairingConfirmation; state: SyncPairingConfirmationState } {
  if (!offerState || offerState.consumed) throw new Error('Pairing offer has already been used.')
  offerState.consumed = true
  const pairingCode = offerState.pairingCode
  offerState.pairingCode = Buffer.alloc(0)
  try {
    const offer = offerState.offer
    validateOffer(offer, now)
    if (!response || response.version !== PAIRING_VERSION ||
        response.offerId !== offer.offerId || !UUID_PATTERN.test(response.sourceDeviceId) ||
        response.sourceDeviceId === offer.receiverDeviceId) {
      throw new Error('Pairing response does not match this offer.')
    }
    decode(response.sourceNonce, NONCE_BYTES, 'source nonce')
    const sourcePublicKey = publicKeyFromEncoded(response.sourcePublicKey)
    const unsignedResponse = {
      version: response.version,
      offerId: response.offerId,
      sourceDeviceId: response.sourceDeviceId,
      sourcePublicKey: response.sourcePublicKey,
      sourceNonce: response.sourceNonce
    }
    const transcript = transcriptFor(offer, unsignedResponse)
    const sharedSecret = diffieHellman({ privateKey: offerState.privateKey, publicKey: sourcePublicKey })
    try {
      const keys = deriveKeys(sharedSecret, pairingCode, transcript)
      try {
        verifyProof(keys.proofKey, 'source-proof:', transcript, response.proof)
        const confirmation = {
          offerId: offer.offerId,
          proof: encodedProof(keys.proofKey, 'receiver-proof:', transcript)
        }
        return {
          confirmation,
          state: { offerId: offer.offerId, transcript, ...keys, consumed: false }
        }
      } catch (error) {
        keys.sessionKey.fill(0)
        keys.proofKey.fill(0)
        throw error
      }
    } finally {
      sharedSecret.fill(0)
    }
  } finally {
    pairingCode.fill(0)
  }
}

/** Source verifies the receiver and returns a final acknowledgement plus the shared session key. */
export function verifySyncPairingConfirmation(
  responseState: SyncPairingResponseState,
  confirmation: SyncPairingConfirmation
): { acknowledgement: SyncPairingAcknowledgement; sessionKey: Buffer } {
  if (!responseState || responseState.consumed) throw new Error('Pairing response has already been used.')
  responseState.consumed = true
  try {
    if (!confirmation || confirmation.offerId !== responseState.offerId) {
      throw new Error('Pairing confirmation does not match this response.')
    }
    verifyProof(responseState.proofKey, 'receiver-proof:', responseState.transcript, confirmation.proof)
    return {
      acknowledgement: {
        offerId: responseState.offerId,
        proof: encodedProof(responseState.proofKey, 'source-ack:', responseState.transcript)
      },
      sessionKey: Buffer.from(responseState.sessionKey)
    }
  } finally {
    responseState.sessionKey.fill(0)
    responseState.proofKey.fill(0)
  }
}

/** Receiver completes the handshake only after the source acknowledges its confirmation. */
export function completeSyncPairing(
  confirmationState: SyncPairingConfirmationState,
  acknowledgement: SyncPairingAcknowledgement
): Buffer {
  if (!confirmationState || confirmationState.consumed) throw new Error('Pairing confirmation has already been used.')
  confirmationState.consumed = true
  try {
    if (!acknowledgement || acknowledgement.offerId !== confirmationState.offerId) {
      throw new Error('Pairing acknowledgement does not match this confirmation.')
    }
    verifyProof(confirmationState.proofKey, 'source-ack:', confirmationState.transcript, acknowledgement.proof)
    return Buffer.from(confirmationState.sessionKey)
  } finally {
    confirmationState.sessionKey.fill(0)
    confirmationState.proofKey.fill(0)
  }
}
