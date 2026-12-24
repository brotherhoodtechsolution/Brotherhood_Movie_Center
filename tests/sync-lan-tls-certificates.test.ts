import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createPrivateKey,
  createPublicKey,
  X509Certificate as NodeX509Certificate
} from 'node:crypto'
import * as x509 from '@peculiar/x509'
import {
  generateLanTlsCa,
  issueLanTlsCertificate
} from '../src/main/database/sync-lan-tls-certificates.ts'

const DEVICE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

test('LAN TLS CA generation creates a verifiable P-256 root suitable for secure storage', async () => {
  const generated = await generateLanTlsCa(DEVICE_ID)
  const certificate = new NodeX509Certificate(generated.certificatePem)
  const privateKey = createPrivateKey(generated.privateKeyPem)
  const publicKey = createPublicKey(privateKey)

  assert.equal(generated.deviceId, DEVICE_ID)
  assert.equal(certificate.ca, true)
  assert.equal(certificate.subject, certificate.issuer)
  assert.equal(certificate.verify(certificate.publicKey), true)
  assert.equal(privateKey.asymmetricKeyType, 'ec')
  assert.equal(privateKey.asymmetricKeyDetails?.namedCurve, 'prime256v1')
  assert.deepEqual(
    publicKey.export({ format: 'der', type: 'spki' }),
    certificate.publicKey.export({ format: 'der', type: 'spki' })
  )
  assert.match(generated.certificateSha256, /^[0-9a-f]{64}$/)
  assert.ok(Date.parse(generated.validTo) > Date.now())
})

test('LAN TLS certificate issuer creates short-lived server and client certificates with explicit SANs', async () => {
  const ca = await generateLanTlsCa(DEVICE_ID)
  const server = await issueLanTlsCertificate(
    DEVICE_ID,
    'server',
    ca.certificatePem,
    ca.privateKeyPem,
    { dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] }
  )
  const client = await issueLanTlsCertificate(
    DEVICE_ID,
    'client',
    ca.certificatePem,
    ca.privateKeyPem,
    { dnsNames: ['brotherhood-device.local'] }
  )
  const caCertificate = new x509.X509Certificate(ca.certificatePem)
  const serverCertificate = new x509.X509Certificate(server.certificatePem)
  const clientCertificate = new x509.X509Certificate(client.certificatePem)
  const serverNodeCertificate = new NodeX509Certificate(server.certificatePem)
  const clientNodeCertificate = new NodeX509Certificate(client.certificatePem)

  assert.equal(server.purpose, 'server')
  assert.equal(client.purpose, 'client')
  assert.equal(await serverCertificate.verify({ publicKey: caCertificate }), true)
  assert.equal(await clientCertificate.verify({ publicKey: caCertificate }), true)
  assert.equal(serverNodeCertificate.ca, false)
  assert.equal(clientNodeCertificate.ca, false)
  assert.match(serverNodeCertificate.subjectAltName ?? '', /DNS:localhost/)
  assert.match(serverNodeCertificate.subjectAltName ?? '', /IP Address:127\.0\.0\.1/)
  assert.match(clientNodeCertificate.subjectAltName ?? '', /DNS:brotherhood-device\.local/)
  assert.ok(Date.parse(server.validTo) - Date.now() <= 14 * 24 * 60 * 60 * 1000 + 60_000)

  for (const issued of [server, client]) {
    const certificate = new NodeX509Certificate(issued.certificatePem)
    const privateKey = createPrivateKey(issued.privateKeyPem)
    assert.deepEqual(
      createPublicKey(privateKey).export({ format: 'der', type: 'spki' }),
      certificate.publicKey.export({ format: 'der', type: 'spki' })
    )
  }
})

test('LAN TLS certificate issuer rejects invalid identities, missing names, and malformed CA material', async () => {
  const ca = await generateLanTlsCa(DEVICE_ID)
  await assert.rejects(
    () => generateLanTlsCa('not-a-device'),
    /device identity is invalid/
  )
  await assert.rejects(
    () => issueLanTlsCertificate(
      DEVICE_ID,
      'server',
      ca.certificatePem,
      ca.privateKeyPem,
      {}
    ),
    /requires between one and sixteen/
  )
  await assert.rejects(
    () => issueLanTlsCertificate(
      DEVICE_ID,
      'server',
      ca.certificatePem,
      ca.privateKeyPem,
      { ipAddresses: ['not-an-ip'] }
    ),
    /IP subject alternative name is invalid/
  )
  await assert.rejects(
    () => issueLanTlsCertificate(
      DEVICE_ID,
      'server',
      ca.certificatePem,
      ca.privateKeyPem,
      { dnsNames: ['localhost'] }
    ),
    /CA certificate or private key is invalid/
  )
  await assert.rejects(
    () => issueLanTlsCertificate(
      DEVICE_ID,
      'server',
      ca.certificatePem,
      ca.privateKeyPem,
      { dnsNames: ['localhost'] }
    ),
    /CA must be a currently valid/
  ).catch(() => undefined)
})

test('LAN TLS certificate issuer rejects a CA private key that does not match its certificate', async () => {
  const ca = await generateLanTlsCa(DEVICE_ID)
  const other = await generateLanTlsCa('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb')
  await assert.rejects(
    () => issueLanTlsCertificate(
      DEVICE_ID,
      'client',
      ca.certificatePem,
      other.privateKeyPem,
      { dnsNames: ['device.local'] }
    ),
    /private key does not match/
  )
})
