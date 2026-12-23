import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { CheckCircle2, ClipboardList, Plus, RefreshCw, ShoppingBag, X } from 'lucide-react'

interface Order {
  id: number
  customerName: string
  customerPhone: string
  itemDescription: string
  quantity: number
  notes: string
  status: 'pending' | 'accepted' | 'cancelled'
  createdByName: string
  createdAt: string
  acceptedByName: string | null
  acceptedAt: string | null
}

interface OrdersPageProps {
  username: string
}

function formatDate(value: string): string {
  const normalized = value.includes('T') ? value : value.replace(' ', 'T') + 'Z'
  const date = new Date(normalized)
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

export default function OrdersPage({ username }: OrdersPageProps): React.JSX.Element {
  const [orders, setOrders] = useState<Order[]>([])
  const [customerName, setCustomerName] = useState('')
  const [customerPhone, setCustomerPhone] = useState('')
  const [itemDescription, setItemDescription] = useState('')
  const [quantity, setQuantity] = useState('1')
  const [notes, setNotes] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const acceptedIds = useRef<Set<number> | null>(null)
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const showAcceptedToast = useCallback((order: Order, acceptedBy: string): void => {
    setToast(`Order #${order.id} for ${order.customerName} was accepted by ${acceptedBy}.`)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), 6000)
  }, [])

  const loadOrders = useCallback(async (notifyNew: boolean): Promise<void> => {
    try {
      const result = await window.api.getOrders() as Order[]
      if (acceptedIds.current === null) {
        acceptedIds.current = new Set(result.filter((order) => order.status === 'accepted').map((order) => order.id))
      } else if (notifyNew) {
        const known = acceptedIds.current
        for (const order of result) {
          if (order.status === 'accepted' && !known.has(order.id)) {
            showAcceptedToast(order, order.acceptedByName || 'a manager')
          }
        }
        acceptedIds.current = new Set(result.filter((order) => order.status === 'accepted').map((order) => order.id))
      } else {
        acceptedIds.current = new Set(result.filter((order) => order.status === 'accepted').map((order) => order.id))
      }
      setOrders(result)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to load orders')
    } finally {
      setLoading(false)
    }
  }, [showAcceptedToast])

  useEffect(() => {
    let active = true
    const refresh = async (): Promise<void> => {
      if (active) await loadOrders(acceptedIds.current !== null)
    }
    void Promise.resolve().then(refresh)
    const interval = setInterval(() => { void refresh() }, 5000)
    return () => {
      active = false
      clearInterval(interval)
      if (toastTimer.current) clearTimeout(toastTimer.current)
    }
  }, [loadOrders])

  const createOrder = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      await window.api.createOrder({
        customerName: customerName.trim(),
        customerPhone: customerPhone.trim(),
        itemDescription: itemDescription.trim(),
        quantity: Number(quantity),
        notes: notes.trim()
      })
      setCustomerName('')
      setCustomerPhone('')
      setItemDescription('')
      setQuantity('1')
      setNotes('')
      await loadOrders(false)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to create order')
    } finally {
      setBusy(false)
    }
  }

  const acceptOrder = async (order: Order): Promise<void> => {
    setBusy(true)
    setError('')
    try {
      const result = await window.api.acceptOrder(order.id) as { order: Order; acceptedBy: string }
      acceptedIds.current?.add(order.id)
      setOrders((current) => current.map((item) => item.id === order.id ? result.order : item))
      showAcceptedToast(result.order, result.acceptedBy || username)
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to accept order')
    } finally {
      setBusy(false)
    }
  }

  const pendingCount = orders.filter((order) => order.status === 'pending').length

  return (
    <div className="orders-page">
      <section className="orders-intro panel">
        <div className="orders-intro-icon"><ShoppingBag size={24} /></div>
        <div>
          <h2>Order management</h2>
          <p>Create customer orders manually, then accept them when confirmed.</p>
        </div>
        <div className="orders-pending-count"><strong>{pendingCount}</strong><span>Pending orders</span></div>
      </section>

      {error && <div className="database-error" role="alert">{error}</div>}

      <section className="panel orders-create-panel">
        <div className="orders-section-heading"><Plus size={18} /><h3>Enter a customer order</h3></div>
        <form className="orders-form" onSubmit={(event) => void createOrder(event)}>
          <label>Customer name<input value={customerName} onChange={(event) => setCustomerName(event.target.value)} maxLength={100} required placeholder="Customer name" disabled={busy} /></label>
          <label>Phone number <span>(optional)</span><input value={customerPhone} onChange={(event) => setCustomerPhone(event.target.value)} maxLength={30} placeholder="Phone number" disabled={busy} /></label>
          <label>Movie / service / item<input value={itemDescription} onChange={(event) => setItemDescription(event.target.value)} maxLength={160} required placeholder="What did the customer order?" disabled={busy} /></label>
          <label>Quantity<input type="number" min="1" max="999" step="1" value={quantity} onChange={(event) => setQuantity(event.target.value)} required disabled={busy} /></label>
          <label className="orders-notes-field">Notes <span>(optional)</span><textarea value={notes} onChange={(event) => setNotes(event.target.value)} maxLength={1000} rows={2} placeholder="Extra details" disabled={busy} /></label>
          <button className="primary-button" type="submit" disabled={busy}><Plus size={16} /> Save pending order</button>
        </form>
      </section>

      <section className="panel orders-list-panel">
        <div className="orders-section-heading"><ClipboardList size={18} /><h3>Orders</h3><button className="orders-refresh" onClick={() => { setLoading(true); void loadOrders(true) }} disabled={loading || busy}><RefreshCw size={14} /> Refresh</button></div>
        {loading ? <p className="orders-empty">Loading orders…</p> : orders.length === 0 ? <p className="orders-empty">No orders yet. Enter the first customer order above.</p> : (
          <div className="orders-table-wrap"><table className="orders-table"><thead><tr><th>Order</th><th>Customer</th><th>Quantity</th><th>Status</th><th>Created</th><th>Accepted by</th><th>Action</th></tr></thead><tbody>
            {orders.map((order) => <tr key={order.id}>
              <td><strong>#{order.id}</strong><span className="orders-item-name">{order.itemDescription}</span>{order.notes && <small>{order.notes}</small>}</td>
              <td><strong>{order.customerName}</strong>{order.customerPhone && <small>{order.customerPhone}</small>}</td>
              <td>{order.quantity}</td>
              <td><span className={`orders-status orders-status-${order.status}`}>{order.status}</span></td>
              <td>{formatDate(order.createdAt)}<small>Entered by {order.createdByName}</small></td>
              <td>{order.acceptedByName ? <>{order.acceptedByName}<small>{order.acceptedAt ? formatDate(order.acceptedAt) : ''}</small></> : '—'}</td>
              <td>{order.status === 'pending' ? <button className="orders-accept-button" onClick={() => void acceptOrder(order)} disabled={busy}><CheckCircle2 size={15} /> Accept</button> : '—'}</td>
            </tr>)}
          </tbody></table></div>
        )}
      </section>

      {toast && <div className="orders-toast" role="status" aria-live="polite"><CheckCircle2 size={22} /><div><strong>Order accepted</strong><span>{toast}</span></div><button onClick={() => setToast('')} aria-label="Dismiss notification"><X size={17} /></button></div>}
    </div>
  )
}
