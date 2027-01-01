import { ElectronAPI } from '@electron-toolkit/preload'

interface BrotherHoodAPI {
  getAuthStatus: () => Promise<{ setupRequired: boolean; session: { id: number; username: string; role: 'admin' | 'manager' | 'cashier' } | null; locked: boolean; adminRecoveryRequired: boolean; adminRecoveryUsername: string | null; adminRecoveryLoginUsername: string | null }>
  completeAdminRecovery: (password: string) => Promise<{ success: boolean; restarting: boolean }>
  onAdminRecoveryRequired: (callback: (username: string) => void) => () => void
  reportActivity: () => Promise<{ success: boolean; locked: boolean }>
  unlock: (password: string) => Promise<{ success: boolean }>
  getAutoLockSettings: () => Promise<{ enabled: boolean; minutes: number }>
  saveAutoLockSettings: (data: { enabled: boolean; minutes: number }) => Promise<{ success: boolean; enabled: boolean; minutes: number }>
  onSessionLocked: (callback: () => void) => () => void
  setupAdmin: (data: { username: string; password: string }) => Promise<{ success: boolean; session: { id: number; username: string; role: 'admin' | 'manager' | 'cashier' } }>
  login: (data: { username: string; password: string }) => Promise<{ success: boolean; session: { id: number; username: string; role: 'admin' | 'manager' | 'cashier' } }>
  logout: () => Promise<{ success: boolean }>
  changePassword: (data: { currentPassword: string; newPassword: string }) => Promise<{ success: boolean }>
  updateAdminUsername: (data: { username: string; currentPassword: string }) => Promise<{ success: boolean; session: { id: number; username: string; role: 'admin' | 'manager' | 'cashier' } }>
  getGoogleDriveSyncStatus: () => Promise<{ connected: boolean; folderConfigured: boolean; accountConnected: boolean; automaticWorkspaceConfigured: boolean; automaticSyncReady: boolean; workspaceId: string | null; syncState: string; lastSuccessfulSyncAt: string | null; lastSyncError: string | null; lastPublishedCount: number; lastReceivedCount: number; checkpointVerifiedAt: string | null; checkpointRecordCounts: { businessDays: number; transactions: number; expenses: number; payments: number; tombstones: number }; conflictCount: number; waitingForSequence: number; pendingReceiveCount: number; pendingPublishCount: number; pendingConflictCount: number; pendingConflicts: { id: string; entityType: string; operation: 'INSERT' | 'UPDATE' | 'DELETE'; localVersion: number | null; incomingVersion: number; reason: string; detectedAt: string; keepLocalAvailable: boolean }[] }>
  connectGoogleDriveAutomaticSync: (forceReauthorization?: boolean) => Promise<{
    success: true; connected: true; workspaceId: string;
    initialSync:
      | { status: 'published'; snapshotId: string; sourceLastSequence: number }
      | { status: 'restored'; snapshotId: string; sourceLastSequence: number; imported: {
          businessDays: number; transactions: number; expenses: number; payments: number; tombstones: number
        } }
      | { status: 'already-initialized'; snapshotId: string; sourceLastSequence: number }
  }>
  disconnectGoogleDriveSync: () => Promise<{ success: true; connected: false }>;
  resolveGoogleDriveConflictKeepLocal: (conflictId: string) => Promise<{ conflictId: string; policy: 'keep_local'; resultingChangeIds: string[]; resultingEntityVersion: number }>;
  runGoogleDriveSync: () => Promise<{
    mode: 'automatic'; publishedCount: number; receivedCount: number; pendingReceiveCount: number; pendingPublishCount: number;
    conflictCount: number; waitingForSequence: number
  }>
  getOrders: () => Promise<{ id: number; customerName: string; customerPhone: string; itemDescription: string; quantity: number; notes: string; status: 'pending' | 'accepted' | 'cancelled'; createdByName: string; createdAt: string; acceptedByName: string | null; acceptedAt: string | null }[]>
  createOrder: (data: { customerName: string; customerPhone: string; itemDescription: string; quantity: number; notes: string }) => Promise<{ success: boolean; id: number }>
  acceptOrder: (id: number) => Promise<{ order: { id: number; customerName: string; customerPhone: string; itemDescription: string; quantity: number; notes: string; status: 'pending' | 'accepted' | 'cancelled'; createdByName: string; createdAt: string; acceptedByName: string | null; acceptedAt: string | null }; acceptedBy: string }>
  deleteOrder: (id: number) => Promise<{ success: boolean; id: number }>
  getUsers: () => Promise<{ id: number; username: string; role: 'admin' | 'manager' | 'cashier'; isActive: number; createdAt: string }[]>
  createUser: (data: { username: string; password: string; role: 'admin' | 'manager' | 'cashier' }) => Promise<{ success: boolean }>
  updateUser: (data: { id: number; role: 'admin' | 'manager' | 'cashier'; isActive: boolean }) => Promise<{ success: boolean }>
  resetUserPassword: (data: { id: number; password: string }) => Promise<{ success: boolean }>
  getRecentActivity: () => Promise<unknown>

  getDashboardStats: (dateRange?: {
    from: { year: number; month: number; day: number }
    to: { year: number; month: number; day: number }
  }) => Promise<unknown>

  getTransactions: () => Promise<unknown>
  saveTransaction: (data: unknown) => Promise<unknown>
  deleteTransaction: (id: number) => Promise<unknown>
  getUnpaidBills: () => Promise<unknown>
  recordBillPayment: (id: number, amount: number) => Promise<{ success: boolean; remainingBalance: number }>

  getExpenses: () => Promise<unknown>
  saveExpense: (data: unknown) => Promise<unknown>
  deleteExpense: (id: number) => Promise<unknown>

  getMonthlyReport: (year: number, month: number) => Promise<unknown>
  getYearlyReport: (year: number) => Promise<unknown>

  getMonthlyAccounting: (year: number, month: number) => Promise<unknown>

  getDailyAccounting: (year: number, month: number, day: number) => Promise<unknown>

  previewExcelImport: () => Promise<{
  canceled: boolean
  year?: number
  month?: number
  days?: number
  incomeCount?: number
  expenseCount?: number
  duplicateDays?: number
  warningCount?: number
  warnings?: string[]
}>

confirmExcelImport: () => Promise<{
  success: boolean
  importedDays: number
  importedIncome: number
  importedExpenses: number
  skippedDays: number
}>
  
exportExcel: (year: number, month: number) => Promise<{
  success: boolean
  canceled?: boolean
  fileName?: string
}>

  saveDailyAccounting: (data: unknown) => Promise<unknown>

    getBusinessProfile: () => Promise<{
    businessName: string
    phone: string
    email: string
    address: string
    registrationNumber: string
    logoPath: string
  }>

      getGeneralSettings: () => Promise<{
      confirm_delete: string
      auto_backup: string
      startup_page: string
    }>

    saveGeneralSettings: (data: {
      confirmDelete: boolean
      autoBackup: boolean
      startupPage: string
    }) => Promise<{
      success: boolean
    }>

    getRegionalSettings: () => Promise<{
  calendar_system: string
  currency: string
  time_zone: string
  date_format: string
}>

saveRegionalSettings: (data: {
  calendar: string
  currency: string
  timeZone: string
  dateFormat: string
}) => Promise<{
  success: boolean
}>

getDocumentSettings: () => Promise<{
  document_paper_size?: string
  document_orientation?: string
  document_business_name?: string
  document_business_logo?: string
}>

saveDocumentSettings: (data: {
  paperSize: string
  orientation: string
  includeBusinessName: boolean
  includeBusinessLogo: boolean
}) => Promise<{
  success: boolean
}>

    getBusinessLogo: () => Promise<string>

    selectBusinessLogo: () => Promise<{
    canceled: boolean
    filePath?: string
  }>

  saveBusinessProfile: (data: {
    businessName: string
    phone: string
    email: string
    address: string
    registrationNumber: string
    logoPath: string
  }) => Promise<{ success: boolean }>

  createDatabaseBackup: () => Promise<{
    canceled: boolean
    success?: boolean
    filePath?: string
  }>

  restoreDatabaseBackup: () => Promise<{
  canceled: boolean
  success: boolean
  safetyBackupPath?: string
  message?: string
}>

  getFreshStartEmailStatus: () => Promise<{ configured: boolean; senderEmail: string }>
  saveFreshStartEmailConfig: (data: { senderEmail: string; appPassword: string }) =>
    Promise<{ success: boolean; senderEmail: string; configured: boolean }>
  sendFreshStartVerification: (currentPassword: string) =>
    Promise<{ success: boolean; maskedRecipient: string; expiresInSeconds: number }>
  verifyFreshStartCode: (code: string) => Promise<{ success: boolean; authorizationExpiresInSeconds: number }>
  beginFreshStartReset: () => Promise<{ success: boolean; resetId: string; generation: number; requiredDeviceCount: number }>

}

declare global {
  interface Window {
    electron: ElectronAPI
    api: BrotherHoodAPI
  }
}