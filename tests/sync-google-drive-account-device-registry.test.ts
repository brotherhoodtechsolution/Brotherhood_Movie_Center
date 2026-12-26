import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { reconcileGoogleDriveAccountDeviceRegistry } from '../src/main/database/sync-google-drive-account-device-registry.ts'
import type { GoogleDriveAccountDeviceRegistration } from '../src/main/database/sync-google-drive-account-device-registration.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const localId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const remoteId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const digest = 'a'.repeat(64)
const local: GoogleDriveAccountDeviceRegistration = {
  protocolVersion: 1, workspaceId, deviceId: localId, registrationGeneration: 1,
  deviceName: 'Main Computer',
  supportedEntityTypes: ['bill_payment', 'business_day', 'business_profile', 'expense', 'transaction'],
  registeredAt: '2026-12-26T12:00:00.000Z'
}
const remote: GoogleDriveAccountDeviceRegistration = {
  ...local, deviceId: remoteId, deviceName: 'Sandbox Computer'
}
function reference(deviceId: string, fileId: string): {
  fileId: string
  workspaceId: string
  deviceId: string
  registrationGeneration: number
  digest: string
} {
  return { fileId, workspaceId, deviceId, registrationGeneration: 1, digest }
}
function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings(setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE sync_cloud_account_device_registrations (
      workspace_id TEXT NOT NULL, device_id TEXT NOT NULL,
      registration_generation INTEGER NOT NULL DEFAULT 1 CHECK (registration_generation > 0),
      device_name TEXT NOT NULL, protocol_version INTEGER NOT NULL DEFAULT 1 CHECK (protocol_version = 1),
      supported_entity_types TEXT NOT NULL, registered_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired', 'recovery-required')),
      PRIMARY KEY(workspace_id, device_id, registration_generation)
    );
  `)
  db.prepare("INSERT INTO app_settings VALUES ('sync_device_id', ?)").run(localId)
  return db
}
function dependencies(registrations: GoogleDriveAccountDeviceRegistration[]): {
  list: () => Promise<ReturnType<typeof reference>[]>
  download: (input: { reference: ReturnType<typeof reference> }) => Promise<GoogleDriveAccountDeviceRegistration>
} {
  const refs = registrations.map((item, index) => reference(item.deviceId, 'drive_device_file_' + index.toString().padStart(10, '0')))
  return {
    list: async () => refs,
    download: async ({ reference: ref }: { reference: typeof refs[number] }) => {
      const item = registrations.find(candidate => candidate.deviceId === ref.deviceId)
      if (!item) throw new Error('missing test registration')
      return item
    }
  }
}

test('reconciles and persists all verified account device registrations', async () => {
  const db = fixture()
  try {
    const result = await reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: dependencies([local, remote])
    })
    assert.deepEqual([...result.registeredDeviceIds].sort(), [localId, remoteId].sort())
    assert.equal(result.registrations.length, 2)
    const rows = db.prepare('SELECT device_id, status FROM sync_cloud_account_device_registrations ORDER BY device_id')
      .all() as { device_id: string; status: string }[]
    assert.deepEqual(rows, [
      { device_id: localId, status: 'active' },
      { device_id: remoteId, status: 'active' }
    ])
  } finally { db.close() }
})

test('does not accept a cloud registry that omits this computer', async () => {
  const db = fixture()
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: dependencies([remote])
    }), /not registered/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('rejects multiple generations for one computer before persisting', async () => {
  const db = fixture()
  const generationTwo = { ...local, registrationGeneration: 2 }
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: dependencies([local, generationTwo])
    }), /Multiple account registration generations/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 0)
  } finally { db.close() }
})

test('rejects a cloud registry that removes a previously known computer', async () => {
  const db = fixture()
  db.prepare(`
    INSERT INTO sync_cloud_account_device_registrations (
      workspace_id, device_id, registration_generation, device_name,
      protocol_version, supported_entity_types, registered_at, last_seen_at, status
    ) VALUES (?, ?, 1, ?, 1, ?, ?, ?, 'active')
  `).run(workspaceId, remoteId, remote.deviceName, JSON.stringify(remote.supportedEntityTypes), remote.registeredAt, remote.registeredAt)
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: dependencies([local])
    }), /missing a previously known computer registration/)
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM sync_cloud_account_device_registrations').get() as { count: number }).count, 1)
  } finally { db.close() }
})

test('does not silently reactivate a locally retired registration', async () => {
  const db = fixture()
  db.prepare(`
    INSERT INTO sync_cloud_account_device_registrations (
      workspace_id, device_id, registration_generation, device_name,
      protocol_version, supported_entity_types, registered_at, last_seen_at, status
    ) VALUES (?, ?, 1, ?, 1, ?, ?, ?, 'retired')
  `).run(workspaceId, localId, local.deviceName, JSON.stringify(local.supportedEntityTypes), local.registeredAt, local.registeredAt)
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: dependencies([local])
    }), /conflicts with the verified cloud registry/)
    const row = db.prepare('SELECT status FROM sync_cloud_account_device_registrations WHERE device_id = ?').get(localId) as { status: string }
    assert.equal(row.status, 'retired')
  } finally { db.close() }
})

test('rejects a downloaded registration with a mismatched workspace', async () => {
  const db = fixture()
  try {
    await assert.rejects(reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken: 'access-token', workspaceId,
      dependencies: {
        list: async () => [reference(localId, 'drive_device_file_0000000000')],
        download: async () => ({ ...local, workspaceId: '44444444-4444-4444-8444-444444444444' })
      }
    }), /does not match its cloud reference/)
  } finally { db.close() }
})
