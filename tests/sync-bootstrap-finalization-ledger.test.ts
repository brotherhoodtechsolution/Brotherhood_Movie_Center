import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto'
import Database from 'better-sqlite3'
import test from 'node:test'
import {
  acceptSyncBootstrapFinalizationMessage,
  acceptSyncBootstrapReadyAcknowledgement,
  getSyncBootstrapFinalizationMessage,
  markSyncBootstrapFinalizationMessageUploaded,
  markSyncBootstrapSourcePeerReady,
  recordSyncBootstrapFinalizationMessage
} from '../src/main/database/sync-bootstrap-finalization-ledger.ts'
import {
  getSyncBootstrapFinalizationMessageDigest,
  type SyncBootstrapFinalizationMessage
} from '../src/main/database/sync-bootstrap-finalization.ts'
import type { SyncBootstrapReviewContext } from '../src/main/database/sync-bootstrap-review.ts'
import { syncBootstrapFinalizationLedgerMigration } from '../src/main/database/migrations/020_sync_bootstrap_finalization_ledger.ts'
import { syncBootstrapFinalizationReadyAckMigration } from '../src/main/database/migrations/021_sync_bootstrap_finalization_ready_ack.ts'
import { syncBootstrapFinalizationDeliveryMigration } from '../src/main/database/migrations/023_sync_bootstrap_finalization_delivery.ts'

const context: SyncBootstrapReviewContext = {
  snapshotId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  sourceDeviceId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  recipientDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  sourceLastSequence: 17,
  snapshotContentSha256: '1'.repeat(64),
  encryptedPackageSha256: '2'.repeat(64)
}
const receiptDigest = '3'.repeat(64)
const MESSAGE_TYPES_FOR_TEST = [
  'source_confirmation',
  'recipient_acknowledgement',
  'source_finalization',
  'recipient_final_acknowledgement',
  'source_ready_acknowledgement'
] as const

function setup(localDeviceId: string): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE device_credentials(
      credential_id TEXT PRIMARY KEY, device_id TEXT NOT NULL,
      public_key_der_base64 TEXT NOT NULL, key_fingerprint_sha256 TEXT NOT NULL,
      status TEXT NOT NULL, last_authenticated_at TEXT
    );
    CREATE TABLE sync_state(
      device_id TEXT PRIMARY KEY, last_server_sequence INTEGER NOT NULL DEFAULT 0,
      sync_status TEXT NOT NULL
    );
    CREATE TABLE sync_peer_delivery_state(
      peer_device_id TEXT PRIMARY KEY, bootstrap_status TEXT NOT NULL DEFAULT 'pending',
      baseline_sequence INTEGER NOT NULL DEFAULT 0,
      last_acknowledged_sequence INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE sync_device_counters(device_id TEXT PRIMARY KEY, next_sequence INTEGER NOT NULL);
    CREATE TABLE sync_queue(
      id TEXT PRIMARY KEY, device_id TEXT NOT NULL, origin_device_id TEXT NOT NULL,
      device_sequence INTEGER NOT NULL, sync_status TEXT NOT NULL
    );
    CREATE TABLE sync_deliveries(
      peer_device_id TEXT NOT NULL, change_id TEXT NOT NULL,
      PRIMARY KEY(peer_device_id, change_id)
    );
    CREATE TABLE sync_bootstrap_exports(
      snapshot_id TEXT PRIMARY KEY, source_device_id TEXT NOT NULL, recipient_device_id TEXT NOT NULL,
      source_last_sequence INTEGER NOT NULL, snapshot_content_sha256 TEXT NOT NULL,
      encrypted_package_sha256 TEXT NOT NULL, status TEXT NOT NULL,
      accepted_receipt_digest TEXT, recipient_credential_id TEXT NOT NULL
    );
    CREATE TABLE sync_bootstrap_review_receipts(
      snapshot_id TEXT PRIMARY KEY, receipt_digest TEXT NOT NULL,
      recipient_credential_id TEXT NOT NULL
    );
    CREATE TABLE sync_bootstrap_imports(
      snapshot_id TEXT PRIMARY KEY, source_device_id TEXT NOT NULL, recipient_device_id TEXT,
      source_last_sequence INTEGER NOT NULL, content_sha256 TEXT NOT NULL,
      encrypted_package_sha256 TEXT, recipient_credential_id TEXT,
      review_status TEXT NOT NULL, receipt_digest TEXT, source_credential_id TEXT
    );
  `)
  db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run('sync_device_id', localDeviceId)
  db.prepare('INSERT INTO devices(id, status) VALUES (?, ?), (?, ?)').run(
    context.sourceDeviceId, 'active', context.recipientDeviceId, 'active'
  )
  syncBootstrapFinalizationLedgerMigration.up(db)
  syncBootstrapFinalizationReadyAckMigration.up(db)
  syncBootstrapFinalizationDeliveryMigration.up(db)
  return db
}

function seedReadinessState(db: Database.Database, localDeviceId: string): void {
  const localIsSource = localDeviceId === context.sourceDeviceId
  const localPeerId = localIsSource ? context.recipientDeviceId : context.sourceDeviceId
  db.prepare('INSERT INTO sync_state(device_id, sync_status) VALUES (?, ?), (?, ?)')
    .run(context.sourceDeviceId, localIsSource ? 'idle' : 'bootstrap_review_required',
      context.recipientDeviceId, localIsSource ? 'idle' : 'bootstrap_review_required')
  db.prepare('INSERT INTO sync_peer_delivery_state(peer_device_id, bootstrap_status) VALUES (?, \'pending\')')
    .run(localPeerId)
  db.prepare('INSERT INTO sync_device_counters(device_id, next_sequence) VALUES (?, ?)')
    .run(localDeviceId, localIsSource ? context.sourceLastSequence : 0)
}

function seedAcceptedExport(db: Database.Database): void {
  db.prepare(`
    INSERT INTO sync_bootstrap_exports(
      snapshot_id, source_device_id, recipient_device_id, source_last_sequence,
      snapshot_content_sha256, encrypted_package_sha256, status,
      accepted_receipt_digest, recipient_credential_id
    ) VALUES (?, ?, ?, ?, ?, ?, 'accepted', ?, ?)
  `).run(context.snapshotId, context.sourceDeviceId, context.recipientDeviceId,
    context.sourceLastSequence, context.snapshotContentSha256, context.encryptedPackageSha256,
    receiptDigest, 'recipient-credential')
  db.prepare(`
    INSERT INTO sync_bootstrap_review_receipts(snapshot_id, receipt_digest, recipient_credential_id)
    VALUES (?, ?, ?)
  `).run(context.snapshotId, receiptDigest, 'recipient-credential')
}

function seedReviewedImport(db: Database.Database): void {
  db.prepare(`
    INSERT INTO sync_bootstrap_imports(
      snapshot_id, source_device_id, recipient_device_id, source_last_sequence,
      content_sha256, encrypted_package_sha256, recipient_credential_id,
      review_status, receipt_digest, source_credential_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'receipt_created', ?, 'source-credential')
  `).run(context.snapshotId, context.sourceDeviceId, context.recipientDeviceId,
    context.sourceLastSequence, context.snapshotContentSha256, context.encryptedPackageSha256,
    'recipient-credential', receiptDigest)
}

function unsignedMessage(
  messageType: SyncBootstrapFinalizationMessage['messageType'],
  signerDeviceId: string,
  signerCredentialId: string,
  previousMessageDigest: string,
  createdAt = '2026-12-25T10:00:00.000Z'
): Omit<SyncBootstrapFinalizationMessage, 'signature'> {
  return {
    protocolVersion: 1,
    messageType,
    ...context,
    receiptDigest,
    previousMessageDigest,
    signerDeviceId,
    signerCredentialId,
    createdAt
  }
}

function signMessage(
  payload: Omit<SyncBootstrapFinalizationMessage, 'signature'>,
  privateKey: KeyObject
): SyncBootstrapFinalizationMessage {
  const canonical = Buffer.from(JSON.stringify({
    protocolVersion: 1,
    messageType: payload.messageType,
    snapshotId: payload.snapshotId,
    sourceDeviceId: payload.sourceDeviceId,
    recipientDeviceId: payload.recipientDeviceId,
    sourceLastSequence: payload.sourceLastSequence,
    snapshotContentSha256: payload.snapshotContentSha256,
    encryptedPackageSha256: payload.encryptedPackageSha256,
    receiptDigest: payload.receiptDigest,
    previousMessageDigest: payload.previousMessageDigest,
    signerDeviceId: payload.signerDeviceId,
    signerCredentialId: payload.signerCredentialId,
    createdAt: payload.createdAt
  }), 'utf8')
  const signaturePayload = Buffer.concat([Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8'), canonical])
  try {
    return { ...payload, signature: cryptoSign(null, signaturePayload, privateKey).toString('base64url') }
  } finally {
    canonical.fill(0)
    signaturePayload.fill(0)
  }
}

function registerCredential(
  db: Database.Database,
  deviceId: string,
  credentialId: string,
  publicKeyDerBase64: string
): void {
  const der = Buffer.from(publicKeyDerBase64, 'base64')
  db.prepare(`
    INSERT INTO device_credentials(
      credential_id, device_id, public_key_der_base64,
      key_fingerprint_sha256, status
    ) VALUES (?, ?, ?, ?, 'active')
  `).run(credentialId, deviceId, publicKeyDerBase64, createHash('sha256').update(der).digest('hex'))
}

test('outbound bootstrap finalization messages verify local signatures before persistence', () => {
  const db = setup(context.sourceDeviceId)
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  registerCredential(db, context.sourceDeviceId, 'source-credential', publicKeyDerBase64)
  seedAcceptedExport(db)
  try {
    const message = signMessage(
      unsignedMessage('source_confirmation', context.sourceDeviceId, 'source-credential', receiptDigest),
      pair.privateKey
    )
    const first = recordSyncBootstrapFinalizationMessage(db, message)
    assert.equal(first.alreadyRecorded, false)
    assert.equal(first.messageDigest, getSyncBootstrapFinalizationMessageDigest(message))
    assert.equal(recordSyncBootstrapFinalizationMessage(db, message).alreadyRecorded, true)
    assert.deepEqual(getSyncBootstrapFinalizationMessage(db, context.snapshotId, 'source_confirmation'), message)

    const conflicting = signMessage(
      unsignedMessage('source_confirmation', context.sourceDeviceId, 'source-credential', receiptDigest,
        '2026-12-25T10:01:00.000Z'),
      pair.privateKey
    )
    assert.throws(() => recordSyncBootstrapFinalizationMessage(db, conflicting), /different message was already recorded/)

    const invalid = { ...message, signature: 'A'.repeat(86) }
    assert.throws(() => recordSyncBootstrapFinalizationMessage(db, invalid), /signature is invalid/)
    assert.throws(() => recordSyncBootstrapFinalizationMessage(db, {
      ...message, messageType: 'source_finalization'
    }), /required preceding step/)
  } finally {
    db.close()
  }
})

test('inbound finalization verifies exact peer credential and accepts identical retries only', () => {
  const db = setup(context.recipientDeviceId)
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  registerCredential(db, context.sourceDeviceId, 'source-credential', publicKeyDerBase64)
  try {
    const message = signMessage(
      unsignedMessage('source_confirmation', context.sourceDeviceId, 'source-credential', receiptDigest),
      pair.privateKey
    )
    const input = {
      db,
      message,
      expectedContext: context,
      expectedMessageType: 'source_confirmation' as const,
      expectedSignerCredentialId: 'source-credential',
      expectedReceiptDigest: receiptDigest
    }
    const first = acceptSyncBootstrapFinalizationMessage(input)
    assert.equal(first.alreadyAccepted, false)
    assert.equal(first.messageDigest, getSyncBootstrapFinalizationMessageDigest(message))
    const retry = acceptSyncBootstrapFinalizationMessage(input)
    assert.equal(retry.alreadyAccepted, true)
    assert.equal(retry.messageDigest, first.messageDigest)

    const conflicting = signMessage(
      unsignedMessage('source_confirmation', context.sourceDeviceId, 'source-credential', receiptDigest,
        '2026-12-25T10:01:00.000Z'),
      pair.privateKey
    )
    assert.throws(() => acceptSyncBootstrapFinalizationMessage({ ...input, message: conflicting }),
      /different message was already recorded/)
  } finally {
    db.close()
  }
})

test('inbound finalization rejects wrong credentials and out-of-order messages', () => {
  const db = setup(context.recipientDeviceId)
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  registerCredential(db, context.sourceDeviceId, 'source-credential', publicKeyDerBase64)
  try {
    const outOfOrder = signMessage(
      unsignedMessage('source_finalization', context.sourceDeviceId, 'source-credential', receiptDigest),
      pair.privateKey
    )
    assert.throws(() => acceptSyncBootstrapFinalizationMessage({
      db,
      message: outOfOrder,
      expectedContext: context,
      expectedMessageType: 'source_finalization',
      expectedSignerCredentialId: 'source-credential',
      expectedReceiptDigest: receiptDigest
    }), /required preceding step/)

    const first = signMessage(
      unsignedMessage('source_confirmation', context.sourceDeviceId, 'source-credential', receiptDigest),
      pair.privateKey
    )
    assert.throws(() => acceptSyncBootstrapFinalizationMessage({
      db,
      message: first,
      expectedContext: context,
      expectedMessageType: 'source_confirmation',
      expectedSignerCredentialId: 'different-active-credential',
      expectedReceiptDigest: receiptDigest
    }), /does not match the expected peer, snapshot, receipt, or chain step/)
  } finally {
    db.close()
  }
})


test('inbound finalization rejects malformed messages before consulting attacker-selected chain fields', () => {
  const db = setup(context.recipientDeviceId)
  try {
    assert.throws(() => acceptSyncBootstrapFinalizationMessage({
      db,
      message: null,
      expectedContext: context,
      expectedMessageType: 'source_confirmation',
      expectedSignerCredentialId: 'source-credential',
      expectedReceiptDigest: receiptDigest
    }), /Bootstrap finalization message is invalid/)
    assert.throws(() => acceptSyncBootstrapFinalizationMessage({
      db,
      message: { snapshotId: 'not-a-snapshot', messageType: 'source_finalization' },
      expectedContext: context,
      expectedMessageType: 'source_confirmation',
      expectedSignerCredentialId: 'source-credential',
      expectedReceiptDigest: receiptDigest
    }), /Bootstrap finalization message has an invalid shape/)
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM sync_bootstrap_finalization_messages').get().count, 0)
  } finally {
    db.close()
  }
})

test('outbound source messages reject a valid signature bound to a different or unreviewed export', () => {
  const db = setup(context.sourceDeviceId)
  const pair = generateKeyPairSync('ed25519')
  const publicKeyDerBase64 = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  registerCredential(db, context.sourceDeviceId, 'source-credential', publicKeyDerBase64)
  seedAcceptedExport(db)
  try {
    const wrongSession = signMessage(unsignedMessage(
      'source_confirmation', context.sourceDeviceId, 'source-credential', receiptDigest
    ), pair.privateKey)
    db.prepare('UPDATE sync_bootstrap_exports SET snapshot_content_sha256 = ? WHERE snapshot_id = ?')
      .run('4'.repeat(64), context.snapshotId)
    assert.throws(() => recordSyncBootstrapFinalizationMessage(db, wrongSession), /does not match the locally accepted export/)
    db.prepare('UPDATE sync_bootstrap_exports SET snapshot_content_sha256 = ? WHERE snapshot_id = ?')
      .run(context.snapshotContentSha256, context.snapshotId)
    db.prepare('UPDATE sync_bootstrap_review_receipts SET receipt_digest = ? WHERE snapshot_id = ?')
      .run('5'.repeat(64), context.snapshotId)
    assert.throws(() => recordSyncBootstrapFinalizationMessage(db, wrongSession), /does not match the locally accepted export/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_bootstrap_finalization_messages').get() as {count:number}).count, 0)
  } finally {
    db.close()
  }
})

test('outbound recipient messages require the exact imported snapshot and local review receipt', () => {
  const db = setup(context.recipientDeviceId)
  const recipientPair = generateKeyPairSync('ed25519')
  const recipientPublicKey = recipientPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const sourcePair = generateKeyPairSync('ed25519')
  const sourcePublicKey = sourcePair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  registerCredential(db, context.recipientDeviceId, 'recipient-credential', recipientPublicKey)
  registerCredential(db, context.sourceDeviceId, 'source-credential', sourcePublicKey)
  seedReviewedImport(db)
  try {
    const sourceConfirmation = signMessage(unsignedMessage(
      'source_confirmation', context.sourceDeviceId, 'source-credential', receiptDigest
    ), sourcePair.privateKey)
    acceptSyncBootstrapFinalizationMessage({
      db, message: sourceConfirmation, expectedContext: context,
      expectedMessageType: 'source_confirmation',
      expectedSignerCredentialId: 'source-credential',
      expectedReceiptDigest: receiptDigest
    })
    const confirmationDigest = getSyncBootstrapFinalizationMessageDigest(sourceConfirmation)
    const message = signMessage(unsignedMessage(
      'recipient_acknowledgement', context.recipientDeviceId, 'recipient-credential', confirmationDigest
    ), recipientPair.privateKey)
    assert.equal(recordSyncBootstrapFinalizationMessage(db, message).alreadyRecorded, false)
    db.prepare('UPDATE sync_bootstrap_imports SET receipt_digest = ? WHERE snapshot_id = ?')
      .run('6'.repeat(64), context.snapshotId)
    const finalAck = signMessage(unsignedMessage(
      'recipient_final_acknowledgement', context.recipientDeviceId, 'recipient-credential',
      getSyncBootstrapFinalizationMessageDigest(message)
    ), recipientPair.privateKey)
    assert.throws(() => recordSyncBootstrapFinalizationMessage(db, finalAck),
      /does not match the locally imported snapshot/)
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM sync_bootstrap_finalization_messages WHERE message_type = 'recipient_final_acknowledgement'").get() as {count:number}).count, 0)
  } finally {
    db.close()
  }
})


test('finalization ledger migration preserves prior records and admits the terminal source acknowledgement', () => {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE sync_bootstrap_finalization_messages (
      snapshot_id TEXT NOT NULL,
      message_type TEXT NOT NULL CHECK (message_type IN (
        'source_confirmation', 'recipient_acknowledgement',
        'source_finalization', 'recipient_final_acknowledgement'
      )),
      message_digest TEXT NOT NULL CHECK (length(message_digest) = 64),
      previous_message_digest TEXT NOT NULL CHECK (length(previous_message_digest) = 64),
      signer_device_id TEXT NOT NULL,
      signer_credential_id TEXT NOT NULL,
      message_json TEXT NOT NULL CHECK (length(message_json) <= 16384),
      direction TEXT NOT NULL CHECK (direction IN ('sent', 'received')),
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (snapshot_id, message_type),
      UNIQUE (snapshot_id, message_digest)
    );
    CREATE INDEX idx_sync_bootstrap_finalization_signer
      ON sync_bootstrap_finalization_messages(signer_device_id, signer_credential_id, recorded_at);
  `)
  try {
    db.prepare(`INSERT INTO sync_bootstrap_finalization_messages(
      snapshot_id, message_type, message_digest, previous_message_digest,
      signer_device_id, signer_credential_id, message_json, direction
    ) VALUES (?, 'source_confirmation', ?, ?, ?, ?, ?, 'sent')`).run(
      context.snapshotId, '4'.repeat(64), '5'.repeat(64), context.sourceDeviceId, 'source-credential', '{}'
    )
    syncBootstrapFinalizationReadyAckMigration.up(db)
    syncBootstrapFinalizationDeliveryMigration.up(db)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_bootstrap_finalization_messages').get() as {count:number}).count, 1)
    db.prepare(`INSERT INTO sync_bootstrap_finalization_messages(
      snapshot_id, message_type, message_digest, previous_message_digest,
      signer_device_id, signer_credential_id, message_json, direction
    ) VALUES (?, 'source_ready_acknowledgement', ?, ?, ?, ?, ?, 'sent')`).run(
      'dddddddd-dddd-4ddd-8ddd-dddddddddddd', '6'.repeat(64), '7'.repeat(64),
      context.sourceDeviceId, 'source-credential', '{}'
    )
    assert.equal((db.prepare("SELECT COUNT(*) AS count FROM sync_bootstrap_finalization_messages WHERE message_type = 'source_ready_acknowledgement'").get() as {count:number}).count, 1)
  } finally { db.close() }
})


test('both devices can persist and verify the complete five-message finalization chain', () => {
  const sourceDb = setup(context.sourceDeviceId)
  const recipientDb = setup(context.recipientDeviceId)
  const sourcePair = generateKeyPairSync('ed25519')
  const recipientPair = generateKeyPairSync('ed25519')
  const sourcePublicKey = sourcePair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const recipientPublicKey = recipientPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')

  for (const db of [sourceDb, recipientDb]) {
    registerCredential(db, context.sourceDeviceId, 'source-credential', sourcePublicKey)
    registerCredential(db, context.recipientDeviceId, 'recipient-credential', recipientPublicKey)
  }
  seedAcceptedExport(sourceDb)
  seedReviewedImport(recipientDb)

  const accept = (
    db: Database.Database,
    message: SyncBootstrapFinalizationMessage,
    messageType: SyncBootstrapFinalizationMessage['messageType'],
    credentialId: string
  ): void => {
    const result = acceptSyncBootstrapFinalizationMessage({
      db,
      message,
      expectedContext: context,
      expectedMessageType: messageType,
      expectedSignerCredentialId: credentialId,
      expectedReceiptDigest: receiptDigest
    })
    assert.equal(result.alreadyAccepted, false)
  }

  const record = (db: Database.Database, message: SyncBootstrapFinalizationMessage): void => {
    assert.equal(recordSyncBootstrapFinalizationMessage(db, message).alreadyRecorded, false)
  }

  try {
    const confirmation = signMessage(
      unsignedMessage('source_confirmation', context.sourceDeviceId, 'source-credential', receiptDigest),
      sourcePair.privateKey
    )
    record(sourceDb, confirmation)
    accept(recipientDb, confirmation, 'source_confirmation', 'source-credential')

    const recipientAck = signMessage(
      unsignedMessage(
        'recipient_acknowledgement', context.recipientDeviceId, 'recipient-credential',
        getSyncBootstrapFinalizationMessageDigest(confirmation)
      ),
      recipientPair.privateKey
    )
    record(recipientDb, recipientAck)
    accept(sourceDb, recipientAck, 'recipient_acknowledgement', 'recipient-credential')

    const sourceFinalization = signMessage(
      unsignedMessage(
        'source_finalization', context.sourceDeviceId, 'source-credential',
        getSyncBootstrapFinalizationMessageDigest(recipientAck)
      ),
      sourcePair.privateKey
    )
    record(sourceDb, sourceFinalization)
    accept(recipientDb, sourceFinalization, 'source_finalization', 'source-credential')

    const recipientFinalAck = signMessage(
      unsignedMessage(
        'recipient_final_acknowledgement', context.recipientDeviceId, 'recipient-credential',
        getSyncBootstrapFinalizationMessageDigest(sourceFinalization)
      ),
      recipientPair.privateKey
    )
    record(recipientDb, recipientFinalAck)
    accept(sourceDb, recipientFinalAck, 'recipient_final_acknowledgement', 'recipient-credential')

    const sourceReadyAck = signMessage(
      unsignedMessage(
        'source_ready_acknowledgement', context.sourceDeviceId, 'source-credential',
        getSyncBootstrapFinalizationMessageDigest(recipientFinalAck)
      ),
      sourcePair.privateKey
    )
    record(sourceDb, sourceReadyAck)
    seedReadinessState(sourceDb, context.sourceDeviceId)
    seedReadinessState(recipientDb, context.recipientDeviceId)
    const readyDigest = getSyncBootstrapFinalizationMessageDigest(sourceReadyAck)
    assert.equal(markSyncBootstrapFinalizationMessageUploaded(
      sourceDb, context.snapshotId, 'source_ready_acknowledgement', readyDigest
    ), true)
    sourceDb.prepare(`
      UPDATE sync_bootstrap_finalization_messages
      SET direction = 'sent'
      WHERE snapshot_id = ? AND message_type = 'recipient_final_acknowledgement'
    `).run(context.snapshotId)
    assert.throws(
      () => markSyncBootstrapSourcePeerReady(sourceDb, context.snapshotId),
      /recipient final acknowledgement is durably verified/
    )
    sourceDb.prepare(`
      UPDATE sync_bootstrap_finalization_messages
      SET direction = 'received'
      WHERE snapshot_id = ? AND message_type = 'recipient_final_acknowledgement'
    `).run(context.snapshotId)
    sourceDb.prepare("UPDATE device_credentials SET status = 'revoked' WHERE credential_id = 'recipient-credential'").run()
    assert.throws(
      () => markSyncBootstrapSourcePeerReady(sourceDb, context.snapshotId),
      /recipient signing credential must remain active/
    )
    sourceDb.prepare("UPDATE device_credentials SET status = 'active' WHERE credential_id = 'recipient-credential'").run()
    assert.equal(markSyncBootstrapSourcePeerReady(sourceDb, context.snapshotId), true)

    const receiverReady = acceptSyncBootstrapReadyAcknowledgement({
      db: recipientDb,
      message: sourceReadyAck,
      expectedContext: context,
      expectedSignerCredentialId: 'source-credential',
      expectedReceiptDigest: receiptDigest
    })
    assert.equal(receiverReady.becameReady, true)
    assert.equal((recipientDb.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?')
      .get(context.recipientDeviceId) as {sync_status:string}).sync_status, 'idle')
    assert.equal((recipientDb.prepare('SELECT sync_status FROM sync_state WHERE device_id = ?')
      .get(context.sourceDeviceId) as {sync_status:string}).sync_status, 'idle')
    assert.deepEqual(recipientDb.prepare('SELECT bootstrap_status, baseline_sequence FROM sync_peer_delivery_state WHERE peer_device_id = ?')
      .get(context.sourceDeviceId), { bootstrap_status: 'ready', baseline_sequence: 0 })
    assert.equal((recipientDb.prepare('SELECT review_status FROM sync_bootstrap_imports WHERE snapshot_id = ?')
      .get(context.snapshotId) as {review_status:string}).review_status, 'accepted')
    const retryReady = acceptSyncBootstrapReadyAcknowledgement({
      db: recipientDb,
      message: sourceReadyAck,
      expectedContext: context,
      expectedSignerCredentialId: 'source-credential',
      expectedReceiptDigest: receiptDigest
    })
    assert.equal(retryReady.alreadyAccepted, true)
    assert.equal(retryReady.becameReady, false)

    assert.deepEqual(
      MESSAGE_TYPES_FOR_TEST.map((type) => getSyncBootstrapFinalizationMessage(sourceDb, context.snapshotId, type) !== null),
      [true, true, true, true, true]
    )
    assert.deepEqual(
      MESSAGE_TYPES_FOR_TEST.map((type) => getSyncBootstrapFinalizationMessage(recipientDb, context.snapshotId, type) !== null),
      [true, true, true, true, true]
    )
  } finally {
    sourceDb.close()
    recipientDb.close()
  }
})
