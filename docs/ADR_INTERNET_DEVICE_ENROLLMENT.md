# ADR: Internet-only automatic device enrollment and synchronization

Status: design decision for implementation on `feature/internet-only-automatic-sync`
Scope: future protocol; this ADR does not change runtime behavior.

## Decision

Use Google Drive as the sole synchronization relay. Remove LAN transport from the target product experience. Replace manual QR/fingerprint pairing with a one-time owner authorization for each new computer. After authorization, discovery, bootstrap (only when safe), journal exchange, acknowledgements, and retry are automatic.

Google Drive is a transport and rendezvous service, not the trust authority and not the live database.

## Enrollment UX

1. On a new computer, the user signs into the configured Google account and selects the same synchronization folder.
2. The new computer creates a pending enrollment request containing a random device ID, app/protocol version, public signing key, public key-agreement key, creation time, and nonce. It signs the request with its device signing key.
3. The already trusted owner computer discovers the request automatically and shows a single clear **Authorize this computer** action, including the computer's human-readable name and request time.
4. The owner authorizes once. It publishes a signed authorization record bound to the exact request digest, folder identity, device ID, key fingerprints, and expiry.
5. The new computer verifies the owner's signature and exact request binding. It then becomes enrolled. No QR code, manual fingerprint comparison, or repeated approval is required.
6. Revocation is a single owner action and is distributed as a signed, monotonic revocation record.

Folder write access alone must never authorize a device. A malicious or accidentally shared folder member must not be able to enroll themselves merely by writing a file.

## Cryptographic protocol

- Retain Ed25519 for device signatures, with public-key fingerprints as cross-device key identities. Database credential UUIDs remain local implementation identifiers and must never be compared across devices.
- Add a separately generated X25519 key-agreement key per device. Do not reuse Ed25519 private keys for key agreement.
- Keep private signing and key-agreement keys encrypted by OS-backed secure storage. Fail closed if protected storage is unavailable.
- Use an audited, standard HKDF-SHA-256 construction over X25519 shared secrets. Bind derived keys to protocol version, folder ID, both device IDs, both public-key fingerprints, and the enrollment authorization digest.
- Use authenticated encryption (AES-256-GCM or ChaCha20-Poly1305) with unique nonces and authenticated context for every control/data envelope.
- Sign canonical, versioned message bytes. Reject unknown versions, duplicate JSON keys, malformed encodings, oversized messages, stale timestamps, nonce reuse, replayed sequence numbers, and mismatched context.
- Never store plaintext shared secrets, raw private keys, OAuth refresh tokens, or unencrypted session URLs in SQLite or Drive.
- Never use a Google OAuth token as an encryption key or embed a shared master secret in the installer.

## Google Drive records

Use a dedicated app-owned folder and deterministic, bounded record names. Each record has a protocol version, type, sender device ID, recipient or audience, monotonic sequence, creation/expiry time, content digest, and signature. Validate all metadata and content after download; Drive filenames and metadata are not trusted.

Suggested record classes:
- enrollment request
- owner authorization
- device revocation
- encrypted key-establishment confirmation
- bootstrap manifest/chunks
- signed journal change package
- acknowledgement and conflict/control message

Use immutable message IDs and digest-based idempotency. Do not treat Drive listing order as event order. Use signed monotonic per-device sequence numbers and a persisted replay ledger.

## Automatic bootstrap safety

- Automatically bootstrap only a newly authorized receiver whose business database and sync event history are genuinely empty.
- Never overwrite or merge a snapshot into a non-empty receiver automatically.
- Never allow an empty receiver to replace a populated source.
- Require exactly one eligible source. If multiple sources exist, pause and ask the owner to choose; never guess.
- Verify encrypted package digest, authenticated encryption, snapshot schema/version, source identity, authorization, and sequence baseline before committing the import transaction.
- Keep imported data in a reviewable pending state until integrity checks pass. The user should not need to approve every routine synchronization change.
- Preserve existing business data, journal, pending outbox, device identities, and backups during app upgrades.

## Automatic ongoing sync

- Each device writes local changes to the existing durable sync journal/outbox.
- A background worker discovers authorized peers and exchanges encrypted, signed change packages through Drive.
- Use bounded exponential backoff with jitter for transient network/provider failures. Resume after app restart and internet reconnection.
- Acknowledge only after the receiver has durably committed the event. Retries must be idempotent.
- Preserve per-device ordering and sequence continuity. Detect gaps and request missing ranges.
- Conflicts are explicit and visible; never silently discard or overwrite a user's change.
- Do not depend on a continuously running Main PC. Every authorized peer can relay its own changes while online.

## Migration and compatibility

- Implement with additive SQLite migrations and versioned Drive records.
- Preserve current data, device identities, credentials, journal, pending exports/imports, and recovery metadata.
- Do not automatically delete legacy pairing/LAN records or rotate identities during upgrade.
- Keep legacy transport disabled only after the new Drive protocol is proven and a compatibility migration exists. Retire old LAN and pairing code in a later, separately tested change.
- Existing installations should migrate without re-entering business data.

## Implementation sequence and gates

1. Define canonical signed record schemas and strict parsers; add adversarial unit tests.
2. Add X25519 identity storage using OS secure storage and recovery-safe additive migrations.
3. Implement owner-signed one-time authorization, expiry, replay prevention, and revocation.
4. Implement Drive registry discovery and encrypted control-message delivery.
5. Implement safe empty-receiver bootstrap and crash/retry recovery.
6. Connect automatic journal delivery, acknowledgements, backoff, and conflict reporting.
7. Replace the pairing/LAN UI with Google Drive connection, pending authorization, enrolled devices, and automatic sync status.
8. Retire legacy pairing/LAN paths only after compatibility and real-device acceptance tests.

## Required tests before release

- Two independently initialized databases with independently generated local credential UUIDs but matching public-key fingerprints.
- Forged request, forged owner authorization, wrong folder ID, substituted public key, expired request, replay, duplicate, revoked device, stale sequence, tampered ciphertext, and malformed/oversized record.
- Unauthorized Drive folder writer cannot enroll a device.
- Empty receiver bootstrap succeeds once; repeated delivery is idempotent; non-empty receiver refuses bootstrap.
- Offline edits resume after reconnect; duplicate delivery does not duplicate business records; acknowledgements follow durable commit.
- Restart recovery during upload, download, import, and acknowledgement.
- Upgrade test preserves real existing business records and pending outbox.
- Windows packaged build and real Main PC ↔ clean Sandbox tests in both directions, including offline/reconnect.
- No merge or release until all gates pass.
