import { TextDecoder } from 'node:util'
import type { LanSyncFrameHeader } from './sync-lan-protocol.ts'

export interface LanSyncChangePayload {
  changeId: string
  originDeviceId: string
  deviceSequence: number
  protocolVersion: number
  entityType: 'business_day' | 'transaction' | 'expense' | 'bill_payment' | 'business_profile'
  entitySyncId: string
  operation: 'INSERT' | 'UPDATE' | 'DELETE'
  entityVersion: number
  payload: Record<string, unknown>
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const EXPECTED_FIELDS = [
  'changeId', 'originDeviceId', 'deviceSequence', 'protocolVersion',
  'entityType', 'entitySyncId', 'operation', 'entityVersion', 'payload'
].sort()
const ENTITY_TYPES = new Set([
  'business_day', 'transaction', 'expense', 'bill_payment', 'business_profile'
])
const OPERATIONS = new Set(['INSERT', 'UPDATE', 'DELETE'])

/**
 * Decodes one decrypted LAN frame payload and binds its sync identity to the
 * authenticated outer frame. Detailed entity validation and durable replay
 * protection remain the responsibility of applyIncomingSyncChange.
 */
export function decodeLanSyncChangePayload(
  payload: Uint8Array,
  header: LanSyncFrameHeader
): LanSyncChangePayload {
  if (!(payload instanceof Uint8Array) || payload.byteLength === 0 || payload.byteLength > 1024 * 1024) {
    throw new Error('LAN sync change payload has an invalid size.')
  }

  let decoded: string
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(payload)
  } catch {
    throw new Error('LAN sync change payload is not valid UTF-8.')
  }

  let value: unknown
  try {
    value = JSON.parse(decoded)
  } catch {
    throw new Error('LAN sync change payload is not valid JSON.')
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('LAN sync change payload must be an object.')
  }

  const change = value as Record<string, unknown>
  if (Object.keys(change).sort().join(',') !== EXPECTED_FIELDS.join(',')) {
    throw new Error('LAN sync change payload has an invalid shape.')
  }
  if (typeof change.changeId !== 'string' || !UUID_PATTERN.test(change.changeId) ||
      typeof change.originDeviceId !== 'string' || !UUID_PATTERN.test(change.originDeviceId) ||
      typeof change.entitySyncId !== 'string' || !UUID_PATTERN.test(change.entitySyncId)) {
    throw new Error('LAN sync change payload has an invalid identity.')
  }
  if (change.originDeviceId.toLowerCase() !== header.senderDeviceId.toLowerCase()) {
    throw new Error('LAN sync sender does not match the authenticated frame sender.')
  }
  if (change.deviceSequence !== header.sequence) {
    throw new Error('LAN sync sequence does not match the authenticated frame sequence.')
  }
  if (change.protocolVersion !== 1 ||
      typeof change.entityType !== 'string' || !ENTITY_TYPES.has(change.entityType) ||
      typeof change.operation !== 'string' || !OPERATIONS.has(change.operation) ||
      !Number.isSafeInteger(change.deviceSequence) || Number(change.deviceSequence) < 1 ||
      !Number.isSafeInteger(change.entityVersion) || Number(change.entityVersion) < 1 ||
      !change.payload || typeof change.payload !== 'object' || Array.isArray(change.payload)) {
    throw new Error('LAN sync change payload contains unsupported protocol fields.')
  }
  const entityPayload = change.payload as Record<string, unknown>
  if (entityPayload.syncId !== change.entitySyncId || entityPayload.version !== change.entityVersion) {
    throw new Error('LAN sync entity identity or version does not match its payload.')
  }

  return change as unknown as LanSyncChangePayload
}
