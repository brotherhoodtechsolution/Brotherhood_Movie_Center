import type Database from 'better-sqlite3'

export interface LanListenerEndpointSettings {
  interfaceName: string
  address: string
  port: number
}

const DEFAULT_LAN_PORT = 8765

export function readLanListenerEndpointSettings(
  db: Database.Database
): LanListenerEndpointSettings {
  const rows = db.prepare(
    "SELECT setting_key AS key, setting_value AS value FROM app_settings WHERE setting_key IN ('lan_interface_name', 'lan_address', 'lan_port')"
  ).all() as { key: string; value: string }[]
  const settings = new Map(rows.map((row) => [row.key, row.value]))
  const port = Number(settings.get('lan_port') ?? String(DEFAULT_LAN_PORT))

  return {
    interfaceName: settings.get('lan_interface_name') ?? '',
    address: settings.get('lan_address') ?? '',
    port: Number.isInteger(port) && port >= 1024 && port <= 65535
      ? port
      : DEFAULT_LAN_PORT
  }
}

export function persistLanListenerEndpointSettings(
  db: Database.Database,
  endpoint: LanListenerEndpointSettings,
  actorId: number,
  started: { address: string; port: number }
): void {
  db.transaction(() => {
    const saveSetting = db.prepare(`
      INSERT INTO app_settings (setting_key, setting_value, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(setting_key) DO UPDATE SET
        setting_value = excluded.setting_value,
        updated_at = CURRENT_TIMESTAMP
    `)
    saveSetting.run('lan_interface_name', endpoint.interfaceName)
    saveSetting.run('lan_address', endpoint.address)
    saveSetting.run('lan_port', String(endpoint.port))
    db.prepare("INSERT INTO audit_logs (user_id, action, entity, details) VALUES (?, 'lan-listener-started', 'sync', ?)")
      .run(actorId, JSON.stringify(started))
  })()
}
