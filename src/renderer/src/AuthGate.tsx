import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { LockKeyhole, ShieldCheck } from 'lucide-react'

type UserRole = 'admin' | 'manager' | 'cashier'
interface AuthSession { id: number; username: string; role: UserRole }
interface AuthGateProps {
  children: (session: AuthSession, logout: () => Promise<void>, locked: boolean, updateSession: (session: AuthSession) => void) => ReactNode
}

export default function AuthGate({ children }: AuthGateProps): React.JSX.Element {
  const [ready, setReady] = useState(false)
  const [setupRequired, setSetupRequired] = useState(false)
  const [adminRecoveryRequired, setAdminRecoveryRequired] = useState(false)
  const [adminRecoveryUsername, setAdminRecoveryUsername] = useState<string | null>(null)
  const [recoveryPassword, setRecoveryPassword] = useState('')
  const [confirmRecoveryPassword, setConfirmRecoveryPassword] = useState('')
  const [session, setSession] = useState<AuthSession | null>(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [locked, setLocked] = useState(false)
  const [lockPassword, setLockPassword] = useState('')
  const [lockError, setLockError] = useState('')
  const [unlocking, setUnlocking] = useState(false)

  useEffect(() => {
    let active = true
    window.api.getAuthStatus()
      .then((status) => {
        if (!active) return
        setSetupRequired(status.setupRequired)
        setAdminRecoveryRequired(Boolean(status.adminRecoveryRequired))
        setAdminRecoveryUsername(status.adminRecoveryUsername)
        if (status.adminRecoveryRequired && status.adminRecoveryLoginUsername) setUsername(status.adminRecoveryLoginUsername)
        setSession(status.session)
        setLocked(Boolean(status.locked))
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Unable to check sign-in status')
      })
      .finally(() => { if (active) setReady(true) })
    return () => { active = false }
  }, [])

  useEffect(() => {
    return window.api.onAdminRecoveryRequired((originalUsername) => {
      setAdminRecoveryRequired(true)
      setAdminRecoveryUsername(originalUsername || null)
      setRecoveryPassword('')
      setConfirmRecoveryPassword('')
      setError('')
    })
  }, [])

  useEffect(() => {
    return window.api.onSessionLocked(() => {
      setLocked(true)
      setLockPassword('')
      setLockError('')
    })
  }, [])

  useEffect(() => {
    if (!session || locked) return
    let lastReportedAt = 0
    const reportActivity = (): void => {
      const now = Date.now()
      if (now - lastReportedAt < 5000) return
      lastReportedAt = now
      void window.api.reportActivity().catch(() => undefined)
    }
    const events = ['pointerdown', 'keydown', 'mousemove', 'wheel', 'touchstart'] as const
    for (const eventName of events) window.addEventListener(eventName, reportActivity, { passive: true })
    return () => {
      for (const eventName of events) window.removeEventListener(eventName, reportActivity)
    }
  }, [session, locked])
  const updateSession = (nextSession: AuthSession): void => { setSession(nextSession) }

  const logout = async (): Promise<void> => {
    await window.api.logout()
    setSession(null)
    setLocked(false)
    setPassword('')
    setError('')
  }

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setError('')
    if (setupRequired && password !== confirmPassword) {
      setError('The passwords do not match.')
      return
    }
    setBusy(true)
    try {
      const result = setupRequired
        ? await window.api.setupAdmin({ username, password })
        : await window.api.login({ username, password })
      setSession(result.session)
      setLocked(false)
      setSetupRequired(false)
      setPassword('')
      setConfirmPassword('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Sign-in failed. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  const completeRecovery = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setError('')
    if (recoveryPassword !== confirmRecoveryPassword) {
      setError('The new passwords do not match.')
      return
    }
    setBusy(true)
    try {
      await window.api.completeAdminRecovery(recoveryPassword)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Administrator recovery could not be completed.')
    } finally {
      setBusy(false)
    }
  }

  const unlock = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    setLockError('')
    setUnlocking(true)
    try {
      await window.api.unlock(lockPassword)
      setLocked(false)
      setLockPassword('')
    } catch (reason) {
      setLockError(reason instanceof Error ? reason.message : 'Unable to unlock the application')
    } finally {
      setUnlocking(false)
    }
  }
  if (session && adminRecoveryRequired && !locked) return (
    <div className="auth-screen">
      <div className="auth-tech-floater auth-tech-floater-one" aria-hidden="true"><span>RESTORE / 02</span><i /></div>
      <div className="auth-tech-floater auth-tech-floater-two" aria-hidden="true"><span>IDENTITY</span><i /></div>
      <div className="auth-tech-floater auth-tech-floater-three" aria-hidden="true"><span>SECURE</span><i /></div>
      <div className="auth-card">
        <p className="auth-eyebrow">BROTHERHOOD TECH SOLUTION · ACCOUNT RECOVERY</p>
        <h1>Restore administrator access</h1>
        <p className="auth-description">
          Your Google account was verified and the business records were restored.
          Set a new local password for the original administrator account
          <strong> {adminRecoveryUsername || 'on this workspace'}</strong>.
          Google does not provide or transfer the old password.
        </p>
        <form className="auth-form" onSubmit={(event) => void completeRecovery(event)}>
          <label htmlFor="recovery-password">New administrator password</label>
          <input id="recovery-password" type="password" autoComplete="new-password"
            value={recoveryPassword} onChange={(event) => setRecoveryPassword(event.target.value)}
            required minLength={6} maxLength={128} placeholder="At least 6 characters" disabled={busy} autoFocus />
          <label htmlFor="recovery-confirm-password">Confirm new password</label>
          <input id="recovery-confirm-password" type="password" autoComplete="new-password"
            value={confirmRecoveryPassword} onChange={(event) => setConfirmRecoveryPassword(event.target.value)}
            required minLength={6} maxLength={128} placeholder="Re-enter the new password" disabled={busy} />
          {error && <p className="auth-error" role="alert">{error}</p>}
          <button className="auth-submit" type="submit" disabled={busy || recoveryPassword.length < 6 || confirmRecoveryPassword.length < 6}>
            {busy ? 'Securing administrator account…' : 'Restore administrator access'}
          </button>
        </form>
        <div className="auth-security-note">
          <ShieldCheck size={16} />
          <span>The temporary setup account becomes the original administrator. A new password is stored only on this computer.</span>
        </div>
      </div>
    </div>
  )

  if (session) return (
    <>
      {children(session, logout, locked, updateSession)}
      {locked && (
        <div className="auth-lock-overlay">
          <div className="auth-screen">
            <div className="auth-tech-floater auth-tech-floater-one" aria-hidden="true"><span>SYS / 01</span><i /></div>
            <div className="auth-tech-floater auth-tech-floater-two" aria-hidden="true"><span>SECURE</span><i /></div>
            <div className="auth-tech-floater auth-tech-floater-three" aria-hidden="true"><span>CORE</span><i /></div>
            <div className="auth-card">
              <p className="auth-eyebrow">BROTHERHOOD TECH SOLUTION</p>
              <h1>Application locked</h1>
              <p className="auth-description">For your security, this application was locked after a period of inactivity. Enter your password to continue.</p>
              <form className="auth-form" onSubmit={(event) => void unlock(event)}>
                <label htmlFor="auth-unlock-password">Password for {session.username}</label>
                <input id="auth-unlock-password" type="password" autoComplete="current-password"
                  value={lockPassword} onChange={(event) => setLockPassword(event.target.value)}
                  required minLength={6} maxLength={128} placeholder="Enter your password" disabled={unlocking} autoFocus />
                {lockError && <p className="auth-error" role="alert">{lockError}</p>}
                <button className="auth-submit" type="submit" disabled={unlocking || lockPassword.length < 6}>
                  {unlocking ? 'Unlocking…' : 'Unlock application'}
                </button>
              </form>
              <div className="auth-security-note">
                <LockKeyhole size={16} />
                <span>Your open page and unsaved form entries remain in place.</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  )

  return (
    <div className="auth-screen">
      <div className="auth-tech-floater auth-tech-floater-one" aria-hidden="true"><span>SYS / 01</span><i /></div>
      <div className="auth-tech-floater auth-tech-floater-two" aria-hidden="true"><span>SECURE</span><i /></div>
      <div className="auth-tech-floater auth-tech-floater-three" aria-hidden="true"><span>CORE</span><i /></div>
      <div className="auth-card">
        <p className="auth-eyebrow">BROTHERHOOD TECH SOLUTION</p>
        <h1>{setupRequired ? 'Set up your administrator' : 'Welcome back'}</h1>
        <p className="auth-description">
          {setupRequired
            ? 'Create the first administrator account to secure this local system.'
            : adminRecoveryRequired
              ? 'Sign in with the temporary administrator account you created on this computer. You will then restore the original administrator access.'
              : 'Sign in to continue to Brotherhood Tech Solution.'}
        </p>
        {!ready ? (
          <div className="auth-loading">Checking secure sign-in…</div>
        ) : (
          <form className="auth-form" onSubmit={(event) => void submit(event)}>
            <label htmlFor="auth-username">Username</label>
            <input id="auth-username" autoComplete="username" value={username}
              onChange={(event) => setUsername(event.target.value)} required minLength={3} maxLength={32}
              pattern={'[A-Za-z0-9._\\x2d]+'} placeholder="Enter username" disabled={busy} />
            <label htmlFor="auth-password">Password</label>
            <input id="auth-password" type="password" autoComplete={setupRequired ? 'new-password' : 'current-password'}
              value={password} onChange={(event) => setPassword(event.target.value)} required minLength={6}
              maxLength={128} placeholder="At least 6 characters" disabled={busy} />
            {setupRequired && (
              <>
                <label htmlFor="auth-confirm-password">Confirm password</label>
                <input id="auth-confirm-password" type="password" autoComplete="new-password"
                  value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)}
                  required minLength={6} maxLength={128} placeholder="Re-enter password" disabled={busy} />
              </>
            )}
            {error && <p className="auth-error" role="alert">{error}</p>}
            <button className="auth-submit" type="submit" disabled={!ready || busy}>
              {busy ? 'Please wait…' : setupRequired ? 'Create administrator account' : 'Sign in'}
            </button>
          </form>
        )}
        <div className="auth-security-note">
          {setupRequired ? <ShieldCheck size={16} /> : <LockKeyhole size={16} />}
          <span>{setupRequired ? 'Passwords are securely hashed on this device.' : 'Your session is managed locally on this device.'}</span>
        </div>
      </div>
    </div>
  )
}
