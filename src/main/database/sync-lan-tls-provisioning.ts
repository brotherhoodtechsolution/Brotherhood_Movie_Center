import type { SecureStorageAdapter } from './sync-device-key-storage.ts'
import { generateLanTlsCa } from './sync-lan-tls-certificates.ts'
import {
  loadLanTlsCaMaterial,
  storeLanTlsCaMaterial
} from './sync-lan-tls-ca-storage.ts'
import {
  createLanTlsCaAttestation,
  type LanTlsCaAttestation,
  type LanTlsAttestationSigner
} from './sync-lan-tls-identity.ts'

const MISSING_CA_MESSAGE = 'LAN TLS CA material is missing; secure provisioning is required.'

export interface LanTlsCaProvisioningResult {
  attestation: LanTlsCaAttestation
  created: boolean
}

/**
 * Loads this installation's existing LAN trust anchor, or creates it only
 * when the storage file is genuinely absent. Corrupt, undecryptable, expired,
 * or mismatched material is never replaced automatically.
 */
export async function ensureLocalLanTlsCa(
  safeStorage: SecureStorageAdapter,
  storageDirectory: string,
  deviceId: string,
  signer: LanTlsAttestationSigner,
  platform: NodeJS.Platform = process.platform
): Promise<LanTlsCaProvisioningResult> {
  let created = false
  let material

  try {
    material = await loadLanTlsCaMaterial(safeStorage, storageDirectory, deviceId, platform)
  } catch (error) {
    if (!(error instanceof Error) || error.message !== MISSING_CA_MESSAGE) throw error

    const generated = await generateLanTlsCa(deviceId)
    await storeLanTlsCaMaterial(
      safeStorage,
      storageDirectory,
      deviceId,
      generated.certificatePem,
      generated.privateKeyPem,
      platform
    )
    created = true
    material = await loadLanTlsCaMaterial(safeStorage, storageDirectory, deviceId, platform)
  }

  const attestation = await createLanTlsCaAttestation(
    deviceId,
    material.certificatePem,
    signer
  )

  return { attestation, created }
}
