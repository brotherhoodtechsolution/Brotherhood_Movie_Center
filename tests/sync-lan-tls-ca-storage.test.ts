import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SecureStorageAdapter } from '../src/main/database/sync-device-key-storage.ts'
import {
  loadLanTlsCaMaterial,
  storeLanTlsCaMaterial
} from '../src/main/database/sync-lan-tls-ca-storage.ts'

const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function storage(available = true): SecureStorageAdapter {
  return {
    isAsyncEncryptionAvailable: async () => available,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value) => Buffer.from(value, 'utf8'),
    decryptStringAsync: async (value) => ({
      result: value.toString('utf8'),
      shouldReEncrypt: false
    })
  }
}

test('LAN TLS CA storage fails closed when OS-backed encryption is unavailable', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bmc-lan-ca-'))
  try {
    await assert.rejects(
      () => storeLanTlsCaMaterial(
        storage(false),
        directory,
        DEVICE_ID,
        'invalid certificate',
        'invalid private key',
        'win32'
      ),
      /OS-backed secure storage is unavailable/
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('LAN TLS CA storage rejects invalid certificate and private-key material', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bmc-lan-ca-'))
  try {
    await assert.rejects(
      () => storeLanTlsCaMaterial(
        storage(),
        directory,
        DEVICE_ID,
        'invalid certificate',
        'invalid private key',
        'win32'
      ),
      /certificate or private key is invalid/
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('LAN TLS CA storage refuses to load missing material', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bmc-lan-ca-'))
  try {
    await assert.rejects(
      () => loadLanTlsCaMaterial(storage(), directory, DEVICE_ID, 'win32'),
      /LAN TLS CA material is missing/
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('LAN TLS CA storage rejects an invalid device identity', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bmc-lan-ca-'))
  try {
    await assert.rejects(
      () => loadLanTlsCaMaterial(storage(), directory, 'invalid-device-id', 'win32'),
      /device identity is invalid/
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('LAN TLS CA storage rejects a symbolic-link ancestor directory', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'bmc-lan-ca-link-'))
  const realDirectory = join(root, 'real')
  const linkedDirectory = join(root, 'linked')
  try {
    mkdirSync(realDirectory)
    try {
      symlinkSync(realDirectory, linkedDirectory, 'dir')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES' || code === 'ENOTSUP') {
        t.skip('The current operating system does not permit creating directory symbolic links.')
        return
      }
      throw error
    }
    await assert.rejects(
      () => loadLanTlsCaMaterial(storage(), join(linkedDirectory, 'secure-sync'), DEVICE_ID, 'win32'),
      /unsafe directory or symbolic link/
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
