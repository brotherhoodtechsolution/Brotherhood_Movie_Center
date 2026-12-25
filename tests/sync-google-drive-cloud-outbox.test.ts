import assert from 'node:assert/strict'
import test from 'node:test'
import { mapLocalQueueRowToCloudChange } from '../src/main/database/sync-google-drive-cloud-outbox.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const deviceId = '11111111-1111-4111-8111-111111111111'
const row = {
  id: '0123456789abcdef0123456789abcdef',
  origin_device_id: deviceId,
  device_sequence: 7,
  protocol_version: 1,
  entity_type: 'transaction',
  entity_sync_id: '22222222-2222-4222-8222-222222222222',
  operation: 'INSERT',
  entity_version: 1,
  payload: JSON.stringify({ syncId: '22222222-2222-4222-8222-222222222222', version: 1, amountPaid: 25 }),
  created_at: '2026-12-25 10:00:00'
}

test('maps a local journal row into the account cloud journal envelope', () => {
  const result = mapLocalQueueRowToCloudChange(row, workspaceId, deviceId)
  assert.equal(result.changeId, row.id)
  assert.equal(result.originDeviceId, deviceId)
  assert.equal(result.deviceSequence, 7)
  assert.equal(result.createdAt, '2026-12-25T10:00:00.000Z')
  assert.equal(result.payload.amountPaid, 25)
})

test('rejects legacy unsequenced rows instead of silently publishing them', () => {
  assert.throws(() => mapLocalQueueRowToCloudChange({ ...row, device_sequence: 0 }, workspaceId, deviceId), /invalid cloud publication metadata/)
})

test('rejects a queue row attributed to another device', () => {
  assert.throws(() => mapLocalQueueRowToCloudChange({ ...row, origin_device_id: '44444444-4444-4444-8444-444444444444' }, workspaceId, deviceId), /invalid cloud publication metadata/)
})

test('rejects payloads whose entity identity or version disagrees with queue metadata', () => {
  assert.throws(() => mapLocalQueueRowToCloudChange({ ...row, payload: JSON.stringify({ syncId: row.entity_sync_id, version: 2 }) }, workspaceId, deviceId), /payload identity or version/)
})
