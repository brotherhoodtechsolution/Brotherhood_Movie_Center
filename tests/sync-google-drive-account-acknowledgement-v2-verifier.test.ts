import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'
import {
  createGoogleDriveAccountDeviceCredentialBinding,
  type GoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import {
  createGoogleDriveAccountDeviceAcknowledgementV2,
  type GoogleDriveAccountDeviceAcknowledgementV2
} from '../src/main/database/sync-google-drive-account-acknowledgement-v2.ts'
import {
  verifyGoogleDriveAccountAcknowledgementsV2
} from '../src/main/database/sync-google-drive-account-acknowledgement-v2-verifier.ts'
import type { GoogleDriveAccountAcknowledgementV2Reference } from '../src/main/database/sync-google-drive-account-acknowledgement-v2-transport.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const token = 'google_access_token_long_enough_for_test'
const DEVICE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const ACK_CONTEXT = Buffer.from('BMC-ACCOUNT-ACKNOWLEDGEMENT-V2:', 'utf8')
const digest = 'a'.repeat(64)

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE sync_cloud_snapshot_source_baselines (
      workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL,
      snapshot_id TEXT NOT NULL, last_sequence INTEGER NOT NULL,
      PRIMARY KEY(workspace_id, origin_device_id)
    );
    CREATE TABLE sync_cloud_publications (
      change_id TEXT PRIMARY KEY, origin_device_id TEXT NOT NULL,
      device_sequence INTEGER NOT NULL, drive_file_id TEXT NOT NULL,
      content_digest TEXT NOT NULL, published_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(origin_device_id, device_sequence)
    );
  `)
  db.prepare("INSERT INTO app_settings VALUES ('sync_device_id', ?)").run(localId)
  return db
}

function registration(deviceId: string, deviceName: string): GoogleDriveAccountDeviceRegistration {
  return {
    protocolVersion: 1, workspaceId, deviceId, registrationGeneration: 1,
    deviceName,
    supportedEntityTypes: ['bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'],
    registeredAt: '2026-12-26T12:00:00.000Z'
  }
}

function keyPair(): { privateKey: KeyObject; publicKeyDerBase64: string } {
  const pair = generateKeyPairSync('ed25519')
  return {
    privateKey: pair.privateKey,
    publicKeyDerBase64: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  }
}

type SignedCredential = {
  keys: ReturnType<typeof keyPair>
  binding: GoogleDriveAccountDeviceCredentialBinding
}

async function signedCredential(reg: GoogleDriveAccountDeviceRegistration): Promise<SignedCredential> {
  const keys = keyPair()
  const binding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration: reg,
    publicKeyDerBase64: keys.publicKeyDerBase64,
    createdAt: '2026-12-26T12:05:00.000Z',
    signMessage: async message => cryptoSign(
      null, Buffer.concat([DEVICE_CONTEXT, Buffer.from(message)]), keys.privateKey
    ).toString('base64url')
  })
  return { keys, binding }
}

function reference(ack: GoogleDriveAccountDeviceAcknowledgementV2): GoogleDriveAccountAcknowledgementV2Reference {
  return {
    fileId: 'drive_ack_v2_file_123456',
    workspaceId: ack.workspaceId,
    acknowledgingDeviceId: ack.acknowledgingDeviceId,
    registrationGeneration: ack.registrationGeneration,
    credentialBindingId: ack.credentialBindingId,
    credentialFingerprintSha256: ack.credentialFingerprintSha256,
    originDeviceId: ack.originDeviceId,
    highestContiguousSequence: ack.highestContiguousSequence,
    digest
  }
}

function addPublication(db: Database.Database, sequence: number): void {
  db.prepare(`
    INSERT INTO sync_cloud_publications(
      change_id, origin_device_id, device_sequence, drive_file_id, content_digest
    ) VALUES (?, ?, ?, ?, ?)
  `).run(sequence.toString(16).padStart(32, '0'), localId, sequence,
    'drive_change_file_' + sequence.toString().padStart(10, '0'), digest)
}

type VerifierFixture = {
  localRegistration: GoogleDriveAccountDeviceRegistration
  remoteRegistration: GoogleDriveAccountDeviceRegistration
  local: SignedCredential
  remote: SignedCredential
  acknowledgement: GoogleDriveAccountDeviceAcknowledgementV2
  registrations: GoogleDriveAccountDeviceRegistration[]
  credentialBindings: Array<{
    registration: GoogleDriveAccountDeviceRegistration
    binding: GoogleDriveAccountDeviceCredentialBinding
  }>
}

async function setup(): Promise<VerifierFixture> {
  const localRegistration = registration(localId, 'Main Computer')
  const remoteRegistration = registration(remoteId, 'Sandbox')
  const local = await signedCredential(localRegistration)
  const remote = await signedCredential(remoteRegistration)
  const acknowledgement = await createGoogleDriveAccountDeviceAcknowledgementV2({
    registration: remoteRegistration,
    credentialBinding: remote.binding,
    originDeviceId: localId,
    highestContiguousSequence: 2,
    createdAt: '2026-12-26T12:10:00.000Z',
    signMessage: async message => cryptoSign(
      null, Buffer.concat([ACK_CONTEXT, Buffer.from(message)]), remote.keys.privateKey
    ).toString('base64url')
  })
  return {
    localRegistration, remoteRegistration, local, remote, acknowledgement,
    registrations: [localRegistration, remoteRegistration],
    credentialBindings: [
      { registration: localRegistration, binding: local.binding },
      { registration: remoteRegistration, binding: remote.binding }
    ]
  }
}

test('verifies the latest v2 acknowledgement using the exact reconciled device credential', async () => {
  const db = fixture()
  const values = await setup()
  addPublication(db, 1)
  addPublication(db, 2)
  const ref = reference(values.acknowledgement)
  try {
    const result = await verifyGoogleDriveAccountAcknowledgementsV2({
      db, accessToken: token, workspaceId,
      registrations: values.registrations,
      credentialBindings: values.credentialBindings,
      dependencies: {
        list: async () => [ref],
        download: async () => values.acknowledgement
      }
    })
    assert.deepEqual(result, [{
      acknowledgingDeviceId: remoteId,
      registrationGeneration: 1,
      credentialBindingId: values.remote.binding.bindingId,
      originDeviceId: localId,
      highestContiguousSequence: 2,
      fileId: ref.fileId,
      digest
    }])
  } finally {
    db.close()
  }
})

test('rejects an acknowledgement signed by a key other than the registered device credential', async () => {
  const db = fixture()
  const values = await setup()
  addPublication(db, 1)
  addPublication(db, 2)
  const wrongKey = keyPair()
  const forged = await createGoogleDriveAccountDeviceAcknowledgementV2({
    registration: values.remoteRegistration,
    credentialBinding: values.remote.binding,
    originDeviceId: localId,
    highestContiguousSequence: 2,
    createdAt: '2026-12-26T12:10:00.000Z',
    signMessage: async message => cryptoSign(
      null, Buffer.concat([ACK_CONTEXT, Buffer.from(message)]), wrongKey.privateKey
    ).toString('base64url')
  })
  try {
    await assert.rejects(verifyGoogleDriveAccountAcknowledgementsV2({
      db, accessToken: token, workspaceId,
      registrations: values.registrations,
      credentialBindings: values.credentialBindings,
      dependencies: {
        list: async () => [reference(forged)],
        download: async () => forged
      }
    }), /device-signature verification/)
  } finally {
    db.close()
  }
})

test('rejects acknowledgement references from devices outside the reconciled registry', async () => {
  const db = fixture()
  const values = await setup()
  const unknown = { ...reference(values.acknowledgement), acknowledgingDeviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' }
  let downloads = 0
  try {
    await assert.rejects(verifyGoogleDriveAccountAcknowledgementsV2({
      db, accessToken: token, workspaceId,
      registrations: [values.localRegistration],
      credentialBindings: [{ registration: values.localRegistration, binding: values.local.binding }],
      dependencies: {
        list: async () => [unknown],
        download: async () => { downloads += 1; return values.acknowledgement }
      }
    }), /outside the verified account registry/)
    assert.equal(downloads, 0)
  } finally {
    db.close()
  }
})

test('rejects a signed acknowledgement that crosses a gap in the local publication ledger', async () => {
  const db = fixture()
  const values = await setup()
  addPublication(db, 1)
  // Sequence 2 is deliberately absent.
  const ref = reference(values.acknowledgement)
  try {
    await assert.rejects(verifyGoogleDriveAccountAcknowledgementsV2({
      db, accessToken: token, workspaceId,
      registrations: values.registrations,
      credentialBindings: values.credentialBindings,
      dependencies: {
        list: async () => [ref],
        download: async () => values.acknowledgement
      }
    }), /contiguous publication history/)
  } finally {
    db.close()
  }
})
