# ADR: Google-account-only automatic enrollment and synchronization

Status: revised product decision for `feature/internet-only-automatic-sync`

## Decision

Use Google Drive as the only synchronization transport and the authenticated Google account as the sole device-enrollment authority. A computer that connects to the same verified Google account and can access the app's dedicated workspace joins automatically. There is no QR code, fingerprint comparison, peer selection, or owner approval for each new computer.

Google Drive is a relay and recovery store, not the live database. Each computer keeps its own local SQLite database.

## Required user flow

1. First computer connects Google Drive using the intended Google account. The app creates one app-owned workspace in that account's hidden `appDataFolder` and initializes its metadata.
2. A new computer connects using that same Google account. The app discovers the same account-scoped `appDataFolder` workspace and automatically restores the newest valid snapshot if its local business database is genuinely empty.
3. Once initialized, both computers automatically exchange journal changes whenever internet is available.
4. Offline changes stay in the durable local outbox and retry automatically after reconnection.
5. The UI exposes only Google Drive connection and sync status, last successful sync, and actionable errors—not peer pairing or source/receiver workflows.

## Account identity and trust

- Use the Google OAuth session and the account-scoped `appDataFolder` to bind access to the selected account. If adding an explicit account subject, obtain it from a trusted Google-authenticated endpoint/token claim and validate issuer, audience, expiry, and signature. Never trust an email or account ID passed from the renderer.
- Use the account-scoped `appDataFolder` as the primary workspace boundary. If verified Google account identity is available, use Google's stable subject/ID; email/display name is for display only.
- Bind the workspace metadata and all cloud records to that account subject and a stable workspace ID.
- A different Google account must not be able to discover, join, read, or write the workspace merely by guessing its folder ID.
- Do not treat a Drive filename, folder ID supplied by the renderer, or arbitrary file contents as proof of account ownership.
- Make clear in product copy that anyone who can authenticate as the same Google account can add a computer and access the business sync data. Recommend Google two-step verification. Google account security is now the trust boundary.
- Do not add a separate per-device approval screen; it would contradict the agreed simple user experience.

## Encryption and honest security claims

- OAuth access/refresh tokens authorize API access; they are not encryption keys.
- Protect local OAuth refresh tokens and private device keys with OS-backed secure storage.
- Never embed a shared plaintext master key in the installer.
- Use HTTPS for Google API calls and authenticated integrity-checked envelopes for data transfer.
- The requirement "same Google account only, with no additional secret or approval" makes the Google account the recovery authority. OAuth does not expose an encryption secret to derive end-to-end encryption keys on a new computer. If encryption against Google or other holders of the account is required, a separate recovery secret or trusted key-recovery service is necessary. Do not claim end-to-end encryption without one.
- Keep protocol versioning, signatures, anti-replay, bounds, and integrity validation. Any account-wide shared encryption key design must be separately threat-modeled before implementation.

## Workspace and cloud record model

Create one deterministic app-owned workspace inside the Google Drive `appDataFolder`, which is scoped to the authenticated Google account and OAuth application. This avoids folder selection and prevents another Google account from seeing the same app workspace. Add an ownership marker containing protocol version, workspace ID, creation time, and integrity metadata. If the app also requests verified Google account identity, bind that identity to the marker. Treat every downloaded object as untrusted until validated.

Use bounded, versioned records for:
- workspace metadata and latest snapshot manifest
- snapshot chunks
- journal change packages
- acknowledgements and per-device cursors
- conflict and recovery records

Use immutable message IDs, digests, monotonic sequence numbers, and idempotent application. Do not rely on Drive listing order.

## Automatic restore rules

- Automatically restore only when the local business database and sync history are genuinely empty.
- A database file's existence alone does not mean it contains business data; inspect the relevant business tables and sync state.
- Never overwrite or automatically merge a full snapshot into a non-empty database.
- Never allow an empty or stale computer to replace a populated/newer cloud workspace.
- If no workspace exists, initialize one only when the account has no existing workspace marker. If multiple or inconsistent workspaces are found, stop and explain; do not guess.
- Select the newest valid snapshot using signed sequence/version metadata, not file modified time.
- Verify account/workspace binding, package digest, authenticated encryption/integrity, schema version, and sequence baseline before transactional import.
- Make restore crash-safe and idempotent.

## Ongoing automatic synchronization

- Append local edits to the existing durable journal/outbox.
- Discover account workspace state automatically at startup and on a bounded polling interval.
- Exchange journal changes in both directions, with bounded payload sizes and per-device cursors.
- Use exponential backoff with jitter for transient failures; resume after restart and internet reconnection.
- Acknowledge only after durable local commit. Repeated delivery must not duplicate business records.
- Detect missing sequence ranges and recover them; do not silently skip.
- Preserve conflicting edits and present a clear recovery action. Never silently discard or overwrite.
- Every computer can publish its own changes; no permanent central host is required.

## Upgrade and compatibility

- Use additive migrations only. Preserve business records, device identities, credentials, sync journals, pending transfers, and backup files.
- Do not reset existing identities or delete old pairing/LAN records during upgrade.
- Keep old protocol paths available for recovery until account-based sync is proven.
- Remove old pairing/LAN UI and runtime in a later, separately tested change after two-computer acceptance.

## Implementation order

1. Inspect current Google OAuth scopes, token validation, and Drive file permissions; migrate from user-selected folders to the account-scoped `appDataFolder`.
2. Add trusted stable account-subject retrieval and account/workspace binding.
3. Add automatic workspace discovery and safe empty-database restore.
4. Add account-wide journal discovery/delivery, acknowledgements, retry, and conflict handling.
5. Simplify UI to connect once and show automatic status.
6. Retire legacy peer/LAN workflows only after tests and migration gates pass.

## Acceptance tests

- Same account on a new computer automatically discovers and restores the workspace without approval or peer selection.
- Different account is denied even if it knows a folder ID or file name.
- Changing the Google account on a populated computer does not overwrite or merge data silently.
- Empty receiver restores the latest snapshot; repeated restore is idempotent.
- Non-empty receiver never receives a destructive bootstrap.
- Concurrent edits, duplicate delivery, offline/reconnect, restart recovery, sequence gaps, and conflicts are handled safely.
- Existing installation upgrades preserve real business records and pending outbox changes.
- Real Main PC ↔ clean Sandbox tests pass before release.
