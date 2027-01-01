import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import {
  selectDominantAccountCloudCheckpointV2,
  type AccountCloudCheckpointSelectionCandidate
} from '../src/main/database/sync-google-drive-account-checkpoint-v2-selection.ts'
import type { AccountCloudCheckpointV2 } from '../src/main/database/sync-google-drive-account-checkpoint-v2.ts'
import type { SyncBootstrapSnapshot } from '../src/main/database/sync-bootstrap.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const registryDigest = 'f'.repeat(64)
const registryOrigins = [
  { deviceId: localId, registrationGeneration: 1 },
  { deviceId: remoteId, registrationGeneration: 1 }
]
const entityTypes = [
  'bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'
]
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    const item = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, canonical(item[key])]))
  }
  return value
}
function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}
function candidate(localSequence: number, remoteSequence: number, checkpointId: string, createdAt: string, resetGeneration = 0, resetId: string | null = null): AccountCloudCheckpointSelectionCandidate {
  const snapshotBody: Omit<SyncBootstrapSnapshot, 'contentSha256'> = {
    protocolVersion: 1,
    snapshotId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    sourceDeviceId: localId,
    sourceLastSequence: localSequence,
    createdAt,
    profile: {
      syncId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      businessName: 'Brotherhood Movie Center',
      phone: '', email: '', address: '', registrationNumber: '',
      version: 1, updatedAt: null
    },
    businessDays: [], transactions: [], expenses: [], payments: [], tombstones: []
  }
  const snapshot = { ...snapshotBody, contentSha256: hash(snapshotBody) }
  const body: Omit<AccountCloudCheckpointV2, 'contentSha256'> = {
    protocolVersion: 2,
    checkpointId,
    workspaceId,
    registryDigest,
    resetGeneration,
    resetId,
    createdAt,
    snapshot,
    originBaselines: [
      { originDeviceId: localId, registrationGeneration: 1, highestContiguousSequence: localSequence },
      { originDeviceId: remoteId, registrationGeneration: 1, highestContiguousSequence: remoteSequence }
    ],
    schemaCompatibility: { minimum: 1, maximum: 1 },
    supportedEntityTypes: entityTypes,
    recordCounts: { businessDays: 0, transactions: 0, expenses: 0, payments: 0, tombstones: 0 }
  }
  return { checkpoint: { ...body, contentSha256: hash(body) }, registryDigest }
}
const id = (digit: string): string => digit.repeat(8) + '-' + digit.repeat(4) + '-4' + digit.repeat(3) + '-8' + digit.repeat(3) + '-' + digit.repeat(12)

test('selects a checkpoint that dominates another across every origin', () => {
  const older = candidate(12, 4, id('1'), '2026-12-26T10:00:00.000Z')
  const latest = candidate(12, 5, id('2'), '2026-12-26T09:00:00.000Z')
  const result = selectDominantAccountCloudCheckpointV2({
    workspaceId, registryDigest, registryOrigins,workspaceResetGeneration:0,workspaceResetId:null,candidates: [latest, older]
  })
  assert.equal(result.status, 'selected')
  if (result.status === 'selected') assert.equal(result.candidate, latest)
})

test('does not choose between incomparable concurrent checkpoint vectors', () => {
  const fromMain = candidate(13, 4, id('3'), '2026-12-26T12:00:00.000Z')
  const fromSandbox = candidate(12, 5, id('4'), '2026-12-26T08:00:00.000Z')
  const result = selectDominantAccountCloudCheckpointV2({
    workspaceId, registryDigest, registryOrigins,workspaceResetGeneration:0,workspaceResetId:null,candidates: [fromMain, fromSandbox]
  })
  assert.equal(result.status, 'conflict')
  if (result.status === 'conflict') assert.equal(result.maximalCheckpointIds.length, 2)
})

test('does not resolve equal vectors with different checkpoint content by timestamp', () => {
  const first = candidate(12, 5, id('5'), '2026-12-26T12:00:00.000Z')
  const second = candidate(12, 5, id('6'), '2026-12-26T08:00:00.000Z')
  const result = selectDominantAccountCloudCheckpointV2({
    workspaceId, registryDigest, registryOrigins,workspaceResetGeneration:0,workspaceResetId:null,candidates: [first, second]
  })
  assert.equal(result.status, 'conflict')
})

test('rejects a candidate whose registry digest does not match', () => {
  const item = candidate(12, 5, id('7'), '2026-12-26T10:00:00.000Z')
  item.registryDigest = 'e'.repeat(64)
  assert.throws(() => selectDominantAccountCloudCheckpointV2({
    workspaceId, registryDigest, registryOrigins,workspaceResetGeneration:0,workspaceResetId:null,candidates: [item]
  }), /registry digest/)
})

test('rejects a checkpoint with an incomplete origin vector', () => {
  const item = candidate(12, 5, id('8'), '2026-12-26T10:00:00.000Z')
  item.checkpoint.originBaselines.pop()
  const body = { ...item.checkpoint } as Record<string, unknown>
  delete body.contentSha256
  item.checkpoint.contentSha256 = hash(body)
  assert.throws(() => selectDominantAccountCloudCheckpointV2({
    workspaceId, registryDigest, registryOrigins,workspaceResetGeneration:0,workspaceResetId:null,candidates: [item]
  }), /complete account registry/)
})

test('returns no-candidates for an empty verified listing', () => {
  assert.deepEqual(selectDominantAccountCloudCheckpointV2({
    workspaceId, registryDigest, registryOrigins,workspaceResetGeneration:0,workspaceResetId:null,candidates: []
  }), { status: 'no-candidates' })
})

test('excludes immutable checkpoints from earlier workspace reset generations', () => {
  const preReset = candidate(12, 5, id('9'), '2026-12-26T10:00:00.000Z')
  const result = selectDominantAccountCloudCheckpointV2({
    workspaceId, registryDigest, registryOrigins, workspaceResetGeneration: 1,
    workspaceResetId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', candidates: [preReset]
  })
  assert.deepEqual(result, { status: 'no-candidates' })
})

test('rejects a checkpoint claiming a future reset generation', () => {
  const future = candidate(12, 5, id('a'), '2026-12-26T10:00:00.000Z', 2, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee')
  assert.throws(() => selectDominantAccountCloudCheckpointV2({
    workspaceId, registryDigest, registryOrigins, workspaceResetGeneration: 1,
    workspaceResetId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', candidates: [future]
  }), /future shared-workspace reset generation/)
})
