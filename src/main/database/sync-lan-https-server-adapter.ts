import { isIP } from 'node:net'
import type Database from 'better-sqlite3'
import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { loadLanTlsCaMaterial } from './sync-lan-tls-ca-storage.ts'
import { issueLanTlsCertificate } from './sync-lan-tls-certificates.ts'
import { createDatabaseLanIncomingFrameProcessor } from './sync-lan-incoming-processor.ts'
import {
  createLanTlsPeerAuthorizer,
  listActiveLanTlsCaTrust
} from './sync-lan-tls-trust.ts'
import type { LanHttpsServerOptions } from './sync-lan-https-server.ts'
import { validateLanPort } from './sync-lan-network-policy.ts'

/**
 * Composes the production HTTPS listener callbacks and TLS material from the
 * current local identity and administrator-approved peer trust registry.
 *
 * This function only prepares configuration. It deliberately does not open a
 * socket; the application must add an explicit, administrator-controlled
 * listener lifecycle before calling startLanMutualTlsServer.
 */
export async function createDatabaseLanHttpsServerOptions(
  db: Database.Database,
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  selection: Pick<LanHttpsServerOptions, 'interfaceName' | 'address' | 'port'>,
  platform: NodeJS.Platform = process.platform
): Promise<LanHttpsServerOptions> {
  if (typeof selection.interfaceName !== 'string' ||
      !selection.interfaceName.trim() || selection.interfaceName.length > 128) {
    throw new Error('A specific LAN network interface must be selected.')
  }
  if (typeof selection.address !== 'string' || isIP(selection.address) !== 4) {
    throw new Error('A specific IPv4 LAN address must be selected.')
  }
  const port = validateLanPort(selection.port)

  const local = db.prepare(
    "SELECT setting_value FROM app_settings WHERE setting_key = 'sync_device_id'"
  ).get() as { setting_value: string } | undefined
  if (!local?.setting_value) throw new Error('Local sync device identity is missing.')

  const localState = db.prepare(`
    SELECT d.status AS deviceStatus, s.sync_status AS syncStatus
    FROM devices d
    INNER JOIN sync_state s ON s.device_id = d.id
    WHERE d.id = ?
  `).get(local.setting_value) as { deviceStatus: string; syncStatus: string } | undefined
  if (!localState || localState.deviceStatus !== 'active' ||
      !['idle', 'synced'].includes(localState.syncStatus)) {
    throw new Error('Local device must be active and outside bootstrap or recovery review before LAN can be configured.')
  }

  const trustedPeers = listActiveLanTlsCaTrust(db)
  if (trustedPeers.length === 0) {
    throw new Error('No administrator-approved LAN TLS peer certificates are available.')
  }

  const localCa = await loadLanTlsCaMaterial(
    safeStorage, storageDirectory, local.setting_value, platform
  )
  const serverCertificate = await issueLanTlsCertificate(
    local.setting_value,
    'server',
    localCa.certificatePem,
    localCa.privateKeyPem,
    { ipAddresses: [selection.address] }
  )

  return {
    interfaceName: selection.interfaceName,
    address: selection.address,
    port,
    tls: {
      key: serverCertificate.privateKeyPem,
      cert: serverCertificate.certificatePem + '\\n' + localCa.certificatePem,
      ca: trustedPeers.map((peer) => peer.certificatePem)
    },
    authorizePeer: createLanTlsPeerAuthorizer(db),
    processFrame: createDatabaseLanIncomingFrameProcessor(
      db, safeStorage, storageDirectory, platform
    )
  }
}
