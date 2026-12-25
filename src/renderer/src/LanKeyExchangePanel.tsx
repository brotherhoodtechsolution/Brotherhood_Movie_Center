import { useState } from 'react'
import { Copy, KeyRound, ShieldCheck, X } from 'lucide-react'

type Mode = 'idle' | 'offer' | 'join'
type Stage = 'idle' | 'offer-created' | 'response-created' | 'confirmation-created' | 'acknowledgement-created' | 'complete'

function parseMessage(value: string, label: string): unknown {
  if (!value.trim() || new TextEncoder().encode(value).length > 64 * 1024) {
    throw new Error(label + ' is empty or too large.')
  }
  try {
    return JSON.parse(value) as unknown
  } catch {
    throw new Error(label + ' must be valid JSON.')
  }
}

async function copyMessage(value: string): Promise<void> {
  await navigator.clipboard.writeText(value)
}

export default function LanKeyExchangePanel(): React.JSX.Element {
  const [mode, setMode] = useState<Mode>('idle')
  const [stage, setStage] = useState<Stage>('idle')
  const [exchangeId, setExchangeId] = useState('')
  const [outgoingMessage, setOutgoingMessage] = useState('')
  const [incomingMessage, setIncomingMessage] = useState('')
  const [peerDeviceId, setPeerDeviceId] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')

  const reset = (): void => {
    setMode('idle')
    setStage('idle')
    setExchangeId('')
    setOutgoingMessage('')
    setIncomingMessage('')
    setPeerDeviceId('')
    setError('')
    setStatus('')
  }

  const startOffer = async (): Promise<void> => {
    setBusy(true); setError(''); setStatus('')
    try {
      const result = await window.api.createLanKeyExchangeOffer()
      const offer = result.offer as { exchangeId: string }
      setExchangeId(offer.exchangeId)
      setOutgoingMessage(JSON.stringify(result.offer, null, 2))
      setMode('offer')
      setStage('offer-created')
      setStatus('Offer created. Send it to the other approved computer.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to create LAN key exchange offer.')
    } finally {
      setBusy(false)
    }
  }

  const joinOffer = async (): Promise<void> => {
    setBusy(true); setError(''); setStatus('')
    try {
      const offer = parseMessage(incomingMessage, 'LAN key exchange offer') as { exchangeId?: unknown }
      if (typeof offer.exchangeId !== 'string') throw new Error('LAN key exchange offer identifier is missing.')
      const result = await window.api.createLanKeyExchangeResponse(offer)
      setExchangeId(offer.exchangeId)
      setPeerDeviceId(result.peerDeviceId)
      setOutgoingMessage(JSON.stringify(result.response, null, 2))
      setIncomingMessage('')
      setMode('join')
      setStage('response-created')
      setStatus('Offer authenticated. Send this response to the initiating computer.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to respond to LAN key exchange offer.')
    } finally {
      setBusy(false)
    }
  }

  const acceptResponse = async (): Promise<void> => {
    setBusy(true); setError(''); setStatus('')
    try {
      const response = parseMessage(incomingMessage, 'LAN key exchange response')
      const result = await window.api.acceptLanKeyExchangeResponse({ exchangeId, response })
      setPeerDeviceId(result.peerDeviceId)
      setOutgoingMessage(JSON.stringify(result.confirmation, null, 2))
      setIncomingMessage('')
      setStage('confirmation-created')
      setStatus('Response authenticated. Send this confirmation to the other computer.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to accept LAN key exchange response.')
    } finally {
      setBusy(false)
    }
  }

  const completeResponse = async (): Promise<void> => {
    setBusy(true); setError(''); setStatus('')
    try {
      const confirmation = parseMessage(incomingMessage, 'LAN key exchange confirmation')
      const result = await window.api.completeLanKeyExchangeResponse({ exchangeId, confirmation })
      setOutgoingMessage(JSON.stringify(result.acknowledgement, null, 2))
      setIncomingMessage('')
      setStage('acknowledgement-created')
      setStatus('This computer stored its encrypted transport keys. Send the acknowledgement to the initiating computer.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to complete LAN key exchange.')
    } finally {
      setBusy(false)
    }
  }

  const verifyAcknowledgement = async (): Promise<void> => {
    setBusy(true); setError(''); setStatus('')
    try {
      const acknowledgement = parseMessage(incomingMessage, 'LAN key exchange acknowledgement')
      const result = await window.api.verifyLanKeyExchangeAcknowledgement({
        exchangeId, acknowledgement
      })
      setPeerDeviceId(result.peerDeviceId)
      setIncomingMessage('')
      setStage('complete')
      setStatus('Both computers have completed the authenticated exchange. This computer stored its encrypted transport keys.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to verify LAN key exchange acknowledgement.')
    } finally {
      setBusy(false)
    }
  }

  const cancel = async (): Promise<void> => {
    setBusy(true)
    try {
      if (exchangeId) await window.api.cancelLanKeyExchange(exchangeId)
      reset()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to cancel LAN key exchange.')
    } finally {
      setBusy(false)
    }
  }

  const outgoingLabel = mode === 'offer'
    ? stage === 'offer-created' ? 'Offer to send' : 'Confirmation to send'
    : stage === 'response-created' ? 'Response to send' : 'Acknowledgement to send'

  return (
    <section className="panel device-pairing-panel">
      <div className="user-section-heading"><KeyRound size={18} /><h3>Secure LAN transport keys</h3></div>
      <p className="user-empty-state">
        After both administrators approve each other’s devices, exchange encrypted LAN transport keys.
        This step does not start network sync or transfer business records.
      </p>
      {error && <div className="database-error" role="alert">{error}</div>}
      {status && <p className="user-success-message" role="status">{status}</p>}
      {mode === 'idle' ? (
        <div className="device-pairing-actions">
          <button className="primary-button" type="button" onClick={() => void startOffer()} disabled={busy}>
            <KeyRound size={15} /> Start key exchange
          </button>
          <button type="button" onClick={() => { setMode('join'); setStage('idle'); setError(''); setStatus('') }} disabled={busy}>
            Join another computer&apos;s exchange
          </button>
        </div>
      ) : (
        <div className="device-pairing-workflow">
          <div className="device-pairing-stage">
            <span>Exchange ID</span><code>{exchangeId || 'Not started'}</code>
          </div>
          {peerDeviceId && <div className="device-pairing-stage"><span>Approved peer</span><code>{peerDeviceId}</code></div>}

          {mode === 'join' && stage === 'idle' && (
            <>
              <label className="device-pairing-field">Paste the offer from the other computer
                <textarea value={incomingMessage} onChange={(event) => setIncomingMessage(event.target.value)} rows={6} maxLength={65536} disabled={busy} />
              </label>
              <button className="primary-button" type="button" onClick={() => void joinOffer()} disabled={busy || !incomingMessage.trim()}>Authenticate offer and create response</button>
            </>
          )}

          {stage !== 'idle' && stage !== 'complete' && (
            <>
              <label className="device-pairing-field">{outgoingLabel}
                <textarea value={outgoingMessage} readOnly rows={6} />
              </label>
              <button type="button" onClick={() => void copyMessage(outgoingMessage).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Unable to copy message.'))} disabled={busy || !outgoingMessage}>
                <Copy size={14} /> Copy message
              </button>
            </>
          )}

          {mode === 'offer' && stage === 'offer-created' && (
            <label className="device-pairing-field">Paste the response from the other computer
              <textarea value={incomingMessage} onChange={(event) => setIncomingMessage(event.target.value)} rows={5} maxLength={65536} disabled={busy} />
              <button className="primary-button" type="button" onClick={() => void acceptResponse()} disabled={busy || !incomingMessage.trim()}>Verify response and create confirmation</button>
            </label>
          )}

          {mode === 'join' && stage === 'response-created' && (
            <label className="device-pairing-field">Paste the confirmation from the initiating computer
              <textarea value={incomingMessage} onChange={(event) => setIncomingMessage(event.target.value)} rows={5} maxLength={65536} disabled={busy} />
              <button className="primary-button" type="button" onClick={() => void completeResponse()} disabled={busy || !incomingMessage.trim()}>Verify confirmation and store keys</button>
            </label>
          )}

          {mode === 'offer' && stage === 'confirmation-created' && (
            <label className="device-pairing-field">Paste the acknowledgement from the other computer
              <textarea value={incomingMessage} onChange={(event) => setIncomingMessage(event.target.value)} rows={5} maxLength={65536} disabled={busy} />
              <button className="primary-button" type="button" onClick={() => void verifyAcknowledgement()} disabled={busy || !incomingMessage.trim()}>Verify acknowledgement and store keys</button>
            </label>
          )}

          {stage === 'acknowledgement-created' && (
            <p className="user-success-message"><ShieldCheck size={15} /> Keys stored on this computer. The other computer must verify this acknowledgement to store its matching keys.</p>
          )}

          {stage === 'complete' && (
            <p className="user-success-message"><ShieldCheck size={15} /> Key exchange completed. LAN network transport is still disabled.</p>
          )}

          <button type="button" onClick={() => void cancel()} disabled={busy}><X size={14} /> Cancel / close exchange</button>
        </div>
      )}
    </section>
  )
}
