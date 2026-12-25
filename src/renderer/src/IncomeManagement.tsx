import { getEthiopianDaysInMonth, isValidEthiopianDate } from '../../shared/ethiopian-calendar'
import React, { useEffect, useState, type FormEvent } from 'react'
import {
  CalendarDays,
  Film,
  Printer,
  ScanLine,
  Wrench,
  Gamepad2,
  Clapperboard,
  Copy,
  Wallet,
  CheckCircle2,
  AlertCircle,
  RotateCcw,
  Trash2
} from 'lucide-react'

interface IncomeManagementProps {
  onSaved: () => void
  canDelete?: boolean
}

interface EthiopianDate {
  year: number
  month: number
  day: number
}

interface IncomeTransaction {
  id: number
  year: number
  month: number
  day: number
  category: string
  unit: number | string
  price: number
  customerName: string
  amountPaid: number
}

const categories = [
  { value: 'series_movies', label: 'Series Movies', icon: Clapperboard },
  { value: 'amharic_movie', label: 'Amharic Movies', icon: Film },
  { value: 'hind_eng_movies', label: 'Hindi / English Movies', icon: Film },
  { value: 'copy', label: 'Copy', icon: Copy },
  { value: 'print', label: 'Print', icon: Printer },
  { value: 'scan_music', label: 'Scan / Music', icon: ScanLine },
  { value: 'repair', label: 'Repair', icon: Wrench },
  { value: 'ps', label: 'PlayStation', icon: Gamepad2 }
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

function getCurrentEthiopianDate(): EthiopianDate {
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

function IncomeManagement({ onSaved, canDelete = true }: IncomeManagementProps): React.JSX.Element {
  const [initialDate] = useState<EthiopianDate>(getCurrentEthiopianDate)

  const [year, setYear] = useState(String(initialDate.year))
  const [month, setMonth] = useState(String(initialDate.month))
  const [day, setDay] = useState(String(initialDate.day))

  const [category, setCategory] = useState(categories[0].value)
  const [unit, setUnit] = useState('1')
  const [price, setPrice] = useState('')
  const [customerName, setCustomerName] = useState('')
  const [paymentStatus, setPaymentStatus] = useState<'paid' | 'unpaid' | 'partial'>('paid')
  const [amountPaid, setAmountPaid] = useState('')
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState(false)

  const [transactions, setTransactions] = useState<IncomeTransaction[]>([])
  const [loadingTransactions, setLoadingTransactions] = useState(true)
  const [deletingId, setDeletingId] = useState<number | null>(null)
  const [expandedCategory, setExpandedCategory] = useState<string | null>(null)

  const [filterYear, setFilterYear] = useState('')
  const [filterMonth, setFilterMonth] = useState('')
  const [filterDay, setFilterDay] = useState('')
  const [searchTerm, setSearchTerm] = useState('')

  const [listRefresh, setListRefresh] = useState(0)

  const selectedCategory = categories.find((item) => item.value === category)

  const filteredTransactions = transactions.filter((transaction) => {
    if (filterYear && transaction.year !== Number(filterYear)) return false
    if (filterMonth && transaction.month !== Number(filterMonth)) return false
    if (filterDay && transaction.day !== Number(filterDay)) return false

    const categoryName =
      categories.find((category) => category.value === transaction.category)?.label ??
      transaction.category

    if (
      searchTerm.trim() &&
      !categoryName.toLowerCase().includes(searchTerm.trim().toLowerCase())
    ) {
      return false
    }

    return true
  })

  const groupedTransactions = categories
    .map((item) => {
      const records = filteredTransactions.filter(
        (transaction) => transaction.category === item.value
      )

      return {
        ...item,
        records,
        count: records.length,
        totalUnit: records.reduce((sum, transaction) => {
          const numericUnit = Number(transaction.unit)
          return Number.isFinite(numericUnit) ? sum + numericUnit : sum
        }, 0),
        totalIncome: records.reduce((sum, transaction) => sum + transaction.price, 0)
      }
    })

    .filter((group) => group.count > 0)

  useEffect(() => {
    let mounted = true

    async function loadTransactions(): Promise<void> {
      setLoadingTransactions(true)

      try {
        const result = await window.api.getTransactions()

        if (mounted) {
          setTransactions(Array.isArray(result) ? (result as IncomeTransaction[]) : [])
        }
      } catch {
        if (mounted) {
          setTransactions([])
        }
      } finally {
        if (mounted) {
          setLoadingTransactions(false)
        }
      }
    }

    void loadTransactions()

    return () => {
      mounted = false
    }
  }, [listRefresh])

  function resetDateToToday(): void {
    const today = getCurrentEthiopianDate()

    setYear(String(today.year))
    setMonth(String(today.month))
    setDay(String(today.day))
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()

    if (!year || !month || !day || !price || !unit) {
      setError(true)
      setMessage('Please complete all required fields.')
      return
    }

    if (!isValidEthiopianDate(Number(year), Number(month), Number(day))) {
      setError(true)
      setMessage('Please enter a valid Ethiopian date.')
      return
    }

    if (
      !Number.isFinite(Number(price)) ||
      Number(price) < 0
    ) {
      setError(true)
      setMessage('Please enter valid payment details.')
      return
    }

    const totalPrice = Number(price)
    const receivedAmount = paymentStatus === 'paid' ? totalPrice : paymentStatus === 'unpaid' ? 0 : Number(amountPaid)
    if (!Number.isFinite(receivedAmount) || receivedAmount < 0 || receivedAmount > totalPrice) {
      setError(true); setMessage('Amount received must be between zero and the full price.'); return
    }
    if (paymentStatus === 'partial' && (receivedAmount <= 0 || receivedAmount >= totalPrice)) {
      setError(true); setMessage('For a partial payment, enter an amount greater than zero and less than the full price.'); return
    }
    if (receivedAmount < totalPrice && !customerName.trim()) {
      setError(true); setMessage('Enter the customer name to save an unpaid bill.'); return
    }

    setSaving(true)
    setMessage('')
    setError(false)

    try {
      const result = await window.api.saveTransaction({
        year: Number(year),
        month: Number(month),
        day: Number(day),
        category,
        unit: unit.trim(),
        price: totalPrice,
        customerName: customerName.trim(),
        amountPaid: receivedAmount
      })

      if (typeof result !== 'object' || result === null || !('id' in result)) {
        throw new Error('The transaction could not be confirmed.')
      }

      setMessage('Income transaction saved successfully.')

      resetDateToToday()
      setCategory(categories[0].value)
      setUnit('1')
      setPrice('')
      setCustomerName('')
      setPaymentStatus('paid')
      setAmountPaid('')

      setListRefresh((previous) => previous + 1)
      onSaved()
    } catch (err) {
      setError(true)
      setMessage(err instanceof Error ? err.message : 'Failed to save transaction.')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(id: number): Promise<void> {
    let confirmDelete = true
    try {
      const settings = await window.api.getGeneralSettings()
      confirmDelete = settings.confirm_delete !== 'false'
    } catch (error) {
      console.warn('Could not read delete confirmation preference; confirmation remains enabled.', error)
    }

    if (confirmDelete && !window.confirm('Are you sure you want to permanently delete this income transaction?')) return

    setDeletingId(id)
    setMessage('')
    setError(false)

    try {
      await window.api.deleteTransaction(id)

      setMessage('Income transaction deleted successfully.')
      setListRefresh((previous) => previous + 1)
      onSaved()
    } catch (err) {
      setError(true)
      setMessage(err instanceof Error ? err.message : 'Failed to delete transaction.')
    } finally {
      setDeletingId(null)
    }
  }

  function resetForm(): void {
    resetDateToToday()
    setCategory(categories[0].value)
    setUnit('1')
    setPrice('')
    setCustomerName('')
    setPaymentStatus('paid')
    setAmountPaid('')
    setMessage('')
    setError(false)
  }

  return (
    <div className="income-page">
      <div className="income-page-header">
        <div>
          <span className="income-eyebrow">FINANCIAL MANAGEMENT</span>
          <h2>Income Management</h2>
          <p>Record and manage your movie center daily income.</p>
        </div>

        <div className="income-header-icon">
          <Wallet size={27} />
        </div>
      </div>

      <div className="income-form-card">
        <div className="income-card-heading">
          <div className="income-heading-icon">
            <Wallet size={21} />
          </div>
          <div>
            <h3>Record New Income</h3>
            <p>Enter the transaction details below.</p>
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
                    ? ethiopianMonths[Number(month) - 1]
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
            <Film size={17} />
            <span>INCOME CATEGORY</span>
          </div>

          <div className="income-category-grid">
            {categories.map((item) => {
              const Icon = item.icon
              const active = category === item.value

              return (
                <button
                  key={item.value}
                  type="button"
                  className={`income-category-option ${active ? 'active' : ''}`}
                  onClick={() => setCategory(item.value)}
                >
                  <Icon size={21} />
                  <span>{item.label}</span>
                </button>
              )
            })}
          </div>

          <div className="income-section-title">
            <Wallet size={17} />
            <span>PAYMENT DETAILS</span>
          </div>

          <div className="income-fields">
            <label className="income-field">
              Unit / Quantity
              <input
                type="text"
                required
                value={unit}
                onChange={(e) => setUnit(e.target.value)}
                placeholder="Enter quantity"
              />
            </label>

            <label className="income-field">
              Price (ETB)
              <div className="income-money-input">
                <span>Br</span>
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  required
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  placeholder="0.00"
                />
              </div>
            </label>
          </div>

          <div className="income-fields">
            <label className="income-field">Customer / Person Name
              <input type="text" maxLength={200} value={customerName} onChange={(e) => setCustomerName(e.target.value)} placeholder="Required when payment is not complete" />
            </label>
            <label className="income-field">Payment Status
              <select value={paymentStatus} onChange={(e) => setPaymentStatus(e.target.value as 'paid' | 'unpaid' | 'partial')}>
                <option value="paid">Paid in full</option><option value="unpaid">Unpaid</option><option value="partial">Partial payment</option>
              </select>
            </label>
            {paymentStatus === 'partial' && <label className="income-field">Amount Received (ETB)
              <input type="number" min="0" step="0.01" value={amountPaid} onChange={(e) => setAmountPaid(e.target.value)} placeholder="Amount received so far" required />
            </label>}
          </div>

          <div className="income-preview">
            <div>
              <span>Selected category</span>
              <strong>{selectedCategory?.label}</strong>
            </div>
            <div className="income-preview-amount">
              <span>Transaction amount</span>
              <strong>
                Br{' '}
                {price && Number.isFinite(Number(price))
                  ? Number(price).toLocaleString('en-US', {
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
              {saving ? 'Saving...' : 'Save Income'}
            </button>
          </div>
        </form>
      </div>

      <div className="income-form-card income-saved-transactions">
        <div className="income-card-heading">
          <div className="income-heading-icon">
            <CalendarDays size={21} />
          </div>
          <div>
            <h3>Saved Income Transactions</h3>
            <p>Review or delete previously recorded income.</p>
          </div>
        </div>

        <div className="income-search-wrapper">
          <label className="income-field">
            Search Income
            <input
              type="search"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search by income category..."
            />
          </label>
        </div>

        <div className="income-saved-date-filter">
          <label className="income-field">
            Ethiopian Year
            <input
              type="number"
              min="1"
              placeholder="All years"
              value={filterYear}
              onChange={(e) => setFilterYear(e.target.value)}
            />
          </label>

          <label className="income-field">
            Ethiopian Month
            <select value={filterMonth} onChange={(e) => setFilterMonth(e.target.value)}>
              <option value="">All months</option>
              {ethiopianMonths.map((name, index) => (
                <option key={index} value={String(index + 1)}>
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
              max="35"
              placeholder="All days"
              value={filterDay}
              onChange={(e) => setFilterDay(e.target.value)}
            />
          </label>

          <button
            type="button"
            className="income-reset-button"
            onClick={() => {
              setFilterYear('')
              setFilterMonth('')
              setFilterDay('')
            }}
          >
            <RotateCcw size={16} />
            All Dates
          </button>
        </div>

        {loadingTransactions ? (
          <p>Loading income transactions...</p>
        ) : transactions.length === 0 ? (
          <p>No income transactions found.</p>
        ) : (
          <div className="income-transactions-table-wrapper">
            <table className="income-transactions-table">
              <thead>
                <tr>
                  <th>Category</th>
                  <th>Times Added</th>
                  <th>Total Unit</th>
                  <th>Total Income (ETB)</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody>
                {groupedTransactions.map((group) => (
                  <React.Fragment key={group.value}>
                    <tr>
                      <td>{group.label}</td>
                      <td>{group.count}</td>
                      <td>{group.totalUnit}</td>
                      <td>
                        {group.totalIncome.toLocaleString('en-US', {
                          minimumFractionDigits: 2,
                          maximumFractionDigits: 2
                        })}
                      </td>
                      <td>
                        <button
                          type="button"
                          className="income-delete-button"
                          onClick={() =>
                            setExpandedCategory(
                              expandedCategory === group.value ? null : group.value
                            )
                          }
                        >
                          {expandedCategory === group.value
                            ? 'Hide Transactions'
                            : 'View Transactions'}
                        </button>
                      </td>
                    </tr>

                    {expandedCategory === group.value && (
                      <tr>
                        <td colSpan={5}>
                          <table className="income-transactions-table">
                            <thead>
                              <tr>
                                <th>Date</th>
                                <th>Unit</th>
                                <th>Price (ETB)</th>
                                <th>Action</th>
                              </tr>
                            </thead>
                            <tbody>
                              {group.records.map((transaction) => (
                                <tr key={transaction.id}>
                                  <td>
                                    {transaction.day}/{transaction.month}/{transaction.year}
                                  </td>
                                  <td>{transaction.unit}</td>
                                  <td>
                                    {transaction.price.toLocaleString('en-US', {
                                      minimumFractionDigits: 2,
                                      maximumFractionDigits: 2
                                    })}
                                  </td>
                                  <td>
                                    {canDelete && <button
                                      type="button"
                                      className="income-delete-button"
                                      onClick={() => void handleDelete(transaction.id)}
                                      disabled={deletingId !== null}
                                    >
                                      <Trash2 size={15} />
                                      {deletingId === transaction.id ? 'Deleting...' : 'Delete'}
                                    </button>}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}

export default IncomeManagement
