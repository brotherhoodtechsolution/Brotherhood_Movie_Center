import { useEffect, useState } from 'react'
import {
  CalendarDays,
  TrendingUp,
  TrendingDown,
  Wallet,
  RefreshCw,
  AlertCircle
} from 'lucide-react'

interface DailySummary {
  day: number
  totalIncome: number
  totalExpenses: number
  incomeCount: number
  expenseCount: number
}

interface MonthlyReport {
  year: number
  month: number
  totalIncome: number
  totalExpenses: number
  netIncome: number
  incomeCount: number
  expenseCount: number
  dailySummary: DailySummary[]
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

function getCurrentEthiopianDate(): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat('en-u-ca-ethiopic-nu-latn', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    timeZone: 'Africa/Addis_Ababa'
  }).formatToParts(new Date())

  const getPart = (type: string): number => Number(parts.find((part) => part.type === type)?.value)

  return {
    year: getPart('year'),
    month: getPart('month')
  }
}

function formatMoney(value: number): string {
  return `Br ${Number(value || 0).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`
}

function MonthlyAccounting(): React.JSX.Element {
  const currentDate = getCurrentEthiopianDate()

  const [year, setYear] = useState(String(currentDate.year))
  const [month, setMonth] = useState(String(currentDate.month))
  const [report, setReport] = useState<MonthlyReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')

  const loadReport = async (): Promise<void> => {
    setLoading(true)
    setError('')

    try {
      const result = await window.api.getMonthlyAccounting(Number(year), Number(month))

      const data = result as MonthlyReport

      if (!data || !Array.isArray(data.dailySummary)) {
        throw new Error('Invalid monthly report received')
      }

      setReport(data)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load monthly accounting report')
      setReport(null)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void Promise.resolve().then(loadReport)
  }, [year, month])

  return (
    <div className="monthly-page">
      <div className="monthly-page-header">
        <div>
          <h2>Monthly Accounting</h2>
          <p>Monthly financial performance and daily accounting report</p>
        </div>

        <button
          className="monthly-refresh-button"
          onClick={() => void loadReport()}
          disabled={loading}
        >
          <RefreshCw size={16} />
          Refresh Report
        </button>
      </div>

      <section className="monthly-filter-card">
        <div className="monthly-filter-heading">
          <CalendarDays size={19} />
          <div>
            <h3>Report Period</h3>
            <p>Select Ethiopian year and month</p>
          </div>
        </div>

        <div className="monthly-filter-fields">
          <label>
            Ethiopian Year
            <input type="number" min="1" value={year} onChange={(e) => setYear(e.target.value)} />
          </label>

          <label>
            Ethiopian Month
            <select value={month} onChange={(e) => setMonth(e.target.value)}>
              {ethiopianMonths.map((name, index) => (
                <option key={name} value={index + 1}>
                  {index + 1} - {name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </section>

      {error && (
        <div className="monthly-error">
          <AlertCircle size={18} />
          {error}
        </div>
      )}

      {loading ? (
        <div className="monthly-loading">Loading monthly report...</div>
      ) : report ? (
        <>
          <section className="monthly-summary-grid">
            <div className="monthly-summary-card">
              <div className="monthly-summary-icon income">
                <TrendingUp size={21} />
              </div>
              <span>Total Income</span>
              <strong>{formatMoney(report.totalIncome)}</strong>
              <small>{report.incomeCount} transactions</small>
            </div>

            <div className="monthly-summary-card">
              <div className="monthly-summary-icon expense">
                <TrendingDown size={21} />
              </div>
              <span>Total Expenses</span>
              <strong>{formatMoney(report.totalExpenses)}</strong>
              <small>{report.expenseCount} transactions</small>
            </div>

            <div className="monthly-summary-card">
              <div className="monthly-summary-icon profit">
                <Wallet size={21} />
              </div>
              <span>Net Profit / Loss</span>
              <strong className={report.netIncome < 0 ? 'negative' : 'positive'}>
                {formatMoney(report.netIncome)}
              </strong>
              <small>{report.netIncome < 0 ? 'Net loss' : 'Net profit'}</small>
            </div>
          </section>

          <section className="monthly-table-card">
            <div className="monthly-table-heading">
              <div>
                <h3>Daily Financial Summary</h3>
                <p>
                  {report.year} - {ethiopianMonths[report.month - 1]}
                </p>
              </div>
              <span>{report.dailySummary.length} recorded days</span>
            </div>

            <div className="monthly-table-wrapper">
              <table className="monthly-table">
                <thead>
                  <tr>
                    <th>Day</th>
                    <th>Income</th>
                    <th>Expenses</th>
                    <th>Net Amount</th>
                    <th>Transactions</th>
                  </tr>
                </thead>

                <tbody>
                  {report.dailySummary.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="monthly-empty">
                        No financial records found for this month.
                      </td>
                    </tr>
                  ) : (
                    report.dailySummary.map((day) => {
                      const net = day.totalIncome - day.totalExpenses

                      return (
                        <tr key={day.day}>
                          <td>{day.day}</td>
                          <td className="monthly-income">{formatMoney(day.totalIncome)}</td>
                          <td className="monthly-expense">{formatMoney(day.totalExpenses)}</td>
                          <td className={net < 0 ? 'negative' : 'positive'}>{formatMoney(net)}</td>
                          <td>{day.incomeCount + day.expenseCount}</td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </>
      ) : null}
    </div>
  )
}

export default MonthlyAccounting
