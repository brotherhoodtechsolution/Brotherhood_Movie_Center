import assert from 'node:assert/strict'
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import Database from 'better-sqlite3'
import {
  ensureLocalDeviceSigningKey,
  signLocalDeviceMessage,
  type SecureStorageAdapter
} from '../src/main/database/sync-device-key-storage.ts'
import {
  createGoogleDriveAccountDeviceCredentialBinding,
  verifyGoogleDriveAccountDeviceCredentialBinding
} from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import {
  createGoogleDriveAccountDeviceRetirementFinalization
} from '../src/main/database/sync-google-drive-account-device-retirement-finalization.ts'
import {
  verifyGoogleDriveAccountDeviceRetirementAcknowledgement
} from '../src/main/database/sync-google-drive-account-device-retirement-acknowledgement.ts'
import {
  createLocalGoogleDriveAccountDeviceRetirementAcknowledgement
} from '../src/main/database/sync-google-drive-account-device-retirement-acknowledgement-service.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const localId = '22222222-2222-4222-8222-222222222222'
const retiredId = '33333333-3333-4333-8333-333333333333'
const DEVICE_CONTEXT = Buffer.from('BMC-DEVICE-SIGNATURE-V1:', 'utf8')
const FINALIZATION_CONTEXT = Buffer.from('BMC-ACCOUNT-DEVICE-RETIREMENT-FINALIZATION-V1:', 'utf8')

const safeStorage: SecureStorageAdapter = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'test',
  encryptStringAsync: async value => Buffer.from(value, 'utf8'),
  decryptStringAsync: async value => ({ result: value.toString('utf8'), shouldReEncrypt: false })
}

function registration(deviceId: string, deviceName: string): GoogleDriveAccountDeviceRegistration {
  return {
    protocolVersion: 1, workspaceId, deviceId, registrationGeneration: 1,
    deviceName, supportedEntityTypes: ['business_day', 'transaction'],
    registeredAt: '2026-12-26T10:00:00.000Z'
  }
}

async function fixture(): Promise<{
  db: Database.Database
  directory: string
  localRegistration: GoogleDriveAccountDeviceRegistration
  retiredRegistration: GoogleDriveAccountDeviceRegistration
  localBinding: Awaited<ReturnType<typeof createGoogleDriveAccountDeviceCredentialBinding>>
  retiredBinding: Awaited<ReturnType<typeof createGoogleDriveAccountDeviceCredentialBinding>>
  finalization: Awaited<ReturnType<typeof createGoogleDriveAccountDeviceRetirementFinalization>>
  close: () => void
}> {
  const db = new Database(':memory:')
  const directory = mkdtempSync(join(tmpdir(), 'bmc-retirement-ack-service-'))
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices(id TEXT PRIMARY KEY, status TEXT NOT NULL);
    CREATE TABLE device_credentials(
      credential_id TEXT PRIMARY KEY, device_id TEXT NOT NULL, algorithm TEXT NOT NULL,
      public_key_der_base64 TEXT NOT NULL, key_fingerprint_sha256 TEXT NOT NULL,
      status TEXT NOT NULL, activated_at TEXT
    );
    CREATE TABLE sync_state(
      device_id TEXT PRIMARY KEY, sync_status TEXT NOT NULL,
      last_server_sequence INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE sync_cloud_receive_cursors(
      workspace_id TEXT NOT NULL, origin_device_id TEXT NOT NULL,
      last_applied_sequence INTEGER NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY(workspace_id, origin_device_id)
    );
    CREATE TABLE sync_inbox(
      origin_device_id TEXT NOT NULL, device_sequence INTEGER NOT NULL,
      apply_status TEXT NOT NULL
    );
    CREATE TABLE sync_conflict_records(
      origin_device_id TEXT NOT NULL, resolution_status TEXT NOT NULL
    );
  `)
  db.prepare("INSERT INTO app_settings VALUES ('sync_device_id', ?)").run(localId)
  db.prepare('INSERT INTO devices(id, status) VALUES (?, ?), (?, ?)')
    .run(localId, 'active', retiredId, 'cloud')
  db.prepare('INSERT INTO sync_state(device_id, sync_status, last_server_sequence) VALUES (?, ?, 0), (?, ?, 5)')
    .run(localId, 'idle', retiredId, 'idle')
  db.prepare(`
    INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence, updated_at)
    VALUES (?, ?, 5, '2026-12-27 10:00:00')
  `).run(workspaceId, retiredId)

  const localRegistration = registration(localId, 'Receiver Computer')
  const retiredRegistration = registration(retiredId, 'Retired Computer')
  const localKey = await ensureLocalDeviceSigningKey(db, safeStorage, directory, 'win32')
  const localBinding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration: localRegistration,
    publicKeyDerBase64: localKey.publicKeyDerBase64,
    createdAt: '2026-12-26T10:05:00.000Z',
    signMessage: message => signLocalDeviceMessage(db, safeStorage, directory, message, 'win32')
  })

  const retiredPair = generateKeyPairSync('ed25519')
  const retiredPublicKey = retiredPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const retiredBinding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration: retiredRegistration,
    publicKeyDerBase64: retiredPublicKey,
    createdAt: '2026-12-26T10:05:00.000Z',
    signMessage: async message => cryptoSign(
      null, Buffer.concat([DEVICE_CONTEXT, Buffer.from(message)]), retiredPair.privateKey
    ).toString('base64url')
  })
  const finalization = await createGoogleDriveAccountDeviceRetirementFinalization({
    registration: retiredRegistration, credentialBinding: retiredBinding,
    priorCheckpointSequence: 0, finalSequence: 5, journalDigest: 'a'.repeat(64),
    finalizedAt: '2026-12-27T09:00:00.000Z',
    signMessage: async message => cryptoSign(
      null, Buffer.concat([FINALIZATION_CONTEXT, Buffer.from(message)]), retiredPair.privateKey
    ).toString('base64url')
  })
  return {
    db, directory, localRegistration, retiredRegistration, localBinding, retiredBinding, finalization,
    close: () => { db.close(); rmSync(directory, { recursive: true, force: true }) }
  }
}

test('creates a signed retirement receipt only after exact final sequence is durably applied', async () => {
  const value = await fixture()
  try {
    const acknowledgement = await createLocalGoogleDriveAccountDeviceRetirementAcknowledgement({
      db: value.db, safeStorage, storageDirectory: value.directory, workspaceId,
      activeDeviceIds: new Set([localId, retiredId]),
      acknowledgingRegistration: value.localRegistration,
      acknowledgingCredentialBinding: value.localBinding,
      retiredRegistration: value.retiredRegistration,
      retiredCredentialBinding: value.retiredBinding,
      finalization: value.finalization, platform: 'win32',
      now: () => new Date('2026-12-27T11:00:00.000Z')
    })
    assert.equal(acknowledgement.finalSequence, 5)
    assert.equal(verifyGoogleDriveAccountDeviceCredentialBinding({
      registration: value.localRegistration, binding: value.localBinding
    }), true)
    assert.equal(verifyGoogleDriveAccountDeviceRetirementAcknowledgement({
      acknowledgingRegistration: value.localRegistration,
      credentialBinding: value.localBinding, acknowledgement
    }), true)
  } finally {
    value.close()
  }
})

test('blocks receipt creation while the receive cursor is behind the final sequence', async () => {
  const value = await fixture()
  try {
    value.db.prepare('UPDATE sync_cloud_receive_cursors SET last_applied_sequence = 4 WHERE origin_device_id = ?')
      .run(retiredId)
    value.db.prepare('UPDATE sync_state SET last_server_sequence = 4 WHERE device_id = ?').run(retiredId)
    await assert.rejects(createLocalGoogleDriveAccountDeviceRetirementAcknowledgement({
      db: value.db, safeStorage, storageDirectory: value.directory, workspaceId,
      activeDeviceIds: new Set([localId, retiredId]),
      acknowledgingRegistration: value.localRegistration,
      acknowledgingCredentialBinding: value.localBinding,
      retiredRegistration: value.retiredRegistration,
      retiredCredentialBinding: value.retiredBinding,
      finalization: value.finalization, platform: 'win32'
    }), /has not applied exactly/)
  } finally {
    value.close()
  }
})

test('blocks receipt creation when the retiring origin has unresolved journal entries', async () => {
  const value = await fixture()
  try {
    value.db.prepare('INSERT INTO sync_inbox(origin_device_id, device_sequence, apply_status) VALUES (?, 5, ?)')
      .run(retiredId, 'failed')
    await assert.rejects(createLocalGoogleDriveAccountDeviceRetirementAcknowledgement({
      db: value.db, safeStorage, storageDirectory: value.directory, workspaceId,
      activeDeviceIds: new Set([localId, retiredId]),
      acknowledgingRegistration: value.localRegistration,
      acknowledgingCredentialBinding: value.localBinding,
      retiredRegistration: value.retiredRegistration,
      retiredCredentialBinding: value.retiredBinding,
      finalization: value.finalization, platform: 'win32'
    }), /unapplied or conflicted/)
  } finally {
    value.close()
  }
})

test('requires the acknowledging computer to remain active in the verified registry', async () => {
  const value = await fixture()
  try {
    await assert.rejects(createLocalGoogleDriveAccountDeviceRetirementAcknowledgement({
      db: value.db, safeStorage, storageDirectory: value.directory, workspaceId,
      activeDeviceIds: new Set([retiredId]),
      acknowledgingRegistration: value.localRegistration,
      acknowledgingCredentialBinding: value.localBinding,
      retiredRegistration: value.retiredRegistration,
      retiredCredentialBinding: value.retiredBinding,
      finalization: value.finalization, platform: 'win32'
    }), /Only another registered computer/)
  } finally {
    value.close()
  }
})
