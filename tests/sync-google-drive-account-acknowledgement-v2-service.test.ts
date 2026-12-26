import assert from 'node:assert/strict'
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
import { verifyGoogleDriveAccountDeviceAcknowledgementV2 } from '../src/main/database/sync-google-drive-account-acknowledgement-v2.ts'
import { buildLocalGoogleDriveAccountDeviceAcknowledgementsV2 } from '../src/main/database/sync-google-drive-account-acknowledgement-v2-service.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const safeStorage: SecureStorageAdapter = {
  isAsyncEncryptionAvailable: async () => true,
  getSelectedStorageBackend: () => 'test',
  encryptStringAsync: async value => Buffer.from(value, 'utf8'),
  decryptStringAsync: async value => ({ result: value.toString('utf8'), shouldReEncrypt: false })
}

function registration(deviceId: string, deviceName: string): GoogleDriveAccountDeviceRegistration {
  return {
    protocolVersion: 1,
    workspaceId,
    deviceId,
    registrationGeneration: 1,
    deviceName,
    supportedEntityTypes: ['bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'],
    registeredAt: '2026-12-26T12:00:00.000Z'
  }
}

type Fixture = {
  db: Database.Database
  directory: string
  localRegistration: GoogleDriveAccountDeviceRegistration
  remoteRegistration: GoogleDriveAccountDeviceRegistration
  localBinding: Awaited<ReturnType<typeof createGoogleDriveAccountDeviceCredentialBinding>>
  close: () => void
}

async function fixture(): Promise<Fixture> {
  const db = new Database(':memory:')
  const directory = mkdtempSync(join(tmpdir(), 'bmc-ack-v2-service-'))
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
    CREATE TABLE sync_conflict_records(
      origin_device_id TEXT NOT NULL, resolution_status TEXT NOT NULL
    );
  `)
  db.prepare("INSERT INTO app_settings VALUES ('sync_device_id', ?)").run(localId)
  db.prepare('INSERT INTO devices(id, status) VALUES (?, ?), (?, ?)').run(localId, 'active', remoteId, 'cloud')
  db.prepare('INSERT INTO sync_state(device_id, sync_status, last_server_sequence) VALUES (?, ?, 0), (?, ?, 4)')
    .run(localId, 'idle', remoteId, 'idle')
  db.prepare(`
    INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence, updated_at)
    VALUES (?, ?, 4, '2026-12-26 12:10:00')
  `).run(workspaceId, remoteId)

  const localRegistration = registration(localId, 'Main Computer')
  const remoteRegistration = registration(remoteId, 'Sandbox')
  const key = await ensureLocalDeviceSigningKey(db, safeStorage, directory, 'win32')
  const localBinding = await createGoogleDriveAccountDeviceCredentialBinding({
    registration: localRegistration,
    publicKeyDerBase64: key.publicKeyDerBase64,
    createdAt: '2026-12-26T12:05:00.000Z',
    signMessage: message => signLocalDeviceMessage(db, safeStorage, directory, message, 'win32')
  })
  return {
    db, directory, localRegistration, remoteRegistration, localBinding,
    close: () => {
      db.close()
      rmSync(directory, { recursive: true, force: true })
    }
  }
}

test('builds a signed acknowledgement only from a durable idle receive cursor', async () => {
  const value = await fixture()
  try {
    const acknowledgements = await buildLocalGoogleDriveAccountDeviceAcknowledgementsV2({
      db: value.db,
      safeStorage,
      storageDirectory: value.directory,
      workspaceId,
      registrations: [value.localRegistration, value.remoteRegistration],
      credentialBindings: [{ registration: value.localRegistration, binding: value.localBinding }],
      platform: 'win32'
    })
    assert.equal(acknowledgements.length, 1)
    assert.equal(acknowledgements[0].originDeviceId, remoteId)
    assert.equal(acknowledgements[0].highestContiguousSequence, 4)
    assert.equal(verifyGoogleDriveAccountDeviceCredentialBinding({
      registration: value.localRegistration,
      binding: value.localBinding
    }), true)
    assert.equal(verifyGoogleDriveAccountDeviceAcknowledgementV2({
      registration: value.localRegistration,
      credentialBinding: value.localBinding,
      acknowledgement: acknowledgements[0]
    }), true)
  } finally {
    value.close()
  }
})

test('does not acknowledge an origin with a non-idle state or mismatched durable cursor', async () => {
  const value = await fixture()
  try {
    value.db.prepare('UPDATE sync_state SET sync_status = ? WHERE device_id = ?').run('syncing', remoteId)
    let acknowledgements = await buildLocalGoogleDriveAccountDeviceAcknowledgementsV2({
      db: value.db, safeStorage, storageDirectory: value.directory, workspaceId,
      registrations: [value.localRegistration, value.remoteRegistration],
      credentialBindings: [{ registration: value.localRegistration, binding: value.localBinding }],
      platform: 'win32'
    })
    assert.equal(acknowledgements.length, 0)

    value.db.prepare('UPDATE sync_state SET sync_status = ?, last_server_sequence = 3 WHERE device_id = ?')
      .run('idle', remoteId)
    acknowledgements = await buildLocalGoogleDriveAccountDeviceAcknowledgementsV2({
      db: value.db, safeStorage, storageDirectory: value.directory, workspaceId,
      registrations: [value.localRegistration, value.remoteRegistration],
      credentialBindings: [{ registration: value.localRegistration, binding: value.localBinding }],
      platform: 'win32'
    })
    assert.equal(acknowledgements.length, 0)
  } finally {
    value.close()
  }
})

test('does not acknowledge an origin with a pending conflict', async () => {
  const value = await fixture()
  try {
    value.db.prepare('INSERT INTO sync_conflict_records(origin_device_id, resolution_status) VALUES (?, ?)')
      .run(remoteId, 'pending')
    const acknowledgements = await buildLocalGoogleDriveAccountDeviceAcknowledgementsV2({
      db: value.db, safeStorage, storageDirectory: value.directory, workspaceId,
      registrations: [value.localRegistration, value.remoteRegistration],
      credentialBindings: [{ registration: value.localRegistration, binding: value.localBinding }],
      platform: 'win32'
    })
    assert.equal(acknowledgements.length, 0)
  } finally {
    value.close()
  }
})

test('refuses to acknowledge a cursor whose origin is absent from the verified registry', async () => {
  const value = await fixture()
  try {
    assert.throws(() => value.db.prepare(`
      INSERT INTO sync_cloud_receive_cursors(workspace_id, origin_device_id, last_applied_sequence, updated_at)
      VALUES (?, ?, 1, '2026-12-26 12:10:00')
    `).run(workspaceId, 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'))
    value.db.prepare('INSERT INTO devices(id, status) VALUES (?, ?)').run('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'cloud')
    value.db.prepare('INSERT INTO sync_state(device_id, sync_status, last_server_sequence) VALUES (?, ?, 1)')
      .run('cccccccc-cccc-4ccc-8ccc-cccccccccccc', 'idle')
    return assert.rejects(buildLocalGoogleDriveAccountDeviceAcknowledgementsV2({
      db: value.db, safeStorage, storageDirectory: value.directory, workspaceId,
      registrations: [value.localRegistration, value.remoteRegistration],
      credentialBindings: [{ registration: value.localRegistration, binding: value.localBinding }],
      platform: 'win32'
    }), /outside the verified account registry/)
  } finally {
    value.close()
  }
})

test('refuses to create acknowledgements while the local computer is not idle', async () => {
  const value = await fixture()
  try {
    value.db.prepare('UPDATE sync_state SET sync_status = ? WHERE device_id = ?').run('syncing', localId)
    await assert.rejects(buildLocalGoogleDriveAccountDeviceAcknowledgementsV2({
      db: value.db, safeStorage, storageDirectory: value.directory, workspaceId,
      registrations: [value.localRegistration, value.remoteRegistration],
      credentialBindings: [{ registration: value.localRegistration, binding: value.localBinding }],
      platform: 'win32'
    }), /pending synchronization or recovery/)
  } finally {
    value.close()
  }
})
