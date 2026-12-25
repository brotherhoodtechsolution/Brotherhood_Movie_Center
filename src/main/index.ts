import { app, shell, BrowserWindow, ipcMain, nativeImage, safeStorage, dialog } from 'electron'
import { join } from 'path'
import { fileURLToPath } from 'node:url'
import { mkdir } from 'node:fs/promises'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { getDatabase, closeDatabase } from './database/connection'
import { initializeDatabase } from './database/schema'
import { runMigrations } from './database/migrations'
import { registerDatabaseHandlers } from './database/handlers'
import { registerExcelHandlers } from './excel/handlers'
import { registerAuthHandlers, stopAuthLanListener } from './auth'
import { ensureLocalDeviceSigningKey, signLocalDeviceMessage } from './database/sync-device-key-storage'
import { ensureLocalLanTlsCa } from './database/sync-lan-tls-provisioning'
import { createGoogleDriveSyncScheduler } from './database/sync-google-drive-scheduler'

// Use the company name instead of Electron's default development identity.
app.setName('Brotherhood Tech Solution')

// Keep unpackaged development runs isolated from the installed application's
// userData, including device signing keys and LAN TLS trust material.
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

  // Keep the per-installation signing private key outside SQLite and backups.
  // If OS-backed encryption is unavailable, leave synchronization disabled.
  const syncStorageDirectory = join(app.getPath('userData'), 'BrotherHoodMovieCenter', 'secure-sync')
  try {
    const signingIdentity = await ensureLocalDeviceSigningKey(
      database,
      safeStorage,
      syncStorageDirectory
    )
    console.log('Local device signing identity is ready:', signingIdentity.keyFingerprint)

    const lanTls = await ensureLocalLanTlsCa(
      safeStorage,
      syncStorageDirectory,
      signingIdentity.deviceId,
      (message) => signLocalDeviceMessage(
        database,
        safeStorage,
        syncStorageDirectory,
        message
      )
    )
    console.log(
      'Local LAN TLS trust anchor is ready:',
      lanTls.attestation.certificateSha256,
      'created:',
      lanTls.created
    )
  } catch (error) {
    console.error('Device sync identity or LAN TLS trust anchor unavailable; synchronization remains disabled:', error)
  }

  void runAutomaticBackup().catch((error) => {
    console.error('Automatic database backup failed:', error)
  })
  setInterval(() => {
    void runAutomaticBackup().catch((error) => {
      console.error('Automatic database backup failed:', error)
    })
  }, 60 * 60 * 1000)

  // Register authentication before application data handlers.
  registerAuthHandlers({
    safeStorage,
    syncStorageDirectory: join(app.getPath('userData'), 'BrotherHoodMovieCenter', 'secure-sync')
  })

  activeGoogleDriveSyncScheduler = createGoogleDriveSyncScheduler({
    db: database,
    safeStorage,
    storageDirectory: syncStorageDirectory,
    onError: (error) => console.error('Background Google Drive sync cycle failed:', error)
  })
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

  void Promise.all([
    activeGoogleDriveSyncScheduler?.stop(),
    stopAuthLanListener()
  ]).then(() => {
    shutdownComplete = true
    closeDatabase()
    app.quit()
  }).catch((error) => {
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
