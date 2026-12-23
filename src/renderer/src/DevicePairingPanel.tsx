import { useState } from 'react'
import { Copy, Link2, Plus, ShieldCheck, X } from 'lucide-react'

type PairingMode = 'idle' | 'offer' | 'join'
type PairingStage =
  | 'idle'
  | 'offer-created'
  | 'response-created'
  | 'response-accepted'
  | 'confirmation-created'
  | 'acknowledgement-created'
  | 'complete'

function parsePairingMessage(value: string, label: string): unknown {
  if (!value.trim() || new TextEncoder().encode(value).length > 64 * 1024) {
    throw new Error(label + ' is empty or too large.')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error(label + ' is not valid JSON. Paste the complete message.')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(label + ' must be a JSON object.')
  }
  return parsed
}

export default function DevicePairingPanel({
  onRefresh
}: {
  onRefresh: () => Promise<void>
}): React.JSX.Element {
  const [mode, setMode] = useState<PairingMode>('idle')
  const [stage, setStage] = useState<PairingStage>('idle')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [offerId, setOfferId] = useState('')
  const [expiresAt, setExpiresAt] = useState<number | null>(null)
  const [offerCode, setOfferCode] = useState('')
  const [offerInput, setOfferInput] = useState('')
  const [codeInput, setCodeInput] = useState('')
  const [incomingMessage, setIncomingMessage] = useState('')
  const [outgoingMessage, setOutgoingMessage] = useState('')
  const [peerFingerprint, setPeerFingerprint] = useState('')
  const [confirmedFingerprint, setConfirmedFingerprint] = useState('')
  const [peerDeviceName, setPeerDeviceName] = useState('')

  const reset = (): void => {
    setMode('idle')
    setStage('idle')
    setOfferId('')
    setExpiresAt(null)
    setOfferCode('')
    setOfferInput('')
    setCodeInput('')
    setIncomingMessage('')
    setOutgoingMessage('')
    setPeerFingerprint('')
    setConfirmedFingerprint('')
    setPeerDeviceName('')
    setError('')
    setMessage('')
  }

  const startOffer = async (): Promise<void> => {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const result = await window.api.createSyncPairingOffer()
      setMode('offer')
      setStage('offer-created')
      setOfferId(result.offer.offer.offerId)
      setExpiresAt(result.expiresAt)
      setOfferCode(result.pairingCode)
      setOutgoingMessage(JSON.stringify(result.offer, null, 2))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to create a pairing offer')
    } finally {
      setBusy(false)
    }
  }

  const createResponse = async (): Promise<void> => {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const offer = parsePairingMessage(offerInput, 'Pairing offer')
      const offerRecord = offer as { offer?: { offerId?: unknown } }
      const id = offerRecord.offer?.offerId
      if (typeof id !== 'string') throw new Error('Pairing offer identifier is missing.')
      const result = await window.api.createSyncPairingResponse({
        offer,
        pairingCode: codeInput.trim()
      })
      setMode('join')
      setStage('response-created')
      setOfferId(id)
      setExpiresAt(result.expiresAt)
      setPeerFingerprint(result.peer.keyFingerprint)
      setOutgoingMessage(JSON.stringify(result.response, null, 2))
      setOfferInput('')
      setCodeInput('')
      setMessage('Response created. Verify the other computer fingerprint before sending the next message.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to respond to the pairing offer')
    } finally {
      setBusy(false)
    }
  }

  const acceptResponse = async (): Promise<void> => {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const response = parsePairingMessage(incomingMessage, 'Pairing response')
      const result = await window.api.acceptSyncPairingResponse({ offerId, response })
      setPeerFingerprint(result.peer.keyFingerprint)
      setStage('response-accepted')
      setIncomingMessage('')
      setConfirmedFingerprint('')
      setMessage('Response authenticated. Compare the full fingerprint with the other computer before creating the confirmation.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to verify the pairing response')
    } finally {
      setBusy(false)
    }
  }

  const confirmPeerFingerprint = async (): Promise<void> => {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const confirmation = await window.api.confirmSyncPairingPeerFingerprint({
        offerId,
        confirmedFingerprint: confirmedFingerprint.trim()
      })
      setOutgoingMessage(JSON.stringify(confirmation, null, 2))
      setStage('confirmation-created')
      setConfirmedFingerprint('')
      setMessage('Fingerprint confirmed. Send the confirmation JSON to the other computer.')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Fingerprint confirmation failed')
    } finally {
      setBusy(false)
    }
  }

  const verifyConfirmation = async (): Promise<void> => {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const confirmation = parsePairingMessage(incomingMessage, 'Pairing confirmation')
      const result = await window.api.verifySyncPairingConfirmation({
        offerId,
        confirmation,
        deviceName: peerDeviceName.trim(),
        confirmedFingerprint: confirmedFingerprint.trim()
      })
      setOutgoingMessage(JSON.stringify(result.acknowledgement, null, 2))
      setStage('acknowledgement-created')
      setIncomingMessage('')
      setConfirmedFingerprint('')
      setMessage('Identity verified. The other computer is registered as pending approval. Send the acknowledgement JSON back.')
      await onRefresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to verify the pairing confirmation')
    } finally {
      setBusy(false)
    }
  }

  const completePairing = async (): Promise<void> => {
    setBusy(true)
    setError('')
    setMessage('')
    try {
      const acknowledgement = parsePairingMessage(incomingMessage, 'Pairing acknowledgement')
      await window.api.completeSyncPairing({
        offerId,
        acknowledgement,
        deviceName: peerDeviceName.trim(),
        confirmedFingerprint: confirmedFingerprint.trim()
      })
      setStage('complete')
      setIncomingMessage('')
      setConfirmedFingerprint('')
      setMessage('Pairing exchange completed. The new device is pending administrator approval on this computer.')
      await onRefresh()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to complete device pairing')
    } finally {
      setBusy(false)
    }
  }

  const cancelPairing = async (): Promise<void> => {
    setBusy(true)
    try {
      if (offerId) await window.api.cancelSyncPairing(offerId)
      reset()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to clear pairing session')
    } finally {
      setBusy(false)
    }
  }

  const copyText = async (value: string, label: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value)
      setMessage(label + ' copied.')
      setError('')
    } catch {
      setError('Clipboard access failed. Select and copy the text manually.')
    }
  }

  const active = stage !== 'idle'
  const needsPeerFingerprint = stage === 'response-created' || stage === 'response-accepted' || stage === 'confirmation-created'
  const incomingLabel = mode === 'offer'
    ? stage === 'offer-created' ? 'Paste the response JSON from the other computer' : 'Paste the acknowledgement JSON from the other computer'
    : 'Paste the confirmation JSON from the other computer'
  const outgoingLabel = mode === 'offer'
    ? stage === 'offer-created' ? 'Pairing offer JSON' : 'Confirmation JSON'
    : stage === 'response-created' ? 'Pairing response JSON' : 'Acknowledgement JSON'

  return (
    <section className="panel user-list-panel device-pairing-panel">
      <div className="user-section-heading"><Link2 size={18} /><h3>Pair another computer</h3></div>
      <p className="user-empty-state">
        Pairing uses a short-lived one-time code and authenticated device identities. Exchange the JSON messages manually through a private channel; share the one-time code separately from the offer. No business data is transferred during pairing.
      </p>
      {error && <div className="database-error" role="alert">{error}</div>}
      {message && <p className="user-success-message" role="status">{message}</p>}

      {mode === 'idle' ? (
        <div className="user-row-actions">
          <button type="button" onClick={() => void startOffer()} disabled={busy}><Plus size={15} /> Create offer on this computer</button>
          <button type="button" onClick={() => { setMode('join'); setStage('idle'); setError(''); setMessage('') }} disabled={busy}><Link2 size={15} /> Join using another computer's offer</button>
        </div>
      ) : (
        <div className="device-pairing-workflow">
          <div className="user-row-actions">
            <span><strong>{mode === 'offer' ? 'Offer this computer' : 'Join another computer'}</strong></span>
            <button type="button" onClick={() => void cancelPairing()} disabled={busy}><X size={14} /> Cancel pairing</button>
          </div>

          {mode === 'join' && stage === 'idle' && (
            <>
              <label className="device-pairing-field">Pairing offer JSON
                <textarea value={offerInput} onChange={(event) => setOfferInput(event.target.value)} rows={6} maxLength={65536} placeholder="Paste the complete offer JSON here" disabled={busy} />
              </label>
              <label className="device-pairing-field">One-time pairing code
                <input type="text" value={codeInput} onChange={(event) => setCodeInput(event.target.value)} maxLength={64} autoComplete="off" placeholder="Enter the code shared separately" disabled={busy} />
              </label>
              <button className="primary-button" type="button" onClick={() => void createResponse()} disabled={busy || !offerInput.trim() || !codeInput.trim()}>Create authenticated response</button>
            </>
          )}

          {mode === 'offer' && stage === 'offer-created' && (
            <>
              <p className="user-empty-state">Offer expires: {expiresAt ? new Date(expiresAt).toLocaleString() : '—'}. Keep this window open until pairing finishes.</p>
              <label className="device-pairing-field">{outgoingLabel}
                <textarea value={outgoingMessage} readOnly rows={6} />
              </label>
              <button type="button" onClick={() => void copyText(outgoingMessage, 'Offer JSON')} disabled={busy}><Copy size={14} /> Copy offer JSON</button>
              <label className="device-pairing-field">One-time pairing code (send separately)
                <input type="text" value={offerCode} readOnly />
              </label>
              <button type="button" onClick={() => void copyText(offerCode, 'One-time code')} disabled={busy}><Copy size={14} /> Copy one-time code</button>
              <label className="device-pairing-field">{incomingLabel}
                <textarea value={incomingMessage} onChange={(event) => setIncomingMessage(event.target.value)} rows={5} maxLength={65536} placeholder="Paste the response JSON here" disabled={busy} />
              </label>
              <button className="primary-button" type="button" onClick={() => void acceptResponse()} disabled={busy || !incomingMessage.trim()}>Verify response</button>
            </>
          )}

          {mode === 'join' && stage === 'response-created' && (
            <>
              <p className="user-empty-state">Offer expires: {expiresAt ? new Date(expiresAt).toLocaleString() : '—'}. Compare the peer fingerprint below with the local fingerprint shown on the offer computer's Registered Devices panel, using a separate trusted channel.</p>
              <p><strong>Peer device fingerprint</strong></p>
              <code className="device-pairing-fingerprint">{peerFingerprint}</code>
              <label className="device-pairing-field">Peer device name on this computer
                <input value={peerDeviceName} onChange={(event) => setPeerDeviceName(event.target.value)} maxLength={80} placeholder="e.g. Front office computer" disabled={busy} />
              </label>
              <label className="device-pairing-field">Confirm the full fingerprint after checking it out of band
                <input value={confirmedFingerprint} onChange={(event) => setConfirmedFingerprint(event.target.value)} maxLength={64} placeholder="Paste the verified 64-character fingerprint" disabled={busy} />
              </label>
              <label className="device-pairing-field">{outgoingLabel}
                <textarea value={outgoingMessage} readOnly rows={6} />
              </label>
              <button type="button" onClick={() => void copyText(outgoingMessage, 'Response JSON')} disabled={busy}><Copy size={14} /> Copy response JSON</button>
              <label className="device-pairing-field">{incomingLabel}
                <textarea value={incomingMessage} onChange={(event) => setIncomingMessage(event.target.value)} rows={5} maxLength={65536} placeholder="Paste the confirmation JSON here" disabled={busy} />
              </label>
              <button className="primary-button" type="button" onClick={() => void verifyConfirmation()} disabled={busy || !incomingMessage.trim() || !peerDeviceName.trim() || confirmedFingerprint.trim().length !== 64}>Verify confirmation and create acknowledgement</button>
            </>
          )}

          {mode === 'offer' && stage === 'response-accepted' && (
            <>
              <p className="user-empty-state">Compare this peer fingerprint with the local fingerprint shown as “This computer” on the other computer's Registered Devices panel, using a separate trusted channel.</p>
              <p><strong>Peer device fingerprint</strong></p>
              <code className="device-pairing-fingerprint">{peerFingerprint}</code>
              <label className="device-pairing-field">Peer device name on this computer
                <input value={peerDeviceName} onChange={(event) => setPeerDeviceName(event.target.value)} maxLength={80} placeholder="e.g. Back office computer" disabled={busy} />
              </label>
              <label className="device-pairing-field">Confirm the full fingerprint after checking it out of band
                <input value={confirmedFingerprint} onChange={(event) => setConfirmedFingerprint(event.target.value)} maxLength={64} placeholder="Paste the verified 64-character fingerprint" disabled={busy} />
              </label>
              <button className="primary-button" type="button" onClick={() => void confirmPeerFingerprint()} disabled={busy || confirmedFingerprint.trim().length !== 64}>Confirm fingerprint and create confirmation</button>
            </>
          )}

          {mode === 'offer' && stage === 'confirmation-created' && (
            <>
              <label className="device-pairing-field">{outgoingLabel}
                <textarea value={outgoingMessage} readOnly rows={6} />
              </label>
              <button type="button" onClick={() => void copyText(outgoingMessage, 'Confirmation JSON')} disabled={busy}><Copy size={14} /> Copy confirmation JSON</button>
              <label className="device-pairing-field">{incomingLabel}
                <textarea value={incomingMessage} onChange={(event) => setIncomingMessage(event.target.value)} rows={5} maxLength={65536} placeholder="Paste the acknowledgement JSON here" disabled={busy} />
              </label>
              <button className="primary-button" type="button" onClick={() => void completePairing()} disabled={busy || !incomingMessage.trim() || !peerDeviceName.trim() || confirmedFingerprint.trim().length !== 64}>Complete pairing</button>
            </>
          )}

          {mode === 'join' && stage === 'acknowledgement-created' && (
            <>
              <label className="device-pairing-field">{outgoingLabel}
                <textarea value={outgoingMessage} readOnly rows={6} />
              </label>
              <button type="button" onClick={() => void copyText(outgoingMessage, 'Acknowledgement JSON')} disabled={busy}><Copy size={14} /> Copy acknowledgement JSON</button>
              <p className="user-success-message">This computer has recorded the peer as pending approval. Send the acknowledgement back; then approve the peer in Registered Devices.</p>
              <button className="primary-button" type="button" onClick={() => void cancelPairing()} disabled={busy}><ShieldCheck size={15} /> Finish and clear session</button>
            </>
          )}

          {stage === 'complete' && (
            <>
              <p className="user-success-message">Pairing exchange completed. The peer is pending approval. Approve the device in Registered Devices only after the other computer has also completed pairing.</p>
              <button className="primary-button" type="button" onClick={reset} disabled={busy}>Close pairing</button>
            </>
          )}
        </div>
      )}
    </section>
  )
}
