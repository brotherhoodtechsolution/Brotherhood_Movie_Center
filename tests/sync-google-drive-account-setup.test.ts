import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import { completeGoogleDriveAccountSetup } from '../src/main/database/sync-google-drive-account-setup.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'

function fixture(ready = 'true'): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  initializeDatabase(db)
  runMigrations(db)
  db.prepare(`
    INSERT INTO app_settings(setting_key, setting_value)
    VALUES ('google_drive_auto_workspace_id', ?),
      ('google_drive_auto_sync_ready', ?),
      ('google_drive_auto_retry_failure_count', '3'),
      ('google_drive_auto_retry_after', '60000')
  `).run(workspaceId, ready)
  return db
}

function ready(db: Database.Database): string | undefined {
  return (db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_ready'"
  ).get() as { setting_value: string } | undefined)?.setting_value
}

test('keeps automatic sync disabled when workspace initialization fails', async () => {
  const db = fixture()
  try {
    await assert.rejects(completeGoogleDriveAccountSetup({
      db, workspaceId,
      initializeWorkspace: async () => { throw new Error('simulated restore interruption') },
      registerDevice: async () => { assert.fail('registration must not run after restore failure') }
    }), /Google Drive workspace initialization failed: simulated restore interruption/)
    assert.equal(ready(db), 'false')
  } finally { db.close() }
})

test('keeps automatic sync disabled when device registration fails after restore', async () => {
  const db = fixture()
  try {
    await assert.rejects(completeGoogleDriveAccountSetup({
      db, workspaceId,
      initializeWorkspace: async () => ({ status: 'restored' }),
      registerDevice: async () => { throw new Error('simulated credential publication failure') }
    }), /Google Drive device registration failed: simulated credential publication failure/)
    assert.equal(ready(db), 'false')
  } finally { db.close() }
})

test('allows an interrupted setup to retry and enables sync only after both stages succeed', async () => {
  const db = fixture()
  try {
    let registrationAttempts = 0
    const initializeWorkspace = async (): Promise<{ status: string }> => ({ status: 'restored' })
    const registerDevice = async (): Promise<{ deviceId: string }> => {
      registrationAttempts += 1
      if (registrationAttempts === 1) throw new Error('temporary Drive failure')
      return { deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
    }

    await assert.rejects(completeGoogleDriveAccountSetup({
      db, workspaceId, initializeWorkspace, registerDevice
    }), /Google Drive device registration failed: temporary Drive failure/)
    assert.equal(ready(db), 'false')

    const result = await completeGoogleDriveAccountSetup({
      db, workspaceId, initializeWorkspace, registerDevice
    })
    assert.deepEqual(result, {
      initialSync: { status: 'restored' },
      deviceRegistration: { deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
    })
    assert.equal(registrationAttempts, 2)
    assert.equal(ready(db), 'true')
    const retryState = db.prepare(`
      SELECT COUNT(*) AS count FROM app_settings
      WHERE setting_key IN ('google_drive_auto_retry_failure_count', 'google_drive_auto_retry_after')
    `).get() as { count: number }
    assert.equal(retryState.count, 0, 'completed setup must clear retry state from the previous connection')
  } finally { db.close() }
})

test('does not complete setup if the saved workspace changes during device registration', async () => {
  const db = fixture()
  try {
    let registrationCompleted = false
    await assert.rejects(completeGoogleDriveAccountSetup({
      db, workspaceId,
      initializeWorkspace: async () => ({ status: 'restored' }),
      registerDevice: async (): Promise<{ deviceId: string }> => {
        registrationCompleted = true
        db.prepare("UPDATE app_settings SET setting_value = '44444444-4444-4444-8444-444444444444' WHERE setting_key = 'google_drive_auto_workspace_id'").run()
        return { deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
      }
    }), /workspace changed during automatic setup/)
    assert.equal(registrationCompleted, true)
    assert.equal(ready(db), 'false')
  } finally { db.close() }
})

test('keeps sync disabled when the final readiness transaction cannot commit', async () => {
  const db = fixture()
  try {
    db.exec(`
      CREATE TRIGGER reject_sync_ready
      BEFORE UPDATE ON app_settings
      WHEN NEW.setting_key = 'google_drive_auto_sync_ready' AND NEW.setting_value = 'true'
      BEGIN SELECT RAISE(ABORT, 'simulated readiness storage failure'); END;
    `)
    let registrationCompleted = false
    await assert.rejects(completeGoogleDriveAccountSetup({
      db, workspaceId,
      initializeWorkspace: async () => ({ status: 'restored' }),
      registerDevice: async (): Promise<{ deviceId: string }> => {
        registrationCompleted = true
        return { deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
      }
    }), /simulated readiness storage failure/)
    assert.equal(registrationCompleted, true)
    assert.equal(ready(db), 'false')
  } finally { db.close() }
})

test('does not complete setup if the saved workspace changes between stages', async () => {
  const db = fixture()
  try {
    let registrationCalled = false
    await assert.rejects(completeGoogleDriveAccountSetup({
      db, workspaceId,
      initializeWorkspace: async () => {
        db.prepare("UPDATE app_settings SET setting_value = '44444444-4444-4444-8444-444444444444' WHERE setting_key = 'google_drive_auto_workspace_id'").run()
        return { status: 'published' }
      },
      registerDevice: async () => {
        registrationCalled = true
        return { deviceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
      }
    }), /workspace changed during automatic setup/)
    assert.equal(registrationCalled, false)
    assert.equal(ready(db), 'false')
  } finally { db.close() }
})
