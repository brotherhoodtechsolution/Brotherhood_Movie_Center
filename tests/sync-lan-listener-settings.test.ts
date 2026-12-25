import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import {
  persistLanListenerEndpointSettings,
  readLanListenerEndpointSettings
} from '../src/main/database/sync-lan-listener-settings.ts'

function database(): Database.Database {
  const db = new Database(':memory:')
  db.exec(`
    CREATE TABLE app_settings (
      setting_key TEXT PRIMARY KEY,
      setting_value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE audit_logs (
      user_id INTEGER,
      action TEXT,
      entity TEXT,
      details TEXT
    );
  `)
  return db
}

test('LAN endpoint settings default safely and restore saved values', () => {
  const db = database()
  try {
    assert.deepEqual(readLanListenerEndpointSettings(db), {
      interfaceName: '',
      address: '',
      port: 8765
    })

    persistLanListenerEndpointSettings(
      db,
      { interfaceName: 'Wi-Fi', address: '192.168.1.20', port: 4444 },
      7,
      { address: '192.168.1.20', port: 4444 }
    )
    assert.deepEqual(readLanListenerEndpointSettings(db), {
      interfaceName: 'Wi-Fi',
      address: '192.168.1.20',
      port: 4444
    })
    assert.deepEqual(
      db.prepare('SELECT user_id, action, entity, details FROM audit_logs').get(),
      {
        user_id: 7,
        action: 'lan-listener-started',
        entity: 'sync',
        details: JSON.stringify({ address: '192.168.1.20', port: 4444 })
      }
    )
  } finally {
    db.close()
  }
})

test('LAN endpoint settings replace the previous endpoint as one transaction', () => {
  const db = database()
  try {
    persistLanListenerEndpointSettings(
      db,
      { interfaceName: 'Ethernet', address: '192.168.1.10', port: 8765 },
      7,
      { address: '192.168.1.10', port: 8765 }
    )
    persistLanListenerEndpointSettings(
      db,
      { interfaceName: 'Wi-Fi', address: '192.168.1.20', port: 4444 },
      7,
      { address: '192.168.1.20', port: 4444 }
    )
    assert.deepEqual(readLanListenerEndpointSettings(db), {
      interfaceName: 'Wi-Fi',
      address: '192.168.1.20',
      port: 4444
    })
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM app_settings WHERE setting_key LIKE 'lan_%'").get() as { count: number }).count,
      3
    )
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM audit_logs WHERE action = 'lan-listener-started'").get() as { count: number }).count,
      2
    )
  } finally {
    db.close()
  }
})

test('LAN endpoint settings fall back to the default port when stored port is invalid', () => {
  const db = database()
  try {
    db.prepare('INSERT INTO app_settings (setting_key, setting_value) VALUES (?, ?)').run('lan_port', '80')
    assert.deepEqual(readLanListenerEndpointSettings(db), {
      interfaceName: '',
      address: '',
      port: 8765
    })
  } finally {
    db.close()
  }
})

test('LAN endpoint persistence rolls back settings when audit logging fails', () => {
  const db = database()
  try {
    db.exec(`
      CREATE TRIGGER reject_lan_audit BEFORE INSERT ON audit_logs
      BEGIN
        SELECT RAISE(ABORT, 'audit log unavailable');
      END;
    `)
    assert.throws(
      () => persistLanListenerEndpointSettings(
        db,
        { interfaceName: 'Wi-Fi', address: '192.168.1.20', port: 4444 },
        7,
        { address: '192.168.1.20', port: 4444 }
      ),
      /audit log unavailable/
    )
    assert.deepEqual(readLanListenerEndpointSettings(db), {
      interfaceName: '',
      address: '',
      port: 8765
    })
  } finally {
    db.close()
  }
})
