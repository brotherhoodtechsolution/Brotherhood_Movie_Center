import { ElectronAPI } from '@electron-toolkit/preload'

interface PairingPeerPreview {
  deviceId: string
  keyFingerprint: string
  pendingApprovalRequired: true
}

interface PairingRegistrationResult {
  deviceId: string
  credentialId: string
  keyFingerprint: string
  status: 'pending'
  approvalRequired: true
}

interface BrotherHoodAPI {
  getAuthStatus: () => Promise<{ setupRequired: boolean; session: { id: number; username: string; role: 'admin' | 'manager' | 'cashier' } | null; locked: boolean }>
  reportActivity: () => Promise<{ success: boolean; locked: boolean }>
  unlock: (password: string) => Promise<{ success: boolean }>
  getAutoLockSettings: () => Promise<{ enabled: boolean; minutes: number }>
  saveAutoLockSettings: (data: { enabled: boolean; minutes: number }) => Promise<{ success: boolean; enabled: boolean; minutes: number }>
  onSessionLocked: (callback: () => void) => () => void
  setupAdmin: (data: { username: string; password: string }) => Promise<{ success: boolean; session: { id: number; username: string; role: 'admin' | 'manager' | 'cashier' } }>
  login: (data: { username: string; password: string }) => Promise<{ success: boolean; session: { id: number; username: string; role: 'admin' | 'manager' | 'cashier' } }>
  logout: () => Promise<{ success: boolean }>
  changePassword: (data: { currentPassword: string; newPassword: string }) => Promise<{ success: boolean }>
  getGoogleDriveSyncStatus: () => Promise<{ connected: boolean; folderConfigured: boolean; accountConnected: boolean; automaticWorkspaceConfigured: boolean; automaticSyncReady: boolean; workspaceId: string | null }>
  connectGoogleDriveSync: () => Promise<{ success: true; connected: true }>
  connectGoogleDriveAutomaticSync: () => Promise<{
    success: true; connected: true; workspaceId: string;
    initialSync:
      | { status: 'published'; snapshotId: string; sourceLastSequence: number }
      | { status: 'restored'; snapshotId: string; sourceLastSequence: number; imported: {
          businessDays: number; transactions: number; expenses: number; payments: number; tombstones: number
        } }
  }>
  disconnectGoogleDriveSync: () => Promise<{ success: true; connected: false }>;
  runGoogleDriveSync: () => Promise<
    | { mode: 'automatic'; publishedCount: number; receivedCount: number; conflictCount: number; waitingForSequence: number }
    | {
        mode: 'legacy'; peerCount: number; uploadedCount: number; acknowledgedCount: number;
        failedCount: number; incomingProcessedCount: number;
        results: Array<
          | { status: 'idle'; peerDeviceId: string; incomingProcessed: number }
          | { status: 'uploaded'; peerDeviceId: string; changeId: string; incomingProcessed: number }
          | { status: 'acknowledged'; peerDeviceId: string; changeId: string; acknowledgement: 'applied' | 'duplicate' | 'conflict'; incomingProcessed: number }
          | { status: 'failed'; peerDeviceId: string; changeId: string | null; error: string; incomingProcessed: number }
        >
      }
  >
  exportGoogleDriveBootstrap: (recipientDeviceId: string) => Promise<{
    snapshotId: string
    imported: { businessDays: number; transactions: number; expenses: number; payments: number; tombstones: number }
    uploaded: true
  }>
  getGoogleDriveBootstrapReviewPreview: (sourceDeviceId: string) => Promise<{
    snapshotId: string
    reviewStatus: 'pending' | 'receipt_created' | 'accepted'
    businessDays: number
    transactions: number
    expenses: number
    payments: number
    tombstones: number
  } | null>
  importGoogleDriveBootstrap: (sourceDeviceId: string) => Promise<{
    snapshotId: string
    businessDays: number
    transactions: number
    expenses: number
    payments: number
    tombstones: number
  } | null>
  advanceGoogleDriveBootstrapSource: (recipientDeviceId: string) => Promise<{
    status: 'no_bootstrap' | 'awaiting_review' | 'awaiting_peer' | 'ready' | 'already_ready'
    snapshotId?: string
    completedSteps: string[]
  }>
  advanceGoogleDriveBootstrapReceiver: (sourceDeviceId: string) => Promise<{
    status: 'no_bootstrap' | 'awaiting_review' | 'awaiting_peer' | 'ready' | 'already_ready'
    snapshotId?: string
    completedSteps: string[]
  }>
  confirmGoogleDriveBootstrapReview: (sourceDeviceId: string, confirmed: boolean) => Promise<{
    status: 'no_bootstrap' | 'awaiting_review' | 'awaiting_peer' | 'ready' | 'already_ready'
    snapshotId?: string
    completedSteps: string[]
  }>
  getLanListenerStatus: () => Promise<
    | { state: 'stopped' }
    | { state: 'starting' }
    | { state: 'running'; address: string; port: number }
    | { state: 'stopping'; address: string; port: number }
  >
  getLanListenerSettings: () => Promise<{ interfaceName: string; address: string; port: number }>
  startLanListener: (data: { interfaceName: string; address: string; port: number }) => Promise<{ success: true; address: string; port: number }>
  stopLanListener: () => Promise<{ success: true }>
  getLanPeerEndpoints: () => Promise<Array<{ peerDeviceId: string; deviceName: string; address: string; port: number }>>
  saveLanPeerEndpoint: (data: { peerDeviceId: string; address: string; port: number }) => Promise<{ peerDeviceId: string; deviceName: string; address: string; port: number }>
  runLanDelivery: (data?: { maxChangesPerPeer?: number }) => Promise<{
    peers: Array<{
      peerDeviceId: string
      results: Array<
        | { status: 'idle' }
        | { status: 'acknowledged'; changeId: string; peerDeviceId: string }
        | { status: 'failed'; changeId: string; peerDeviceId: string; error: string }
      >
      stopReason: 'idle' | 'failed' | 'limit'
    }>
    deliveredCount: number
    failedCount: number
  }>
  getSyncDevices: () => Promise<{
    deviceId: string
    deviceName: string
    registeredAt: string
    lastSeenAt: string | null
    deviceStatus: string
    isLocalDevice: number
    syncStatus: string | null
    credentialId: string | null
    credentialStatus: 'pending' | 'active' | 'revoked' | null
    keyFingerprint: string | null
    lastAuthenticatedAt: string | null
  }[]>
  approveSyncDevice: (credentialId: string) => Promise<{ success: boolean }>
  revokeSyncDevice: (data: { deviceId: string; reason: string }) => Promise<{ success: boolean }>
  createSyncPairingOffer: () => Promise<{
    offer: unknown
    pairingCode: string
    localDeviceId: string
    expiresAt: number
  }>
  createSyncPairingResponse: (data: { offer: unknown; pairingCode: string }) => Promise<{
    response: unknown
    peer: PairingPeerPreview
    expiresAt: number
  }>
  acceptSyncPairingResponse: (data: { offerId: string; response: unknown }) => Promise<{
    peer: PairingPeerPreview
    expiresAt: number
  }>
  confirmSyncPairingPeerFingerprint: (data: { offerId: string; confirmedFingerprint: string }) => Promise<unknown>
  confirmSyncPairingPeerFingerprint: (data: { offerId: string; confirmedFingerprint: string }) => Promise<unknown>
  verifySyncPairingConfirmation: (data: {
    offerId: string
    confirmation: unknown
    deviceName: string
    confirmedFingerprint: string
  }) => Promise<{
    acknowledgement: unknown
    registration: PairingRegistrationResult
  }>
  completeSyncPairing: (data: {
    offerId: string
    acknowledgement: unknown
    deviceName: string
    confirmedFingerprint: string
  }) => Promise<PairingRegistrationResult>
  cancelSyncPairing: (offerId: string) => Promise<{ success: boolean }>
  createLanKeyExchangeOffer: () => Promise<{ offer: unknown; localDeviceId: string }>
  createLanKeyExchangeResponse: (offer: unknown) => Promise<{
    response: unknown
    peerDeviceId: string
    peerFingerprint: string
  }>
  acceptLanKeyExchangeResponse: (data: { exchangeId: string; response: unknown }) => Promise<{
    confirmation: unknown
    peerDeviceId: string
    peerFingerprint: string
  }>
  completeLanKeyExchangeResponse: (data: { exchangeId: string; confirmation: unknown }) => Promise<{
    acknowledgement: unknown
    stored: { success: true; peerDeviceId: string; keyId: string; createdAt: string }
  }>
  verifyLanKeyExchangeAcknowledgement: (data: { exchangeId: string; acknowledgement: unknown }) => Promise<{
    success: true
    peerDeviceId: string
    keyId: string
    createdAt: string
  }>
  cancelLanKeyExchange: (exchangeId: string) => Promise<{ success: boolean }>
  getOrders: () => Promise<{ id: number; customerName: string; customerPhone: string; itemDescription: string; quantity: number; notes: string; status: 'pending' | 'accepted' | 'cancelled'; createdByName: string; createdAt: string; acceptedByName: string | null; acceptedAt: string | null }[]>
  createOrder: (data: { customerName: string; customerPhone: string; itemDescription: string; quantity: number; notes: string }) => Promise<{ success: boolean; id: number }>
  acceptOrder: (id: number) => Promise<{ order: { id: number; customerName: string; customerPhone: string; itemDescription: string; quantity: number; notes: string; status: 'pending' | 'accepted' | 'cancelled'; createdByName: string; createdAt: string; acceptedByName: string | null; acceptedAt: string | null }; acceptedBy: string }>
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

}

declare global {
  interface Window {
    electron: ElectronAPI
    api: BrotherHoodAPI
  }
}