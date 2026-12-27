import type Database from 'better-sqlite3'

function setSetupReady(db: Database.Database, ready: boolean): void {
  db.prepare(`
    INSERT INTO app_settings(setting_key, setting_value, updated_at)
    VALUES ('google_drive_auto_sync_ready', ?, CURRENT_TIMESTAMP)
    ON CONFLICT(setting_key) DO UPDATE SET
      setting_value = excluded.setting_value,
      updated_at = CURRENT_TIMESTAMP
  `).run(ready ? 'true' : 'false')
}

/**
 * Runs the resumable first-connection sequence. Readiness is deliberately
 * cleared before either asynchronous stage and is restored only after both
 * workspace initialization and device registration have completed.
 */
export async function completeGoogleDriveAccountSetup<TWorkspace, TDevice>(input: {
  db: Database.Database
  workspaceId: string
  initializeWorkspace: () => Promise<TWorkspace>
  registerDevice: () => Promise<TDevice>
}): Promise<{ initialSync: TWorkspace; deviceRegistration: TDevice }> {
  const assertWorkspace = (): void => {
    const saved = input.db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_workspace_id'"
    ).get() as { setting_value: string } | undefined
    if (!saved || saved.setting_value !== input.workspaceId) {
      throw new Error('The saved Google Drive workspace changed during automatic setup. Reconnect the correct account before continuing.')
    }
  }

  assertWorkspace()
  input.db.transaction(() => setSetupReady(input.db, false))()

  let initialSync: TWorkspace
  try {
    initialSync = await input.initializeWorkspace()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Google Drive workspace initialization failed: ${detail}`, { cause: error })
  }
  assertWorkspace()

  let deviceRegistration: TDevice
  try {
    deviceRegistration = await input.registerDevice()
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Google Drive device registration failed: ${detail}`, { cause: error })
  }
  assertWorkspace()

  input.db.transaction(() => {
    // Recheck within the same transaction as the readiness transition.
    assertWorkspace()
    setSetupReady(input.db, true)
    // A newly completed account setup must not inherit backoff from an older
    // connection or workspace.
    input.db.prepare(`
      DELETE FROM app_settings
      WHERE setting_key IN ('google_drive_auto_retry_failure_count', 'google_drive_auto_retry_after')
    `).run()
  })()

  return { initialSync, deviceRegistration }
}
