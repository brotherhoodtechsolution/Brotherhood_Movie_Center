import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import {initializeDatabase} from '../src/main/database/schema.ts'
import {runMigrations} from '../src/main/database/migrations/index.ts'
import {advanceLocalGoogleDriveWorkspaceResetState,readLocalGoogleDriveWorkspaceResetState,recordImportedGoogleDriveWorkspaceResetState} from '../src/main/database/sync-google-drive-workspace-reset-local-state.ts'
const workspaceId='33333333-3333-4333-8333-333333333333',resetId='44444444-4444-4444-8444-444444444444'
function database():Database.Database{const db=new Database(':memory:');initializeDatabase(db);runMigrations(db);return db}
test('defaults to generation zero',()=>{const db=database();try{assert.deepEqual(readLocalGoogleDriveWorkspaceResetState(db,workspaceId),{generation:0,resetId:null})}finally{db.close()}})
test('advances exactly one generation',()=>{const db=database();try{assert.deepEqual(advanceLocalGoogleDriveWorkspaceResetState(db,{workspaceId,previousGeneration:0,generation:1,resetId}),{generation:1,resetId});assert.throws(()=>advanceLocalGoogleDriveWorkspaceResetState(db,{workspaceId,previousGeneration:0,generation:1,resetId}),/generation changed/);assert.throws(()=>advanceLocalGoogleDriveWorkspaceResetState(db,{workspaceId,previousGeneration:1,generation:3,resetId}),/generation is invalid/)}finally{db.close()}})
test('imports verified generation only into pristine reset state',()=>{const db=database();try{assert.deepEqual(recordImportedGoogleDriveWorkspaceResetState(db,{workspaceId,generation:2,resetId}),{generation:2,resetId});assert.throws(()=>recordImportedGoogleDriveWorkspaceResetState(db,{workspaceId,generation:3,resetId}),/cannot replace an existing local reset history/)}finally{db.close()}})
test('rejects malformed local reset state',()=>{const db=database();try{db.prepare('INSERT INTO app_settings(setting_key,setting_value) VALUES (?,?)').run('google_drive_workspace_reset:'+workspaceId+':generation','2');assert.throws(()=>readLocalGoogleDriveWorkspaceResetState(db,workspaceId),/state is invalid/)}finally{db.close()}})
