import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { KeyRound, Plus, RefreshCw, ShieldCheck, Users } from 'lucide-react'
import DevicePairingPanel from './DevicePairingPanel'
import LanKeyExchangePanel from './LanKeyExchangePanel'

type Role = 'admin' | 'manager' | 'cashier'
interface UserRow { id: number; username: string; role: Role; isActive: number; createdAt: string }
interface DeviceRow {
  deviceId: string
  deviceName: string
  registeredAt: string
  lastSeenAt: string | null
  deviceStatus: string
  isLocalDevice: number
  syncStatus: string | null
  credentialId: string | null
  credentialStatus: 'pending' | 'active' | 'revoked' | null
  keyFingerprint: string | null
  lastAuthenticatedAt: string | null
}

const descriptions: Record<Role, string> = {
  admin: 'Full access, including user accounts and system settings.',
  manager: 'Manage transactions, accounting, unpaid bills, and reports.',
  cashier: 'Record income and expenses and view permitted records.'
}

export default function UserManagement(): React.JSX.Element {
  const [users, setUsers] = useState<UserRow[]>([])
  const [devices, setDevices] = useState<DeviceRow[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [role, setRole] = useState<Role>('cashier')
  const [resetId, setResetId] = useState<number | null>(null)
  const [newPassword, setNewPassword] = useState('')

  const loadManagementData = useCallback(async (): Promise<void> => {
    try {
      const [accounts, registeredDevices] = await Promise.all([
        window.api.getUsers(),
        window.api.getSyncDevices()
      ])
      setUsers(accounts)
      setDevices(registeredDevices)
      setError('')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to load users and devices')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void Promise.resolve().then(loadManagementData)
  }, [loadManagementData])

  const createUser = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault(); setBusy(true); setError(''); setMessage('')
    try {
      await window.api.createUser({ username, password, role })
      setUsername(''); setPassword(''); setRole('cashier')
      setMessage('Account created successfully.')
      await loadManagementData()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to create account') }
    finally { setBusy(false) }
  }

  const updateUser = async (user: UserRow, nextRole: Role, isActive: boolean): Promise<void> => {
    setBusy(true); setError(''); setMessage('')
    try {
      await window.api.updateUser({ id: user.id, role: nextRole, isActive })
      setMessage('Account updated.')
      await loadManagementData()
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Unable to update account') }
    finally { setBusy(false) }
  }

  const approveDevice = async (device: DeviceRow): Promise<void> => {
    if (!device.credentialId || device.credentialStatus !== 'pending') return
    setBusy(true); setError(''); setMessage('')
    try {
      await window.api.approveSyncDevice(device.credentialId)
      setMessage(`Approved device: ${device.deviceName}`)
      await loadManagementData()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to approve device')
    } finally {
      setBusy(false)
    }
  }

  const revokeRegisteredDevice = async (device: DeviceRow): Promise<void> => {
    if (device.isLocalDevice === 1 || device.deviceStatus === 'revoked') return
    if (!window.confirm(`Revoke access for "${device.deviceName}"? This cannot be undone.`)) return
    const reason = window.prompt('Enter a reason for revoking this device:')
    if (!reason?.trim()) return
    setBusy(true); setError(''); setMessage('')
    try {
      await window.api.revokeSyncDevice({ deviceId: device.deviceId, reason: reason.trim() })
      setMessage(`Revoked device: ${device.deviceName}`)
      await loadManagementData()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to revoke device')
    } finally {
      setBusy(false)
    }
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
        <button className="user-refresh-button" onClick={() => { setLoading(true); void loadManagementData() }} disabled={loading || busy}><RefreshCw size={15} /> Refresh</button>
      </section>
      <section className="panel user-create-panel">
        <div className="user-section-heading"><Plus size={18} /><h3>Create account</h3></div>
        <form className="user-create-form" onSubmit={(event) => void createUser(event)}>
          <label>Username<input value={username} onChange={(event) => setUsername(event.target.value)} minLength={3} maxLength={32} pattern="[A-Za-z0-9._-]+" required placeholder="e.g. cashier01" disabled={busy} /></label>
          <label>Temporary password<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} minLength={6} maxLength={128} required placeholder="At least 6 characters" disabled={busy} /></label>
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
      <section className="panel user-list-panel device-management-panel">
        <div className="user-section-heading"><ShieldCheck size={18} /><h3>Registered devices</h3><span>{devices.length} total</span></div>
        <p className="user-empty-state">Review devices registered on this computer. Use the pairing wizard below to add another computer; each side must approve its pending device.</p>
        {loading ? <p className="user-empty-state">Loading devices…</p> : devices.length === 0 ? (
          <p className="user-empty-state">No paired or registered devices.</p>
        ) : (
          <div className="user-table-wrap"><table className="user-table"><thead><tr><th>Device</th><th>Trust</th><th>Sync state</th><th>Last authenticated</th><th>Actions</th></tr></thead><tbody>
            {devices.map((device) => <tr key={device.deviceId}>
              <td><strong>{device.deviceName || 'Unnamed device'}</strong>{device.isLocalDevice === 1 && <span className="user-status-active"> This computer</span>}<small style={{ display: 'block', opacity: 0.7 }}>{device.deviceId}</small>{device.keyFingerprint && <small className="device-key-fingerprint">Key fingerprint: {device.keyFingerprint}</small>}</td>
              <td><span className={device.deviceStatus === 'active' ? 'user-status-active' : 'user-status-disabled'}>{device.deviceStatus.replaceAll('_', ' ')}{device.credentialStatus ? ` · ${device.credentialStatus} key` : ''}</span></td>
              <td>{device.syncStatus?.replaceAll('_', ' ') ?? 'Not synced'}</td>
              <td>{device.lastAuthenticatedAt ? new Date(device.lastAuthenticatedAt).toLocaleString() : device.lastSeenAt ? new Date(device.lastSeenAt).toLocaleString() : '—'}</td>
              <td><div className="user-row-actions">
                {device.deviceStatus === 'pending_approval' && device.credentialStatus === 'pending' && device.credentialId && <button onClick={() => void approveDevice(device)} disabled={busy}>Approve</button>}
                {device.isLocalDevice !== 1 && device.deviceStatus !== 'revoked' && <button onClick={() => void revokeRegisteredDevice(device)} disabled={busy}>Revoke</button>}
              </div></td>
            </tr>)}
          </tbody></table></div>
        )}
      </section>
      <DevicePairingPanel onRefresh={loadManagementData} />
      <LanKeyExchangePanel />
      {resetId !== null && <div className="user-modal-backdrop"><form className="user-reset-modal" onSubmit={(event) => void resetPassword(event)}><h3>Reset account password</h3><p>Set a new password for {users.find((user) => user.id === resetId)?.username ?? 'this account'}.</p><label>New password<input type="password" value={newPassword} onChange={(event) => setNewPassword(event.target.value)} minLength={6} maxLength={128} required autoFocus /></label><div><button type="button" onClick={() => setResetId(null)} disabled={busy}>Cancel</button><button className="primary-button" type="submit" disabled={busy}>Save password</button></div></form></div>}
    </div>
  )
}
