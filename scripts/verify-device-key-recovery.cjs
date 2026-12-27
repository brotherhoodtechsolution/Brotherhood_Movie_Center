#!/usr/bin/env node
'use strict'

/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */

// Read-only recovery diagnostic. Run with Electron, never ordinary Node.js.
// Usage: npx electron ./scripts/verify-device-key-recovery.cjs <key-envelope-path> <expected-device-id> [application-name]
// This tool never writes a key, database, or application setting.
const { app, safeStorage } = require('electron')
// Match the application identity configured by src/main/index.ts before
// Electron initializes its platform secure-storage services. An explicit
// fourth argument is available for historical-profile recovery diagnostics.
const applicationName = process.argv[4] || (
  app.isPackaged ? 'Brotherhood Tech Solution' : 'Brotherhood Tech Solution Development'
)
app.setName(applicationName)
const { createPrivateKey, createPublicKey, createHash, sign, verify } = require('node:crypto')
const { readFileSync, lstatSync } = require('node:fs')
const path = require('node:path')

const keyPath = process.argv[2] ? path.resolve(process.argv[2]) : ''
const expectedDeviceId = process.argv[3] || ''
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const maxEnvelopeBytes = 16 * 1024

function fail(message) {
  console.error('RECOVERY CHECK FAILED:', message)
  app.exit(1)
}

app.whenReady().then(async () => {
  try {
    if (process.platform !== 'win32') {
      fail('This diagnostic currently supports Windows only.')
      return
    }
    if (!keyPath || !uuidPattern.test(expectedDeviceId)) {
      fail('Usage: npx electron ./scripts/verify-device-key-recovery.cjs <key-envelope-path> <expected-device-id>')
      return
    }
    const stat = lstatSync(keyPath)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > maxEnvelopeBytes) {
      fail('The key envelope is not a valid regular file or has an invalid size.')
      return
    }

    const envelope = JSON.parse(readFileSync(keyPath, 'utf8'))
    if (!envelope || envelope.version !== 1 || envelope.deviceId !== expectedDeviceId ||
        typeof envelope.publicKeyDerBase64 !== 'string' ||
        typeof envelope.encryptedPrivateKeyBase64 !== 'string') {
      fail('The key envelope does not match the supplied device identity.')
      return
    }

    const publicDer = Buffer.from(envelope.publicKeyDerBase64, 'base64')
    const encrypted = Buffer.from(envelope.encryptedPrivateKeyBase64, 'base64')
    if (!publicDer.length || publicDer.toString('base64') !== envelope.publicKeyDerBase64 ||
        !encrypted.length || encrypted.toString('base64') !== envelope.encryptedPrivateKeyBase64) {
      fail('The key envelope contains invalid base64 data.')
      return
    }

    const publicKey = createPublicKey({ key: publicDer, format: 'der', type: 'spki' })
    if (publicKey.asymmetricKeyType !== 'ed25519') {
      fail('The stored public key is not Ed25519.')
      return
    }

    console.log('Electron version:', process.versions.electron)
    console.log('Application name:', app.getName())
    console.log('Windows secure-storage backend:',
      typeof safeStorage.getSelectedStorageBackend === 'function'
        ? safeStorage.getSelectedStorageBackend()
        : 'not reported')
    console.log('Synchronous secure storage available:',
      typeof safeStorage.isEncryptionAvailable === 'function'
        ? safeStorage.isEncryptionAvailable()
        : 'not reported')
    console.log('Asynchronous secure storage available:',
      typeof safeStorage.isAsyncEncryptionAvailable === 'function'
        ? safeStorage.isAsyncEncryptionAvailable()
        : 'not reported')

    // Verify this Electron process can still round-trip newly encrypted data.
    // This is memory-only and helps distinguish an unusable backend from an
    // older ciphertext that this Windows profile can no longer decrypt.
    const probe = 'Brotherhood Movie Center safeStorage diagnostic probe'
    const roundTrips = {}
    if (typeof safeStorage.encryptString === 'function' && typeof safeStorage.decryptString === 'function') {
      try {
        roundTrips.syncToSync = safeStorage.decryptString(safeStorage.encryptString(probe)) === probe
      } catch {
        roundTrips.syncToSync = false
      }
    } else {
      roundTrips.syncToSync = 'API unavailable'
    }
    if (typeof safeStorage.encryptStringAsync === 'function' &&
        typeof safeStorage.decryptStringAsync === 'function' && await safeStorage.isAsyncEncryptionAvailable()) {
      try {
        const encryptedAsync = await safeStorage.encryptStringAsync(probe)
        const decryptedAsync = await safeStorage.decryptStringAsync(encryptedAsync)
        roundTrips.asyncToAsync = decryptedAsync.result === probe
        if (typeof safeStorage.decryptString === 'function') {
          try { roundTrips.asyncToSync = safeStorage.decryptString(encryptedAsync) === probe } catch { roundTrips.asyncToSync = false }
        }
        if (typeof safeStorage.encryptString === 'function') {
          try { roundTrips.syncToAsync = (await safeStorage.decryptStringAsync(safeStorage.encryptString(probe))).result === probe } catch { roundTrips.syncToAsync = false }
        }
      } catch {
        roundTrips.asyncToAsync = false
      }
    } else {
      roundTrips.asyncToAsync = 'API unavailable'
    }
    console.log('Current-process safeStorage round-trip checks:', JSON.stringify(roundTrips))

    let decrypted
    const decryptErrors = []
    if (typeof safeStorage.decryptString === 'function') {
      try {
        decrypted = safeStorage.decryptString(encrypted)
        console.log('Decryption method: synchronous')
      } catch (error) {
        decryptErrors.push(`synchronous: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else {
      decryptErrors.push('synchronous: API unavailable')
    }

    if (decrypted === undefined && typeof safeStorage.decryptStringAsync === 'function' &&
        safeStorage.isAsyncEncryptionAvailable()) {
      try {
        decrypted = await safeStorage.decryptStringAsync(encrypted)
        console.log('Decryption method: asynchronous')
      } catch (error) {
        decryptErrors.push(`asynchronous: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else if (decrypted === undefined) {
      decryptErrors.push('asynchronous: API unavailable or OS-backed async encryption unavailable')
    }

    if (decrypted === undefined) {
      fail(`No supported Electron safeStorage API could decrypt this key envelope (${decryptErrors.join('; ')}).`)
      return
    }
    const privateKey = createPrivateKey(decrypted)
    if (privateKey.asymmetricKeyType !== 'ed25519') {
      fail('The decrypted private key is not Ed25519.')
      return
    }

    const derivedPublicDer = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
    if (!derivedPublicDer.equals(publicDer)) {
      fail('The decrypted private key does not match the stored public key.')
      return
    }

    const challenge = Buffer.from('Brotherhood Movie Center recovery verification', 'utf8')
    const signature = sign(null, challenge, privateKey)
    if (!verify(null, challenge, publicKey, signature)) {
      fail('The recovered key pair failed its signature verification.')
      return
    }

    const fingerprint = createHash('sha256').update(publicDer).digest('hex')
    console.log('RECOVERY CHECK PASSED')
    console.log('Device ID:', envelope.deviceId)
    console.log('Private key decrypted by this Windows user: yes')
    console.log('Public/private key pair verified: yes')
    console.log('Ed25519 signing test: passed')
    console.log('Key fingerprint:', fingerprint)
    console.log('Files and databases changed: none')
    app.quit()
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}).catch((error) => fail(error instanceof Error ? error.message : String(error)))
