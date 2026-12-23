import assert from 'node:assert/strict'
import test from 'node:test'
import {
  generateKeyPairSync,
  sign as cryptoSign,
  verify as cryptoVerify
} from 'node:crypto'
import {
  createLanTlsCaAttestation,
  verifyLanTlsCaAttestation
} from '../src/main/database/sync-lan-tls-identity.ts'

const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const CA_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBWTCCAQugAwIBAgIUKPX/h9gOGCpVXiWWLgZOk0IBekIwBQYDK2VwMBoxGDAW
BgNVBAMMD0JNQyBUZXN0IExBTiBDQTAeFw0yNjEyMjMyMDA0NDNaFw0zNjEyMjAy
MDA0NDNaMBoxGDAWBgNVBAMMD0JNQyBUZXN0IExBTiBDQTAqMAUGAytlcAMhACVX
zYgF1qK6F6L53rqrHq2B02bYZ9R48rGGGL4+cSWYo2MwYTAdBgNVHQ4EFgQUvF0N
7bSTOEQkJ/TCJzxsWiRD/KUwHwYDVR0jBBgwFoAUvF0N7bSTOEQkJ/TCJzxsWiRD
/KUwDwYDVR0TAQH/BAUwAwEB/zAOBgNVHQ8BAf8EBAMCAQYwBQYDK2VwA0EAZzzk
KIA9m9K98dQ1xLSzQ6R7f2SAsIAfRvshkj/ZjH8KIe9aNpfQYB7WbuoAluzE70ZF
CkV+EyLl0/R5vVWfDQ==
-----END CERTIFICATE-----`

test('LAN TLS CA attestation binds a valid CA certificate to the device signature', async () => {
  const pair = generateKeyPairSync('ed25519')
  const attestation = await createLanTlsCaAttestation(
    DEVICE_ID,
    CA_CERTIFICATE,
    async (message) => cryptoSign(null, message, pair.privateKey).toString('base64url')
  )

  const verified = verifyLanTlsCaAttestation(
    attestation,
    (deviceId, message, signature) =>
      deviceId === DEVICE_ID && cryptoVerify(
        null,
        message,
        pair.publicKey,
        Buffer.from(signature, 'base64url')
      )
  )

  assert.equal(verified.deviceId, DEVICE_ID)
  assert.equal(verified.certificateSha256, attestation.certificateSha256)
  assert.match(verified.certificateSha256, /^[0-9a-f]{64}$/)
  assert.ok(verified.validFrom)
  assert.ok(verified.validTo)
})

test('LAN TLS CA attestation rejects altered certificate and identity signatures', async () => {
  const pair = generateKeyPairSync('ed25519')
  const attestation = await createLanTlsCaAttestation(
    DEVICE_ID,
    CA_CERTIFICATE,
    async (message) => cryptoSign(null, message, pair.privateKey).toString('base64url')
  )

  assert.throws(
    () => verifyLanTlsCaAttestation(
      { ...attestation, certificateSha256: '0'.repeat(64) },
      () => true
    ),
    /fingerprint does not match/
  )
  assert.throws(
    () => verifyLanTlsCaAttestation(attestation, () => false),
    /not signed by the claimed active device identity/
  )
  assert.throws(
    () => verifyLanTlsCaAttestation({ ...attestation, deviceId: 'not-a-device' }, () => true),
    /device identity is invalid/
  )
})

test('LAN TLS CA attestation rejects malformed and non-CA certificate material', async () => {
  await assert.rejects(
    () => createLanTlsCaAttestation(
      DEVICE_ID,
      'not a certificate',
      async () => 'A'.repeat(86)
    ),
    /not valid X.509 PEM/
  )
  await assert.rejects(
    () => createLanTlsCaAttestation(
      DEVICE_ID,
      CA_CERTIFICATE + CA_CERTIFICATE,
      async () => 'A'.repeat(86)
    ),
    /one valid self-signed CA certificate/
  )
})
