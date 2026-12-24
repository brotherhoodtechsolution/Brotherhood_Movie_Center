import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { isGoogleDriveSyncConfigured } from '../src/main/database/sync-google-drive-scheduler.ts'

function createSettingsDatabase(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL
    )
  `)
  return db
}

test('Google Drive background sync requires both encrypted account token and selected folder', () => {
  const db = createSettingsDatabase()
  try {
    assert.equal(isGoogleDriveSyncConfigured(db), false)
    db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run(
      'google_drive_refresh_token_encrypted', 'encrypted-token'
    )
    assert.equal(isGoogleDriveSyncConfigured(db), false)
    db.prepare('INSERT INTO app_settings(setting_key, setting_value) VALUES (?, ?)').run(
      'google_drive_sync_folder_id', 'folder_123456789'
    )
    assert.equal(isGoogleDriveSyncConfigured(db), true)
    db.prepare("UPDATE app_settings SET setting_value = '' WHERE setting_key = 'google_drive_sync_folder_id'").run()
    assert.equal(isGoogleDriveSyncConfigured(db), false)
  } finally {
    db.close()
  }
})
