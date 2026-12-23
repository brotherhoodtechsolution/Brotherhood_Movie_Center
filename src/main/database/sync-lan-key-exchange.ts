import {
  createHash,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  createPublicKey,
  type KeyObject
} from 'node:crypto'

const PROTOCOL_VERSION = 1 as const
const EXCHANGE_LIFETIME_MS = 3 * 60 * 1000
const MAX_CLOCK_SKEW_MS = 30 * 1000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/
const CONTEXT = 'BMC-LAN-KEY-EXCHANGE-V1:'
const KDF_INFO = Buffer.from('BMC-LAN-PAIRWISE-TRANSPORT-MASTER-V1', 'utf8')

export interface LanKeyExchangeIdentity {
  deviceId: string
  credentialId: string
  keyFingerprint: string
}

export interface LanKeyExchangeOffer {
  version: 1
  exchangeId: string
  createdAt: number
  expiresAt: number
  initiator: LanKeyExchangeIdentity
  ephemeralPublicKey: string
  nonce: string
  signature: string
}

export interface LanKeyExchangeResponse {
  version: 1
  exchangeId: string
  createdAt: number
  responder: LanKeyExchangeIdentity
  ephemeralPublicKey: string
  nonce: string
  offerDigest: string
  signature: string
}

export interface LanKeyExchangeConfirmation {
  version: 1
  exchangeId: string
  transcriptDigest: string
  initiatorDeviceId: string
  responderDeviceId: string
  signature: string
}

export interface LanKeyExchangeAcknowledgement {
  version: 1
  exchangeId: string
  transcriptDigest: string
  responderDeviceId: string
  initiatorDeviceId: string
  signature: string
}

export type LanKeyExchangeSign = (message: Uint8Array) => Promise<string>
export type LanKeyExchangeVerify = (
  deviceId: string,
  credentialId: string,
  fingerprint: string,
  message: Uint8Array,
  signature: string
) => boolean

export interface LanKeyExchangeOfferState {
  offer: LanKeyExchangeOffer
  privateKey: KeyObject
  consumed: boolean
}

export interface LanKeyExchangeResponseState {
  offer: LanKeyExchangeOffer
  response: LanKeyExchangeResponse
  privateKey: KeyObject
  peer: LanKeyExchangeIdentity
  consumed: boolean
}

export interface LanKeyExchangeConfirmationState {
  offer: LanKeyExchangeOffer
  response: LanKeyExchangeResponse
  confirmation: LanKeyExchangeConfirmation
  privateKey: KeyObject
  sharedSecret: Buffer
  peer: LanKeyExchangeIdentity
  consumed: boolean
}

function assertExactKeys(value: unknown, keys: string[], label: string): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) {
    throw new Error(label + ' has an invalid message shape.')
  }
}

function assertIdentity(value: unknown, label: string): asserts value is LanKeyExchangeIdentity {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(label + ' identity is invalid.')
  }
  const identity = value as Record<string, unknown>
  if (Object.keys(identity).sort().join(',') !== 'credentialId,deviceId,keyFingerprint' ||
      typeof identity.deviceId !== 'string' || !UUID_PATTERN.test(identity.deviceId) ||
      typeof identity.credentialId !== 'string' || !UUID_PATTERN.test(identity.credentialId) ||
      typeof identity.keyFingerprint !== 'string' || !FINGERPRINT_PATTERN.test(identity.keyFingerprint)) {
    throw new Error(label + ' identity is invalid.')
  }
}

function assertEncoded(value: unknown, length: number, label: string): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error(label + ' encoding is invalid.')
  }
  const decoded = Buffer.from(value, 'base64url')
  if (decoded.length !== length || decoded.toString('base64url') !== value) {
    decoded.fill(0)
    throw new Error(label + ' encoding is invalid.')
  }
  return decoded
}

function publicKeyFromBase64(value: string): KeyObject {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('Ephemeral public key encoding is invalid.')
  }
  const encoded = Buffer.from(value, 'base64url')
  if (encoded.toString('base64url') !== value ||
      (encoded.length !== 32 && encoded.length !== 44)) {
    encoded.fill(0)
    throw new Error('Ephemeral public key encoding is invalid.')
  }
  const der = encoded.length === 32
    ? Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), encoded])
    : Buffer.from(encoded)
  encoded.fill(0)
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'x25519') throw new Error('wrong key type')
    return key
  } catch {
    throw new Error('Ephemeral public key is invalid.')
  } finally {
    der.fill(0)
  }
}

function assertLocalIdentity(identity: LanKeyExchangeIdentity): void {
  assertIdentity(identity, 'Local')
}

function offerUnsigned(offer: Omit<LanKeyExchangeOffer, 'signature'>): string {
  return JSON.stringify({
    context: CONTEXT,
    version: offer.version,
    exchangeId: offer.exchangeId,
    createdAt: offer.createdAt,
    expiresAt: offer.expiresAt,
    initiator: offer.initiator,
    ephemeralPublicKey: offer.ephemeralPublicKey,
    nonce: offer.nonce
  })
}

function responseUnsigned(response: Omit<LanKeyExchangeResponse, 'signature'>): string {
  return JSON.stringify({
    context: CONTEXT,
    version: response.version,
    exchangeId: response.exchangeId,
    createdAt: response.createdAt,
    responder: response.responder,
    ephemeralPublicKey: response.ephemeralPublicKey,
    nonce: response.nonce,
    offerDigest: response.offerDigest
  })
}

function transcriptDigest(offer: LanKeyExchangeOffer, response: LanKeyExchangeResponse): Buffer {
  return createHash('sha256').update(offerUnsigned(offer)).update('\n').update(responseUnsigned(response)).digest()
}

function validateOffer(offer: LanKeyExchangeOffer, now: number): void {
  assertExactKeys(offer, [
    'version', 'exchangeId', 'createdAt', 'expiresAt', 'initiator',
    'ephemeralPublicKey', 'nonce', 'signature'
  ], 'LAN key exchange offer')
  if (!offer || typeof offer !== 'object' || offer.version !== PROTOCOL_VERSION ||
      !UUID_PATTERN.test(offer.exchangeId) || !Number.isSafeInteger(offer.createdAt) ||
      !Number.isSafeInteger(offer.expiresAt) || offer.expiresAt <= offer.createdAt ||
      offer.expiresAt - offer.createdAt > EXCHANGE_LIFETIME_MS ||
      now < offer.createdAt - MAX_CLOCK_SKEW_MS || now > offer.expiresAt) {
    throw new Error('LAN key exchange offer is invalid or expired.')
  }
  assertIdentity(offer.initiator, 'Initiator')
  publicKeyFromBase64(offer.ephemeralPublicKey)
  const nonce = assertEncoded(offer.nonce, 32, 'Offer nonce')
  nonce.fill(0)
  if (typeof offer.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(offer.signature)) {
    throw new Error('LAN key exchange offer signature is invalid.')
  }
}

function validateResponse(response: LanKeyExchangeResponse, offer: LanKeyExchangeOffer, now: number): void {
  assertExactKeys(response, [
    'version', 'exchangeId', 'createdAt', 'responder',
    'ephemeralPublicKey', 'nonce', 'offerDigest', 'signature'
  ], 'LAN key exchange response')
  if (!response || typeof response !== 'object' || response.version !== PROTOCOL_VERSION ||
      response.exchangeId !== offer.exchangeId || !Number.isSafeInteger(response.createdAt) ||
      response.createdAt < offer.createdAt - MAX_CLOCK_SKEW_MS ||
      response.createdAt > now + MAX_CLOCK_SKEW_MS ||
      response.createdAt > offer.expiresAt || now > offer.expiresAt) {
    throw new Error('LAN key exchange response is invalid or expired.')
  }
  assertIdentity(response.responder, 'Responder')
  if (response.responder.deviceId === offer.initiator.deviceId) {
    throw new Error('A device cannot establish a LAN transport key with itself.')
  }
  publicKeyFromBase64(response.ephemeralPublicKey)
  const nonce = assertEncoded(response.nonce, 32, 'Response nonce')
  nonce.fill(0)
  const digest = createHash('sha256').update(offerUnsigned(offer)).digest('hex')
  if (response.offerDigest !== digest ||
      typeof response.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(response.signature)) {
    throw new Error('LAN key exchange response does not match the signed offer.')
  }
}

function deriveSharedSecret(
  privateKey: KeyObject,
  remotePublicKeyBase64: string,
  offer: LanKeyExchangeOffer,
  response: LanKeyExchangeResponse
): Buffer {
  const remote = publicKeyFromBase64(remotePublicKeyBase64)
  const shared = diffieHellman({ privateKey, publicKey: remote })
  const digest = transcriptDigest(offer, response)
  try {
    return Buffer.from(hkdfSync('sha256', shared, digest, KDF_INFO, 32))
  } finally {
    shared.fill(0)
    digest.fill(0)
  }
}

function confirmationUnsigned(
  exchangeId: string,
  digest: string,
  initiatorDeviceId: string,
  responderDeviceId: string
): Buffer {
  return Buffer.from(JSON.stringify({
    context: CONTEXT + 'CONFIRM',
    version: PROTOCOL_VERSION,
    exchangeId,
    transcriptDigest: digest,
    initiatorDeviceId,
    responderDeviceId
  }), 'utf8')
}

function acknowledgementUnsigned(
  exchangeId: string,
  digest: string,
  responderDeviceId: string,
  initiatorDeviceId: string
): Buffer {
  return Buffer.from(JSON.stringify({
    context: CONTEXT + 'ACK',
    version: PROTOCOL_VERSION,
    exchangeId,
    transcriptDigest: digest,
    responderDeviceId,
    initiatorDeviceId
  }), 'utf8')
}

function digestHex(offer: LanKeyExchangeOffer, response: LanKeyExchangeResponse): string {
  return transcriptDigest(offer, response).toString('hex')
}

/** Initiator creates a short-lived X25519 offer signed by its approved Ed25519 identity. */
export async function createLanKeyExchangeOffer(
  localIdentity: LanKeyExchangeIdentity,
  sign: LanKeyExchangeSign,
  now = Date.now()
): Promise<{ offer: LanKeyExchangeOffer; state: LanKeyExchangeOfferState }> {
  assertLocalIdentity(localIdentity)
  if (!Number.isSafeInteger(now)) throw new Error('LAN key exchange clock value is invalid.')
  const pair = generateKeyPairSync('x25519')
  const unsigned = {
    version: PROTOCOL_VERSION,
    exchangeId: randomUUID(),
    createdAt: now,
    expiresAt: now + EXCHANGE_LIFETIME_MS,
    initiator: { ...localIdentity },
    ephemeralPublicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    nonce: randomBytes(32).toString('base64url')
  }
  const signature = await sign(Buffer.from(offerUnsigned(unsigned), 'utf8'))
  const offer = { ...unsigned, signature }
  return { offer, state: { offer, privateKey: pair.privateKey, consumed: false } }
}

/** Responder verifies the approved initiator, signs its ephemeral contribution, and retains state in memory. */
export async function createLanKeyExchangeResponse(
  offer: LanKeyExchangeOffer,
  localIdentity: LanKeyExchangeIdentity,
  verify: LanKeyExchangeVerify,
  sign: LanKeyExchangeSign,
  now = Date.now()
): Promise<{ response: LanKeyExchangeResponse; state: LanKeyExchangeResponseState }> {
  assertLocalIdentity(localIdentity)
  validateOffer(offer, now)
  if (offer.initiator.deviceId === localIdentity.deviceId) {
    throw new Error('A device cannot establish a LAN transport key with itself.')
  }
  if (!verify(
    offer.initiator.deviceId, offer.initiator.credentialId, offer.initiator.keyFingerprint,
    Buffer.from(offerUnsigned(offer), 'utf8'), offer.signature
  )) throw new Error('LAN key exchange offer is not signed by the approved peer credential.')
  const pair = generateKeyPairSync('x25519')
  const unsigned = {
    version: PROTOCOL_VERSION,
    exchangeId: offer.exchangeId,
    createdAt: now,
    responder: { ...localIdentity },
    ephemeralPublicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    nonce: randomBytes(32).toString('base64url'),
    offerDigest: createHash('sha256').update(offerUnsigned(offer)).digest('hex')
  }
  const response = { ...unsigned, signature: await sign(Buffer.from(responseUnsigned(unsigned), 'utf8')) }
  return {
    response,
    state: { offer, response, privateKey: pair.privateKey, peer: { ...offer.initiator }, consumed: false }
  }
}

/** Initiator validates the response and creates a signed confirmation; its derived secret remains in memory. */
export async function acceptLanKeyExchangeResponse(
  state: LanKeyExchangeOfferState,
  response: LanKeyExchangeResponse,
  verify: LanKeyExchangeVerify,
  sign: LanKeyExchangeSign,
  now = Date.now()
): Promise<{ confirmation: LanKeyExchangeConfirmation; state: LanKeyExchangeConfirmationState }> {
  if (state.consumed) throw new Error('LAN key exchange offer was already consumed.')
  validateOffer(state.offer, now)
  validateResponse(response, state.offer, now)
  if (!verify(
    response.responder.deviceId, response.responder.credentialId, response.responder.keyFingerprint,
    Buffer.from(responseUnsigned(response), 'utf8'), response.signature
  )) {
    state.consumed = true
    throw new Error('LAN key exchange response is not signed by the approved peer credential.')
  }
  const digest = digestHex(state.offer, response)
  const sharedSecret = deriveSharedSecret(
    state.privateKey, response.ephemeralPublicKey, state.offer, response
  )
  const unsigned = {
    version: PROTOCOL_VERSION,
    exchangeId: state.offer.exchangeId,
    transcriptDigest: digest,
    initiatorDeviceId: state.offer.initiator.deviceId,
    responderDeviceId: response.responder.deviceId
  }
  let confirmation: LanKeyExchangeConfirmation
  try {
    confirmation = {
      ...unsigned,
      signature: await sign(confirmationUnsigned(
        unsigned.exchangeId, unsigned.transcriptDigest,
        unsigned.initiatorDeviceId, unsigned.responderDeviceId
      ))
    }
  } catch (error) {
    sharedSecret.fill(0)
    state.consumed = true
    throw error
  }
  state.consumed = true
  return {
    confirmation,
    state: {
      offer: state.offer, response, confirmation, privateKey: state.privateKey,
      sharedSecret, peer: { ...response.responder }, consumed: false
    }
  }
}

/** Responder verifies the initiator confirmation, derives the same secret and signs the final acknowledgement. */
export async function completeLanKeyExchangeResponse(
  state: LanKeyExchangeResponseState,
  confirmation: LanKeyExchangeConfirmation,
  verify: LanKeyExchangeVerify,
  sign: LanKeyExchangeSign,
  now = Date.now()
): Promise<{ acknowledgement: LanKeyExchangeAcknowledgement; sharedSecret: Buffer }> {
  if (state.consumed) throw new Error('LAN key exchange response was already consumed.')
  validateOffer(state.offer, now)
  validateResponse(state.response, state.offer, now)
  const digest = digestHex(state.offer, state.response)
  assertExactKeys(confirmation, [
    'version', 'exchangeId', 'transcriptDigest', 'initiatorDeviceId',
    'responderDeviceId', 'signature'
  ], 'LAN key exchange confirmation')
  if (!confirmation || confirmation.version !== PROTOCOL_VERSION ||
      confirmation.exchangeId !== state.offer.exchangeId ||
      confirmation.transcriptDigest !== digest ||
      confirmation.initiatorDeviceId !== state.peer.deviceId ||
      confirmation.responderDeviceId !== state.response.responder.deviceId ||
      typeof confirmation.signature !== 'string') {
    state.consumed = true
    throw new Error('LAN key exchange confirmation does not match the authenticated transcript.')
  }
  const payload = confirmationUnsigned(
    confirmation.exchangeId, confirmation.transcriptDigest,
    confirmation.initiatorDeviceId, confirmation.responderDeviceId
  )
  if (!verify(
    state.peer.deviceId, state.peer.credentialId, state.peer.keyFingerprint,
    payload, confirmation.signature
  )) {
    state.consumed = true
    throw new Error('LAN key exchange confirmation signature is invalid.')
  }
  const sharedSecret = deriveSharedSecret(
    state.privateKey, state.offer.initiator.ephemeralPublicKey, state.offer, state.response
  )
  const ackUnsigned = {
    version: PROTOCOL_VERSION,
    exchangeId: state.offer.exchangeId,
    transcriptDigest: digest,
    responderDeviceId: state.response.responder.deviceId,
    initiatorDeviceId: state.peer.deviceId
  }
  let acknowledgement: LanKeyExchangeAcknowledgement
  try {
    acknowledgement = {
      ...ackUnsigned,
      signature: await sign(acknowledgementUnsigned(
        ackUnsigned.exchangeId, ackUnsigned.transcriptDigest,
        ackUnsigned.responderDeviceId, ackUnsigned.initiatorDeviceId
      ))
    }
  } catch (error) {
    sharedSecret.fill(0)
    state.consumed = true
    throw error
  }
  state.consumed = true
  return { acknowledgement, sharedSecret }
}

/** Initiator verifies the responder acknowledgement before releasing its derived secret to main-process storage. */
export function verifyLanKeyExchangeAcknowledgement(
  state: LanKeyExchangeConfirmationState,
  acknowledgement: LanKeyExchangeAcknowledgement,
  verify: LanKeyExchangeVerify,
  now = Date.now()
): Buffer {
  if (state.consumed) throw new Error('LAN key exchange confirmation was already consumed.')
  validateOffer(state.offer, now)
  validateResponse(state.response, state.offer, now)
  const digest = digestHex(state.offer, state.response)
  assertExactKeys(acknowledgement, [
    'version', 'exchangeId', 'transcriptDigest', 'responderDeviceId',
    'initiatorDeviceId', 'signature'
  ], 'LAN key exchange acknowledgement')
  if (!acknowledgement || acknowledgement.version !== PROTOCOL_VERSION ||
      acknowledgement.exchangeId !== state.offer.exchangeId ||
      acknowledgement.transcriptDigest !== digest ||
      acknowledgement.responderDeviceId !== state.peer.deviceId ||
      acknowledgement.initiatorDeviceId !== state.offer.initiator.deviceId ||
      typeof acknowledgement.signature !== 'string') {
    state.sharedSecret.fill(0)
    state.consumed = true
    throw new Error('LAN key exchange acknowledgement does not match the authenticated transcript.')
  }
  const payload = acknowledgementUnsigned(
    acknowledgement.exchangeId, acknowledgement.transcriptDigest,
    acknowledgement.responderDeviceId, acknowledgement.initiatorDeviceId
  )
  if (!verify(
    state.peer.deviceId, state.peer.credentialId, state.peer.keyFingerprint,
    payload, acknowledgement.signature
  )) {
    state.sharedSecret.fill(0)
    state.consumed = true
    throw new Error('LAN key exchange acknowledgement signature is invalid.')
  }
  const releasedSecret = Buffer.from(state.sharedSecret)
  state.sharedSecret.fill(0)
  state.consumed = true
  return releasedSecret
}

/** Clears a pending offer/response/confirmation state and any derived secret. */
export function clearLanKeyExchangeState(
  state: LanKeyExchangeOfferState | LanKeyExchangeResponseState | LanKeyExchangeConfirmationState
): void {
  state.consumed = true
  if ('sharedSecret' in state) state.sharedSecret.fill(0)
}
