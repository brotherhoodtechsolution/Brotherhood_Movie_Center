import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import {
  resumeGoogleDriveAccountSetupAtStartup,
  type ResumeGoogleDriveStartupSetupDependencies
} from '../src/main/database/sync-google-drive-account-startup.ts'
import type { GoogleDriveAutomaticWorkspace } from '../src/main/database/sync-google-drive-automatic-workspace.ts'
import type { SecureStorageAdapter } from '../src/main/database/sync-device-key-storage.ts'

const workspaceId = '33333333-3333-4333-8333-333333333333'
const workspaceFileId = 'driveWorkspaceFile123'
const googleSubject = 'google-subject-123'
const encryptedToken = Buffer.from('encrypted-refresh-token').toString('base64')

function fixture(ready = 'false'): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  initializeDatabase(db)
  runMigrations(db)
  db.prepare(`
    INSERT INTO app_settings(setting_key, setting_value)
    VALUES ('google_drive_auto_refresh_token_encrypted', ?),
      ('google_drive_auto_workspace_file_id', ?),
      ('google_drive_auto_workspace_id', ?),
      ('google_drive_auto_google_subject', ?),
      ('google_drive_auto_sync_ready', ?)
  `).run(encryptedToken, workspaceFileId, workspaceId, googleSubject, ready)
  return db
}

const storage = {} as SecureStorageAdapter
const workspace: GoogleDriveAutomaticWorkspace = {
  fileId: workspaceFileId,
  workspaceId,
  protocolVersion: 1
}

function dependencies(overrides: Partial<ResumeGoogleDriveStartupSetupDependencies> = {}): Partial<ResumeGoogleDriveStartupSetupDependencies> {
  return {
    resumeWorkspace: async () => workspace,
    initializeWorkspace: async () => ({ status: 'restored' }) as Awaited<ReturnType<typeof import('../src/main/database/sync-google-drive-account-workspace-bootstrap.ts').initializeGoogleDriveAccountWorkspace>>,
    registerDevice: async () => ({ registration: {} as never, fileId: 'registration-file', digest: 'digest' }),
    ...overrides
  }
}

test('does nothing at startup when automatic account setup is already ready', async () => {
  const db = fixture('true')
  try {
    const result = await resumeGoogleDriveAccountSetupAtStartup({
      db, safeStorage: storage, storageDirectory: 'secure-sync',
      dependencies: {
        resumeWorkspace: async () => { assert.fail('ready setup must not reauthorize Google') }
      }
    })
    assert.deepEqual(result, { status: 'already-ready' })
  } finally { db.close() }
})

test('skips startup recovery when saved account credentials are incomplete', async () => {
  const db = fixture()
  try {
    db.prepare("DELETE FROM app_settings WHERE setting_key = 'google_drive_auto_google_subject'").run()
    const result = await resumeGoogleDriveAccountSetupAtStartup({
      db, safeStorage: storage, storageDirectory: 'secure-sync',
      dependencies: { resumeWorkspace: async () => { assert.fail('incomplete credentials must not access Google') } }
    })
    assert.deepEqual(result, { status: 'skipped', reason: 'credentials-incomplete' })
    assert.equal((db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_ready'").get() as {setting_value:string}).setting_value, 'false')
  } finally { db.close() }
})

test('resumes interrupted setup using the exact saved account and workspace', async () => {
  const db = fixture()
  try {
    const calls: string[] = []
    const deps = dependencies({
      resumeWorkspace: async (input) => {
        calls.push('verify:' + input.workspaceId + ':' + input.googleSubject)
        return workspace
      },
      initializeWorkspace: async () => {
        calls.push('initialize')
        return { status: 'restored' } as Awaited<ReturnType<typeof import('../src/main/database/sync-google-drive-account-workspace-bootstrap.ts').initializeGoogleDriveAccountWorkspace>>
      },
      registerDevice: async () => {
        calls.push('register')
        return { registration: {} as never, fileId: 'registration-file', digest: 'digest' }
      }
    })
    const result = await resumeGoogleDriveAccountSetupAtStartup({
      db, safeStorage: storage, storageDirectory: 'secure-sync',
      dependencies: deps as ResumeGoogleDriveStartupSetupDependencies
    })
    assert.deepEqual(result, { status: 'resumed', workspaceId })
    assert.deepEqual(calls, [
      'verify:' + workspaceId + ':' + googleSubject,
      'initialize',
      'register'
    ])
    assert.equal((db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_ready'").get() as {setting_value:string}).setting_value, 'true')
  } finally { db.close() }
})

test('refuses to resume if the discovered Drive file differs from the saved workspace file', async () => {
  const db = fixture()
  try {
    await assert.rejects(resumeGoogleDriveAccountSetupAtStartup({
      db, safeStorage: storage, storageDirectory: 'secure-sync',
      dependencies: dependencies({
        resumeWorkspace: async () => ({ ...workspace, fileId: 'differentWorkspaceFile456' })
      }) as ResumeGoogleDriveStartupSetupDependencies
    }), /workspace identity changed/)
    assert.equal((db.prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_sync_ready'").get() as {setting_value:string}).setting_value, 'false')
  } finally { db.close() }
})
