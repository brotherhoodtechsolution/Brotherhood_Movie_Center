import { createServer, type ServerOptions } from 'node:https'
import type { PeerCertificate } from 'node:tls'
import { networkInterfaces } from 'node:os'
import type { TLSSocket } from 'node:tls'
import {
  selectPrivateLanBindAddress,
  validateLanPort
} from './sync-lan-network-policy.ts'

const MAX_FRAME_BYTES = 2 * 1024 * 1024
const MAX_ACTIVE_REQUESTS = 8
const REQUEST_PATH = '/v1/sync'

export interface LanHttpsServerOptions {
  interfaceName: string
  address: string
  port: number
  /** Short-lived server certificate and private key, loaded by trusted main-process code. */
  tls: {
    key: ServerOptions['key']
    cert: ServerOptions['cert']
    ca: ServerOptions['ca']
  }
  /** Must check the presented client certificate against an active, approved device registry. */
  authorizePeer: (certificate: PeerCertificate) => boolean
  /** Must verify/decrypt the frame and durably apply it before returning an acknowledgement. */
  processFrame: (
    frame: unknown,
    peerCertificate: PeerCertificate
  ) => Promise<{ status: 'applied' | 'duplicate' | 'conflict'; changeId: string }>
}

function validPemMaterial(value: unknown): boolean {
  if (typeof value === 'string') return value.length > 0 && Buffer.byteLength(value, 'utf8') <= 128 * 1024
  if (Buffer.isBuffer(value)) return value.length > 0 && value.length <= 128 * 1024
  if (Array.isArray(value)) return value.length > 0 && value.length <= 4 && value.every((item) =>
    (typeof item === 'string' && item.length > 0 && Buffer.byteLength(item, 'utf8') <= 128 * 1024) ||
    (Buffer.isBuffer(item) && item.length > 0 && item.length <= 128 * 1024)
  )
  return false
}

/** Rejects incomplete TLS configuration rather than ever falling back to ordinary HTTP. */
export function validateLanMutualTlsConfiguration(
  tls: LanHttpsServerOptions['tls'],
  authorizePeer: LanHttpsServerOptions['authorizePeer'],
  processFrame: LanHttpsServerOptions['processFrame']
): void {
  if (!tls || !validPemMaterial(tls.key) || !validPemMaterial(tls.cert) ||
      !validPemMaterial(tls.ca)) {
    throw new Error('LAN HTTPS requires an in-memory server key, certificate, and trusted client CA.')
  }
  if (typeof authorizePeer !== 'function' || typeof processFrame !== 'function') {
    throw new Error('LAN HTTPS requires peer authorization and durable frame processing callbacks.')
  }
}

function sendJson(response: import('node:http').ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'connection': 'close'
  })
  response.end(body)
  body.fill(0)
}

async function readBoundedBody(request: import('node:http').IncomingMessage): Promise<Buffer> {
  const declaredLength = request.headers['content-length']
  if (declaredLength !== undefined) {
    if (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_FRAME_BYTES) {
      throw new Error('Request body exceeds the permitted size.')
    }
  }
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const part = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += part.length
    if (total > MAX_FRAME_BYTES) {
      for (const item of chunks) item.fill(0)
      part.fill(0)
      throw new Error('Request body exceeds the permitted size.')
    }
    chunks.push(part)
  }
  return Buffer.concat(chunks, total)
}

/**
 * Starts a TLS-1.3 mutual-authenticated endpoint on one explicitly selected
 * RFC1918 IPv4 address. The caller owns certificate provisioning and must
 * authorize the client certificate against the active paired-device registry.
 * This module intentionally has no default interface, port, CA, or peer trust.
 */
export async function startLanMutualTlsServer(options: LanHttpsServerOptions): Promise<{
  address: string
  port: number
  close: () => Promise<void>
}> {
  validateLanMutualTlsConfiguration(options.tls, options.authorizePeer, options.processFrame)
  const binding = selectPrivateLanBindAddress(
    options.interfaceName,
    options.address,
    networkInterfaces()
  )
  const port = validateLanPort(options.port)
  let activeRequests = 0

  const server = createServer({
    key: options.tls.key,
    cert: options.tls.cert,
    ca: options.tls.ca,
    minVersion: 'TLSv1.3',
    requestCert: true,
    rejectUnauthorized: true,
    handshakeTimeout: 10_000,
    maxHeaderSize: 8 * 1024
  }, (request, response) => {
    void (async () => {
      if (request.method !== 'POST' || request.url !== REQUEST_PATH) {
        sendJson(response, 404, { error: 'not_found' })
        return
      }
      if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        sendJson(response, 415, { error: 'unsupported_media_type' })
        return
      }
      if (activeRequests >= MAX_ACTIVE_REQUESTS) {
        sendJson(response, 503, { error: 'busy' })
        return
      }

      const socket = request.socket as TLSSocket
      if (!socket.authorized) {
        sendJson(response, 401, { error: 'client_certificate_required' })
        return
      }
      const peerCertificate = socket.getPeerCertificate()
      let peerApproved = false
      if (peerCertificate?.raw && peerCertificate.fingerprint256) {
        try {
          peerApproved = options.authorizePeer(peerCertificate)
        } catch {
          // A registry/storage failure must reject the peer without escaping the request handler.
          peerApproved = false
        }
      }
      if (!peerApproved) {
        sendJson(response, 403, { error: 'peer_not_approved' })
        return
      }

      activeRequests += 1
      let body: Buffer | undefined
      try {
        body = await readBoundedBody(request)
        let frame: unknown
        try {
          frame = JSON.parse(body.toString('utf8'))
        } catch {
          sendJson(response, 400, { error: 'invalid_json' })
          return
        }
        const acknowledgement = await options.processFrame(frame, peerCertificate)
        if (!acknowledgement ||
            !['applied', 'duplicate', 'conflict'].includes(acknowledgement.status) ||
            typeof acknowledgement.changeId !== 'string' ||
            acknowledgement.changeId.length > 64) {
          throw new Error('LAN frame processor returned an invalid durable acknowledgement.')
        }
        sendJson(response, 200, {
          version: 1,
          status: acknowledgement.status,
          changeId: acknowledgement.changeId
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        const tooLarge = message.includes('exceeds the permitted size')
        sendJson(response, tooLarge ? 413 : 400, {
          error: tooLarge ? 'payload_too_large' : 'frame_rejected'
        })
      } finally {
        body?.fill(0)
        activeRequests -= 1
      }
    })()
  })

  server.maxConnections = 32
  server.requestTimeout = 15_000
  server.headersTimeout = 10_000
  server.keepAliveTimeout = 1_000

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error)
    server.once('error', onError)
    server.listen({ host: binding.address, port, exclusive: true }, () => {
      server.off('error', onError)
      resolve()
    })
  })

  return {
    address: binding.address,
    port,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve())
    })
  }
}
