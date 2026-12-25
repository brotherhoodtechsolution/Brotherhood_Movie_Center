import { contextBridge, ipcRenderer } from 'electron'

const api = {
  getAuthStatus: () => ipcRenderer.invoke('auth:get-status'),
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
  getGoogleDriveSyncStatus: () => ipcRenderer.invoke('sync-google-drive:status'),
  connectGoogleDriveSync: () => ipcRenderer.invoke('sync-google-drive:connect'),
  connectGoogleDriveAutomaticSync: () => ipcRenderer.invoke('sync-google-drive:connect-account'),
  disconnectGoogleDriveSync: () => ipcRenderer.invoke('sync-google-drive:disconnect'),
  runGoogleDriveSync: () => ipcRenderer.invoke('sync-google-drive:run'),
  exportGoogleDriveBootstrap: (recipientDeviceId: string) => ipcRenderer.invoke('sync-google-drive:bootstrap-export', { recipientDeviceId }),
  importGoogleDriveBootstrap: (sourceDeviceId: string) => ipcRenderer.invoke('sync-google-drive:bootstrap-import', { sourceDeviceId }),
  getGoogleDriveBootstrapReviewPreview: (sourceDeviceId: string) => ipcRenderer.invoke('sync-google-drive:bootstrap-review-preview', { sourceDeviceId }),
  advanceGoogleDriveBootstrapSource: (recipientDeviceId: string) => ipcRenderer.invoke('sync-google-drive:bootstrap-advance-source', { recipientDeviceId }),
  advanceGoogleDriveBootstrapReceiver: (sourceDeviceId: string) => ipcRenderer.invoke('sync-google-drive:bootstrap-advance-receiver', { sourceDeviceId }),
  confirmGoogleDriveBootstrapReview: (sourceDeviceId: string, confirmed: boolean) => ipcRenderer.invoke('sync-google-drive:bootstrap-confirm-review', { sourceDeviceId, confirmed }),
  getLanListenerStatus: () => ipcRenderer.invoke('sync-lan-listener:status'),
  getLanListenerSettings: () => ipcRenderer.invoke('sync-lan-listener:settings'),
  getLanPeerEndpoints: () => ipcRenderer.invoke('sync-lan-peer-endpoints:list'),
  saveLanPeerEndpoint: (data: { peerDeviceId: string; address: string; port: number }) => ipcRenderer.invoke('sync-lan-peer-endpoints:save', data),
  runLanDelivery: (data?: { maxChangesPerPeer?: number }) => ipcRenderer.invoke('sync-lan-delivery:run', data),
  startLanListener: (data: { interfaceName: string; address: string; port: number }) => ipcRenderer.invoke('sync-lan-listener:start', data),
  stopLanListener: () => ipcRenderer.invoke('sync-lan-listener:stop'),
  getSyncDevices: () => ipcRenderer.invoke('sync-devices:list'),
  approveSyncDevice: (credentialId: string) => ipcRenderer.invoke('sync-devices:approve', { credentialId }),
  revokeSyncDevice: (data: { deviceId: string; reason: string }) => ipcRenderer.invoke('sync-devices:revoke', data),
  createSyncPairingOffer: () => ipcRenderer.invoke('sync-pairing:create-offer'),
  createSyncPairingResponse: (data: { offer: unknown; pairingCode: string }) => ipcRenderer.invoke('sync-pairing:create-response', data),
  acceptSyncPairingResponse: (data: { offerId: string; response: unknown }) => ipcRenderer.invoke('sync-pairing:accept-response', data),
  confirmSyncPairingPeerFingerprint: (data: { offerId: string; confirmedFingerprint: string }) => ipcRenderer.invoke('sync-pairing:confirm-peer-fingerprint', data),
  verifySyncPairingConfirmation: (data: { offerId: string; confirmation: unknown; deviceName: string; confirmedFingerprint: string }) => ipcRenderer.invoke('sync-pairing:verify-confirmation', data),
  completeSyncPairing: (data: { offerId: string; acknowledgement: unknown; deviceName: string; confirmedFingerprint: string }) => ipcRenderer.invoke('sync-pairing:complete-acknowledgement', data),
  cancelSyncPairing: (offerId: string) => ipcRenderer.invoke('sync-pairing:cancel', { offerId }),
  createLanKeyExchangeOffer: () => ipcRenderer.invoke('sync-lan-key-exchange:create-offer'),
  createLanKeyExchangeResponse: (offer: unknown) => ipcRenderer.invoke('sync-lan-key-exchange:create-response', { offer }),
  acceptLanKeyExchangeResponse: (data: { exchangeId: string; response: unknown }) => ipcRenderer.invoke('sync-lan-key-exchange:accept-response', data),
  completeLanKeyExchangeResponse: (data: { exchangeId: string; confirmation: unknown }) => ipcRenderer.invoke('sync-lan-key-exchange:complete-response', data),
  verifyLanKeyExchangeAcknowledgement: (data: { exchangeId: string; acknowledgement: unknown }) => ipcRenderer.invoke('sync-lan-key-exchange:verify-acknowledgement', data),
  cancelLanKeyExchange: (exchangeId: string) => ipcRenderer.invoke('sync-lan-key-exchange:cancel', { exchangeId }),
  getOrders: () => ipcRenderer.invoke('orders:list'),
  createOrder: (data: { customerName: string; customerPhone: string; itemDescription: string; quantity: number; notes: string }) => ipcRenderer.invoke('orders:create', data),
  acceptOrder: (id: number) => ipcRenderer.invoke('orders:accept', id),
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
  ipcRenderer.invoke('backup:restore')
}

contextBridge.exposeInMainWorld('api', api)