import { createHash } from 'node:crypto'
import type { GoogleDriveAccountDeviceRegistration } from './sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceCredentialBinding } from './sync-google-drive-account-device-credential-binding.ts'
import {
  verifyGoogleDriveAccountDeviceRetirementFinalization,
  type GoogleDriveAccountDeviceRetirementFinalization
} from './sync-google-drive-account-device-retirement-finalization.ts'
import {
  downloadGoogleDriveAccountDeviceRetirementAcknowledgement,
  listGoogleDriveAccountDeviceRetirementAcknowledgements,
  type GoogleDriveAccountDeviceRetirementAcknowledgementReference
} from './sync-google-drive-account-device-retirement-acknowledgement-transport.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

function canonical(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (typeof value === 'object' && value !== null) {
    const row = value as Record<string, unknown>
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + canonical(row[key])).join(',') + '}'
  }
  throw new Error('Retirement finalization contains an unsupported value.')
}

function digest(value: unknown): string {
  return createHash('sha256').update(canonical(value), 'utf8').digest('hex')
}

type Dependencies = {
  list: typeof listGoogleDriveAccountDeviceRetirementAcknowledgements
  download: typeof downloadGoogleDriveAccountDeviceRetirementAcknowledgement
}

/**
 * Requires one independently verified receipt from every active computer
 * except the retiring origin. Registry membership must be reconciled by the
 * caller immediately before and after this verification.
 */
export async function verifyGoogleDriveAccountDeviceRetirementAcknowledgementCoverage(input: {
  accessToken: string
  workspaceId: string
  retiredRegistration: GoogleDriveAccountDeviceRegistration
  retiredCredentialBinding: GoogleDriveAccountDeviceCredentialBinding
  finalization: GoogleDriveAccountDeviceRetirementFinalization
  activeRegistrations: GoogleDriveAccountDeviceRegistration[]
  credentialBindings: Array<{
    registration: GoogleDriveAccountDeviceRegistration
    binding: GoogleDriveAccountDeviceCredentialBinding
  }>
  fetcher?: typeof fetch
  dependencies?: Partial<Dependencies>
}): Promise<{ acknowledgedDeviceIds: ReadonlySet<string>; acknowledgementDigests: ReadonlyMap<string, string> }> {
  if (!UUID.test(input.workspaceId) ||
      input.retiredRegistration.workspaceId !== input.workspaceId ||
      input.finalization.workspaceId !== input.workspaceId ||
      input.finalization.deviceId !== input.retiredRegistration.deviceId ||
      input.finalization.registrationGeneration !== input.retiredRegistration.registrationGeneration ||
      !verifyGoogleDriveAccountDeviceRetirementFinalization({
        registration: input.retiredRegistration,
        credentialBinding: input.retiredCredentialBinding,
        finalization: input.finalization
      })) {
    throw new Error('Retirement acknowledgement coverage requires a verified matching finalization.')
  }

  const registrations = new Map<string, GoogleDriveAccountDeviceRegistration>()
  for (const registration of input.activeRegistrations) {
    if (registration.workspaceId !== input.workspaceId ||
        !UUID.test(registration.deviceId) ||
        !Number.isSafeInteger(registration.registrationGeneration) ||
        registration.registrationGeneration < 1 ||
        registrations.has(registration.deviceId)) {
      throw new Error('Active account registry membership is invalid or contains duplicate devices.')
    }
    registrations.set(registration.deviceId, registration)
  }
  const retired = registrations.get(input.retiredRegistration.deviceId)
  if (!retired || retired.registrationGeneration !== input.retiredRegistration.registrationGeneration) {
    throw new Error('The retiring computer is missing from the active registry snapshot.')
  }

  const bindings = new Map<string, GoogleDriveAccountDeviceCredentialBinding>()
  for (const item of input.credentialBindings) {
    if (item.registration.workspaceId !== input.workspaceId ||
        registrations.get(item.registration.deviceId)?.registrationGeneration !== item.registration.registrationGeneration ||
        bindings.has(item.registration.deviceId)) {
      throw new Error('Retirement acknowledgement credentials do not match the active registry snapshot.')
    }
    bindings.set(item.registration.deviceId, item.binding)
  }
  for (const registration of registrations.values()) {
    if (!bindings.has(registration.deviceId)) {
      throw new Error('An active computer has no verified signing credential; retirement coverage is incomplete.')
    }
  }

  const list = input.dependencies?.list ?? listGoogleDriveAccountDeviceRetirementAcknowledgements
  const download = input.dependencies?.download ?? downloadGoogleDriveAccountDeviceRetirementAcknowledgement
  const references: GoogleDriveAccountDeviceRetirementAcknowledgementReference[] = await list({
    accessToken: input.accessToken, workspaceId: input.workspaceId, fetcher: input.fetcher
  })
  const targetDigest = digest(input.finalization)
  const targetReferences = references.filter(reference =>
    reference.retiredDeviceId === input.retiredRegistration.deviceId &&
    reference.retiredRegistrationGeneration === input.retiredRegistration.registrationGeneration)
  if (targetReferences.some(reference => reference.finalizationId !== input.finalization.finalizationId)) {
    throw new Error('Conflicting retirement acknowledgements reference a different finalization for this device generation.')
  }
  const matching = targetReferences
  const byAcknowledger = new Map<string, GoogleDriveAccountDeviceRetirementAcknowledgementReference>()
  for (const reference of matching) {
    if (!registrations.has(reference.acknowledgingDeviceId) ||
        reference.acknowledgingDeviceId === input.retiredRegistration.deviceId ||
        registrations.get(reference.acknowledgingDeviceId)?.registrationGeneration !== reference.acknowledgingRegistrationGeneration ||
        byAcknowledger.has(reference.acknowledgingDeviceId)) {
      throw new Error('A retirement acknowledgement belongs to an unknown, retired, or duplicate computer.')
    }
    byAcknowledger.set(reference.acknowledgingDeviceId, reference)
  }

  const acknowledgedDeviceIds = new Set<string>()
  const acknowledgementDigests = new Map<string, string>()
  for (const [deviceId, registration] of registrations) {
    if (deviceId === input.retiredRegistration.deviceId) continue
    const reference = byAcknowledger.get(deviceId)
    if (!reference) {
      throw new Error('Retirement is waiting for an acknowledgement from every active computer.')
    }
    const binding = bindings.get(deviceId)
    if (!binding) throw new Error('A retirement acknowledgement signer credential is unavailable.')
    const acknowledgement = await download({
      accessToken: input.accessToken,
      reference,
      acknowledgingRegistration: registration,
      credentialBinding: binding,
      ...(input.fetcher ? { fetcher: input.fetcher } : {})
    })
    if (acknowledgement.finalizationId !== input.finalization.finalizationId ||
        acknowledgement.finalizationDigest !== targetDigest ||
        acknowledgement.finalSequence !== input.finalization.finalSequence ||
        acknowledgement.retiredDeviceId !== input.retiredRegistration.deviceId ||
        acknowledgement.retiredRegistrationGeneration !== input.retiredRegistration.registrationGeneration ||
        acknowledgement.acknowledgingDeviceId !== deviceId) {
      throw new Error('A retirement acknowledgement does not cover the exact signed finalization sequence.')
    }
    acknowledgedDeviceIds.add(deviceId)
    acknowledgementDigests.set(deviceId, reference.digest)
  }
  return { acknowledgedDeviceIds, acknowledgementDigests }
}
