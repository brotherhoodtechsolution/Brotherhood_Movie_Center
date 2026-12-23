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
- `src/main/database/sync-lan-key-storage.ts` now provides a main-process storage primitive for pairwise directional keys. It encrypts the complete peer-key vault with Electron safeStorage, keeps it outside SQLite/backups, binds each entry to the local device, peer UUID, active credential ID and SHA-256 fingerprint, replaces old keys on rotation, and refuses to load keys unless both devices and the exact peer credential are active and their sync states are `idle` or `synced`. Revocation and bootstrap/recovery review therefore block key retrieval immediately, even before encrypted-file cleanup. The local encrypted entry can also be explicitly removed. This module is not wired to IPC or a transport.
- HTTPS server/client certificate provisioning and mutual TLS are not implemented. The encrypted frame is an additional application-layer protection, not a replacement for TLS.
- `src/main/database/sync-lan-network-policy.ts` now provides a tested, fail-closed binding policy: callers must explicitly select a named interface and exact assigned IPv4 address; only RFC1918 private unicast addresses are accepted. Wildcard, public, loopback, link-local, multicast, broadcast, mismatched-interface, and unavailable-address selections are rejected. Ports below 1024 and outside the TCP range are rejected. This is policy groundwork only; there is not yet an interface-selection UI or socket listener.
- HTTPS server/client certificate provisioning and mutual TLS remain unimplemented, as do firewall guidance, rate limiting, bounded streaming parsing, listener lifecycle, retry loop, acknowledgement sender, and transport status UI.
- No conflict-resolution or post-restore recovery workflow is complete. Devices in `pending_approval`, `bootstrap_review_required`, or `recovery_required` must not exchange business data.

Do not bind to `0.0.0.0`, a public interface, or expose a port to the internet. A LAN listener must remain disabled until key provisioning, mutual TLS, interface binding, authorization, replay handling, backpressure, and two-computer acceptance tests are implemented.


## Pairwise key vault primitive

The local-only `sync-lan-key-storage.ts` module adds:
- OS-backed safeStorage encryption for `lan-transport-keys.json` in the dedicated secure-sync directory; no plaintext key material is written to SQLite, backup files, Drive, Telegram, or source control.
- Separate HKDF-derived outgoing and incoming AES-256-GCM keys, bound to the ordered sender/recipient device IDs.
- Vault entries bound to the exact approved peer credential ID and public-key fingerprint. A credential replacement makes the old entry unusable.
- Strict gates requiring both local and peer devices to be active, their active Ed25519 credentials to exist, and both sync states to be `idle` or `synced`. Pending approval, revocation, bootstrap review, recovery review, and other states fail closed.
- Re-provisioning replaces the prior entry for that peer; explicit local encrypted-entry removal is available. Database revocation blocks retrieval immediately even if the encrypted entry has not yet been removed.

**Current boundary:** the authenticated post-approval exchange is now orchestrated by the main-process session manager and surfaced through the administrator device-management flow. It derives the pairwise secret in memory and stores directional keys in the OS-encrypted vault. It still does not create a network listener or transmit business records.


## Authenticated post-approval key exchange protocol

The standalone `sync-lan-key-exchange.ts` protocol now defines a separate four-message exchange for deriving the pairwise transport master secret after device approval:

1. The initiating device creates a short-lived X25519 ephemeral key and nonce, then signs the offer with its registered Ed25519 identity.
2. The responder verifies the exact active peer credential, contributes its own X25519 ephemeral key and nonce, and signs a response bound to the offer digest.
3. The initiator verifies the responder's active credential, derives the shared secret with X25519 + HKDF-SHA-256, and signs a transcript-bound confirmation.
4. The responder verifies the confirmation, independently derives the same secret, and signs a final transcript-bound acknowledgement. The initiator releases its derived secret only after verifying that acknowledgement.

The exchange binds both device UUIDs, credential IDs, public-key fingerprints, ephemeral public keys, nonces, expiry, and the complete transcript. The derived 32-byte secret is returned only to trusted main-process callers; callers must pass it directly to the OS-encrypted peer-key vault and clear their buffer. It must never be sent to renderer IPC, logs, SQLite, backups, Drive, Telegram, or source control.

**Current implementation boundary:** this commit adds and tests the cryptographic protocol primitives only. It does not yet connect the protocol to the pairing/device-management UI, administrator approval IPC, the encrypted key vault, or a network transport. It does not enable LAN synchronization. Main-process orchestration must re-check both local and peer approval/credential state before every exchange stage and immediately before persisting keys; session state must be memory-only, bounded, single-use, and expire within three minutes.


## Main-process exchange orchestration

`sync-lan-key-exchange-session.ts` now coordinates the four protocol messages entirely in the Electron main process. Each stage reads the current local/peer device row and active Ed25519 credential from SQLite; it rejects pending, revoked, bootstrap-review, recovery-review, and other non-ready states. Peer signatures are verified against the exact currently active credential, not merely a supplied device ID.

The coordinator bounds active sessions, expires them after three minutes, makes each exchange single-use, and clears derived secret buffers on success and failure. The responder writes its encrypted peer-key entry before sending the final acknowledgement. The initiator writes its copy only after verifying that acknowledgement. The secret never crosses the IPC boundary; only the exchange message and a non-secret storage result are intended for the admin UI.

The session manager is registered through admin-only secure IPC and surfaced in the Device Management screen as a manual copy/paste exchange. Both devices must already have approved each other before an exchange can start. Only public signed exchange messages cross IPC; the derived secret remains in main-process memory and is passed directly to the encrypted key vault. A successful exchange only provisions encrypted directional keys; it does not start a listener or transmit business records.


## Explicit LAN interface binding policy

`src/main/database/sync-lan-network-policy.ts` implements a pure, testable policy for the future listener configuration:

- The caller must supply both a named interface and the exact address assigned to it; there is no automatic interface selection.
- Only RFC1918 private IPv4 unicast addresses are accepted in this first version. Public, wildcard, loopback, link-local, multicast, and broadcast addresses are rejected.
- The address must be present on the named, non-internal interface returned by the operating system.
- The TCP port must be an integer from 1024 through 65535.
- IPv6 and public-address binding are intentionally unsupported in this initial policy.

This module is not connected to a socket or settings UI. It cannot start network communication by itself. Mutual TLS and certificate provisioning must be completed before a listener can be safely enabled.


## Mutual-TLS HTTPS listener foundation

The new `sync-lan-https-server.ts` module adds a fail-closed HTTPS server primitive:

- TLS 1.3 minimum, mandatory client certificates, and mandatory certificate-chain validation against an explicitly supplied client CA.
- The listener binds only to the exact private IPv4 address on the explicitly named, currently active interface. It never uses a wildcard or chooses an interface automatically.
- The server requires trusted main-process callbacks to authorize the presented client certificate against the active paired-device registry and to process the encrypted frame.
- The only accepted route is `POST /v1/sync` with JSON content type. Request bodies are streamed with a 2 MiB cap; concurrent requests, connections, header size, and request time are bounded.
- A response acknowledgement is emitted only after the injected frame processor returns a durable `applied`, `duplicate`, or `conflict` result. Invalid frames receive no success acknowledgement.
- No TLS key, certificate, CA, peer registry, or processing callback is loaded from renderer-controlled input. No default port or interface exists.

**Not enabled in the application:** this module is intentionally not wired into app startup or renderer IPC. The project still needs a secure X.509 certificate provisioning/rotation/revocation workflow that binds each client certificate to an approved device identity, plus an HTTPS client/outbox sender, acknowledgement persistence/retry integration, administrator network settings, and two-computer acceptance tests. Until those pieces are complete, no LAN socket is started and no business data is transmitted.
