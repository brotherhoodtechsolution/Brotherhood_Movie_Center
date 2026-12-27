import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import {
  assertAccountCheckpointRegistryCompatibility,
  assertInitialAccountSnapshotPublicationAllowed,
  assertLegacyAccountSnapshotRegistryCompatibility,
  hasGoogleDriveBootstrapBusinessHistory,
  resolveAccountCheckpointReceiverState
} from '../src/main/database/sync-google-drive-account-workspace-bootstrap.ts'

test('allows the first account snapshot only when no cloud or local device history exists', () => {
  assert.doesNotThrow(() => assertInitialAccountSnapshotPublicationAllowed({
    cloudRegistrationCount: 0,
    cloudRegistryEventCount: 0,
    cloudCredentialBindingCount: 0,
    localRegistrationCount: 0
  }))
})

test('blocks initial snapshot publication when account device history exists without a snapshot', () => {
  for (const key of [
    'cloudRegistrationCount',
    'cloudRegistryEventCount',
    'cloudCredentialBindingCount',
    'localRegistrationCount'
  ] as const) {
    assert.throws(() => assertInitialAccountSnapshotPublicationAllowed({
      cloudRegistrationCount: 0,
      cloudRegistryEventCount: 0,
      cloudCredentialBindingCount: 0,
      localRegistrationCount: 0,
      [key]: 1
    }), /already has device-registration history but no compatible cloud snapshot/)
  }
})

test('default empty business profile does not create an empty cloud master', () => {
  const db = new Database(':memory:')
  try {
    initializeDatabase(db)
    runMigrations(db)
    assert.equal(hasGoogleDriveBootstrapBusinessHistory(db), false)
  } finally {
    db.close()
  }
})

test('customized business profile is preserved as initial cloud business history', () => {
  const db = new Database(':memory:')
  try {
    initializeDatabase(db)
    runMigrations(db)
    db.prepare('UPDATE business_profile SET business_name = ? WHERE id = 1').run('Brotherhood Cinema')
    assert.equal(hasGoogleDriveBootstrapBusinessHistory(db), true)
  } finally {
    db.close()
  }
})

test('refuses legacy snapshot fallback when checkpoints do not match the verified registry', () => {
  assert.throws(
    () => assertAccountCheckpointRegistryCompatibility(['a'.repeat(64)], 'b'.repeat(64)),
    /will not fall back to an older single-computer snapshot/
  )
})

test('allows checkpoint selection when at least one candidate matches the verified registry', () => {
  assert.doesNotThrow(() =>
    assertAccountCheckpointRegistryCompatibility(['a'.repeat(64), 'b'.repeat(64)], 'b'.repeat(64))
  )
})

test('allows legacy bootstrap only when no v2 checkpoints exist', () => {
  assert.doesNotThrow(() => assertAccountCheckpointRegistryCompatibility([], 'b'.repeat(64)))
})

test('allows legacy restore for a single registered source computer only', () => {
  assert.doesNotThrow(() => assertLegacyAccountSnapshotRegistryCompatibility([
    { deviceId: '11111111-1111-4111-8111-111111111111', registrationGeneration: 1 }
  ], '11111111-1111-4111-8111-111111111111'))
})

test('blocks legacy restore when the account registry contains multiple computers', () => {
  assert.throws(() => assertLegacyAccountSnapshotRegistryCompatibility([
    { deviceId: '11111111-1111-4111-8111-111111111111', registrationGeneration: 1 },
    { deviceId: '22222222-2222-4222-8222-222222222222', registrationGeneration: 1 }
  ], '11111111-1111-4111-8111-111111111111'), /does not cover the complete multi-computer account history/)
})

test('blocks legacy restore when its source is not the registered computer', () => {
  assert.throws(() => assertLegacyAccountSnapshotRegistryCompatibility([
    { deviceId: '11111111-1111-4111-8111-111111111111', registrationGeneration: 1 }
  ], '22222222-2222-4222-8222-222222222222'), /does not cover the complete multi-computer account history/)
})

test('blocks legacy restore for a later registration generation', () => {
  assert.throws(() => assertLegacyAccountSnapshotRegistryCompatibility([
    { deviceId: '11111111-1111-4111-8111-111111111111', registrationGeneration: 2 }
  ], '11111111-1111-4111-8111-111111111111'), /does not cover the complete multi-computer account history/)
})

test('allows an empty computer to restore the account checkpoint', () => {
  assert.equal(resolveAccountCheckpointReceiverState({
    hasBusinessHistory: false,
    hasPriorWorkspaceImport: false,
    isLocalDeviceRegistered: false,
    localDeviceId: '22222222-2222-4222-8222-222222222222',
    checkpointSourceDeviceId: '11111111-1111-4111-8111-111111111111'
  }), 'restore')
})

test('recognizes the original source computer without importing its own checkpoint', () => {
  assert.equal(resolveAccountCheckpointReceiverState({
    hasBusinessHistory: true,
    hasPriorWorkspaceImport: false,
    isLocalDeviceRegistered: false,
    localDeviceId: '11111111-1111-4111-8111-111111111111',
    checkpointSourceDeviceId: '11111111-1111-4111-8111-111111111111'
  }), 'already-initialized')
})

test('restores a registered device when its local business data is empty', () => {
  assert.equal(resolveAccountCheckpointReceiverState({
    hasBusinessHistory: false,
    hasPriorWorkspaceImport: false,
    isLocalDeviceRegistered: true,
    localDeviceId: '22222222-2222-4222-8222-222222222222',
    checkpointSourceDeviceId: '11111111-1111-4111-8111-111111111111'
  }), 'restore')
})

test('recognizes an already registered account device after another computer publishes a newer checkpoint', () => {
  assert.equal(resolveAccountCheckpointReceiverState({
    hasBusinessHistory: true,
    hasPriorWorkspaceImport: false,
    isLocalDeviceRegistered: true,
    localDeviceId: '22222222-2222-4222-8222-222222222222',
    checkpointSourceDeviceId: '11111111-1111-4111-8111-111111111111'
  }), 'already-initialized')
})

test('recognizes a computer that previously imported this account workspace', () => {
  assert.equal(resolveAccountCheckpointReceiverState({
    hasBusinessHistory: true,
    hasPriorWorkspaceImport: true,
    isLocalDeviceRegistered: false,
    localDeviceId: '22222222-2222-4222-8222-222222222222',
    checkpointSourceDeviceId: '11111111-1111-4111-8111-111111111111'
  }), 'already-initialized')
})

test('refuses to merge unrelated existing business records into an account workspace', () => {
  assert.throws(() => resolveAccountCheckpointReceiverState({
    hasBusinessHistory: true,
    hasPriorWorkspaceImport: false,
    isLocalDeviceRegistered: false,
    localDeviceId: '22222222-2222-4222-8222-222222222222',
    checkpointSourceDeviceId: '11111111-1111-4111-8111-111111111111'
  }), /not linked to this Google Drive workspace/)
})
