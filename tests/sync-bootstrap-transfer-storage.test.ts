import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  deleteEncryptedBootstrapTransfer,
  persistEncryptedBootstrapTransfer,
  readEncryptedBootstrapTransfer
} from '../src/main/database/sync-bootstrap-transfer-storage.ts'

const snapshotId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

test('encrypted bootstrap transfer survives reload with exact bytes and digest', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bmc-bootstrap-transfer-'))
  const bytes = Buffer.from('encrypted-transfer-container')
  const sha256 = digest(bytes)
  try {
    persistEncryptedBootstrapTransfer({ storageDirectory: directory, snapshotId, bytes, expectedSha256: sha256 })
    const recovered = readEncryptedBootstrapTransfer({ storageDirectory: directory, snapshotId, expectedSha256: sha256 })
    try {
      assert.deepEqual(recovered, bytes)
      assert.equal(digest(recovered), sha256)
    } finally {
      recovered.fill(0)
    }
    const file = join(directory, 'bootstrap-transfers', snapshotId + '.bmc-transfer')
    assert.equal(statSync(file).size, bytes.length)
    assert.deepEqual(readFileSync(file), bytes)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    bytes.fill(0)
  }
})

test('existing encrypted bootstrap transfer is immutable and conflicting bytes fail closed', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bmc-bootstrap-transfer-'))
  const first = Buffer.from('first-encrypted-transfer')
  const second = Buffer.from('different-encrypted-transfer')
  try {
    persistEncryptedBootstrapTransfer({ storageDirectory: directory, snapshotId, bytes: first, expectedSha256: digest(first) })
    assert.throws(() => persistEncryptedBootstrapTransfer({
      storageDirectory: directory, snapshotId, bytes: second, expectedSha256: digest(second)
    }), /does not match the prepared export/)
    assert.throws(() => readEncryptedBootstrapTransfer({
      storageDirectory: directory, snapshotId, expectedSha256: digest(second)
    }), /failed its stored digest check/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    first.fill(0)
    second.fill(0)
  }
})

test('bootstrap transfer persistence rejects an incorrect digest before writing', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bmc-bootstrap-transfer-'))
  const bytes = Buffer.from('encrypted-transfer')
  try {
    assert.throws(() => persistEncryptedBootstrapTransfer({
      storageDirectory: directory, snapshotId, bytes, expectedSha256: '0'.repeat(64)
    }), /failed its size or digest check/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    bytes.fill(0)
  }
})

test('bootstrap transfer cleanup removes only the matching snapshot file', () => {
  const directory = mkdtempSync(join(tmpdir(), 'bmc-bootstrap-transfer-'))
  const bytes = Buffer.from('encrypted-transfer')
  try {
    persistEncryptedBootstrapTransfer({ storageDirectory: directory, snapshotId, bytes, expectedSha256: digest(bytes) })
    deleteEncryptedBootstrapTransfer(directory, snapshotId)
    assert.throws(() => readEncryptedBootstrapTransfer({
      storageDirectory: directory, snapshotId, expectedSha256: digest(bytes)
    }), /unavailable on this device/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
    bytes.fill(0)
  }
})
