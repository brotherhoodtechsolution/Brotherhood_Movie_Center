import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, X } from 'lucide-react'

interface AcceptedOrder {
  id: number
  customerName: string
  status: 'pending' | 'accepted' | 'cancelled'
  acceptedByName: string | null
}

export default function OrderAcceptanceNotifications({ locked }: { locked: boolean }): React.JSX.Element | null {
  const [message, setMessage] = useState('')
  const acceptedIds = useRef<Set<number> | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (locked) return
    let active = true
    const checkOrders = async (): Promise<void> => {
      try {
        const orders = await window.api.getOrders() as AcceptedOrder[]
        if (!active) return
        const currentAccepted = orders.filter((order) => order.status === 'accepted')
        if (acceptedIds.current === null) {
          acceptedIds.current = new Set(currentAccepted.map((order) => order.id))
          return
        }
        const newlyAccepted = currentAccepted.filter((order) => !acceptedIds.current?.has(order.id))
        acceptedIds.current = new Set(currentAccepted.map((order) => order.id))
        if (newlyAccepted.length) {
          const order = newlyAccepted[newlyAccepted.length - 1]
          setMessage(`Order #${order.id} for ${order.customerName} was accepted by ${order.acceptedByName || 'a manager'}.`)
          if (timer.current) clearTimeout(timer.current)
          timer.current = setTimeout(() => setMessage(''), 7000)
        }
      } catch {
        // Keep the notification layer quiet when the session is temporarily unavailable.
      }
    }

    void Promise.resolve().then(checkOrders)
    const interval = setInterval(() => { void checkOrders() }, 5000)
    return () => {
      active = false
      clearInterval(interval)
      if (timer.current) clearTimeout(timer.current)
    }
  }, [locked])

  if (!message) return null
  return (
    <div className="orders-toast" role="status" aria-live="polite">
      <CheckCircle2 size={22} />
      <div><strong>Order accepted</strong><span>{message}</span></div>
      <button onClick={() => setMessage('')} aria-label="Dismiss notification"><X size={17} /></button>
    </div>
  )
}
