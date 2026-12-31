# Shared Workspace Reset Protocol

Status: design contract for implementation. This document does not authorize or perform a reset.

## Goal

"Clear Database & Fresh Start" resets the complete shared Brotherhood Movie Center Google Drive workspace. It must not behave as a local-only database wipe, and no pre-reset business record may be replayed or restored after the reset is committed.

## Safety invariants

1. The reset is scoped to exactly one immutable workspace UUID and one monotonically increasing reset generation.
2. The existing workspace manifest, immutable journal records, device registry, credentials, and local signing-key files are never deleted as a shortcut.
3. A reset is not committed until every active, non-retired device in a fully reconciled registry has acknowledged the same reset proposal using its currently registered signing credential.
4. Offline active devices block commitment. They are not silently ignored. A device can be excluded only after the existing cryptographically verified retirement process has completed.
5. Before acknowledgement, each device must stop normal publication and application of business changes, verify the proposal and registry digest, and create a local recovery backup. Acknowledgement means it has durably entered the reset-pending state.
6. A committed reset is irreversible through normal application flows. Restoring a pre-reset backup or replaying a pre-reset journal event must be rejected.
7. If a process crashes, the same proposal and acknowledgements are retried idempotently. A second proposal cannot supersede an unresolved proposal.
8. All decisions fail closed on incomplete listings, duplicate or conflicting event identities, registry changes, unknown devices, invalid signatures, stale generations, or inconsistent checkpoint history.

## Two-phase protocol

### Phase A — prepare

- Require an active administrator session, current administrator password, verified business email, and the existing single-use reset authorization bound to the current database fingerprint.
- Pause the local account-sync cycle and wait for any in-flight cycle to finish.
- Reconcile the complete Drive device registry, signing credential bindings, retirement events, and acknowledgement history.
- Refuse to prepare if there are pending local publications, pending receives, unresolved conflicts, incomplete registry coverage, or any unsafe account-sync state.
- Create a deterministic, retry-stable reset proposal containing:
  - protocol version, workspace UUID, reset UUID, and target generation;
  - complete registry digest;
  - the sorted active device set, including each device's registration generation and exact credential-binding identity;
  - initiating device identity and issue/expiry times.
- Sign the canonical proposal with the initiating device's registered Ed25519 key and publish it as an immutable Drive record.
- Other devices discover and verify the proposal before applying it. They pause business sync, create a durable local safety backup, persist the pending proposal identity, then publish a signed acknowledgement bound to the proposal digest and their exact registered credential.

### Phase B — commit

- The initiator re-reads the full registry and proposal stream and verifies every acknowledgement against the exact active device credential and proposal digest.
- The active device set and registry digest must still match the proposal. Any registry change aborts finalization and requires a new reviewed proposal.
- Only after complete acknowledgement coverage may the initiator publish a signed immutable reset-commit record containing the proposal digest and the complete acknowledgement digest set.
- Every device independently verifies the commit, then atomically:
  - blocks all normal sync and restore paths for earlier generations;
  - archives its pre-reset local database to the recovery area;
  - initializes an empty business database state while preserving the local device UUID, active credential, signing-key envelope, and workspace identity;
  - records the committed reset generation and commit digest;
  - resumes sync only after the new-generation state is valid.
- A device that is offline during commitment must process the commit before it is allowed to publish, receive, restore, or create a checkpoint. It must not merge old local records into the new generation.

## Required protocol integration

- Workspace discovery and account sync must reconcile reset records before journal publish/receive, account-user sync, checkpoint selection/publication, or bootstrap import.
- Cloud journal records, checkpoint candidates, bootstrap snapshots, receive cursors, and local queue rows need explicit reset-generation binding. Missing generation is legacy/stale and cannot enter a committed new generation.
- Checkpoint selection must reject any checkpoint whose generation or commit digest differs from the accepted workspace reset state.
- Backup restore must reject backups from earlier reset generations, even if SQLite integrity and migrations are valid.
- The UI must distinguish: proposal pending, waiting for devices, commit published, local reset applying, and reset complete. It must show which active devices remain outstanding without exposing credentials.
- A reset operation must be auditable, but successful verification must not mutate the database fingerprint between code verification and authorization consumption.

## Recovery and cancellation

- Before commit, an administrator may cancel a proposal using a signed cancellation record; all devices must reconcile that cancellation before resuming normal sync.
- After commit, cancellation is forbidden. Recovery uses the new-generation state and the pre-reset safety backups only for forensic/manual recovery; those backups cannot be restored into the active workspace.
- If a device cannot apply a committed reset, it remains blocked in reset recovery and must not resume ordinary sync.
- Never delete old Drive records as the primary correctness mechanism. Generation fencing and verified commit history are authoritative; Drive retention cleanup, if added later, is a separate maintenance operation.

## Implementation gates

1. Protocol data types, canonical serialization, signature verification, and adversarial unit tests.
2. Immutable Drive proposal, acknowledgement, commit, and cancellation transports with bounded listing and idempotent publication.
3. Device-side sync gate and durable pending/committed reset state.
4. Reset-generation binding across journals, bootstrap, checkpoints, restore, and all sync entry points.
5. Atomic local reset/recovery implementation preserving device identity and signing credentials.
6. Admin UI and status reporting.
7. CI, Windows packaging, and controlled multi-device tests before enabling the destructive action.

No final "Clear Database" action may be enabled before all implementation gates pass.
