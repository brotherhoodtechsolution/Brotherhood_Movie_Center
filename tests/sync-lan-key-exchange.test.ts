import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createHash,
  sign as cryptoSign,
  verify as cryptoVerify,
  generateKeyPairSync,
  type KeyObject
} from 'node:crypto'
import {
  createLanKeyExchangeOffer,
  createLanKeyExchangeResponse,
  acceptLanKeyExchangeResponse,
  completeLanKeyExchangeResponse,
  verifyLanKeyExchangeAcknowledgement,
  clearLanKeyExchangeState,
  type LanKeyExchangeIdentity,
  type LanKeyExchangeSign,
  type LanKeyExchangeVerify
} from '../src/main/database/sync-lan-key-exchange.ts'

function identity(deviceId: string): {
  identity: LanKeyExchangeIdentity
  privateKey: KeyObject
  publicKey: KeyObject
} {
  const pair = generateKeyPairSync('ed25519')
  const der = pair.publicKey.export({ format: 'der', type: 'spki' })
  return {
    identity: {
      deviceId,
      credentialId: deviceId.replace(/.$/, '1'),
      keyFingerprint: createHash('sha256').update(der).digest('hex')
    },
    privateKey: pair.privateKey,
    publicKey: pair.publicKey
  }
}

function signer(privateKey: KeyObject): LanKeyExchangeSign {
  return async (message) => cryptoSign(null, message, privateKey).toString('base64url')
}

function verifier(peers: Map<string, ReturnType<typeof identity>>): LanKeyExchangeVerify {
  return (deviceId, credentialId, fingerprint, message, signature) => {
    const peer = peers.get(deviceId)
    if (!peer || peer.identity.credentialId !== credentialId ||
        peer.identity.keyFingerprint !== fingerprint) return false
    try {
      return cryptoVerify(null, message, peer.publicKey, Buffer.from(signature, 'base64url'))
    } catch {
      return false
    }
  }
}

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const NOW = 1_800_000_000_000

test('approved devices derive the same LAN transport secret through signed ephemeral key exchange', async () => {
  const a = identity(A)
  const b = identity(B)
  const peers = new Map([[A, a], [B, b]])
  const verify = verifier(peers)

  const offered = await createLanKeyExchangeOffer(a.identity, signer(a.privateKey), NOW)
  const responded = await createLanKeyExchangeResponse(
    offered.offer, b.identity, verify, signer(b.privateKey), NOW + 100
  )
  const accepted = await acceptLanKeyExchangeResponse(
    offered.state, responded.response, verify, signer(a.privateKey), NOW + 200
  )
  const completed = await completeLanKeyExchangeResponse(
    responded.state, accepted.confirmation, verify, signer(b.privateKey), NOW + 300
  )
  const initiatorSecret = verifyLanKeyExchangeAcknowledgement(
    accepted.state, completed.acknowledgement, verify, NOW + 400
  )

  assert.equal(initiatorSecret.length, 32)
  assert.deepEqual(initiatorSecret, completed.sharedSecret)
  assert.equal(accepted.state.sharedSecret.every((byte) => byte === 0), true)
  initiatorSecret.fill(0)
  completed.sharedSecret.fill(0)
  clearLanKeyExchangeState(accepted.state)
  clearLanKeyExchangeState(responded.state)
})

test('LAN key exchange rejects altered signed responses and does not release a secret', async () => {
  const a = identity(A)
  const b = identity(B)
  const peers = new Map([[A, a], [B, b]])
  const offered = await createLanKeyExchangeOffer(a.identity, signer(a.privateKey), NOW)
  const responded = await createLanKeyExchangeResponse(
    offered.offer, b.identity, verifier(peers), signer(b.privateKey), NOW + 100
  )
  const altered = { ...responded.response, nonce: Buffer.alloc(32, 7).toString('base64url') }

  await assert.rejects(
    () => acceptLanKeyExchangeResponse(
      offered.state, altered, verifier(peers), signer(a.privateKey), NOW + 200
    ),
    /does not match the signed offer|not signed by the approved peer credential|signature/
  )
  assert.equal(offered.state.consumed, true)
  clearLanKeyExchangeState(responded.state)
})

test('LAN key exchange rejects an altered confirmation and expires unfinished exchanges', async () => {
  const a = identity(A)
  const b = identity(B)
  const peers = new Map([[A, a], [B, b]])
  const verify = verifier(peers)
  const offered = await createLanKeyExchangeOffer(a.identity, signer(a.privateKey), NOW)
  const responded = await createLanKeyExchangeResponse(
    offered.offer, b.identity, verify, signer(b.privateKey), NOW + 100
  )
  const accepted = await acceptLanKeyExchangeResponse(
    offered.state, responded.response, verify, signer(a.privateKey), NOW + 200
  )
  const altered = { ...accepted.confirmation, transcriptDigest: '0'.repeat(64) }
  await assert.rejects(
    () => completeLanKeyExchangeResponse(
      responded.state, altered, verify, signer(b.privateKey), NOW + 300
    ),
    /does not match the authenticated transcript/
  )
  clearLanKeyExchangeState(accepted.state)

  const expired = await createLanKeyExchangeOffer(a.identity, signer(a.privateKey), NOW)
  await assert.rejects(
    () => createLanKeyExchangeResponse(
      expired.offer, b.identity, verify, signer(b.privateKey), NOW + 3 * 60 * 1000 + 1
    ),
    /invalid or expired/
  )
  clearLanKeyExchangeState(expired.state)
});
