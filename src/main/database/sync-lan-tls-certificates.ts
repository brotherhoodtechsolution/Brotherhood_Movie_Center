import 'reflect-metadata'
import * as x509 from '@peculiar/x509'
import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  X509Certificate as NodeX509Certificate
} from 'node:crypto'
import { isIP } from 'node:net'
import { webcrypto } from 'node:crypto'

const DEVICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/
const ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' } as const
const CA_VALIDITY_MS = 5 * 365 * 24 * 60 * 60 * 1000
const LEAF_VALIDITY_MS = 14 * 24 * 60 * 60 * 1000
const CLOCK_SKEW_MS = 5 * 60 * 1000

export interface GeneratedLanTlsCa {
  deviceId: string
  certificatePem: string
  privateKeyPem: string
  certificateSha256: string
  validFrom: string
  validTo: string
}

export interface LanTlsCertificateNames {
  dnsNames?: readonly string[]
  ipAddresses?: readonly string[]
}

export interface IssuedLanTlsCertificate {
  deviceId: string
  purpose: 'server' | 'client'
  certificatePem: string
  privateKeyPem: string
  caCertificatePem: string
  validFrom: string
  validTo: string
}

function assertDeviceId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !DEVICE_ID_PATTERN.test(value)) {
    throw new Error('LAN TLS certificate device identity is invalid.')
  }
}

function randomSerialNumber(): string {
  const bytes = randomBytes(16)
  bytes[0] &= 0x7f
  if (bytes.every((value) => value === 0)) bytes[15] = 1
  const serial = bytes.toString('hex')
  bytes.fill(0)
  return serial
}

function toPem(label: string, value: ArrayBuffer): string {
  const encoded = Buffer.from(value).toString('base64')
  const lines = encoded.match(/.{1,64}/g) ?? []
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----`
}

function fingerprint(certificate: x509.X509Certificate): string {
  return Buffer.from(certificate.rawData).toString('hex')
}

function sha256Fingerprint(certificate: x509.X509Certificate): string {
  // Hash the DER certificate bytes, not its PEM formatting.
  const bytes = Buffer.from(certificate.rawData)
  const digest = webcrypto.subtle.digest('SHA-256', bytes)
  return digest.then((value) => Buffer.from(value).toString('hex')) as unknown as string
}

function validateDnsName(value: string): string {
  if (typeof value !== 'string' || value.length > 253 || value !== value.trim() ||
      !value || value.includes('*') || value.split('.').some((label) =>
        !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new Error('LAN TLS DNS subject alternative name is invalid.')
  }
  return value.toLowerCase()
}

function validateNames(names: LanTlsCertificateNames): Array<{ type: 'dns' | 'ip'; value: string }> {
  if (!names || typeof names !== 'object' || Array.isArray(names)) {
    throw new Error('LAN TLS certificate names are required.')
  }
  const dnsNames = names.dnsNames ?? []
  const ipAddresses = names.ipAddresses ?? []
  if (!Array.isArray(dnsNames) || !Array.isArray(ipAddresses) ||
      dnsNames.length + ipAddresses.length === 0 || dnsNames.length + ipAddresses.length > 16) {
    throw new Error('LAN TLS certificate requires between one and sixteen DNS or IP names.')
  }
  const result: Array<{ type: 'dns' | 'ip'; value: string }> = []
  for (const name of dnsNames) result.push({ type: 'dns', value: validateDnsName(name) })
  for (const address of ipAddresses) {
    if (typeof address !== 'string' || isIP(address) === 0) {
      throw new Error('LAN TLS IP subject alternative name is invalid.')
    }
    result.push({ type: 'ip', value: address })
  }
  if (new Set(result.map((item) => item.type + ':' + item.value)).size !== result.length) {
    throw new Error('LAN TLS certificate subject alternative names must be unique.')
  }
  return result
}

function validateCaMaterial(certificatePem: string, privateKeyPem: string): {
  certificate: x509.X509Certificate
  privateKeyDer: Buffer
} {
  if (typeof certificatePem !== 'string' || Buffer.byteLength(certificatePem, 'utf8') > 64 * 1024 ||
      typeof privateKeyPem !== 'string' || Buffer.byteLength(privateKeyPem, 'utf8') > 16 * 1024) {
    throw new Error('LAN TLS CA material is missing or exceeds its size limit.')
  }

  let certificate: x509.X509Certificate
  let nodeCertificate: NodeX509Certificate
  let privateKey: ReturnType<typeof createPrivateKey>
  try {
    certificate = new x509.X509Certificate(certificatePem)
    nodeCertificate = new NodeX509Certificate(certificatePem)
    privateKey = createPrivateKey(privateKeyPem)
  } catch {
    throw new Error('LAN TLS CA certificate or private key is invalid.')
  }

  const validFrom = Date.parse(nodeCertificate.validFrom)
  const validTo = Date.parse(nodeCertificate.validTo)
  if (!nodeCertificate.ca || nodeCertificate.subject !== nodeCertificate.issuer ||
      !nodeCertificate.verify(nodeCertificate.publicKey) ||
      !Number.isFinite(validFrom) || !Number.isFinite(validTo) ||
      Date.now() < validFrom || Date.now() > validTo) {
    throw new Error('LAN TLS CA must be a currently valid, self-signed CA certificate.')
  }
  if (privateKey.asymmetricKeyType !== 'ec' ||
      privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1' ||
      !createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
        .equals(nodeCertificate.publicKey.export({ format: 'der', type: 'spki' }))) {
    throw new Error('LAN TLS CA private key does not match a P-256 CA certificate.')
  }

  return {
    certificate,
    privateKeyDer: Buffer.from(privateKey.export({ format: 'der', type: 'pkcs8' }))
  }
}

/** Creates a P-256 self-signed CA. Persist its private key only with OS-backed secure storage. */
export async function generateLanTlsCa(
  deviceId: string,
  now = new Date()
): Promise<GeneratedLanTlsCa> {
  assertDeviceId(deviceId)
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error('LAN TLS certificate creation time is invalid.')
  }

  const keys = await webcrypto.subtle.generateKey(ALGORITHM, true, ['sign', 'verify'])
  const notBefore = new Date(now.getTime() - CLOCK_SKEW_MS)
  const notAfter = new Date(now.getTime() + CA_VALIDITY_MS)
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: randomSerialNumber(),
    name: `CN=Brotherhood Movie Center LAN CA ${deviceId}`,
    notBefore,
    notAfter,
    signingAlgorithm: ALGORITHM,
    keys,
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.KeyUsagesExtension(
        x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
        true
      ),
      await x509.SubjectKeyIdentifierExtension.create(keys.publicKey)
    ]
  })

  if (!(await certificate.verify())) {
    throw new Error('Generated LAN TLS CA certificate failed self-verification.')
  }
  const privateKey = await webcrypto.subtle.exportKey('pkcs8', keys.privateKey)
  const certificatePem = certificate.toString('pem')
  const privateKeyPem = toPem('PRIVATE KEY', privateKey)
  const nodeCertificate = new NodeX509Certificate(certificatePem)
  return {
    deviceId,
    certificatePem,
    privateKeyPem,
    certificateSha256: nodeCertificate.fingerprint256.replace(/:/g, '').toLowerCase(),
    validFrom: nodeCertificate.validFrom,
    validTo: nodeCertificate.validTo
  }
}

/**
 * Issues a short-lived TLS leaf certificate for an explicitly named LAN endpoint.
 * The CA private key is supplied by the trusted main process and must never enter renderer IPC.
 */
export async function issueLanTlsCertificate(
  deviceId: string,
  purpose: 'server' | 'client',
  caCertificatePem: string,
  caPrivateKeyPem: string,
  names: LanTlsCertificateNames,
  now = new Date()
): Promise<IssuedLanTlsCertificate> {
  assertDeviceId(deviceId)
  if (purpose !== 'server' && purpose !== 'client') {
    throw new Error('LAN TLS certificate purpose is invalid.')
  }
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) {
    throw new Error('LAN TLS certificate creation time is invalid.')
  }

  const sans = validateNames(names)
  const ca = validateCaMaterial(caCertificatePem, caPrivateKeyPem)
  try {
    const caPrivateKey = await webcrypto.subtle.importKey(
      'pkcs8',
      new Uint8Array(ca.privateKeyDer),
      ALGORITHM,
      false,
      ['sign']
    )
    const leafKeys = await webcrypto.subtle.generateKey(ALGORITHM, true, ['sign', 'verify'])
    const notBefore = new Date(now.getTime() - CLOCK_SKEW_MS)
    const notAfter = new Date(now.getTime() + LEAF_VALIDITY_MS)
    const extendedUsage = purpose === 'server'
      ? x509.ExtendedKeyUsage.serverAuth
      : x509.ExtendedKeyUsage.clientAuth
    const certificate = await x509.X509CertificateGenerator.create({
      serialNumber: randomSerialNumber(),
      subject: `CN=Brotherhood Movie Center ${purpose} ${deviceId}`,
      issuer: ca.certificate.subject,
      notBefore,
      notAfter,
      publicKey: leafKeys.publicKey,
      signingKey: caPrivateKey,
      signingAlgorithm: ALGORITHM,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([extendedUsage]),
        new x509.SubjectAlternativeNameExtension(sans),
        await x509.SubjectKeyIdentifierExtension.create(leafKeys.publicKey),
        await x509.AuthorityKeyIdentifierExtension.create(ca.certificate)
      ]
    })

    if (!(await certificate.verify({ publicKey: ca.certificate, date: now }))) {
      throw new Error('Generated LAN TLS leaf certificate failed CA signature verification.')
    }
    const privateKey = await webcrypto.subtle.exportKey('pkcs8', leafKeys.privateKey)
    const nodeCertificate = new NodeX509Certificate(certificate.toString('pem'))
    return {
      deviceId,
      purpose,
      certificatePem: certificate.toString('pem'),
      privateKeyPem: toPem('PRIVATE KEY', privateKey),
      caCertificatePem,
      validFrom: nodeCertificate.validFrom,
      validTo: nodeCertificate.validTo
    }
  } finally {
    ca.privateKeyDer.fill(0)
  }
}
