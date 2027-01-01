import type Database from 'better-sqlite3'
import {
  assertValidGoogleDriveWorkspaceResetRecord,
  getGoogleDriveWorkspaceResetMissingAcknowledgements,
  getLatestGoogleDriveWorkspaceResetGeneration,
  type GoogleDriveWorkspaceResetRecord
} from './sync-google-drive-workspace-reset-generation.ts'
import {
  listGoogleDriveWorkspaceResetRecords,
  downloadGoogleDriveWorkspaceResetRecord
} from './sync-google-drive-workspace-reset-transport.ts'
import type { GoogleDriveWorkspaceResetAcknowledgement } from './sync-google-drive-workspace-reset-acknowledgement.ts'
import {
  listGoogleDriveWorkspaceResetAcknowledgements,
  downloadGoogleDriveWorkspaceResetAcknowledgement
} from './sync-google-drive-workspace-reset-acknowledgement-transport.ts'
import {
  verifyGoogleDriveWorkspaceResetRecordWithDeviceRegistryReadOnly
} from './sync-google-drive-workspace-reset-signature.ts'
import {
  getVerifiedGoogleDriveWorkspaceResetAcknowledgedDeviceIds
} from './sync-google-drive-workspace-reset-acknowledgement-signature.ts'
import { createGoogleDriveWorkspaceResetRegistryDigest } from './sync-google-drive-workspace-reset-signature.ts'
import type { GoogleDriveWorkspaceResetAppliedAcknowledgement } from './sync-google-drive-workspace-reset-applied-acknowledgement.ts'
import { listGoogleDriveWorkspaceResetAppliedAcknowledgements, downloadGoogleDriveWorkspaceResetAppliedAcknowledgement } from './sync-google-drive-workspace-reset-applied-acknowledgement-transport.ts'
import { getVerifiedGoogleDriveWorkspaceResetAppliedDeviceIds } from './sync-google-drive-workspace-reset-applied-acknowledgement-signature.ts'

export type GoogleDriveWorkspaceResetCoordinationResult =
  | { status: 'no-reset'; generation: number }
  | { status: 'pending'; generation: number; resetId: string; missingDeviceIds: string[]; acknowledgements?: GoogleDriveWorkspaceResetAcknowledgement[]; record?: GoogleDriveWorkspaceResetRecord }
  | { status: 'ready'; generation: number; resetId: string; acknowledgedDeviceIds: string[]; acknowledgements?: GoogleDriveWorkspaceResetAcknowledgement[]; record?: GoogleDriveWorkspaceResetRecord }
  | { status: 'applying'; generation: number; resetId: string; acknowledgedDeviceIds: string[]; appliedDeviceIds: string[]; missingAppliedDeviceIds: string[]; acknowledgements: GoogleDriveWorkspaceResetAcknowledgement[]; appliedAcknowledgements: GoogleDriveWorkspaceResetAppliedAcknowledgement[]; record: GoogleDriveWorkspaceResetRecord }
  | { status: 'applied'; generation: number; resetId: string; acknowledgedDeviceIds: string[]; appliedDeviceIds: string[]; acknowledgements: GoogleDriveWorkspaceResetAcknowledgement[]; appliedAcknowledgements: GoogleDriveWorkspaceResetAppliedAcknowledgement[]; record: GoogleDriveWorkspaceResetRecord }

/**
 * Read-only coordinator. It never clears data or changes Drive records; it
 * verifies the complete immutable reset chain and all acknowledgements first.
 */
export async function inspectGoogleDriveWorkspaceReset(input: {
  db: Database.Database
  accessToken: string
  workspaceId: string
  activeDeviceIds: readonly string[]
  fetcher?: typeof fetch
}): Promise<GoogleDriveWorkspaceResetCoordinationResult> {
  const fetcher = input.fetcher ?? fetch
  const activeDeviceIds = [...input.activeDeviceIds].sort()
  createGoogleDriveWorkspaceResetRegistryDigest(activeDeviceIds)
  const references = await listGoogleDriveWorkspaceResetRecords({
    accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher
  })
  const records: GoogleDriveWorkspaceResetRecord[] = []
  for (const reference of references) {
    const record = await downloadGoogleDriveWorkspaceResetRecord({
      accessToken: input.accessToken, reference, fetcher
    })
    if (!verifyGoogleDriveWorkspaceResetRecordWithDeviceRegistryReadOnly(input.db, record)) {
      throw new Error('A shared-workspace reset record lacks a valid active initiator signature. Reset is paused.')
    }
    records.push(record)
  }
  const generation = getLatestGoogleDriveWorkspaceResetGeneration(records, input.workspaceId)
  if (generation === 0) return { status: 'no-reset', generation: 0 }

  const latest = records.find(record => record.generation === generation)
  if (!latest) throw new Error('Latest shared-workspace reset record is missing.')
  assertValidGoogleDriveWorkspaceResetRecord(latest, {
    workspaceId: input.workspaceId,
    currentGeneration: latest.previousGeneration,
    activeDeviceIds,
    allowAdditionalActiveDeviceIds: false
  })
  const frozenRegistryDigest = createGoogleDriveWorkspaceResetRegistryDigest(latest.requiredDeviceIds)
  if (latest.registryDigest !== frozenRegistryDigest) {
    throw new Error('Shared-workspace reset registry digest does not match the active device registry. Reset is paused.')
  }

  const acknowledgementReferences = await listGoogleDriveWorkspaceResetAcknowledgements({
    accessToken: input.accessToken, reset: latest, fetcher
  })
  const acknowledgements: GoogleDriveWorkspaceResetAcknowledgement[] = []
  for (const reference of acknowledgementReferences) {
    acknowledgements.push(await downloadGoogleDriveWorkspaceResetAcknowledgement({
      accessToken: input.accessToken, reset: latest, reference, fetcher
    }))
  }
  const acknowledgedDeviceIds = getVerifiedGoogleDriveWorkspaceResetAcknowledgedDeviceIds(
    input.db, latest, acknowledgements
  )
  const missingDeviceIds = getGoogleDriveWorkspaceResetMissingAcknowledgements(latest, acknowledgedDeviceIds)
  if (missingDeviceIds.length > 0) {
    const frozenMembershipMatches = activeDeviceIds.length === latest.requiredDeviceIds.length &&
      latest.requiredDeviceIds.every(deviceId => activeDeviceIds.includes(deviceId))
    if (!frozenMembershipMatches) {
      throw new Error('The active computer registry changed before every frozen member acknowledged the reset. Reset is paused.')
    }
    return { status: 'pending', generation, resetId: latest.resetId, missingDeviceIds, acknowledgements, record: latest }
  }
  const appliedReferences = await listGoogleDriveWorkspaceResetAppliedAcknowledgements({
    accessToken: input.accessToken, reset: latest, fetcher
  })
  const appliedAcknowledgements: GoogleDriveWorkspaceResetAppliedAcknowledgement[] = []
  for (const reference of appliedReferences) {
    appliedAcknowledgements.push(await downloadGoogleDriveWorkspaceResetAppliedAcknowledgement({
      accessToken: input.accessToken, reset: latest, reference, fetcher
    }))
  }
  const appliedDeviceIds = getVerifiedGoogleDriveWorkspaceResetAppliedDeviceIds(
    input.db, latest, appliedAcknowledgements
  )
  const missingAppliedDeviceIds = getGoogleDriveWorkspaceResetMissingAcknowledgements(latest, appliedDeviceIds)
  if (missingAppliedDeviceIds.length > 0) {
    return {
      status: 'applying', generation, resetId: latest.resetId,
      acknowledgedDeviceIds, appliedDeviceIds, missingAppliedDeviceIds,
      acknowledgements, appliedAcknowledgements, record: latest
    }
  }
  return {
    status: 'applied', generation, resetId: latest.resetId,
    acknowledgedDeviceIds, appliedDeviceIds,
    acknowledgements, appliedAcknowledgements, record: latest
  }
}
