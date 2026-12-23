# LAN transport security groundwork

Status: local cryptographic protocol and strict decrypted-envelope binding only. No listener, socket, HTTP endpoint, or LAN data transfer is enabled.

## Encrypted frame format

`src/main/database/sync-lan-protocol.ts` defines a versioned, bounded message envelope for one sync change:

- AES-256-GCM encryption with a fresh 96-bit nonce and authenticated routing metadata.
- Ed25519 signature over the canonical header, ciphertext, and authentication tag.
- Explicit sender and recipient device UUIDs, message UUID, per-device sequence, and creation timestamp.
- Strict envelope shape, canonical Base64 encoding, 1 MiB plaintext limit, and a two-minute default clock-skew window.
- Signature verification occurs before decryption. The verifier must use the active, non-revoked device credential registry.
- Directional AES keys are derived with HKDF-SHA-256 from a 32-byte pairing secret. A->B and B->A keys are distinct.

The frame functions accept signing and verification callbacks so the main process can use `signLocalDeviceMessage` and `verifyDeviceMessage` without exposing private keys to the renderer.

## Decrypted change binding

`src/main/database/sync-lan-receiver.ts` provides `decodeLanSyncChangePayload`. Before a decoded change can be passed to the database processor, it:

- Rejects invalid UTF-8, malformed JSON, arrays, and unexpected top-level fields.
- Requires a supported protocol version, entity type, operation, UUIDs, and positive safe-integer versions.
- Requires the change origin device ID to match the authenticated frame sender.
- Requires the change device sequence to exactly match the signed frame sequence.
- Requires the entity UUID and version to match the nested entity payload.

This helper only binds the authenticated envelope to its contents. Detailed business-field validation and durable inbox/replay handling remain in `applyIncomingSyncChange`; this helper does not itself authorize a peer or write to SQLite.

## Mandatory receiver checks

Opening a frame is not the same as applying a sync change. A future transport integration must:

1. Verify the frame sender is an active paired device and the local device is the intended recipient.
2. Decrypt the frame and call `decodeLanSyncChangePayload`.
3. Pass the decoded change to `applyIncomingSyncChange`; its durable inbox fingerprint, deduplication, and expected-next-sequence checks provide replay protection and idempotent retry.
4. Send an acknowledgement only after the incoming processor has committed its transaction.
5. Never acknowledge a rejected frame or a change whose apply result was not durably committed.

The timestamp window limits stale traffic but is not a substitute for the durable sequence/inbox checks.

## Not implemented yet — do not enable a listener

- The existing manual pairing manager deliberately discards its ephemeral session key after identity exchange. It does not provision or persist the pairing secret or directional transport keys.
- A safe per-peer key lifecycle is still required: store derived directional keys only using OS-backed safeStorage, define rotation/re-pair behavior, and ensure revocation immediately disables key use. Do not put these keys in SQLite backups, Drive, or source control.
- HTTPS server/client certificate provisioning and mutual TLS are not implemented. The encrypted frame is an additional application-layer protection, not a replacement for TLS.
- No interface-selection UI, private-address validation, bind restrictions, firewall guidance, rate limiting, bounded streaming parser, listener lifecycle, retry loop, acknowledgement sender, or transport status UI exists.
- No conflict-resolution or post-restore recovery workflow is complete. Devices in `pending_approval`, `bootstrap_review_required`, or `recovery_required` must not exchange business data.

Do not bind to `0.0.0.0`, a public interface, or expose a port to the internet. A LAN listener must remain disabled until key provisioning, mutual TLS, interface binding, authorization, replay handling, backpressure, and two-computer acceptance tests are implemented.
