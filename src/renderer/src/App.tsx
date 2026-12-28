import { useEffect, useState } from 'react'
import IncomeManagement from './IncomeManagement'
import UnpaidBills from './UnpaidBills'
import ExpenseManagement from './ExpenseManagement'
import MonthlyAccounting from './MonthlyAccounting'
import DailyAccounting from './DailyAccounting'
import Reports from './Reports'
import YearManagement from './YearManagement'
import ExcelImportExport from './ExcelImportExport'
import SettingsPage from './Settings'
import UserManagement from './UserManagement'
import OrdersPage from './Orders'
import OrderAcceptanceNotifications from './OrderAcceptanceNotifications'
import {
  LayoutDashboard,
  CalendarDays,
  Calendar,
  BookOpen,
  TrendingUp,
  Wallet,
  ContactRound,
  FileText,
  FileSpreadsheet,
  Users,
  Database,
  Settings,
  Bell,
  Search,
  Clapperboard,
  Cloud,
  Plus,
  ArrowUpRight,
  ArrowDownRight,
  Clock,
  Menu,
  X,
  MonitorPlay,
  ShoppingBag,
  RefreshCw
} from 'lucide-react'


type AppTheme = 'dark' | 'royal' | 'midnight' | 'forest' | 'ocean'


const canAccessPage = (page: string, role: 'admin' | 'manager' | 'cashier'): boolean => {
  if (role === 'admin') return true
  if (role === 'manager') return !['User Management', 'Backup & Restore', 'Settings', 'Internet Sync'].includes(page)
  return ['Dashboard', 'Income Management', 'Expense Management', 'Unpaid Bills', 'Orders'].includes(page)
}

const navigation = [
  {
    title: 'MAIN MENU',
    items: [
      { name: 'Dashboard', icon: LayoutDashboard },
      { name: 'Year Management', icon: CalendarDays },
      { name: 'Monthly Accounting', icon: Calendar },
      { name: 'Daily Accounting', icon: BookOpen },
      { name: 'Orders', icon: ShoppingBag }
    ]
  },
  {
    title: 'FINANCIAL MANAGEMENT',
    items: [
      { name: 'Income Management', icon: TrendingUp },
      { name: 'Expense Management', icon: Wallet },
      { name: 'Unpaid Bills', icon: ContactRound }
    ]
  },
  {
    title: 'REPORTS & TOOLS',
    items: [
      { name: 'Reports', icon: FileText },
      { name: 'Excel Import / Export', icon: FileSpreadsheet },
      { name: 'User Management', icon: Users },
      { name: 'Backup & Restore', icon: Database },
      { name: 'Settings', icon: Settings }
    ]
  },
  {
    title: 'CONNECTIVITY',
    items: [
      { name: 'Internet Sync', icon: Cloud }
    ]
  }
]

interface RecentActivity {
  id: string
  type: 'income' | 'expense'
  title: string
  amount: number
  year: number
  month: number
  day: number
  entryOrder?: number
}

interface DashboardStats {
  totalIncome: number
  totalExpenses: number
  netIncome: number
  transactionCount?: number
  chartData?: {
    ethiopianYear: number
    ethiopianMonth: number
    ethiopianDay: number
    income: number
    expenses: number
  }[]
}

interface EthiopianDate {
  year: number
  month: number
  day: number
}

const ethiopianMonths = [
  'Meskerem',
  'Tikimt',
  'Hidar',
  'Tahsas',
  'Tir',
  'Yekatit',
  'Megabit',
  'Miyazya',
  'Ginbot',
  'Sene',
  'Hamle',
  'Nehase',
  'Pagume'
]

function getTodayEthiopianDate(): EthiopianDate {
  const parts = new Intl.DateTimeFormat('en-u-ca-ethiopic-nu-latn', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    timeZone: 'Africa/Addis_Ababa'
  }).formatToParts(new Date())

  const getPart = (type: string): number => {
    return Number(parts.find((part) => part.type === type)?.value)
  }

  return {
    year: getPart('year'),
    month: getPart('month'),
    day: getPart('day')
  }
}

const emptyStats: DashboardStats = {
  totalIncome: 0,
  totalExpenses: 0,
  netIncome: 0
}

function formatMoney(value: number): string {
  return value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })
}

interface AppProps {
  session: { id: number; username: string; role: 'admin' | 'manager' | 'cashier' }
  onLogout: () => void
  locked: boolean
  onSessionUpdate: (session: { id: number; username: string; role: 'admin' | 'manager' | 'cashier' }) => void
}

function App({ session, onLogout, locked, onSessionUpdate }: AppProps): React.JSX.Element {
  const [activePage, setActivePage] = useState(session.role === 'cashier' ? 'Income Management' : 'Dashboard')
  const [settingsSection, setSettingsSection] = useState<string | undefined>('General Settings')
  const [startupPageLoaded, setStartupPageLoaded] = useState(false)

  const [theme, setTheme] = useState<AppTheme>(() => {
    const savedTheme = localStorage.getItem('brotherhood-theme')

    if (
      savedTheme === 'dark' ||
      savedTheme === 'royal' ||
      savedTheme === 'midnight' ||
      savedTheme === 'forest' ||
      savedTheme === 'ocean'
    ) {
      return savedTheme
    }

    return 'dark'
  })

  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')

  const [businessLogo, setBusinessLogo] = useState('')

useEffect(() => {
  const loadBusinessLogo = async (): Promise<void> => {
    try {
      const logo = await window.api.getBusinessLogo()
      setBusinessLogo(logo)
    } catch (error) {
      console.error('Failed to load business logo:', error)
    }
  }

  void loadBusinessLogo()
}, [])

  useEffect(() => {
  localStorage.setItem('brotherhood-theme', theme)
  document.documentElement.setAttribute('data-theme', theme)
}, [theme])

  const [stats, setStats] = useState<DashboardStats>(emptyStats)

  const [dateFrom, setDateFrom] = useState<EthiopianDate>(getTodayEthiopianDate())

  const [dateTo, setDateTo] = useState<EthiopianDate>(getTodayEthiopianDate())

  const [transactionCount, setTransactionCount] = useState(0)
  const [loadingStats, setLoadingStats] = useState(true)
  const [recentActivity, setRecentActivity] = useState<RecentActivity[]>([])

  const [refreshKey, setRefreshKey] = useState(0)
  const [manualRefreshKey, setManualRefreshKey] = useState(0)
  const [appRefreshing, setAppRefreshing] = useState(false)

  const [databaseError, setDatabaseError] = useState('')

  useEffect(() => {
  const loadStartupPage = async (): Promise<void> => {
    try {
      const settings = await window.api.getGeneralSettings()

      const allowedPages = [
        'Dashboard',
        'Year Management',
        'Income Management',
        'Expense Management',
        'Monthly Accounting',
        'Daily Accounting',
        'Reports'
      ]

      if (
        typeof settings.startup_page === 'string' &&
        allowedPages.includes(settings.startup_page) &&
        canAccessPage(settings.startup_page, session.role)
      ) {
        setActivePage(settings.startup_page)
      }
    } catch (error) {
      console.error('Failed to load startup page:', error)
    } finally {
      setStartupPageLoaded(true)
    }
  }

  void loadStartupPage()
}, [])

  useEffect(() => {
    let mounted = true

    async function loadDashboardData(): Promise<void> {
      setLoadingStats(true)

      try {
        const [rawStats, rawRecentActivity] = await Promise.all([
          window.api.getDashboardStats({
            from: dateFrom,
            to: dateTo
          }),
          window.api.getRecentActivity()
        ])

        const result = rawStats as DashboardStats
        const recentItems = Array.isArray(rawRecentActivity)
          ? (rawRecentActivity as RecentActivity[])
          : []

        if (mounted) {
          setRecentActivity(recentItems)
        }

        if (
          typeof result.totalIncome !== 'number' ||
          typeof result.totalExpenses !== 'number' ||
          typeof result.netIncome !== 'number'
        ) {
          throw new Error('Invalid dashboard statistics received')
        }

        if (mounted) {
          setStats(result)
          setTransactionCount(Number(result.transactionCount) || 0)
          setDatabaseError('')
        }
      } catch (error) {
        console.error('Dashboard loading error:', error)

        if (mounted) {
          setDatabaseError(error instanceof Error ? error.message : 'Unable to load dashboard data')
        }
      } finally {
        if (mounted) {
          setLoadingStats(false)
        }
      }
    }

    void loadDashboardData()

    return () => {
      mounted = false
    }
  }, [refreshKey, dateFrom, dateTo])


  const handleAppRefresh = async (): Promise<void> => {
    if (appRefreshing) return
    setAppRefreshing(true)
    try {
      // An administrator can request an immediate cloud cycle as well as
      // refreshing every mounted page. Other roles refresh their local views.
      if (session.role === 'admin') {
        const syncStatus = await window.api.getGoogleDriveSyncStatus()
        if (syncStatus.accountConnected && syncStatus.automaticWorkspaceConfigured) {
          await window.api.runGoogleDriveSync()
        }
      }
    } catch (error) {
      console.warn('Manual refresh could not complete a cloud sync cycle:', error)
    } finally {
      setRefreshKey((previous) => previous + 1)
      setManualRefreshKey((previous) => previous + 1)
      setAppRefreshing(false)
    }
  }

  const weeklyChartData = (() => {
  const getDateNumber = (date: EthiopianDate): number => {
    const daysBeforeYear =
      365 * (date.year - 1) + Math.floor(date.year / 4)

    return (
      daysBeforeYear +
      (date.month - 1) * 30 +
      date.day -
      1
    )
  }

  const startDate = getDateNumber(dateFrom)
  const endDate = getDateNumber(dateTo)

  if (endDate < startDate) {
    return []
  }

  const totalDays = endDate - startDate + 1
  const weekCount = Math.ceil(totalDays / 7)

  const groups = Array.from({ length: weekCount }, (_, index) => ({
    label: `Week ${index + 1}`,
    income: 0,
    expenses: 0
  }))

  ;(stats.chartData || []).forEach((day) => {
    const dayNumber = getDateNumber({
      year: day.ethiopianYear,
      month: day.ethiopianMonth,
      day: day.ethiopianDay
    })

    const weekIndex = Math.floor((dayNumber - startDate) / 7)

    if (weekIndex >= 0 && weekIndex < groups.length) {
      groups[weekIndex].income += day.income
      groups[weekIndex].expenses += day.expenses
    }
  })

  return groups
})()

const chartMaxValue = Math.max(
  ...weeklyChartData.flatMap((week) => [
    week.income,
    week.expenses
  ]),
  1000
)

const chartAxisMax = Math.ceil(chartMaxValue / 1000) * 1000

  const isDashboard = activePage === 'Dashboard'

  if (!startupPageLoaded) {
  return (
    <div className="app-shell">
      <div className="page-content">
        Loading Brother Hood...
      </div>
    </div>
  )
}

  return (
    <div className="app-shell">
      <aside className={`sidebar ${sidebarOpen ? 'sidebar-open' : ''}`}>
        <div className="brand">
          <div className="brand-icon">
  {businessLogo ? (
    <img
      src={businessLogo}
      alt="Business Logo"
      className="sidebar-business-logo"
    />
  ) : (
    <Clapperboard size={25} />
  )}
</div>
          <div className="brand-text">
            <h2>BROTHERHOOD</h2>
            <span>Tech Solution</span>
          </div>
          <button
            className="mobile-close"
            onClick={() => setSidebarOpen(false)}
            aria-label="Close menu"
          >
            <X size={20} />
          </button>
        </div>

        <div className="sidebar-divider" />

        <div className="navigation">
          {navigation.map((group) => ({ ...group, items: group.items.filter((item) => canAccessPage(item.name, session.role)) })).filter((group) => group.items.length > 0).map((group) => (
            <div className="nav-group" key={group.title}>
              <p className="nav-heading">{group.title}</p>

              {group.items.map((item) => {
                const Icon = item.icon
                const active =
                  activePage === item.name && item.name !== 'Settings' ||
                  item.name === 'Settings' && activePage === 'Settings' && !['Backup & Storage', 'Internet Sync'].includes(settingsSection || '') ||
                  item.name === 'Backup & Restore' && activePage === 'Settings' && settingsSection === 'Backup & Storage' ||
                  item.name === 'Internet Sync' && activePage === 'Settings' && settingsSection === 'Internet Sync'

                return (
                  <button
                    key={item.name}
                    type="button"
                    aria-current={active ? 'page' : undefined}
                    className={`nav-item ${active ? 'active' : ''}`}
                    onClick={() => {
                      if (item.name === 'Backup & Restore') {
                        setSettingsSection('Backup & Storage')
                        setActivePage('Settings')
                      } else if (item.name === 'Internet Sync') {
                        setSettingsSection('Internet Sync')
                        setActivePage('Settings')
                      } else if (item.name === 'Settings') {
                        setSettingsSection('General Settings')
                        setActivePage('Settings')
                      } else if (item.name === 'User Management') {
                        setSettingsSection(undefined)
                        setActivePage('User Management')
                      } else {
                        setSettingsSection(undefined)
                        setActivePage(item.name)
                      }
                      setSidebarOpen(false)
                    }}
                  >
                    <Icon size={19} strokeWidth={1.8} />
                    <span>{item.name}</span>
                  </button>
                )
              })}
            </div>
          ))}
        </div>

        <div className="sidebar-footer">
          <div className="local-database-indicator">
            <Database size={15} />
            <span>Local database</span>
          </div>
          <p>Business records stay on this computer.</p>
          <p className="version">Works offline · Internet Sync is optional</p>
        </div>
      </aside>

      {sidebarOpen && (
        <button
          className="sidebar-overlay"
          onClick={() => setSidebarOpen(false)}
          aria-label="Close sidebar"
        />
      )}

      <main className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <button
              className="menu-button"
              onClick={() => setSidebarOpen(true)}
              aria-label="Open menu"
            >
              <Menu size={22} />
            </button>
            <div>
              <p className="breadcrumb">BROTHER HOOD / MANAGEMENT</p>
              <h1>{activePage}</h1>
            </div>
          </div>

          <div className="topbar-actions">
            <div
              className="local-data-label"
              title="Business records are stored in this computer's local database. Internet Sync is separate."
            >
              <Database size={14} />
              <span>LOCAL DATA</span>
            </div>

            <button className="icon-button" aria-label="Search" title="Search pages" onClick={() => { setSearchQuery(''); setSearchOpen(true) }}>
              <Search size={19} />
            </button>

            <button
              className={`icon-button app-refresh-button ${appRefreshing ? 'is-refreshing' : ''}`}
              type="button"
              aria-label="Refresh data and synchronize"
              title={appRefreshing ? 'Refreshing data and synchronizing…' : 'Refresh data and synchronize'}
              onClick={() => void handleAppRefresh()}
              disabled={appRefreshing}
            >
              <RefreshCw size={18} />
            </button>

            <button
              className="icon-button"
              aria-label="Notifications"
              title="Business alerts"
              onClick={() => {
                if (session.role === 'admin') {
                  setSettingsSection('Notifications')
                  setActivePage('Settings')
                } else {
                  setSettingsSection(undefined)
                  setActivePage('Unpaid Bills')
                }
              }}
            >
              <Bell size={19} />
            </button>

            <button className="profile profile-logout" onClick={onLogout} title="Sign out" aria-label="Sign out">
              <div className="profile-avatar">{session.username.slice(0, 2).toUpperCase()}</div>
              <div className="profile-info">
                <strong>{session.username}</strong>
                <span>{session.role.charAt(0).toUpperCase() + session.role.slice(1)}</span>
              </div>
              <span className="profile-signout">Sign out</span>
            </button>
          </div>
        </header>

        {searchOpen && (
          <div className="dashboard-search-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setSearchOpen(false) }}>
            <section className="dashboard-search-dialog" role="dialog" aria-modal="true" aria-label="Search pages">
              <div className="dashboard-search-input-wrap">
                <Search size={18} />
                <input
                  autoFocus
                  type="search"
                  placeholder="Search pages..."
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  onKeyDown={(event) => { if (event.key === 'Escape') setSearchOpen(false) }}
                />
                <button type="button" onClick={() => setSearchOpen(false)} aria-label="Close search">Esc</button>
              </div>
              <div className="dashboard-search-results">
                {navigation.flatMap((group) => group.items).filter((item) => canAccessPage(item.name, session.role) && item.name.toLowerCase().includes(searchQuery.trim().toLowerCase())).map((item) => (
                  <button key={item.name} type="button" onClick={() => {
                    setSettingsSection(item.name === 'Backup & Restore' ? 'Backup & Storage' : item.name === 'Internet Sync' ? 'Internet Sync' : item.name === 'Settings' ? 'General Settings' : undefined)
                    setActivePage(item.name === 'Backup & Restore' || item.name === 'Internet Sync' ? 'Settings' : item.name)
                    setSearchOpen(false)
                  }}>
                    <span>{item.name}</span>
                    <span>Open</span>
                  </button>
                ))}
                {navigation.flatMap((group) => group.items).filter((item) => canAccessPage(item.name, session.role) && item.name.toLowerCase().includes(searchQuery.trim().toLowerCase())).length === 0 && <p>No matching pages found.</p>}
              </div>
            </section>
          </div>
        )}

        {session.role !== 'cashier' && <OrderAcceptanceNotifications locked={locked} />}
        <div className="page-content" key={manualRefreshKey}>
          {databaseError && <div className="database-error">Database error: {databaseError}</div>}
          {activePage === 'Orders' ? (
            <OrdersPage locked={locked} role={session.role} />
          ) : activePage === 'Year Management' ? (
            <YearManagement />
          ) : activePage === 'Daily Accounting' ? (
            <DailyAccounting onSaved={() => setRefreshKey((previous) => previous + 1)} />
          ) : activePage === 'Monthly Accounting' ? (
            <MonthlyAccounting />
          ) : activePage === 'Income Management' ? (
            <IncomeManagement onSaved={() => setRefreshKey((previous) => previous + 1)} canDelete={session.role !== 'cashier'} />
          ) : activePage === 'Expense Management' ? (
            <ExpenseManagement onSaved={() => setRefreshKey((previous) => previous + 1)} canDelete={session.role !== 'cashier'} />
          ) : activePage === 'Unpaid Bills' ? (
            <UnpaidBills />
          ) : activePage === 'Reports' ? (
            <Reports />
          ) : activePage === 'Excel Import / Export' ? (
            <ExcelImportExport
              onImported={() => setRefreshKey((previous) => previous + 1)}
            />
          ) : activePage === 'User Management' ? (
            <UserManagement />
          ) : activePage === 'Settings' ? (
            <SettingsPage
              locked={locked}
              session={session}
              onSessionUpdate={onSessionUpdate}
              theme={theme}
              onThemeChange={setTheme}
              initialSection={settingsSection}
              onSectionChange={setSettingsSection}
            />
          ) : isDashboard ? (
            <>
              <section className="welcome-section">
                <div>
                  <p className="welcome-label">WELCOME BACK</p>
                  <h2>Business Overview</h2>
                  <p className="welcome-description">
                    Manage your movie center operations from one place.
                  </p>
                </div>

                <button
                  className="primary-button"
                  onClick={() => setActivePage('Income Management')}
                >
                  <Plus size={18} />
                  New Transaction
                </button>
              </section>

              <section className="overview-toolbar">
                <div className="dashboard-date-filter">
                  <div className="dashboard-date-field">
                    <label>From Date</label>
                    <div className="dashboard-date-controls">
                      <input
                        type="number"
                        min="1"
                        max={dateFrom.month === 13 ? 6 : 30}
                        value={dateFrom.day}
                        onChange={(e) =>
                          setDateFrom((previous) => ({
                            ...previous,
                            day: Number(e.target.value)
                          }))
                        }
                      />

                      <select
                        value={dateFrom.month}
                        onChange={(e) =>
                          setDateFrom((previous) => ({
                            ...previous,
                            month: Number(e.target.value),
                            day: 1
                          }))
                        }
                      >
                        {ethiopianMonths.map((month, index) => (
                          <option key={month} value={index + 1}>
                            {index + 1} - {month}
                          </option>
                        ))}
                      </select>

                      <input
                        type="number"
                        min="1"
                        value={dateFrom.year}
                        onChange={(e) =>
                          setDateFrom((previous) => ({
                            ...previous,
                            year: Number(e.target.value)
                          }))
                        }
                      />
                    </div>
                  </div>

                  <div className="dashboard-date-field">
                    <label>To Date</label>
                    <div className="dashboard-date-controls">
                      <input
                        type="number"
                        min="1"
                        max={dateTo.month === 13 ? 6 : 30}
                        value={dateTo.day}
                        onChange={(e) =>
                          setDateTo((previous) => ({
                            ...previous,
                            day: Number(e.target.value)
                          }))
                        }
                      />

                      <select
                        value={dateTo.month}
                        onChange={(e) =>
                          setDateTo((previous) => ({
                            ...previous,
                            month: Number(e.target.value),
                            day: 1
                          }))
                        }
                      >
                        {ethiopianMonths.map((month, index) => (
                          <option key={month} value={index + 1}>
                            {index + 1} - {month}
                          </option>
                        ))}
                      </select>

                      <input
                        type="number"
                        min="1"
                        value={dateTo.year}
                        onChange={(e) =>
                          setDateTo((previous) => ({
                            ...previous,
                            year: Number(e.target.value)
                          }))
                        }
                      />
                    </div>
                  </div>

                  <button
                    className="dashboard-today-button"
                    onClick={() => {
                      const today = getTodayEthiopianDate()
                      setDateFrom(today)
                      setDateTo(today)
                    }}
                  >
                    Today
                  </button>
                </div>

                <div className="currency-label">Currency: ETB (Br)</div>
              </section>

              <section className="stats-grid">
                <div className="stat-card">
                  <div className="stat-top">
                    <div className="stat-icon income-icon">
                      <TrendingUp size={21} />
                    </div>
                    <span className="stat-tag">INCOME</span>
                  </div>
                  <p className="stat-title">Total Income</p>
                  <h3>{loadingStats ? 'Loading...' : `Br ${formatMoney(stats.totalIncome)}`}</h3>
                  <p className="stat-footnote">
                    <ArrowUpRight size={14} />
                    <span>Awaiting transactions</span>
                  </p>
                </div>

                <div className="stat-card">
                  <div className="stat-top">
                    <div className="stat-icon expense-icon">
                      <Wallet size={21} />
                    </div>
                    <span className="stat-tag">EXPENSES</span>
                  </div>
                  <p className="stat-title">Total Expenses</p>
                  <h3>{loadingStats ? 'Loading...' : `Br ${formatMoney(stats.totalExpenses)}`}</h3>
                  <p className="stat-footnote neutral">
                    <Clock size={14} />
                    <span>No expenses recorded</span>
                  </p>
                </div>

                <div className="stat-card">
                  <div className="stat-top">
                    <div className="stat-icon profit-icon">
                      <TrendingUp size={21} />
                    </div>
                    <span className="stat-tag">PROFIT / LOSS</span>
                  </div>
                  <p className="stat-title">Net Profit</p>
                  <h3>{loadingStats ? 'Loading...' : `Br ${formatMoney(stats.netIncome)}`}</h3>
                  <p className="stat-footnote neutral">
                    <ArrowUpRight size={14} />
                    <span>Calculated from transactions</span>
                  </p>
                </div>

                <div className="stat-card">
                  <div className="stat-top">
                    <div className="stat-icon transaction-icon">
                      <FileText size={21} />
                    </div>
                    <span className="stat-tag">ACTIVITY</span>
                  </div>
                  <p className="stat-title">Transactions</p>
                  <h3>{loadingStats ? 'Loading...' : transactionCount.toLocaleString('en-US')}</h3>
                  <p className="stat-footnote neutral">
                    <ArrowDownRight size={14} />
                    <span>Total recorded entries</span>
                  </p>
                </div>
              </section>

              <section className="dashboard-grid">
                <div className="panel chart-panel">
                  <div className="panel-heading">
                    <div>
                      <h3>Financial Performance</h3>
                      <p>Income and expenses overview</p>
                    </div>
                    <div className="period-button" aria-label="Selected chart period">
  {dateFrom.year === dateTo.year && dateFrom.month === dateTo.month
    ? `${ethiopianMonths[dateFrom.month - 1]} ${dateFrom.year}`
    : 'Selected Period'}
</div>
                  </div>

                  <div className="chart-placeholder">
                    <div className="chart-y-axis">
  {[4, 3, 2, 1, 0].map((level) => (
    <span key={level}>
      Br {formatMoney((chartAxisMax / 4) * level)}
    </span>
  ))}
</div>
                    <div className="chart-area">
                      {weeklyChartData.every(
  (week) => week.income === 0 && week.expenses === 0
) && (
  <div className="chart-message">
    <TrendingUp size={24} />
    <span>No financial activity for this period.</span>
    <small>Record income or expenses to see your chart.</small>
  </div>
)}

  {weeklyChartData.map((week) => {

  return (
    <div className="chart-column" key={week.label}>
      <div className="chart-bars">
        <div
          className="chart-bar income"
          style={{
            height: `${(week.income / chartAxisMax) * 100}%`
          }}
          title={`Income: Br ${formatMoney(week.income)}`}
        />
        <div
          className="chart-bar expense"
          style={{
            height: `${(week.expenses / chartAxisMax) * 100}%`
          }}
          title={`Expenses: Br ${formatMoney(week.expenses)}`}
        />
      </div>
      <span>{week.label}</span>
    </div>
  )
})}

                    </div>
                  </div>

                  <div className="chart-legend">
                    <span>
                      <i className="legend-income" /> Income
                    </span>
                    <span>
                      <i className="legend-expense" /> Expenses
                    </span>
                  </div>
                </div>

                <div className="panel activity-panel">
                  <div className="panel-heading">
                    <div>
                      <h3>Recent Activity</h3>
                      <p>Latest business transactions</p>
                    </div>

                  </div>

                  {recentActivity.length === 0 ? (
  <div className="empty-activity">
    <div className="empty-icon">
      <FileText size={27} />
    </div>
    <strong>No transactions yet</strong>
    <p>Your recent activities will appear here.</p>
  </div>
) : (
  <div className="activity-list">
    {recentActivity.map((item) => (
      <div className="activity-item" key={item.id}>
        <div className={`activity-icon ${item.type}`}>
          {item.type === 'income' ? (
            <ArrowUpRight size={18} />
          ) : (
            <ArrowDownRight size={18} />
          )}
        </div>

        <div className="activity-details">
          <strong>{item.title}</strong>
          <span>
            {item.day}/{item.month}/{item.year}
          </span>
        </div>

        <strong className={`activity-amount ${item.type}`}>
          {item.type === 'income' ? '+' : '-'}
          {item.amount.toLocaleString()} Br
        </strong>
      </div>
    ))}
  </div>
)}

                  <button
  className="text-button"
  onClick={() => setActivePage('Daily Accounting')}
>
  View All Transactions
</button>
                </div>
              </section>

              <section className="bottom-grid">
                <div className="panel quick-panel">
                  <div className="panel-heading">
                    <div>
                      <h3>Quick Actions</h3>
                      <p>Frequently used operations</p>
                    </div>
                  </div>

                  <div className="quick-actions">
                    <button onClick={() => setActivePage('Daily Accounting')}>
                      <div className="quick-icon gold">
                        <Plus size={19} />
                      </div>
                      <span>
                        <strong>Add Daily Record</strong>
                        <small>Record today&apos;s activity</small>
                      </span>
                    </button>

                    <button onClick={() => setActivePage('Income Management')}>
                      <div className="quick-icon green">
                        <TrendingUp size={19} />
                      </div>
                      <span>
                        <strong>Record Income</strong>
                        <small>Add a new income entry</small>
                      </span>
                    </button>

                    <button onClick={() => setActivePage('Expense Management')}>
                      <div className="quick-icon red">
                        <Wallet size={19} />
                      </div>
                      <span>
                        <strong>Record Expense</strong>
                        <small>Add a new expense entry</small>
                      </span>
                    </button>

                    <button onClick={() => setActivePage('Reports')}>
                      <div className="quick-icon blue">
                        <FileText size={19} />
                      </div>
                      <span>
                        <strong>View Reports</strong>
                        <small>Review business performance</small>
                      </span>
                    </button>
                  </div>
                </div>

                <div className="panel system-panel">
                  <div className="panel-heading">
                    <div>
                      <h3>System Information</h3>
                      <p>Application status</p>
                    </div>
                  </div>

                  <div className="system-row">
                    <span>Application</span>
                    <strong>Brother Hood</strong>
                  </div>
                  <div className="system-row">
                    <span>Storage</span>
                    <strong>Local Database</strong>
                  </div>
                  <div className="system-row">
                    <span>Calendar</span>
                    <strong>Ethiopian</strong>
                  </div>
                  <div className="system-row">
                    <span>Currency</span>
                    <strong>ETB (Br)</strong>
                  </div>
                  <div className="system-row">
                    <span>Storage mode</span>
                    <strong className="local-status">
                      <i className="status-dot" /> Local-first · offline capable
                    </strong>
                  </div>
                </div>
              </section>
            </>
          ) : (
            <section className="panel coming-soon">
              <div className="coming-icon">
                <MonitorPlay size={36} />
              </div>
              <h2>{activePage}</h2>
              <p>
                This module is part of the Brother Hood management system. Its functionality will be
                developed in the next stages.
              </p>
              <span className="coming-label">FOUNDATION VERSION</span>
              <button className="primary-button" onClick={() => setActivePage('Dashboard')}>
                Return to Dashboard
              </button>
            </section>
          )}

          <footer className="app-footer">
            <span>© 2026 BrotherHood Tech Solution</span>
            <span>Built for reliable local business management</span>
          </footer>
        </div>
      </main>
    </div>
  )
}

export default App
