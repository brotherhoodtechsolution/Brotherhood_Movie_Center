import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
  randomUUID
} from 'node:crypto'

const FORMAT = 'BMC-LAN-SYNC'
const VERSION = 1
const KEY_BYTES = 32
const NONCE_BYTES = 12
const TAG_BYTES = 16
// Leave room for the signed header under signLocalDeviceMessage's 1 MiB limit.
const MAX_PAYLOAD_BYTES = 1024 * 1024 - 2048
const MAX_CLOCK_SKEW_MS = 2 * 60 * 1000
const SIGNATURE_CONTEXT = Buffer.from('BMC-LAN-FRAME-SIGNATURE-V1:', 'utf8')
const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const BASE64URL_SIGNATURE_PATTERN = /^[A-Za-z0-9_-]{86}$/

export interface LanSyncFrameHeader {
  format: typeof FORMAT
  version: typeof VERSION
  senderDeviceId: string
  recipientDeviceId: string
  messageId: string
  sequence: number
  createdAt: number
  nonce: string
}

export interface LanSyncFrame extends LanSyncFrameHeader {
  ciphertext: string
  authTag: string
  signature: string
}

export type LanFrameSigner = (message: Uint8Array) => Promise<string>
export type LanFrameSignatureVerifier = (
  senderDeviceId: string,
  message: Uint8Array,
  signature: string
) => boolean

function assertDeviceId(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || !DEVICE_ID_PATTERN.test(value)) {
    throw new Error('LAN sync ' + label + ' is not a valid device UUID.')
  }
}

function copyKey(value: Uint8Array): Buffer {
  if (!(value instanceof Uint8Array) || value.byteLength !== KEY_BYTES) {
    throw new Error('LAN sync transport key must be exactly 32 bytes.')
  }
  return Buffer.from(value)
}

function headerBytes(header: LanSyncFrameHeader): Buffer {
  // Fixed field order gives both peers one canonical representation.
  return Buffer.from(JSON.stringify([
    header.format,
    header.version,
    header.senderDeviceId,
    header.recipientDeviceId,
    header.messageId,
    header.sequence,
    header.createdAt,
    header.nonce
  ]), 'utf8')
}

function signedBytes(header: LanSyncFrameHeader, ciphertext: Buffer, authTag: Buffer): Buffer {
  const canonicalHeader = headerBytes(header)
  try {
    return Buffer.concat([SIGNATURE_CONTEXT, canonicalHeader, ciphertext, authTag])
  } finally {
    canonicalHeader.fill(0)
  }
}

function decodeBase64(value: unknown, expectedLength: number | null, label: string): Buffer {
  if (typeof value !== 'string' || !BASE64_PATTERN.test(value)) {
    throw new Error('LAN sync frame has an invalid ' + label + '.')
  }
  const decoded = Buffer.from(value, 'base64')
  if (decoded.toString('base64') !== value ||
      (expectedLength !== null && decoded.length !== expectedLength)) {
    throw new Error('LAN sync frame has an invalid ' + label + '.')
  }
  return decoded
}

function validateFrame(value: unknown): LanSyncFrame {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('LAN sync frame must be an object.')
  }
  const frame = value as Record<string, unknown>
  const expectedKeys = [
    'format', 'version', 'senderDeviceId', 'recipientDeviceId',
    'messageId', 'sequence', 'createdAt', 'nonce',
    'ciphertext', 'authTag', 'signature'
  ].sort()
  if (Object.keys(frame).sort().join(',') !== expectedKeys.join(',')) {
    throw new Error('LAN sync frame has an invalid shape.')
  }
  if (frame.format !== FORMAT || frame.version !== VERSION) {
    throw new Error('LAN sync frame format or version is unsupported.')
  }
  assertDeviceId(frame.senderDeviceId, 'sender')
  assertDeviceId(frame.recipientDeviceId, 'recipient')
  assertDeviceId(frame.messageId, 'message identifier')
  if (frame.senderDeviceId.toLowerCase() === frame.recipientDeviceId.toLowerCase()) {
    throw new Error('LAN sync frame must identify two different devices.')
  }
  if (!Number.isSafeInteger(frame.sequence) || Number(frame.sequence) < 1 ||
      !Number.isSafeInteger(frame.createdAt) || Number(frame.createdAt) < 0) {
    throw new Error('LAN sync frame sequence or timestamp is invalid.')
  }
  if (typeof frame.signature !== 'string' ||
      !BASE64URL_SIGNATURE_PATTERN.test(frame.signature)) {
    throw new Error('LAN sync frame signature is invalid.')
  }
  decodeBase64(frame.nonce, NONCE_BYTES, 'nonce')
  decodeBase64(frame.authTag, TAG_BYTES, 'authentication tag')
  const ciphertext = decodeBase64(frame.ciphertext, null, 'ciphertext')
  if (ciphertext.length === 0 || ciphertext.length > MAX_PAYLOAD_BYTES) {
    throw new Error('LAN sync frame payload size is invalid.')
  }
  if (Buffer.byteLength(JSON.stringify(frame), 'utf8') > MAX_PAYLOAD_BYTES * 2) {
    throw new Error('LAN sync frame exceeds the maximum encoded size.')
  }
  return frame as unknown as LanSyncFrame
}

/**
 * Derives one directional AES-256-GCM key from the ephemeral pairing secret.
 * Call once for A->B and once for B->A; the resulting keys are different.
 * The caller must protect the pairing secret and derived keys with safeStorage.
 */
export function deriveLanTransportKey(
  pairingSecret: Uint8Array,
  senderDeviceId: string,
  recipientDeviceId: string
): Buffer {
  const secret = copyKey(pairingSecret)
  try {
    assertDeviceId(senderDeviceId, 'sender')
    assertDeviceId(recipientDeviceId, 'recipient')
    if (senderDeviceId === recipientDeviceId) {
      throw new Error('LAN sync transport peers must be different devices.')
    }
    const orderedIds = [senderDeviceId.toLowerCase(), recipientDeviceId.toLowerCase()].sort()
    const salt = createHash('sha256')
      .update('BMC-LAN-TRANSPORT-SALT-V1:')
      .update(orderedIds.join(':'))
      .digest()
    try {
      const info = Buffer.from(
        'BMC-LAN-TRANSPORT-KEY-V1:' + senderDeviceId.toLowerCase() + ':' + recipientDeviceId.toLowerCase(),
        'utf8'
      )
      try {
        return Buffer.from(hkdfSync('sha256', secret, salt, info, KEY_BYTES))
      } finally {
        info.fill(0)
      }
    } finally {
      salt.fill(0)
    }
  } finally {
    secret.fill(0)
  }
}

/** Encrypts one protocol message and signs its complete routing and ciphertext envelope. */
export async function createLanSyncFrame(
  payload: Uint8Array,
  transportKey: Uint8Array,
  senderDeviceId: string,
  recipientDeviceId: string,
  sequence: number,
  signer: LanFrameSigner,
  now = Date.now()
): Promise<LanSyncFrame> {
  const key = copyKey(transportKey)
  let plaintext: Buffer | undefined
  let ciphertext: Buffer | undefined
  let authTag: Buffer | undefined
  let signaturePayload: Buffer | undefined
  try {
    assertDeviceId(senderDeviceId, 'sender')
    assertDeviceId(recipientDeviceId, 'recipient')
    if (senderDeviceId === recipientDeviceId) {
      throw new Error('LAN sync frame cannot be addressed to the sending device.')
    }
    if (!(payload instanceof Uint8Array) || payload.byteLength === 0 ||
        payload.byteLength > MAX_PAYLOAD_BYTES) {
      throw new Error('LAN sync payload must contain between 1 byte and 1 MiB.')
    }
    if (!Number.isSafeInteger(sequence) || sequence < 1 ||
        !Number.isSafeInteger(now) || now < 0) {
      throw new Error('LAN sync frame sequence or timestamp is invalid.')
    }
    plaintext = Buffer.from(payload)
    const nonce = randomBytes(NONCE_BYTES)
    const header: LanSyncFrameHeader = {
      format: FORMAT,
      version: VERSION,
      senderDeviceId,
      recipientDeviceId,
      messageId: randomUUID(),
      sequence,
      createdAt: now,
      nonce: nonce.toString('base64')
    }
    const aad = headerBytes(header)
    try {
      const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
      cipher.setAAD(aad)
      ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
      authTag = cipher.getAuthTag()
    } finally {
      aad.fill(0)
      nonce.fill(0)
    }
    signaturePayload = signedBytes(header, ciphertext, authTag)
    const signature = await signer(signaturePayload)
    if (typeof signature !== 'string' || !BASE64URL_SIGNATURE_PATTERN.test(signature)) {
      throw new Error('LAN sync signer returned an invalid Ed25519 signature.')
    }
    return {
      ...header,
      ciphertext: ciphertext.toString('base64'),
      authTag: authTag.toString('base64'),
      signature
    }
  } finally {
    key.fill(0)
    plaintext?.fill(0)
    ciphertext?.fill(0)
    authTag?.fill(0)
    signaturePayload?.fill(0)
  }
}

/**
 * Verifies routing, freshness and the sender's registered Ed25519 signature
 * before decrypting. The caller must then compare frame.sequence with the
 * decrypted change's deviceSequence and pass it to applyIncomingSyncChange,
 * whose durable inbox/sequence checks provide replay protection.
 */
export function openLanSyncFrame(
  value: unknown,
  transportKey: Uint8Array,
  expectedRecipientDeviceId: string,
  verifySignature: LanFrameSignatureVerifier,
  now = Date.now(),
  maxClockSkewMs = MAX_CLOCK_SKEW_MS
): { header: LanSyncFrameHeader; payload: Buffer } {
  const frame = validateFrame(value)
  assertDeviceId(expectedRecipientDeviceId, 'expected recipient')
  if (frame.recipientDeviceId.toLowerCase() !== expectedRecipientDeviceId.toLowerCase()) {
    throw new Error('LAN sync frame is addressed to a different device.')
  }
  if (!Number.isSafeInteger(now) || now < 0 ||
      !Number.isSafeInteger(maxClockSkewMs) || maxClockSkewMs < 0 ||
      Math.abs(now - frame.createdAt) > maxClockSkewMs) {
    throw new Error('LAN sync frame is outside the permitted clock window.')
  }

  const key = copyKey(transportKey)
  const nonce = decodeBase64(frame.nonce, NONCE_BYTES, 'nonce')
  const authTag = decodeBase64(frame.authTag, TAG_BYTES, 'authentication tag')
  const ciphertext = decodeBase64(frame.ciphertext, null, 'ciphertext')
  const header: LanSyncFrameHeader = {
    format: frame.format,
    version: frame.version,
    senderDeviceId: frame.senderDeviceId,
    recipientDeviceId: frame.recipientDeviceId,
    messageId: frame.messageId,
    sequence: frame.sequence,
    createdAt: frame.createdAt,
    nonce: frame.nonce
  }
  let signed: Buffer | undefined
  let plaintext: Buffer | undefined
  try {
    signed = signedBytes(header, ciphertext, authTag)
    let verified = false
    try {
      verified = verifySignature(frame.senderDeviceId, signed, frame.signature)
    } catch {
      verified = false
    }
    if (!verified) throw new Error('LAN sync sender signature is invalid or the device is not trusted.')
    const aad = headerBytes(header)
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES })
      decipher.setAAD(aad)
      decipher.setAuthTag(authTag)
      try {
        plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()])
      } catch {
        throw new Error('LAN sync frame authentication failed. The transport key is incorrect or the frame was altered.')
      }
    } finally {
      aad.fill(0)
    }
    if (plaintext.length === 0 || plaintext.length > MAX_PAYLOAD_BYTES) {
      throw new Error('LAN sync decrypted payload size is invalid.')
    }
    const result = Buffer.from(plaintext)
    return { header, payload: result }
  } finally {
    key.fill(0)
    nonce.fill(0)
    authTag.fill(0)
    ciphertext.fill(0)
    signed?.fill(0)
    plaintext?.fill(0)
  }
}
