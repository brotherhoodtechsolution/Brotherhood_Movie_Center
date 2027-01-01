import { contextBridge, ipcRenderer } from 'electron'

const api = {
  getAuthStatus: () => ipcRenderer.invoke('auth:get-status'),
  completeAdminRecovery: (password: string) => ipcRenderer.invoke('auth:complete-admin-recovery', { password }),
  onAdminRecoveryRequired: (callback: (username: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, username: string): void => callback(username)
    ipcRenderer.on('auth:admin-recovery-required', listener)
    return () => ipcRenderer.removeListener('auth:admin-recovery-required', listener)
  },
  reportActivity: () => ipcRenderer.invoke('auth:activity'),
  unlock: (password: string) => ipcRenderer.invoke('auth:unlock', { password }),
  getAutoLockSettings: () => ipcRenderer.invoke('auth:get-lock-settings'),
  saveAutoLockSettings: (data: { enabled: boolean; minutes: number }) => ipcRenderer.invoke('auth:save-lock-settings', data),
  onSessionLocked: (callback: () => void) => {
    const listener = (): void => callback()
    ipcRenderer.on('auth:locked', listener)
    return () => ipcRenderer.removeListener('auth:locked', listener)
  },
  setupAdmin: (data: { username: string; password: string }) => ipcRenderer.invoke('auth:setup-admin', data),
  login: (data: { username: string; password: string }) => ipcRenderer.invoke('auth:login', data),
  logout: () => ipcRenderer.invoke('auth:logout'),
  changePassword: (data: { currentPassword: string; newPassword: string }) => ipcRenderer.invoke('auth:change-password', data),
  updateAdminUsername: (data: { username: string; currentPassword: string }) => ipcRenderer.invoke('auth:update-username', data),
  getGoogleDriveSyncStatus: () => ipcRenderer.invoke('sync-google-drive:status'),
  connectGoogleDriveAutomaticSync: (forceReauthorization = false) => ipcRenderer.invoke('sync-google-drive:connect-account', forceReauthorization),
  disconnectGoogleDriveSync: () => ipcRenderer.invoke('sync-google-drive:disconnect'),
  runGoogleDriveSync: () => ipcRenderer.invoke('sync-google-drive:run'),
  resolveGoogleDriveConflictKeepLocal: (conflictId: string) => ipcRenderer.invoke('sync-google-drive:resolve-conflict-keep-local', { conflictId }),
  getOrders: () => ipcRenderer.invoke('orders:list'),
  createOrder: (data: { customerName: string; customerPhone: string; itemDescription: string; quantity: number; notes: string }) => ipcRenderer.invoke('orders:create', data),
  acceptOrder: (id: number) => ipcRenderer.invoke('orders:accept', id),
  deleteOrder: (id: number) => ipcRenderer.invoke('orders:delete', id),
  getUsers: () => ipcRenderer.invoke('users:list'),
  createUser: (data: { username: string; password: string; role: 'admin' | 'manager' | 'cashier' }) => ipcRenderer.invoke('users:create', data),
  updateUser: (data: { id: number; role: 'admin' | 'manager' | 'cashier'; isActive: boolean }) => ipcRenderer.invoke('users:update', data),
  resetUserPassword: (data: { id: number; password: string }) => ipcRenderer.invoke('users:reset-password', data),
  getRecentActivity: () => ipcRenderer.invoke('dashboard:get-recent-activity'),

  getDashboardStats: (dateRange?: {
    from: { year: number; month: number; day: number }
    to: { year: number; month: number; day: number }
  }) => ipcRenderer.invoke('dashboard:get-stats', dateRange),

  getTransactions: () => ipcRenderer.invoke('transactions:get-all'),

  saveTransaction: (data: unknown) => ipcRenderer.invoke('transactions:save', data),

  deleteTransaction: (id) => ipcRenderer.invoke('transactions:delete', id),
  getUnpaidBills: () => ipcRenderer.invoke('unpaid-bills:get-all'),
  recordBillPayment: (id: number, amount: number) => ipcRenderer.invoke('unpaid-bills:record-payment', { id, amount }),

  getExpenses: () => ipcRenderer.invoke('expenses:get-all'),

  saveExpense: (data: unknown) => ipcRenderer.invoke('expenses:save', data),

  deleteExpense: (id) => ipcRenderer.invoke('expenses:delete', id),

  getMonthlyAccounting: (year: number, month: number) =>
    ipcRenderer.invoke('accounting:get-monthly', { year, month }),

  getMonthlyReport: (year: number, month: number) =>
  ipcRenderer.invoke('reports:get-monthly', { year, month }),

  getYearlyReport: (year: number) =>
  ipcRenderer.invoke('reports:get-yearly', { year }),

    // Excel Import
  previewExcelImport: () => ipcRenderer.invoke('excel:import-preview'),
  confirmExcelImport: () => ipcRenderer.invoke('excel:import-confirm'),
  exportExcel: (year: number, month: number) =>
    ipcRenderer.invoke('excel:export', year, month),

  getDailyAccounting: (year: number, month: number, day: number) =>
    ipcRenderer.invoke('accounting:get-daily', { year, month, day }),

  saveDailyAccounting: (data: unknown) => ipcRenderer.invoke('accounting:save-daily', data),

  selectBusinessLogo: () => ipcRenderer.invoke('business:select-logo'),

  getBusinessProfile: () => ipcRenderer.invoke('business:get-profile'),

    // General Settings
  getGeneralSettings: () =>
    ipcRenderer.invoke('settings:get-general'),

  saveGeneralSettings: (data: unknown) =>
  ipcRenderer.invoke('settings:save-general', data),

  // Calendar & Regional Settings
getRegionalSettings: () =>
  ipcRenderer.invoke('settings:get-regional'),

saveRegionalSettings: (data: unknown) =>
  ipcRenderer.invoke('settings:save-regional', data),

// Excel & Documents Settings
getDocumentSettings: () =>
  ipcRenderer.invoke('settings:get-documents'),

saveDocumentSettings: (data: unknown) =>
  ipcRenderer.invoke('settings:save-documents', data),

  getBusinessLogo: () => ipcRenderer.invoke('business:get-logo'),

  saveBusinessProfile: (data: unknown) =>
  ipcRenderer.invoke('business:save-profile', data),

  createDatabaseBackup: () =>
  ipcRenderer.invoke('backup:create'),

restoreDatabaseBackup: () =>
  ipcRenderer.invoke('backup:restore'),

  getFreshStartEmailStatus: () => ipcRenderer.invoke('fresh-start-email:get-status'),
  saveFreshStartEmailConfig: (data: { senderEmail: string; appPassword: string }) =>
    ipcRenderer.invoke('fresh-start-email:save-config', data),
  sendFreshStartVerification: (currentPassword: string) =>
    ipcRenderer.invoke('fresh-start:send-verification', { currentPassword }),
  verifyFreshStartCode: (code: string) => ipcRenderer.invoke('fresh-start:verify-code', { code }),
  beginFreshStartReset: () => ipcRenderer.invoke('fresh-start:begin-shared-reset')
}

contextBridge.exposeInMainWorld('api', api)