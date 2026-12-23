# Multi-device synchronization architecture

Status: approved architecture; implementation is staged and not yet enabled.

## Decision

Brotherhood Movie Center will use one synchronization protocol over three transports:

- **LAN transport:** direct synchronization between paired computers on the same trusted office network.
- **Google Drive transport:** encrypted synchronization packages in a dedicated shared Drive folder. Each computer retains its own SQLite database and authenticates independently through Google OAuth.
- **Telegram notifications:** a bot sends administrator-only operational notices (sync completed, device offline, repeated failure, or conflict awaiting review). Telegram is not a data transport and must never receive accounting records, customer details, database backups, access tokens, or encryption keys.

The local SQLite database remains authoritative for each device's current working copy. The shared protocol, not a shared SQLite file, reconciles changes.

## Data scope

Initial synchronized business data:

- Ethiopian business days
- Income transactions
- Expenses
- Bill-payment events
- Business profile text fields

The business logo is a separate binary asset. Sync its content by hash and transfer it as an encrypted asset package; never sync an absolute local file path.

Do not synchronize:

- User accounts, password hashes, password reset data, or active sessions
- Device-local paths, machine identity secrets, or machine-specific settings
- Authentication tokens, Telegram bot tokens, or encryption keys
- Local UI preferences and backup locations

Audit events may be synchronized later only after a privacy and retention review. They are not part of the first data-scope release.

## Record identity and relationships

Every synchronized entity must have an immutable globally unique identifier (UUID). Existing integer SQLite primary keys remain local implementation details and must never be used as cross-device references.

Foreign relationships in transport payloads use parent UUIDs. On apply, the receiver resolves UUIDs to its local integer keys inside one database transaction.

Bill payments are immutable events with their own UUID and a reference to the transaction UUID. Corrections are compensating events; payment history is not silently rewritten.

Deletes are represented by durable rows in `sync_tombstones`, carrying entity type, entity UUID, version, origin device, and deletion timestamp. SQLite `BEFORE DELETE` triggers write the tombstone in the same transaction as the physical delete; the existing outbox delete event is captured in that transaction as well. Physical deletion itself is never propagated. Tombstones must remain available until the delivery protocol can prove that every required paired device has received the delete, or an explicit reviewed retention policy permits cleanup.

Business-day records and singleton business-profile data need explicit deterministic merge rules. A business profile update conflict is retained for review rather than silently replacing another device's values.

## Change log and delivery protocol

1. A successful local business mutation and its outbox change records are committed in the same SQLite transaction.
2. Each change has a stable change UUID, protocol version, entity type, entity UUID, operation, origin device UUID, per-device sequence, entity version, timestamp, and validated payload.
3. Receivers persist an inbox/deduplication entry before acknowledging a change. Re-delivery is safe and idempotent.
4. A receiver applies a complete dependency-ordered batch transactionally. A failed batch is rolled back and remains retryable.
5. A sender marks changes acknowledged only after a durable acknowledgement is received. Transient errors use bounded exponential backoff.
6. Packages are retained until required paired devices have acknowledged them or an explicit retention policy expires them. No device may infer that a missing package means a deletion.
7. Protocol and schema versions are checked before apply. Unknown versions are quarantined and surfaced to the administrator.

The existing sync foundation tables are a starting point only. A new migration must add durable inbox/acknowledgement and payment identity support, validate legacy rows, and preserve the existing migration history. It must not reuse migration versions 1-3.

## Initial data bootstrap (required before pairing a second computer)

A migrated database has stable UUIDs for its existing rows, but migration does not enqueue those historical rows. This is deliberate: automatic backfill could replay old transactions as new inserts and duplicate a business's financial history.

The first synchronization between computers must therefore use an explicit administrator-approved bootstrap:

1. Select one computer as the authoritative source for the initial business history. It must be backed up and have no unapplied incoming changes, unresolved conflicts, or recovery review. Its current outgoing sequence is captured in the snapshot so the receiver can start after all pre-bootstrap events.
2. Prepare a versioned snapshot in dependency order: business profile text, business days, income transactions, expenses, then payment events. Every relationship in the snapshot uses UUIDs, never SQLite integer IDs.
3. The receiving computer must be a fresh sync participant with no independent business history. If it already has business days, income, expenses, or payment records, stop and require a reviewed reconciliation; never merge two populated databases automatically.
4. Preserve the receiving computer's own device UUID, credentials, and sequence counter. Imported records keep the source record UUIDs, while future changes originate from the receiving computer's own identity.
5. Import atomically, verify row counts, UUID uniqueness, parent references, financial totals, and payment history, then require administrator confirmation before enabling transports.
6. Record a bootstrap manifest and the source sequence baseline so the same snapshot cannot be applied twice and the receiver does not replay historical outbox events already represented by the snapshot. Register the source as `bootstrap_pending`, mark both sides for administrator review, and do not enable delivery until pairing/review is completed.

Legacy paid transactions require special treatment: the unpaid-bills migration marks older no-customer income rows as fully paid but does not create individual `bill_payments` events for them. A bootstrap must preserve that historical `amount_paid` opening balance separately from the explicit payment-event ledger; it must not fabricate payment dates or pretend those legacy balances were recorded as individual payment events.

The import/apply engine must suppress local outbox triggers while applying remote/bootstrap data and must preserve the original source UUID and entity version. Migration 007 adds a transaction-scoped `sync_apply_context` guard to sync capture and tombstone triggers. The `withSyncApplyContext` helper owns a synchronous SQLite transaction, enables the guard only for the batch, and rolls back imported rows and the guard together on failure. The local-only bootstrap service now exports a versioned, SHA-256-checked snapshot of business profile text, business days, transactions, expenses, payment events, and durable tombstones. It omits local integer IDs, logo paths, credentials, and device-local settings; imports only into an empty receiver; resolves all parent references by UUID; verifies paid balances against the opening balance plus immutable payment events; preserves the receiver identity/sequence; records a one-time manifest and source sequence baseline; and leaves the source peer `bootstrap_pending` and receiver `bootstrap_review_required`. Regression tests cover successful import, tamper/populated-receiver rejection, duplicate import prevention, and atomic rollback. This remains a local-only foundation with no live transport. The application now has an administrator-only manual pairing wizard that exchanges authenticated pairing messages, but it does not transfer business data or enable synchronization. The wizard must not be described as a live sync feature. The snapshot currently contains plaintext business and financial data. Its SHA-256 digest detects accidental or unauthorized content changes only when the expected digest is trusted; it does not provide confidentiality or authenticate the source. Do not export it to an untrusted location or transfer it through Drive, Telegram, email, or LAN. Do not add user-facing export/import controls until an authenticated, encrypted package format and trusted pairing flow are implemented. The local package codec now uses AES-256-GCM with a fresh 96-bit nonce and authenticated format metadata. It accepts only a 32-byte key supplied by its caller, validates the snapshot before encryption and after decryption, and rejects altered packages or incorrect keys. The codec deliberately does not persist, transmit, derive, display, or exchange keys; it is not yet connected to UI, IPC, file handling, or transports. The caller must protect the key separately, and pairing/key lifecycle controls remain prerequisites. The main process now initializes a local Ed25519 signing identity after database migrations. Its private key is stored in a separate per-installation file encrypted by Electron safeStorage's asynchronous API (including key-rotation handling); SQLite contains only the public key and fingerprint. The service verifies the public/private key match on every startup, refuses to regenerate a missing key when a credential is already registered, rejects symlinked/corrupt key files, and fails closed when OS encryption is unavailable or Electron reports a weak `basic_text` backend. The key file is kept outside SQLite so database backup/restore does not copy a device's private identity to another computer. This initialization is not exposed to renderer IPC. The main-process signing helper signs domain-separated protocol messages without returning private key material; the receiver verifies signatures only against an active credential on an active device and updates `last_authenticated_at` on success. Signatures are not a transport, replay-protection mechanism, or pairing UI. Electron safeStorage currently provides OS-backed protection (Windows DPAPI, macOS Keychain, or supported Linux secret stores); it does not protect against malicious code already running as the same user. Migration 012 adds a durable public-key credential registry using Ed25519, separate from the one-time pairing secret. New public credentials enter a pending state and require explicit approval before activation; only one active credential is allowed per device. Revocation records an immutable audit event, revokes all pending/active credentials for the device, and marks the peer and its sync state revoked. Private keys are not stored in SQLite. The credential registry is now connected to the main-process authenticated pairing workflow and the administrator device-management screen. Local signing keys remain encrypted with Electron safeStorage and are never exposed to the renderer. Remote revocation propagation and transport-level enforcement remain unimplemented. A local-only X25519 pairing handshake has also been added: a receiver creates a short-lived offer and separate 256-bit one-time code; the source and receiver exchange transcript-bound HMAC proofs in a three-message confirmation flow; both derive the same 256-bit session key with HKDF-SHA-256. Offer state is single-use in memory and expires within five minutes. The handshake is now wired to an administrator-only main-process session manager and a manual copy/paste wizard. Pairing state remains memory-only and a restart invalidates outstanding sessions. There is no QR display/scanning or network transport. The claimed source device ID is authenticated as part of the one-time handshake transcript, but the original X25519/HMAC handshake does not itself establish a durable device signing identity. A separate identity-proof helper now signs a stage-specific SHA-256 commitment to an exact pairing transcript using the device's long-term Ed25519 key. First-time verification proves possession of the presented public key only; it does not confer trust, and the caller must still require explicit administrator approval before registering/activating that credential. A second verifier requires an already active, non-revoked credential for subsequent trusted messages. These proofs are embedded in the authenticated X25519 pairing coordinator and are exposed only through the administrator-only manual pairing wizard. They are not used by a network transport yet.
## Conflict policy

- Independent inserts with different UUIDs can coexist.
- Repeated delivery of the same change UUID is ignored after the first successful apply.
- Concurrent edits to the same financial record are not last-write-wins. Both versions are retained in a conflict record for administrator review.
- Payments are append-only. Duplicate payment events are prevented by UUID/idempotency key.
- Deletes are tombstones. A delete conflicting with a concurrent edit is a reviewable conflict.
- A conflict resolution is itself an auditable, versioned change propagated to all devices.
- The application must show pending conflicts and must not report the system as fully synchronized while conflicts remain unresolved.

Daily-accounting bulk replacement and Excel import must be refactored to emit the same change events as normal data-entry handlers. Existing rows must not be physically removed as a shortcut for sync.

## Google Drive transport

- Use Google OAuth for installed desktop applications; each device authorizes its own account.
- The administrator chooses or creates a dedicated shared folder and grants access to the approved device accounts.
- Upload only authenticated encrypted packages. Use AES-256-GCM with a random nonce and authenticated package metadata; use a per-business sync key distributed only during a trusted device-pairing ceremony.
- Keep the encryption key separate from Drive. Encrypt locally stored OAuth refresh tokens and bot credentials with Electron safeStorage where available; refuse to persist secrets in plaintext when secure storage is unavailable.
- Upload immutable package files with stable IDs and metadata. Use Drive change notifications/change listings or a bounded polling strategy to discover packages; do not treat a Drive folder listing as a transaction log without deduplication.
- Keep acknowledgements and device registration metadata in the same shared folder, but do not store the encryption key there.
- A Drive outage must not block local work or LAN sync. Retry later and show the queued count.

## LAN transport

- A paired device may host a local HTTPS sync endpoint while the application is running.
- Bind only to an explicitly enabled LAN interface; do not expose the endpoint to the public internet.
- Require pairing, device authentication, TLS, replay protection, and the same encrypted package format used by Drive.
- LAN is an additional transport, not a different conflict or merge implementation.

## Telegram notifications

- Use a bot created by the business administrator and an explicitly configured destination chat.
- Send only minimal operational messages: device name, status, timestamp, pending conflict count, and a short error category.
- Do not send record payloads, amounts, customer names, database files, OAuth tokens, or encryption keys.
- Store the bot token encrypted using Electron safeStorage. Provide a test-notification action and allow notifications to be disabled without disabling synchronization.
- Telegram failure must never block a sync operation.

## Device pairing, recovery, and administration

- Pairing is initiated by an administrator and requires an expiring one-time code or QR secret exchanged out-of-band.
- New devices are not trusted merely because they can access the shared Drive folder.
- Revoking a device stops future package access and invalidates its device credentials.
- A restored backup must be reconciled with the current device identity and sequence state. If it would roll back identity or acknowledgements, pause sync and require recovery/pairing rather than guessing.
- The current restore guard captures the installing computer's device UUID and sequence counter before replacing SQLite, restores that identity afterward, and preserves the greater sequence value. It refuses restore while outgoing changes, unapplied incoming changes, or unresolved conflicts remain. The restored device is marked `recovery_required`; transports must not resume until an administrator completes recovery review.
- Provide a pre-sync backup, sync status, last successful sync, queued changes, connected transports, paired devices, and unresolved conflicts.
- Keep a local export/recovery path if cloud credentials expire or the shared folder is removed.

## Local incoming-change processor

The feature branch now includes a local-only incoming-change processor and a generic conflict journal. This is protocol groundwork, not a live transport.

- Migration 008 creates `sync_conflict_records` for conflicts across business days, transactions, expenses, payment events, and the business profile.
- `applyIncomingSyncChange` accepts protocol version 1 changes from an already registered, active peer. It validates identifiers and payloads, requires the next sequence from that peer, and resolves parent records by UUID rather than local integer IDs.
- Inbox receipt, entity application, peer sequence advancement, and the local acknowledgement record share one SQLite transaction. Existing sync capture/tombstone triggers are suppressed during remote apply, so imported rows do not create a second local outbox event.
- Repeated change IDs are idempotent only when the complete canonical change envelope and payload match the SHA-256 fingerprint stored with the inbox record. Reusing an ID with changed content is rejected. Migration 009 adds the fingerprint column; older inbox rows without a fingerprint fail closed on retry rather than being assumed identical.
- Incoming business-day dates are range-checked against the Ethiopian calendar, including the five/six-day Pagume leap-year rule. Transaction and expense quantities and amounts are checked for valid non-negative values, paid amounts cannot exceed price, and parent references must be UUIDs.
- Sequence gaps, unknown or inactive peers, unsupported protocol versions, invalid payloads, and missing parent records are rejected without committing partial inbox state.
- Version mismatches and unsafe operations are recorded as pending generic conflicts; the local record is left unchanged. Conflicts consume the received peer sequence so later independent changes can proceed while review remains outstanding.
- Payment events can only be inserted. Remote payment updates/deletes are conflicts. Edits to a transaction with payment history are also conflicts when financial or identifying fields differ. Historical paid balances that predate individual payment events are stored separately as `opening_paid_balance`; incoming payment projections add that baseline to the append-only event total, avoiding both double-counting and lost later payments. Deleted entities are not automatically resurrected.
- The current processor supports business-day, transaction, and expense inserts/updates/deletes, payment inserts, and business-profile updates. A local-only initial bootstrap exporter/importer now exists, but administrator approval UI, pairing, transports, and the complete recovery workflow remain future work.

## Implementation sequence

1. **Audit and harden the local protocol:** map every mutation path (normal entry, payments, deletes, daily replacement, Excel import, profile changes); add forward migrations for payment UUIDs, inbox/deduplication, acknowledgements, tombstones, and transactional outbox capture; preserve existing migration history.
2. **Local-only protocol and bootstrap tests:** exercise the production incoming processor and bootstrap importer with independent SQLite databases; verify idempotency, UUID parent resolution, sequence ordering, version conflicts, tombstones, payment immutability, opening-balance accounting, snapshot integrity, one-time import, receiver identity preservation, and restore/recovery. Add retry, concurrency, administrator approval, and conflict-resolution acceptance coverage before enabling transports.
3. **LAN transport:** authenticated pairing and HTTPS package exchange using the shared protocol.
4. **Google Drive transport:** OAuth authorization, shared-folder setup, encrypted package upload/download, acknowledgements, retries, and credential recovery.
5. **Telegram notifications:** secure bot configuration, allowlisted chat, test notification, minimal status alerts.
6. **Administration UI and release testing:** device management, connection status, conflict review, logs, backup/restore scenarios, and multi-computer acceptance testing.

## External setup required before live cloud testing

- Google Cloud project with the Google Drive API enabled and an OAuth client configured for a desktop application. The business must choose the shared Drive folder and grant each computer's Google account access.
- Telegram bot token from BotFather and the destination administrator chat ID.
- These secrets must be entered locally in the application; they must not be committed to GitHub or pasted into source files.

## Current limitations

The repository has a local outbox journal, durable tombstones, a guarded incoming processor, generic conflict records, an encrypted bootstrap package codec, a device credential registry, administrator device management, and a manual authenticated pairing wizard. Pairing registers the remote device as pending on each computer only after the four-stage handshake and full out-of-band fingerprint confirmation. Each computer still requires its own administrator to approve the pending device. There is no live synchronization: conflict-resolution workflow, LAN transport, Google Drive OAuth/transport, Telegram notifications, and completed recovery workflow remain unimplemented.


### Authenticated pairing handshake (local protocol only)

The authenticated pairing coordinator wraps the existing one-time X25519/HKDF/HMAC handshake with Ed25519 identity proofs at all four stages: offer, response, confirmation, and acknowledgement. Each proof binds the exact canonical offer or complete ephemeral-key transcript, the stage label, the device UUID, and the signing-key fingerprint. Both sides verify proof-of-possession before releasing the session key. The coordinator returns the other device's public key and fingerprint as a pending-approval identity only; it does not insert a device row, register or activate a credential, or authorize synchronization. An administrator workflow must explicitly register and approve each peer. The coordinator is connected to administrator-only IPC through an in-memory main-process session manager and a manual copy/paste wizard in User Management. The wizard exchanges the offer, response, confirmation, and acknowledgement JSON messages; the 256-bit one-time pairing code is shared separately and is not included in the offer JSON. It requires the full peer fingerprint to be compared out of band with the other computer's local fingerprint before continuing. Session state expires after three minutes, is single-use, is cleared on cancellation, and is lost on application restart. The derived session key is zeroed after the identity exchange and is not persisted or used as a transport key. After the authenticated exchange, each computer records the peer as `pending_approval` with a pending Ed25519 credential and an audit event. A separate administrator action activates the credential and device only after checking that the approving user is active; staff, inactive administrators, malformed identities, already-registered devices, and revoked devices are rejected. The device list shows full key fingerprints and provides explicit approval and revocation actions. Offer creation, response acceptance, and the administrator's out-of-band fingerprint confirmation are recorded in the audit log without recording the one-time code. This pairing workflow does not start a network listener, transfer business records, activate synchronization, or connect to LAN, Google Drive, or Telegram.
