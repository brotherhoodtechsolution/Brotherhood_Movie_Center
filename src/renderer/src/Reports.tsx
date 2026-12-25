import React, { useEffect, useState } from 'react'
import { FileText, Printer, RefreshCw, TrendingUp, Wallet, Receipt } from 'lucide-react'
interface ReportTotals {
  year: number
  month?: number
  totalIncome: number
  totalCollected: number
  outstandingBalance: number
  incomeCount: number
  totalExpenses: number
  expenseCount: number
  netIncome: number
  transactionCount: number
  incomeByCategory: Array<{
    category: string
    totalUnit: number
    totalIncome: number
    count: number
  }>
  expensesByPurpose: Array<{
    usedFor: string
    totalCost: number
    count: number
  }>
  dailySummary?: Array<{
    day: number
    totalIncome: number
    totalCollected: number
    outstandingBalance: number
    totalExpenses: number
    incomeCount: number
    expenseCount: number
  }>
  monthlySummary?: Array<{
    month: number
    totalIncome: number
    totalCollected: number
    outstandingBalance: number
    totalExpenses: number
    incomeCount: number
    expenseCount: number
  }>
}

type ReportMode = 'monthly' | 'yearly'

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

const categoryNames: Record<string, string> = {
  series_movies: 'Series Movies',
  amharic_movie: 'Amharic Movies',
  hind_eng_movies: 'Hindi / English Movies',
  copy: 'Copy',
  print: 'Print',
  scan_music: 'Scan / Music',
  repair: 'Repair',
  ps: 'PlayStation'
}

function getCurrentEthiopianDate(): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat('en-u-ca-ethiopic-nu-latn', {
    year: 'numeric',
    month: 'numeric',
    timeZone: 'Africa/Addis_Ababa'
  }).formatToParts(new Date())

  const getPart = (type: string): number => {
    return Number(parts.find((part) => part.type === type)?.value)
  }

  return {
    year: getPart('year'),
    month: getPart('month')
  }
}

function formatMoney(value: number): string {
  return `Br ${value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`
}

interface ReportsProps {
  initialMode?: ReportMode
}

export default function Reports({ initialMode = 'monthly' }: ReportsProps): React.JSX.Element {
  const today = getCurrentEthiopianDate()

  const [mode, setMode] = useState<ReportMode>(initialMode)
  const [year, setYear] = useState(today.year)
  const [month, setMonth] = useState(today.month)
  const [report, setReport] = useState<ReportTotals | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  async function loadReport(): Promise<void> {
    setLoading(true)
    setError('')

    try {
      const result =
        mode === 'monthly'
          ? await window.api.getMonthlyReport(year, month)
          : await window.api.getYearlyReport(year)

      setReport(result as ReportTotals)
    } catch (err) {
      setReport(null)
      setError(err instanceof Error ? err.message : 'Failed to load report.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void Promise.resolve().then(loadReport)
  }, [mode, year, month])

  function handlePrint(): void {
    window.print()
  }

  return (
    <section className="reports-page">
      <div className="reports-header no-print">
        <div>
          <h2>Reports & Z-Report</h2>
          <p>View and print your financial performance reports.</p>
        </div>
      </div>

      <div className="reports-controls no-print">
        <div className="reports-mode-buttons">
          <button
            className={mode === 'monthly' ? 'active' : ''}
            onClick={() => setMode('monthly')}
          >
            Monthly Z-Report
          </button>
          <button
            className={mode === 'yearly' ? 'active' : ''}
            onClick={() => setMode('yearly')}
          >
            Yearly Z-Report
          </button>
        </div>

        <div className="reports-filters">
          <label>
            Ethiopian Year
            <input
              type="number"
              min="1"
              value={year}
              onChange={(event) => setYear(Number(event.target.value))}
            />
          </label>

          {mode === 'monthly' && (
            <label>
              Ethiopian Month
              <select
                value={month}
                onChange={(event) => setMonth(Number(event.target.value))}
              >
                {ethiopianMonths.map((name, index) => (
                  <option key={name} value={index + 1}>
                    {index + 1} - {name}
                  </option>
                ))}
              </select>
            </label>
          )}

          <button
            className="reports-refresh-button"
            onClick={() => void loadReport()}
            disabled={loading}
          >
            <RefreshCw size={16} />
            Refresh
          </button>
        </div>
      </div>

      {loading ? (
        <div className="reports-message">Loading report...</div>
      ) : error ? (
        <div className="reports-message reports-error">{error}</div>
      ) : report ? (
        <div className="reports-print-area">
          <div className="reports-print-heading">
            <div className="reports-business-name">BROTHER HOOD MOVIE CENTER</div>
            <h2>{mode === 'monthly' ? 'MONTHLY Z-REPORT' : 'YEARLY Z-REPORT'}</h2>
            <p>
              Ethiopian Year: {report.year}
              {mode === 'monthly' && ` | Month: ${month} - ${ethiopianMonths[month - 1]}`}
            </p>
            <p>Financial Summary</p>
          </div>

          <div className="reports-stat-grid">
            <div className="reports-stat-card">
              <span><TrendingUp size={17} /> Total Income</span>
              <strong>{formatMoney(report.totalIncome)}</strong>
              <small>{report.incomeCount} sales records</small>
            </div>

            <div className="reports-stat-card">
              <span><Wallet size={17} /> Money Received</span>
              <strong>{formatMoney(report.totalCollected)}</strong>
              <small>Payments collected</small>
            </div>
            <div className="reports-stat-card">
              <span><Receipt size={17} /> Outstanding Balance</span>
              <strong>{formatMoney(report.outstandingBalance)}</strong>
              <small>Unpaid customer balances</small>
            </div>
            <div className="reports-stat-card">
              <span><Wallet size={17} /> Total Expenses</span>
              <strong>{formatMoney(report.totalExpenses)}</strong>
              <small>{report.expenseCount} expense records</small>
            </div>

            <div className="reports-stat-card">
              <span><Receipt size={17} /> Net Income</span>
              <strong>{formatMoney(report.netIncome)}</strong>
              <small>{report.transactionCount} total records</small>
            </div>
          </div>

          <div className="reports-section">
            <h3>Income Breakdown by Category</h3>
            <div className="reports-table-wrapper">
              <table className="reports-table">
                <thead>
                  <tr>
                    <th>Category</th>
                    <th>Times Added</th>
                    <th>Total Unit</th>
                    <th>Total Income</th>
                  </tr>
                </thead>
                <tbody>
                  {report.incomeByCategory.length === 0 ? (
                    <tr><td colSpan={4}>No income records found.</td></tr>
                  ) : (
                    report.incomeByCategory.map((item) => (
                      <tr key={item.category}>
                        <td>{categoryNames[item.category] ?? item.category}</td>
                        <td>{item.count}</td>
                        <td>{item.totalUnit}</td>
                        <td>{formatMoney(item.totalIncome)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="reports-section">
            <h3>Expense Breakdown by Purpose</h3>
            <div className="reports-table-wrapper">
              <table className="reports-table">
                <thead>
                  <tr>
                    <th>Expense Purpose</th>
                    <th>Times Added</th>
                    <th>Total Expense</th>
                  </tr>
                </thead>
                <tbody>
                  {report.expensesByPurpose.length === 0 ? (
                    <tr><td colSpan={3}>No expense records found.</td></tr>
                  ) : (
                    report.expensesByPurpose.map((item) => (
                      <tr key={item.usedFor}>
                        <td>{item.usedFor}</td>
                        <td>{item.count}</td>
                        <td>{formatMoney(item.totalCost)}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="reports-section">
            <h3>{mode === 'monthly' ? 'Daily Financial Summary' : 'Monthly Financial Summary'}</h3>
            <div className="reports-table-wrapper">
              <table className="reports-table">
                <thead>
                  <tr>
                    <th>{mode === 'monthly' ? 'Day' : 'Month'}</th>
                    <th>Sales</th>
                    <th>Received</th>
                    <th>Outstanding</th>
                    <th>Expenses</th>
                    <th>Net Profit</th>
                    <th>Net Cash Flow</th>
                    <th>Records</th>
                  </tr>
                </thead>
                <tbody>
                  {(mode === 'monthly' ? report.dailySummary : report.monthlySummary)?.map((item) => {
                    const period = 'day' in item ? item.day : item.month
                    const income = item.totalIncome
                    const received = item.totalCollected
                    const outstanding = item.outstandingBalance
                    const expenses = item.totalExpenses
                    const records = item.incomeCount + item.expenseCount

                    return (
                      <tr key={period}>
                        <td>
                          {'day' in item
                            ? `Day ${item.day}`
                            : ethiopianMonths[item.month - 1]}
                        </td>
                        <td>{formatMoney(income)}</td>
                        <td>{formatMoney(received)}</td>
                        <td>{formatMoney(outstanding)}</td>
                        <td>{formatMoney(expenses)}</td>
                        <td>{formatMoney(income - expenses)}</td>
                        <td>{formatMoney(received - expenses)}</td>
                        <td>{records}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>

          <div className="reports-footer">
            <p>Brother Hood Movie Center — Financial Report</p>
            <p>All amounts are displayed in Ethiopian Birr (ETB).</p>
          </div>

          <div className="reports-print-actions no-print">
            <button onClick={handlePrint}>
              <Printer size={18} />
              Print / Save PDF
            </button>
          </div>
        </div>
      ) : (
        <div className="reports-message">
          <FileText size={24} />
          Select a reporting period to view your report.
        </div>
      )}
    </section>
  )
}
