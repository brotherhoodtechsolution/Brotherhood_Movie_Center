import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createLanDeliveryCoordinator,
  type LanDeliveryFunction,
  type LanDeliveryPeer
} from '../src/main/database/sync-lan-delivery-coordinator.ts'
import type { LanDeliveryResult } from '../src/main/database/sync-lan-https-client.ts'

const PEER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const PEER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const peers: LanDeliveryPeer[] = [
  { peerDeviceId: PEER_A, endpoint: { address: '192.168.1.20', port: 4444 } },
  { peerDeviceId: PEER_B, endpoint: { address: '10.0.0.20', port: 4444 } }
]

function acknowledged(id: string): LanDeliveryResult {
  return { status: 'acknowledged', changeId: id, peerDeviceId: PEER_A }
}

test('LAN coordinator delivers serially, stops at idle, and summarizes acknowledgements', async () => {
  const calls: string[] = []
  const deliver: LanDeliveryFunction = async (peerId) => {
    calls.push(peerId)
    if (peerId === PEER_A && calls.filter((id) => id === PEER_A).length === 1) return acknowledged('one')
    if (peerId === PEER_A) return { status: 'idle' }
    return { status: 'idle' }
  }
  const result = await createLanDeliveryCoordinator(deliver).run(peers, 4)
  assert.deepEqual(calls, [PEER_A, PEER_A, PEER_B])
  assert.equal(result.deliveredCount, 1)
  assert.equal(result.failedCount, 0)
  assert.equal(result.peers[0].stopReason, 'idle')
})

test('LAN coordinator stops retrying a peer after its first failed delivery', async () => {
  let calls = 0
  const result = await createLanDeliveryCoordinator(async (peerId) => {
    calls += 1
    return { status: 'failed', changeId: 'change', peerDeviceId: peerId, error: 'offline' }
  }).run([peers[0]], 10)
  assert.equal(calls, 1)
  assert.equal(result.failedCount, 1)
  assert.equal(result.peers[0].stopReason, 'failed')
})

test('LAN coordinator rejects duplicate peers, invalid endpoints, and excessive batch limits', async () => {
  const coordinator = createLanDeliveryCoordinator(async (peerId) => {
    assert.ok(peerId)
    return { status: 'idle' }
  })
  await assert.rejects(coordinator.run([peers[0], peers[0]]), /duplicate device/)
  await assert.rejects(coordinator.run([{ ...peers[0], endpoint: { address: '8.8.8.8', port: 4444 } }]), /private unicast/)
  await assert.rejects(coordinator.run(peers, 21), /between 1 and 20/)
})

test('LAN coordinator rejects overlapping cycles and releases its lock after completion', async () => {
  let release: ((value: LanDeliveryResult) => void) | undefined
  const coordinator = createLanDeliveryCoordinator(() => new Promise((resolve) => { release = resolve }))
  const first = coordinator.run([peers[0]], 1)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(coordinator.isRunning(), true)
  await assert.rejects(coordinator.run([peers[1]], 1), /already running/)
  release?.({ status: 'idle' })
  await first
  assert.equal(coordinator.isRunning(), false)
})
