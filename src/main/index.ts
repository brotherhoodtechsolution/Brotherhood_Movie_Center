import { app, shell, BrowserWindow, ipcMain } from 'electron'
import { join } from 'path'
import { mkdir } from 'node:fs/promises'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { getDatabase, closeDatabase } from './database/connection'
import { initializeDatabase } from './database/schema'
import { runMigrations } from './database/migrations'
import { registerDatabaseHandlers } from './database/handlers'
import { registerExcelHandlers } from './excel/handlers'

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
    'BrotherHood Movie Center',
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

function createWindow(): void {
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 900,
    height: 670,
    show: false,
    autoHideMenuBar: true,
    ...(process.platform === 'linux' ? { icon } : {}),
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
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url)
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
app.whenReady().then(() => {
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

app.on('before-quit', () => {
  closeDatabase()
})
// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.
