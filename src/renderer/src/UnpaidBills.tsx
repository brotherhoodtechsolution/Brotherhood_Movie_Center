import { useCallback, useEffect, useMemo, useState } from 'react'
import { AlertCircle, CheckCircle2, ContactRound, Wallet } from 'lucide-react'

interface UnpaidBill {
  id: number
  customerName: string
  category: string
  unit: number | string
  price: number
  amountPaid: number
  balance: number
  year: number
  month: number
  day: number
}

const categoryLabels: Record<string, string> = {
  series_movies: 'Series Movies',
  amharic_movie: 'Amharic Movies',
  hind_eng_movies: 'Hindi / English Movies',
  copy: 'Copy',
  print: 'Print',
  scan_music: 'Scan / Music',
  repair: 'Repair',
  ps: 'PlayStation'
}
const money = (value: number): string => value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function UnpaidBills(): React.JSX.Element {
  const [bills, setBills] = useState<UnpaidBill[]>([])
  const [loading, setLoading] = useState(true)
  const [payments, setPayments] = useState<Record<number, string>>({})
  const [busyId, setBusyId] = useState<number | null>(null)
  const [message, setMessage] = useState('')
  const [isError, setIsError] = useState(false)
  const [search, setSearch] = useState('')

  const loadBills = useCallback(async (): Promise<void> => {
    setLoading(true)
    try {
      const result = await window.api.getUnpaidBills()
      setBills(Array.isArray(result) ? result as UnpaidBill[] : [])
    } catch (error) {
      setIsError(true)
      setMessage(error instanceof Error ? error.message : 'Could not load unpaid bills.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    let active = true
    window.api.getUnpaidBills()
      .then((result) => {
        if (active) setBills(Array.isArray(result) ? result as UnpaidBill[] : [])
      })
      .catch((error: unknown) => {
        if (active) {
          setIsError(true)
          setMessage(error instanceof Error ? error.message : 'Could not load unpaid bills.')
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [])

  const groupedBills = useMemo(() => {
    const groups = new Map<string, { name: string; records: UnpaidBill[]; balance: number }>()
    for (const bill of bills) {
      const key = bill.customerName.trim().replace(/\s+/g, ' ').toLocaleLowerCase()
      if (!key || (search.trim() && !key.includes(search.trim().replace(/\s+/g, ' ').toLocaleLowerCase()))) continue
      const group = groups.get(key)
      if (group) { group.records.push(bill); group.balance += bill.balance }
      else groups.set(key, { name: bill.customerName.trim().replace(/\s+/g, ' '), records: [bill], balance: bill.balance })
    }
    return Array.from(groups.entries()).map(([key, value]) => ({ key, ...value }))
  }, [bills, search])

  const totalOutstanding = bills.reduce((sum, bill) => sum + bill.balance, 0)

  async function recordPayment(bill: UnpaidBill): Promise<void> {
    const amount = Number(payments[bill.id])
    if (!Number.isFinite(amount) || amount <= 0 || amount > bill.balance) {
      setIsError(true); setMessage('Enter a payment greater than zero and no more than the remaining balance.'); return
    }
    setBusyId(bill.id); setMessage(''); setIsError(false)
    try {
      await window.api.recordBillPayment(bill.id, amount)
      setMessage(`Payment of Br ${money(amount)} recorded for ${bill.customerName}.`)
      setPayments((current) => ({ ...current, [bill.id]: '' }))
      await loadBills()
    } catch (error) {
      setIsError(true); setMessage(error instanceof Error ? error.message : 'Payment could not be saved.')
    } finally { setBusyId(null) }
  }

  return (
    <div className="income-page">
      <div className="income-page-header">
        <div><span className="income-eyebrow">FINANCIAL MANAGEMENT</span><h2>Unpaid Bills</h2><p>Track customers who still owe money and record later payments.</p></div>
        <div className="income-header-icon"><ContactRound size={27} /></div>
      </div>
      <div className="income-preview">
        <div><span>Customers with unpaid bills</span><strong>{groupedBills.length}</strong></div>
        <div className="income-preview-amount"><span>Total outstanding</span><strong>Br {money(totalOutstanding)}</strong></div>
      </div>
      <div className="income-form-card income-saved-transactions">
        <div className="income-card-heading"><div className="income-heading-icon"><Wallet size={21} /></div><div><h3>Customer Balances</h3><p>Names are grouped ignoring capitalization and extra spaces.</p></div></div>
        <div className="income-search-wrapper"><label className="income-field">Find customer
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search customer name..." />
        </label></div>
        {message && <div className={`income-message ${isError ? 'error' : 'success'}`}>{isError ? <AlertCircle size={19} /> : <CheckCircle2 size={19} />}<span>{message}</span></div>}
        {loading ? <p>Loading unpaid bills...</p> : groupedBills.length === 0 ? <p>No unpaid bills found. All recorded customer bills are paid.</p> : groupedBills.map((group) => (
          <section className="income-form-card" key={group.key}>
            <div className="income-card-heading"><div className="income-heading-icon"><ContactRound size={20} /></div><div><h3>{group.name}</h3><p>{group.records.length} outstanding bill{group.records.length === 1 ? '' : 's'}</p></div><strong>Br {money(group.balance)}</strong></div>
            {group.records.map((bill) => (
              <div className="income-transactions-table-wrapper" key={bill.id}>
                <table className="income-transactions-table">
                  <thead><tr><th>Category</th><th>Date</th><th>Price</th><th>Paid</th><th>Balance</th></tr></thead>
                  <tbody><tr><td>{categoryLabels[bill.category] ?? bill.category}</td><td>{bill.day}/{bill.month}/{bill.year}</td><td>Br {money(bill.price)}</td><td>Br {money(bill.amountPaid)}</td><td><strong>Br {money(bill.balance)}</strong></td></tr></tbody>
                </table>
                <div className="income-fields">
                  <label className="income-field">Record payment (ETB)
                    <input type="number" min="0.01" max={bill.balance} step="0.01" value={payments[bill.id] ?? ''} onChange={(event) => setPayments((current) => ({ ...current, [bill.id]: event.target.value }))} placeholder="Amount received" />
                  </label>
                  <button type="button" className="income-save-button" disabled={busyId !== null} onClick={() => void recordPayment(bill)}>{busyId === bill.id ? 'Saving...' : 'Save Payment'}</button>
                </div>
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  )
}
export default UnpaidBills
