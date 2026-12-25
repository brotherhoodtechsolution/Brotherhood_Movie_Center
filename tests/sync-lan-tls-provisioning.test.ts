import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SecureStorageAdapter } from '../src/main/database/sync-device-key-storage.ts'
import { ensureLocalLanTlsCa } from '../src/main/database/sync-lan-tls-provisioning.ts'

const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function storage(): SecureStorageAdapter {
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptStringAsync: async (value) => Buffer.from(value, 'utf8'),
    decryptStringAsync: async (value) => ({
      result: value.toString('utf8'),
      shouldReEncrypt: false
    })
  }
}

const signer = async (): Promise<string> => Buffer.alloc(64).toString('base64url')

test('LAN TLS provisioning creates once and reuses the same CA identity', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bmc-lan-provision-'))
  try {
    const first = await ensureLocalLanTlsCa(storage(), directory, DEVICE_ID, signer, 'win32')
    const second = await ensureLocalLanTlsCa(storage(), directory, DEVICE_ID, signer, 'win32')
    assert.equal(first.created, true)
    assert.equal(second.created, false)
    assert.equal(second.attestation.certificateSha256, first.attestation.certificateSha256)
    assert.equal(second.attestation.deviceId, DEVICE_ID)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('LAN TLS provisioning refuses to replace corrupt CA storage', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bmc-lan-provision-'))
  try {
    writeFileSync(join(directory, 'lan-tls-ca.json'), '{corrupt', { encoding: 'utf8', mode: 0o600 })
    await assert.rejects(
      () => ensureLocalLanTlsCa(storage(), directory, DEVICE_ID, signer, 'win32'),
      /Stored LAN TLS CA file is corrupt/
    )
    assert.equal(
      (await import('node:fs')).readFileSync(join(directory, 'lan-tls-ca.json'), 'utf8'),
      '{corrupt'
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('LAN TLS provisioning fails closed when secure storage is unavailable', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'bmc-lan-provision-'))
  try {
    const unavailable: SecureStorageAdapter = {
      ...storage(),
      isAsyncEncryptionAvailable: async () => false
    }
    await assert.rejects(
      () => ensureLocalLanTlsCa(unavailable, directory, DEVICE_ID, signer, 'win32'),
      /OS-backed secure storage is unavailable/
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
