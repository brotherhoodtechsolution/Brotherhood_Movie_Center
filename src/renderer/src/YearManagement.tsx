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
  incomeCount: number
  totalExpenses: number
  expenseCount: number
  netIncome: number
  transactionCount: number
  monthlySummary: Array<{
    month: number
    totalIncome: number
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

  useEffect(() => {
    let active = true
    async function loadAvailableYears(): Promise<void> {
      setLoading(true)
      setError('')
      try {
        const [incomeResult, expenseResult] = await Promise.all([
          window.api.getTransactions(),
          window.api.getExpenses()
        ])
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
    () => report?.monthlySummary?.filter((item) => item.incomeCount > 0 || item.expenseCount > 0).length ?? 0,
    [report]
  )

  return (
    <section className="reports-page">
      <div className="reports-header">
        <div>
          <h2>Year Management</h2>
          <p>Review business activity and financial performance by Ethiopian calendar year.</p>
        </div>
      </div>

      <div className="reports-controls">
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
            <div className="reports-business-name">BROTHER HOOD MOVIE CENTER</div>
            <h2>YEAR OVERVIEW</h2>
            <p>Ethiopian Year: {report.year}</p>
            <p>{monthsWithActivity} of 13 months have recorded activity.</p>
          </div>

          <div className="reports-stat-grid">
            <div className="reports-stat-card">
              <span><TrendingUp size={17} /> Total Income</span>
              <strong>{money(report.totalIncome)}</strong>
              <small>{report.incomeCount} income records</small>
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
                  <tr><th>Month</th><th>Income</th><th>Expenses</th><th>Net Income</th><th>Income Records</th><th>Expense Records</th></tr>
                </thead>
                <tbody>
                  {months.map((name, index) => {
                    const item = report.monthlySummary?.find((entry) => entry.month === index + 1)
                    const income = item?.totalIncome ?? 0
                    const expenses = item?.totalExpenses ?? 0
                    return (
                      <tr key={name}>
                        <td>{index + 1} — {name}</td>
                        <td>{money(income)}</td>
                        <td>{money(expenses)}</td>
                        <td>{money(income - expenses)}</td>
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
                    <th>{money(report.totalExpenses)}</th>
                    <th>{money(report.netIncome)}</th>
                    <th>{report.incomeCount}</th>
                    <th>{report.expenseCount}</th>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
          <div className="reports-footer">
            <p><CalendarDays size={14} /> Yearly financial overview for {selectedYear}</p>
            <p>Amounts are displayed in Ethiopian Birr (ETB).</p>
          </div>
        </div>
      ) : (
        <div className="reports-message"><RefreshCw size={22} /> No year summary is available.</div>
      )}
    </section>
  )
}
