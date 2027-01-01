import type Database from 'better-sqlite3'
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export interface LocalGoogleDriveWorkspaceResetState{generation:number;resetId:string|null}
function keys(workspaceId:string):{generation:string;resetId:string}{if(!UUID.test(workspaceId))throw new Error('Automatic sync workspace identity is invalid.');const prefix='google_drive_workspace_reset:'+workspaceId+':';return{generation:prefix+'generation',resetId:prefix+'reset_id'}}
export function readLocalGoogleDriveWorkspaceResetState(db:Database.Database,workspaceId:string):LocalGoogleDriveWorkspaceResetState{
 const k=keys(workspaceId),rows=db.prepare('SELECT setting_key AS key,setting_value AS value FROM app_settings WHERE setting_key IN (?,?)').all(k.generation,k.resetId) as Array<{key:string;value:string}>,values=new Map(rows.map(r=>[r.key,r.value]))
 const raw=values.get(k.generation),generation=raw===undefined?0:Number(raw),resetId=values.get(k.resetId)??null
 if(!Number.isSafeInteger(generation)||generation<0||(generation===0&&resetId!==null)||(generation>0&&(typeof resetId!=='string'||!UUID.test(resetId))))throw new Error('The locally applied shared-workspace reset state is invalid. Automatic sync is paused.')
 return{generation,resetId}
}
/** Persist inside the same transaction as a coordinated reset. */
export function advanceLocalGoogleDriveWorkspaceResetState(db:Database.Database,input:{workspaceId:string;previousGeneration:number;generation:number;resetId:string}):LocalGoogleDriveWorkspaceResetState{
 if(!Number.isSafeInteger(input.previousGeneration)||input.previousGeneration<0||!Number.isSafeInteger(input.generation)||input.generation!==input.previousGeneration+1||!UUID.test(input.resetId))throw new Error('The requested shared-workspace reset generation is invalid.')
 const current=readLocalGoogleDriveWorkspaceResetState(db,input.workspaceId);if(current.generation!==input.previousGeneration)throw new Error('The local shared-workspace reset generation changed. Reset application is paused.')
 const k=keys(input.workspaceId),save=db.prepare(`INSERT INTO app_settings(setting_key,setting_value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=CURRENT_TIMESTAMP`)
 save.run(k.generation,String(input.generation));save.run(k.resetId,input.resetId);return{generation:input.generation,resetId:input.resetId}
}
/** New installations learn an existing reset generation only inside verified checkpoint import. */
export function recordImportedGoogleDriveWorkspaceResetState(db:Database.Database,input:{workspaceId:string;generation:number;resetId:string|null}):LocalGoogleDriveWorkspaceResetState{
 if(!Number.isSafeInteger(input.generation)||input.generation<0||(input.generation===0&&input.resetId!==null)||(input.generation>0&&(typeof input.resetId!=='string'||!UUID.test(input.resetId))))throw new Error('Imported shared-workspace reset state is invalid.')
 const current=readLocalGoogleDriveWorkspaceResetState(db,input.workspaceId);if(current.generation!==0||current.resetId!==null)throw new Error('A checkpoint cannot replace an existing local reset history.')
 if(input.generation===0)return current
 const k=keys(input.workspaceId),save=db.prepare(`INSERT INTO app_settings(setting_key,setting_value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=CURRENT_TIMESTAMP`)
 save.run(k.generation,String(input.generation));save.run(k.resetId,input.resetId);return{generation:input.generation,resetId:input.resetId}
}

/** Freeze business writes before signing a final-sequence acknowledgement. */
export function markLocalGoogleDriveWorkspaceResetPending(db: Database.Database, input: { resetId: string; generation: number }): void {
  if (!UUID.test(input.resetId) || !Number.isSafeInteger(input.generation) || input.generation < 1) throw new Error('The pending shared-workspace reset marker is invalid.')
  const rows = db.prepare("SELECT setting_key AS key, setting_value AS value FROM app_settings WHERE setting_key IN ('google_drive_workspace_reset_pending_id','google_drive_workspace_reset_pending_generation')").all() as Array<{key:string;value:string}>
  const values = new Map(rows.map(row => [row.key,row.value]))
  const oldId=values.get('google_drive_workspace_reset_pending_id'),oldGeneration=values.get('google_drive_workspace_reset_pending_generation')
  if ((oldId && oldId !== input.resetId) || (oldGeneration && Number(oldGeneration) !== input.generation)) throw new Error('A different shared-workspace reset is already pending on this computer.')
  const save=db.prepare("INSERT INTO app_settings(setting_key,setting_value,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(setting_key) DO UPDATE SET setting_value=excluded.setting_value,updated_at=CURRENT_TIMESTAMP")
  save.run('google_drive_workspace_reset_pending_id',input.resetId)
  save.run('google_drive_workspace_reset_pending_generation',String(input.generation))
}
export function readLocalGoogleDriveWorkspaceResetPending(db: Database.Database): {resetId:string;generation:number}|null {
  const rows=db.prepare("SELECT setting_key AS key,setting_value AS value FROM app_settings WHERE setting_key IN ('google_drive_workspace_reset_pending_id','google_drive_workspace_reset_pending_generation')").all() as Array<{key:string;value:string}>
  const values=new Map(rows.map(row=>[row.key,row.value]))
  const resetId=values.get('google_drive_workspace_reset_pending_id'),raw=values.get('google_drive_workspace_reset_pending_generation')
  if(resetId===undefined&&raw===undefined)return null
  const generation=raw===undefined?NaN:Number(raw)
  if(typeof resetId!=='string'||!UUID.test(resetId)||!Number.isSafeInteger(generation)||generation<1)throw new Error('The pending shared-workspace reset marker is inconsistent. Business writes are blocked.')
  return{resetId,generation}
}
export function clearLocalGoogleDriveWorkspaceResetPending(db: Database.Database): void {
  db.prepare("DELETE FROM app_settings WHERE setting_key IN ('google_drive_workspace_reset_pending_id','google_drive_workspace_reset_pending_generation')").run()
}

let activeBusinessWriteCount = 0
/** Tracks in-flight business writes so reset acknowledgements cannot race a handler already in progress. */
export function beginLocalGoogleDriveBusinessWrite(db: Database.Database): () => void {
  if (readLocalGoogleDriveWorkspaceResetPending(db)) throw new Error('A shared-workspace reset is pending. Business changes are temporarily disabled.')
  activeBusinessWriteCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    activeBusinessWriteCount = Math.max(0, activeBusinessWriteCount - 1)
  }
}
export function getActiveLocalGoogleDriveBusinessWriteCount(): number {
  return activeBusinessWriteCount
}
