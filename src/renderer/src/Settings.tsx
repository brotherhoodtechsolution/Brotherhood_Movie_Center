
import { useEffect, useState } from 'react'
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
  Network,
  Cloud,
  ChevronRight
} from 'lucide-react'

const settingSections = [
  { name: 'General Settings', description: 'Business information and system preferences', icon: SettingsIcon },
  { name: 'Appearance & Themes', description: 'Customize colors, themes and interface layout', icon: Palette },
  { name: 'Business Profile', description: 'Manage your movie center information', icon: Building2 },
  { name: 'Calendar & Regional', description: 'Ethiopian calendar, date and currency settings', icon: CalendarDays },
  { name: 'Security & Privacy', description: 'Password and security preferences', icon: ShieldCheck },
  { name: 'Internet Sync', description: 'Connect a Google Drive folder for cloud synchronization', icon: Cloud },
  { name: 'LAN Network', description: 'Administrator-controlled local network listener', icon: Network },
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
  onThemeChange: (theme: AppTheme) => void
  initialSection?: string
  onSectionChange: (section: string) => void
}

function Settings({ theme, onThemeChange, initialSection, onSectionChange }: SettingsProps): React.JSX.Element {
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

  const [restoreLoading, setRestoreLoading] = useState(false)
  const [restoreMessage, setRestoreMessage] = useState('')
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmNewPassword, setConfirmNewPassword] = useState('')
  const [passwordSaving, setPasswordSaving] = useState(false)
  const [passwordMessage, setPasswordMessage] = useState('')
  const [passwordError, setPasswordError] = useState('')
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
const [lanInterfaceName, setLanInterfaceName] = useState('')
const [lanAddress, setLanAddress] = useState('')
const [lanPort, setLanPort] = useState('8765')
const [lanStatus, setLanStatus] = useState<
  | { state: 'stopped' }
  | { state: 'starting' }
  | { state: 'running'; address: string; port: number }
  | { state: 'stopping'; address: string; port: number }
>({ state: 'stopped' })
const [lanLoading, setLanLoading] = useState(false)
const [lanBusy, setLanBusy] = useState(false)
const [lanMessage, setLanMessage] = useState('')
const [lanError, setLanError] = useState('')
const [lanPeers, setLanPeers] = useState<Array<{ deviceId: string; deviceName: string; deviceStatus: string; isLocalDevice: number; syncStatus: string | null; credentialStatus: string | null }>>([])
const [lanPeerEndpoints, setLanPeerEndpoints] = useState<Array<{ peerDeviceId: string; deviceName: string; address: string; port: number }>>([])
const [lanPeerDeviceId, setLanPeerDeviceId] = useState('')
const [lanPeerAddress, setLanPeerAddress] = useState('')
const [lanPeerPort, setLanPeerPort] = useState('8765')
const [lanPeerSaving, setLanPeerSaving] = useState(false)
const [lanDeliveryBusy, setLanDeliveryBusy] = useState(false)
const [lanDeliveryMessage, setLanDeliveryMessage] = useState('')
const [googleDriveConnected, setGoogleDriveConnected] = useState(false)
const [googleDriveLoading, setGoogleDriveLoading] = useState(false)
const [googleDriveBusy, setGoogleDriveBusy] = useState(false)
const [googleDriveMessage, setGoogleDriveMessage] = useState('')
const [googleDriveError, setGoogleDriveError] = useState('')
const [bootstrapPeerId, setBootstrapPeerId] = useState('')
const [bootstrapBusy, setBootstrapBusy] = useState(false)
const [bootstrapMessage, setBootstrapMessage] = useState('')
const [bootstrapError, setBootstrapError] = useState('')
const [bootstrapSummary, setBootstrapSummary] = useState<{
  snapshotId: string
  stage: string
  reviewStatus?: 'pending' | 'receipt_created' | 'accepted'
  businessDays: number
  transactions: number
  expenses: number
  payments: number
  tombstones: number
} | null>(null)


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
    if (activeSection !== 'Internet Sync') return
    let active = true
    Promise.resolve().then(() => {
      if (active) setGoogleDriveLoading(true)
    })
    window.api.getGoogleDriveSyncStatus()
      .then((status) => {
        if (!active) return
        setGoogleDriveConnected(status.connected)
        setGoogleDriveError('')
      })
      .catch((error: unknown) => {
        if (active) setGoogleDriveError(error instanceof Error ? error.message : 'Could not read Google Drive connection status.')
      })
      .finally(() => { if (active) setGoogleDriveLoading(false) })
    window.api.getSyncDevices()
      .then((devices) => {
        if (!active) return
        setLanPeers(devices.map((device) => ({
          deviceId: device.deviceId,
          deviceName: device.deviceName,
          deviceStatus: device.deviceStatus,
          isLocalDevice: device.isLocalDevice,
          syncStatus: device.syncStatus,
          credentialStatus: device.credentialStatus
        })))
        setBootstrapPeerId((current) => current || devices.find((device) =>
          device.deviceStatus === 'active' && device.isLocalDevice === 0 &&
          device.credentialStatus === 'active'
        )?.deviceId || '')
      })
      .catch((error: unknown) => {
        if (active) setBootstrapError(error instanceof Error ? error.message : 'Could not load approved synchronization devices.')
      })
    return () => { active = false }
  }, [activeSection])

  useEffect(() => {
    if (activeSection !== 'Internet Sync' || !googleDriveConnected || !bootstrapPeerId) return
    let active = true
    let refreshing = false
    const refreshReviewPreview = async (): Promise<void> => {
      if (refreshing) return
      refreshing = true
      try {
        const preview = await window.api.getGoogleDriveBootstrapReviewPreview(bootstrapPeerId)
        if (!active) return
        if (!preview) {
          setBootstrapSummary(null)
          setBootstrapError('')
          return
        }
        setBootstrapSummary({
          snapshotId: preview.snapshotId,
          reviewStatus: preview.reviewStatus,
          stage: preview.reviewStatus === 'pending'
            ? 'Imported on this computer — administrator review required'
            : preview.reviewStatus === 'receipt_created'
              ? 'Imported on this computer — review receipt sent'
              : 'Initial data approved — synchronization ready',
          businessDays: preview.businessDays,
          transactions: preview.transactions,
          expenses: preview.expenses,
          payments: preview.payments,
          tombstones: preview.tombstones
        })
        setBootstrapError('')
      } catch (error) {
        if (active) setBootstrapError(error instanceof Error ? error.message : 'Could not load the imported bootstrap review summary.')
      } finally {
        refreshing = false
      }
    }
    void refreshReviewPreview()
    const refreshTimer = window.setInterval(() => { void refreshReviewPreview() }, 5000)
    return () => {
      active = false
      window.clearInterval(refreshTimer)
    }
  }, [activeSection, googleDriveConnected, bootstrapPeerId])

  useEffect(() => {
    if (activeSection !== 'LAN Network') return
    let active = true
    Promise.all([
      window.api.getLanListenerStatus(),
      window.api.getLanListenerSettings(),
      window.api.getSyncDevices(),
      window.api.getLanPeerEndpoints()
    ])
      .then(([status, settings, peers, endpoints]) => {
        if (!active) return
        setLanStatus(status)
        setLanInterfaceName(settings.interfaceName)
        setLanAddress(settings.address)
        setLanPort(String(settings.port))
        setLanPeers(peers)
        setLanPeerEndpoints(endpoints)
        setLanPeerDeviceId((current) => current || peers.find((peer) => peer.deviceStatus === 'active' && peer.isLocalDevice === 0 && peer.credentialStatus === 'active')?.deviceId || '')
        setLanError('')
      })
      .catch((error: unknown) => { if (active) setLanError(error instanceof Error ? error.message : 'Could not read LAN listener settings.') })
      .finally(() => { if (active) setLanLoading(false) })
    return () => { active = false }
  }, [activeSection])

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

  const handleChangePassword = async (): Promise<void> => {
    setPasswordMessage(''); setPasswordError('')
    if (newPassword.length < 6 || newPassword.length > 128) { setPasswordError('New password must be between 6 and 128 characters.'); return }
    if (newPassword !== confirmNewPassword) { setPasswordError('The new passwords do not match.'); return }
    setPasswordSaving(true)
    try { await window.api.changePassword({ currentPassword, newPassword }); setCurrentPassword(''); setNewPassword(''); setConfirmNewPassword(''); setPasswordMessage('Your password was changed successfully.') }
    catch (error) { setPasswordError(error instanceof Error ? error.message : 'Unable to change password.') }
    finally { setPasswordSaving(false) }
  }

  const handleRefreshGoogleDriveStatus = async (): Promise<void> => {
    setGoogleDriveLoading(true)
    setGoogleDriveError('')
    try {
      const status = await window.api.getGoogleDriveSyncStatus()
      setGoogleDriveConnected(status.connected)
      setGoogleDriveMessage('Google Drive connection status refreshed.')
    } catch (error) {
      setGoogleDriveError(error instanceof Error ? error.message : 'Could not refresh Google Drive connection status.')
    } finally {
      setGoogleDriveLoading(false)
    }
  }

  const handleConnectGoogleDrive = async (): Promise<void> => {
    setGoogleDriveBusy(true)
    setGoogleDriveError('')
    setGoogleDriveMessage('Complete Google sign-in and choose the shared synchronization folder in your browser.')
    try {
      await window.api.connectGoogleDriveSync()
      setGoogleDriveConnected(true)
      setGoogleDriveMessage('Google Drive account and folder connected. Use Sync now to exchange encrypted packages with approved, bootstrapped devices.')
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
      setGoogleDriveMessage('Google Drive account disconnected from this computer.')
    } catch (error) {
      setGoogleDriveError(error instanceof Error ? error.message : 'Could not disconnect Google Drive.')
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
      const failed = result.results.filter((item) => item.status === 'failed')
      const details = failed.map((item) => item.error).filter(Boolean).slice(0, 2)
      setGoogleDriveMessage(
        `Cloud sync checked ${result.peerCount} peer(s): ${result.uploadedCount} package(s) uploaded, ${result.acknowledgedCount} acknowledged, ${result.incomingProcessedCount} incoming change(s) processed, ${result.failedCount} issue(s).`
      )
      if (details.length) setGoogleDriveError(details.join(' '))
    } catch (error) {
      setGoogleDriveError(error instanceof Error ? error.message : 'Could not run Google Drive synchronization.')
    } finally {
      setGoogleDriveBusy(false)
    }
  }

  const handleBootstrapExport = async (): Promise<void> => {
    if (!bootstrapPeerId) return
    setBootstrapBusy(true)
    setBootstrapError('')
    setBootstrapMessage('')
    try {
      const result = await window.api.exportGoogleDriveBootstrap(bootstrapPeerId)
      setBootstrapSummary({
        snapshotId: result.snapshotId,
        stage: 'Encrypted snapshot uploaded from this computer',
        ...result.imported
      })
      setBootstrapMessage('Initial data package uploaded. On the receiving computer, choose this device and select Receive initial data.')
    } catch (error) {
      setBootstrapError(error instanceof Error ? error.message : 'Could not upload the initial data package.')
    } finally {
      setBootstrapBusy(false)
    }
  }

  const handleBootstrapImport = async (): Promise<void> => {
    if (!bootstrapPeerId) return
    setBootstrapBusy(true)
    setBootstrapError('')
    setBootstrapMessage('')
    try {
      const result = await window.api.importGoogleDriveBootstrap(bootstrapPeerId)
      if (!result) {
        setBootstrapSummary(null)
        setBootstrapMessage('No initial data package is waiting for this device yet.')
        return
      }
      setBootstrapSummary({
        snapshotId: result.snapshotId,
        reviewStatus: 'pending',
        stage: 'Imported on this computer — administrator review required',
        businessDays: result.businessDays,
        transactions: result.transactions,
        expenses: result.expenses,
        payments: result.payments,
        tombstones: result.tombstones
      })
      setBootstrapMessage('The initial data was imported into this empty computer. Normal synchronization remains paused until an administrator reviews and approves it.')
    } catch (error) {
      setBootstrapError(error instanceof Error ? error.message : 'Could not receive the initial data package.')
    } finally {
      setBootstrapBusy(false)
    }
  }

  const handleBootstrapAdvanceSource = async (): Promise<void> => {
    if (!bootstrapPeerId) return
    setBootstrapBusy(true)
    setBootstrapError('')
    setBootstrapMessage('')
    try {
      const result = await window.api.advanceGoogleDriveBootstrapSource(bootstrapPeerId)
      setBootstrapMessage('Source handshake: ' + result.status + '. ' +
        (result.completedSteps.length ? 'Completed: ' + result.completedSteps.join(', ') : 'No new handshake steps were available yet.'))
    } catch (error) {
      setBootstrapError(error instanceof Error ? error.message : 'Could not advance source bootstrap finalization.')
    } finally {
      setBootstrapBusy(false)
    }
  }

  const handleBootstrapAdvanceReceiver = async (): Promise<void> => {
    if (!bootstrapPeerId) return
    setBootstrapBusy(true)
    setBootstrapError('')
    setBootstrapMessage('')
    try {
      const result = await window.api.advanceGoogleDriveBootstrapReceiver(bootstrapPeerId)
      setBootstrapMessage('Receiver handshake: ' + result.status + '. ' +
        (result.completedSteps.length ? 'Completed: ' + result.completedSteps.join(', ') : 'No new handshake steps were available yet.'))
    } catch (error) {
      setBootstrapError(error instanceof Error ? error.message : 'Could not advance receiver bootstrap finalization.')
    } finally {
      setBootstrapBusy(false)
    }
  }

  const handleBootstrapConfirmReview = async (): Promise<void> => {
    if (!bootstrapPeerId || !bootstrapSummary || bootstrapSummary.reviewStatus !== 'pending') return
    const approved = window.confirm(
      'Review the imported records before continuing.\n\n' +
      'Business days: ' + bootstrapSummary.businessDays + '\n' +
      'Transactions: ' + bootstrapSummary.transactions + '\n' +
      'Expenses: ' + bootstrapSummary.expenses + '\n' +
      'Payments: ' + bootstrapSummary.payments + '\n' +
      'Tombstones: ' + bootstrapSummary.tombstones + '\n\n' +
      'Approve this imported snapshot and allow the secure finalization process to continue?'
    )
    if (!approved) return
    setBootstrapBusy(true)
    setBootstrapError('')
    setBootstrapMessage('')
    try {
      const result = await window.api.confirmGoogleDriveBootstrapReview(bootstrapPeerId, true)
      setBootstrapSummary((current) => current ? { ...current, reviewStatus: 'receipt_created', stage: 'Review approved — finalization in progress' } : current)
      setBootstrapMessage('Administrator review: ' + result.status + '. ' +
        (result.completedSteps.length ? 'Completed: ' + result.completedSteps.join(', ') : 'Waiting for the other computer to continue.'))
    } catch (error) {
      setBootstrapError(error instanceof Error ? error.message : 'Could not approve the imported bootstrap records.')
    } finally {
      setBootstrapBusy(false)
    }
  }

  const handleRefreshLanStatus = async (): Promise<void> => {
    setLanLoading(true)
    setLanError('')
    try {
      const [status, settings, peers, endpoints] = await Promise.all([
        window.api.getLanListenerStatus(),
        window.api.getLanListenerSettings(),
        window.api.getSyncDevices(),
        window.api.getLanPeerEndpoints()
      ])
      setLanStatus(status)
      setLanInterfaceName(settings.interfaceName)
      setLanAddress(settings.address)
      setLanPort(String(settings.port))
      setLanPeers(peers)
      setLanPeerEndpoints(endpoints)
      setLanPeerDeviceId((current) => current || peers.find((peer) => peer.deviceStatus === 'active' && peer.isLocalDevice === 0 && peer.credentialStatus === 'active')?.deviceId || '')
    } catch (error) { setLanError(error instanceof Error ? error.message : 'Could not refresh LAN listener settings.') }
    finally { setLanLoading(false) }
  }

  const handleSaveLanPeerEndpoint = async (): Promise<void> => {
    setLanPeerSaving(true)
    setLanError('')
    setLanMessage('')
    try {
      await window.api.saveLanPeerEndpoint({
        peerDeviceId: lanPeerDeviceId,
        address: lanPeerAddress.trim(),
        port: Number(lanPeerPort)
      })
      setLanPeerEndpoints(await window.api.getLanPeerEndpoints())
      setLanMessage('The trusted peer LAN endpoint was saved. No connection or listener was started.')
    } catch (error) {
      setLanError(error instanceof Error ? error.message : 'Could not save the peer LAN endpoint.')
    } finally {
      setLanPeerSaving(false)
    }
  }

  const handleRunLanDelivery = async (): Promise<void> => {
    setLanDeliveryBusy(true)
    setLanError('')
    setLanDeliveryMessage('')
    try {
      const result = await window.api.runLanDelivery({ maxChangesPerPeer: 5 })
      setLanDeliveryMessage(`LAN delivery finished: ${result.deliveredCount} change(s) acknowledged; ${result.failedCount} failed across ${result.peers.length} peer(s).`)
    } catch (error) {
      setLanError(error instanceof Error ? error.message : 'Could not run LAN delivery.')
    } finally {
      setLanDeliveryBusy(false)
    }
  }

  const handleStartLanListener = async (): Promise<void> => {
    setLanBusy(true); setLanError(''); setLanMessage('')
    try {
      const result = await window.api.startLanListener({ interfaceName: lanInterfaceName, address: lanAddress, port: Number(lanPort) })
      setLanStatus({ state: 'running', address: result.address, port: result.port })
      setLanMessage('The LAN listener is running. Its endpoint settings have been saved for the next launch.')
    } catch (error) {
      setLanError(error instanceof Error ? error.message : 'Could not start the LAN listener.')
      try { setLanStatus(await window.api.getLanListenerStatus()) } catch { /* Keep last known status. */ }
    } finally { setLanBusy(false) }
  }

  const handleStopLanListener = async (): Promise<void> => {
    setLanBusy(true); setLanError(''); setLanMessage('')
    try {
      await window.api.stopLanListener()
      setLanStatus({ state: 'stopped' }); setLanMessage('The LAN listener has stopped.')
    } catch (error) {
      setLanError(error instanceof Error ? error.message : 'Could not stop the LAN listener.')
      try { setLanStatus(await window.api.getLanListenerStatus()) } catch { /* Keep last known status. */ }
    } finally { setLanBusy(false) }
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
  <div className="documents-settings sync-settings-page">
    <div className="security-intro">
      <div className="security-icon"><Cloud size={28} /></div>
      <div>
        <h3>Internet Sync</h3>
        <p>Google Drive helps approved computers exchange encrypted changes. Your local database works independently of this connection.</p>
      </div>
    </div>
    <div className="sync-info-grid">
      <div className="sync-info-card">
        <div className="sync-info-icon"><Database size={19} /></div>
        <div>
          <span>LOCAL DATABASE</span>
          <strong>Saved on this computer</strong>
          <p>You can continue using the app without an internet connection.</p>
        </div>
      </div>
      <div className="sync-info-card">
        <div className="sync-info-icon"><Cloud size={19} /></div>
        <div>
          <span>GOOGLE DRIVE AUTHORIZATION</span>
          <strong>{googleDriveLoading ? 'Checking...' : googleDriveConnected ? 'Connected' : 'Not connected'}</strong>
          <p>This confirms account access only. It does not mean another computer has received your records.</p>
        </div>
      </div>
    </div>
    <div className="documents-setting-card">
      <h4>Connect this computer</h4>
      <p>Use the Google account that has access to the shared synchronization folder. Google will ask you to choose the folder.</p>
      <p>Only Google Drive file access is requested. Refresh credentials are stored using this computer&apos;s operating-system secure storage.</p>
      <div className="sync-readiness-note">
        <strong>Before records can move between computers</strong>
        <p>Both computers must be connected, paired and approved. The first-time data setup (initial bootstrap) must also be completed. After that, automatic sync checks run while the app is open.</p>
      </div>
      <div className="sync-actions">
        <button className="sync-action-button sync-action-quiet" type="button" onClick={() => void handleRefreshGoogleDriveStatus()} disabled={googleDriveLoading || googleDriveBusy}>
          {googleDriveLoading ? 'Checking...' : 'Refresh status'}
        </button>
        <button className="sync-action-button sync-action-secondary" type="button" onClick={() => void handleConnectGoogleDrive()} disabled={googleDriveBusy || googleDriveLoading}>
          {googleDriveBusy ? 'Waiting for Google...' : googleDriveConnected ? 'Reconnect / Change Folder' : 'Connect Google Drive'}
        </button>
        <button className="sync-action-button sync-action-danger" type="button" onClick={() => void handleDisconnectGoogleDrive()} disabled={googleDriveBusy || googleDriveLoading || !googleDriveConnected}>
          Disconnect
        </button>
        <button className="sync-action-button sync-action-primary" type="button" onClick={() => void handleRunGoogleDriveSync()} disabled={googleDriveBusy || googleDriveLoading || !googleDriveConnected}>
          {googleDriveBusy ? 'Syncing...' : 'Sync now'}
        </button>
      </div>
      {googleDriveMessage && <p className="user-success-message" role="status">{googleDriveMessage}</p>}
      {googleDriveError && <p className="database-error" role="alert">{googleDriveError}</p>}
    </div>
    <div className="documents-setting-card">
      <h4>Initial device setup</h4>
      <p>Use this only when adding a newly installed, empty computer. The first transfer copies the existing records from the source computer; it does not merge two databases.</p>
      <label htmlFor="bootstrap-peer-select">Approved computer</label>
      <select
        id="bootstrap-peer-select"
        value={bootstrapPeerId}
        onChange={(event) => setBootstrapPeerId(event.target.value)}
        disabled={bootstrapBusy || googleDriveBusy || !googleDriveConnected}
      >
        <option value="">Choose an approved computer</option>
        {lanPeers.filter((peer) => peer.deviceStatus === 'active' && peer.isLocalDevice === 0 && peer.credentialStatus === 'active').map((peer) => (
          <option key={peer.deviceId} value={peer.deviceId}>{peer.deviceName}</option>
        ))}
      </select>
      <div className="sync-readiness-note">
        <strong>Choose the correct direction</strong>
        <p>On the computer that already has the business records, use Send initial data. On the new empty computer, use Receive initial data. Never receive the empty computer&apos;s data on the source computer.</p>
      </div>
      <div className="sync-actions">
        <button className="sync-action-button sync-action-secondary" type="button" onClick={() => void handleBootstrapExport()} disabled={bootstrapBusy || !googleDriveConnected || !bootstrapPeerId}>
          Send initial data
        </button>
        <button className="sync-action-button sync-action-secondary" type="button" onClick={() => void handleBootstrapImport()} disabled={bootstrapBusy || !googleDriveConnected || !bootstrapPeerId}>
          Receive initial data
        </button>
        <button className="sync-action-button sync-action-quiet" type="button" onClick={() => void handleBootstrapAdvanceSource()} disabled={bootstrapBusy || !googleDriveConnected || !bootstrapPeerId}>
          Continue source setup
        </button>
        <button className="sync-action-button sync-action-quiet" type="button" onClick={() => void handleBootstrapAdvanceReceiver()} disabled={bootstrapBusy || !googleDriveConnected || !bootstrapPeerId}>
          Continue receiver setup
        </button>
        <button className="sync-action-button sync-action-primary" type="button" onClick={() => void handleBootstrapConfirmReview()} disabled={bootstrapBusy || !googleDriveConnected || !bootstrapPeerId || bootstrapSummary?.reviewStatus !== 'pending'}>
          Review and approve imported data
        </button>
      </div>
      {bootstrapSummary && (
        <div className="sync-readiness-note">
          <strong>{bootstrapSummary.stage}</strong>
          <p>Snapshot: {bootstrapSummary.snapshotId}</p>
          <p>Business days: {bootstrapSummary.businessDays} · Transactions: {bootstrapSummary.transactions} · Expenses: {bootstrapSummary.expenses} · Payments: {bootstrapSummary.payments} · Tombstones: {bootstrapSummary.tombstones}</p>
        </div>
      )}
      {bootstrapMessage && <p className="user-success-message" role="status">{bootstrapMessage}</p>}
      {bootstrapError && <p className="database-error" role="alert">{bootstrapError}</p>}
    </div>
  </div>
 ) : activeSection === 'LAN Network' ? (
  <div className="documents-settings">
    <div className="security-intro"><div className="security-icon"><Network size={28} /></div><div><h3>Local Network Listener</h3><p>Start or stop this computer&apos;s mutual-TLS LAN sync endpoint. Administrator access is required.</p></div></div>
    <div className="documents-setting-card">
      <div className="documents-setting-info"><span>Listener status</span><strong>{lanLoading ? 'Checking...' : lanStatus.state === 'running' ? 'Running' : lanStatus.state === 'stopped' ? 'Stopped' : lanStatus.state}</strong></div>
      {lanStatus.state === 'running' && <div className="documents-setting-info"><span>Bound endpoint</span><strong>{lanStatus.address}:{lanStatus.port}</strong></div>}
    </div>
    <div className="documents-setting-card">
      <h4>Endpoint selection</h4>
      <p>Enter the exact Windows network interface name and private IPv4 address assigned to it. The app rejects unassigned or non-private addresses.</p>
      <div className="profile-form-grid">
        <label>Network interface name<input value={lanInterfaceName} onChange={(event) => setLanInterfaceName(event.target.value)} maxLength={128} placeholder="e.g. Ethernet or Wi-Fi" disabled={lanBusy || lanStatus.state === 'running'} /></label>
        <label>Private IPv4 address<input value={lanAddress} onChange={(event) => setLanAddress(event.target.value)} maxLength={45} placeholder="e.g. 192.168.1.20" disabled={lanBusy || lanStatus.state === 'running'} /></label>
        <label>Port<input type="number" min={1024} max={65535} step={1} value={lanPort} onChange={(event) => setLanPort(event.target.value)} disabled={lanBusy || lanStatus.state === 'running'} /></label>
      </div>
      <p>Endpoint settings are saved only after the listener starts successfully. They are restored when this page opens, but the listener never starts automatically; an administrator must start it manually after each application launch. Network discovery remains disabled.</p>
    </div>
    <div className="documents-setting-card">
      <h4>Trusted peer endpoints</h4>
      <p>Save the private IPv4 address and port of another active, bootstrapped, TLS-approved computer. This only stores an explicit destination; it does not connect, scan the network, or start a listener.</p>
      <div className="profile-form-grid">
        <label>Paired peer computer
          <select value={lanPeerDeviceId} onChange={(event) => setLanPeerDeviceId(event.target.value)} disabled={lanPeerSaving || lanLoading}>
            <option value="">Select an active paired peer</option>
            {lanPeers.filter((peer) => peer.deviceStatus === 'active' && peer.isLocalDevice === 0 && peer.credentialStatus === 'active').map((peer) => (
              <option key={peer.deviceId} value={peer.deviceId}>{peer.deviceName}</option>
            ))}
          </select>
        </label>
        <label>Peer private IPv4 address<input value={lanPeerAddress} onChange={(event) => setLanPeerAddress(event.target.value)} maxLength={45} placeholder="e.g. 192.168.1.21" disabled={lanPeerSaving} /></label>
        <label>Peer port<input type="number" min={1024} max={65535} step={1} value={lanPeerPort} onChange={(event) => setLanPeerPort(event.target.value)} disabled={lanPeerSaving} /></label>
      </div>
      <button className="profile-save-button" type="button" onClick={() => void handleSaveLanPeerEndpoint()} disabled={lanPeerSaving || lanLoading || !lanPeerDeviceId || !lanPeerAddress.trim() || !lanPeerPort.trim()}>{lanPeerSaving ? 'Saving...' : 'Save Peer Endpoint'}</button>
      <div className="documents-setting-card">
        <h4>Saved trusted peers</h4>
        {lanPeerEndpoints.length === 0 ? <p>No eligible peer endpoints are saved.</p> : lanPeerEndpoints.map((endpoint) => (
          <div className="documents-setting-info" key={endpoint.peerDeviceId}>
            <span>{endpoint.deviceName}</span>
            <strong>{endpoint.address}:{endpoint.port}</strong>
          </div>
        ))}
      </div>
      <p>Sending is manual. Each run attempts up to five queued changes per saved peer; the receiving computer must have its LAN listener running. No background schedule or network discovery is used.</p>
      <button className="profile-save-button" type="button" onClick={() => void handleRunLanDelivery()} disabled={lanDeliveryBusy || lanLoading || lanPeerEndpoints.length === 0}>{lanDeliveryBusy ? 'Sending pending changes...' : 'Send Pending Changes Now'}</button>
      {lanDeliveryMessage && <p className="user-success-message" role="status">{lanDeliveryMessage}</p>}
    </div>
    <div className="documents-save-actions">
      <button className="profile-save-button" type="button" onClick={() => void handleRefreshLanStatus()} disabled={lanLoading || lanBusy}>Refresh Status</button>
      <button className="profile-save-button" type="button" onClick={() => void handleStartLanListener()} disabled={lanLoading || lanBusy || lanStatus.state !== 'stopped' || !lanInterfaceName.trim() || !lanAddress.trim() || !lanPort.trim()}>{lanBusy ? 'Working...' : 'Start LAN Listener'}</button>
      <button className="profile-save-button" type="button" onClick={() => void handleStopLanListener()} disabled={lanLoading || lanBusy || lanStatus.state !== 'running'}>Stop LAN Listener</button>
    </div>
    {lanError && <p className="database-error" role="alert">{lanError}</p>}
    {lanMessage && <p className="user-success-message" role="status">{lanMessage}</p>}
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