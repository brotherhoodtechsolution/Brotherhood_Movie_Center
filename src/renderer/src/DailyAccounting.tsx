import { getEthiopianDaysInMonth } from '../../shared/ethiopian-calendar'
import { useCallback, useEffect, useState } from 'react'
import { CalendarDays, Plus, RefreshCw, Save, Trash2 } from 'lucide-react'

interface DailyAccountingProps {
  onSaved?: () => void
}

interface IncomeItem {
  category: string
  unit: number
  price: number
}

interface ExpenseItem {
  id?: number
  usedFor: string
  cost: number
}

interface DailyRecord {
  income?: IncomeItem[]
  expenses?: ExpenseItem[]
  totalIncome?: number
  totalExpenses?: number
  netIncome?: number
}

const categories = [
  { value: 'series_movies', label: 'Series / Movies' },
  { value: 'amharic_movie', label: 'Amharic Movies' },
  { value: 'hind_eng_movies', label: 'Hindi / English Movies' },
  { value: 'copy', label: 'Copy' },
  { value: 'print', label: 'Print' },
  { value: 'scan_music', label: 'Scan / Music' },
  { value: 'repair', label: 'Repair' },
  { value: 'ps', label: 'PS' }
]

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

function getTodayEthiopianDate(): { year: number; month: number; day: number } {
  const parts = new Intl.DateTimeFormat('en-u-ca-ethiopic-nu-latn', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    timeZone: 'Africa/Addis_Ababa'
  }).formatToParts(new Date())

  const getPart = (type: string): number => Number(parts.find((part) => part.type === type)?.value)

  return {
    year: getPart('year'),
    month: getPart('month'),
    day: getPart('day')
  }
}

function formatMoney(value: number): string {
  return `${value.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })} Br`
}

function createDefaultIncome(): IncomeItem[] {
  return categories.map((category) => ({
    category: category.value,
    unit: 0,
    price: 0
  }))
}

export default function DailyAccounting({ onSaved }: DailyAccountingProps): React.JSX.Element {
  const today = getTodayEthiopianDate()

  const [year, setYear] = useState(today.year)
  const [month, setMonth] = useState(today.month)
  const [day, setDay] = useState(today.day)

  const [income, setIncome] = useState<IncomeItem[]>(createDefaultIncome())
  const [expenses, setExpenses] = useState<ExpenseItem[]>([])
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  const totalIncome = income.reduce((sum, item) => sum + (Number(item.price) || 0), 0)

  const totalExpenses = expenses.reduce((sum, item) => sum + (Number(item.cost) || 0), 0)

  const netIncome = totalIncome - totalExpenses

  const loadDailyRecord = useCallback(async () => {
    setLoading(true)
    setMessage('')
    setError('')

    try {
      const result = (await window.api.getDailyAccounting(year, month, day)) as DailyRecord

      const loadedIncome = createDefaultIncome()

      if (Array.isArray(result.income)) {
        result.income.forEach((item) => {
          const index = loadedIncome.findIndex((entry) => entry.category === item.category)

          if (index !== -1) {
            loadedIncome[index] = {
              category: item.category,
              unit: Number(item.unit) || 0,
              price: Number(item.price) || 0
            }
          }
        })
      }

      setIncome(loadedIncome)
      setExpenses(
        Array.isArray(result.expenses)
          ? result.expenses.map((item) => ({
              id: item.id,
              usedFor: item.usedFor || '',
              cost: Number(item.cost) || 0
            }))
          : []
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load the daily accounting record.')
    } finally {
      setLoading(false)
    }
  }, [year, month, day])

  useEffect(() => {
    void Promise.resolve().then(loadDailyRecord)
  }, [loadDailyRecord])

  function updateIncome(index: number, field: 'unit' | 'price', value: string): void {
    setIncome((previous) =>
      previous.map((item, itemIndex) =>
        itemIndex === index ? { ...item, [field]: Number(value) || 0 } : item
      )
    )
  }

  function updateExpense(index: number, field: 'usedFor' | 'cost', value: string): void {
    setExpenses((previous) =>
      previous.map((item, itemIndex) =>
        itemIndex === index
          ? {
              ...item,
              [field]: field === 'cost' ? Number(value) || 0 : value
            }
          : item
      )
    )
  }

  function addExpense(): void {
    setExpenses((previous) => [...previous, { usedFor: '', cost: 0 }])
  }

  function removeExpense(index: number): void {
    setExpenses((previous) => previous.filter((_, itemIndex) => itemIndex !== index))
  }

  async function saveDailyRecord(): Promise<void> {
    setSaving(true)
    setMessage('')
    setError('')

    try {
      const result = (await window.api.saveDailyAccounting({
        year,
        month,
        day,
        income,
        expenses
      })) as { success?: boolean }

      if (result.success) {
        setMessage('Daily accounting record saved successfully.')
        onSaved?.()
      } else {
        setError('The daily accounting record could not be saved.')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred while saving.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="daily-page">
      <div className="daily-page-header">
        <div>
          <h1>Daily Accounting</h1>
          <p>Manage daily income and expenses</p>
        </div>

        <div className="daily-header-icon">
          <CalendarDays size={25} />
        </div>
      </div>

      <div className="daily-filter-card">
        <div className="daily-section-heading">
          <CalendarDays size={19} />
          <h3>Select Ethiopian Date</h3>
        </div>

        <div className="daily-date-grid">
          <label>
            Ethiopian Year
            <input
              type="number"
              value={year}
              min="1"
              onChange={(event) => setYear(Number(event.target.value))}
            />
          </label>

          <label>
            Ethiopian Month
            <select value={month} onChange={(event) => setMonth(Number(event.target.value))}>
              {ethiopianMonths.map((name, index) => (
                <option key={name} value={index + 1}>
                  {index + 1} - {name}
                </option>
              ))}
            </select>
          </label>

          <label>
            Day
            <input
              type="number"
              min="1"
              max={getEthiopianDaysInMonth(year, month)}
              value={day}
              onChange={(event) => setDay(Number(event.target.value))}
            />
          </label>

          <button
            type="button"
            className="daily-secondary-button"
            onClick={() => void loadDailyRecord()}
            disabled={loading}
          >
            <RefreshCw size={16} />
            {loading ? 'Loading...' : 'Load Record'}
          </button>
        </div>
      </div>

      <div className="daily-table-card">
        <div className="daily-section-heading">
          <h3>Income Categories</h3>
          <span>Enter the daily units and prices</span>
        </div>

        <div className="daily-table-scroll">
          <table className="daily-table">
            <thead>
              <tr>
                <th>Category</th>
                <th>Unit</th>
                <th>Price (Br)</th>
              </tr>
            </thead>

            <tbody>
              {income.map((item, index) => (
                <tr key={item.category}>
                  <td>{categories.find((category) => category.value === item.category)?.label}</td>
                  <td>
                    <input
                      type="number"
                      min="0"
                      value={item.unit}
                      onChange={(event) => updateIncome(index, 'unit', event.target.value)}
                    />
                  </td>
                  <td>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={item.price}
                      onChange={(event) => updateIncome(index, 'price', event.target.value)}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="daily-table-card">
        <div className="daily-section-heading daily-expense-heading">
          <div>
            <h3>Daily Expenses</h3>
            <span>Record all expenses for this day</span>
          </div>

          <button type="button" className="daily-add-button" onClick={addExpense}>
            <Plus size={16} />
            Add Expense
          </button>
        </div>

        <div className="daily-table-scroll">
          <table className="daily-table">
            <thead>
              <tr>
                <th>Used For</th>
                <th>Cost (Br)</th>
                <th>Action</th>
              </tr>
            </thead>

            <tbody>
              {expenses.length === 0 ? (
                <tr>
                  <td colSpan={3} className="daily-empty">
                    No expenses added. Click Add Expense to begin.
                  </td>
                </tr>
              ) : (
                expenses.map((item, index) => (
                  <tr key={index}>
                    <td>
                      <input
                        type="text"
                        placeholder="Expense description"
                        value={item.usedFor}
                        onChange={(event) => updateExpense(index, 'usedFor', event.target.value)}
                      />
                    </td>
                    <td>
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={item.cost}
                        onChange={(event) => updateExpense(index, 'cost', event.target.value)}
                      />
                    </td>
                    <td>
                      <button
                        type="button"
                        className="daily-delete-button"
                        onClick={() => removeExpense(index)}
                        title="Remove expense"
                      >
                        <Trash2 size={17} />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="daily-summary-grid">
        <div className="daily-summary-card">
          <span>Total Income</span>
          <strong>{formatMoney(totalIncome)}</strong>
        </div>

        <div className="daily-summary-card">
          <span>Total Expenses</span>
          <strong>{formatMoney(totalExpenses)}</strong>
        </div>

        <div className="daily-summary-card daily-net-card">
          <span>Net Income</span>
          <strong>{formatMoney(netIncome)}</strong>
        </div>
      </div>

      {message && <div className="daily-success-message">{message}</div>}
      {error && <div className="daily-error-message">{error}</div>}

      <div className="daily-save-area">
        <button
          type="button"
          className="daily-save-button"
          onClick={() => void saveDailyRecord()}
          disabled={saving || loading}
        >
          <Save size={18} />
          {saving ? 'Saving...' : 'Save Daily Record'}
        </button>
      </div>
    </div>
  )
}
