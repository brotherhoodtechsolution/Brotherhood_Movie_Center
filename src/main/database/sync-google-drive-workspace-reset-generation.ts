const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const HASH = /^[a-f0-9]{64}$/

/**
 * Immutable control record for a coordinated shared-workspace reset.
 * The signature is deliberately kept as opaque transport data here; callers
 * must verify it against the registered device credential before using a record.
 */
export interface GoogleDriveWorkspaceResetRecord {
  protocolVersion: 1
  workspaceId: string
  resetId: string
  generation: number
  previousGeneration: number
  registryDigest: string
  initiatorDeviceId: string
  requiredDeviceIds: readonly string[]
  createdAt: string
  signature: string
}

/** Validates the shape and exact next-generation relationship of a reset record. */
export function assertValidGoogleDriveWorkspaceResetRecord(
  record: GoogleDriveWorkspaceResetRecord,
  expected: { workspaceId: string; currentGeneration: number; activeDeviceIds: readonly string[]; allowAdditionalActiveDeviceIds?: boolean }
): void {
  if (!record || record.protocolVersion !== 1 ||
      !UUID.test(record.workspaceId) || record.workspaceId !== expected.workspaceId ||
      !UUID.test(record.resetId) ||
      !Number.isSafeInteger(record.generation) || record.generation < 1 ||
      !Number.isSafeInteger(record.previousGeneration) || record.previousGeneration < 0 ||
      record.previousGeneration !== expected.currentGeneration ||
      record.generation !== expected.currentGeneration + 1 ||
      !HASH.test(record.registryDigest) ||
      !UUID.test(record.initiatorDeviceId) ||
      typeof record.createdAt !== 'string' || !Number.isFinite(Date.parse(record.createdAt)) ||
      typeof record.signature !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(record.signature) ||
      !Array.isArray(record.requiredDeviceIds) || record.requiredDeviceIds.length < 1) {
    throw new Error('Shared-workspace reset record failed validation or does not extend the current generation.')
  }

  const required = new Set<string>()
  for (const deviceId of record.requiredDeviceIds) {
    if (!UUID.test(deviceId) || required.has(deviceId)) {
      throw new Error('Shared-workspace reset record contains an invalid or duplicate device.')
    }
    required.add(deviceId)
  }
  const active = new Set(expected.activeDeviceIds)
  const membershipMatches = expected.allowAdditionalActiveDeviceIds
    ? [...required].every(deviceId => active.has(deviceId))
    : required.size === active.size && [...active].every(deviceId => required.has(deviceId))
  if (active.size !== expected.activeDeviceIds.length ||
      [...active].some(deviceId => !UUID.test(deviceId)) || !membershipMatches) {
    throw new Error('Shared-workspace reset membership does not match the verified active-device registry.')
  }
  if (!required.has(record.initiatorDeviceId)) {
    throw new Error('The reset initiator is not included in the verified active-device membership.')
  }
}

/**
 * Returns the devices still required to acknowledge a reset. The supplied IDs
 * must already have passed signature and workspace/generation verification.
 */
export function getGoogleDriveWorkspaceResetMissingAcknowledgements(
  record: GoogleDriveWorkspaceResetRecord,
  verifiedAcknowledgedDeviceIds: readonly string[]
): string[] {
  if (!record || !Array.isArray(record.requiredDeviceIds) ||
      !Array.isArray(verifiedAcknowledgedDeviceIds)) {
    throw new Error('Shared-workspace reset acknowledgement data is invalid.')
  }
  const required = new Set(record.requiredDeviceIds)
  const acknowledged = new Set<string>()
  for (const deviceId of verifiedAcknowledgedDeviceIds) {
    if (!UUID.test(deviceId) || acknowledged.has(deviceId) || !required.has(deviceId)) {
      throw new Error('Shared-workspace reset contains a duplicate, unknown, or unverified acknowledgement.')
    }
    acknowledged.add(deviceId)
  }
  return [...required].filter(deviceId => !acknowledged.has(deviceId)).sort()
}

/** A reset is complete only after every device in its frozen membership has acknowledged it. */
export function isGoogleDriveWorkspaceResetAcknowledged(
  record: GoogleDriveWorkspaceResetRecord,
  verifiedAcknowledgedDeviceIds: readonly string[]
): boolean {
  return getGoogleDriveWorkspaceResetMissingAcknowledgements(record, verifiedAcknowledgedDeviceIds).length === 0
}

/** Validates an immutable, contiguous reset history and returns its latest generation. */
export function getLatestGoogleDriveWorkspaceResetGeneration(
  records: readonly GoogleDriveWorkspaceResetRecord[],
  workspaceId: string
): number {
  if (!UUID.test(workspaceId) || !Array.isArray(records)) {
    throw new Error('Shared-workspace reset history is invalid.')
  }
  const byGeneration = new Map<number, GoogleDriveWorkspaceResetRecord>()
  for (const record of records) {
    if (!record || record.workspaceId !== workspaceId ||
        !Number.isSafeInteger(record.generation) || record.generation < 1 ||
        byGeneration.has(record.generation)) {
      throw new Error('Shared-workspace reset history contains an invalid or duplicate generation.')
    }
    byGeneration.set(record.generation, record)
  }
  let generation = 0
  while (byGeneration.has(generation + 1)) {
    const record = byGeneration.get(generation + 1)!
    if (record.previousGeneration !== generation) {
      throw new Error('Shared-workspace reset history contains a broken generation chain.')
    }
    generation += 1
  }
  if (byGeneration.size !== generation) {
    throw new Error('Shared-workspace reset history contains a generation gap.')
  }
  return generation
}
