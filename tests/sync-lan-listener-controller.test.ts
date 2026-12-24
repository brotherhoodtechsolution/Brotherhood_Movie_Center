import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createLanListenerController,
  type LanListenerHandle
} from '../src/main/database/sync-lan-listener-controller.ts'
import type { LanHttpsServerOptions } from '../src/main/database/sync-lan-https-server.ts'

const options = {
  interfaceName: 'Wi-Fi',
  address: '192.168.1.20',
  port: 4444,
  tls: { key: 'key', cert: 'cert', ca: ['ca'] },
  authorizePeer: () => true,
  processFrame: async () => ({
    status: 'applied' as const,
    changeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  })
} satisfies LanHttpsServerOptions

function handle(close: () => Promise<void> = async () => undefined): LanListenerHandle {
  return { address: '192.168.1.20', port: 4444, close }
}

test('LAN listener remains stopped until explicitly started, then stops cleanly', async () => {
  let starts = 0
  let closes = 0
  const controller = createLanListenerController(
    async () => options,
    async () => {
      starts += 1
      return handle(async () => { closes += 1 })
    }
  )

  assert.deepEqual(controller.status(), { state: 'stopped' })
  assert.equal(starts, 0)
  assert.deepEqual(await controller.start(), { address: '192.168.1.20', port: 4444 })
  assert.equal(starts, 1)
  assert.deepEqual(controller.status(), {
    state: 'running',
    address: '192.168.1.20',
    port: 4444
  })
  await assert.rejects(controller.start(), /already running/)
  await controller.stop()
  assert.equal(closes, 1)
  assert.deepEqual(controller.status(), { state: 'stopped' })
  await controller.stop()
  assert.equal(closes, 1)
})

test('LAN listener returns to stopped when preparation or socket start fails', async () => {
  const preparationFailure = createLanListenerController(
    async () => { throw new Error('no approved peer') },
    async () => handle()
  )
  await assert.rejects(preparationFailure.start(), /no approved peer/)
  assert.deepEqual(preparationFailure.status(), { state: 'stopped' })

  const startFailure = createLanListenerController(
    async () => options,
    async () => { throw new Error('port unavailable') }
  )
  await assert.rejects(startFailure.start(), /port unavailable/)
  assert.deepEqual(startFailure.status(), { state: 'stopped' })
})

test('LAN listener preserves running state after close failure so stop can be retried', async () => {
  let attempts = 0
  const controller = createLanListenerController(
    async () => options,
    async () => handle(async () => {
      attempts += 1
      if (attempts === 1) throw new Error('socket close failed')
    })
  )

  await controller.start()
  await assert.rejects(controller.stop(), /socket close failed/)
  assert.deepEqual(controller.status(), {
    state: 'running',
    address: '192.168.1.20',
    port: 4444
  })
  await controller.stop()
  assert.equal(attempts, 2)
  assert.deepEqual(controller.status(), { state: 'stopped' })
})

test('LAN listener rejects overlapping lifecycle operations', async () => {
  let release: (() => void) | undefined
  const controller = createLanListenerController(
    async () => options,
    async () => {
      await new Promise<void>((resolve) => { release = resolve })
      return handle()
    }
  )

  const starting = controller.start()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(controller.status(), { state: 'starting' })
  await assert.rejects(controller.start(), /operation is already in progress/)
  await assert.rejects(controller.stop(), /operation is already in progress/)
  release?.()
  await starting
  assert.equal(controller.status().state, 'running')
})
