
import { useEffect, useRef, useState } from 'react'
import {
  Settings as SettingsIcon,
  Palette,
  Building2,
  CalendarDays,
  ShieldCheck,
  FileSpreadsheet,
  Database,
  Bell,
  Monitor,
  Cloud,
  ChevronRight,
  RefreshCw
} from 'lucide-react'

const settingSections = [
  { name: 'General Settings', description: 'Business information and system preferences', icon: SettingsIcon },
  { name: 'Appearance & Themes', description: 'Customize colors, themes and interface layout', icon: Palette },
  { name: 'Business Profile', description: 'Manage your movie center information', icon: Building2 },
  { name: 'Calendar & Regional', description: 'Ethiopian calendar, date and currency settings', icon: CalendarDays },
  { name: 'Security & Privacy', description: 'Password and security preferences', icon: ShieldCheck },
  { name: 'Internet Sync', description: 'Automatic cloud synchronization through your Google account', icon: Cloud },
  { name: 'Excel & Documents', description: 'Configure import, export and documents', icon: FileSpreadsheet },
  { name: 'Backup & Storage', description: 'Manage database backups and storage', icon: Database },
  { name: 'Notifications', description: 'Manage system notifications', icon: Bell },
  { name: 'System Information', description: 'Application version and system status', icon: Monitor }
]

type AppTheme = 'dark' | 'royal' | 'midnight' | 'forest' | 'ocean'

type OutstandingBillAlert = {
  id: number
  customerName: string
  category: string
  balance: number
  year: number
  month: number
  day: number
}


interface SettingsProps {
  theme: AppTheme
  locked: boolean
  onThemeChange: (theme: AppTheme) => void
  initialSection?: string
  onSectionChange: (section: string) => void
  session: { id: number; username: string; role: 'admin' | 'manager' | 'cashier' }
  onSessionUpdate: (session: { id: number; username: string; role: 'admin' | 'manager' | 'cashier' }) => void
}

function Settings({ theme, locked, onThemeChange, initialSection, onSectionChange, session, onSessionUpdate }: SettingsProps): React.JSX.Element {
  const googleDriveStatusRequestInFlight = useRef(false)
  const activeSection = settingSections.some((section) => section.name === initialSection)
    ? initialSection!
    : 'General Settings'
  const [businessProfile, setBusinessProfile] = useState({
    businessName: 'Brother Hood Movie Center',
    phone: '',
    email: '',
    address: '',
    registrationNumber: '',
    logoPath: ''
  })

  const [profileLoading, setProfileLoading] = useState(false)
  const [profileSaving, setProfileSaving] = useState(false)
  const [profileMessage, setProfileMessage] = useState('')
  const [logoPreview, setLogoPreview] = useState('')
  const [backupLoading, setBackupLoading] = useState(false)
  const [backupMessage, setBackupMessage] = useState('')
  const [freshStartSmtpSenderEmail, setFreshStartSmtpSenderEmail] = useState('')
  const [freshStartSmtpAppPassword, setFreshStartSmtpAppPassword] = useState('')
  const [freshStartSmtpConfigured, setFreshStartSmtpConfigured] = useState(false)
  const [freshStartSmtpSaving, setFreshStartSmtpSaving] = useState(false)
  const [freshStartSmtpMessage, setFreshStartSmtpMessage] = useState('')
  const [freshStartSmtpError, setFreshStartSmtpError] = useState('')
  const [freshStartAdminPassword, setFreshStartAdminPassword] = useState('')
  const [freshStartVerificationCode, setFreshStartVerificationCode] = useState('')
  const [freshStartCodeSent, setFreshStartCodeSent] = useState(false)
  const [freshStartCodeVerified, setFreshStartCodeVerified] = useState(false)
  const [freshStartVerificationBusy, setFreshStartVerificationBusy] = useState(false)
  const [freshStartVerificationMessage, setFreshStartVerificationMessage] = useState('')
  const [freshStartResetStarting, setFreshStartResetStarting] = useState(false)
  const [freshStartResetRequested, setFreshStartResetRequested] = useState(false)

  const [restoreLoading, setRestoreLoading] = useState(false)
  const [restoreMessage, setRestoreMessage] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmNewPassword, setConfirmNewPassword] = useState('')
  const [passwordSaving, setPasswordSaving] = useState(false)
  const [passwordMessage, setPasswordMessage] = useState('')
  const [passwordError, setPasswordError] = useState('')
  const [adminUsername, setAdminUsername] = useState(session.username)
  const [usernameCurrentPassword, setUsernameCurrentPassword] = useState('')
  const [usernameSaving, setUsernameSaving] = useState(false)
  const [usernameMessage, setUsernameMessage] = useState('')
  const [usernameError, setUsernameError] = useState('')
  const [autoLockEnabled, setAutoLockEnabled] = useState(true)
  const [autoLockMinutes, setAutoLockMinutes] = useState(5)
  const [autoLockLoading, setAutoLockLoading] = useState(false)
  const [autoLockSaving, setAutoLockSaving] = useState(false)
  const [autoLockMessage, setAutoLockMessage] = useState('')
  const [autoLockError, setAutoLockError] = useState('')

  const [generalSettings, setGeneralSettings] = useState({
  confirmDelete: true,
  autoBackup: false,
  startupPage: 'Dashboard'
})

  const [generalLoading, setGeneralLoading] = useState(false)
  const [generalSaving, setGeneralSaving] = useState(false)
  const [generalMessage, setGeneralMessage] = useState('')

  const [regionalSettings, setRegionalSettings] = useState({
  calendar: 'Ethiopian',
  currency: 'ETB',
  timeZone: 'Africa/Addis_Ababa',
  dateFormat: 'DD/MM/YYYY'
})

const [regionalSaving, setRegionalSaving] = useState(false)
const [regionalLoading, setRegionalLoading] = useState(false)
const [regionalMessage, setRegionalMessage] = useState('')
const [documentSettings, setDocumentSettings] = useState({
  paperSize: 'A4',
  orientation: 'Portrait',
  includeBusinessName: true,
  includeBusinessLogo: true
})

const [documentLoading, setDocumentLoading] = useState(false)
const [documentSaving, setDocumentSaving] = useState(false)
const [documentMessage, setDocumentMessage] = useState('')

const [outstandingAlerts, setOutstandingAlerts] = useState<OutstandingBillAlert[]>([])
const [alertsLoading, setAlertsLoading] = useState(false)
const [alertsError, setAlertsError] = useState('')
const [alertsRefreshKey, setAlertsRefreshKey] = useState(0)
const [googleDriveConnected, setGoogleDriveConnected] = useState(false)
const [googleDriveWorkspaceReady, setGoogleDriveWorkspaceReady] = useState(false)
const [googleDriveLoading, setGoogleDriveLoading] = useState(false)
const [googleDriveBusy, setGoogleDriveBusy] = useState(false)
const [googleDriveMessage, setGoogleDriveMessage] = useState('')
const [googleDriveError, setGoogleDriveError] = useState('')
const [googleDriveSyncStatus, setGoogleDriveSyncStatus] = useState<{
  syncState: string
  lastSuccessfulSyncAt: string | null
  lastSyncError: string | null
  lastPublishedCount: number
  lastReceivedCount: number
  checkpointVerifiedAt: string | null
  checkpointRecordCounts: { businessDays: number; transactions: number; expenses: number; payments: number; tombstones: number }
  conflictCount: number
  waitingForSequence: number
  pendingReceiveCount: number
  pendingPublishCount: number
  pendingConflictCount: number
  pendingConflicts: {
    id: string
    entityType: string
    operation: 'INSERT' | 'UPDATE' | 'DELETE'
    localVersion: number | null
    incomingVersion: number
    reason: string
    detectedAt: string
    keepLocalAvailable: boolean
  }[]
}>({ syncState: 'idle', lastSuccessfulSyncAt: null, lastSyncError: null, lastPublishedCount: 0, lastReceivedCount: 0, checkpointVerifiedAt: null, checkpointRecordCounts: { businessDays: 0, transactions: 0, expenses: 0, payments: 0, tombstones: 0 }, conflictCount: 0, waitingForSequence: 0, pendingReceiveCount: 0, pendingPublishCount: 0, pendingConflictCount: 0, pendingConflicts: [] })


  useEffect(() => {
    if (activeSection !== 'Security & Privacy') return
    let active = true
    window.api.getAutoLockSettings()
      .then((settings) => {
        if (!active) return
        setAutoLockError('')
        setAutoLockEnabled(settings.enabled)
        setAutoLockMinutes(settings.minutes)
      })
      .catch((error: unknown) => {
        if (active) setAutoLockError(error instanceof Error ? error.message : 'Could not load automatic lock settings.')
      })
      .finally(() => { if (active) setAutoLockLoading(false) })
    return () => { active = false }
  }, [activeSection])
  useEffect(() => {
    if (locked || activeSection !== 'Backup & Storage' || session.role !== 'admin') return
    let active = true
    window.api.getFreshStartEmailStatus()
      .then((status) => {
        if (!active) return
        setFreshStartSmtpConfigured(status.configured)
        setFreshStartSmtpSenderEmail(status.senderEmail)
        setFreshStartSmtpError('')
      })
      .catch((error: unknown) => {
        if (active) setFreshStartSmtpError(error instanceof Error ? error.message : 'Could not load SMTP settings.')
      })
    return () => { active = false }
  }, [activeSection, locked, session.role])
  useEffect(() => {
    if (locked || activeSection !== 'Internet Sync' || googleDriveBusy) return
    let active = true
    const refreshStatus = async (showLoading = false): Promise<void> => {
      if (googleDriveStatusRequestInFlight.current) return
      googleDriveStatusRequestInFlight.current = true
      if (showLoading) setGoogleDriveLoading(true)
      try {
        const status = await window.api.getGoogleDriveSyncStatus()
        if (!active) return
        setGoogleDriveConnected(status.accountConnected)
        setGoogleDriveWorkspaceReady(status.automaticWorkspaceConfigured)
        setGoogleDriveSyncStatus(status)
        // Preserve connection/setup errors until the user explicitly retries or refreshes.
        // Clearing this here hid failures immediately after the connect handler returned.
      } catch (error) {
        if (active) setGoogleDriveError(error instanceof Error ? error.message : 'Could not read Google Drive connection status.')
      } finally {
        googleDriveStatusRequestInFlight.current = false
        if (active && showLoading) setGoogleDriveLoading(false)
      }
    }
    void refreshStatus(true)
    const timer = window.setInterval(() => { void refreshStatus() }, 10_000)
    return () => {
      active = false
      window.clearInterval(timer)
    }
  }, [activeSection, googleDriveBusy, locked])

  useEffect(() => {
    if (activeSection !== 'Notifications') return
    let active = true
    window.api.getUnpaidBills()
      .then((result) => {
        if (!active) return
        setAlertsError('')
        setOutstandingAlerts(Array.isArray(result) ? result as OutstandingBillAlert[] : [])
      })
      .catch((error: unknown) => {
        if (active) setAlertsError(error instanceof Error ? error.message : 'Could not load outstanding bill alerts.')
      })
      .finally(() => { if (active) setAlertsLoading(false) })
    return () => { active = false }
  }, [activeSection, alertsRefreshKey])

  useEffect(() => {
    const loadBusinessProfile = async (): Promise<void> => {
      setProfileLoading(true)

      try {
        const profile = await window.api.getBusinessProfile()

        const savedLogo = await window.api.getBusinessLogo()
        setLogoPreview(savedLogo)

        if (profile) {
          setBusinessProfile(profile)
        }
      } catch (error) {
        console.error('Failed to load business profile:', error)
        setProfileMessage('Failed to load business profile.')
      } finally {
        setProfileLoading(false)
      }
    }

    void loadBusinessProfile()
  }, [])

  useEffect(() => {
  const loadRegionalSettings = async (): Promise<void> => {
    setRegionalLoading(true)

    try {
      const settings = await window.api.getRegionalSettings()

      setRegionalSettings({
        calendar: settings.calendar_system || 'Ethiopian',
        currency: settings.currency || 'ETB',
        timeZone: settings.time_zone || 'Africa/Addis_Ababa',
        dateFormat: settings.date_format || 'DD/MM/YYYY'
      })
    } catch (error) {
      console.error('Failed to load Regional Settings:', error)
      setRegionalMessage('Failed to load Regional Settings.')
    } finally {
      setRegionalLoading(false)
    }
  }

  void loadRegionalSettings()
}, [])

useEffect(() => {
  const loadDocumentSettings = async (): Promise<void> => {
    setDocumentLoading(true)

    try {
      const settings = await window.api.getDocumentSettings()

      setDocumentSettings({
        paperSize: settings.document_paper_size || 'A4',
        orientation: settings.document_orientation || 'Portrait',
        includeBusinessName: settings.document_business_name !== 'false',
        includeBusinessLogo: settings.document_business_logo !== 'false'
      })
    } catch (error) {
      console.error('Failed to load Document Settings:', error)
      setDocumentMessage('Failed to load Document Settings.')
    } finally {
      setDocumentLoading(false)
    }
  }

  void loadDocumentSettings()
}, [])

  useEffect(() => {
  const loadGeneralSettings = async (): Promise<void> => {
    setGeneralLoading(true)

    try {
      const settings = await window.api.getGeneralSettings()

      setGeneralSettings({
        confirmDelete: settings.confirm_delete !== 'false',
        autoBackup: settings.auto_backup === 'true',
        startupPage: settings.startup_page || 'Dashboard'
      })
    } catch (error) {
      console.error('Failed to load General Settings:', error)
      setGeneralMessage('Failed to load General Settings.')
    } finally {
      setGeneralLoading(false)
    }
  }

  void loadGeneralSettings()
}, [])

const handleSaveAutoLockSettings = async (): Promise<void> => {
  setAutoLockSaving(true)
  setAutoLockMessage('')
  setAutoLockError('')
  try {
    await window.api.saveAutoLockSettings({ enabled: autoLockEnabled, minutes: autoLockMinutes })
    setAutoLockMessage('Automatic application lock settings saved successfully.')
  } catch (error) {
    setAutoLockError(error instanceof Error ? error.message : 'Failed to save automatic lock settings.')
  } finally {
    setAutoLockSaving(false)
  }
}
    const handleSaveBusinessProfile = async (): Promise<void> => {
    setProfileSaving(true)
    setProfileMessage('')

    try {
      await window.api.saveBusinessProfile(businessProfile)

const savedLogo = await window.api.getBusinessLogo()
setLogoPreview(savedLogo)

setProfileMessage('Business profile saved successfully.')

    } catch (error) {
      console.error('Failed to save business profile:', error)
      setProfileMessage('Failed to save business profile.')
    } finally {
      setProfileSaving(false)
    }
  }

    const handleSelectBusinessLogo = async (): Promise<void> => {
    try {
      const result = await window.api.selectBusinessLogo()

      if (!result.canceled && result.filePath) {
        setBusinessProfile((previous) => ({
          ...previous,
          logoPath: result.filePath!
        }))

        setProfileMessage('Logo selected. Save your Business Profile to keep it.')
      }
    } catch (error) {
      console.error('Failed to select business logo:', error)
      setProfileMessage('Failed to select business logo.')
    }
  }

    const handleSaveGeneralSettings = async (): Promise<void> => {
  setGeneralSaving(true)
  setGeneralMessage('')

  try {
    await window.api.saveGeneralSettings(generalSettings)
    setGeneralMessage('General Settings saved successfully.')
  } catch (error) {
    console.error('Failed to save General Settings:', error)
    setGeneralMessage('Failed to save General Settings.')
  } finally {
    setGeneralSaving(false)
  }
}

const handleSaveRegionalSettings = async (): Promise<void> => {
  setRegionalSaving(true)
  setRegionalMessage('')

  try {
    await window.api.saveRegionalSettings(regionalSettings)
    setRegionalMessage('Calendar & Regional Settings saved successfully.')
  } catch (error) {
    console.error('Failed to save Regional Settings:', error)
    setRegionalMessage('Failed to save Regional Settings.')
  } finally {
    setRegionalSaving(false)
  }
}

const handleSaveDocumentSettings = async (): Promise<void> => {
  setDocumentSaving(true)
  setDocumentMessage('')

  try {
    await window.api.saveDocumentSettings(documentSettings)
    setDocumentMessage('Excel & Documents Settings saved successfully.')
  } catch (error) {
    console.error('Failed to save Document Settings:', error)
    setDocumentMessage('Failed to save Document Settings.')
  } finally {
    setDocumentSaving(false)
  }
}
  
    const handleCreateBackup = async (): Promise<void> => {
    setBackupLoading(true)
    setBackupMessage('')

    try {
      const result = await window.api.createDatabaseBackup()

      if (result.canceled) {
        setBackupMessage('Backup cancelled.')
      } else if (result.success) {
        setBackupMessage(`Backup created successfully: ${result.filePath}`)
      }
    } catch (error) {
      console.error('Database backup failed:', error)
      setBackupMessage('Failed to create database backup.')
    } finally {
      setBackupLoading(false)
    }
  }

    const handleRestoreBackup = async (): Promise<void> => {
    const confirmed = window.confirm(
      'Restoring a backup will replace your current business records. A safety backup will be created first. Continue?'
    )

    if (!confirmed) return

    setRestoreLoading(true)
    setRestoreMessage('')

    try {
      const result = await window.api.restoreDatabaseBackup()

      if (result.canceled) {
        setRestoreMessage('Restore cancelled.')
      } else if (result.success) {
        setRestoreMessage('Database restored successfully. Restarting application...')
      } else {
        setRestoreMessage(result.message || 'Database restore failed.')
      }
    } catch (error) {
      console.error('Database restore failed:', error)
      setRestoreMessage('Failed to restore database.')
    } finally {
      setRestoreLoading(false)
    }
  }

  const handleSaveFreshStartSmtp = async (): Promise<void> => {
    setFreshStartSmtpMessage('')
    setFreshStartSmtpError('')
    if (!freshStartSmtpSenderEmail.trim() || !freshStartSmtpAppPassword.trim()) {
      setFreshStartSmtpError('Enter the Gmail sender address and its Google App Password.')
      return
    }
    setFreshStartSmtpSaving(true)
    try {
      const result = await window.api.saveFreshStartEmailConfig({
        senderEmail: freshStartSmtpSenderEmail,
        appPassword: freshStartSmtpAppPassword
      })
      setFreshStartSmtpSenderEmail(result.senderEmail)
      setFreshStartSmtpAppPassword('')
      setFreshStartSmtpConfigured(result.configured)
      setFreshStartSmtpMessage('Gmail SMTP connection verified. The App Password is stored using Windows secure credential storage.')
    } catch (error) {
      setFreshStartSmtpError(error instanceof Error ? error.message : 'Could not verify Gmail SMTP credentials.')
    } finally {
      setFreshStartSmtpSaving(false)
    }
  }

  const handleRequestFreshStartCode = async (): Promise<void> => {
    setFreshStartVerificationMessage('')
    if (freshStartAdminPassword.length < 6 || freshStartAdminPassword.length > 128) {
      setFreshStartVerificationMessage('Enter your current administrator password.')
      return
    }
    setFreshStartVerificationBusy(true)
    try {
      const result = await window.api.sendFreshStartVerification(freshStartAdminPassword)
      setFreshStartCodeSent(true)
      setFreshStartCodeVerified(false)
      setFreshStartVerificationCode('')
      setFreshStartVerificationMessage(`A verification code was sent to ${result.maskedRecipient}. It expires in 10 minutes.`)
    } catch (error) {
      setFreshStartVerificationMessage(error instanceof Error ? error.message : 'Could not send the verification code.')
    } finally {
      setFreshStartVerificationBusy(false)
    }
  }

  const handleVerifyFreshStartCode = async (): Promise<void> => {
    setFreshStartVerificationMessage('')
    setFreshStartVerificationBusy(true)
    try {
      await window.api.verifyFreshStartCode(freshStartVerificationCode.trim())
      setFreshStartCodeVerified(true)
      setFreshStartVerificationMessage('Email verified. Final reset authorization is valid for 3 minutes. The database has not been cleared.')
    } catch (error) {
      setFreshStartCodeVerified(false)
      setFreshStartVerificationMessage(error instanceof Error ? error.message : 'Email verification failed.')
    } finally {
      setFreshStartVerificationBusy(false)
    }
  }

  const handleBeginFreshStartReset = async (): Promise<void> => {
    if (!window.confirm('Start a shared workspace reset? All registered computers will pause business changes. Once every computer acknowledges, shared transactions, expenses, payments, orders, and sync journals will be cleared. User accounts, device identities, business profile, and audit history will be preserved.')) return
    setFreshStartResetStarting(true)
    setFreshStartVerificationMessage('')
    try {
      const result = await window.api.beginFreshStartReset()
      setFreshStartResetRequested(true)
      setFreshStartCodeVerified(false)
      setFreshStartAdminPassword('')
      setFreshStartVerificationCode('')
      setFreshStartVerificationMessage(`Reset request published for ${result.requiredDeviceCount} registered computer(s). Business changes are paused here while the other computers acknowledge. No records are cleared until all acknowledgements are verified.`)
    } catch (error) {
      setFreshStartVerificationMessage(error instanceof Error ? error.message : 'Could not start the shared workspace reset.')
    } finally {
      setFreshStartResetStarting(false)
    }
  }

  const handleChangePassword = async (): Promise<void> => {
    setPasswordMessage(''); setPasswordError('')
    if (newPassword.length < 6 || newPassword.length > 128) { setPasswordError('New password must be between 6 and 128 characters.'); return }
    if (newPassword !== confirmNewPassword) { setPasswordError('The new passwords do not match.'); return }
    setPasswordSaving(true)
    try { await window.api.changePassword({ currentPassword, newPassword }); setCurrentPassword(''); setNewPassword(''); setConfirmNewPassword(''); setPasswordMessage('Your password was changed successfully.') }
    catch (error) { setPasswordError(error instanceof Error ? error.message : 'Unable to change password.') }
    finally { setPasswordSaving(false) }
  }

  const handleUpdateAdminUsername = async (): Promise<void> => {
    setUsernameMessage('')
    setUsernameError('')
    const normalizedUsername = adminUsername.trim().toLowerCase()
    if (!/^[a-z0-9._-]{3,32}$/.test(normalizedUsername)) {
      setUsernameError('Username must be 3–32 characters and use letters, numbers, dots, underscores, or hyphens.')
      return
    }
    if (!usernameCurrentPassword) {
      setUsernameError('Enter your current password to confirm this change.')
      return
    }
    setUsernameSaving(true)
    try {
      const result = await window.api.updateAdminUsername({
        username: normalizedUsername,
        currentPassword: usernameCurrentPassword
      })
      onSessionUpdate(result.session)
      setAdminUsername(result.session.username)
      setUsernameCurrentPassword('')
      setUsernameMessage('Administrator username updated successfully.')
    } catch (error) {
      setUsernameError(error instanceof Error ? error.message : 'Unable to update administrator username.')
    } finally {
      setUsernameSaving(false)
    }
  }

  const handleRefreshGoogleDriveStatus = async (): Promise<void> => {
    if (googleDriveStatusRequestInFlight.current) return
    googleDriveStatusRequestInFlight.current = true
    setGoogleDriveLoading(true)
    setGoogleDriveError('')
    try {
      const status = await window.api.getGoogleDriveSyncStatus()
      setGoogleDriveConnected(status.accountConnected)
      setGoogleDriveWorkspaceReady(status.automaticWorkspaceConfigured)
      setGoogleDriveSyncStatus(status)
      setGoogleDriveMessage('Google Drive connection status refreshed.')
    } catch (error) {
      setGoogleDriveError(error instanceof Error ? error.message : 'Could not refresh Google Drive connection status.')
    } finally {
      setGoogleDriveLoading(false)
    }
  }

  const handleConnectGoogleDrive = async (forceReauthorization = false): Promise<void> => {
    setGoogleDriveBusy(true)
    setGoogleDriveError('')
    setGoogleDriveMessage(forceReauthorization
      ? 'Reconnecting to Google. Choose the same Google account to preserve this computer’s existing workspace.'
      : googleDriveConnected && !googleDriveWorkspaceReady
        ? 'Verifying the saved Google account and resuming automatic setup...'
        : 'Sign in to the Google account you want to use for automatic synchronization.')
    try {
      const result = await window.api.connectGoogleDriveAutomaticSync(forceReauthorization)
      const status = await window.api.getGoogleDriveSyncStatus()
      setGoogleDriveConnected(status.accountConnected)
      setGoogleDriveWorkspaceReady(status.automaticWorkspaceConfigured)
      setGoogleDriveSyncStatus(status)
      setGoogleDriveMessage(result.initialSync.status === 'published'
        ? 'Google account connected. This computer published the initial cloud snapshot. Other empty computers using this account can restore it automatically.'
        : result.initialSync.status === 'restored'
          ? 'Google account connected. The latest available cloud checkpoint and changes were restored on this computer.'
          : 'Google account connected. This computer already has its business data; nothing was overwritten.')
    } catch (error) {
      setGoogleDriveError(error instanceof Error ? error.message : 'Google Drive connection failed.')
      setGoogleDriveMessage('')
    } finally {
      setGoogleDriveBusy(false)
    }
  }

  const handleDisconnectGoogleDrive = async (): Promise<void> => {
    setGoogleDriveBusy(true)
    setGoogleDriveError('')
    try {
      await window.api.disconnectGoogleDriveSync()
      setGoogleDriveConnected(false)
      setGoogleDriveWorkspaceReady(false)
      setGoogleDriveSyncStatus({ syncState: 'idle', lastSuccessfulSyncAt: null, lastSyncError: null, lastPublishedCount: 0, lastReceivedCount: 0, checkpointVerifiedAt: null, checkpointRecordCounts: { businessDays: 0, transactions: 0, expenses: 0, payments: 0, tombstones: 0 }, conflictCount: 0, waitingForSequence: 0, pendingReceiveCount: 0, pendingPublishCount: 0, pendingConflictCount: 0, pendingConflicts: [] })
      setGoogleDriveMessage('Google Drive account disconnected from this computer.')
    } catch (error) {
      setGoogleDriveError(error instanceof Error ? error.message : 'Could not disconnect Google Drive.')
    } finally {
      setGoogleDriveBusy(false)
    }
  }

  const handleResolveGoogleDriveConflictKeepLocal = async (conflictId: string): Promise<void> => {
    setGoogleDriveBusy(true)
    setGoogleDriveError('')
    setGoogleDriveMessage('')
    try {
      const result = await window.api.resolveGoogleDriveConflictKeepLocal(conflictId)
      const status = await window.api.getGoogleDriveSyncStatus()
      setGoogleDriveSyncStatus(status)
      setGoogleDriveMessage(`Conflict resolved safely. Kept this computer's values and queued corrective change version ${result.resultingEntityVersion} for automatic synchronization.`)
    } catch (error) {
      setGoogleDriveError(error instanceof Error ? error.message : 'Could not safely resolve this synchronization conflict.')
    } finally {
      setGoogleDriveBusy(false)
    }
  }

  const handleRunGoogleDriveSync = async (): Promise<void> => {
    setGoogleDriveBusy(true)
    setGoogleDriveError('')
    setGoogleDriveMessage('')
    try {
      const result = await window.api.runGoogleDriveSync()
      setGoogleDriveSyncStatus(await window.api.getGoogleDriveSyncStatus())
      setGoogleDriveMessage(`Automatic cloud sync completed: ${result.publishedCount} change(s) uploaded and ${result.receivedCount} change(s) received.`)
      if (result.conflictCount || result.waitingForSequence) {
        setGoogleDriveError(`${result.conflictCount} conflict(s), ${result.waitingForSequence} change(s) waiting for an earlier sequence. Sync will pause where review is needed.`)
      }
    } catch (error) {
      setGoogleDriveError(error instanceof Error ? error.message : 'Could not run Google Drive synchronization.')
    } finally {
      setGoogleDriveBusy(false)
    }
  }

  return (
    <div className="settings-page">
      <div className="settings-header">
        <div>
          <p className="welcome-label">SYSTEM CONFIGURATION</p>
          <h2>Settings Control Center</h2>
          <p>Manage and customize your Brother Hood management system.</p>
        </div>
        <div className="settings-header-icon">
          <SettingsIcon size={28} />
        </div>
      </div>

      <div className="settings-layout">
        <div className="settings-sidebar">
          {settingSections.map((section) => {
            const Icon = section.icon

            return (
              <button
                key={section.name}
                type="button"
                aria-current={activeSection === section.name ? 'page' : undefined}
                className={`settings-nav-item ${
                  activeSection === section.name ? 'active' : ''
                }`}
                onClick={() => {
                  onSectionChange(section.name)
                }}
              >
                <Icon size={19} />
                <span>{section.name}</span>
                <ChevronRight size={16} />
              </button>
            )
          })}
        </div>

        <div className="settings-content panel">
          <div className="settings-section-heading">
            <div>
              <h3>{activeSection}</h3>
              <p>
                Configure {activeSection.toLowerCase()} for Brother Hood.
              </p>
            </div>
          </div>

          {activeSection === 'General Settings' ? (
  <div className="general-settings">
    <h3>Application Preferences</h3>
    <p>Customize how Brother Hood works.</p>

    {generalLoading ? (
      <p>Loading settings...</p>
    ) : (
      <>
        <div className="general-setting-item">
          <div>
            <strong>Confirm Before Deleting</strong>
            <p>Ask for confirmation before deleting records.</p>
          </div>
          <input
            type="checkbox"
            checked={generalSettings.confirmDelete}
            onChange={(e) =>
              setGeneralSettings({
                ...generalSettings,
                confirmDelete: e.target.checked
              })
            }
          />
        </div>

        <div className="general-setting-item">
          <div>
            <strong>Automatic Daily Backup</strong>
            <p>Save one database backup per day in Documents / BrotherHood Movie Center / Backups.</p>
          </div>
          <input
            type="checkbox"
            checked={generalSettings.autoBackup}
            onChange={(e) =>
              setGeneralSettings({
                ...generalSettings,
                autoBackup: e.target.checked
              })
            }
          />
        </div>

        <div className="general-setting-item">
          <div>
            <strong>Startup Page</strong>
            <p>Choose which page opens when the application starts.</p>
          </div>
          <select
            value={generalSettings.startupPage}
            onChange={(e) =>
              setGeneralSettings({
                ...generalSettings,
                startupPage: e.target.value
              })
            }
          >
            <option value="Dashboard">Dashboard</option>
            <option value="Year Management">Year Management</option>
            <option value="Income Management">Income Management</option>
            <option value="Expense Management">Expense Management</option>
            <option value="Monthly Accounting">Monthly Accounting</option>
            <option value="Daily Accounting">Daily Accounting</option>
            <option value="Reports">Reports</option>
          </select>
        </div>

        <button
          className="profile-save-button"
          onClick={() => void handleSaveGeneralSettings()}
          disabled={generalSaving}
        >
          {generalSaving ? 'Saving...' : 'Save General Settings'}
        </button>

        {generalMessage && <p>{generalMessage}</p>}
      </>
    )}
  </div>
) : activeSection === 'Appearance & Themes' ? (

    <div className="theme-settings">
        <h3>Choose Your Interface Theme</h3>
        <p>Select a theme for your entire Brother Hood application.</p>

        <div className="theme-options">
        {[
            { id: 'dark', name: 'Dark Navy', color: '#111C32', accent: '#D6AD45' },
            { id: 'royal', name: 'Royal Purple', color: '#171326', accent: '#C4A1FF' },
            { id: 'midnight', name: 'Midnight', color: '#090D18', accent: '#A78BFA' },
            { id: 'forest', name: 'Forest', color: '#102820', accent: '#72C69A' },
            { id: 'ocean', name: 'Ocean', color: '#192638', accent: '#60A5FA' }
        ].map((item) => (
            <button
            key={item.id}
            className={`theme-option ${theme === item.id ? 'selected' : ''}`}
            onClick={() => onThemeChange(item.id as AppTheme)}
            >
            <div className="theme-preview" style={{ background: item.color }}>
                <span style={{ background: item.accent }} />
                <span />
                <span />
            </div>
            <strong>{item.name}</strong>
            <span className="theme-selection">
                {theme === item.id ? 'Selected' : 'Choose Theme'}
            </span>
            </button>
        ))}
        </div>
    </div>

    ) : activeSection === 'Business Profile' ? (
    <div className="business-profile-settings">
        <h3>Business Information</h3>
        <p>Manage the official information of your movie center.</p>

        {profileLoading ? (
        <p>Loading business information...</p>
        ) : (
        <>

            <div className="profile-logo-section">
            <div className="profile-logo-preview">
  {logoPreview ? (
    <img
      src={logoPreview}
      alt="Business Logo"
      className="business-logo-image"
    />
  ) : (
    <Building2 size={36} />
  )}
</div>

  <div>
    <strong>Business Logo</strong>
    <p>Select your movie center logo from your computer.</p>

    <button
      type="button"
      className="profile-save-button"
      onClick={() => void handleSelectBusinessLogo()}
    >
      Choose Logo
    </button>
  </div>
</div>

            <div className="profile-form-grid">
            <label>
                Business Name *
                <input
                type="text"
                value={businessProfile.businessName}
                onChange={(e) =>
                    setBusinessProfile({ ...businessProfile, businessName: e.target.value })
                }
                placeholder="Business name"
                />
            </label>

            <label>
                Phone Number
                <input
                type="text"
                value={businessProfile.phone}
                onChange={(e) =>
                    setBusinessProfile({ ...businessProfile, phone: e.target.value })
                }
                placeholder="Phone number"
                />
            </label>

            <label>
                Email Address
                <input
                type="email"
                value={businessProfile.email}
                onChange={(e) =>
                    setBusinessProfile({ ...businessProfile, email: e.target.value })
                }
                placeholder="Email address"
                />
            </label>

            <label>
                Registration Number
                <input
                type="text"
                value={businessProfile.registrationNumber}
                onChange={(e) =>
                    setBusinessProfile({
                    ...businessProfile,
                    registrationNumber: e.target.value
                    })
                }
                placeholder="Registration number"
                />
            </label>

            <label className="profile-full-width">
                Business Address
                <textarea
                value={businessProfile.address}
                onChange={(e) =>
                    setBusinessProfile({ ...businessProfile, address: e.target.value })
                }
                placeholder="Business address"
                rows={3}
                />
            </label>
            </div>

            <div className="profile-actions">
            <button
                className="profile-save-button"
                onClick={() => void handleSaveBusinessProfile()}
                disabled={profileSaving || !businessProfile.businessName.trim()}
            >
                {profileSaving ? 'Saving...' : 'Save Business Profile'}
            </button>

            {profileMessage && <p>{profileMessage}</p>}
            </div>
        </>
        )}
    </div>

      ) : activeSection === 'Calendar & Regional' ? (
  <div className="regional-settings">
    <div className="settings-section-heading">
      <h3>Calendar & Regional Settings</h3>
      <p>Configure your calendar, currency, timezone and date display.</p>
    </div>

    {regionalLoading ? (
      <p>Loading regional settings...</p>
    ) : (
      <>
        <div className="regional-setting-item">
          <div>
            <h4>Calendar System</h4>
            <p>Calendar used by the business.</p>
          </div>
          <select
            value={regionalSettings.calendar}
            disabled
          >
            <option value="Ethiopian">Ethiopian Calendar</option>
          </select>
        </div>

        <div className="regional-setting-item">
          <div>
            <h4>Currency</h4>
            <p>Default business currency.</p>
          </div>
          <select
            value={regionalSettings.currency}
            disabled
          >
            <option value="ETB">Ethiopian Birr (Br)</option>
          </select>
        </div>

        <div className="regional-setting-item">
          <div>
            <h4>Time Zone</h4>
            <p>Local business time zone.</p>
          </div>
          <select
            value={regionalSettings.timeZone}
            disabled
          >
            <option value="Africa/Addis_Ababa">
              Africa/Addis_Ababa
            </option>
          </select>
        </div>

        <div className="regional-setting-item">
          <div>
            <h4>Date Format</h4>
            <p>Choose how dates appear in the interface.</p>
          </div>
          <select
            value={regionalSettings.dateFormat}
            onChange={(event) =>
              setRegionalSettings({
                ...regionalSettings,
                dateFormat: event.target.value
              })
            }
          >
            <option value="DD/MM/YYYY">DD/MM/YYYY</option>
            <option value="YYYY/MM/DD">YYYY/MM/DD</option>
            <option value="DD-MM-YYYY">DD-MM-YYYY</option>
          </select>
        </div>

        <button
          className="save-settings-btn"
          onClick={() => void handleSaveRegionalSettings()}
          disabled={regionalSaving}
        >
          {regionalSaving ? 'Saving...' : 'Save Regional Settings'}
        </button>

        {regionalMessage && (
          <p className="settings-message">{regionalMessage}</p>
        )}
      </>
    )}
  </div>
    ) : activeSection === 'Backup & Storage' ? (
    <div className="backup-settings">
      <h3>Database Backup</h3>
      <p>Protect your Brother Hood business records with local backups.</p>

      <div className="backup-card">
        <div className="backup-card-icon">
          <Database size={28} />
        </div>

        <div className="backup-card-info">
          <strong>Create Database Backup</strong>
          <p>
            Save a complete copy of your business database to your computer.
          </p>
        </div>

        <div className="backup-actions">
  <button
    className="profile-save-button"
    onClick={() => void handleCreateBackup()}
    disabled={backupLoading || restoreLoading}
  >
    {backupLoading ? 'Creating Backup...' : 'Create Backup'}
  </button>

  <button
    className="profile-save-button"
    onClick={() => void handleRestoreBackup()}
    disabled={backupLoading || restoreLoading}
  >
    {restoreLoading ? 'Restoring...' : 'Restore Backup'}
  </button>
</div>
      </div>

      {backupMessage && (
  <p className="backup-message">{backupMessage}</p>
)}

{restoreMessage && (
  <p className="backup-message">{restoreMessage}</p>
)}

      {session.role === 'admin' && (
        <section className="backup-card fresh-start-email-card">
          <div className="backup-card-icon"><ShieldCheck size={28} /></div>
          <div className="backup-card-info">
            <strong>Fresh Start Email Verification</strong>
            <p>Configure a Gmail or Google Workspace sender. Its App Password is encrypted with Windows secure credential storage and is never shown again.</p>
            {freshStartSmtpConfigured && <p className="settings-message">SMTP verified for {freshStartSmtpSenderEmail}.</p>}
          </div>
          <div className="profile-form-grid">
            <label>Gmail sender address
              <input type="email" value={freshStartSmtpSenderEmail} onChange={(event) => setFreshStartSmtpSenderEmail(event.target.value)} placeholder="security@gmail.com" autoComplete="username" />
            </label>
            <label>Google App Password
              <input type="password" value={freshStartSmtpAppPassword} onChange={(event) => setFreshStartSmtpAppPassword(event.target.value)} placeholder={freshStartSmtpConfigured ? 'Enter a new App Password to replace it' : '16-character Google App Password'} autoComplete="new-password" />
            </label>
          </div>
          <div className="backup-actions">
            <button className="profile-save-button" type="button" onClick={() => void handleSaveFreshStartSmtp()} disabled={freshStartSmtpSaving || !freshStartSmtpSenderEmail.trim() || !freshStartSmtpAppPassword.trim()}>
              {freshStartSmtpSaving ? 'Verifying Gmail SMTP…' : 'Verify & Save Email'}
            </button>
          </div>
          {freshStartSmtpError && <p className="database-error" role="alert">{freshStartSmtpError}</p>}
          {freshStartSmtpMessage && <p className="user-success-message" role="status">{freshStartSmtpMessage}</p>}
          <div className="fresh-start-verification-panel">
            <strong>Administrator verification</strong>
            <p>This step only verifies the administrator and email address. It does not clear the database.</p>
            <p className="settings-warning" role="note">Shared reset safety: every registered computer must reconnect and acknowledge its final changes. A computer that is offline or has unresolved sync changes blocks the reset. Each computer applies the reset only after it has safely received the final journal from every peer. Do not disconnect devices while the reset is pending.</p>
            <label>Current administrator password
              <input type="password" value={freshStartAdminPassword} onChange={(event) => setFreshStartAdminPassword(event.target.value)} autoComplete="current-password" />
            </label>
            <div className="backup-actions">
              <button className="profile-save-button" type="button" onClick={() => void handleRequestFreshStartCode()} disabled={freshStartVerificationBusy || !freshStartSmtpConfigured || !freshStartAdminPassword}>
                {freshStartVerificationBusy ? 'Please wait…' : 'Send Verification Code'}
              </button>
            </div>
            {freshStartCodeSent && (
              <>
                <label>Six-digit email verification code
                  <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={freshStartVerificationCode} onChange={(event) => setFreshStartVerificationCode(event.target.value.replace(/\D/g, '').slice(0, 6))} />
                </label>
                <button className="profile-save-button" type="button" onClick={() => void handleVerifyFreshStartCode()} disabled={freshStartVerificationBusy || freshStartVerificationCode.length !== 6}>
                  Verify Email Code
                </button>
              </>
            )}
            {freshStartCodeVerified && !freshStartResetRequested && (
              <div className="backup-actions">
                <button className="profile-save-button" type="button" onClick={() => void handleBeginFreshStartReset()} disabled={freshStartResetStarting}>
                  {freshStartResetStarting ? 'Publishing reset request…' : 'Start Shared Workspace Reset'}
                </button>
              </div>
            )}
            {freshStartVerificationMessage && <p className={freshStartCodeVerified || freshStartResetRequested ? 'user-success-message' : 'database-error'} role="status">{freshStartVerificationMessage}</p>}
          </div>
        </section>
      )}
    </div>
    ) : activeSection === 'Security & Privacy' ? (
  <div className="security-settings">
    <div className="security-intro">
      <div className="security-icon">
        <ShieldCheck size={30} />
      </div>
      <div>
        <h3>Security Control Center</h3>
        <p>Manage the security and protection of your local application.</p>
      </div>
    </div>

    {session.role === 'admin' && (
      <section className="admin-identity-panel">
        <div className="security-setting-item">
          <div className="security-item-icon"><ShieldCheck size={21} /></div>
          <div className="security-item-info">
            <h4>Administrator Username</h4>
            <p>Change the username used to sign in on this computer. Your password and business records will remain unchanged.</p>
          </div>
        </div>
        <div className="profile-form-grid">
          <label>New administrator username
            <input value={adminUsername} onChange={(event) => setAdminUsername(event.target.value)} minLength={3} maxLength={32} pattern="[A-Za-z0-9._-]+" autoComplete="username" />
          </label>
          <label>Confirm with current password
            <input type="password" value={usernameCurrentPassword} onChange={(event) => setUsernameCurrentPassword(event.target.value)} autoComplete="current-password" />
          </label>
        </div>
        <button className="profile-save-button" type="button" onClick={() => void handleUpdateAdminUsername()} disabled={usernameSaving || !usernameCurrentPassword || adminUsername.trim().toLowerCase() === session.username.toLowerCase()}>
          {usernameSaving ? 'Updating username…' : 'Save Administrator Username'}
        </button>
        {usernameError && <p className="database-error" role="alert">{usernameError}</p>}
        {usernameMessage && <p className="user-success-message" role="status">{usernameMessage}</p>}
      </section>
    )}

    <div className="security-setting-item">
      <div className="security-item-icon"><ShieldCheck size={21} /></div>
      <div className="security-item-info"><h4>Change Your Password</h4><p>Verify your current password before choosing a new one (6–128 characters).</p></div>
    </div>
    <div className="profile-form-grid">
      <label>Current password<input type="password" value={currentPassword} onChange={(event) => setCurrentPassword(event.target.value)} autoComplete="current-password" /></label>
      <label>New password<input type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} minLength={6} maxLength={128} autoComplete="new-password" /></label>
      <label>Confirm new password<input type="password" value={confirmNewPassword} onChange={(event) => setConfirmNewPassword(event.target.value)} minLength={6} maxLength={128} autoComplete="new-password" /></label>
    </div>
    <button className="profile-save-button" onClick={() => void handleChangePassword()} disabled={passwordSaving || !currentPassword || !newPassword || !confirmNewPassword}>{passwordSaving ? 'Changing password...' : 'Change Password'}</button>
    {passwordError && <p className="database-error" role="alert">{passwordError}</p>}
    {passwordMessage && <p className="user-success-message" role="status">{passwordMessage}</p>}

    <div className="security-setting-item">
      <div className="security-item-icon">
        <Monitor size={21} />
      </div>
      <div className="security-item-info">
        <h4>Automatic Application Lock</h4>
        <p>Automatically lock the application after inactivity.</p>
      </div>
      <span className="security-status">{autoLockEnabled ? 'Enabled' : 'Disabled'}</span>
    </div>
    <div className="security-lock-controls">
      {autoLockLoading ? <p>Loading automatic lock settings...</p> : (
        <>
          <label className="security-lock-toggle">
            <input type="checkbox" checked={autoLockEnabled} onChange={(event) => setAutoLockEnabled(event.target.checked)} />
            <span>Enable automatic locking when the application is inactive</span>
          </label>
          <label className="security-lock-timeout">
            Lock after
            <select value={autoLockMinutes} onChange={(event) => setAutoLockMinutes(Number(event.target.value))} disabled={!autoLockEnabled}>
              <option value={1}>1 minute</option>
              <option value={5}>5 minutes</option>
              <option value={10}>10 minutes</option>
              <option value={15}>15 minutes</option>
              <option value={30}>30 minutes</option>
            </select>
            of inactivity
          </label>
          <button className="profile-save-button" type="button" onClick={() => void handleSaveAutoLockSettings()} disabled={autoLockSaving || autoLockLoading}>
            {autoLockSaving ? 'Saving...' : 'Save Lock Settings'}
          </button>
        </>
      )}
      {autoLockError && <p className="database-error" role="alert">{autoLockError}</p>}
      {autoLockMessage && <p className="user-success-message" role="status">{autoLockMessage}</p>}
    </div>

    <div className="security-setting-item">
      <div className="security-item-icon">
        <Database size={21} />
      </div>
      <div className="security-item-info">
        <h4>Local Database Protection</h4>
        <p>Keep your business records protected on this computer.</p>
      </div>
      <span className="security-status">Local storage</span>
    </div>
  </div>

) : activeSection === 'Excel & Documents' ? (
  <div className="documents-settings">
    <div className="documents-intro">
      <FileSpreadsheet size={28} />
      <div>
        <h3>Document Configuration</h3>
        <p>
          Customize Excel exports, PDF reports and printing preferences.
        </p>
      </div>
    </div>

    <div className="documents-setting-card">
      <h4>Excel Export Settings</h4>
      <p>Configure the appearance of exported Excel workbooks.</p>

      <div className="documents-setting-info">
        <span>Export Format</span>
        <strong>Excel Workbook (.xlsx)</strong>
      </div>

      <div className="documents-setting-info">
        <span>Calendar System</span>
        <strong>Ethiopian Calendar</strong>
      </div>

      <div className="documents-setting-info">
        <span>Currency</span>
        <strong>ETB (Br)</strong>
      </div>
    </div>

    <div className="documents-setting-card">
      <h4>PDF & Print Settings</h4>
      <p>Configure printed reports and PDF documents.</p>

      <div className="documents-setting-info">
        <span>Paper Size</span>
        <select
          value={documentSettings.paperSize}
          onChange={(e) =>
            setDocumentSettings({
              ...documentSettings,
              paperSize: e.target.value
            })
          }
        >
          <option value="A4">A4</option>
          <option value="A5">A5</option>
          <option value="Letter">Letter</option>
        </select>
      </div>

      <div className="documents-setting-info">
        <span>Orientation</span>
        <select
          value={documentSettings.orientation}
          onChange={(e) =>
            setDocumentSettings({
              ...documentSettings,
              orientation: e.target.value
            })
          }
        >
          <option value="Portrait">Portrait</option>
          <option value="Landscape">Landscape</option>
        </select>
      </div>
    </div>

    <div className="documents-setting-card">
      <h4>Business Branding</h4>
      <p>Choose which business details appear in exported documents.</p>

      <div className="documents-setting-info">
        <span>Include Business Name</span>
        <input
          type="checkbox"
          checked={documentSettings.includeBusinessName}
          onChange={(e) =>
            setDocumentSettings({
              ...documentSettings,
              includeBusinessName: e.target.checked
            })
          }
        />
      </div>

      <div className="documents-setting-info">
        <span>Include Business Logo</span>
        <input
          type="checkbox"
          checked={documentSettings.includeBusinessLogo}
          onChange={(e) =>
            setDocumentSettings({
              ...documentSettings,
              includeBusinessLogo: e.target.checked
            })
          }
        />
      </div>
    </div>

    <div className="documents-save-actions">
      <button
        className="profile-save-button"
        onClick={() => void handleSaveDocumentSettings()}
        disabled={documentSaving || documentLoading}
      >
        {documentSaving ? 'Saving...' : 'Save Document Settings'}
      </button>

      {documentMessage && (
        <p className="settings-message">{documentMessage}</p>
      )}
    </div>
  </div>
 ) : activeSection === 'Internet Sync' ? (
  <div className="sync-workspace">
    <header className="sync-hero">
      <div className="sync-hero-copy">
        <span className="sync-eyebrow"><Cloud size={14} /> CONNECTIVITY / GOOGLE DRIVE</span>
        <h2>One workspace. Every computer.</h2>
        <p>Your records stay available locally and synchronize through your connected Google account whenever the internet is available.</p>
      </div>
      <div className={`sync-status-pill ${googleDriveSyncStatus.syncState === 'error' || googleDriveSyncStatus.syncState === 'attention' ? 'is-warning' : googleDriveSyncStatus.syncState === 'offline' ? 'is-offline' : googleDriveConnected && googleDriveWorkspaceReady ? 'is-online' : ''}`}>
        <span />
        {googleDriveLoading ? 'Checking connection' : !googleDriveConnected ? 'Not connected' : !googleDriveWorkspaceReady ? 'Setup incomplete' : googleDriveSyncStatus.syncState === 'offline' ? 'Waiting for internet' : googleDriveSyncStatus.syncState === 'error' ? 'Needs attention' : googleDriveSyncStatus.syncState === 'attention' ? 'Review required' : googleDriveSyncStatus.syncState === 'syncing' ? 'Synchronizing' : 'Automatic sync ready'}
      </div>
    </header>

    <div className="sync-overview-grid">
      <article className="sync-overview-card">
        <div className="sync-overview-icon"><Database size={18} /></div>
        <span>LOCAL DATABASE</span>
        <strong>Always available</strong>
        <p>Changes are saved on this computer, even when offline.</p>
      </article>
      <article className="sync-overview-card">
        <div className="sync-overview-icon"><Cloud size={18} /></div>
        <span>GOOGLE WORKSPACE</span>
        <strong>{googleDriveLoading ? 'Checking…' : googleDriveConnected ? (googleDriveWorkspaceReady ? 'Connected and ready' : 'Connected · setup pending') : 'Not connected'}</strong>
        <p>Use the same Google account on each trusted computer.</p>
      </article>
      <article className="sync-overview-card">
        <div className="sync-overview-icon"><ShieldCheck size={18} /></div>
        <span>DATA PROTECTION</span>
        <strong>Verified changes</strong>
        <p>Integrity checks and conflict review help protect existing records.</p>
      </article>
    </div>

    <section className="sync-panel">
      <div className="sync-panel-heading">
        <div>
          <span className="sync-section-kicker">WORKSPACE CONTROL</span>
          <h3>Synchronization overview</h3>
          <p>Review the latest activity and manage this computer’s Google connection.</p>
        </div>
        <button className="sync-refresh-control" type="button" onClick={() => void handleRefreshGoogleDriveStatus()} disabled={googleDriveLoading || googleDriveBusy}>
          <RefreshCw size={15} className={googleDriveLoading ? 'spin' : ''} />
          {googleDriveLoading ? 'Refreshing…' : 'Refresh status'}
        </button>
      </div>

      {googleDriveConnected && !googleDriveLoading && !googleDriveWorkspaceReady && (
        <div className="sync-inline-notice" id="sync-readiness-explanation" role="status">
          <strong>Finish automatic setup</strong>
          <p>Your Google account is connected, but this computer’s workspace setup is not complete. Resume setup to continue with the saved account. No new sign-in is required.</p>
        </div>
      )}

      <div className="sync-metrics-grid">
        <div className="sync-metric">
          <span>LAST SUCCESSFUL SYNC</span>
          <strong>{googleDriveSyncStatus.lastSuccessfulSyncAt ? new Date(googleDriveSyncStatus.lastSuccessfulSyncAt).toLocaleString() : 'Not completed yet'}</strong>
        </div>
        <div className="sync-metric">
          <span>WAITING TO UPLOAD</span>
          <strong>{googleDriveSyncStatus.pendingPublishCount.toLocaleString()}</strong>
        </div>
        <div className="sync-metric">
          <span>WAITING TO RECEIVE</span>
          <strong>{googleDriveSyncStatus.pendingReceiveCount.toLocaleString()}</strong>
        </div>
        <div className="sync-metric">
          <span>LAST CYCLE</span>
          <strong>{googleDriveSyncStatus.lastPublishedCount.toLocaleString()} sent · {googleDriveSyncStatus.lastReceivedCount.toLocaleString()} received</strong>
        </div>
      </div>

      <div className="sync-detail-list">
        <div className="sync-detail-row">
          <span>Background sync</span>
          <strong>{googleDriveLoading ? 'Checking…' : googleDriveSyncStatus.syncState === 'offline' ? 'Offline · changes remain saved locally' : googleDriveSyncStatus.syncState === 'error' ? 'Connection needs attention' : googleDriveSyncStatus.syncState === 'attention' ? 'Review required' : googleDriveSyncStatus.syncState === 'syncing' ? 'Synchronizing queued changes…' : googleDriveWorkspaceReady ? 'Waiting for changes / up to date' : 'Not active'}</strong>
        </div>
        <div className="sync-detail-row">
          <span>Verified cloud checkpoint</span>
          <strong>{googleDriveSyncStatus.checkpointVerifiedAt
            ? `${new Date(googleDriveSyncStatus.checkpointVerifiedAt).toLocaleString()} · ${Object.values(googleDriveSyncStatus.checkpointRecordCounts).reduce((total, count) => total + count, 0).toLocaleString()} records (${googleDriveSyncStatus.checkpointRecordCounts.businessDays.toLocaleString()} business days, ${googleDriveSyncStatus.checkpointRecordCounts.transactions.toLocaleString()} transactions, ${googleDriveSyncStatus.checkpointRecordCounts.expenses.toLocaleString()} expenses, ${googleDriveSyncStatus.checkpointRecordCounts.payments.toLocaleString()} payments)`
            : 'No verified checkpoint recorded on this computer yet'}</strong>
        </div>
      </div>
      <p className="sync-footnote">Journal counters show changes exchanged in the latest cycle. The verified checkpoint is a separate snapshot and is not included in those counts.</p>

      {(googleDriveSyncStatus.lastSyncError || googleDriveSyncStatus.conflictCount > 0 || googleDriveSyncStatus.waitingForSequence > 0) && (
        <div className="sync-inline-notice is-warning" role="alert">
          <strong>Synchronization needs attention</strong>
          <p>{googleDriveSyncStatus.lastSyncError || `${googleDriveSyncStatus.conflictCount} conflict(s); ${googleDriveSyncStatus.waitingForSequence} change(s) waiting for an earlier sequence.`}</p>
        </div>
      )}

      {googleDriveSyncStatus.pendingConflicts.length > 0 && (
        <div className="sync-conflict-review" role="alert">
          <h4>Changes need review</h4>
          <p>Automatic sync has paused the affected computer’s change sequence to protect existing records. No conflicting record was silently overwritten. Simple business profile updates, expense updates, and unpaid transaction updates can publish a corrective version while keeping local values. Paid transactions, deletions, and structural conflicts still require manual reconciliation.</p>
          {googleDriveSyncStatus.pendingConflicts.map((conflict) => (
            <div className="documents-setting-info" key={conflict.id}>
              <span>{conflict.entityType.replaceAll('_', ' ')} · {conflict.operation.toLowerCase()} · {new Date(conflict.detectedAt).toLocaleString()}<br />Local version: {conflict.localVersion ?? 'not present'} · Incoming version: {conflict.incomingVersion}</span>
              <strong>{conflict.reason}</strong>
              {conflict.keepLocalAvailable && (
                <button className="sync-action-button sync-action-secondary" type="button" onClick={() => void handleResolveGoogleDriveConflictKeepLocal(conflict.id)} disabled={googleDriveBusy || googleDriveLoading}>
                  Keep local and sync correction
                </button>
              )}
            </div>
          ))}
          {googleDriveSyncStatus.pendingConflictCount > googleDriveSyncStatus.pendingConflicts.length && <p>Only the latest {googleDriveSyncStatus.pendingConflicts.length} pending conflicts are shown here.</p>}
        </div>
      )}

      <div className="sync-actions sync-workspace-actions">
        <button className="sync-action-button sync-action-secondary" type="button" onClick={() => void handleConnectGoogleDrive()} disabled={googleDriveBusy || googleDriveLoading}>
          {googleDriveBusy ? 'Connecting…' : googleDriveConnected && !googleDriveWorkspaceReady ? 'Resume automatic setup' : googleDriveConnected ? 'Reconnect Google account' : 'Connect Google account'}
        </button>
        {googleDriveConnected && !googleDriveWorkspaceReady && (
          <button className="sync-action-button sync-action-quiet" type="button" onClick={() => void handleConnectGoogleDrive(true)} disabled={googleDriveBusy || googleDriveLoading}>Reauthorize Google account</button>
        )}
        <button className="sync-action-button sync-action-danger" type="button" onClick={() => void handleDisconnectGoogleDrive()} disabled={googleDriveBusy || googleDriveLoading || !googleDriveConnected}>Disconnect this computer</button>
        <button className="sync-action-button sync-action-primary" type="button" onClick={() => void handleRunGoogleDriveSync()} disabled={googleDriveBusy || googleDriveLoading || !googleDriveConnected || !googleDriveWorkspaceReady} title={!googleDriveConnected ? 'Connect a Google account first.' : !googleDriveWorkspaceReady ? 'Finish automatic setup before starting a sync.' : 'Run one synchronization cycle now.'}>
          {googleDriveBusy ? 'Syncing…' : 'Sync now'}
        </button>
      </div>
      {googleDriveMessage && <p className="user-success-message" role="status">{googleDriveMessage}</p>}
      {googleDriveError && <p className="database-error" role="alert">{googleDriveError}</p>}
    </section>

    <section className="sync-panel sync-privacy-panel">
      <div className="sync-panel-heading">
        <div><span className="sync-section-kicker">HOW IT WORKS</span><h3>Private workspace, local-first operation</h3></div>
      </div>
      <div className="sync-privacy-grid">
        <div><strong>Automatic restore</strong><p>The first connected computer publishes the initial snapshot. A new empty computer restores it after connecting the same Google account.</p></div>
        <div><strong>Safe existing data</strong><p>A computer that already contains business records will not be overwritten by an initial restore.</p></div>
        <div><strong>Account security</strong><p>Google sign-in credentials are protected by this computer’s operating-system secure storage. Keep two-step verification enabled.</p></div>
      </div>
      <p className="sync-privacy-warning"><strong>Privacy:</strong> synced business records are stored in this Google account’s app data. The app verifies data integrity, but does not provide end-to-end encryption against Google or anyone who can access this Google account. Only connect computers you trust. Disconnecting removes only this computer’s saved connection; it does not delete cloud data or local business records.</p>
    </section>
  </div>
 ) : activeSection === 'Notifications' ? (
  <div className="notifications-settings">
    <div className="security-intro">
      <div className="security-icon"><Bell size={28} /></div>
      <div>
        <h3>Business Alerts</h3>
        <p>Outstanding customer bills that need follow-up. These alerts are based on saved business records.</p>
      </div>
    </div>
    <div className="documents-setting-card">
      <div className="documents-setting-info">
        <span>Unpaid bills requiring attention</span>
        <strong>{outstandingAlerts.length}</strong>
      </div>
      <div className="documents-setting-info">
        <span>Total outstanding balance</span>
        <strong>Br {outstandingAlerts.reduce((total, bill) => total + Number(bill.balance || 0), 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
      </div>
    </div>
    {alertsLoading ? <p>Loading business alerts...</p> : alertsError ? <p className="database-error" role="alert">{alertsError}</p> : outstandingAlerts.length === 0 ? <p className="settings-message">No outstanding bill alerts. All recorded customer bills are paid.</p> : (
      <div className="documents-setting-card">
        <h4>Customers to Follow Up</h4>
        {outstandingAlerts.map((bill) => (
          <div className="documents-setting-info" key={bill.id}>
            <span>{bill.customerName} · {bill.day}/{bill.month}/{bill.year}</span>
            <strong>Br {Number(bill.balance).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
          </div>
        ))}
      </div>
    )}
    <button className="profile-save-button" type="button" onClick={() => setAlertsRefreshKey((current) => current + 1)} disabled={alertsLoading}>Refresh Alerts</button>
  </div>
) : activeSection === 'System Information' ? (
  <div className="system-information-settings">
    <div className="security-intro">
      <div className="security-icon"><Monitor size={28} /></div>
      <div><h3>System Information</h3><p>Application environment information available in this window.</p></div>
    </div>
    <div className="documents-setting-card">
      <div className="documents-setting-info"><span>Application</span><strong>Brotherhood Movie Center</strong></div>
      <div className="documents-setting-info"><span>Publisher</span><strong>Brotherhood Tech Solution</strong></div>
      <div className="documents-setting-info"><span>Platform</span><strong>{window.navigator.platform || 'Not reported by browser'}</strong></div>
      <div className="documents-setting-info"><span>Browser runtime</span><strong>{window.navigator.userAgent}</strong></div>
      <div className="documents-setting-info"><span>Storage mode</span><strong>Local SQLite database</strong></div>
      <p>Version and database diagnostics are not currently exposed to the settings screen.</p>
    </div>
  </div>
) : (

  <div className="settings-placeholder">
    <SettingsIcon size={32} />
    <h3>{activeSection}</h3>
    <p>
      Settings and controls for this section will be implemented
      step by step.
    </p>
  </div>
)}
        </div>
      </div>
    </div>
  )
}

export default Settings