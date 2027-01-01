import {
  assertValidAccountCloudCheckpointV2,
  type AccountCloudCheckpointV2
} from './sync-google-drive-account-checkpoint-v2.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[a-f0-9]{64}$/

export interface AccountCloudCheckpointRegistryOrigin {
  deviceId: string
  registrationGeneration: number
}

export interface AccountCloudCheckpointSelectionCandidate {
  checkpoint: AccountCloudCheckpointV2
  /** Digest of the complete registry view independently verified by the caller. */
  registryDigest: string
}

export type AccountCloudCheckpointSelection =
  | { status: 'no-candidates' }
  | { status: 'selected'; candidate: AccountCloudCheckpointSelectionCandidate }
  | { status: 'conflict'; reason: string; maximalCheckpointIds: string[] }

function validateRegistry(origins: readonly AccountCloudCheckpointRegistryOrigin[]): Map<string, number> {
  if (!Array.isArray(origins) || origins.length < 1 || origins.length > 10_000) {
    throw new Error('Checkpoint selection requires a complete, bounded account registry.')
  }
  const registry = new Map<string, number>()
  for (const origin of origins) {
    if (!origin || typeof origin !== 'object' || !UUID.test(origin.deviceId) ||
        !Number.isSafeInteger(origin.registrationGeneration) || origin.registrationGeneration < 1 ||
        registry.has(origin.deviceId)) {
      throw new Error('Checkpoint selection received an invalid or duplicate registry origin.')
    }
    registry.set(origin.deviceId, origin.registrationGeneration)
  }
  return registry
}

function validateCandidate(
  candidate: AccountCloudCheckpointSelectionCandidate,
  workspaceId: string,
  registryDigest: string,
  registry: Map<string, number>,
  workspaceResetGeneration:number,
  workspaceResetId:string|null
): void {
  if (!candidate || typeof candidate !== 'object' || !candidate.checkpoint ||
      !SHA256.test(candidate.registryDigest) || candidate.registryDigest !== registryDigest) {
    throw new Error('Checkpoint candidate does not match the verified account registry digest.')
  }
  assertValidAccountCloudCheckpointV2(candidate.checkpoint)
  const checkpoint = candidate.checkpoint
  if (checkpoint.registryDigest !== candidate.registryDigest) {
    throw new Error('Checkpoint content and Drive registry metadata disagree.')
  }
  if(checkpoint.workspaceId!==workspaceId)throw new Error('Checkpoint candidate belongs to a different account workspace.')
  const candidateGeneration=checkpoint.resetGeneration??0,candidateResetId=checkpoint.resetId??null
  if(candidateGeneration>workspaceResetGeneration)throw new Error('Checkpoint candidate belongs to a future shared-workspace reset generation.')
  if(candidateGeneration===workspaceResetGeneration&&candidateResetId!==workspaceResetId)throw new Error('Checkpoint candidate reset identity does not match the verified shared-workspace reset.')
  if (checkpoint.originBaselines.length !== registry.size) {
    throw new Error('Checkpoint candidate does not cover the complete account registry.')
  }
  const seen = new Set<string>()
  for (const baseline of checkpoint.originBaselines) {
    const generation = registry.get(baseline.originDeviceId)
    if (generation === undefined || generation !== baseline.registrationGeneration ||
        seen.has(baseline.originDeviceId)) {
      throw new Error('Checkpoint candidate has a missing, extra, or mismatched registry origin.')
    }
    seen.add(baseline.originDeviceId)
  }
  if (seen.size !== registry.size) {
    throw new Error('Checkpoint candidate omits a registered account device.')
  }
}

function dominates(
  left: AccountCloudCheckpointV2,
  right: AccountCloudCheckpointV2
): boolean {
  const rightByOrigin = new Map(right.originBaselines.map(item => [
    item.originDeviceId, item.highestContiguousSequence
  ]))
  let strictlyAhead = false
  for (const baseline of left.originBaselines) {
    const other = rightByOrigin.get(baseline.originDeviceId)
    if (other === undefined || baseline.highestContiguousSequence < other) return false
    if (baseline.highestContiguousSequence > other) strictlyAhead = true
  }
  return strictlyAhead
}

function sameVector(left: AccountCloudCheckpointV2, right: AccountCloudCheckpointV2): boolean {
  if (left.originBaselines.length !== right.originBaselines.length) return false
  const rightByOrigin = new Map(right.originBaselines.map(item => [
    item.originDeviceId, item.highestContiguousSequence
  ]))
  return left.originBaselines.every(item =>
    rightByOrigin.get(item.originDeviceId) === item.highestContiguousSequence
  )
}

/**
 * Selects a unique maximal immutable checkpoint using per-origin sequence
 * dominance. It never chooses by timestamp, filename, upload order, or summed
 * sequence count. The caller must supply a complete registry and its verified
 * digest; this function does not claim to establish registry completeness.
 */
export function selectDominantAccountCloudCheckpointV2(input: {
  workspaceId: string
  registryDigest: string
  registryOrigins: readonly AccountCloudCheckpointRegistryOrigin[]
  candidates: readonly AccountCloudCheckpointSelectionCandidate[]
  workspaceResetGeneration:number
  workspaceResetId:string|null
}): AccountCloudCheckpointSelection {
  if(!UUID.test(input.workspaceId)||!SHA256.test(input.registryDigest)||!Number.isSafeInteger(input.workspaceResetGeneration)||input.workspaceResetGeneration<0||(input.workspaceResetGeneration===0&&input.workspaceResetId!==null)||(input.workspaceResetGeneration>0&&(typeof input.workspaceResetId!=='string'||!UUID.test(input.workspaceResetId)))) {
    throw new Error('Checkpoint selection workspace or registry digest is invalid.')
  }
  const registry = validateRegistry(input.registryOrigins)
  if (!Array.isArray(input.candidates) || input.candidates.length > 10_000) {
    throw new Error('Checkpoint candidate listing is invalid or exceeds the safe limit.')
  }
  if (input.candidates.length === 0) return { status: 'no-candidates' }

  for (const candidate of input.candidates) {
    validateCandidate(candidate,input.workspaceId,input.registryDigest,registry,input.workspaceResetGeneration,input.workspaceResetId)
  }
  const eligible=input.candidates.filter(c=>(c.checkpoint.resetGeneration??0)===input.workspaceResetGeneration)
  if(eligible.length===0)return{status:'no-candidates'}
  const maximal=eligible.filter(c=>!eligible.some(o=>o!==c&&dominates(o.checkpoint,c.checkpoint)))
  if (maximal.length === 1) return { status: 'selected', candidate: maximal[0] }

  const first = maximal[0].checkpoint
  const equivalent = maximal.every(item =>
    sameVector(first, item.checkpoint) &&
    first.contentSha256 === item.checkpoint.contentSha256
  )
  if (equivalent) {
    const candidate = [...maximal].sort((a, b) =>
      a.checkpoint.checkpointId.localeCompare(b.checkpoint.checkpointId)
    )[0]
    return { status: 'selected', candidate }
  }

  return {
    status: 'conflict',
    reason: 'Multiple incomparable or content-divergent maximal checkpoints exist. Automatic restore is paused.',
    maximalCheckpointIds: maximal.map(item => item.checkpoint.checkpointId).sort()
  }
}
