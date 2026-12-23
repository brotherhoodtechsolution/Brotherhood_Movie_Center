import { getEthiopianDaysInMonth, isValidEthiopianDate } from '../../shared/ethiopian-calendar'
import { useEffect, useState, type FormEvent } from 'react'
import {
  CalendarDays,
  Wallet,
  CheckCircle2,
  AlertCircle,
  RotateCcw,
  Receipt,
  Trash2
} from 'lucide-react'

interface ExpenseTransaction {
  id: number
  year: number
  month: number
  day: number
  usedFor: string
  cost: number
}

interface ExpenseManagementProps {
  onSaved: () => void
  canDelete?: boolean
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

function getCurrentEthiopianDate(): {
  year: number
  month: number
  day: number
} {
  const formatter = new Intl.DateTimeFormat('en-u-ca-ethiopic-nu-latn', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    timeZone: 'Africa/Addis_Ababa'
  })

  const parts = formatter.formatToParts(new Date())

  const getPart = (type: string): number => {
    const value = parts.find((part) => part.type === type)?.value
    const number = Number(value)

    if (!Number.isInteger(number) || number < 1) {
      throw new Error(`Could not detect Ethiopian ${type}.`)
    }

    return number
  }

  return {
    year: getPart('year'),
    month: getPart('month'),
    day: getPart('day')
  }
}

function ExpenseManagement({ onSaved, canDelete = true }: ExpenseManagementProps): React.JSX.Element {
  const [initialDate] = useState(getCurrentEthiopianDate)

  const [year, setYear] = useState(String(initialDate.year))
  const [month, setMonth] = useState(String(initialDate.month))
  const [day, setDay] = useState(String(initialDate.day))

  const [usedFor, setUsedFor] = useState('')
  const [cost, setCost] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState(false)

  const [expenses, setExpenses] = useState<ExpenseTransaction[]>([])
  const [loadingExpenses, setLoadingExpenses] = useState(true)
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [listRefresh, setListRefresh] = useState(0)
  useEffect(() => {
    async function loadExpenses(): Promise<void> {
      setLoadingExpenses(true)

      try {
        const result = await window.api.getExpenses()

        if (!Array.isArray(result)) {
          throw new Error('Invalid expenses data received.')
        }

        setExpenses(result as ExpenseTransaction[])
      } catch (err) {
        setError(true)
        setMessage(err instanceof Error ? err.message : 'Failed to load saved expenses.')
      } finally {
        setLoadingExpenses(false)
      }
    }

    void loadExpenses()
  }, [listRefresh])

  const [filterYear, setFilterYear] = useState('')
  const [filterMonth, setFilterMonth] = useState('')
  const [filterDay, setFilterDay] = useState('')
  const [searchTerm, setSearchTerm] = useState('')

  const [expandedCategory, setExpandedCategory] = useState<string | null>(null)

  const filteredExpenses = expenses.filter((expense) => {
    if (filterYear && expense.year !== Number(filterYear)) return false
    if (filterMonth && expense.month !== Number(filterMonth)) return false
    if (filterDay && expense.day !== Number(filterDay)) return false

    if (
      searchTerm.trim() &&
      !expense.usedFor.toLowerCase().includes(searchTerm.trim().toLowerCase())
    ) {
      return false
    }

    return true
  })

  const groupedExpenses = Array.from(
    filteredExpenses.reduce(
      (groups, expense) => {
        const key = expense.usedFor.trim().toLowerCase()
        const existing = groups.get(key)

        if (existing) {
          existing.records.push(expense)
          existing.count += 1
          existing.totalCost += expense.cost
        } else {
          groups.set(key, {
            name: expense.usedFor.trim(),
            records: [expense],
            count: 1,
            totalCost: expense.cost
          })
        }

        return groups
      },
      new Map<
        string,
        {
          name: string
          records: ExpenseTransaction[]
          count: number
          totalCost: number
        }
      >()
    )
  ).map(([key, group]) => ({
    key,
    ...group
  }))

  async function handleDeleteExpense(id: number): Promise<void> {
    let confirmDelete = true
    try {
      const settings = await window.api.getGeneralSettings()
      confirmDelete = settings.confirm_delete !== 'false'
    } catch (error) {
      console.warn('Could not read delete confirmation preference; confirmation remains enabled.', error)
    }

    if (confirmDelete && !window.confirm('Are you sure you want to delete this expense? This action cannot be undone.')) return

    setDeletingId(id)
    setMessage('')
    setError(false)

    try {
      await window.api.deleteExpense(id)

      setMessage('Expense deleted successfully.')
      setListRefresh((previous) => previous + 1)
      setExpandedCategory(null)

      onSaved()
    } catch (err) {
      setError(true)
      setMessage(err instanceof Error ? err.message : 'Failed to delete expense.')
    } finally {
      setDeletingId(null)
    }
  }

  function resetDateToToday(): void {
    const today = getCurrentEthiopianDate()

    setYear(String(today.year))
    setMonth(String(today.month))
    setDay(String(today.day))
  }

  function resetForm(): void {
    resetDateToToday()
    setUsedFor('')
    setCost('')
    setMessage('')
    setError(false)
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()

    if (!year || !month || !day || !usedFor.trim() || !cost) {
      setError(true)
      setMessage('Please complete all required fields.')
      return
    }

    if (!isValidEthiopianDate(Number(year), Number(month), Number(day))) {
      setError(true)
      setMessage('Please enter a valid Ethiopian date.')
      return
    }

    if (!Number.isFinite(Number(cost)) || Number(cost) < 0) {
      setError(true)
      setMessage('Please enter a valid expense amount.')
      return
    }

    setSaving(true)
    setMessage('')
    setError(false)

    try {
      const result = await window.api.saveExpense({
        year: Number(year),
        month: Number(month),
        day: Number(day),
        usedFor: usedFor.trim(),
        cost: Number(cost)
      })

      if (typeof result !== 'object' || result === null || !('id' in result)) {
        throw new Error('The expense could not be confirmed.')
      }

      setMessage('Expense saved successfully.')

      resetDateToToday()
      setUsedFor('')
      setCost('')

      setListRefresh((previous) => previous + 1)
      onSaved()
    } catch (err) {
      setError(true)
      setMessage(err instanceof Error ? err.message : 'Failed to save expense.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="income-page">
      <div className="income-page-header">
        <div>
          <span className="income-eyebrow">FINANCIAL MANAGEMENT</span>
          <h2>Expense Management</h2>
          <p>Record and manage your movie center daily expenses.</p>
        </div>

        <div className="income-header-icon">
          <Wallet size={27} />
        </div>
      </div>

      <div className="income-form-card">
        <div className="income-card-heading">
          <div className="income-heading-icon">
            <Receipt size={21} />
          </div>
          <div>
            <h3>Record New Expense</h3>
            <p>Enter the expense details below.</p>
          </div>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="income-section-title">
            <CalendarDays size={17} />
            <span>TRANSACTION DATE</span>
          </div>

          <div className="income-fields income-date-fields">
            <label className="income-field">
              Ethiopian Year
              <input
                type="number"
                min="1"
                required
                value={year}
                onChange={(e) => setYear(e.target.value)}
                placeholder="Example: 2019"
              />
            </label>

            <label className="income-field">
              Ethiopian Month
              <div className="income-month-input">
                <input
                  type="number"
                  min="1"
                  max="13"
                  required
                  value={month}
                  onChange={(e) => setMonth(e.target.value)}
                  placeholder="1–13"
                />

                <span className="income-month-name">
                  {Number(month) >= 1 && Number(month) <= 13
                    ? `${month} - ${ethiopianMonths[Number(month) - 1]}`
                    : 'Month name'}
                </span>
              </div>
            </label>

            <label className="income-field">
              Ethiopian Day
              <input
                type="number"
                min="1"
                max={getEthiopianDaysInMonth(Number(year), Number(month))}
                required
                value={day}
                onChange={(e) => setDay(e.target.value)}
                placeholder="1–30"
              />
            </label>
          </div>

          <div className="income-section-title">
            <Receipt size={17} />
            <span>EXPENSE DETAILS</span>
          </div>

          <div className="income-fields">
            <label className="income-field">
              Used For
              <input
                type="text"
                required
                value={usedFor}
                onChange={(e) => setUsedFor(e.target.value)}
                placeholder="What was the money used for?"
              />
            </label>

            <label className="income-field">
              Cost (ETB)
              <div className="income-money-input">
                <span>Br</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  required
                  value={cost}
                  onChange={(e) => setCost(e.target.value)}
                  placeholder="0.00"
                />
              </div>
            </label>
          </div>

          <div className="income-preview">
            <div>
              <span>Expense description</span>
              <strong>{usedFor.trim() || 'Not entered'}</strong>
            </div>

            <div className="income-preview-amount">
              <span>Expense amount</span>
              <strong>
                Br{' '}
                {cost && Number.isFinite(Number(cost))
                  ? Number(cost).toLocaleString('en-US', {
                      minimumFractionDigits: 2,
                      maximumFractionDigits: 2
                    })
                  : '0.00'}
              </strong>
            </div>
          </div>

          {message && (
            <div className={`income-message ${error ? 'error' : 'success'}`}>
              {error ? <AlertCircle size={19} /> : <CheckCircle2 size={19} />}
              <span>{message}</span>
            </div>
          )}

          <div className="income-form-actions">
            <button
              type="button"
              className="income-reset-button"
              onClick={resetForm}
              disabled={saving}
            >
              <RotateCcw size={17} />
              Reset
            </button>

            <button type="submit" className="income-save-button" disabled={saving}>
              {saving ? 'Saving...' : 'Save Expense'}
            </button>
          </div>
        </form>
      </div>

      {/* SAVED EXPENSES */}
      <div className="income-form-card expense-saved-section">
        <div className="income-card-heading">
          <div className="income-heading-icon">
            <Receipt size={21} />
          </div>

          <div>
            <h3>Saved Expenses</h3>
            <p>View and manage your recorded expenses.</p>
          </div>
        </div>

        <div className="income-search-wrapper">
          <label className="income-field">
            Search Expenses
            <input
              type="search"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search by expense purpose..."
            />
          </label>
        </div>

        <div className="income-saved-date-filter">
          <label className="income-field">
            Ethiopian Year
            <input
              type="number"
              value={filterYear}
              onChange={(e) => setFilterYear(e.target.value)}
              placeholder="All years"
            />
          </label>

          <label className="income-field">
            Ethiopian Month
            <select value={filterMonth} onChange={(e) => setFilterMonth(e.target.value)}>
              <option value="">All months</option>
              {ethiopianMonths.map((name, index) => (
                <option key={name} value={String(index + 1)}>
                  {index + 1} - {name}
                </option>
              ))}
            </select>
          </label>

          <label className="income-field">
            Ethiopian Day
            <input
              type="number"
              min="1"
              max="30"
              value={filterDay}
              onChange={(e) => setFilterDay(e.target.value)}
              placeholder="All days"
            />
          </label>

          <button
            type="button"
            className="income-reset-button"
            onClick={() => {
              setFilterYear('')
              setFilterMonth('')
              setFilterDay('')
              setExpandedCategory(null)
            }}
          >
            <RotateCcw size={16} />
            All Dates
          </button>
        </div>

        {loadingExpenses ? (
          <p>Loading saved expenses...</p>
        ) : groupedExpenses.length === 0 ? (
          <p>No saved expenses found.</p>
        ) : (
          <div className="income-transactions-table-wrapper">
            <table className="income-transactions-table">
              <thead>
                <tr>
                  <th>Expense Purpose</th>
                  <th>Times Recorded</th>
                  <th>Total Cost (ETB)</th>
                  <th>Details</th>
                </tr>
              </thead>

              <tbody>
                {groupedExpenses.map((group) => (
                  <>
                    <tr key={group.key}>
                      <td>{group.name}</td>
                      <td>{group.count}</td>
                      <td>
                        Br{' '}
                        {group.totalCost.toLocaleString('en-US', {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2
                        })}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="income-reset-button"
                          onClick={() =>
                            setExpandedCategory(expandedCategory === group.key ? null : group.key)
                          }
                        >
                          {expandedCategory === group.key ? 'Hide Details' : 'View Details'}
                        </button>
                      </td>
                    </tr>

                    {expandedCategory === group.key &&
                      group.records.map((expense) => (
                        <tr key={expense.id}>
                          <td>
                            {expense.day}/{expense.month}/{expense.year}
                          </td>
                          <td>Individual expense</td>
                          <td>
                            Br{' '}
                            {expense.cost.toLocaleString('en-US', {
                              minimumFractionDigits: 2,
                              maximumFractionDigits: 2
                            })}
                          </td>
                          <td>
                            {canDelete && <button
                              type="button"
                              className="income-delete-button"
                              disabled={deletingId === expense.id}
                              onClick={() => handleDeleteExpense(expense.id)}
                            >
                              <Trash2 size={15} />
                              {deletingId === expense.id ? 'Deleting...' : 'Delete'}
                            </button>}
                          </td>
                        </tr>
                      ))}
                  </>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {message && (
          <div className={`income-message ${error ? 'error' : 'success'}`}>
            {error ? <AlertCircle size={19} /> : <CheckCircle2 size={19} />}
            <span>{message}</span>
          </div>
        )}
      </div>
    </div>
  )
}

export default ExpenseManagement
