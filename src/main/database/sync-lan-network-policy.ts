import { isIP } from 'node:net'
import type { NetworkInterfaceInfo } from 'node:os'

export interface LanInterfaceAddress {
  address: string
  family: 'IPv4'
  internal: boolean
}

export interface LanBindSelection {
  interfaceName: string
  address: string
  family: 'IPv4'
}

type InterfaceMap = Record<string, readonly NetworkInterfaceInfo[] | null>

/**
 * LAN binding is deliberately opt-in: callers must name one interface and one
 * exact address returned by the operating system. Wildcard, loopback,
 * link-local, public, and unsupported addresses are never accepted.
 */
export function selectPrivateLanBindAddress(
  interfaceName: string,
  address: string,
  interfaces: InterfaceMap
): LanBindSelection {
  if (typeof interfaceName !== 'string' || interfaceName.trim().length === 0 ||
      interfaceName.length > 128 || interfaceName.trim() !== interfaceName) {
    throw new Error('LAN interface name must be explicitly selected.')
  }
  if (typeof address !== 'string' || isIP(address) !== 4) {
    throw new Error('LAN binding currently supports only an exact IPv4 address.')
  }

  const octets = address.split('.').map(Number)
  const [a, b] = octets
  const isPrivate =
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)

  if (!isPrivate || a === 127 || a === 169 && b === 254 ||
      a === 0 || a >= 224 || octets.every((part) => part === 255)) {
    throw new Error('LAN binding requires a private unicast IPv4 address; public and special-use addresses are blocked.')
  }

  const entries = interfaces[interfaceName]
  if (!entries) throw new Error('Selected LAN interface is not available.')
  const match = entries.find((entry) =>
    entry.address === address && entry.family === 'IPv4' && !entry.internal
  )
  if (!match) {
    throw new Error('Selected address is not assigned to the named active LAN interface.')
  }

  return { interfaceName, address, family: 'IPv4' }
}

/** Validates a TCP port without permitting privileged or ephemeral ambiguity. */
export function validateLanPort(port: number): number {
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) {
    throw new Error('LAN port must be an integer between 1024 and 65535.')
  }
  return port
}
