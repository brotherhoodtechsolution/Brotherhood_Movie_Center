import assert from 'node:assert/strict'
import test from 'node:test'
import type { NetworkInterfaceInfo } from 'node:os'
import {
  selectPrivateLanBindAddress,
  validateLanPort
} from '../src/main/database/sync-lan-network-policy.ts'

function address(
  value: string,
  internal = false
): NetworkInterfaceInfo {
  return {
    address: value,
    netmask: '255.255.255.0',
    family: 'IPv4',
    mac: '00:11:22:33:44:55',
    internal,
    cidr: value + '/24'
  }
}

test('LAN binding requires an exact private IPv4 address on the named interface', () => {
  const interfaces = {
    Ethernet: [address('192.168.10.25')],
    WiFi: [address('10.20.30.40')],
    Loopback: [address('127.0.0.1', true)]
  }
  assert.deepEqual(
    selectPrivateLanBindAddress('Ethernet', '192.168.10.25', interfaces),
    { interfaceName: 'Ethernet', address: '192.168.10.25', family: 'IPv4' }
  )
  assert.deepEqual(
    selectPrivateLanBindAddress('WiFi', '10.20.30.40', interfaces),
    { interfaceName: 'WiFi', address: '10.20.30.40', family: 'IPv4' }
  )
})

test('LAN binding rejects public, wildcard, loopback and link-local addresses', () => {
  const interfaces = { Ethernet: [address('192.168.10.25')] }
  for (const ip of [
    '0.0.0.0',
    '127.0.0.1',
    '169.254.10.20',
    '8.8.8.8',
    '224.0.0.1',
    '255.255.255.255'
  ]) {
    assert.throws(
      () => selectPrivateLanBindAddress('Ethernet', ip, interfaces),
      /private unicast IPv4/
    )
  }
})

test('LAN binding rejects implicit, mismatched and unavailable interfaces', () => {
  const interfaces = {
    Ethernet: [address('192.168.10.25')],
    Loopback: [address('127.0.0.1', true)]
  }
  assert.throws(
    () => selectPrivateLanBindAddress('', '192.168.10.25', interfaces),
    /explicitly selected/
  )
  assert.throws(
    () => selectPrivateLanBindAddress('Ethernet', '192.168.10.26', interfaces),
    /not assigned/
  )
  assert.throws(
    () => selectPrivateLanBindAddress('Loopback', '127.0.0.1', interfaces),
    /private unicast IPv4/
  )
  assert.throws(
    () => selectPrivateLanBindAddress('Missing', '192.168.10.25', interfaces),
    /not available/
  )
  assert.throws(
    () => selectPrivateLanBindAddress('Ethernet', 'fe80::1', interfaces),
    /only an exact IPv4/
  )
})

test('LAN ports reject privileged, non-integer and out-of-range values', () => {
  assert.equal(validateLanPort(38443), 38443)
  for (const port of [0, 443, 1023, 65536, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => validateLanPort(port), /between 1024 and 65535/)
  }
})
