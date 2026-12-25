import { createHash } from 'node:crypto'

const FORMAT = 'BMC-BOOTSTRAP-TRANSFER'
const VERSION = 1
const MAX_TRANSFER_BYTES = 352 * 1024 * 1024
const MAX_HEADER_BYTES = 32 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/

export interface SyncBootstrapTransferContext {
  snapshotId: string
  sourceDeviceId: string
  recipientDeviceId: string
  sourceLastSequence: number
}

export interface SyncBootstrapTransferParts extends SyncBootstrapTransferContext {
  encryptedPackageSha256: string
  encryptedPackage: Buffer
  keyEnvelope: Buffer
}

interface TransferHeader extends SyncBootstrapTransferContext {
  format: typeof FORMAT
  version: typeof VERSION
  encryptedPackageSha256: string
  encryptedPackageLength: number
  keyEnvelopeBase64: string
}

function validateContext(value: SyncBootstrapTransferContext): void {
  if (!value || typeof value !== 'object' ||
      !UUID.test(value.snapshotId) || !UUID.test(value.sourceDeviceId) ||
      !UUID.test(value.recipientDeviceId) || value.sourceDeviceId === value.recipientDeviceId ||
      !Number.isSafeInteger(value.sourceLastSequence) || value.sourceLastSequence < 0) {
    throw new Error('Bootstrap transfer context is invalid.')
  }
}

/**
 * Combines the encrypted snapshot and its recipient-bound wrapped key into one
 * binary Drive object. The key envelope is metadata only after decryption of
 * the transfer; it is never placed in Drive appProperties.
 */
export function createSyncBootstrapTransfer(input: {
  context: SyncBootstrapTransferContext
  encryptedPackage: Uint8Array
  keyEnvelope: Uint8Array
}): Buffer {
  validateContext(input.context)
  if (!(input.encryptedPackage instanceof Uint8Array) ||
      input.encryptedPackage.byteLength < 1 ||
      !(input.keyEnvelope instanceof Uint8Array) ||
      input.keyEnvelope.byteLength < 1 || input.keyEnvelope.byteLength > 16 * 1024) {
    throw new Error('Bootstrap transfer package or key envelope size is invalid.')
  }
  const encryptedPackage = Buffer.from(input.encryptedPackage)
  const keyEnvelope = Buffer.from(input.keyEnvelope)
  try {
    const header: TransferHeader = {
      format: FORMAT,
      version: VERSION,
      ...input.context,
      encryptedPackageSha256: createHash('sha256').update(encryptedPackage).digest('hex'),
      encryptedPackageLength: encryptedPackage.length,
      keyEnvelopeBase64: keyEnvelope.toString('base64')
    }
    const headerBytes = Buffer.from(JSON.stringify(header), 'utf8')
    if (headerBytes.length > MAX_HEADER_BYTES ||
        4 + headerBytes.length + encryptedPackage.length > MAX_TRANSFER_BYTES) {
      headerBytes.fill(0)
      throw new Error('Combined bootstrap transfer exceeds its configured size limit.')
    }
    const prefix = Buffer.alloc(4)
    prefix.writeUInt32BE(headerBytes.length, 0)
    try {
      return Buffer.concat([prefix, headerBytes, encryptedPackage])
    } finally {
      prefix.fill(0)
      headerBytes.fill(0)
    }
  } finally {
    encryptedPackage.fill(0)
    keyEnvelope.fill(0)
  }
}

/** Validates the complete transfer and package digest before returning either component to decryption code. */
export function openSyncBootstrapTransfer(
  transferBytes: Uint8Array,
  expected: SyncBootstrapTransferContext
): SyncBootstrapTransferParts {
  validateContext(expected)
  if (!(transferBytes instanceof Uint8Array) ||
      transferBytes.byteLength < 5 || transferBytes.byteLength > MAX_TRANSFER_BYTES) {
    throw new Error('Bootstrap transfer size is invalid.')
  }
  // Use a bounded view over the caller-owned transfer instead of duplicating up to 352 MiB.
  // The caller retains ownership and is responsible for zeroing the original buffer when finished.
  const bytes = Buffer.from(transferBytes.buffer, transferBytes.byteOffset, transferBytes.byteLength)
  let encryptedPackage: Buffer | undefined
  let keyEnvelope: Buffer | undefined
  try {
    const headerLength = bytes.readUInt32BE(0)
    if (headerLength < 2 || headerLength > MAX_HEADER_BYTES || 4 + headerLength >= bytes.length) {
      throw new Error('Bootstrap transfer header length is invalid.')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(bytes.subarray(4, 4 + headerLength).toString('utf8'))
    } catch {
      throw new Error('Bootstrap transfer header is invalid.')
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Bootstrap transfer header is invalid.')
    }
    const value = parsed as Record<string, unknown>
    const expectedKeys = [
      'format', 'version', 'snapshotId', 'sourceDeviceId', 'recipientDeviceId',
      'sourceLastSequence', 'encryptedPackageSha256', 'encryptedPackageLength',
      'keyEnvelopeBase64'
    ].sort()
    if (Object.keys(value).sort().join(',') !== expectedKeys.join(',') ||
        value.format !== FORMAT || value.version !== VERSION ||
        value.snapshotId !== expected.snapshotId ||
        value.sourceDeviceId !== expected.sourceDeviceId ||
        value.recipientDeviceId !== expected.recipientDeviceId ||
        value.sourceLastSequence !== expected.sourceLastSequence ||
        typeof value.encryptedPackageSha256 !== 'string' ||
        !SHA256.test(value.encryptedPackageSha256) ||
        !Number.isSafeInteger(value.encryptedPackageLength) ||
        (value.encryptedPackageLength as number) < 1 ||
        typeof value.keyEnvelopeBase64 !== 'string' ||
        value.keyEnvelopeBase64.length < 1 || value.keyEnvelopeBase64.length > 24 * 1024 ||
        !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.keyEnvelopeBase64)) {
      throw new Error('Bootstrap transfer does not match the expected snapshot and peer.')
    }
    const packageStart = 4 + headerLength
    if (bytes.length - packageStart !== value.encryptedPackageLength) {
      throw new Error('Bootstrap encrypted package length does not match its transfer header.')
    }
    keyEnvelope = Buffer.from(value.keyEnvelopeBase64, 'base64')
    if (!keyEnvelope.length || keyEnvelope.length > 16 * 1024 ||
        keyEnvelope.toString('base64') !== value.keyEnvelopeBase64) {
      throw new Error('Bootstrap key envelope encoding is invalid.')
    }
    encryptedPackage = Buffer.from(bytes.subarray(packageStart))
    const digest = createHash('sha256').update(encryptedPackage).digest('hex')
    if (digest !== value.encryptedPackageSha256) {
      throw new Error('Bootstrap encrypted package digest does not match its transfer header.')
    }
    const result: SyncBootstrapTransferParts = {
      ...expected,
      encryptedPackageSha256: digest,
      encryptedPackage,
      keyEnvelope
    }
    encryptedPackage = undefined
    keyEnvelope = undefined
    return result
  } finally {
    encryptedPackage?.fill(0)
    keyEnvelope?.fill(0)
  }
}
