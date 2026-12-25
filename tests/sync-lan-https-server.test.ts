import assert from 'node:assert/strict'
import test from 'node:test'
import { validateLanMutualTlsConfiguration } from '../src/main/database/sync-lan-https-server.ts'

const tls = {
  key: Buffer.from('test private key'),
  cert: Buffer.from('test server certificate'),
  ca: [Buffer.from('trusted client CA')]
}
const authorizePeer = (): boolean => true
const processFrame = async (): Promise<{
  status: 'applied'
  changeId: string
}> => ({ status: 'applied', changeId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' })

test('LAN mutual TLS requires server key, server certificate and trusted client CA', () => {
  assert.doesNotThrow(() => validateLanMutualTlsConfiguration(tls, authorizePeer, processFrame))
  assert.throws(
    () => validateLanMutualTlsConfiguration({ ...tls, key: Buffer.alloc(0) }, authorizePeer, processFrame),
    /server key, certificate, and trusted client CA/
  )
  assert.throws(
    () => validateLanMutualTlsConfiguration({ ...tls, cert: '' }, authorizePeer, processFrame),
    /server key, certificate, and trusted client CA/
  )
  assert.throws(
    () => validateLanMutualTlsConfiguration({ ...tls, ca: [] }, authorizePeer, processFrame),
    /server key, certificate, and trusted client CA/
  )
})

test('LAN mutual TLS rejects oversized or excessive CA material', () => {
  assert.throws(
    () => validateLanMutualTlsConfiguration({
      ...tls,
      ca: Array.from({ length: 5 }, () => Buffer.from('CA'))
    }, authorizePeer, processFrame),
    /server key, certificate, and trusted client CA/
  )
  assert.throws(
    () => validateLanMutualTlsConfiguration({
      ...tls,
      key: Buffer.alloc(128 * 1024 + 1)
    }, authorizePeer, processFrame),
    /server key, certificate, and trusted client CA/
  )
})

test('LAN mutual TLS requires active-peer authorization and durable frame processing', () => {
  assert.throws(
    () => validateLanMutualTlsConfiguration(tls, undefined as never, processFrame),
    /peer authorization and durable frame processing/
  )
  assert.throws(
    () => validateLanMutualTlsConfiguration(tls, authorizePeer, undefined as never),
    /peer authorization and durable frame processing/
  )
})
