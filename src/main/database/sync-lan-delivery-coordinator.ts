import { validateLanPeerEndpoint } from './sync-lan-https-client.ts'
import type { LanPeerEndpoint, LanDeliveryResult } from './sync-lan-https-client.ts'

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const MAX_CHANGES_PER_PEER = 20

export interface LanDeliveryPeer {
  peerDeviceId: string
  endpoint: LanPeerEndpoint
}

export interface LanDeliveryPeerSummary {
  peerDeviceId: string
  results: LanDeliveryResult[]
  stopReason: 'idle' | 'failed' | 'limit'
}

export interface LanDeliveryCycleResult {
  peers: LanDeliveryPeerSummary[]
  deliveredCount: number
  failedCount: number
}

export type LanDeliveryFunction = (
  peerDeviceId: string,
  endpoint: LanPeerEndpoint
) => Promise<LanDeliveryResult>

/**
 * Creates an explicitly invoked, single-flight LAN delivery coordinator.
 * It has no timer, startup hook, discovery, or persisted endpoint defaults.
 * Callers must supply the approved peer list for each cycle.
 */
export function createLanDeliveryCoordinator(deliver: LanDeliveryFunction): {
  run: (peers: readonly LanDeliveryPeer[], maxChangesPerPeer?: number) => Promise<LanDeliveryCycleResult>
  isRunning: () => boolean
} {
  if (typeof deliver !== 'function') throw new Error('A LAN delivery function is required.')
  let running = false

  return {
    isRunning: () => running,
    run: async (peers, maxChangesPerPeer = 5) => {
      if (running) throw new Error('A LAN delivery cycle is already running.')
      if (!Array.isArray(peers)) throw new Error('An explicit LAN peer list is required.')
      if (!Number.isSafeInteger(maxChangesPerPeer) ||
          maxChangesPerPeer < 1 || maxChangesPerPeer > MAX_CHANGES_PER_PEER) {
        throw new Error('LAN delivery cycle limit must be between 1 and 20 changes per peer.')
      }

      const seen = new Set<string>()
      const validatedPeers = peers.map((peer) => {
        if (!peer || typeof peer.peerDeviceId !== 'string' ||
            !UUID_PATTERN.test(peer.peerDeviceId)) {
          throw new Error('LAN delivery peer identity is invalid.')
        }
        const normalizedId = peer.peerDeviceId.toLowerCase()
        if (seen.has(normalizedId)) throw new Error('LAN delivery peer list contains a duplicate device.')
        seen.add(normalizedId)
        return {
          peerDeviceId: peer.peerDeviceId,
          endpoint: validateLanPeerEndpoint(peer.endpoint)
        }
      })

      running = true
      try {
        const summaries: LanDeliveryPeerSummary[] = []
        for (const peer of validatedPeers) {
          const results: LanDeliveryResult[] = []
          let stopReason: LanDeliveryPeerSummary['stopReason'] = 'limit'
          for (let count = 0; count < maxChangesPerPeer; count += 1) {
            const result = await deliver(peer.peerDeviceId, peer.endpoint)
            results.push(result)
            if (result.status === 'idle') {
              stopReason = 'idle'
              break
            }
            if (result.status === 'failed') {
              stopReason = 'failed'
              break
            }
          }
          summaries.push({ peerDeviceId: peer.peerDeviceId, results, stopReason })
        }
        const allResults = summaries.flatMap((summary) => summary.results)
        return {
          peers: summaries,
          deliveredCount: allResults.filter((result) => result.status === 'acknowledged').length,
          failedCount: allResults.filter((result) => result.status === 'failed').length
        }
      } finally {
        running = false
      }
    }
  }
}
