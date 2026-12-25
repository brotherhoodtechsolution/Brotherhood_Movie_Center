# LAN transport security groundwork

Current status: the administrator-controlled TLS 1.3 mutual-authenticated LAN HTTPS listener is integrated with secure IPC and the Settings screen. Its private IPv4 endpoint is persisted only after a successful start; it is never started automatically. Incoming frames are authenticated and durably processed. Automated real-network, two-computer acceptance testing and full outbound/internet synchronization remain incomplete. The historical implementation notes below describe earlier stages and are superseded by the current integration status in the final section.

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

**Not enabled in the application:** the HTTPS server primitive is intentionally not wired into startup or renderer IPC. Certificate generation now exists in `sync-lan-tls-certificates.ts`: it creates a per-device P-256 self-signed CA and issues short-lived, SAN-bound server/client leaf certificates with separate extended key usages. `sync-lan-tls-ca-storage.ts` encrypts CA private keys using OS-backed Electron safeStorage and refuses to overwrite existing material. `sync-lan-tls-provisioning.ts` creates the local CA only when the storage file is genuinely missing, reuses a valid existing CA, and fails closed for corrupt, mismatched, expired, or undecryptable material. Startup ensures this CA after the Ed25519 device signing identity is ready and creates a signed CA attestation; no private CA key is exposed to renderer IPC. `sync-lan-tls-trust.ts` requires an active paired device, completed sync/recovery state, a valid attestation signed by the exact active Ed25519 credential, and explicit active-administrator approval. The trust registry audits approval/revocation and rechecks current device, credential, and sync state. `authorizeLanTlsPeerCertificate` now validates a client-auth leaf's device-bound subject, validity, EKU, issuing approved CA, and certificate signature. These are security primitives and startup provisioning only: the approval workflow is not exposed through admin IPC/UI, certificate-chain authorization is not yet wired into the HTTPS server, and there is no HTTPS client/outbox sender, acknowledgement persistence/retry integration, administrator network settings, or two-computer acceptance test. No LAN socket is started and no business data is transmitted.

## TLS certificate identity and lifecycle

The TLS trust model must remain subordinate to the existing approved Ed25519 device identity. A certificate chain that merely validates cryptographically is not sufficient authorization to exchange business data.

### Per-device certificate authority

- Each installation will generate a dedicated TLS CA key pair, separate from its Ed25519 application-signing key.
- The CA private key is encrypted with Electron OS-backed safeStorage and is never stored in SQLite, backups, Drive, Telegram, renderer state, or logs.
- The public CA certificate and its SHA-256 fingerprint are public identity metadata. They are bound to the installation's device UUID and active Ed25519 credential by an Ed25519-signed attestation exchanged only after administrator approval.
- The receiving installation verifies the attestation against the exact active Ed25519 credential already approved for that device, then records the CA fingerprint as that peer's TLS trust anchor. A CA fingerprint supplied without a valid identity signature is never trusted.
- A device CA issues separate short-lived TLS leaf certificates for server and client use. Leaf certificates must carry the correct extended key usage, a bounded validity period, and the server's explicitly selected LAN IP address in its subject alternative name when used as a server certificate.
- The peer's TLS trust bundle contains only CA certificates for currently approved peers. It must not append system-wide or public roots as a fallback for this private transport.

### Connection authorization

1. TLS 1.3 validates the peer's leaf certificate against the pinned peer CA.
2. The application obtains the full presented certificate chain and identifies the exact pinned CA fingerprint that issued the leaf.
3. The application maps that CA fingerprint to one device UUID and then re-reads that device's current status, active Ed25519 credential, and sync/recovery state from SQLite for every request.
4. The request is rejected unless the device is active, its credential remains active, and neither side is awaiting bootstrap or recovery review.
5. The encrypted application frame is independently signature-verified, decrypted, bound to its sender/recipient and sequence, and durably applied before an acknowledgement is returned.

The TLS CA fingerprint is a transport credential, not a replacement for the Ed25519 application identity. The application frame signature and durable inbox checks remain mandatory.

### Rotation and revocation

- Leaf certificates are rotated before expiry. A leaf rotation under the same pinned CA does not change the device identity.
- CA rotation requires a new Ed25519-signed attestation, explicit administrator review, and a controlled overlap period. The old CA is removed from trust only after the new CA is confirmed on both peers.
- Device or Ed25519 credential revocation immediately blocks the corresponding CA fingerprint in application authorization. Trust-bundle cleanup is defense in depth, not the revocation authority.
- Restoring a business backup must not silently restore or reactivate a previously revoked CA. Device identity, active credential, and revocation state must be reconciled before LAN transport can resume.

### Implementation gate

Certificate issuance and encrypted storage are implemented with `@peculiar/x509` and OS-backed `safeStorage`. Startup provisions the local CA fail-closed and creates a signed CA attestation. The administrator-reviewed trust registry, peer certificate authorization, database-backed HTTPS server adapter, and outgoing HTTPS sender are also implemented as main-process primitives. The adapter and sender are not yet wired into an application listener/scheduler or administrator pairing UI. Before enabling transport, complete the remaining gates below and pass real two-computer tests.


## Administrator-approved TLS CA trust registry

`sync-lan-tls-trust.ts` and migration 014 add a database-backed trust registry. An incoming CA is accepted only when its self-signed certificate and fingerprint validate, its Ed25519 attestation verifies against the caller-supplied active-device verifier, the device is active and its sync state is `idle` or `synced`, and an active administrator explicitly approves it. The stored row is bound to the exact active credential and approval is audited. Revocation is audited and cannot be reversed for the same fingerprint; rotation must present a newly attested CA. `listActiveLanTlsCaTrust` filters out anchors whose device, credential, or sync state is no longer active/ready.

**Integration boundary:** these functions are database/security primitives only. They are not exposed through IPC or UI and are not yet used to build TLS trust bundles or authorize presented certificate chains. No listener is enabled.


## Current LAN transport implementation status

- `sync-lan-https-server-adapter.ts` prepares a server certificate for one explicitly selected private IPv4 address, trusts only active administrator-approved peer CAs, and composes live peer-certificate authorization with the durable incoming frame processor. It does not open a socket.
- `sync-lan-https-client.ts` claims one ordered outbox item, encrypts and signs it with the peer-specific directional transport key, and sends it over TLS 1.3 mutual authentication. The client pins the selected peer CA, checks the server certificate device CN and the IP subject alternative name, bounds the acknowledgement body, and persists an acknowledgement only when the returned change ID exactly matches the claimed outbox item. Failure uses the existing durable retry schedule.
- Peer endpoints must be explicitly configured private IPv4 addresses and valid ports. No network scan, wildcard bind, public address, or default interface is used.
- Unit tests cover server adapter composition, approved-CA-only trust, certificate IP binding, missing-trust rejection, and private endpoint validation.

**Not yet production-operational:** no application lifecycle starts the LAN listener; no background coordinator schedules the outbound sender; pairing/approval and peer endpoint management are not exposed in the administrator UI; internet/Google Drive sync is not yet unified with LAN transport; and no two-computer interoperability, interruption, duplicate-delivery, or recovery test has been completed. Keep LAN disabled until those gates pass.


## Latest delivery coordinator status

`sync-lan-delivery-coordinator.ts` now provides an explicitly invoked, single-flight bounded cycle over a caller-supplied list of peer UUIDs and private IPv4 endpoints. It processes each peer serially, stops on idle or the first failed delivery, rejects duplicate peers and invalid endpoints, and caps a run at 20 changes per peer. It contains no timer, startup hook, discovery, endpoint defaults, or automatic network activity. The caller must supply the approved peer list and invoke a cycle deliberately.

This coordinator is orchestration groundwork only. It is not registered in application startup, is not scheduled, and does not enable the HTTPS listener. Peer endpoint orchestration and two-computer acceptance tests remain required.


## Explicit listener lifecycle controller

`sync-lan-listener-controller.ts` adds a main-process lifecycle primitive for the eventual administrator-controlled listener:

- The listener remains stopped until a caller explicitly invokes `start()`; the controller has no startup hook, timer, or automatic retry.
- A single server instance is allowed. Concurrent start/stop operations are rejected.
- Listener configuration is prepared at start time, so current device and peer trust checks are re-evaluated rather than relying on stale prepared settings.
- A failed preparation or bind returns the controller to the stopped state.
- A failed close retains the server handle and reports the listener as running, allowing a deliberate stop retry instead of falsely reporting that the socket is closed.
- Unit tests cover explicit start/stop, duplicate starts, failed preparation/bind, close retry, and overlapping lifecycle operations.

**Current boundary:** this low-level controller is connected to administrator-only IPC and the Settings > LAN Network screen. No socket is started by merely importing, constructing, navigating to settings, or launching the app. Real two-computer acceptance tests are still required before relying on LAN transport in production.


## Administrator-controlled LAN listener controls

The main process now exposes an explicit administrator-only lifecycle through secure IPC and the Settings > LAN Network section:

- The administrator must enter the exact network interface name, assigned private IPv4 address, and port for each start request.
- The existing database-backed adapter rebuilds TLS configuration from the current local CA and active approved peer trust records before binding.
- The HTTPS server binds only to the selected private interface/address; the mutual-TLS client certificate authorization and durable incoming frame processor remain mandatory.
- Start, stop, and status IPC handlers require an active administrator session and are registered through the trusted-renderer IPC wrapper.
- Start and stop actions are written to the audit log.
- No listener is started during application startup, settings navigation, or module import. No automatic discovery, retry loop, or background start is enabled.
- The interface name, private IPv4 address, and port are saved in `app_settings` only after a successful listener start, and are restored into the settings form after restart. The listener itself never starts automatically; an administrator must start it manually each session.
- The UI displays local listener state only. It does not claim that peers are connected or that internet/cloud synchronization is active.
