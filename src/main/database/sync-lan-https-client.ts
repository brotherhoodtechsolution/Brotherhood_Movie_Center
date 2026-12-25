import { request as httpsRequest } from 'node:https'
import { checkServerIdentity, type PeerCertificate } from 'node:tls'
import { isIP } from 'node:net'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { signLocalDeviceMessage } from './sync-device-key-storage.ts'
import { claimNextSyncDelivery, acknowledgeSyncDelivery, failSyncDelivery } from './sync-delivery.ts'
import { getLanPeerTransportKeys } from './sync-lan-key-storage.ts'
import { loadLanTlsCaMaterial } from './sync-lan-tls-ca-storage.ts'
import { issueLanTlsCertificate } from './sync-lan-tls-certificates.ts'
import { createLanSyncFrame } from './sync-lan-protocol.ts'
import { listActiveLanTlsCaTrust } from './sync-lan-tls-trust.ts'
import { validateLanPort } from './sync-lan-network-policy.ts'

const REQUEST_PATH = '/v1/sync'
const MAX_ACK_BYTES = 16 * 1024
const REQUEST_TIMEOUT_MS = 15_000
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export interface LanPeerEndpoint {
  address: string
  port: number
}

/** Accept only explicitly configured private IPv4 peer endpoints. */
export function validateLanPeerEndpoint(endpoint: LanPeerEndpoint): LanPeerEndpoint {
  if (!endpoint || typeof endpoint !== 'object' ||
      typeof endpoint.address !== 'string' || isIP(endpoint.address) !== 4) {
    throw new Error('LAN peer must have an explicit IPv4 address.')
  }
  const [a, b] = endpoint.address.split('.').map(Number)
  if (!(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) {
    throw new Error('LAN peer address must be a private unicast IPv4 address.')
  }
  return { address: endpoint.address, port: validateLanPort(endpoint.port) }
}

function readAcknowledgement(body: Buffer, statusCode: number | undefined, expectedChangeId: string): void {
  if (statusCode !== 200 || body.length === 0 || body.length > MAX_ACK_BYTES) {
    throw new Error('LAN peer did not return a successful bounded acknowledgement.')
  }
  let value: unknown
  try {
    value = JSON.parse(body.toString('utf8'))
  } catch {
    throw new Error('LAN peer acknowledgement is not valid JSON.')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('LAN peer acknowledgement has an invalid shape.')
  }
  const acknowledgement = value as Record<string, unknown>
  if (acknowledgement.version !== 1 ||
      !['applied', 'duplicate', 'conflict'].includes(String(acknowledgement.status)) ||
      acknowledgement.changeId !== expectedChangeId) {
    throw new Error('LAN peer acknowledgement does not match the delivered change.')
  }
}

function postFrame(
  endpoint: LanPeerEndpoint,
  peerDeviceId: string,
  expectedChangeId: string,
  frameBody: Buffer,
  tls: { key: string; cert: string; ca: string }
): Promise<void> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest({
      host: endpoint.address,
      port: endpoint.port,
      path: REQUEST_PATH,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': frameBody.length,
        'connection': 'close'
      },
      key: tls.key,
      cert: tls.cert,
      ca: tls.ca,
      minVersion: 'TLSv1.3',
      rejectUnauthorized: true,
      checkServerIdentity: (hostname, certificate: PeerCertificate) => {
        if (certificate.subject?.CN !== `Brotherhood Movie Center server ${peerDeviceId}`) {
          return new Error('LAN server certificate identity does not match the approved peer device.')
        }
        return checkServerIdentity(hostname, certificate)
      },
      timeout: REQUEST_TIMEOUT_MS,
      maxHeaderSize: 8 * 1024
    }, (response) => {
      const chunks: Buffer[] = []
      let total = 0
      response.on('data', (chunk: Buffer | string) => {
        const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += part.length
        if (total > MAX_ACK_BYTES) {
          request.destroy(new Error('LAN peer acknowledgement exceeds its size limit.'))
          return
        }
        chunks.push(part)
      })
      response.on('error', reject)
      response.on('end', () => {
        const body = Buffer.concat(chunks, total)
        try {
          readAcknowledgement(body, response.statusCode, expectedChangeId)
          resolve()
        } catch (error) {
          reject(error)
        } finally {
          body.fill(0)
          for (const chunk of chunks) chunk.fill(0)
        }
      })
    })
    request.on('timeout', () => request.destroy(new Error('LAN peer request timed out.')))
    request.on('error', reject)
    request.end(frameBody)
  })
}

export type LanDeliveryResult =
  | { status: 'idle' }
  | { status: 'acknowledged'; changeId: string; peerDeviceId: string }
  | { status: 'failed'; changeId: string; peerDeviceId: string; error: string }

/**
 * Claims and sends one ordered durable outbox item to one explicitly configured
 * approved LAN peer. Acknowledgement is persisted only after the remote inbox
 * confirms the exact change ID; all failures enter the existing retry schedule.
 */
export async function deliverNextLanSyncChange(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  peerDeviceId: string,
  endpointInput: LanPeerEndpoint,
  platform: NodeJS.Platform = process.platform
): Promise<LanDeliveryResult> {
  if (typeof peerDeviceId !== 'string' || !UUID_PATTERN.test(peerDeviceId)) {
    throw new Error('LAN peer device identity is invalid.')
  }
  const endpoint = validateLanPeerEndpoint(endpointInput)
  const trustedPeer = listActiveLanTlsCaTrust(db).find((peer) => peer.deviceId === peerDeviceId)
  if (!trustedPeer) throw new Error('LAN peer has no currently approved TLS certificate authority.')

  const change = claimNextSyncDelivery(db, peerDeviceId)
  if (!change) return { status: 'idle' }

  let transportKey: Buffer | undefined
  let payload: Buffer | undefined
  let requestBody: Buffer | undefined
  try {
    const local = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!local?.setting_value || local.setting_value === peerDeviceId) {
      throw new Error('Local and remote LAN device identities are invalid.')
    }

    const keys = await getLanPeerTransportKeys(
      db, safeStorage, storageDirectory, peerDeviceId, platform
    )
    transportKey = keys.outgoingKey
    const localCa = await loadLanTlsCaMaterial(
      safeStorage, storageDirectory, local.setting_value, platform
    )
    const clientCertificate = await issueLanTlsCertificate(
      local.setting_value,
      'client',
      localCa.certificatePem,
      localCa.privateKeyPem,
      { dnsNames: [`device-${local.setting_value}.local`] }
    )

    payload = Buffer.from(JSON.stringify(change), 'utf8')
    const frame = await createLanSyncFrame(
      payload,
      transportKey,
      local.setting_value,
      peerDeviceId,
      change.deviceSequence,
      (message) => signLocalDeviceMessage(
        db, safeStorage, storageDirectory, message, platform
      )
    )
    requestBody = Buffer.from(JSON.stringify(frame), 'utf8')
    await postFrame(
      endpoint,
      peerDeviceId,
      change.changeId,
      requestBody,
      {
        key: clientCertificate.privateKeyPem,
        cert: clientCertificate.certificatePem + '\n' + localCa.certificatePem,
        ca: trustedPeer.certificatePem
      }
    )
    acknowledgeSyncDelivery(db, peerDeviceId, change.changeId)
    return { status: 'acknowledged', changeId: change.changeId, peerDeviceId }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown LAN delivery failure.'
    failSyncDelivery(db, peerDeviceId, change.changeId, message)
    return { status: 'failed', changeId: change.changeId, peerDeviceId, error: message }
  } finally {
    transportKey?.fill(0)
    payload?.fill(0)
    requestBody?.fill(0)
  }
}
