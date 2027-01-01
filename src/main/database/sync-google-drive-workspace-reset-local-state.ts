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
