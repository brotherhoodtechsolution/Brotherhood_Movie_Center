# Internet-only automatic synchronization

## Implementation status (engineering tracking)

Implemented in the current feature branch:

- Account-only Google OAuth with explicit account selection and hidden
  `appDataFolder` workspace discovery/creation.
- Saved-workspace identity checks that prevent a different Google account from
  silently creating or switching the workspace on an already configured PC.
- Safe initial snapshot publication and empty-receiver restore, with integrity
  checks and protection for non-empty local business databases.
- Durable local outbox, immutable cloud journal records, ordered per-origin
  receive cursors, and single-flight background/manual sync.
- Background retry while the app is running, clear offline status, and
  administrator-visible pending conflict summaries.

Still required before this redesign can be considered complete:

- Complete conflict-resolution coverage. The UI exposes an audited
  keep-local action for narrowly validated version-gap updates. Other conflict
  types remain visible and paused for manual reconciliation; there is no
  general-purpose incoming/local overwrite action.
- A user-facing, transaction-safe device-retirement initiation workflow.
  Registry verification, signed finalization/event records, peer acknowledgements,
  and coordinator publication safeguards exist, but the app does not yet expose
  the complete action that freezes local writes, drains the outbox, creates and
  publishes the retiring device's finalization, and then resumes only the safe
  retirement protocol.
- A full Main PC ↔ clean Windows Sandbox acceptance test, including restore,
  two-way changes, offline edits, app restart, and token refresh.
- Upgrade testing that proves an existing non-empty installation and its
  pending local outbox survive the migration.
- Keep cloud journal retention conservative. Checkpoint vectors and
  acknowledgement coverage are verified before checkpoint publication, but
  cloud journal compaction is intentionally not implemented. Do not delete
  journal objects until every reconnecting device can be proven safe.
- Final audit and retirement of legacy peer/LAN modules only after compatibility
  and recovery paths are no longer needed.

A passing CI build is necessary but does not replace the two-computer
acceptance test. Do not merge or release this branch until the remaining gates
are complete and explicitly approved.

## Product decision

The user experience must be account-only and automatic. Google Drive is the sole synchronization transport. Use Google's per-account hidden `appDataFolder` as the app workspace so a new computer can discover it without selecting a folder. There is no QR pairing, manual fingerprint comparison, folder picker, peer selection, source/receiver choice, or per-computer owner approval.

### Expected user experience

1. On the first computer, the user connects the Google account they want to use. The app creates or discovers the Brotherhood Movie Center cloud workspace automatically.
2. On any additional computer, the user connects the same Google account. The app verifies that it is the same Google account, discovers the existing workspace, and automatically restores the latest cloud data if the local business database is empty.
3. After initial setup, every connected computer automatically synchronizes changes in the background whenever internet is available.
4. Offline changes remain safely queued locally and synchronize after reconnection.
5. The app shows a simple status: Connecting, Downloading latest data, Synced, Waiting for internet, or Attention needed.

The only setup action should be connecting the correct Google account. The app should create/discover its workspace automatically inside `appDataFolder`; do not ask the user to create or select a Drive folder. No manual pairing workflow.

## Trust boundary and security trade-off

The Google account is the authorization boundary. A computer that successfully authenticates to the exact same Google account and can access the app's dedicated sync workspace is eligible to join automatically. The app must compare Google's stable account subject/ID, not rely on a display name or email string alone. Workspace identity and ownership markers must also be validated.

This means anyone who can sign in to that Google account and complete Google's authentication can add a computer and access the business sync workspace. The UI must state this plainly and recommend a strong Google password and two-step verification. Revoking Google account access or changing the account password should be documented as the way to stop access, subject to Google token revocation.

Do not add a separate approval step that recreates the pairing experience. Do not mistake a random file in Drive or an email address supplied by the renderer for proof of account identity.

## Encryption decision

Google OAuth tokens are credentials for accessing Drive; they are not encryption keys and must never be used as such. Do not embed a shared plaintext master key in the installer.

The product requirement of "same Google account only, no extra secret or approval" makes that Google account the recovery authority. If end-to-end encryption against Google or other holders of the Drive account is required, a separate recovery secret or a trusted key-recovery service is unavoidable; OAuth alone cannot provide a secret encryption key to a new computer. Do not claim end-to-end encryption unless a separately reviewed key-recovery design is implemented.

Regardless of the selected at-rest protection model:
- Use HTTPS for all Google API traffic.
- Protect local OAuth refresh tokens and private keys with OS secure storage.
- Authenticate and integrity-check every downloaded package before applying it.
- Use versioned, canonical, signed records and anti-replay/idempotency controls where device credentials remain in use.
- Never accept a renderer-supplied account identity as authoritative.

## Automatic first-time restore

- A genuinely empty local business database automatically discovers the account's workspace and restores the newest valid snapshot.
- Determine "empty" using business tables and sync history, not merely whether a database file exists.
- Never bootstrap over a non-empty database.
- Never replace newer local records with an older cloud snapshot.
- If cloud state is missing, malformed, inconsistent, or has ambiguous competing histories, stop safely and explain the issue. Do not silently initialize a second empty workspace.
- Verify package integrity, schema compatibility, account/workspace identity, sequence baseline, and all records before committing the import transaction.
- Make restore idempotent and recoverable after a crash.

## Automatic ongoing synchronization

- Keep the local SQLite database authoritative for immediate application use. Google Drive is a relay, not the live database.
- Record every eligible local change in the durable sync journal/outbox.
- Discover and exchange updates automatically across every computer connected to the same authorized Google account/workspace.
- Use bounded exponential backoff with jitter for transient network/provider failures. Resume after app restart and internet reconnection.
- Acknowledge only after the receiving computer has durably committed the change. Retries must be idempotent.
- Preserve ordering and detect sequence gaps; request missing records instead of skipping them.
- Conflicts must be visible and safely retained. Never silently discard or overwrite a user's change.
- No computer should need to remain permanently online as a central host.

## Migration and compatibility

- Implement with additive SQLite migrations and versioned Drive records.
- Preserve existing business records, sync journals, device identities, credentials, pending transfers, and backups.
- Do not automatically delete legacy pairing, LAN, or bootstrap metadata during upgrade.
- Keep the current protocol available as a compatibility/recovery path until account-based sync is proven on two real computers.
- Retire old pairing and LAN UI/runtime only after migration, compatibility, and real-device tests pass.
- Never reset an identity or delete a database as a workaround.

## Implementation phases

1. **Account/workspace identity:** use the account-scoped `appDataFolder` and define deterministic workspace discovery and ownership marker; verify a stable Google account identity where supported.
2. **Automatic enrollment:** make any computer authenticated to that same account eligible without owner approval or manual pairing.
3. **Safe automatic restore:** latest snapshot on genuinely empty computers only, with integrity checks and crash recovery.
4. **Automatic journal sync:** bidirectional background exchange, retry/backoff, acknowledgements, and conflict handling.
5. **Simple UI:** one Connect Google Drive action and clear automatic sync status; remove peer/source/receiver controls.
6. **Retirement:** remove legacy pairing and LAN runtime only after compatibility and real-device acceptance tests pass.

## Required verification before release

- Same Google account on two independent computers discovers one workspace automatically.
- A different Google account cannot read, join, or write to that workspace.
- A new empty computer restores the latest data automatically and only once.
- A non-empty computer is never overwritten by bootstrap.
- Concurrent changes, duplicate delivery, offline/reconnect, app restart, missing sequence, and conflicts are tested.
- Upgrade tests prove existing business data and pending outbox work are preserved.
- Windows packaged-build tests and real Main PC ↔ clean Sandbox tests pass in both directions.
- No merge or release until every required check passes.
