import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync } from 'node:crypto'
import test from 'node:test'
import Database from 'better-sqlite3'
import { initializeDatabase } from '../src/main/database/schema.ts'
import { runMigrations } from '../src/main/database/migrations/index.ts'
import { applyIncomingSyncChange, type IncomingSyncChange } from '../src/main/database/sync-incoming.ts'
import { assertValidSyncBootstrapSnapshot, createSyncBootstrapSnapshot, importSyncBootstrapSnapshot } from '../src/main/database/sync-bootstrap.ts'
import { activateDeviceCredential, registerDeviceCredential } from '../src/main/database/sync-device-credentials.ts'

const sourceDevice = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function createDatabase(): Database.Database {
  const db = new Database(':memory:')
  db.pragma('foreign_keys = ON')
  initializeDatabase(db)
  runMigrations(db)
  db.prepare(`
    INSERT INTO users(username, password_hash, role, app_role, is_active)
    VALUES ('local-admin', 'not-a-real-password-hash', 'admin', 'admin', 1)
  `).run()
  return db
}

function addApprovedPeer(db: Database.Database, deviceId: string): void {
  db.prepare("INSERT INTO devices(id, device_name, status) VALUES (?, 'Remote computer', 'active')").run(deviceId)
  db.prepare("INSERT INTO sync_state(device_id, last_server_sequence, sync_status) VALUES (?, 0, 'idle')").run(deviceId)
  const pair = generateKeyPairSync('ed25519')
  const credential = registerDeviceCredential(
    db,
    deviceId,
    pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  )
  activateDeviceCredential(db, credential.credentialId)
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return Object.fromEntries(Object.keys(object).sort().map(key => [key, canonicalize(object[key])]))
  }
  return value
}

function orderChange(input: {
  changeId: string
  sequence: number
  orderId: string
  operation: 'INSERT' | 'UPDATE' | 'DELETE'
  version: number
  status?: 'pending' | 'accepted' | 'cancelled'
  acceptedByName?: string | null
  acceptedAt?: string | null
}): IncomingSyncChange {
  const status = input.status ?? 'pending'
  return {
    changeId: input.changeId,
    originDeviceId: sourceDevice,
    deviceSequence: input.sequence,
    protocolVersion: 1,
    entityType: 'order',
    entitySyncId: input.orderId,
    operation: input.operation,
    entityVersion: input.version,
    payload: {
      syncId: input.orderId,
      version: input.version,
      customerName: 'Customer One',
      customerPhone: '+251900000000',
      itemDescription: 'Movie collection',
      quantity: 2,
      notes: 'Keep original packaging',
      status,
      createdByName: 'Original Creator',
      createdAt: '2026-12-28 09:00:00',
      acceptedByName: input.acceptedByName ?? null,
      acceptedAt: input.acceptedAt ?? null
    }
  }
}

test('local order inserts and acceptance updates enter the ordered cloud journal with actor names', () => {
  const db = createDatabase()
  try {
    const creator = db.prepare("SELECT id FROM users WHERE username = 'local-admin'").get() as { id: number }
    const inserted = db.prepare(`
      INSERT INTO orders(customer_name, customer_phone, item_description, quantity, notes, created_by, created_by_name)
      VALUES ('Customer One', '+251900000000', 'Movie collection', 2, 'Notes', ?, 'Original Creator')
    `).run(creator.id)
    const orderId = Number(inserted.lastInsertRowid)
    const order = db.prepare('SELECT sync_id, version FROM orders WHERE id = ?').get(orderId) as { sync_id: string; version: number }
    assert.match(order.sync_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
    assert.equal(order.version, 1)

    db.prepare(`
      UPDATE orders SET status = 'accepted', accepted_by = ?, accepted_by_name = 'Local Manager',
        accepted_at = '2026-12-28 10:00:00'
      WHERE id = ?
    `).run(creator.id, orderId)

    const events = db.prepare(`
      SELECT entity_type, operation, entity_version, payload
      FROM sync_queue ORDER BY device_sequence
    `).all() as Array<{ entity_type: string; operation: string; entity_version: number; payload: string }>
    assert.equal(events.length, 2)
    assert.deepEqual(events.map(item => [item.entity_type, item.operation, item.entity_version]), [
      ['order', 'INSERT', 1],
      ['order', 'UPDATE', 2]
    ])
    const payload = JSON.parse(events[1].payload) as Record<string, unknown>
    assert.equal(payload.createdByName, 'Original Creator')
    assert.equal(payload.acceptedByName, 'Local Manager')
    assert.equal(payload.status, 'accepted')
  } finally {
    db.close()
  }
})

test('incoming order creation and acceptance preserve remote actor names without transferring user accounts', () => {
  const db = createDatabase()
  try {
    addApprovedPeer(db, sourceDevice)
    const orderId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    const created = applyIncomingSyncChange(db, orderChange({
      changeId: '11111111111111111111111111111111',
      sequence: 1,
      orderId,
      operation: 'INSERT',
      version: 1
    }))
    assert.equal(created.status, 'applied')

    const accepted = applyIncomingSyncChange(db, orderChange({
      changeId: '22222222222222222222222222222222',
      sequence: 2,
      orderId,
      operation: 'UPDATE',
      version: 2,
      status: 'accepted',
      acceptedByName: 'Remote Manager',
      acceptedAt: '2026-12-28 10:00:00'
    }))
    assert.equal(accepted.status, 'applied')

    const restored = db.prepare(`
      SELECT o.customer_name, o.status, o.created_by_name, o.accepted_by_name,
        creator.username AS local_fk_user
      FROM orders o JOIN users creator ON creator.id = o.created_by
      WHERE o.sync_id = ?
    `).get(orderId) as {
      customer_name: string; status: string; created_by_name: string
      accepted_by_name: string; local_fk_user: string
    }
    assert.equal(restored.customer_name, 'Customer One')
    assert.equal(restored.status, 'accepted')
    assert.equal(restored.created_by_name, 'Original Creator')
    assert.equal(restored.accepted_by_name, 'Remote Manager')
    assert.equal(restored.local_fk_user, 'local-admin')
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM users').get() as { count: number }).count, 1)

    const deletion = orderChange({
      changeId: '33333333333333333333333333333333',
      sequence: 3,
      orderId,
      operation: 'DELETE',
      version: 3
    })
    const rejected = applyIncomingSyncChange(db, deletion)
    assert.equal(rejected.status, 'conflict')
    assert.equal((db.prepare('SELECT COUNT(*) AS count FROM orders').get() as { count: number }).count, 1)
  } finally {
    db.close()
  }
})

test('previous protocol-v1 checkpoints without an orders field remain valid', () => {
  const db = createDatabase()
  try {
    const current = createSyncBootstrapSnapshot(db)
    const legacyBody = Object.fromEntries(Object.entries(current)
      .filter(([key]) => key !== 'orders' && key !== 'contentSha256'))
    const legacy = {
      ...legacyBody,
      contentSha256: createHash('sha256')
        .update(JSON.stringify(canonicalize(legacyBody)))
        .digest('hex')
    }
    assertValidSyncBootstrapSnapshot(legacy)
  } finally {
    db.close()
  }
})

test('new checkpoints export and restore orders while preserving historical actor names', () => {
  const source = createDatabase()
  const receiver = createDatabase()
  try {
    const creator = source.prepare("SELECT id FROM users WHERE username = 'local-admin'").get() as { id: number }
    const acceptedBy = source.prepare(`
      INSERT INTO users(username, password_hash, role, app_role, is_active)
      VALUES ('remote-manager', 'not-a-real-password-hash', 'staff', 'manager', 1)
    `).run()
    const acceptedById = Number(acceptedBy.lastInsertRowid)
    source.prepare(`
      INSERT INTO orders(
        customer_name, customer_phone, item_description, quantity, notes, status,
        created_by, created_by_name, accepted_by, accepted_by_name, accepted_at
      ) VALUES ('Restored Customer', '', 'Print order', 3, 'Urgent', 'accepted',
        ?, 'Original Creator', ?, 'Original Manager', '2026-12-28 11:30:00')
    `).run(creator.id, acceptedById)

    const snapshot = createSyncBootstrapSnapshot(source)
    assert.equal(snapshot.orders?.length, 1)
    assert.equal(snapshot.orders?.[0].createdByName, 'Original Creator')
    assert.equal(snapshot.orders?.[0].acceptedByName, 'Original Manager')

    const sourceIdentity = source.prepare(
      "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
    ).get() as { setting_value: string }
    addApprovedPeer(receiver, sourceIdentity.setting_value)
    const imported = importSyncBootstrapSnapshot(receiver, snapshot)
    assert.equal(imported.orders, 1)

    const restored = receiver.prepare(`
      SELECT o.customer_name, o.status, o.created_by_name, o.accepted_by_name,
        creator.username AS local_fk_user
      FROM orders o JOIN users creator ON creator.id = o.created_by
      WHERE o.sync_id = ?
    `).get(snapshot.orders?.[0].syncId) as {
      customer_name: string; status: string; created_by_name: string
      accepted_by_name: string; local_fk_user: string
    }
    assert.deepEqual(restored, {
      customer_name: 'Restored Customer',
      status: 'accepted',
      created_by_name: 'Original Creator',
      accepted_by_name: 'Original Manager',
      local_fk_user: 'local-admin'
    })
    assert.equal((receiver.prepare('SELECT imported_orders FROM sync_bootstrap_imports WHERE snapshot_id = ?')
      .get(snapshot.snapshotId) as { imported_orders: number }).imported_orders, 1)
    assert.equal((receiver.prepare('SELECT COUNT(*) AS count FROM sync_queue').get() as { count: number }).count, 0)
  } finally {
    source.close()
    receiver.close()
  }
})
