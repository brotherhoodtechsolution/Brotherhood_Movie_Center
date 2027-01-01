import { dialog, app, safeStorage, type IpcMainInvokeEvent } from 'electron'
import Database from 'better-sqlite3'
import { readFile, copyFile, rm } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { isValidEthiopianDate } from '../../shared/ethiopian-calendar'
import { getYearlyMonthlySummary } from './yearly-report'
import {
  closeDatabase,
  getDatabase,
  getDatabasePath
} from './connection'
import { registerAuthHandlers, requireRole, getCurrentAuthSessionChallengeId } from '../auth'
import { is } from '@electron-toolkit/utils'
import { registerSecureIpcHandler } from '../ipc-security'
import { runMigrations } from './migrations'
import { captureLocalSyncIdentity, restoreLocalSyncIdentity, type LocalSyncIdentitySnapshot } from './sync-device-identity'
import { normalizeFreshStartSmtpConfig, verifyFreshStartSmtpConfig, sendFreshStartVerificationEmail } from '../fresh-start-email'
import { verifyPassword } from '../auth-security'
import { fingerprintFreshStartDatabase, type FreshStartChallengeScope } from '../fresh-start-email-verification'
import { freshStartEmailVerification } from '../fresh-start-email-verification-state'
import { randomUUID } from 'node:crypto'
import { getGoogleDriveAutomaticAccessToken } from './sync-google-drive-token-provider'
import { reconcileGoogleDriveAccountDeviceRegistry } from './sync-google-drive-account-device-registry'
import { inspectGoogleDriveWorkspaceReset } from './sync-google-drive-workspace-reset-coordinator'
import { createGoogleDriveWorkspaceResetRegistryDigest, signLocalGoogleDriveWorkspaceResetRecord, verifyGoogleDriveWorkspaceResetRecordWithDeviceRegistryReadOnly } from './sync-google-drive-workspace-reset-signature'
import { assertValidGoogleDriveWorkspaceResetRecord, type GoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-generation'
import { publishGoogleDriveWorkspaceResetRecord } from './sync-google-drive-workspace-reset-transport'
import { markLocalGoogleDriveWorkspaceResetPending, readLocalGoogleDriveWorkspaceResetState, beginLocalGoogleDriveBusinessWrite } from './sync-google-drive-workspace-reset-local-state'

const requiredBackupColumns = {
  business_days: ['id', 'ethiopian_year', 'ethiopian_month', 'ethiopian_day', 'sync_id', 'version', 'updated_at'],
  daily_transactions: ['id', 'business_day_id', 'entry_order', 'category', 'unit', 'price', 'customer_name', 'amount_paid', 'sync_id', 'version', 'updated_at', 'deleted_at'],
  daily_expenses: ['id', 'business_day_id', 'entry_order', 'used_for', 'cost', 'sync_id', 'version', 'updated_at', 'deleted_at'],
  business_profile: ['id', 'business_name', 'phone', 'email', 'address', 'registration_number', 'logo_path', 'sync_id', 'version', 'updated_at'],
  app_settings: ['setting_key', 'setting_value'],
  users: ['id', 'username', 'password_hash', 'role', 'app_role', 'is_active'],
  audit_logs: ['id', 'user_id', 'action', 'entity', 'entity_id', 'details', 'sync_id', 'device_id'],
  bill_payments: ['id', 'transaction_id', 'amount', 'paid_at'],
  schema_migrations: ['version', 'name', 'applied_at'],
  devices: ['id', 'device_name', 'registered_at', 'last_seen_at', 'status'],
  sync_queue: ['id', 'device_id', 'entity_type', 'entity_sync_id', 'operation', 'payload', 'sync_status', 'retry_count', 'last_error'],
  sync_state: ['device_id', 'last_sync_at', 'last_server_sequence', 'sync_status'],
  sync_conflicts: ['id', 'business_day_sync_id', 'local_version', 'server_version', 'local_payload', 'server_payload', 'detected_at', 'resolution_status', 'resolved_by', 'resolved_at'],
  record_versions: ['id', 'entity_type', 'entity_sync_id', 'version', 'device_id', 'changed_at']
} as const

function validateBackupSchema(database: Database.Database): void {
  const tables = new Set(
    (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
      .map((table) => table.name)
  )
  const missingTables = Object.keys(requiredBackupColumns).filter((table) => !tables.has(table))
  if (missingTables.length) {
    throw new Error('Incomplete Brotherhood Movie Center backup. Missing tables: ' + missingTables.join(', '))
  }

  for (const [table, requiredColumns] of Object.entries(requiredBackupColumns)) {
    const columns = new Set(
      (database.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[])
        .map((column) => column.name)
    )
    const missingColumns = requiredColumns.filter((column) => !columns.has(column))
    if (missingColumns.length) {
      throw new Error(`Incomplete Brotherhood Movie Center backup. Table "${table}" is missing columns: ${missingColumns.join(', ')}`)
    }
  }

  const migrationVersions = new Set(
    (database.prepare('SELECT version FROM schema_migrations').all() as { version: number }[])
      .map((migration) => migration.version)
  )
  const missingMigrations = [1, 2, 3].filter((version) => !migrationVersions.has(version))
  if (missingMigrations.length) {
    throw new Error('Backup is missing required database migrations: ' + missingMigrations.join(', '))
  }

  const foreignKeyViolations = database.pragma('foreign_key_check') as unknown[]
  if (foreignKeyViolations.length) {
    throw new Error('The selected backup contains invalid database relationships.')
  }
}

const categories = [
  'series_movies',
  'amharic_movie',
  'hind_eng_movies',
  'copy',
  'print',
  'scan_music',
  'repair',
  'ps'
] as const

type TransactionCategory = (typeof categories)[number]

interface EthiopianDate {
  year: number
  month: number
  day: number
}

function getObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('Invalid data provided')
  }

  return value as Record<string, unknown>
}

function getNumber(value: unknown, fieldName: string): number {
  const number = Number(value)

  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`${fieldName} must be a valid non-negative number`)
  }

  return number
}

function validateDate(data: Record<string, unknown>): EthiopianDate {
  const year = Number(data.year)
  const month = Number(data.month)
  const day = Number(data.day)

  if (
    !Number.isInteger(year) ||
    year < 1 ||
    !Number.isInteger(month) ||
    month < 1 ||
    month > 13 ||
    !Number.isInteger(day)
  ) {
    throw new Error('Invalid Ethiopian date')
  }

  if (!isValidEthiopianDate(year, month, day)) {
    throw new Error('Invalid day for Ethiopian month')
  }

  return { year, month, day }
}

function getBusinessDayId(db: Database.Database, date: EthiopianDate): number {
  db.prepare(
    `
    INSERT OR IGNORE INTO business_days
      (ethiopian_year, ethiopian_month, ethiopian_day)
    VALUES (?, ?, ?)
  `
  ).run(date.year, date.month, date.day)

  const result = db
    .prepare(
      `
    SELECT id
    FROM business_days
    WHERE ethiopian_year = ?
      AND ethiopian_month = ?
      AND ethiopian_day = ?
  `
    )
    .get(date.year, date.month, date.day) as { id: number } | undefined

  if (!result) {
    throw new Error('Could not create or find business day')
  }

  return result.id
}

function getNextEntryOrder(
  db: Database.Database,
  table: 'daily_transactions' | 'daily_expenses',
  businessDayId: number
): number {
  const result = db
    .prepare(
      `
    SELECT COALESCE(MAX(entry_order), 0) + 1 AS next
    FROM ${table}
    WHERE business_day_id = ?
  `
    )
    .get(businessDayId) as { next: number }

  return result.next
}

export function registerDatabaseHandlers(): void {
  const db = getDatabase()

  const registerBusinessWriteHandler = (
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown
  ): void => {
    registerSecureIpcHandler(channel, async (event, ...args) => {
      if (channel === 'backup:restore') {
        const workspace = db.prepare(
          "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_workspace_id'"
        ).get() as { setting_value: string } | undefined
        if (workspace?.setting_value &&
            readLocalGoogleDriveWorkspaceResetState(db, workspace.setting_value).generation > 0) {
          throw new Error('Manual backup restore is disabled after a shared-workspace reset because an older backup could reintroduce deleted records. Use the verified Google Drive workspace restore instead.')
        }
      }
      const release = beginLocalGoogleDriveBusinessWrite(db)
      try {
        return await listener(event, ...args)
      } finally {
        release()
      }
    })
  }

  registerSecureIpcHandler('fresh-start-email:get-status', () => {
    requireRole('admin')
    const rows = db.prepare(`
      SELECT setting_key AS key, setting_value AS value
      FROM app_settings
      WHERE setting_key IN ('fresh_start_smtp_sender_email', 'fresh_start_smtp_app_password_encrypted')
    `).all() as { key: string; value: string }[]
    const values = new Map(rows.map((row) => [row.key, row.value]))
    return {
      configured: Boolean(values.get('fresh_start_smtp_sender_email') && values.get('fresh_start_smtp_app_password_encrypted')),
      senderEmail: values.get('fresh_start_smtp_sender_email') ?? ''
    }
  })

  registerSecureIpcHandler('fresh-start-email:save-config', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = getObject(raw)
    const config = normalizeFreshStartSmtpConfig({
      senderEmail: typeof data.senderEmail === 'string' ? data.senderEmail : '',
      appPassword: typeof data.appPassword === 'string' ? data.appPassword : ''
    })
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('Windows secure credential storage is unavailable. SMTP credentials were not saved.')
    }

    // Verify the Gmail App Password before replacing the currently saved configuration.
    await verifyFreshStartSmtpConfig(config)
    const encryptedPassword = safeStorage.encryptString(config.appPassword).toString('base64')
    const save = db.transaction(() => {
      db.prepare(`
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(setting_key) DO UPDATE SET
          setting_value = excluded.setting_value,
          updated_at = CURRENT_TIMESTAMP
      `).run('fresh_start_smtp_sender_email', config.senderEmail)
      db.prepare(`
        INSERT INTO app_settings (setting_key, setting_value, updated_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(setting_key) DO UPDATE SET
          setting_value = excluded.setting_value,
          updated_at = CURRENT_TIMESTAMP
      `).run('fresh_start_smtp_app_password_encrypted', encryptedPassword)
      db.prepare(`
        INSERT INTO audit_logs (user_id, action, entity, details)
        VALUES (?, 'configure', 'fresh-start-email', 'Administrator verified Gmail SMTP credentials')
      `).run(actor.id)
    })
    save()
    return { success: true, senderEmail: config.senderEmail, configured: true }
  })

  registerSecureIpcHandler('fresh-start:send-verification', async (_event, raw: unknown) => {
    const actor = requireRole('admin')
    const data = getObject(raw)
    const currentPassword = typeof data.currentPassword === 'string' ? data.currentPassword : ''
    if (currentPassword.length < 6 || currentPassword.length > 128) {
      throw new Error('Enter your current administrator password.')
    }
    const account = db.prepare('SELECT password_hash AS passwordHash FROM users WHERE id = ?')
      .get(actor.id) as { passwordHash: string } | undefined
    if (!account || !verifyPassword(currentPassword, account.passwordHash)) {
      throw new Error('Your current administrator password is incorrect.')
    }
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('Windows secure credential storage is unavailable. Email verification cannot continue.')
    }

    const profile = db.prepare('SELECT email FROM business_profile WHERE id = 1')
      .get() as { email: string } | undefined
    const recipient = typeof profile?.email === 'string' ? profile.email.trim().toLowerCase() : ''
    if (!recipient) {
      throw new Error('Add the administrator email address in Business Profile before requesting a verification code.')
    }

    const settings = db.prepare(`
      SELECT setting_key AS key, setting_value AS value
      FROM app_settings
      WHERE setting_key IN ('fresh_start_smtp_sender_email', 'fresh_start_smtp_app_password_encrypted')
    `).all() as { key: string; value: string }[]
    const values = new Map(settings.map((row) => [row.key, row.value]))
    const senderEmail = values.get('fresh_start_smtp_sender_email')
    const encryptedPassword = values.get('fresh_start_smtp_app_password_encrypted')
    if (!senderEmail || !encryptedPassword) {
      throw new Error('Configure and verify Gmail SMTP in Backup & Storage before requesting a reset code.')
    }

    let appPassword: string
    try {
      appPassword = safeStorage.decryptString(Buffer.from(encryptedPassword, 'base64'))
    } catch {
      throw new Error('The saved Gmail App Password cannot be unlocked on this Windows account. Configure Gmail SMTP again.')
    }

    // Log before fingerprinting: the challenge is tied to this exact database state.
    db.prepare(`
      INSERT INTO audit_logs (user_id, action, entity, details)
      VALUES (?, 'verification-request', 'fresh-start', 'Administrator requested a local database reset verification email')
    `).run(actor.id)

    const scope: FreshStartChallengeScope = {
      operation: 'start-shared-workspace-reset',
      databaseFingerprint: fingerprintFreshStartDatabase(db)
    }
    const sessionId = getCurrentAuthSessionChallengeId()
    await freshStartEmailVerification.issue(sessionId, recipient, scope, async (to, code) => {
      await sendFreshStartVerificationEmail({ senderEmail, appPassword }, to, code)
    })

    const [local, domain] = recipient.split('@')
    const maskedRecipient = local.length <= 2
      ? local[0] + '***@' + domain
      : local.slice(0, 2) + '***@' + domain
    return { success: true, maskedRecipient, expiresInSeconds: 600 }
  })

  registerSecureIpcHandler('fresh-start:verify-code', (_event, raw: unknown) => {
    requireRole('admin')
    const data = getObject(raw)
    const code = typeof data.code === 'string' ? data.code.trim() : ''
    if (!/^\d{6}$/.test(code)) throw new Error('Enter the six-digit verification code.')
    const profile = db.prepare('SELECT email FROM business_profile WHERE id = 1').get() as { email: string } | undefined
    const recipient = typeof profile?.email === 'string' ? profile.email.trim().toLowerCase() : ''
    if (!recipient) throw new Error('The administrator email address is no longer available.')
    const scope: FreshStartChallengeScope = {
      operation: 'start-shared-workspace-reset',
      databaseFingerprint: fingerprintFreshStartDatabase(db)
    }
    const sessionId = getCurrentAuthSessionChallengeId()
    const verified = freshStartEmailVerification.verifyAndAuthorize(sessionId, recipient, scope, code)
    if (!verified) throw new Error('The verification code is invalid, expired, or no longer matches this database. Request a new code.')
    return { success: true, authorizationExpiresInSeconds: 180 }
  })

  registerSecureIpcHandler('fresh-start:begin-shared-reset', async () => {
    requireRole('admin')
    const scope: FreshStartChallengeScope = {
      operation: 'start-shared-workspace-reset',
      databaseFingerprint: fingerprintFreshStartDatabase(db)
    }
    const sessionId = getCurrentAuthSessionChallengeId()
    if (!freshStartEmailVerification.consumeAuthorization(sessionId, scope)) {
      throw new Error('Fresh Start authorization is missing, expired, or no longer matches this database. Verify the administrator email again.')
    }
    const workspace = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_auto_workspace_id'"
    ).get() as { setting_value: string } | undefined
    const local = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string } | undefined
    if (!workspace?.setting_value || !local?.setting_value) {
      throw new Error('This computer is not connected to an automatic Google Drive workspace.')
    }
    const localReset = readLocalGoogleDriveWorkspaceResetState(db, workspace.setting_value)
    if (localReset.generation !== 0) {
      throw new Error('A previous shared-workspace reset has already been applied. A second reset is not enabled until every computer has confirmed application.')
    }
    const accessToken = await getGoogleDriveAutomaticAccessToken(db, safeStorage)
    const registry = await reconcileGoogleDriveAccountDeviceRegistry({
      db, accessToken, workspaceId: workspace.setting_value
    })
    const currentReset = await inspectGoogleDriveWorkspaceReset({
      db, accessToken, workspaceId: workspace.setting_value,
      activeDeviceIds: [...(registry.activeDeviceIds ?? [])]
    })
    const requiredDeviceIds = [...(registry.activeDeviceIds ?? [])].sort()
    if (requiredDeviceIds.length < 1 || !requiredDeviceIds.includes(local.setting_value)) {
      throw new Error('The verified active computer registry is incomplete. Shared reset was not started.')
    }
    const savedRecord = db.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'google_drive_workspace_reset_initiated_record'"
    ).get() as { setting_value: string } | undefined
    let record: GoogleDriveWorkspaceResetRecord
    if (savedRecord) {
      try { record = JSON.parse(savedRecord.setting_value) as GoogleDriveWorkspaceResetRecord } catch {
        throw new Error('The saved shared-workspace reset request is malformed. Reset is paused.')
      }
      if (currentReset.status !== 'no-reset' &&
          (!('record' in currentReset) ||
           (currentReset.status !== 'pending' && currentReset.status !== 'applying') ||
           currentReset.record?.resetId !== record.resetId)) {
        throw new Error('The saved reset request conflicts with the immutable Drive reset history.')
      }
      assertValidGoogleDriveWorkspaceResetRecord(record, {
        workspaceId: workspace.setting_value,
        currentGeneration: localReset.generation,
        activeDeviceIds: requiredDeviceIds
      })
      if (!verifyGoogleDriveWorkspaceResetRecordWithDeviceRegistryReadOnly(db, record)) {
        throw new Error('The saved reset request signature is invalid.')
      }
    } else {
      if (currentReset.status !== 'no-reset') {
        throw new Error('A shared-workspace reset already exists and this computer is not its verified initiator.')
      }
      const unsignedRecord = {
        protocolVersion: 1 as const,
        workspaceId: workspace.setting_value,
        resetId: randomUUID(),
        generation: localReset.generation + 1,
        previousGeneration: localReset.generation,
        registryDigest: createGoogleDriveWorkspaceResetRegistryDigest(requiredDeviceIds),
        initiatorDeviceId: local.setting_value,
        requiredDeviceIds,
        createdAt: new Date().toISOString()
      }
      record = await signLocalGoogleDriveWorkspaceResetRecord({
        db, safeStorage, storageDirectory: join(app.getPath('userData'), 'secure-sync'),
        record: unsignedRecord
      })
      db.prepare(`
        INSERT INTO app_settings(setting_key, setting_value, updated_at)
        VALUES ('google_drive_workspace_reset_initiated_record', ?, CURRENT_TIMESTAMP)
      `).run(JSON.stringify(record))
    }
    // Freeze local business writes before the immutable Drive publication.
    // If the upload fails, the durable marker keeps this computer frozen and
    // the same signed record can be safely retried on the next attempt.
    markLocalGoogleDriveWorkspaceResetPending(db, {
      resetId: record.resetId, generation: record.generation
    })
    await publishGoogleDriveWorkspaceResetRecord({ accessToken, record })
    return {
      success: true,
      resetId: record.resetId,
      generation: record.generation,
      requiredDeviceCount: requiredDeviceIds.length
    }
  })

  registerSecureIpcHandler('orders:list', () => {
    requireRole('admin', 'manager', 'cashier')
    return db.prepare(`
      SELECT o.id, o.customer_name AS customerName,
        o.customer_phone AS customerPhone, o.item_description AS itemDescription,
        o.quantity, o.notes, o.status,
        COALESCE(NULLIF(o.created_by_name, ''), creator.username) AS createdByName, o.created_at AS createdAt,
        COALESCE(o.accepted_by_name, accepter.username) AS acceptedByName, o.accepted_at AS acceptedAt
      FROM orders o
      JOIN users creator ON creator.id = o.created_by
      LEFT JOIN users accepter ON accepter.id = o.accepted_by
      ORDER BY o.created_at DESC, o.id DESC
    `).all()
  })

  registerBusinessWriteHandler('orders:create', (_event, value: unknown) => {
    const session = requireRole('admin', 'manager')
    const data = getObject(value)
    const customerName = typeof data.customerName === 'string' ? data.customerName.trim() : ''
    const customerPhone = typeof data.customerPhone === 'string' ? data.customerPhone.trim() : ''
    const itemDescription = typeof data.itemDescription === 'string' ? data.itemDescription.trim() : ''
    const notes = typeof data.notes === 'string' ? data.notes.trim() : ''
    const quantity = Number(data.quantity)
    if (!customerName || customerName.length > 100) throw new Error('Customer name is required (maximum 100 characters)')
    if (customerPhone.length > 30) throw new Error('Phone number must be 30 characters or fewer')
    if (!itemDescription || itemDescription.length > 160) throw new Error('Order item is required (maximum 160 characters)')
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999) throw new Error('Quantity must be a whole number from 1 to 999')
    if (notes.length > 1000) throw new Error('Notes must be 1000 characters or fewer')
    const create = db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO orders (customer_name, customer_phone, item_description, quantity, notes, created_by, created_by_name)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(customerName, customerPhone, itemDescription, quantity, notes, session.id, session.username)
      db.prepare(`
        INSERT INTO audit_logs (user_id, action, entity, entity_id, details)
        VALUES (?, 'create', 'orders', ?, ?)
      `).run(session.id, result.lastInsertRowid, `Created pending order for ${customerName}`)
      return { success: true, id: Number(result.lastInsertRowid) }
    })
    return create()
  })

  registerBusinessWriteHandler('orders:accept', (_event, value: unknown) => {
    const session = requireRole('admin', 'manager', 'cashier')
    const orderId = Number(value)
    if (!Number.isSafeInteger(orderId) || orderId < 1) throw new Error('Select a valid order')
    const accept = db.transaction(() => {
      const existing = db.prepare('SELECT id, status, customer_name FROM orders WHERE id = ?').get(orderId) as { id: number; status: string; customer_name: string } | undefined
      if (!existing) throw new Error('Order not found')
      if (existing.status !== 'pending') throw new Error('This order has already been processed')
      const changed = db.prepare(`
        UPDATE orders SET status = 'accepted', accepted_by = ?, accepted_by_name = ?, accepted_at = CURRENT_TIMESTAMP
        WHERE id = ? AND status = 'pending'
      `).run(session.id, session.username, orderId)
      if (changed.changes !== 1) throw new Error('This order has already been processed')
      db.prepare(`
        INSERT INTO audit_logs (user_id, action, entity, entity_id, details)
        VALUES (?, 'accept', 'orders', ?, ?)
      `).run(session.id, orderId, `Accepted order for ${existing.customer_name}`)
      const order = db.prepare(`
        SELECT o.id, o.customer_name AS customerName,
          o.customer_phone AS customerPhone, o.item_description AS itemDescription,
          o.quantity, o.notes, o.status,
          COALESCE(NULLIF(o.created_by_name, ''), creator.username) AS createdByName, o.created_at AS createdAt,
          COALESCE(o.accepted_by_name, accepter.username) AS acceptedByName, o.accepted_at AS acceptedAt
        FROM orders o
        JOIN users creator ON creator.id = o.created_by
        LEFT JOIN users accepter ON accepter.id = o.accepted_by
        WHERE o.id = ?
      `).get(orderId)
      return { order, acceptedBy: session.username }
    })
    return accept()
  })

    registerBusinessWriteHandler('orders:delete', (_event, value: unknown) => {
    const session = requireRole('admin', 'manager')
    const orderId = Number(value)
    if (!Number.isSafeInteger(orderId) || orderId < 1) throw new Error('Select a valid order')
    const remove = db.transaction(() => {
      const existing = db.prepare('SELECT id, status, customer_name, sync_id FROM orders WHERE id = ?')
        .get(orderId) as { id: number; status: string; customer_name: string; sync_id: string | null } | undefined
      if (!existing) throw new Error('Order not found')
      if (existing.status !== 'accepted') throw new Error('Only accepted (finished) orders can be permanently deleted')
      if (!existing.sync_id) throw new Error('This order has no synchronization identity and cannot be safely deleted')
      db.prepare(`
        INSERT INTO audit_logs (user_id, action, entity, entity_id, details)
        VALUES (?, 'delete', 'orders', ?, ?)
      `).run(session.id, orderId, `Permanently deleted finished order for ${existing.customer_name}`)
      const result = db.prepare('DELETE FROM orders WHERE id = ? AND status = ?').run(orderId, 'accepted')
      if (result.changes !== 1) throw new Error('The order changed before it could be deleted')
      return { success: true, id: orderId }
    })
    return remove()
  })

  // Get General Settings
  registerSecureIpcHandler('settings:get-general', () => {
    requireRole('admin', 'manager', 'cashier')
    const rows = db
      .prepare('SELECT setting_key, setting_value FROM app_settings')
      .all() as { setting_key: string; setting_value: string }[]

    return Object.fromEntries(
      rows.map((row) => [row.setting_key, row.setting_value])
    )
  })

  // Get Calendar & Regional Settings
registerSecureIpcHandler('settings:get-regional', () => {
    requireRole('admin')
  const rows = db
    .prepare(`
      SELECT setting_key, setting_value
      FROM app_settings
      WHERE setting_key IN (
        'calendar_system',
        'currency',
        'time_zone',
        'date_format'
      )
    `)
    .all() as { setting_key: string; setting_value: string }[]

  return Object.fromEntries(
    rows.map((row) => [row.setting_key, row.setting_value])
  )
})

// Save Calendar & Regional Settings
registerSecureIpcHandler('settings:save-regional', (_event, value: unknown) => {
    requireRole('admin')
  const data = getObject(value)

  const allowedCalendar = ['Ethiopian']
  const allowedCurrency = ['ETB']
  const allowedTimeZones = ['Africa/Addis_Ababa']
  const allowedDateFormats = ['DD/MM/YYYY', 'YYYY/MM/DD', 'DD-MM-YYYY']

  if (
    typeof data.calendar !== 'string' ||
    !allowedCalendar.includes(data.calendar) ||
    typeof data.currency !== 'string' ||
    !allowedCurrency.includes(data.currency) ||
    typeof data.timeZone !== 'string' ||
    !allowedTimeZones.includes(data.timeZone) ||
    typeof data.dateFormat !== 'string' ||
    !allowedDateFormats.includes(data.dateFormat)
  ) {
    throw new Error('Invalid Calendar & Regional Settings.')
  }

  const saveSetting = db.prepare(`
    INSERT INTO app_settings (setting_key, setting_value, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(setting_key) DO UPDATE SET
      setting_value = excluded.setting_value,
      updated_at = CURRENT_TIMESTAMP
  `)

  const saveAll = db.transaction(() => {
    saveSetting.run('calendar_system', data.calendar)
    saveSetting.run('currency', data.currency)
    saveSetting.run('time_zone', data.timeZone)
    saveSetting.run('date_format', data.dateFormat)
  })

  saveAll()

  return { success: true }
})

// Get Excel & Documents Settings
registerSecureIpcHandler('settings:get-documents', () => {
    requireRole('admin')
  console.log('GET DOCUMENT SETTINGS: handler called')
  const rows = db
    .prepare(`
      SELECT setting_key, setting_value
      FROM app_settings
      WHERE setting_key IN (
        'document_paper_size',
        'document_orientation',
        'document_business_name',
        'document_business_logo'
      )
    `)
    .all() as { setting_key: string; setting_value: string }[]

  return Object.fromEntries(
    rows.map((row) => [row.setting_key, row.setting_value])
  )
})

// Save Excel & Documents Settings
registerSecureIpcHandler('settings:save-documents', (_event, value: unknown) => {
    requireRole('admin')
  console.log('SAVE DOCUMENT SETTINGS: handler called', value)
  const data = getObject(value)

  const allowedPaperSizes = ['A4', 'A5', 'Letter']
  const allowedOrientations = ['Portrait', 'Landscape']

  if (
    typeof data.paperSize !== 'string' ||
    !allowedPaperSizes.includes(data.paperSize) ||
    typeof data.orientation !== 'string' ||
    !allowedOrientations.includes(data.orientation) ||
    typeof data.includeBusinessName !== 'boolean' ||
    typeof data.includeBusinessLogo !== 'boolean'
  ) {
    throw new Error('Invalid Excel & Documents Settings.')
  }

  const saveSetting = db.prepare(`
    INSERT INTO app_settings (setting_key, setting_value, updated_at)
    VALUES (?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(setting_key) DO UPDATE SET
      setting_value = excluded.setting_value,
      updated_at = CURRENT_TIMESTAMP
  `)

  const saveAll = db.transaction(() => {
    saveSetting.run('document_paper_size', data.paperSize)
    saveSetting.run('document_orientation', data.orientation)
    saveSetting.run('document_business_name', String(data.includeBusinessName))
    saveSetting.run('document_business_logo', String(data.includeBusinessLogo))
  })

  saveAll()

  return { success: true }
})

  // Save General Settings
  registerSecureIpcHandler('settings:save-general', (_event, value: unknown) => {
    requireRole('admin')
    const data = getObject(value)

    if (
      typeof data.confirmDelete !== 'boolean' ||
      typeof data.autoBackup !== 'boolean'
    ) {
      throw new Error('Invalid General Settings values.')
    }

    const allowedPages = [
      'Dashboard',
      'Year Management',
      'Income Management',
      'Expense Management',
      'Monthly Accounting',
      'Daily Accounting',
      'Reports'
    ]

    if (
      typeof data.startupPage !== 'string' ||
      !allowedPages.includes(data.startupPage)
    ) {
      throw new Error('Invalid startup page.')
    }

    const saveSetting = db.prepare(`
      INSERT INTO app_settings (setting_key, setting_value, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(setting_key) DO UPDATE SET
        setting_value = excluded.setting_value,
        updated_at = CURRENT_TIMESTAMP
    `)

    const saveAll = db.transaction(() => {
      saveSetting.run('confirm_delete', String(data.confirmDelete))
      saveSetting.run('auto_backup', String(data.autoBackup))
      saveSetting.run('startup_page', data.startupPage)
    })

    saveAll()

    return { success: true }
  })

    // Create database backup
  registerSecureIpcHandler('backup:create', async () => {
    requireRole('admin')
    const defaultName = `BrotherHood_Backup_${new Date()
      .toISOString()
      .replace(/[:.]/g, '-')}.db`

    const result = await dialog.showSaveDialog({
      title: 'Save Database Backup',
      defaultPath: join(app.getPath('documents'), defaultName),
      buttonLabel: 'Create Backup',
      filters: [{ name: 'SQLite Database', extensions: ['db'] }]
    })

    if (result.canceled || !result.filePath) {
      return { canceled: true }
    }

    await getDatabase().backup(result.filePath)

    return {
      canceled: false,
      success: true,
      filePath: result.filePath
    }
  })

    // Restore database from a backup
  registerBusinessWriteHandler('backup:restore', async (event) => {
    requireRole('admin')
    const result = await dialog.showOpenDialog({
      title: 'Select Database Backup',
      properties: ['openFile'],
      filters: [{ name: 'SQLite Database', extensions: ['db'] }]
    })

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true }
    }

    const backupPath = result.filePaths[0]
    const databasePath = getDatabasePath()

    let validationDb: Database.Database | null = null
    let safetyBackupPath = ''
    let localSyncIdentity: LocalSyncIdentitySnapshot | null = null
    let databaseReplacementStarted = false

    try {
      // Validate the selected backup
      validationDb = new Database(backupPath, {
        readonly: true,
        fileMustExist: true
      })

      const integrity = validationDb.pragma('integrity_check') as {
        integrity_check: string
      }[]

      if (integrity[0]?.integrity_check !== 'ok') {
        throw new Error('The selected backup is damaged.')
      }

      validateBackupSchema(validationDb)

      validationDb.close()
      validationDb = null

      // Create a safety backup before restoring
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
      safetyBackupPath = join(
        app.getPath('documents'),
        `BrotherHood_Safety_Backup_${timestamp}.db`
      )

      // A restore must never clone another computer's identity or roll back this
      // installation's sequence counter. Pause restore if this computer has
      // unacknowledged sync work that could otherwise be lost.
      const currentDb = getDatabase()
      await currentDb.backup(safetyBackupPath)

      // Re-check after the asynchronous backup. No await is allowed between
      // this snapshot and closing SQLite, so no local sequence increment can
      // slip into the database being replaced.
      localSyncIdentity = captureLocalSyncIdentity(currentDb)
      databaseReplacementStarted = true

      // Close the current database
      closeDatabase()

      await rm(`${databasePath}-wal`, { force: true })
      await rm(`${databasePath}-shm`, { force: true })

      // Restore the selected backup
      await copyFile(backupPath, databasePath)

      // Reopen and verify the restored database
      const restoredDb = getDatabase()
      const restoredIntegrity = restoredDb.pragma(
        'integrity_check'
      ) as { integrity_check: string }[]

      if (restoredIntegrity[0]?.integrity_check !== 'ok') {
        throw new Error('Restored database verification failed.')
      }
      validateBackupSchema(restoredDb)
      // Older valid backups may predate the latest sync journal migration.
      runMigrations(restoredDb)
      if (!localSyncIdentity) {
        throw new Error('Local device identity was not captured before restore.')
      }
      restoreLocalSyncIdentity(restoredDb, localSyncIdentity)

      // Give the restore IPC response time to return before refreshing the app.
      setTimeout(() => {
        if (is.dev) {
          // The dev server owns the Electron process. Do not relaunch Electron
          // independently or it may lose the Vite renderer URL.
          // Re-register handlers so they capture the newly opened database.
          registerAuthHandlers({ safeStorage, storageDirectory: join(app.getPath('userData'), 'secure-sync') })
          registerDatabaseHandlers()
          if (!event.sender.isDestroyed()) event.sender.reload()
          return
        }

        app.relaunch()
        app.quit()
      }, 1500)

      return {
        canceled: false,
        success: true,
        safetyBackupPath
      }
    } catch (error) {
  if (validationDb?.open) {
    validationDb.close()
  }

  console.error('Database restore failed:', error)

  // Recover the original database if restoration failed
  if (databaseReplacementStarted && safetyBackupPath) {
    try {
      closeDatabase()

      await rm(`${databasePath}-wal`, { force: true })
      await rm(`${databasePath}-shm`, { force: true })

      await copyFile(safetyBackupPath, databasePath)

      const recoveredDb = getDatabase()
      runMigrations(recoveredDb)
      if (localSyncIdentity) {
        restoreLocalSyncIdentity(recoveredDb, localSyncIdentity)
      }

      console.log('Original database successfully recovered.')
    } catch (recoveryError) {
      console.error('CRITICAL: Database recovery failed:', recoveryError)
    }
  }

  return {
    canceled: false,
    success: false,
    message:
      error instanceof Error
        ? error.message
        : 'Database restore failed.'
  }
}
  })

    // Select business logo
    registerBusinessWriteHandler('business:select-logo', async () => {
    requireRole('admin')
      const result = await dialog.showOpenDialog({
        title: 'Select Business Logo',
        properties: ['openFile'],
        filters: [
          {
            name: 'Image Files',
            extensions: ['png', 'jpg', 'jpeg', 'webp']
          }
        ]
      })

      if (result.canceled || result.filePaths.length === 0) {
        return { canceled: true }
      }

      return {
        canceled: false,
        filePath: result.filePaths[0]
      }
    })

    // Get business profile
  registerSecureIpcHandler('business:get-profile', () => {
    requireRole('admin')
    return db
      .prepare(`
        SELECT
          business_name AS businessName,
          phone,
          email,
          address,
          registration_number AS registrationNumber,
          logo_path AS logoPath
        FROM business_profile
        WHERE id = 1
      `)
      .get()
  })

    // Get business logo image
  registerSecureIpcHandler('business:get-logo', async () => {
    requireRole('admin', 'manager', 'cashier')
    const profile = db
      .prepare('SELECT logo_path AS logoPath FROM business_profile WHERE id = 1')
      .get() as { logoPath: string } | undefined

    if (!profile?.logoPath) {
      return ''
    }

    try {
      const imageBuffer = await readFile(profile.logoPath)
      const extension = extname(profile.logoPath).toLowerCase()

      const mimeTypes: Record<string, string> = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.webp': 'image/webp'
      }

      const mimeType = mimeTypes[extension]

      if (!mimeType) {
        return ''
      }

      return `data:${mimeType};base64,${imageBuffer.toString('base64')}`
    } catch (error) {
      console.error('Failed to read business logo:', error)
      return ''
    }
  })

  // Save business profile
  registerBusinessWriteHandler('business:save-profile', (_event, rawData: unknown) => {
    requireRole('admin')
    const data = getObject(rawData)

    const fields = [
      'businessName',
      'phone',
      'email',
      'address',
      'registrationNumber',
      'logoPath'
    ] as const

    const profile: Record<string, string> = {}

    for (const field of fields) {
      const value = data[field]

      if (typeof value !== 'string' || value.length > 500) {
        throw new Error(`Invalid ${field}`)
      }

      profile[field] = value.trim()
    }

    if (!profile.businessName) {
      throw new Error('Business name is required')
    }

    db.prepare(`
      UPDATE business_profile
      SET
        business_name = ?,
        phone = ?,
        email = ?,
        address = ?,
        registration_number = ?,
        logo_path = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = 1
    `).run(
      profile.businessName,
      profile.phone,
      profile.email,
      profile.address,
      profile.registrationNumber,
      profile.logoPath
    )

    return { success: true }
  })

  // Get daily accounting record
  registerSecureIpcHandler('accounting:get-daily', (_event, rawData: unknown) => {
    requireRole('admin', 'manager')
    const data = getObject(rawData)
    const date = validateDate(data)

    const businessDay = db
      .prepare(
        `
      SELECT id
      FROM business_days
      WHERE ethiopian_year = ?
        AND ethiopian_month = ?
        AND ethiopian_day = ?
    `
      )
      .get(date.year, date.month, date.day) as { id: number } | undefined

    if (!businessDay) {
      return {
        date,
        income: [],
        expenses: [],
        totalIncome: 0,
        totalExpenses: 0,
        netIncome: 0
      }
    }

    const income = db
      .prepare(
        `
      SELECT id, category, unit, price
      FROM daily_transactions
      WHERE business_day_id = ?
      ORDER BY entry_order ASC
    `
      )
      .all(businessDay.id) as Array<{
      id: number
      category: string
      unit: number | string
      price: number
    }>

    const expenses = db
      .prepare(
        `
      SELECT id, used_for AS usedFor, cost
      FROM daily_expenses
      WHERE business_day_id = ?
      ORDER BY entry_order ASC
    `
      )
      .all(businessDay.id) as Array<{
      id: number
      usedFor: string
      cost: number
    }>

    const totalIncome = income.reduce((sum, item) => sum + item.price, 0)

    const totalExpenses = expenses.reduce((sum, item) => sum + item.cost, 0)

    return {
      date,
      income,
      expenses,
      totalIncome,
      totalExpenses,
      netIncome: totalIncome - totalExpenses
    }
  })

  // Get dashboard statistics (all-time or selected Ethiopian date range)
  registerSecureIpcHandler('dashboard:get-stats', (_event, rawData?: unknown) => {
    requireRole('admin', 'manager', 'cashier')
    let dateFilter = ''
    const params: number[] = []

    if (rawData !== undefined) {
      const data = getObject(rawData)

      const fromDate = validateDate(getObject(data.from))
      const toDate = validateDate(getObject(data.to))

      const start = [fromDate.year, fromDate.month, fromDate.day]

      const end = [toDate.year, toDate.month, toDate.day]

      const isAfter = start.some((value, index) => {
        for (let i = 0; i < index; i++) {
          if (start[i] !== end[i]) return false
        }
        return value > end[index]
      })

      if (isAfter) {
        throw new Error('Start date cannot be after end date')
      }

      dateFilter = `
        WHERE (business_days.ethiopian_year,
               business_days.ethiopian_month,
               business_days.ethiopian_day)
        BETWEEN (?, ?, ?) AND (?, ?, ?)
      `

      params.push(...start, ...end)
    }

    const income = db
      .prepare(
        `
      SELECT COALESCE(SUM(daily_transactions.price), 0) AS total
      FROM daily_transactions
      JOIN business_days
        ON business_days.id = daily_transactions.business_day_id
      ${dateFilter}
    `
      )
      .get(...params) as { total: number }

    const expenses = db
      .prepare(
        `
      SELECT COALESCE(SUM(daily_expenses.cost), 0) AS total
      FROM daily_expenses
      JOIN business_days
        ON business_days.id = daily_expenses.business_day_id
      ${dateFilter}
    `
      )
      .get(...params) as { total: number }

    const transactions = db
      .prepare(
        `
  SELECT
    (
      SELECT COUNT(*)
      FROM daily_transactions
      JOIN business_days
        ON business_days.id = daily_transactions.business_day_id
      ${dateFilter}
    ) +
    (
      SELECT COUNT(*)
      FROM daily_expenses
      JOIN business_days
        ON business_days.id = daily_expenses.business_day_id
      ${dateFilter}
    ) AS total
`
      )
      .get(...params, ...params) as { total: number }

    
    const chartData = db
      .prepare(
        `
        SELECT
          business_days.ethiopian_year AS ethiopianYear,
          business_days.ethiopian_month AS ethiopianMonth,
          business_days.ethiopian_day AS ethiopianDay,
          COALESCE(income.total, 0) AS income,
          COALESCE(expenses.total, 0) AS expenses
        FROM business_days

        LEFT JOIN (
          SELECT
            business_day_id,
            SUM(price) AS total
          FROM daily_transactions
          GROUP BY business_day_id
        ) AS income
          ON income.business_day_id = business_days.id

        LEFT JOIN (
          SELECT
            business_day_id,
            SUM(cost) AS total
          FROM daily_expenses
          GROUP BY business_day_id
        ) AS expenses
          ON expenses.business_day_id = business_days.id

        ${dateFilter}

        ORDER BY
          business_days.ethiopian_year,
          business_days.ethiopian_month,
          business_days.ethiopian_day
        `
      )
      .all(...params) as Array<{
        ethiopianYear: number
        ethiopianMonth: number
        ethiopianDay: number
        income: number
        expenses: number
      }>

    
          return {
      totalIncome: income.total,
      totalExpenses: expenses.total,
      netIncome: income.total - expenses.total,
      transactionCount: transactions.total,
      chartData
    }
  })

  // Get the latest five income and expense records for the dashboard.
  registerSecureIpcHandler('dashboard:get-recent-activity', () => {
    requireRole('admin', 'manager', 'cashier')
    return db.prepare(`
      SELECT
        'income-' || daily_transactions.id AS id,
        'income' AS type,
        REPLACE(daily_transactions.category, '_', ' ') AS title,
        daily_transactions.price AS amount,
        business_days.ethiopian_year AS year,
        business_days.ethiopian_month AS month,
        business_days.ethiopian_day AS day,
        daily_transactions.entry_order AS entryOrder
      FROM daily_transactions
      JOIN business_days
        ON business_days.id = daily_transactions.business_day_id

      UNION ALL

      SELECT
        'expense-' || daily_expenses.id AS id,
        'expense' AS type,
        daily_expenses.used_for AS title,
        daily_expenses.cost AS amount,
        business_days.ethiopian_year AS year,
        business_days.ethiopian_month AS month,
        business_days.ethiopian_day AS day,
        daily_expenses.entry_order AS entryOrder
      FROM daily_expenses
      JOIN business_days
        ON business_days.id = daily_expenses.business_day_id

      ORDER BY year DESC, month DESC, day DESC, entryOrder DESC
      LIMIT 5
    `).all()
  })

  // Get all transactions
  registerSecureIpcHandler('transactions:get-all', () => {
    requireRole('admin', 'manager', 'cashier')
    return db
      .prepare(
        `
      SELECT
        t.id,
        t.business_day_id,
        t.entry_order,
        t.category,
        t.unit,
        t.price,
        t.customer_name AS customerName,
        t.amount_paid AS amountPaid,
        b.ethiopian_year AS year,
        b.ethiopian_month AS month,
        b.ethiopian_day AS day
      FROM daily_transactions t
      JOIN business_days b ON b.id = t.business_day_id
      ORDER BY
        b.ethiopian_year DESC,
        b.ethiopian_month DESC,
        b.ethiopian_day DESC,
        t.entry_order ASC
    `
      )
      .all()
  })

  // Monthly accounting report
  registerSecureIpcHandler('accounting:get-monthly', (_event, rawData: unknown) => {
    requireRole('admin', 'manager')
    const data = getObject(rawData)

    const year = Number(data.year)
    const month = Number(data.month)

    if (
      !Number.isInteger(year) ||
      year < 1 ||
      !Number.isInteger(month) ||
      month < 1 ||
      month > 13
    ) {
      throw new Error('Invalid Ethiopian year or month')
    }

    const income = db
      .prepare(
        `
      SELECT
        COALESCE(SUM(t.price), 0) AS total,
        COUNT(t.id) AS count
      FROM daily_transactions t
      JOIN business_days b ON b.id = t.business_day_id
      WHERE b.ethiopian_year = ?
        AND b.ethiopian_month = ?
    `
      )
      .get(year, month) as { total: number; count: number }

    const expenses = db
      .prepare(
        `
      SELECT
        COALESCE(SUM(e.cost), 0) AS total,
        COUNT(e.id) AS count
      FROM daily_expenses e
      JOIN business_days b ON b.id = e.business_day_id
      WHERE b.ethiopian_year = ?
        AND b.ethiopian_month = ?
    `
      )
      .get(year, month) as { total: number; count: number }

    const dailySummary = db
      .prepare(
        `
      SELECT
        b.ethiopian_day AS day,
        COALESCE(t.total_income, 0) AS totalIncome,
        COALESCE(e.total_expenses, 0) AS totalExpenses,
        COALESCE(t.income_count, 0) AS incomeCount,
        COALESCE(e.expense_count, 0) AS expenseCount
      FROM business_days b

      LEFT JOIN (
        SELECT
          business_day_id,
          SUM(price) AS total_income,
          COUNT(*) AS income_count
        FROM daily_transactions
        GROUP BY business_day_id
      ) t ON t.business_day_id = b.id

      LEFT JOIN (
        SELECT
          business_day_id,
          SUM(cost) AS total_expenses,
          COUNT(*) AS expense_count
        FROM daily_expenses
        GROUP BY business_day_id
      ) e ON e.business_day_id = b.id

      WHERE b.ethiopian_year = ?
        AND b.ethiopian_month = ?

      ORDER BY b.ethiopian_day ASC
    `
      )
      .all(year, month) as Array<{
      day: number
      totalIncome: number
      totalExpenses: number
      incomeCount: number
      expenseCount: number
    }>

    return {
      year,
      month,
      totalIncome: income.total,
      totalExpenses: expenses.total,
      netIncome: income.total - expenses.total,
      incomeCount: income.count,
      expenseCount: expenses.count,
      dailySummary
    }
  })


  // Get monthly Z-Report
  registerSecureIpcHandler('reports:get-monthly', (_event, rawData: unknown) => {
    requireRole('admin', 'manager')
    const data = getObject(rawData)
    const year = Number(data.year)
    const month = Number(data.month)

    if (
      !Number.isInteger(year) ||
      year < 1 ||
      !Number.isInteger(month) ||
      month < 1 ||
      month > 13
    ) {
      throw new Error('Invalid Ethiopian year or month')
    }

    const totals = db
  .prepare(`
    SELECT
      COALESCE((
        SELECT SUM(t.price)
        FROM daily_transactions t
        JOIN business_days b ON b.id = t.business_day_id
        WHERE b.ethiopian_year = ?
          AND b.ethiopian_month = ?
      ), 0) AS totalIncome,

      COALESCE((
        SELECT SUM(t.amount_paid)
        FROM daily_transactions t
        JOIN business_days b ON b.id = t.business_day_id
        WHERE b.ethiopian_year = ?
          AND b.ethiopian_month = ?
      ), 0) AS totalCollected,

      COALESCE((
        SELECT SUM(MAX(t.price - t.amount_paid, 0))
        FROM daily_transactions t
        JOIN business_days b ON b.id = t.business_day_id
        WHERE b.ethiopian_year = ?
          AND b.ethiopian_month = ?
      ), 0) AS outstandingBalance,

      (
        SELECT COUNT(*)
        FROM daily_transactions t
        JOIN business_days b ON b.id = t.business_day_id
        WHERE b.ethiopian_year = ?
          AND b.ethiopian_month = ?
      ) AS incomeCount,

      COALESCE((
        SELECT SUM(e.cost)
        FROM daily_expenses e
        JOIN business_days b ON b.id = e.business_day_id
        WHERE b.ethiopian_year = ?
          AND b.ethiopian_month = ?
      ), 0) AS totalExpenses,

      (
        SELECT COUNT(*)
        FROM daily_expenses e
        JOIN business_days b ON b.id = e.business_day_id
        WHERE b.ethiopian_year = ?
          AND b.ethiopian_month = ?
      ) AS expenseCount
  `)
  .get(year, month, year, month, year, month, year, month, year, month, year, month) as {
    totalIncome: number
    totalCollected: number
    outstandingBalance: number
    incomeCount: number
    totalExpenses: number
    expenseCount: number
  }

    const incomeByCategory = db.prepare(`
      SELECT
        category,
        SUM(unit) AS totalUnit,
        SUM(price) AS totalIncome,
        COUNT(*) AS count
      FROM daily_transactions t
      JOIN business_days b ON b.id = t.business_day_id
      WHERE b.ethiopian_year = ? AND b.ethiopian_month = ?
      GROUP BY category
      ORDER BY category
    `).all(year, month)

    const expensesByPurpose = db.prepare(`
      SELECT
        used_for AS usedFor,
        SUM(cost) AS totalCost,
        COUNT(*) AS count
      FROM daily_expenses e
      JOIN business_days b ON b.id = e.business_day_id
      WHERE b.ethiopian_year = ? AND b.ethiopian_month = ?
      GROUP BY LOWER(TRIM(used_for))
      ORDER BY totalCost DESC
    `).all(year, month)

    const dailySummary = db.prepare(`
      SELECT
        b.ethiopian_day AS day,
        COALESCE(t.totalIncome, 0) AS totalIncome,
        COALESCE(t.totalCollected, 0) AS totalCollected,
        COALESCE(t.outstandingBalance, 0) AS outstandingBalance,
        COALESCE(e.totalExpenses, 0) AS totalExpenses,
        COALESCE(t.incomeCount, 0) AS incomeCount,
        COALESCE(e.expenseCount, 0) AS expenseCount
      FROM business_days b
      LEFT JOIN (
        SELECT business_day_id, SUM(price) AS totalIncome,
          SUM(amount_paid) AS totalCollected,
          SUM(MAX(price - amount_paid, 0)) AS outstandingBalance,
          COUNT(*) AS incomeCount
        FROM daily_transactions
        GROUP BY business_day_id
      ) t ON t.business_day_id = b.id
      LEFT JOIN (
        SELECT business_day_id, SUM(cost) AS totalExpenses, COUNT(*) AS expenseCount
        FROM daily_expenses
        GROUP BY business_day_id
      ) e ON e.business_day_id = b.id
      WHERE b.ethiopian_year = ? AND b.ethiopian_month = ?
      ORDER BY b.ethiopian_day
    `).all(year, month)

    return {
      year,
      month,
      ...totals,
      netIncome: totals.totalIncome - totals.totalExpenses,
      transactionCount: totals.incomeCount + totals.expenseCount,
      incomeByCategory,
      expensesByPurpose,
      dailySummary
    }
  })

  // Get yearly Z-Report
  registerSecureIpcHandler('reports:get-yearly', (_event, rawData: unknown) => {
    requireRole('admin', 'manager')
    const data = getObject(rawData)
    const year = Number(data.year)

    if (!Number.isInteger(year) || year < 1) {
      throw new Error('Invalid Ethiopian year')
    }

    const totals = db
  .prepare(`
    SELECT
      COALESCE((
        SELECT SUM(t.price)
        FROM daily_transactions t
        JOIN business_days b ON b.id = t.business_day_id
        WHERE b.ethiopian_year = ?
      ), 0) AS totalIncome,

      COALESCE((
        SELECT SUM(t.amount_paid)
        FROM daily_transactions t
        JOIN business_days b ON b.id = t.business_day_id
        WHERE b.ethiopian_year = ?
      ), 0) AS totalCollected,

      COALESCE((
        SELECT SUM(MAX(t.price - t.amount_paid, 0))
        FROM daily_transactions t
        JOIN business_days b ON b.id = t.business_day_id
        WHERE b.ethiopian_year = ?
      ), 0) AS outstandingBalance,

      (
        SELECT COUNT(*)
        FROM daily_transactions t
        JOIN business_days b ON b.id = t.business_day_id
        WHERE b.ethiopian_year = ?
      ) AS incomeCount,

      COALESCE((
        SELECT SUM(e.cost)
        FROM daily_expenses e
        JOIN business_days b ON b.id = e.business_day_id
        WHERE b.ethiopian_year = ?
      ), 0) AS totalExpenses,

      (
        SELECT COUNT(*)
        FROM daily_expenses e
        JOIN business_days b ON b.id = e.business_day_id
        WHERE b.ethiopian_year = ?
      ) AS expenseCount
  `)
  .get(year, year, year, year, year, year) as {
    totalIncome: number
    totalCollected: number
    outstandingBalance: number
    incomeCount: number
    totalExpenses: number
    expenseCount: number
  }

    const incomeByCategory = db.prepare(`
      SELECT
        category,
        SUM(unit) AS totalUnit,
        SUM(price) AS totalIncome,
        COUNT(*) AS count
      FROM daily_transactions t
      JOIN business_days b ON b.id = t.business_day_id
      WHERE b.ethiopian_year = ?
      GROUP BY category
      ORDER BY category
    `).all(year)

    const expensesByPurpose = db.prepare(`
      SELECT
        used_for AS usedFor,
        SUM(cost) AS totalCost,
        COUNT(*) AS count
      FROM daily_expenses e
      JOIN business_days b ON b.id = e.business_day_id
      WHERE b.ethiopian_year = ?
      GROUP BY LOWER(TRIM(used_for))
      ORDER BY totalCost DESC
    `).all(year)

    const monthlySummary = getYearlyMonthlySummary(db, year)

    return {
      year,
      ...totals,
      netIncome: totals.totalIncome - totals.totalExpenses,
      transactionCount: totals.incomeCount + totals.expenseCount,
      incomeByCategory,
      expensesByPurpose,
      monthlySummary
    }
  })


  // Save a transaction
  registerBusinessWriteHandler('transactions:save', (_event, rawData: unknown) => {
    requireRole('admin', 'manager', 'cashier')
    const data = getObject(rawData)
    const date = validateDate(data)

    if (
      typeof data.category !== 'string' ||
      !categories.includes(data.category as TransactionCategory)
    ) {
      throw new Error('Invalid transaction category')
    }

    const unit = typeof data.unit === 'string'
      ? data.unit.trim()
      : String(getNumber(data.unit, 'Unit'))

    if (!unit) {
      throw new Error('Unit / Quantity is required')
    }
    const price = getNumber(data.price, 'Price')
    const customerName = typeof data.customerName === 'string' ? data.customerName.trim() : ''
    if (customerName.length > 200) throw new Error('Customer name cannot exceed 200 characters')
    const amountPaid = data.amountPaid === undefined ? price : getNumber(data.amountPaid, 'Amount received')
    if (amountPaid > price) throw new Error('Amount received cannot exceed the bill price')
    if (amountPaid < price && !customerName) throw new Error('Customer name is required for an unpaid bill')

    const dayId = getBusinessDayId(db, date)
    const order = getNextEntryOrder(db, 'daily_transactions', dayId)

    const saveTransaction = db.transaction(() => {
      const result = db.prepare(`
        INSERT INTO daily_transactions
          (business_day_id, entry_order, category, unit, price, customer_name, amount_paid)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(dayId, order, data.category, unit, price, customerName, amountPaid)

      const transactionId = Number(result.lastInsertRowid)
      if (amountPaid > 0) {
        db.prepare('INSERT INTO bill_payments (transaction_id, amount) VALUES (?, ?)').run(transactionId, amountPaid)
      }
      return { id: transactionId }
    })

    return saveTransaction()
  })


  // Retrieve outstanding customer bills.
  registerSecureIpcHandler('unpaid-bills:get-all', () => {
    requireRole('admin', 'manager', 'cashier')
    return db.prepare(`
    SELECT t.id, t.customer_name AS customerName, t.category, t.unit, t.price,
      t.amount_paid AS amountPaid, (t.price - t.amount_paid) AS balance,
      b.ethiopian_year AS year, b.ethiopian_month AS month, b.ethiopian_day AS day
    FROM daily_transactions t
    JOIN business_days b ON b.id = t.business_day_id
    WHERE t.price > t.amount_paid AND TRIM(t.customer_name) <> ''
    ORDER BY LOWER(TRIM(t.customer_name)), t.category,
      b.ethiopian_year, b.ethiopian_month, b.ethiopian_day
  `).all()
  })

  // Record a payment and keep its history.
  registerBusinessWriteHandler('unpaid-bills:record-payment', (_event, rawData: unknown) => {
    requireRole('admin', 'manager', 'cashier')
    const data = getObject(rawData)
    const id = Number(data.id)
    const amount = getNumber(data.amount, 'Payment amount')
    if (!Number.isInteger(id) || id <= 0 || amount <= 0) throw new Error('Enter a valid bill and payment amount')
    const savePayment = db.transaction(() => {
      const bill = db.prepare('SELECT price, amount_paid AS amountPaid FROM daily_transactions WHERE id = ?')
        .get(id) as { price: number; amountPaid: number } | undefined
      if (!bill) throw new Error('Bill not found')
      const balance = bill.price - bill.amountPaid
      if (amount > balance) throw new Error('Payment cannot exceed the outstanding balance')
      db.prepare('INSERT INTO bill_payments (transaction_id, amount) VALUES (?, ?)').run(id, amount)
      db.prepare('UPDATE daily_transactions SET amount_paid = amount_paid + ? WHERE id = ?').run(amount, id)
      return { success: true, remainingBalance: balance - amount }
    })
    return savePayment()
  })

  // Delete an individual income transaction
  registerBusinessWriteHandler('transactions:delete', (_event, rawId: unknown) => {
    requireRole('admin', 'manager')
    const id = Number(rawId)

    if (!Number.isInteger(id) || id <= 0) {
      throw new Error('Invalid transaction ID')
    }

    const paymentHistory = db.prepare(
      'SELECT COUNT(*) AS count FROM bill_payments WHERE transaction_id = ?'
    ).get(id) as { count: number }
    if (paymentHistory.count > 0) {
      throw new Error('This transaction has payment history and cannot be deleted. Record a compensating correction instead.')
    }

    const result = db
      .prepare('DELETE FROM daily_transactions WHERE id = ?')
      .run(id)

    if (result.changes === 0) {
      throw new Error('Transaction not found')
    }

    return { success: true }
  })

  // Delete an individual expense
  registerBusinessWriteHandler('expenses:delete', (_event, rawId: unknown) => {
    requireRole('admin', 'manager')
    const id = Number(rawId)

    if (!Number.isInteger(id) || id <= 0) {
      throw new Error('Invalid expense ID')
    }

    const result = db
      .prepare('DELETE FROM daily_expenses WHERE id = ?')
      .run(id)

    if (result.changes === 0) {
      throw new Error('Expense not found')
    }

    return { success: true }
  })


  // Get all expenses
  registerSecureIpcHandler('expenses:get-all', () => {
    requireRole('admin', 'manager', 'cashier')
    return db
      .prepare(
        `
      SELECT
        e.id,
        e.business_day_id,
        e.entry_order,
        e.used_for AS usedFor,
        e.cost,
        b.ethiopian_year AS year,
        b.ethiopian_month AS month,
        b.ethiopian_day AS day
      FROM daily_expenses e
      JOIN business_days b ON b.id = e.business_day_id
      ORDER BY
        b.ethiopian_year DESC,
        b.ethiopian_month DESC,
        b.ethiopian_day DESC,
        e.entry_order ASC
    `
      )
      .all()
  })

  // Save an expense
  registerBusinessWriteHandler('expenses:save', (_event, rawData: unknown) => {
    requireRole('admin', 'manager', 'cashier')
    const data = getObject(rawData)
    const date = validateDate(data)

    const usedForValue = data.usedFor

    if (typeof usedForValue !== 'string') {
      throw new Error('Used For must be text')
    }

    const usedFor = usedForValue.trim()

    if (usedFor.length === 0 || usedFor.length > 500) {
      throw new Error('Used For must be between 1 and 500 characters')
    }

    const cost = getNumber(data.cost, 'Cost')

    const dayId = getBusinessDayId(db, date)
    const order = getNextEntryOrder(db, 'daily_expenses', dayId)

    const result = db
      .prepare(
        `
      INSERT INTO daily_expenses
        (business_day_id, entry_order, used_for, cost)
      VALUES (?, ?, ?, ?)
    `
      )
      .run(dayId, order, usedFor, cost)

    return { id: Number(result.lastInsertRowid) }
  })

  // Save complete daily accounting record
  registerBusinessWriteHandler('accounting:save-daily', (_event, rawData: unknown) => {
    requireRole('admin', 'manager')
    const data = getObject(rawData)
    const date = validateDate(data)

    if (!Array.isArray(data.income) || !Array.isArray(data.expenses)) {
      throw new Error('Invalid daily accounting data')
    }

    const incomeItems = data.income.map((rawItem) => {
      const item = getObject(rawItem)

      if (
        typeof item.category !== 'string' ||
        !categories.includes(item.category as TransactionCategory)
      ) {
        throw new Error('Invalid income category')
      }

      return {
        category: item.category,
        unit: getNumber(item.unit, 'Unit'),
        price: getNumber(item.price, 'Price')
      }
    })

    if (incomeItems.length !== 8) {
      throw new Error('All eight income categories are required')
    }

    if (new Set(incomeItems.map((item) => item.category)).size !== 8) {
      throw new Error('Duplicate income categories')
    }

    const expenseItems = data.expenses.map((rawItem) => {
      const item = getObject(rawItem)

      if (typeof item.usedFor !== 'string') {
        throw new Error('Invalid expense description')
      }

      const usedFor = item.usedFor.trim()

      if (!usedFor || usedFor.length > 500) {
        throw new Error('Expense description must be 1–500 characters')
      }

      const id = item.id === undefined ? undefined : Number(item.id)
      if (id !== undefined && (!Number.isSafeInteger(id) || id <= 0)) {
        throw new Error('Invalid expense ID')
      }

      return {
        id,
        usedFor,
        cost: getNumber(item.cost, 'Cost')
      }
    })

    const saveRecord = db.transaction(() => {
      const dayId = getBusinessDayId(db, date)
      const outstanding = db.prepare(`
        SELECT COUNT(*) AS count
        FROM daily_transactions
        WHERE business_day_id = ? AND price > amount_paid
      `).get(dayId) as { count: number }
      if (outstanding.count > 0) {
        throw new Error('This day contains unpaid customer bills. Record or settle those bills from Unpaid Bills before replacing the daily accounting record.')
      }

      const paymentHistory = db.prepare(`
        SELECT COUNT(*) AS count
        FROM bill_payments p
        JOIN daily_transactions t ON t.id = p.transaction_id
        WHERE t.business_day_id = ?
      `).get(dayId) as { count: number }
      if (paymentHistory.count > 0) {
        throw new Error('This day contains recorded payment history. Daily accounting replacement is blocked to protect those immutable payment records.')
      }

      const existingIncome = db.prepare(`
        SELECT id, category, unit, price
        FROM daily_transactions
        WHERE business_day_id = ?
      `).all(dayId) as Array<{ id: number; category: string; unit: number; price: number }>
      const incomeByCategory = new Map(existingIncome.map((item) => [item.category, item]))

      const updateIncome = db.prepare(`
        UPDATE daily_transactions
        SET unit = ?, price = ?
        WHERE id = ? AND (unit IS NOT ? OR price IS NOT ?)
      `)
      const insertIncome = db.prepare(`
        INSERT INTO daily_transactions
          (business_day_id, entry_order, category, unit, price)
        VALUES (?, ?, ?, ?, ?)
      `)

      incomeItems.forEach((item, index) => {
        const existing = incomeByCategory.get(item.category)
        if (existing) {
          updateIncome.run(item.unit, item.price, existing.id, item.unit, item.price)
        } else {
          insertIncome.run(dayId, index + 1, item.category, item.unit, item.price)
        }
      })

      const existingExpenses = db.prepare(`
        SELECT id FROM daily_expenses WHERE business_day_id = ?
      `).all(dayId) as Array<{ id: number }>
      const existingExpenseIds = new Set(existingExpenses.map((item) => item.id))
      const submittedExpenseIds = expenseItems
        .filter((item): item is typeof item & { id: number } => item.id !== undefined)
        .map((item) => item.id)

      if (new Set(submittedExpenseIds).size !== submittedExpenseIds.length) {
        throw new Error('Duplicate expense IDs')
      }
      if (submittedExpenseIds.some((id) => !existingExpenseIds.has(id))) {
        throw new Error('An expense does not belong to the selected day or no longer exists. Reload the record and try again.')
      }

      const updateExpense = db.prepare(`
        UPDATE daily_expenses
        SET used_for = ?, cost = ?
        WHERE id = ? AND (used_for IS NOT ? OR cost IS NOT ?)
      `)
      const insertExpense = db.prepare(`
        INSERT INTO daily_expenses
          (business_day_id, entry_order, used_for, cost)
        VALUES (?, ?, ?, ?)
      `)

      expenseItems.forEach((item, index) => {
        if (item.id !== undefined) {
          updateExpense.run(item.usedFor, item.cost, item.id, item.usedFor, item.cost)
        } else {
          insertExpense.run(dayId, index + 1, item.usedFor, item.cost)
        }
      })

      const deleteRemovedExpenses = db.prepare(`
        DELETE FROM daily_expenses
        WHERE business_day_id = ? AND id = ?
      `)
      for (const id of existingExpenseIds) {
        if (!submittedExpenseIds.includes(id)) {
          deleteRemovedExpenses.run(dayId, id)
        }
      }

      const totalIncome = incomeItems.reduce((sum, item) => sum + item.price, 0)

      const totalExpenses = expenseItems.reduce((sum, item) => sum + item.cost, 0)

      return {
        success: true,
        totalIncome,
        totalExpenses,
        netIncome: totalIncome - totalExpenses
      }
    })

    return saveRecord()
  })
}
