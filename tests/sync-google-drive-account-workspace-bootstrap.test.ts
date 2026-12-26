import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import {
  assertAccountCheckpointRegistryCompatibility,
  hasGoogleDriveBootstrapBusinessHistory
} from '../src/main/database/sync-google-drive-account-workspace-bootstrap.ts'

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

test('refuses legacy snapshot fallback when checkpoints do not match the verified registry', () => {
  assert.throws(
    () => assertAccountCheckpointRegistryCompatibility(['a'.repeat(64)], 'b'.repeat(64)),
    /will not fall back to an older single-computer snapshot/
  )
})

test('allows checkpoint selection when at least one candidate matches the verified registry', () => {
  assert.doesNotThrow(() =>
    assertAccountCheckpointRegistryCompatibility(['a'.repeat(64), 'b'.repeat(64)], 'b'.repeat(64))
  )
})

test('allows legacy bootstrap only when no v2 checkpoints exist', () => {
  assert.doesNotThrow(() => assertAccountCheckpointRegistryCompatibility([], 'b'.repeat(64)))
})
