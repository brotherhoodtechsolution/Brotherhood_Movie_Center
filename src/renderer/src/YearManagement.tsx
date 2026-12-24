import React, { useEffect, useMemo, useState } from 'react'
import { CalendarDays, RefreshCw, Printer, TrendingUp, Wallet, Receipt } from 'lucide-react'

interface YearRecord {
  year: number
  month: number
  day: number
  price?: number
  cost?: number
}

interface YearReport {
  year: number
  totalIncome: number
  totalCollected: number
  outstandingBalance: number
  incomeCount: number
  totalExpenses: number
  expenseCount: number
  netIncome: number
  transactionCount: number
  monthlySummary: Array<{
    month: number
    totalIncome: number
    totalCollected: number
    outstandingBalance: number
    totalExpenses: number
    incomeCount: number
    expenseCount: number
  }>
}

const months = [
  'Meskerem', 'Tikimt', 'Hidar', 'Tahsas', 'Tir', 'Yekatit', 'Megabit',
  'Miyazya', 'Ginbot', 'Sene', 'Hamle', 'Nehase', 'Pagume'
]

function currentEthiopianYear(): number {
  const parts = new Intl.DateTimeFormat('en-u-ca-ethiopic-nu-latn', {
    year: 'numeric',
    timeZone: 'Africa/Addis_Ababa'
  }).formatToParts(new Date())
  return Number(parts.find((part) => part.type === 'year')?.value)
}

function money(value: number): string {
  return `Br ${Number(value || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`
}

export default function YearManagement(): React.JSX.Element {
  const [years, setYears] = useState<number[]>([])
  const [selectedYear, setSelectedYear] = useState(currentEthiopianYear)
  const [report, setReport] = useState<YearReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [businessName, setBusinessName] = useState('Brotherhood Movie Center')
  const [businessLogo, setBusinessLogo] = useState('')

  useEffect(() => {
    let active = true
    async function loadAvailableYears(): Promise<void> {
      setLoading(true)
      setError('')
      try {
        const [incomeResult, expenseResult, profile, logoResult] = await Promise.all([
          window.api.getTransactions(),
          window.api.getExpenses(),
          window.api.getBusinessProfile(),
          window.api.getBusinessLogo()
        ])
        if (profile?.businessName?.trim()) setBusinessName(profile.businessName.trim())
        if (typeof logoResult === 'string') setBusinessLogo(logoResult)
        const income = Array.isArray(incomeResult) ? incomeResult as YearRecord[] : []
        const expenses = Array.isArray(expenseResult) ? expenseResult as YearRecord[] : []
        const availableYears = Array.from(new Set([
          currentEthiopianYear(),
          ...income.map((item) => Number(item.year)),
          ...expenses.map((item) => Number(item.year))
        ].filter((year) => Number.isInteger(year) && year > 0))).sort((a, b) => b - a)
        if (active) {
          setYears(availableYears)
          if (!availableYears.includes(selectedYear)) setSelectedYear(availableYears[0] ?? currentEthiopianYear())
        }
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Unable to load available business years.')
      } finally {
        if (active) setLoading(false)
      }
    }
    void loadAvailableYears()
    return () => { active = false }
  }, [])

  useEffect(() => {
    let active = true
    async function loadReport(): Promise<void> {
      setLoading(true)
      setError('')
      try {
        const result = await window.api.getYearlyReport(selectedYear) as YearReport
        if (active) setReport(result)
      } catch (err) {
        if (active) {
          setReport(null)
          setError(err instanceof Error ? err.message : 'Unable to load the selected year.')
        }
      } finally {
        if (active) setLoading(false)
      }
    }
    void loadReport()
    return () => { active = false }
  }, [selectedYear])

  const monthsWithActivity = useMemo(
    () => months.filter((_, index) => report?.monthlySummary?.some(
      (item) => item.month === index + 1 && (item.incomeCount > 0 || item.expenseCount > 0)
    )).length,
    [report]
  )

  return (
    <section className="reports-page year-management-page">
      <div className="reports-header no-print">
        <div>
          <h2>Year Management</h2>
          <p>Review business activity and financial performance by Ethiopian calendar year.</p>
        </div>
      </div>

      <div className="reports-controls no-print">
        <div className="reports-filters">
          <label>
            Select Ethiopian Year
            <select value={selectedYear} onChange={(event) => setSelectedYear(Number(event.target.value))}>
              {years.length === 0 && <option value={selectedYear}>{selectedYear}</option>}
              {years.map((year) => <option key={year} value={year}>{year}</option>)}
            </select>
          </label>
          <button className="reports-refresh-button" onClick={() => window.print()} disabled={loading}>
            <Printer size={16} /> Print Year Summary
          </button>
        </div>
      </div>

      {loading ? (
        <div className="reports-message">Loading year summary...</div>
      ) : error ? (
        <div className="reports-message reports-error">{error}</div>
      ) : report ? (
        <div className="reports-print-area">
          <div className="reports-print-heading">
            <div className="year-report-kicker">ANNUAL FINANCIAL STATEMENT</div>
            <div className="year-report-brand">
              {businessLogo && <img className="year-report-logo" src={businessLogo} alt={`${businessName} logo`} />}
              <div className="reports-business-name">{businessName}</div>
            </div>
            <h2>YEARLY FINANCIAL SUMMARY</h2>
            <p className="year-report-period">ETHIOPIAN CALENDAR · FINANCIAL YEAR {report.year}</p>
            <p className="year-report-activity">{monthsWithActivity} of 13 months with recorded activity</p>
          </div>

          <div className="reports-stat-grid">
            <div className="reports-stat-card">
              <span><TrendingUp size={17} /> Total Income</span>
              <strong>{money(report.totalIncome)}</strong>
              <small>{report.incomeCount} income records</small>
            </div>
            <div className="reports-stat-card">
              <span>Money Received</span>
              <strong>{money(report.totalCollected)}</strong>
              <small>Payments collected</small>
            </div>
            <div className="reports-stat-card">
              <span>Outstanding Balance</span>
              <strong>{money(report.outstandingBalance)}</strong>
              <small>Unpaid customer balances</small>
            </div>
            <div className="reports-stat-card">
              <span><Wallet size={17} /> Total Expenses</span>
              <strong>{money(report.totalExpenses)}</strong>
              <small>{report.expenseCount} expense records</small>
            </div>
            <div className="reports-stat-card">
              <span><Receipt size={17} /> Net Income</span>
              <strong>{money(report.netIncome)}</strong>
              <small>{report.transactionCount} total records</small>
            </div>
          </div>

          <div className="reports-section">
            <h3>Monthly Activity — {selectedYear}</h3>
            <div className="reports-table-wrapper">
              <table className="reports-table">
                <thead>
                  <tr><th>Month</th><th>Sales</th><th>Received</th><th>Outstanding</th><th>Expenses</th><th>Net Profit</th><th>Net Cash Flow</th><th>Income Records</th><th>Expense Records</th></tr>
                </thead>
                <tbody>
                  {months.map((name, index) => {
                    const item = report.monthlySummary?.find((entry) => entry.month === index + 1)
                    const income = item?.totalIncome ?? 0
                    const received = item?.totalCollected ?? 0
                    const outstanding = item?.outstandingBalance ?? 0
                    const expenses = item?.totalExpenses ?? 0
                    return (
                      <tr key={name}>
                        <td>{index + 1} — {name}</td>
                        <td>{money(income)}</td>
                        <td>{money(received)}</td>
                        <td>{money(outstanding)}</td>
                        <td>{money(expenses)}</td>
                        <td>{money(income - expenses)}</td>
                        <td>{money(received - expenses)}</td>
                        <td>{item?.incomeCount ?? 0}</td>
                        <td>{item?.expenseCount ?? 0}</td>
                      </tr>
                    )
                  })}
                </tbody>
                <tfoot>
                  <tr>
                    <th>Year total</th>
                    <th>{money(report.totalIncome)}</th>
                    <th>{money(report.totalCollected)}</th>
                    <th>{money(report.outstandingBalance)}</th>
                    <th>{money(report.totalExpenses)}</th>
                    <th>{money(report.netIncome)}</th>
                    <th>{money(report.totalCollected - report.totalExpenses)}</th>
                    <th>{report.incomeCount}</th>
                    <th>{report.expenseCount}</th>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
          <div className="reports-footer year-report-footer">
            <p><CalendarDays size={14} /> Prepared on {new Date().toLocaleDateString('en-GB')}</p>
            <p>All amounts are in Ethiopian Birr (ETB) · This report is generated from locally recorded business transactions.</p>
          </div>
        </div>
      ) : (
        <div className="reports-message"><RefreshCw size={22} /> No year summary is available.</div>
      )}
    </section>
  )
}
