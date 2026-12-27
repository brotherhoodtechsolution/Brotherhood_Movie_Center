#!/usr/bin/env node
'use strict'

/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type */

// Read-only recovery diagnostic. This script never writes a key, database, or
// application setting. Run it with Electron, not ordinary Node.js.
const { app, safeStorage } = require('electron')
const { createPrivateKey, createPublicKey, createHash, sign, verify } = require('node:crypto')
const { readFileSync, lstatSync } = require('node:fs')
const path = require('node:path')

const expectedDeviceId = '95f78a37-5041-43c1-80a3-99b7729e58fd'
const defaultKeyPath = path.join(
  process.env.USERPROFILE || process.env.HOME || '',
  'Documents',
  'Brotherhood-Recovery-Backup',
  'secure-sync',
  'device-signing-key.json'
)
const keyPath = process.argv[2] ? path.resolve(process.argv[2]) : defaultKeyPath
const maxEnvelopeBytes = 16 * 1024

function fail(message) {
  console.error('RECOVERY CHECK FAILED:', message)
  app.exit(1)
}

app.whenReady().then(async () => {
  try {
    if (process.platform !== 'win32') {
      fail('This recovery check is intended for the original Windows computer.')
      return
    }
    if (!safeStorage.isAsyncEncryptionAvailable()) {
      fail('Electron OS-backed asynchronous secure storage is unavailable.')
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
      fail('The key envelope does not match the expected original device identity.')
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

    const decrypted = await safeStorage.decryptStringAsync(encrypted)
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
