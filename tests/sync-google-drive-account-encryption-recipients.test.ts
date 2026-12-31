import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { discoverGoogleDriveAccountEncryptionRecipients } from '../src/main/database/sync-google-drive-account-encryption-recipients.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'
import type { GoogleDriveAccountDeviceCredentialBinding } from '../src/main/database/sync-google-drive-account-device-credential-binding.ts'
import type { GoogleDriveAccountDeviceEncryptionKeyBinding } from '../src/main/database/sync-google-drive-account-device-encryption-key-binding.ts'

const workspaceId = '11111111-1111-4111-8111-111111111111'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE sync_cloud_account_device_registrations (
      workspace_id TEXT NOT NULL, device_id TEXT NOT NULL, registration_generation INTEGER NOT NULL,
      status TEXT NOT NULL, PRIMARY KEY (workspace_id, device_id, registration_generation)
    );
  `)
  db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)').run('sync_device_id', localId)
  const insert = db.prepare('INSERT INTO sync_cloud_account_device_registrations (workspace_id, device_id, registration_generation, status) VALUES (?, ?, 1, ?)')
  insert.run(workspaceId, localId, 'active')
  insert.run(workspaceId, remoteId, 'active')
  return db
}

type TestDependencies = NonNullable<Parameters<typeof discoverGoogleDriveAccountEncryptionRecipients>[0]['dependencies']>
type TestReference = { fileId: string; workspaceId: string; deviceId: string; registrationGeneration: number; bindingId: string; digest: string }

function dependencies(options: { omitRemoteEncryption?: boolean } = {}): TestDependencies {
  const registrations = [localId, remoteId].map(deviceId => ({
    protocolVersion: 1 as const, workspaceId, deviceId, registrationGeneration: 1,
    deviceName: deviceId === localId ? 'Local' : 'Remote',
    supportedEntityTypes: ['business_day'], registeredAt: '2026-12-29T10:00:00.000Z'
  }))
  const signingBinding = { protocolVersion: 1, bindingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    workspaceId, deviceId: remoteId, registrationGeneration: 1, registrationDigest: 'a'.repeat(64),
    publicKeyDerBase64: 'AA==', keyFingerprintSha256: 'b'.repeat(64),
    createdAt: '2026-12-29T10:00:00.000Z', signatureBase64Url: 'A'.repeat(86)
  } as GoogleDriveAccountDeviceCredentialBinding
  const encryptionBinding = { protocolVersion: 1, bindingId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    workspaceId, deviceId: remoteId, registrationGeneration: 1, registrationDigest: 'a'.repeat(64),
    signingBindingId: signingBinding.bindingId, signingKeyFingerprintSha256: signingBinding.keyFingerprintSha256,
    encryptionPublicKeyDerBase64: 'AQ==', encryptionKeyFingerprintSha256: 'e'.repeat(64),
    createdAt: '2026-12-29T10:00:00.000Z', signatureBase64Url: 'B'.repeat(86)
  } as GoogleDriveAccountDeviceEncryptionKeyBinding
  const references = (deviceId: string): TestReference => ({
    fileId: 'file-' + deviceId, workspaceId, deviceId, registrationGeneration: 1,
    bindingId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', digest: 'a'.repeat(64)
  })
  return {
    listRegistrations: async () => [references(localId), references(remoteId)],
    listCredentialBindings: async () => [references(localId), references(remoteId)],
    listEncryptionBindings: async () => options.omitRemoteEncryption ? [references(localId)] : [references(localId), references(remoteId)],
    downloadRegistration: async ({ reference }: { reference: { deviceId: string } }) => registrations.find(item => item.deviceId === reference.deviceId)!,
    downloadCredentialBinding: async ({ registration }: { registration: GoogleDriveAccountDeviceRegistration }) => ({
      ...signingBinding, deviceId: registration.deviceId
    }) as GoogleDriveAccountDeviceCredentialBinding,
    downloadEncryptionBinding: async ({ registration }: { registration: GoogleDriveAccountDeviceRegistration }) => ({
      ...encryptionBinding, deviceId: registration.deviceId
    }) as GoogleDriveAccountDeviceEncryptionKeyBinding
  }
}

test('recipient discovery returns only verified active remote devices', async () => {
  const db = fixture()
  try {
    const recipients = await discoverGoogleDriveAccountEncryptionRecipients({
      db, accessToken: 'x'.repeat(30), workspaceId, dependencies: dependencies()
    })
    assert.equal(recipients.length, 1)
    assert.equal(recipients[0].deviceId, remoteId)
    assert.equal(recipients[0].deviceName, 'Remote')
    assert.equal(recipients[0].encryptionKeyFingerprintSha256, 'e'.repeat(64))
  } finally { db.close() }
})

test('recipient discovery blocks delivery if any active device has no encryption key', async () => {
  const db = fixture()
  try {
    await assert.rejects(
      discoverGoogleDriveAccountEncryptionRecipients({
        db, accessToken: 'x'.repeat(30), workspaceId,
        dependencies: dependencies({ omitRemoteEncryption: true })
      }),
      /has not published all required signed encryption credentials/
    )
  } finally { db.close() }
})

test('recipient discovery blocks an unreconciled Drive registration', async () => {
  const db = fixture()
  try {
    const deps = dependencies()
    deps.listRegistrations = async () => [
      { fileId: 'extra-file', workspaceId, deviceId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', registrationGeneration: 1, digest: 'a'.repeat(64) }
    ]
    await assert.rejects(
      discoverGoogleDriveAccountEncryptionRecipients({ db, accessToken: 'x'.repeat(30), workspaceId, dependencies: deps }),
      /do not match the reconciled local registry/
    )
  } finally { db.close() }
})