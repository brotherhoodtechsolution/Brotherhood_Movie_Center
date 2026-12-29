import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { registerGoogleDriveAccountDevice } from '../src/main/database/sync-google-drive-account-device-registration-service.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const deviceId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function fixture(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings (setting_key TEXT PRIMARY KEY, setting_value TEXT NOT NULL);
    CREATE TABLE devices (id TEXT PRIMARY KEY, device_name TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE sync_cloud_account_device_registrations (
      workspace_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      registration_generation INTEGER NOT NULL,
      device_name TEXT NOT NULL,
      protocol_version INTEGER NOT NULL,
      supported_entity_types TEXT NOT NULL,
      registered_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      status TEXT NOT NULL,
      PRIMARY KEY(workspace_id, device_id, registration_generation)
    );
  `)
  db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run(
    'google_drive_auto_workspace_id', workspaceId
  )
  db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run(
    'sync_device_id', deviceId
  )
  db.prepare('INSERT INTO devices(id, device_name, status) VALUES (?, ?, ?)').run(
    deviceId, 'Main Computer', 'active'
  )
  return db
}

test('retries partial account device registration without changing immutable record identities', async () => {
  const db = fixture()
  const registrations = new Map<string, string>()
  const events = new Map<string, string>()
  const registrationAttempts: string[] = []
  const eventAttempts: string[] = []
  const credentialAttempts: string[] = []
  const encryptionKeyAttempts: string[] = []
  let failFirstEvent = true

  const dependencies: NonNullable<Parameters<typeof registerGoogleDriveAccountDevice>[0]['dependencies']> = {
    getAccessToken: async () => 'google_access_token_value_long_enough_for_validation',
    publishRegistration: async ({ registration }) => {
      const key = registration.deviceId + ':' + registration.registrationGeneration
      registrationAttempts.push(key)
      registrations.set(key, registrations.get(key) ?? 'drive_registration_123456789')
      return { fileId: registrations.get(key) as string, digest: 'a'.repeat(64) }
    },
    publishRegistryEvent: async ({ event }) => {
      eventAttempts.push(event.eventId)
      if (failFirstEvent) {
        failFirstEvent = false
        throw new Error('simulated registry event publication interruption')
      }
      events.set(event.eventId, events.get(event.eventId) ?? 'drive_registry_event_123456789')
      return {
        fileId: events.get(event.eventId) as string,
        workspaceId,
        eventId: event.eventId,
        deviceId,
        registrationGeneration: 1,
        eventType: 'device_registered' as const,
        digest: 'b'.repeat(64)
      }
    },
    publishCredentialBinding: async ({ registration }) => {
      credentialAttempts.push(registration.deviceId)
    },
    publishEncryptionKeyBinding: async ({ registration }) => {
      encryptionKeyAttempts.push(registration.deviceId)
    }
  }

  try {
    const input = {
      db,
      safeStorage: {} as Parameters<typeof registerGoogleDriveAccountDevice>[0]['safeStorage'],
      workspaceId,
      storageDirectory: 'test-secure-sync',
      dependencies
    }
    await assert.rejects(
      registerGoogleDriveAccountDevice(input),
      /simulated registry event publication interruption/
    )
    assert.equal(registrations.size, 1)
    assert.equal(events.size, 0)
    assert.deepEqual(credentialAttempts, [])

    const retry = await registerGoogleDriveAccountDevice(input)
    assert.equal(retry.registration.deviceId, deviceId)
    assert.equal(retry.fileId, 'drive_registration_123456789')
    assert.equal(registrations.size, 1)
    assert.equal(events.size, 1)
    assert.equal(registrationAttempts.length, 2)
    assert.equal(eventAttempts.length, 2)
    assert.equal(eventAttempts[0], eventAttempts[1])
    assert.deepEqual(credentialAttempts, [deviceId])
    assert.deepEqual(encryptionKeyAttempts, [deviceId])
  } finally {
    db.close()
  }
})

test('rejects a different saved workspace before publishing any device registration records', async () => {
  const db = fixture()
  let publicationAttempts = 0
  try {
    await assert.rejects(registerGoogleDriveAccountDevice({
      db,
      safeStorage: {} as Parameters<typeof registerGoogleDriveAccountDevice>[0]['safeStorage'],
      workspaceId: '44444444-4444-4444-8444-444444444444',
      storageDirectory: 'test-secure-sync',
      dependencies: {
        getAccessToken: async () => 'google_access_token_value_long_enough_for_validation',
        publishRegistration: async () => {
          publicationAttempts += 1
          return { fileId: 'drive_registration_123456789', digest: 'a'.repeat(64) }
        }
      }
    }), /workspace does not match/)
    assert.equal(publicationAttempts, 0)
  } finally {
    db.close()
  }
})


test('retries credential-binding publication after registration and registry event are already durable', async () => {
  const db = fixture()
  const registrations = new Map<string, string>()
  const events = new Map<string, string>()
  const registrationAttempts: string[] = []
  const eventAttempts: string[] = []
  const credentialAttempts: string[] = []
  const encryptionKeyAttempts: string[] = []
  let failFirstCredential = true

  const dependencies: NonNullable<Parameters<typeof registerGoogleDriveAccountDevice>[0]['dependencies']> = {
    getAccessToken: async () => 'google_access_token_value_long_enough_for_validation',
    publishRegistration: async ({ registration }) => {
      const key = registration.deviceId + ':' + registration.registrationGeneration
      registrationAttempts.push(key)
      registrations.set(key, registrations.get(key) ?? 'drive_registration_987654321')
      return { fileId: registrations.get(key) as string, digest: 'c'.repeat(64) }
    },
    publishRegistryEvent: async ({ event }) => {
      eventAttempts.push(event.eventId)
      events.set(event.eventId, events.get(event.eventId) ?? 'drive_registry_event_987654321')
      return {
        fileId: events.get(event.eventId) as string,
        workspaceId,
        eventId: event.eventId,
        deviceId,
        registrationGeneration: 1,
        eventType: 'device_registered' as const,
        digest: 'd'.repeat(64)
      }
    },
    publishCredentialBinding: async ({ registration }) => {
      credentialAttempts.push(registration.deviceId)
      if (failFirstCredential) {
        failFirstCredential = false
        throw new Error('simulated credential binding publication interruption')
      }
    },
    publishEncryptionKeyBinding: async ({ registration }) => {
      encryptionKeyAttempts.push(registration.deviceId)
    }
  }

  try {
    const input = {
      db,
      safeStorage: {} as Parameters<typeof registerGoogleDriveAccountDevice>[0]['safeStorage'],
      workspaceId,
      storageDirectory: 'test-secure-sync',
      dependencies
    }
    await assert.rejects(
      registerGoogleDriveAccountDevice(input),
      /simulated credential binding publication interruption/
    )
    assert.equal(registrations.size, 1)
    assert.equal(events.size, 1)
    assert.equal(credentialAttempts.length, 1)

    const retry = await registerGoogleDriveAccountDevice(input)
    assert.equal(retry.registration.deviceId, deviceId)
    assert.equal(retry.fileId, 'drive_registration_987654321')
    assert.equal(registrations.size, 1)
    assert.equal(events.size, 1)
    assert.equal(registrationAttempts.length, 2)
    assert.equal(eventAttempts.length, 2)
    assert.equal(eventAttempts[0], eventAttempts[1])
    assert.deepEqual(credentialAttempts, [deviceId, deviceId])
    assert.deepEqual(encryptionKeyAttempts, [deviceId])
  } finally {
    db.close()
  }
})
