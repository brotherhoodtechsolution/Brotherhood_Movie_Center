# Synchronization implementation audit

Audit date: 2026-12-24  
Audited branch: `fix/ethiopian-calendar-and-validation`  
Audited commit: `bd66ff86991bb1ce0a36f4b53b2d3feb65227a17`

## Executive summary

The application has substantial local synchronization groundwork, but it does not yet provide automatic online or LAN business-data synchronization. Existing local SQLite operation is independent of network availability. Pairing and key exchange establish trust material; they do not transfer business records or run a synchronization schedule.

The existing approved design in [SYNC_ARCHITECTURE.md](./SYNC_ARCHITECTURE.md) specifies one protocol with:
- LAN transport between approved devices.
- Encrypted synchronization packages in a dedicated Google Drive folder for internet transport.
- Optional Telegram operational notifications only; Telegram is not a data transport.

This audit retains that documented direction. It does not introduce a separate central API/PostgreSQL architecture. Google Drive transport foundations and an in-process delivery scheduler have since been added on the feature branch; real two-computer validation remains outstanding.

## What exists

### Local database and change capture

- SQLite remains the per-installation working database.
- Migration 001 assigns stable synchronization UUIDs and creates device, queue, state, and initial conflict tables.
- Migration 004 adds per-device sequence counters, inbox and acknowledgement tables, and triggers that capture business-day, transaction, expense, business-profile, and payment changes.
- Outbox capture occurs in SQLite triggers, so changes made inside a SQLite transaction roll back with that transaction.
- Migration 005 protects bill-payment events from edits and deletion.
- Migration 006 records durable deletion tombstones.
- Migration 007 adds a transaction-scoped guard to prevent remote apply from generating new local outbox events.
- Migrations 008-012 add generic conflict records, inbox payload fingerprints, legacy opening paid balances, bootstrap manifests, and device credential registration.
- Migration 014 stores approved LAN TLS CA trust.

### Incoming apply and bootstrap

- `sync-incoming.ts` validates supported business change envelopes, enforces device sequence order, checks the active peer, fingerprints payloads, deduplicates retries, applies supported records by UUID, and records conflicts rather than silently overwriting concurrent edits.
- `sync-bootstrap.ts` exports/imports a versioned business snapshot and only imports into an empty receiver. It preserves the receiving installation's identity and sequence and records a one-time manifest.
- `sync-bootstrap-package.ts` provides AES-256-GCM package encryption/decryption. The caller must supply and protect the key; key distribution and transport integration are not connected.
- Restore safeguards preserve the local device identity and prevent sequence rollback; restore is blocked when unacknowledged sync work or unresolved conflicts exist.

### Pairing and LAN security foundations

- The application has administrator-mediated pairing, identity proofs, Ed25519 device credentials, device approval/revocation, and X25519 key exchange.
- LAN framing supports authenticated encryption and signatures.
- `sync-lan-https-server.ts` provides a TLS 1.3 mutual-authenticated HTTPS endpoint with peer authorization and a frame-processing callback.
- LAN key storage and TLS CA trust are present. Per-device TLS CA/leaf issuance, OS-backed CA private-key storage, fail-closed startup provisioning, Ed25519-signed CA attestation, and a tested client-certificate authorization helper are also present. They are not yet wired into the HTTPS listener or administrator approval UI.

### Google Drive transport added after the initial audit

- Desktop OAuth uses PKCE, a loopback callback, folder selection, and OS-backed encrypted refresh-token storage.
- Drive API helpers verify the selected folder and support bounded package listing, upload, download, metadata validation, and idempotent retries.
- Change and acknowledgement packages have distinct metadata and filenames. Legacy packages without a package type are interpreted as change packages.
- Incoming packages are signature-checked, decrypted with the approved directional peer key, checked against Drive routing metadata, and applied through the existing SQLite inbox.
- Acknowledgements are signed and encrypted with the same device credentials and directional transport keys. The sender verifies the acknowledgement against the exact peer, change ID, and sequence before acknowledging its durable outbox row.
- A Drive delivery cycle processes incoming packages, uploads pending changes, and retries until a verified receipt arrives. Upload acceptance alone does not mark a change delivered. After a receiver uploads a durable acknowledgement, it removes the addressed change package; the sender removes the acknowledgement only after committing the verified receipt locally. Failed cleanup is retried without undoing the durable delivery record.
- Settings exposes an administrator-triggered “Sync now” action. A single-flight background poller also runs while the application is open, with a 60-second interval and shutdown coordination.
- Bootstrap snapshot transfer is not yet integrated into Drive. Devices must already be paired, approved, and bootstrapped before normal change delivery can proceed.
- These modules have not yet been validated against two real installed computers and a live shared Drive folder.

### Automated tests already present

The sync test suite covers local outbox capture/rollback, independent database exchange through the incoming apply function, sequence validation, duplicate delivery, conflict recording, bootstrap integrity/rollback, encryption, pairing, credential approval/revocation, and LAN protocol/security primitives.

These tests validate important local components. They do not demonstrate that two installed application instances automatically discover one another, exchange pending changes, or remain synchronized over time.

## Gaps preventing production online/offline synchronization

1. **No outgoing delivery worker.** There is no application service that continuously selects pending `sync_queue` events, packages them, retries with bounded backoff, or marks them acknowledged after a durable remote acknowledgement.
2. **No live LAN orchestration.** The mutual-TLS server is a reusable endpoint, but the audited startup path does not start it. The receiver callback is not wired to authenticated frame decoding, `applyIncomingSyncChange`, durable acknowledgement, and outgoing response handling as one complete service. No complete peer-to-peer sender/client loop or automatic discovery is wired into the application.
3. **Cloud transport still has operational gaps.** Google Drive OAuth, folder selection, package listing/upload/download, incoming apply, signed acknowledgements, retry polling, and an in-process scheduler are now implemented. Bootstrap snapshot transfer, package retention/cleanup, remote revocation propagation, and live two-computer validation remain outstanding. No cloud API/PostgreSQL service exists in this repository.
4. **Transport lifecycle remains partial.** Google Drive has a 60-second background poller while the application is open. LAN delivery is still explicitly invoked; network discovery, reconnect monitoring, and a unified cross-transport scheduler are not complete.
5. **No complete conflict-resolution workflow.** Incoming conflicts are journaled, but an end-user/admin workflow to compare, resolve, audit, and propagate a resolution is not complete.
6. **No sync status experience.** There is no complete view of transport state, last successful sync, queued/failed event counts, connected peers, and pending conflicts.
7. **Business mutation coverage needs a dedicated review.** Normal transaction, payment, expense, business-day, and profile writes are captured by triggers. The architecture document specifically calls out daily-accounting bulk replacement and Excel import for review/refactoring so all operations preserve financial history and emit valid changes. Deletion/tombstone behavior and all import paths need explicit regression coverage.
8. **Bootstrap is not yet an operational workflow.** The local snapshot/import functions and encryption codec exist, but there is no integrated, authenticated, encrypted, administrator-controlled first-device bootstrap UI/transport workflow.
9. **Business logo asset sync is not implemented.** The design requires content-hash-based encrypted asset transfer rather than sharing local file paths.
10. **Operational recovery is incomplete.** Retry exhaustion, offline device handling, revocation propagation, package retention/garbage collection, key rotation/recovery, and server/Drive outage behavior need end-to-end implementation and tests.

## Initial synchronization scope

Keep the first production release limited to the documented scope:
- Ethiopian business days.
- Income transactions.
- Expenses.
- Immutable bill-payment events and legacy opening paid balances.
- Business profile text fields.

Keep user accounts, password hashes, active sessions, device secrets, machine-local settings, backup paths, and credentials out of synchronization. Treat the business logo as a separate encrypted asset. Orders, audit-log replication, and other future entities require an explicit scope decision before inclusion.

## Development sequence

### Phase 1 — Local synchronization contract and coverage
- Document the exact event envelope, schema/protocol compatibility rules, entity dependencies, sequence/acknowledgement semantics, and retention rules.
- Audit every write path, including daily accounting replacement and Excel import.
- Add tests proving every supported business mutation creates exactly the expected events and that failed operations leave neither business data nor outbox events.
- Define conflict-resolution state transitions and recovery behavior before exposing transports.

### Phase 2 — Local sync coordinator
- Implement a main-process coordinator around the existing outbox, inbox, apply engine, and acknowledgement tables.
- Add bounded retries/backoff, per-peer delivery cursors, durable acknowledgements, queue health, and cancellation/shutdown behavior.
- Keep transport adapters separate from the shared protocol and apply engine.
- Add two-database integration tests for reconnect, duplicates, gaps, partial failure, and concurrent financial changes.

### Phase 3 — LAN transport
- Wire the existing mutual-TLS endpoint and frame codec to the incoming apply engine and durable acknowledgements.
- Implement the authenticated sender/client, approved peer selection/discovery, bounded batch exchange, and reconnect handling.
- Start/stop the LAN service through an explicit administrator-controlled setting and safe application lifecycle hooks.
- Test two real application instances on a private network, including internet-disabled operation and peer revocation.

### Phase 4 — Internet transport (Google Drive, per existing approved design)
- Implement installed-app OAuth with PKCE and secure token storage.
- Add administrator-selected shared-folder setup and per-device authorization.
- Upload/download only authenticated encrypted immutable packages; never put keys or plaintext business records in Drive.
- Add durable package identifiers, device acknowledgements, deduplication, bounded polling/change discovery, retention, and revocation handling.
- Test multiple devices and accounts, expired credentials, offline/reconnect, simultaneous uploads, and Drive outages.

### Phase 5 — Conflict, bootstrap, and administration workflows
- Add reviewed conflict resolution and propagate each resolution as an auditable change.
- Integrate encrypted initial bootstrap with explicit source/receiver confirmation and post-import financial verification.
- Add sync status, device health, pending/failed event inspection, retry controls, and recovery review.
- Add logo asset transfer only after the business-record protocol is stable.

### Phase 6 — Release validation
- Run multi-device end-to-end tests for sales, partial payments, expenses, corrections, deletion, year boundaries, and stock/business rules.
- Test simultaneous offline writes, duplicate/out-of-order delivery, network loss, server restart, device revocation, backup restore, key rotation, and schema upgrades.
- Roll out to a small pilot group before enabling synchronization for all installations.

## Safety rules

- Do not copy or share the live SQLite database file between computers.
- Do not acknowledge an event until the receiver has durably recorded the apply result or durable conflict.
- Never use last-write-wins for financial records.
- Never silently discard or overwrite sales, payments, expenses, or stock movements.
- Never auto-bootstrap or merge two populated databases.
- Never send plaintext business records, customer data, credentials, or encryption keys through Telegram or an untrusted channel.
- Keep synchronization disabled when device identity, secure key storage, peer trust, or recovery state cannot be verified.
- Preserve migration history; add new migration versions only.
- Keep changes on the feature branch and do not merge PR #1 without explicit approval.

## Audit conclusion

The repository has reusable synchronization primitives and meaningful automated unit/integration tests. The remaining work is to connect them into complete, durable transport workflows, then add operator-facing recovery and end-to-end verification. The application must not be represented as supporting live multi-device internet/LAN synchronization until those acceptance tests pass.


## LAN transport progress update

The following Phase 3 building blocks are now implemented on the feature branch:

- The mutual-TLS HTTPS server adapter composes the selected-IP server certificate, currently approved peer CA bundle, live database-backed client certificate authorization, and durable incoming frame processor. It prepares options only and does not start a listener.
- The outbound HTTPS client claims one ordered outbox event, creates a signed/encrypted frame using the peer-specific directional key, connects only to an explicitly configured private IPv4 endpoint, pins the peer CA, validates the server device identity and IP SAN, and persists an acknowledgement only when the receiver returns the exact change ID.
- Outbound network/protocol failures use the existing durable retry schedule. Duplicate receiver application remains safe through the durable inbox and duplicate acknowledgement path.
- Automated coverage now includes the database-backed server adapter and private endpoint validation. The latest code validation completed with 117 tests passing, zero failures, lint, type-check, and application build successful.

**Still outstanding:** no lifecycle/scheduler wires the sender or listener into the running application; no LAN listener is enabled; peer endpoint settings and approval/revocation workflows are not complete in the administrator UI; internet transport is not yet integrated with this sender; and two-computer acceptance tests have not been performed. The app must not yet be described as providing operational live LAN or internet synchronization.


## Latest LAN sender/coordinator status correction

The Phase 3 building blocks have advanced beyond the earlier audit sections above:

- `sync-lan-https-server-adapter.ts` prepares the TLS 1.3 mutual-authenticated server configuration, approved peer CA trust bundle, live client certificate authorization callback, and durable incoming processor. It does not open a socket.
- `sync-lan-https-client.ts` implements one-change outbound delivery over TLS 1.3 mutual authentication, explicit private IPv4 endpoints, peer CA pinning, server device/IP identity checks, bounded exact-change acknowledgements, and durable retry/acknowledgement integration.
- `sync-lan-delivery-coordinator.ts` adds an explicitly invoked, single-flight, bounded sequential cycle for a caller-supplied approved peer list. It rejects duplicate identities and invalid endpoints and stops a peer's batch on idle or failure. It has no startup hook, timer, discovery, or implicit endpoint configuration.

These components remain deliberately unconnected to application startup and administrator settings. No LAN listener or background sender is enabled. Peer configuration/approval UI, listener lifecycle controls, shared internet/LAN coordination, and real two-computer tests are still outstanding. The earlier gap list should be read with this progress update in mind; it is not evidence that the sender/client primitives are absent.


## LAN listener application integration status

The mutual-TLS LAN listener now has an explicit administrator-only start/stop/status path in Settings. The administrator supplies a specific interface name, private IPv4 address, and port; the main process rebuilds server TLS/trust configuration from current approved peer records and binds only to that selected address. Listener actions are audit-logged. The interface name, private IPv4 address, and port are saved in `app_settings` only after a successful listener start and restored to the settings form on later launches. The listener never starts automatically, and discovery remains disabled. This is only the inbound LAN endpoint: it does not by itself establish internet/cloud sync, connect peers, or complete end-to-end multi-computer acceptance. Operational connection diagnostics and real-network acceptance tests remain outstanding.

## LAN peer endpoint persistence foundation

The feature branch now includes migration 016, which stores one explicit IPv4 address and port per peer in `sync_lan_peer_endpoints`. The database helper validates private IPv4/port policy and permits saving only when the peer is active, out of recovery, bootstrap-ready, and has an active approved TLS CA tied to an active device credential. Endpoint changes are transactionally audit-logged. Endpoint listing rechecks peer, bootstrap, and trust state on every read, so revoked or deactivated peers are not returned. Focused tests cover persistence, replacement, invalid/public endpoints, missing bootstrap/trust, revocation filtering, and audit rollback.

This is a storage and validation foundation only. It is not yet connected to administrator IPC/UI or the LAN delivery coordinator, and it does not start network activity.


## Explicit LAN delivery control

The administrator LAN Network settings expose a manual **Send Pending Changes Now** action. The secure main-process IPC handler re-checks the administrator session, loads only currently eligible saved peer endpoints, and invokes the single-flight coordinator for up to five queued changes per peer (bounded to 1–20). Each change uses the existing TLS 1.3 mutual-authenticated client, encrypted/signed frame, and durable per-peer acknowledgement/retry path. The action has no timer, startup trigger, peer discovery, or background execution. The receiving computer must have its listener started explicitly by an administrator. The IPC call records a delivery-cycle audit event; per-change acknowledgement/retry state remains in the sync database. This is LAN transport integration, not proof of successful cross-computer operation until tested on two paired computers on the same network.


## Google Drive OAuth foundation — in progress

The feature branch now contains the first isolated Google Drive desktop OAuth primitives in `sync-google-drive-oauth.ts`:

- Uses the configured Desktop OAuth Client ID and Google Cloud project number supplied for Brotherhood Movie Center. These identifiers are not secrets.
- Builds a Google Picker desktop authorization request with PKCE S256, a cryptographically random state value, offline access, and only the non-sensitive `drive.file` scope.
- Requests the desktop Picker folder-selection flow and validates the loopback callback origin/path, state, authorization code, and exactly one selected Drive item.
- Exchanges authorization codes and refreshes access tokens through Google's token endpoint without embedding or transmitting a client secret.
- Validates token response size, bearer type, expiry, and required Drive scope.
- Focused unit tests cover PKCE request construction, loopback-only redirects, callback state/selection validation, token exchange, and refresh behavior.

**This is not yet a working cloud sync integration.** The loopback HTTP listener and system-browser launch, secure refresh-token persistence using Electron safeStorage, Drive folder metadata verification, encrypted package upload/download, per-device cloud acknowledgements, polling/retry coordination, administrator UI, and multi-account end-to-end tests remain outstanding. No Google token or API key is stored in the repository. The Picker API key remains an operator-supplied configuration value and must not be committed.


## Google Drive desktop authorization and folder selection — implemented, delivery pending

The feature branch now includes a first end-user connection flow:

- Uses Google's documented desktop/mobile one-pick flow: system browser, `trigger_onepick=true`, `prompt=consent`, the single `drive.file` scope, and folder-only MIME filtering.
- Starts an ephemeral IPv4 loopback HTTP callback listener on a random port; validates exact host/path, OAuth state, returned authorization code, and exactly one selected folder ID.
- Uses PKCE S256 and exchanges the code without a client secret.
- Requires a refresh token before reporting a successful connection.
- Encrypts the refresh token with Electron OS-backed secure storage before writing it to the local SQLite settings table. Linux rejects unsupported/weak secure-storage backends.
- Adds administrator-only connect/status/disconnect IPC and an Internet Sync settings panel. Each computer is authorized separately.
- Adds tests for successful Picker callback/token exchange and state-tampering rejection.

The selected folder ID is stored as a non-secret setting. Disconnect removes the local encrypted refresh token and folder selection. OAuth tokens are not returned to the renderer and are not written to logs.

**Important limitation:** this milestone only connects the Google account and records the selected folder. It does not yet upload/download sync packages, refresh tokens for background jobs, coordinate cloud acknowledgements, or run cloud synchronization. LAN remains a separate manual transport. A real Google account authorization test and two-computer test are still required.


## Current branch status correction — 2026-12-24

This section supersedes earlier status statements in this audit that predate the latest transport work.

- **Local protocol/bootstrap:** the local snapshot exporter/importer, AES-256-GCM package codec, receiver-empty checks, one-time manifest, receiver identity preservation, and `bootstrap_review_required` gate are implemented and covered by tests. The package codec does not transmit or persist its encryption key.
- **Google Drive change transport:** desktop OAuth/Picker, OS-protected refresh-token storage, bounded 4 MiB change/ack package APIs, signed/encrypted change and acknowledgement frames, durable receipt handling, cleanup, and a 60-second in-process scheduler are implemented. The scheduler runs only while the app is open and only delivers to peers that have completed bootstrap/review. Upload acceptance is not treated as delivery.
- **LAN transport:** explicit administrator-controlled listener startup, peer endpoint storage, mutual-TLS delivery, and a manual bounded send action are implemented. It is not an automatic background LAN sync service.
- **Not yet implemented:** Google Drive bootstrap snapshot transfer; authenticated delivery of the snapshot encryption key; resumable large-file transfer; a durable bootstrap-import/review acknowledgement; business-logo asset transfer; full conflict-resolution/recovery workflows; and real two-computer acceptance testing over both transports.
- **Safety invariant:** a newly paired device remains ineligible for normal change delivery until it has imported the exact authenticated bootstrap, completed administrator review, and the source has recorded a verified bootstrap-ready state. A Drive upload alone must never satisfy this condition.
- **Validation at this audit point:** GitHub Actions run `51660386604` completed successfully for commit `3725486611efb49d0f21052de6185a5b11291ba4`. Both the validation job (lint, unit tests, type-check, application build) and Windows packaging job (installer build and artifact upload) passed. The workflow uploaded the `brotherhood-movie-center-windows-installer` artifact. This is CI verification, not a real two-computer synchronization acceptance test.


## Bootstrap key-handoff primitive — 2026-12-24

The feature branch now includes `sync-bootstrap-key-handoff.ts` and focused tests. It wraps a 32-byte snapshot encryption key with the approved peer's 32-byte pairing secret using HKDF-SHA256 and AES-256-GCM. The authenticated context binds the snapshot ID, source and recipient device IDs, source baseline sequence, and encrypted-package SHA-256 digest. Envelope parsing is bounded and strict; key-material buffer copies are cleared on exit.

**Integration is not complete:** this is a tested cryptographic primitive only. No production caller currently obtains the approved pairing secret, creates/transmits the envelope, unwraps it on the receiving computer, or coordinates it with a Drive/LAN bootstrap transfer. It must not be described as an operational key handoff or bootstrap transport.

GitHub Actions run `51660386604` for commit `3725486611efb49d0f21052de6185a5b11291ba4` completed successfully: lint, unit tests, type-check, application build, Windows installer build, and artifact upload all passed. The Windows installer artifact is available from the run. This does not validate bootstrap transfer or two-computer operation.
