import type Database from 'better-sqlite3'
import {readLocalGoogleDriveWorkspaceResetState,recordImportedGoogleDriveWorkspaceResetState} from './sync-google-drive-workspace-reset-local-state.ts'
import {
  importSyncBootstrapSnapshot,
  type SyncBootstrapImportResult
} from './sync-bootstrap.ts'
import {
  assertValidAccountCloudCheckpointV2,
  type AccountCloudCheckpointV2
} from './sync-google-drive-account-checkpoint-v2.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[a-f0-9]{64}$/

export interface AccountCheckpointRegistryOrigin {
  deviceId: string
  registrationGeneration: number
}

/**
 * Imports a selected v2 checkpoint into a genuinely empty account receiver.
 * The business snapshot and every per-origin cursor are committed atomically.
 */
export function importGoogleDriveAccountCheckpointV2(input: {
  db: Database.Database
  checkpoint: AccountCloudCheckpointV2
  workspaceId: string
  registryDigest: string
  workspaceResetGeneration:number
  workspaceResetId:string|null
  registryOrigins: readonly AccountCheckpointRegistryOrigin[]
  driveFileId: string
  fileSha256: string
  onImported?: () => void
}): SyncBootstrapImportResult & { checkpointId: string; importedOriginCount: number } {
  assertValidAccountCloudCheckpointV2(input.checkpoint)
  if(!UUID.test(input.workspaceId)||input.checkpoint.workspaceId!==input.workspaceId||!Number.isSafeInteger(input.workspaceResetGeneration)||input.workspaceResetGeneration<0||(input.workspaceResetGeneration===0&&input.workspaceResetId!==null)||(input.workspaceResetGeneration>0&&(typeof input.workspaceResetId!=='string'||!UUID.test(input.workspaceResetId)))||(input.checkpoint.resetGeneration??0)!==input.workspaceResetGeneration||(input.checkpoint.resetId??null)!==input.workspaceResetId||
      !SHA256.test(input.registryDigest) || input.checkpoint.registryDigest !== input.registryDigest ||
      !/^[A-Za-z0-9_-]{10,256}$/.test(input.driveFileId) || !SHA256.test(input.fileSha256)) {
    throw new Error('Selected account checkpoint does not match the verified workspace or transport metadata.')
  }
  if (!Array.isArray(input.registryOrigins) || input.registryOrigins.length < 1 ||
      input.registryOrigins.length > 10_000) {
    throw new Error('Account checkpoint import requires a complete verified device registry.')
  }
  const registry = new Map<string, number>()
  for (const origin of input.registryOrigins) {
    if (!origin || !UUID.test(origin.deviceId) ||
        !Number.isSafeInteger(origin.registrationGeneration) || origin.registrationGeneration < 1 ||
        registry.has(origin.deviceId)) {
      throw new Error('Account checkpoint import received an invalid or duplicate registry origin.')
    }
    registry.set(origin.deviceId, origin.registrationGeneration)
  }
  if (input.checkpoint.originBaselines.length !== registry.size) {
    throw new Error('Selected account checkpoint does not cover every registered computer.')
  }
  for (const baseline of input.checkpoint.originBaselines) {
    if (registry.get(baseline.originDeviceId) !== baseline.registrationGeneration) {
      throw new Error('Selected account checkpoint has a missing or mismatched computer baseline.')
    }
  }
  const localReset=readLocalGoogleDriveWorkspaceResetState(input.db,input.workspaceId)
  if(localReset.generation>input.workspaceResetGeneration||(localReset.generation===input.workspaceResetGeneration&&localReset.resetId!==input.workspaceResetId))throw new Error('Selected account checkpoint would roll back or conflict with the local workspace reset generation.')
  const imported=importSyncBootstrapSnapshot(input.db,input.checkpoint.snapshot,undefined,{workspaceId:input.workspaceId,driveFileId:input.driveFileId,fileSha256:input.fileSha256,originBaselines:input.checkpoint.originBaselines,onImported:()=>{if(localReset.generation===0&&input.workspaceResetGeneration>0)recordImportedGoogleDriveWorkspaceResetState(input.db,{workspaceId:input.workspaceId,generation:input.workspaceResetGeneration,resetId:input.workspaceResetId});input.onImported?.()}})
  return {
    ...imported,
    checkpointId: input.checkpoint.checkpointId,
    importedOriginCount: input.checkpoint.originBaselines.length
  }
}
