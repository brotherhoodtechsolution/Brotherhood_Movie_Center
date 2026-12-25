import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  linkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { join } from 'node:path'

const MAX_TRANSFER_BYTES = 352 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/
const DIRECTORY_NAME = 'bootstrap-transfers'

function transferPath(storageDirectory: string, snapshotId: string): { directory: string; file: string } {
  if (typeof storageDirectory !== 'string' || !storageDirectory.trim() ||
      typeof snapshotId !== 'string' || !UUID.test(snapshotId)) {
    throw new Error('Bootstrap transfer storage identity is invalid.')
  }
  const directory = join(storageDirectory, DIRECTORY_NAME)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const stat = lstatSync(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error('Bootstrap transfer storage is not a safe directory.')
  }
  if (process.platform !== 'win32') chmodSync(directory, 0o700)
  return { directory, file: join(directory, snapshotId + '.bmc-transfer') }
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Stores only the already-encrypted transfer container (ciphertext plus its
 * recipient-bound key envelope). The plaintext snapshot and raw keys are
 * never written here. Existing files are immutable and must match exactly.
 */
export function persistEncryptedBootstrapTransfer(input: {
  storageDirectory: string
  snapshotId: string
  bytes: Uint8Array
  expectedSha256: string
}): void {
  if (!(input.bytes instanceof Uint8Array) || input.bytes.byteLength < 1 ||
      input.bytes.byteLength > MAX_TRANSFER_BYTES || !SHA256.test(input.expectedSha256) ||
      digest(input.bytes) !== input.expectedSha256) {
    throw new Error('Encrypted bootstrap transfer failed its size or digest check.')
  }
  const paths = transferPath(input.storageDirectory, input.snapshotId)
  if (existsSync(paths.file)) {
    const existing = lstatSync(paths.file)
    if (!existing.isFile() || existing.isSymbolicLink() ||
        existing.size !== input.bytes.byteLength) {
      throw new Error('An existing bootstrap transfer file is unsafe or does not match the prepared export.')
    }
    const stored = readFileSync(paths.file)
    try {
      if (digest(stored) !== input.expectedSha256 || !stored.equals(input.bytes)) {
        throw new Error('An existing bootstrap transfer file does not match the prepared export.')
      }
    } finally {
      stored.fill(0)
    }
    return
  }

  const temporary = join(paths.directory, '.' + input.snapshotId + '-' + randomUUID() + '.tmp')
  try {
    writeFileSync(temporary, input.bytes, { flag: 'wx', mode: 0o600 })
    if (process.platform !== 'win32') chmodSync(temporary, 0o600)
    // Hard-link publication is atomic and fails if another writer already created the destination.
    linkSync(temporary, paths.file)
    unlinkSync(temporary)
  } catch (error) {
    try { if (existsSync(temporary)) unlinkSync(temporary) } catch { /* preserve original error */ }
    throw error
  }
}

/** Loads the exact encrypted transfer only after validating its file type, size and digest. */
export function readEncryptedBootstrapTransfer(input: {
  storageDirectory: string
  snapshotId: string
  expectedSha256: string
}): Buffer {
  if (!SHA256.test(input.expectedSha256)) throw new Error('Prepared bootstrap transfer digest is invalid.')
  const paths = transferPath(input.storageDirectory, input.snapshotId)
  if (!existsSync(paths.file)) throw new Error('The exact prepared encrypted bootstrap transfer is unavailable on this device.')
  const stat = lstatSync(paths.file)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > MAX_TRANSFER_BYTES) {
    throw new Error('The prepared bootstrap transfer file is unsafe or exceeds its size limit.')
  }
  if (process.platform !== 'win32') chmodSync(paths.file, 0o600)
  const bytes = readFileSync(paths.file)
  if (bytes.length !== stat.size || digest(bytes) !== input.expectedSha256) {
    bytes.fill(0)
    throw new Error('The prepared encrypted bootstrap transfer failed its stored digest check.')
  }
  return bytes
}

/** Removes only the transfer file bound to the supplied snapshot identifier. */
export function deleteEncryptedBootstrapTransfer(storageDirectory: string, snapshotId: string): void {
  const paths = transferPath(storageDirectory, snapshotId)
  if (!existsSync(paths.file)) return
  const stat = lstatSync(paths.file)
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error('Refusing to remove an unsafe bootstrap transfer path.')
  }
  unlinkSync(paths.file)
}
