import { createHash } from 'node:crypto'

const PRODUCT_ID = 'brotherhood-movie-center'
const PROTOCOL_VERSION = 1
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const USERNAME = /^[A-Za-z0-9._-]{3,32}$/

export interface GoogleDriveAccountOwnerRecord {
  productId: typeof PRODUCT_ID
  protocolVersion: typeof PROTOCOL_VERSION
  workspaceId: string
  googleSubject: string
  administratorUsername: string
  createdAt: string
}

export interface GoogleDriveAccountOwnerCandidate {
  fileId: string
  record: GoogleDriveAccountOwnerRecord
  contentSha256: string
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return '{' + Object.keys(object).sort().map((key) =>
      JSON.stringify(key) + ':' + canonicalJson(object[key])
    ).join(',') + '}'
  }
  return JSON.stringify(value) ?? 'null'
}

export function assertValidGoogleDriveAccountOwnerRecord(value: unknown): asserts value is GoogleDriveAccountOwnerRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Google Drive workspace owner record is invalid.')
  }
  const record = value as Record<string, unknown>
  if (record.productId !== PRODUCT_ID ||
      record.protocolVersion !== PROTOCOL_VERSION ||
      typeof record.workspaceId !== 'string' || !UUID.test(record.workspaceId) ||
      typeof record.googleSubject !== 'string' ||
      record.googleSubject.length < 1 || record.googleSubject.length > 255 ||
      !/^[A-Za-z0-9._~-]+$/.test(record.googleSubject) ||
      typeof record.administratorUsername !== 'string' ||
      !USERNAME.test(record.administratorUsername) ||
      typeof record.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(record.createdAt)) ||
      new Date(record.createdAt).toISOString() !== record.createdAt ||
      Object.keys(record).sort().join(',') !==
        'administratorUsername,createdAt,googleSubject,productId,protocolVersion,workspaceId') {
    throw new Error('Google Drive workspace owner record failed validation.')
  }
}

export function createGoogleDriveAccountOwnerRecord(input: {
  workspaceId: string
  googleSubject: string
  administratorUsername: string
  createdAt: string
}): GoogleDriveAccountOwnerRecord {
  const record: GoogleDriveAccountOwnerRecord = {
    productId: PRODUCT_ID,
    protocolVersion: PROTOCOL_VERSION,
    workspaceId: input.workspaceId,
    googleSubject: input.googleSubject,
    administratorUsername: input.administratorUsername,
    createdAt: input.createdAt
  }
  assertValidGoogleDriveAccountOwnerRecord(record)
  return record
}

export function digestGoogleDriveAccountOwnerRecord(record: GoogleDriveAccountOwnerRecord): string {
  assertValidGoogleDriveAccountOwnerRecord(record)
  return createHash('sha256').update(canonicalJson(record), 'utf8').digest('hex')
}

/**
 * Identical duplicate owner records are harmless and selected deterministically.
 * Any differing owner identity is ambiguous and must stop automatic setup.
 */
export function selectGoogleDriveAccountOwnerRecord(
  candidates: readonly GoogleDriveAccountOwnerCandidate[]
): GoogleDriveAccountOwnerCandidate | null {
  if (!Array.isArray(candidates) || candidates.length > 10) {
    throw new Error('Google Drive returned too many workspace owner records.')
  }
  if (candidates.length === 0) return null
  const normalized = candidates.map((candidate) => {
    if (!candidate || typeof candidate.fileId !== 'string' ||
        !/^[A-Za-z0-9_-]{10,256}$/.test(candidate.fileId) ||
        typeof candidate.contentSha256 !== 'string' ||
        !/^[a-f0-9]{64}$/.test(candidate.contentSha256)) {
      throw new Error('Google Drive workspace owner reference is invalid.')
    }
    assertValidGoogleDriveAccountOwnerRecord(candidate.record)
    const digest = digestGoogleDriveAccountOwnerRecord(candidate.record)
    if (digest !== candidate.contentSha256) {
      throw new Error('Google Drive workspace owner record digest verification failed.')
    }
    return candidate
  })
  const first = normalized[0]
  if (!first) return null
  const identity = canonicalJson(first.record)
  if (normalized.some((candidate) => canonicalJson(candidate.record) !== identity)) {
    throw new Error('Conflicting Google Drive workspace owner records exist. Automatic setup is paused for recovery.')
  }
  const selected = [...normalized].sort((left, right) => left.fileId < right.fileId ? -1 : left.fileId > right.fileId ? 1 : 0)[0]
  return selected ?? null
}

export function assertGoogleDriveAccountOwnerMatches(input: {
  record: GoogleDriveAccountOwnerRecord
  workspaceId: string
  googleSubject: string
}): void {
  assertValidGoogleDriveAccountOwnerRecord(input.record)
  if (input.record.workspaceId !== input.workspaceId) {
    throw new Error('The Google Drive workspace owner record belongs to a different workspace.')
  }
  if (input.record.googleSubject !== input.googleSubject) {
    throw new Error('This Google account is not the registered owner of the Brotherhood Movie Center workspace.')
  }
}
