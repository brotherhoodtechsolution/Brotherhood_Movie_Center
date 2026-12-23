import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { Cpu, LockKeyhole, ShieldCheck } from 'lucide-react'

type UserRole = 'admin' | 'manager' | 'cashier'
interface AuthSession { id: number; username: string; role: UserRole }
interface AuthGateProps {
  children: (session: AuthSession, logout: () => Promise<void>) => ReactNode
}

export default function AuthGate({ children }: AuthGateProps): React.JSX.Element {
  const [ready, setReady] = useState(false)
  const [setupRequired, setSetupRequired] = useState(false)
  const [session, setSession] = useState<AuthSession | null>(null)
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    let active = true
    window.api.getAuthStatus()
      .then((status) => {
        if (!active) return
        setSetupRequired(status.setupRequired)
        setSession(status.session)
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Unable to check sign-in status')
      })
      .finally(() => { if (active) setReady(true) })
    return () => { active = false }
  }, [])

  const logout = async (): Promise<void> => {
    await window.api.logout()
    setSession(null)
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
      setSetupRequired(false)
      setPassword('')
      setConfirmPassword('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Sign-in failed. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  if (session) return <>{children(session, logout)}</>

  return (
    <div className="auth-screen">
      <div className="auth-tech-floater auth-tech-floater-one" aria-hidden="true"><span>SYS / 01</span><i /></div>
      <div className="auth-tech-floater auth-tech-floater-two" aria-hidden="true"><span>SECURE</span><i /></div>
      <div className="auth-tech-floater auth-tech-floater-three" aria-hidden="true"><span>CORE</span><i /></div>
      <div className="auth-card">
        <div className="auth-brand-mark"><Cpu size={30} /></div>
        <p className="auth-eyebrow">BROTHERHOOD TECH SOLUTION</p>
        <h1>{setupRequired ? 'Set up your administrator' : 'Welcome back'}</h1>
        <p className="auth-description">
          {setupRequired
            ? 'Create the first administrator account to secure this local system.'
            : 'Sign in to continue to Brotherhood Tech Solution.'}
        </p>
        {!ready ? (
          <div className="auth-loading">Checking secure sign-in…</div>
        ) : (
          <form className="auth-form" onSubmit={(event) => void submit(event)}>
            <label htmlFor="auth-username">Username</label>
            <input id="auth-username" autoComplete="username" value={username}
              onChange={(event) => setUsername(event.target.value)} required minLength={3} maxLength={32}
              pattern="[A-Za-z0-9._-]+" placeholder="Enter username" disabled={busy} />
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
