import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import { hasGoogleDriveBootstrapBusinessHistory } from '../src/main/database/sync-google-drive-account-workspace-bootstrap.ts'

test('default empty business profile does not create an empty cloud master', () => {
  const db = new Database(':memory:')
  try {
    initializeDatabase(db)
    runMigrations(db)
    assert.equal(hasGoogleDriveBootstrapBusinessHistory(db), false)
  } finally {
    db.close()
  }
})

test('customized business profile is preserved as initial cloud business history', () => {
  const db = new Database(':memory:')
  try {
    initializeDatabase(db)
    runMigrations(db)
    db.prepare('UPDATE business_profile SET business_name = ? WHERE id = 1').run('Brotherhood Cinema')
    assert.equal(hasGoogleDriveBootstrapBusinessHistory(db), true)
  } finally {
    db.close()
  }
})
