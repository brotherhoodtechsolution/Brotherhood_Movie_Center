import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import test from 'node:test'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { syncFoundationMigration } from '../src/main/database/migrations/001_sync_foundation.ts'
import { unpaidBillsMigration } from '../src/main/database/migrations/002_unpaid_bills.ts'
import { userRolesMigration } from '../src/main/database/migrations/003_user_roles.ts'
import { localSyncJournalMigration } from '../src/main/database/migrations/004_local_sync_journal.ts'
import { immutableBillPaymentsMigration } from '../src/main/database/migrations/005_immutable_bill_payments.ts'
import { durableSyncTombstonesMigration } from '../src/main/database/migrations/006_durable_sync_tombstones.ts'
import { syncApplyContextMigration } from '../src/main/database/migrations/007_sync_apply_context.ts'
import { genericSyncConflictsMigration } from '../src/main/database/migrations/008_generic_sync_conflicts.ts'
import { syncInboxFingerprintMigration } from '../src/main/database/migrations/009_sync_inbox_fingerprint.ts'
import { openingPaidBalanceMigration } from '../src/main/database/migrations/010_opening_paid_balance.ts'
import { syncBootstrapManifestMigration } from '../src/main/database/migrations/011_sync_bootstrap_manifest.ts'
import { deviceCredentialsMigration } from '../src/main/database/migrations/012_device_credentials.ts'
import { manualOrdersMigration } from '../src/main/database/migrations/013_manual_orders.ts'
import { lanTlsCaTrustMigration } from '../src/main/database/migrations/014_lan_tls_ca_trust.ts'
import { syncPeerDeliveryMigration } from '../src/main/database/migrations/015_sync_peer_delivery.ts'
import { lanPeerEndpointMigration } from '../src/main/database/migrations/016_lan_peer_endpoints.ts'
import { syncBootstrapReviewLedgerMigration } from '../src/main/database/migrations/017_sync_bootstrap_review_ledger.ts'
import { syncBootstrapReceiverReviewMigration } from '../src/main/database/migrations/018_sync_bootstrap_receiver_review.ts'
import { syncBootstrapSourceCredentialMigration } from '../src/main/database/migrations/019_sync_bootstrap_source_credential.ts'
import { syncBootstrapFinalizationLedgerMigration } from '../src/main/database/migrations/020_sync_bootstrap_finalization_ledger.ts'
import { syncBootstrapFinalizationReadyAckMigration } from '../src/main/database/migrations/021_sync_bootstrap_finalization_ready_ack.ts'
import { syncBootstrapExportRecoveryMigration } from '../src/main/database/migrations/022_sync_bootstrap_export_recovery.ts'
import { syncBootstrapFinalizationDeliveryMigration } from '../src/main/database/migrations/023_sync_bootstrap_finalization_delivery.ts'

const migrations = [
  syncFoundationMigration,
  unpaidBillsMigration,
  userRolesMigration,
  localSyncJournalMigration,
  immutableBillPaymentsMigration,
  durableSyncTombstonesMigration,
  syncApplyContextMigration,
  genericSyncConflictsMigration,
  syncInboxFingerprintMigration,
  openingPaidBalanceMigration,
  syncBootstrapManifestMigration,
  deviceCredentialsMigration,
  manualOrdersMigration,
  lanTlsCaTrustMigration,
  syncPeerDeliveryMigration,
  lanPeerEndpointMigration,
  syncBootstrapReviewLedgerMigration,
  syncBootstrapReceiverReviewMigration,
  syncBootstrapSourceCredentialMigration,
  syncBootstrapFinalizationLedgerMigration,
  syncBootstrapFinalizationReadyAckMigration,
  syncBootstrapExportRecoveryMigration,
  syncBootstrapFinalizationDeliveryMigration
]

import {
  ensureLocalDeviceSigningKey,
  type SecureStorageAdapter
} from '../src/main/database/sync-device-key-storage.ts'
import { storeBootstrapPairingSecret } from '../src/main/database/sync-bootstrap-pairing-secret.ts'
import { createAndUploadGoogleDriveBootstrapPackage } from '../src/main/database/sync-google-drive-bootstrap-source.ts'
import { importNextGoogleDriveBootstrapPackage } from '../src/main/database/sync-google-drive-bootstrap-receiver.ts'
import {
  advanceGoogleDriveBootstrapReceiverFinalization,
  advanceGoogleDriveBootstrapSourceFinalization,
  confirmGoogleDriveBootstrapImportReview
} from '../src/main/database/sync-google-drive-bootstrap-finalization.ts'

const sourceDeviceId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const recipientDeviceId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
let snapshotId = ''
const folderId = 'folder_123456789'
const sourceLastSequence = 17
const refreshToken = 'refresh_token_value_long_enough_for_google_oauth'
const accessToken = 'new_google_access_token_value_long_enough'

const safeStorage: SecureStorageAdapter = {
  isAsyncEncryptionAvailable: async () => true,
  // The CI runner is Linux, so exercise the same protected keyring policy as its runtime.
  getSelectedStorageBackend: () => 'gnome_libsecret',
  encryptStringAsync: async (value) => Buffer.from(value, 'utf8'),
  decryptStringAsync: async (value) => ({ result: value.toString('utf8'), shouldReEncrypt: false })
}

function createDatabase(deviceId: string): Database.Database {
  const db = new Database(':memory:')
  initializeDatabase(db)
  db.prepare("INSERT OR REPLACE INTO app_settings(setting_key, setting_value) VALUES ('sync_device_id', ?)").run(deviceId)
  for (const migration of migrations) migration.up(db)
  db.prepare("INSERT OR REPLACE INTO app_settings(setting_key, setting_value) VALUES ('google_drive_refresh_token_encrypted', ?)")
    .run(Buffer.from(refreshToken, 'utf8').toString('base64'))
  return db
}

function registerPeerCredential(
  db: Database.Database,
  deviceId: string,
  credentialId: string,
  publicKeyDerBase64: string
): void {
  const fingerprint = createHash('sha256')
    .update(Buffer.from(publicKeyDerBase64, 'base64'))
    .digest('hex')
  db.prepare(`
    INSERT INTO device_credentials(
      credential_id, device_id, algorithm, public_key_der_base64,
      key_fingerprint_sha256, status, activated_at
    ) VALUES (?, ?, 'Ed25519', ?, ?, 'active', CURRENT_TIMESTAMP)
  `).run(credentialId, deviceId, publicKeyDerBase64, fingerprint)
}

function createDriveTransport(): typeof fetch {
  const files = new Map<string, {
    metadata: Record<string, unknown>
    bytes: Buffer
  }>()
  let nextId = 1
  const sessions = new Map<string, { metadata: Record<string, unknown>; bytes: Buffer; total: number }>()

  return async (input, init) => {
    const url = new URL(String(input))
    const method = init?.method ?? 'GET'

    if (url.hostname === 'oauth2.googleapis.com' && url.pathname.endsWith('/token')) {
      return new Response(JSON.stringify({
        access_token: accessToken,
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive.appdata'
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    if (url.hostname === 'www.googleapis.com' && url.pathname === '/drive/v3/files' && method === 'GET') {
      const query = url.searchParams.get('q') ?? ''
      const propertyFilters = [...query.matchAll(/appProperties has \{ key='([^']+)' and value='([^']+)' \}/g)]
        .map((match) => [match[1], match[2]] as const)
      const parentMatch = /'([^']+)' in parents/.exec(query)
      const parentId = parentMatch?.[1]
      const matches = [...files.values()]
        .map((item) => item.metadata)
        .filter((metadata) => {
          const properties = metadata.appProperties as Record<string, string>
          const parents = metadata.parents as string[] | undefined
          return (!parentId || parents?.includes(parentId) === true) &&
            propertyFilters.every(([key, value]) => properties[key] === value)
        })
      return new Response(JSON.stringify({ files: matches }), {
        status: 200, headers: { 'content-type': 'application/json' }
      })
    }

    if (url.hostname === 'www.googleapis.com' && url.pathname === '/upload/drive/v3/files' && method === 'POST' && url.searchParams.get('uploadType') === 'resumable') {
      const metadata = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      const sessionId = 'session_' + String(nextId++).padStart(8, '0')
      const total = Number(new Headers(init?.headers).get('x-upload-content-length'))
      sessions.set(sessionId, { metadata, bytes: Buffer.alloc(0), total })
      return new Response(null, { status: 200, headers: { location: 'https://www.googleapis.com/upload/' + sessionId } })
    }

    const sessionMatch = /^\/upload\/(session_[A-Za-z0-9_-]+)$/.exec(url.pathname)
    if (url.hostname === 'www.googleapis.com' && sessionMatch && method === 'PUT') {
      const session = sessions.get(sessionMatch[1])
      if (!session) return new Response('expired', { status: 410 })
      const range = new Headers(init?.headers).get('content-range') ?? ''
      if (range.startsWith('bytes */')) {
        return new Response(null, { status: 308, headers: session.bytes.length ? { range: 'bytes=0-' + (session.bytes.length - 1) } : {} })
      }
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range)
      assert.ok(match, 'resumable upload must include a valid content range')
      const start = Number(match[1]), end = Number(match[2]), total = Number(match[3])
      assert.equal(start, session.bytes.length)
      assert.equal(total, session.total)
      const chunk = Buffer.from(init?.body as Uint8Array)
      assert.equal(chunk.length, end - start + 1)
      session.bytes = Buffer.concat([session.bytes, chunk])
      if (session.bytes.length < session.total) {
        return new Response(null, { status: 308, headers: { range: 'bytes=0-' + (session.bytes.length - 1) } })
      }
      assert.equal(session.bytes.length, session.total)
      const id = 'drivefile_' + String(nextId++).padStart(8, '0')
      const properties = session.metadata.appProperties as Record<string, string>
      const storedMetadata = { ...session.metadata, id, size: String(session.bytes.length), createdTime: '2026-12-25T10:00:00.000Z', appProperties: properties }
      files.set(id, { metadata: storedMetadata, bytes: Buffer.from(session.bytes) })
      return new Response(JSON.stringify(storedMetadata), { status: 200, headers: { 'content-type': 'application/json' } })
    }

    if (url.hostname === 'www.googleapis.com' && url.pathname === '/upload/drive/v3/files' && method === 'POST') {
      const body = Buffer.from(init?.body as Uint8Array)
      const contentType = new Headers(init?.headers).get('content-type') ?? ''
      const boundary = /boundary=([^;]+)/.exec(contentType)?.[1]
      assert.ok(boundary, 'multipart upload must include a boundary')
      const separator = Buffer.from('\r\n\r\n')
      const firstHeadersEnd = body.indexOf(separator)
      assert.ok(firstHeadersEnd >= 0)
      const metadataEnd = body.indexOf(Buffer.from('\r\n--' + boundary), firstHeadersEnd + separator.length)
      assert.ok(metadataEnd > firstHeadersEnd)
      const metadata = JSON.parse(body.subarray(firstHeadersEnd + separator.length, metadataEnd).toString('utf8')) as Record<string, unknown>
      const secondHeadersEnd = body.indexOf(separator, metadataEnd + boundary.length + 4)
      assert.ok(secondHeadersEnd >= 0)
      const bytesStart = secondHeadersEnd + separator.length
      const closingBoundary = Buffer.from('\r\n--' + boundary + '--')
      assert.deepEqual(body.subarray(body.length - closingBoundary.length), closingBoundary)
      const bytes = Buffer.from(body.subarray(bytesStart, body.length - closingBoundary.length))
      const id = 'drivefile_' + String(nextId++).padStart(8, '0')
      const properties = metadata.appProperties as Record<string, string>
      const storedMetadata = {
        ...metadata,
        id,
        size: String(bytes.length),
        createdTime: '2026-12-25T10:00:00.000Z',
        appProperties: properties
      }
      files.set(id, { metadata: storedMetadata, bytes })
      return new Response(JSON.stringify(storedMetadata), {
        status: 200, headers: { 'content-type': 'application/json' }
      })
    }

    const mediaMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname)
    if (url.hostname === 'www.googleapis.com' && mediaMatch && url.searchParams.get('alt') === 'media') {
      const item = files.get(decodeURIComponent(mediaMatch[1]))
      if (!item) return new Response('not found', { status: 404 })
      return new Response(item.bytes, {
        status: 200,
        headers: { 'content-length': String(item.bytes.length) }
      })
    }

    throw new Error('Unexpected simulated Google Drive request: ' + method + ' ' + url.toString())
  }
}

function getPeerReadiness(db: Database.Database, peerDeviceId: string): string {
  return (db.prepare(
    'SELECT bootstrap_status FROM sync_peer_delivery_state WHERE peer_device_id = ?'
  ).get(peerDeviceId) as { bootstrap_status: string }).bootstrap_status
}

test('two migrated devices complete the signed Google Drive bootstrap handshake without early readiness', async () => {
  const sourceDb = createDatabase(sourceDeviceId)
  const recipientDb = createDatabase(recipientDeviceId)
  const sourceDirectory = mkdtempSync(join(tmpdir(), 'bmc-bootstrap-source-'))
  const recipientDirectory = mkdtempSync(join(tmpdir(), 'bmc-bootstrap-recipient-'))
  const fetcher = createDriveTransport()

  try {
    sourceDb.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Approved receiver', 'active')")
      .run(recipientDeviceId)
    recipientDb.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Approved source', 'active')")
      .run(sourceDeviceId)

    const sourceIdentity = await ensureLocalDeviceSigningKey(sourceDb, safeStorage, sourceDirectory, 'win32')
    const recipientIdentity = await ensureLocalDeviceSigningKey(recipientDb, safeStorage, recipientDirectory, 'win32')
    registerPeerCredential(sourceDb, recipientDeviceId, recipientIdentity.credentialId, recipientIdentity.publicKeyDerBase64)
    registerPeerCredential(recipientDb, sourceDeviceId, sourceIdentity.credentialId, sourceIdentity.publicKeyDerBase64)

    sourceDb.prepare("INSERT OR IGNORE INTO sync_state(device_id, sync_status) VALUES (?, 'idle')")
      .run(recipientDeviceId)
    recipientDb.prepare("INSERT OR IGNORE INTO sync_state(device_id, sync_status) VALUES (?, 'idle')")
      .run(sourceDeviceId)
    sourceDb.prepare('UPDATE sync_state SET sync_status = ? WHERE device_id IN (?, ?)')
      .run('idle', sourceDeviceId, recipientDeviceId)
    recipientDb.prepare('UPDATE sync_state SET sync_status = ? WHERE device_id IN (?, ?)')
      .run('idle', recipientDeviceId, sourceDeviceId)

    const sourceDay = sourceDb.prepare(`
      INSERT INTO business_days(
        ethiopian_year, ethiopian_month, ethiopian_day, gregorian_date,
        sync_id, version, updated_at
      ) VALUES (2018, 1, 1, '2025-09-11', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', 1, '2025-09-11T00:00:00.000Z')
    `).run()
    sourceDb.prepare(`
      INSERT INTO daily_transactions(
        business_day_id, entry_order, category, unit, price, customer_name,
        amount_paid, opening_paid_balance, sync_id, version, updated_at, deleted_at
      ) VALUES (?, 1, 'series_movies', 2, 25, 'Bootstrap sample customer',
        0, 0, 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 1, '2025-09-11T00:00:00.000Z', NULL)
    `).run(Number(sourceDay.lastInsertRowid))
    // Model a source that has already committed earlier changes; the bootstrap
    // snapshot must carry these rows without replaying them as receiver outbox events.
    sourceDb.prepare('UPDATE sync_device_counters SET next_sequence = ? WHERE device_id = ?')
      .run(sourceLastSequence, sourceDeviceId)

    const pairingSecret = Buffer.alloc(32, 42)
    await storeBootstrapPairingSecret(
      sourceDb, safeStorage, recipientDeviceId, recipientIdentity.keyFingerprint, pairingSecret, 'win32'
    )
    await storeBootstrapPairingSecret(
      recipientDb, safeStorage, sourceDeviceId, sourceIdentity.keyFingerprint, pairingSecret, 'win32'
    )
    pairingSecret.fill(0)

    const base = {
      safeStorage,
      folderId,
      platform: 'win32' as NodeJS.Platform,
      fetcher
    }
    const receiverInput = {
      ...base,
      db: recipientDb,
      storageDirectory: recipientDirectory,
      sourceDeviceId
    }
    const sourceInput = {
      ...base,
      db: sourceDb,
      storageDirectory: sourceDirectory,
      recipientDeviceId
    }

    const uploaded = await createAndUploadGoogleDriveBootstrapPackage(sourceInput)
    snapshotId = uploaded.snapshotId
    assert.equal(uploaded.file.recipientDeviceId, recipientDeviceId)
    assert.equal(uploaded.file.sourceDeviceId, sourceDeviceId)
    assert.equal(uploaded.file.sourceLastSequence, sourceLastSequence)
    assert.equal(getPeerReadiness(sourceDb, recipientDeviceId), 'pending')

    const importedSnapshot = await importNextGoogleDriveBootstrapPackage(receiverInput)
    assert.ok(importedSnapshot)
    assert.equal(importedSnapshot.snapshotId, snapshotId)
    assert.equal(importedSnapshot.businessDays, 1)
    assert.equal(importedSnapshot.transactions, 1)
    assert.deepEqual(recipientDb.prepare(
      'SELECT category, unit, price, customer_name FROM daily_transactions'
    ).get(), {
      category: 'series_movies', unit: 2, price: 25, customer_name: 'Bootstrap sample customer'
    })
    assert.equal((recipientDb.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }).count, 0)
    assert.equal(getPeerReadiness(recipientDb, sourceDeviceId), 'pending')
    assert.equal((recipientDb.prepare(
      'SELECT review_status FROM sync_bootstrap_imports WHERE snapshot_id = ?'
    ).get(snapshotId) as { review_status: string }).review_status, 'pending')

    const reviewed = await confirmGoogleDriveBootstrapImportReview({
      ...receiverInput,
      adminConfirmed: true
    })
    assert.equal(reviewed.status, 'awaiting_peer')
    assert.equal(getPeerReadiness(recipientDb, sourceDeviceId), 'pending')
    assert.equal(getPeerReadiness(sourceDb, recipientDeviceId), 'pending')

    const sourceConfirmation = await advanceGoogleDriveBootstrapSourceFinalization(sourceInput)
    assert.equal(sourceConfirmation.status, 'awaiting_peer')
    assert.deepEqual(sourceConfirmation.completedSteps, ['source_confirmation'])
    assert.equal(getPeerReadiness(sourceDb, recipientDeviceId), 'pending')
    assert.equal(getPeerReadiness(recipientDb, sourceDeviceId), 'pending')

    const recipientAcknowledgement = await advanceGoogleDriveBootstrapReceiverFinalization(receiverInput)
    assert.equal(recipientAcknowledgement.status, 'awaiting_peer')
    assert.deepEqual(recipientAcknowledgement.completedSteps, [
      'review_receipt', 'recipient_acknowledgement'
    ])
    assert.equal(getPeerReadiness(recipientDb, sourceDeviceId), 'pending')

    const sourceFinalization = await advanceGoogleDriveBootstrapSourceFinalization(sourceInput)
    assert.equal(sourceFinalization.status, 'awaiting_peer')
    assert.deepEqual(sourceFinalization.completedSteps, [
      'source_confirmation', 'source_finalization'
    ])
    assert.equal(getPeerReadiness(sourceDb, recipientDeviceId), 'pending')

    const recipientFinalAcknowledgement = await advanceGoogleDriveBootstrapReceiverFinalization(receiverInput)
    assert.equal(recipientFinalAcknowledgement.status, 'awaiting_peer')
    assert.deepEqual(recipientFinalAcknowledgement.completedSteps, [
      'review_receipt', 'recipient_acknowledgement', 'recipient_final_acknowledgement'
    ])
    assert.equal(getPeerReadiness(recipientDb, sourceDeviceId), 'pending')

    const sourceReady = await advanceGoogleDriveBootstrapSourceFinalization(sourceInput)
    assert.equal(sourceReady.status, 'ready')
    assert.deepEqual(sourceReady.completedSteps, [
      'source_confirmation', 'source_finalization', 'source_ready_acknowledgement'
    ])
    assert.equal(getPeerReadiness(sourceDb, recipientDeviceId), 'ready')
    assert.equal(getPeerReadiness(recipientDb, sourceDeviceId), 'pending')

    const receiverReady = await advanceGoogleDriveBootstrapReceiverFinalization(receiverInput)
    assert.equal(receiverReady.status, 'ready')
    assert.deepEqual(receiverReady.completedSteps, [
      'review_receipt', 'recipient_acknowledgement',
      'recipient_final_acknowledgement', 'source_ready_acknowledgement'
    ])
    assert.equal(getPeerReadiness(recipientDb, sourceDeviceId), 'ready')
    assert.equal((recipientDb.prepare(
      'SELECT review_status FROM sync_bootstrap_imports WHERE snapshot_id = ?'
    ).get(snapshotId) as { review_status: string }).review_status, 'accepted')

    const retriedSource = await advanceGoogleDriveBootstrapSourceFinalization(sourceInput)
    const retriedReceiver = await advanceGoogleDriveBootstrapReceiverFinalization(receiverInput)
    assert.equal(retriedSource.status, 'already_ready')
    assert.equal(retriedReceiver.status, 'already_ready')
    assert.equal((sourceDb.prepare(
      'SELECT COUNT(*) AS count FROM sync_bootstrap_finalization_messages WHERE snapshot_id = ?'
    ).get(snapshotId) as { count: number }).count, 5)
    assert.equal((recipientDb.prepare(
      'SELECT COUNT(*) AS count FROM sync_bootstrap_finalization_messages WHERE snapshot_id = ?'
    ).get(snapshotId) as { count: number }).count, 5)
  } finally {
    sourceDb.close()
    recipientDb.close()
    rmSync(sourceDirectory, { recursive: true, force: true })
    rmSync(recipientDirectory, { recursive: true, force: true })
  }
})
