import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createSyncBootstrapKeyEnvelope,
  openSyncBootstrapKeyEnvelope,
  type SyncBootstrapKeyContext
} from '../src/main/database/sync-bootstrap-key-handoff.ts'

const CONTEXT: SyncBootstrapKeyContext = {
  snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  sourceCredentialId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  recipientDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  sourceLastSequence: 42,
  encryptedPackageSha256: 'd'.repeat(64)
}

test('bootstrap snapshot key round-trips only with the paired secret and exact context', () => {
  const snapshotKey = Buffer.alloc(32, 0x31)
  const pairingSecret = Buffer.alloc(32, 0x72)
  try {
    const envelope = createSyncBootstrapKeyEnvelope(snapshotKey, pairingSecret, CONTEXT)
    const recovered = openSyncBootstrapKeyEnvelope(envelope, pairingSecret, CONTEXT)
    try {
      assert.deepEqual(recovered, snapshotKey)
    } finally {
      recovered.fill(0)
      envelope.fill(0)
    }
  } finally {
    snapshotKey.fill(0)
    pairingSecret.fill(0)
  }
})

test('bootstrap key envelope rejects a different pairing secret', () => {
  const snapshotKey = Buffer.alloc(32, 0x11)
  const pairingSecret = Buffer.alloc(32, 0x22)
  const wrongSecret = Buffer.alloc(32, 0x23)
  const envelope = createSyncBootstrapKeyEnvelope(snapshotKey, pairingSecret, CONTEXT)
  try {
    assert.throws(
      () => openSyncBootstrapKeyEnvelope(envelope, wrongSecret, CONTEXT),
      /authentication failed/
    )
  } finally {
    snapshotKey.fill(0)
    pairingSecret.fill(0)
    wrongSecret.fill(0)
    envelope.fill(0)
  }
})

test('bootstrap key envelope binds recipient, source, snapshot, sequence, and package digest', () => {
  const snapshotKey = Buffer.alloc(32, 0x41)
  const pairingSecret = Buffer.alloc(32, 0x52)
  const envelope = createSyncBootstrapKeyEnvelope(snapshotKey, pairingSecret, CONTEXT)
  const mismatches: SyncBootstrapKeyContext[] = [
    { ...CONTEXT, sourceCredentialId: '11111111-1111-4111-8111-111111111111' },
    { ...CONTEXT, recipientDeviceId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' },
    { ...CONTEXT, sourceDeviceId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
    { ...CONTEXT, snapshotId: '11111111-1111-4111-8111-111111111111' },
    { ...CONTEXT, sourceLastSequence: 43 },
    { ...CONTEXT, encryptedPackageSha256: 'e'.repeat(64) }
  ]
  try {
    for (const context of mismatches) {
      assert.throws(
        () => openSyncBootstrapKeyEnvelope(envelope, pairingSecret, context),
        /does not match the expected snapshot and peer/
      )
    }
  } finally {
    snapshotKey.fill(0)
    pairingSecret.fill(0)
    envelope.fill(0)
  }
})

test('bootstrap key envelope rejects altered authenticated fields and malformed inputs', () => {
  const snapshotKey = Buffer.alloc(32, 0x61)
  const pairingSecret = Buffer.alloc(32, 0x62)
  const envelope = createSyncBootstrapKeyEnvelope(snapshotKey, pairingSecret, CONTEXT)
  try {
    const parsed = JSON.parse(envelope.toString('utf8')) as Record<string, unknown>
    parsed.authTag = Buffer.alloc(16, 0).toString('base64')
    const altered = Buffer.from(JSON.stringify(parsed), 'utf8')
    try {
      assert.throws(
        () => openSyncBootstrapKeyEnvelope(altered, pairingSecret, CONTEXT),
        /authentication failed/
      )
    } finally {
      altered.fill(0)
    }
    assert.throws(
      () => createSyncBootstrapKeyEnvelope(Buffer.alloc(31), pairingSecret, CONTEXT),
      /exactly 32 bytes/
    )
    assert.throws(
      () => createSyncBootstrapKeyEnvelope(snapshotKey, pairingSecret, {
        ...CONTEXT, recipientDeviceId: CONTEXT.sourceDeviceId
      }),
      /context is invalid/
    )
    assert.throws(
      () => openSyncBootstrapKeyEnvelope(Buffer.from('{}'), pairingSecret, CONTEXT),
      /does not match the expected snapshot and peer/
    )
  } finally {
    snapshotKey.fill(0)
    pairingSecret.fill(0)
    envelope.fill(0)
  }
})
