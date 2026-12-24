import assert from 'node:assert/strict'
import test from 'node:test'
import { validateLanPeerEndpoint } from '../src/main/database/sync-lan-https-client.ts'

test('LAN HTTPS client accepts only explicit RFC1918 IPv4 endpoints and valid ports', () => {
  assert.deepEqual(
    validateLanPeerEndpoint({ address: '192.168.1.25', port: 4444 }),
    { address: '192.168.1.25', port: 4444 }
  )
  assert.deepEqual(
    validateLanPeerEndpoint({ address: '10.20.30.40', port: 65535 }),
    { address: '10.20.30.40', port: 65535 }
  )
  assert.throws(
    () => validateLanPeerEndpoint({ address: '8.8.8.8', port: 4444 }),
    /private unicast IPv4/
  )
  assert.throws(
    () => validateLanPeerEndpoint({ address: '127.0.0.1', port: 4444 }),
    /private unicast IPv4/
  )
  assert.throws(
    () => validateLanPeerEndpoint({ address: '192.168.1.25', port: 443 }),
    /between 1024 and 65535/
  )
  assert.throws(
    () => validateLanPeerEndpoint({ address: 'peer.local', port: 4444 }),
    /explicit IPv4/
  )
})
