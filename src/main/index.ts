import { app, shell, BrowserWindow, ipcMain, nativeImage, safeStorage, dialog } from 'electron'
import { join } from 'path'
import { fileURLToPath } from 'node:url'
import { mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { getDatabase, closeDatabase } from './database/connection'
import { initializeDatabase } from './database/schema'
import { runMigrations } from './database/migrations'
import { registerDatabaseHandlers } from './database/handlers'
import { registerExcelHandlers } from './excel/handlers'
import { registerAuthHandlers } from './auth'
import { beginGoogleDriveAccountSyncShutdown, cancelGoogleDriveAccountSyncShutdown } from './database/sync-google-drive-account-sync'
import { createGoogleDriveSyncScheduler } from './database/sync-google-drive-scheduler'
import { createGoogleDriveAccountSetupRecovery } from './database/sync-google-drive-account-setup-recovery'
import { ensureLocalDeviceSigningKey } from './database/sync-device-key-storage'

// Keep Electron safeStorage's application identity aligned with the profile
// that owns each installation's encrypted credentials.
const isDevelopmentBuild = !app.isPackaged
app.setName(isDevelopmentBuild
  ? 'Brotherhood Tech Solution Development'
  : 'Brotherhood Tech Solution')

// Keep unpackaged development runs isolated from the installed application's
// userData, including the local database and synchronization settings.
// Packaged production builds retain the existing userData location.
if (!app.isPackaged) {
  app.setPath(
    'userData',
    join(app.getPath('appData'), 'Brotherhood Tech Solution Development')
  )
}

async function runAutomaticBackup(): Promise<void> {
  const database = getDatabase()
  const enabled = database
    .prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'auto_backup'")
    .get() as { setting_value: string } | undefined

  if (enabled?.setting_value !== 'true') return

  const now = new Date()
  const dateKey = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')
  ].join('-')

  const lastBackup = database
    .prepare("SELECT setting_value FROM app_settings WHERE setting_key = 'auto_backup_last_date'")
    .get() as { setting_value: string } | undefined

  if (lastBackup?.setting_value === dateKey) return

  const backupDirectory = join(
    app.getPath('documents'),
    app.isPackaged ? 'BrotherHood Movie Center' : 'BrotherHood Movie Center Development',
    'Backups'
  )
  await mkdir(backupDirectory, { recursive: true })

  const backupPath = join(backupDirectory, `BrotherHood_Auto_Backup_${dateKey}.db`)
  await database.backup(backupPath)

  database.prepare(`
    INSERT INTO app_settings (setting_key, setting_value, updated_at)
    VALUES ('auto_backup_last_date', ?, CURRENT_TIMESTAMP)
    ON CONFLICT(setting_key) DO UPDATE SET
      setting_value = excluded.setting_value,
      updated_at = CURRENT_TIMESTAMP
  `).run(dateKey)

  console.log('Automatic database backup completed:', backupPath)
}

let activeGoogleDriveSyncScheduler: ReturnType<typeof createGoogleDriveSyncScheduler> | null = null
let activeGoogleDriveSetupRecovery: ReturnType<typeof createGoogleDriveAccountSetupRecovery> | null = null

let splashWindow: BrowserWindow | null = null
let splashStartedAt = 0

function createSplashWindow(): void {
  splashStartedAt = Date.now()
  splashWindow = new BrowserWindow({
    width: 540,
    height: 540,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    show: false,
    center: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    backgroundColor: '#071522',
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  // Convert the imported asset to an embedded image so the splash does not depend on
  // Chromium resolving an Electron/Vite asset path from a data: document.
  const logoPath = icon.startsWith('file://') ? fileURLToPath(icon) : icon
  const logoImage = nativeImage.createFromPath(logoPath)
  const logoUrl = logoImage.toDataURL()
  const splashHtml = `<!doctype html>
<html>
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src file: data:; style-src 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Brotherhood Movie Center</title>
  <style>
    * { box-sizing: border-box; }
    html, body { width: 100%; height: 100%; margin: 0; overflow: hidden; }
    body {
      display: flex; align-items: center; justify-content: center;
      background: radial-gradient(ellipse at center, #173149 0%, #0b1c2b 58%, #06111c 100%);
      color: #f4eee7; font-family: "Segoe UI", Arial, sans-serif;
    }
    .content { width: 100%; display: flex; flex-direction: column; align-items: center; padding: 30px 34px 26px; }
    img { width: 390px; height: 390px; max-width: 100%; object-fit: contain; filter: drop-shadow(0 12px 28px rgba(0,0,0,.38)); }
    .caption { margin-top: 14px; font-size: 12px; letter-spacing: 3px; text-transform: uppercase; color: #d8b49b; }
    .track { width: 190px; height: 3px; margin-top: 20px; overflow: hidden; border-radius: 4px; background: rgba(255,255,255,.14); }
    .bar { width: 42%; height: 100%; border-radius: 4px; background: linear-gradient(90deg, #8e202a, #e0b69a); animation: loading 1.25s ease-in-out infinite; }
    @keyframes loading { 0% { transform: translateX(-110%); } 100% { transform: translateX(350%); } }
  </style>
</head>
<body>
  <main class="content">
    <img src="${logoUrl}" alt="Brotherhood Tech Solution">
    <div class="caption">Brotherhood Movie Center</div>
    <div class="track"><div class="bar"></div></div>
  </main>
</body>
</html>`
  void splashWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(splashHtml)}`)
  splashWindow.once('ready-to-show', () => splashWindow?.show())
  splashWindow.on('closed', () => { splashWindow = null })
}

function createWindow(): void {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 900,
    height: 670,
    show: false,
    autoHideMenuBar: true,
    title: 'Brotherhood Tech Solution',
    icon: nativeImage.createFromPath(icon.startsWith('file://') ? fileURLToPath(icon) : icon),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    console.error('PRELOAD ERROR:', preloadPath)
    console.error(error)
  })

  mainWindow.on('ready-to-show', () => {
    const remainingSplashTime = Math.max(0, 5000 - (Date.now() - splashStartedAt))
    setTimeout(() => {
      if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close()
      if (!mainWindow.isDestroyed()) mainWindow.show()
    }, remainingSplashTime)
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    try {
      const target = new URL(details.url)
      if (target.protocol === 'https:' || target.protocol === 'http:') {
        void shell.openExternal(target.toString())
      }
    } catch {
      // Ignore malformed or unsupported external URLs.
    }
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
  createSplashWindow()

  // Initialize the local SQLite database
  const database = getDatabase()

  initializeDatabase(database)
  runMigrations(database)

  void runAutomaticBackup().catch((error) => {
    console.error('Automatic database backup failed:', error)
  })
  setInterval(() => {
    void runAutomaticBackup().catch((error) => {
      console.error('Automatic database backup failed:', error)
    })
  }, 60 * 60 * 1000)

  // Register authentication before application data handlers.
  const secureSyncDirectory = join(app.getPath('userData'), 'secure-sync')
  const secureSyncRecoveryDirectory = join(
    app.getPath('documents'),
    app.isPackaged ? 'BrotherHood Movie Center' : 'BrotherHood Movie Center Development',
    'Backups',
    'secure-sync'
  )

  // A previous development profile stored the signing envelope one directory
  // below userData. Recover it only when the canonical file is absent; the
  // storage helper verifies the active DB credential and decrypts the private
  // key before writing a canonical copy. The legacy source is never removed.
  const legacyDevelopmentSecureSyncDirectory = join(
    app.getPath('userData'),
    'BrotherHoodMovieCenter',
    'secure-sync'
  )
  const canonicalDeviceKeyPath = join(secureSyncDirectory, 'device-signing-key.json')
  const legacyDevelopmentDeviceKeyPath = join(
    legacyDevelopmentSecureSyncDirectory,
    'device-signing-key.json'
  )
  if (!app.isPackaged &&
      !existsSync(canonicalDeviceKeyPath) &&
      existsSync(legacyDevelopmentDeviceKeyPath)) {
    try {
      await ensureLocalDeviceSigningKey(
        database,
        safeStorage,
        secureSyncDirectory,
        process.platform,
        secureSyncRecoveryDirectory,
        [legacyDevelopmentSecureSyncDirectory]
      )
      console.log('Recovered the existing development device signing key from its legacy profile location.')
    } catch (error) {
      console.error(
        'Existing development device signing key could not be migrated; the original key and identity were preserved:',
        error
      )
    }
  }

  registerAuthHandlers({
    safeStorage,
    storageDirectory: secureSyncDirectory,
    recoveryDirectory: secureSyncRecoveryDirectory
  })
  activeGoogleDriveSyncScheduler = createGoogleDriveSyncScheduler({
    db: database,
    safeStorage,
    storageDirectory: secureSyncDirectory,
    recoveryDirectory: secureSyncRecoveryDirectory,
    onError: (error) => console.error('Background Google Drive sync cycle failed:', error)
  })

  // Resume interrupted account setup immediately and retry transient failures
  // with bounded backoff while the app remains open. Normal sync stays gated
  // until restore and device registration have both completed.
  activeGoogleDriveSetupRecovery = createGoogleDriveAccountSetupRecovery({
    db: database,
    safeStorage,
    storageDirectory: secureSyncDirectory,
    recoveryDirectory: secureSyncRecoveryDirectory,
    runSyncNow: async () => { await activeGoogleDriveSyncScheduler?.runNow() },
    onError: (error) => console.error('Automatic Google Drive setup recovery will retry:', error)
  })
  activeGoogleDriveSetupRecovery.start()

  activeGoogleDriveSyncScheduler.start()

  // Register database communication handlers
  registerDatabaseHandlers()

  // Register Excel import/export handlers
  registerExcelHandlers()

  console.log('Brother Hood database initialized successfully')
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.brotherhoodtechsolution.moviecenter')

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // IPC test
  ipcMain.on('ping', () => console.log('pong'))

  createWindow()

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

let shutdownComplete = false
let shutdownInProgress = false

app.on('before-quit', (event) => {
  if (shutdownComplete) return
  event.preventDefault()
  if (shutdownInProgress) return
  shutdownInProgress = true
  const database = getDatabase()
  // Install the database-scoped gate synchronously before awaiting scheduler
  // shutdown, so IPC/manual requests cannot race database closure.
  const syncDrain = beginGoogleDriveAccountSyncShutdown(database)

  void Promise.all([
    activeGoogleDriveSetupRecovery?.stop(),
    activeGoogleDriveSyncScheduler?.stop(),
    syncDrain
  ]).then(() => {
    shutdownComplete = true
    closeDatabase()
    app.quit()
  }).catch((error) => {
    cancelGoogleDriveAccountSyncShutdown(database)
    console.error('Unable to stop background services cleanly; application shutdown was cancelled:', error)
    dialog.showErrorBox(
      'Background services could not be stopped',
      'The application has kept its database open because background services did not confirm shutdown. Please retry closing the application.\n\n' +
        (error instanceof Error ? error.message : 'Unknown shutdown error')
    )
  }).finally(() => {
    shutdownInProgress = false
  })
})
// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.
