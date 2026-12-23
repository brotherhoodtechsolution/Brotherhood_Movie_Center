import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { KeyRound, Plus, RefreshCw, ShieldCheck, Users } from 'lucide-react'

type Role = 'admin' | 'manager' | 'cashier'
interface UserRow { id: number; username: string; role: Role; isActive: number; createdAt: string }

const descriptions: Record<Role, string> = {
  admin: 'Full access, including user accounts and system settings.',
  manager: 'Manage transactions, accounting, unpaid bills, and reports.',
  cashier: 'Record income and expenses and view permitted records.'
}

export default function UserManagement(): React.JSX.Element {
  const [users, setUsers] = useState<UserRow[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<Role>('cashier')
  const [resetId, setResetId] = useState<number | null>(null)
  const [newPassword, setNewPassword] = useState('')

  const loadUsers = useCallback(async (): Promise<void> => {
    try { setUsers(await window.api.getUsers()); setError('') }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to load accounts') }
    finally { setLoading(false) }
  }, [])

  useEffect(() => {
    let active = true
    window.api.getUsers()
      .then((result) => {
        if (active) {
          setUsers(result)
          setError('')
        }
      })
      .catch((reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Unable to load accounts')
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => { active = false }
  }, [])

  const createUser = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault(); setBusy(true); setError(''); setMessage('')
    try {
      await window.api.createUser({ username, password, role })
      setUsername(''); setPassword(''); setRole('cashier')
      setMessage('Account created successfully.')
      await loadUsers()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to create account') }
    finally { setBusy(false) }
  }

  const updateUser = async (user: UserRow, nextRole: Role, isActive: boolean): Promise<void> => {
    setBusy(true); setError(''); setMessage('')
    try {
      await window.api.updateUser({ id: user.id, role: nextRole, isActive })
      setMessage('Account updated.')
      await loadUsers()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to update account') }
    finally { setBusy(false) }
  }

  const resetPassword = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault()
    if (resetId === null) return
    setBusy(true); setError(''); setMessage('')
    try {
      await window.api.resetUserPassword({ id: resetId, password: newPassword })
      setResetId(null); setNewPassword(''); setMessage('Password reset successfully.')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to reset password') }
    finally { setBusy(false) }
  }

  return (
    <div className="user-management-page">
      <section className="user-management-intro">
        <ShieldCheck size={25} />
        <div><h2>User accounts & permissions</h2><p>Administrator access is required to manage accounts and roles.</p></div>
        <button className="user-refresh-button" onClick={() => { setLoading(true); void loadUsers() }} disabled={loading}><RefreshCw size={15} /> Refresh</button>
      </section>
      <section className="panel user-create-panel">
        <div className="user-section-heading"><Plus size={18} /><h3>Create account</h3></div>
        <form className="user-create-form" onSubmit={(event) => void createUser(event)}>
          <label>Username<input value={username} onChange={(event) => setUsername(event.target.value)} minLength={3} maxLength={32} pattern="[A-Za-z0-9._-]+" required placeholder="e.g. cashier01" disabled={busy} /></label>
          <label>Temporary password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} minLength={10} maxLength={128} required placeholder="At least 10 characters" disabled={busy} /></label>
          <label>Role<select value={role} onChange={(event) => setRole(event.target.value as Role)} disabled={busy}><option value="cashier">Cashier</option><option value="manager">Manager</option><option value="admin">Administrator</option></select></label>
          <button className="primary-button" type="submit" disabled={busy}><Plus size={16} /> Create account</button>
        </form>
        <div className="user-role-guidance">{(Object.keys(descriptions) as Role[]).map((item) => <p key={item}><strong>{item.toUpperCase()}</strong> — {descriptions[item]}</p>)}</div>
      </section>
      {error && <div className="database-error" role="alert">{error}</div>}
      {message && <p className="user-success-message" role="status">{message}</p>}
      <section className="panel user-list-panel">
        <div className="user-section-heading"><Users size={18} /><h3>Registered accounts</h3><span>{users.length} total</span></div>
        {loading ? <p className="user-empty-state">Loading accounts…</p> : users.length === 0 ? <p className="user-empty-state">No accounts found.</p> : (
          <div className="user-table-wrap"><table className="user-table"><thead><tr><th>Username</th><th>Role</th><th>Status</th><th>Created</th><th>Actions</th></tr></thead><tbody>
            {users.map((user) => <tr key={user.id}>
              <td><strong>{user.username}</strong></td>
              <td><select value={user.role} disabled={busy} onChange={(event) => void updateUser(user, event.target.value as Role, user.isActive === 1)}><option value="admin">Administrator</option><option value="manager">Manager</option><option value="cashier">Cashier</option></select></td>
              <td><span className={user.isActive === 1 ? 'user-status-active' : 'user-status-disabled'}>{user.isActive === 1 ? 'Active' : 'Disabled'}</span></td>
              <td>{user.createdAt ? new Date(user.createdAt.replace(' ', 'T') + 'Z').toLocaleDateString() : '—'}</td>
              <td><div className="user-row-actions"><button onClick={() => { setResetId(user.id); setNewPassword('') }} disabled={busy}><KeyRound size={14} /> Reset password</button><button onClick={() => void updateUser(user, user.role, user.isActive !== 1)} disabled={busy}>{user.isActive === 1 ? 'Disable' : 'Enable'}</button></div></td>
            </tr>)}
          </tbody></table></div>
        )}
      </section>
      {resetId !== null && <div className="user-modal-backdrop"><form className="user-reset-modal" onSubmit={(event) => void resetPassword(event)}><h3>Reset account password</h3><p>Set a new password for {users.find((user) => user.id === resetId)?.username ?? 'this account'}.</p><label>New password<input type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} minLength={10} maxLength={128} required autoFocus /></label><div><button type="button" onClick={() => setResetId(null)} disabled={busy}>Cancel</button><button className="primary-button" type="submit" disabled={busy}>Save password</button></div></form></div>}
    </div>
  )
}
