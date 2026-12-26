# Google Drive cloud checkpoints and device acknowledgements

Status: implementation design for `feature/internet-only-automatic-sync`

## Problem

The account journal receiver currently has a bounded backlog (10,000 records / 100 pages) and correctly pauses rather than skipping history. A computer that remains offline long enough can exceed that bound. Deleting old journal entries by age, or by the latest acknowledgement seen from only one computer, can permanently strand another computer.

## Required model

### Stable device registration

Each installation has a stable `sync_device_id`. The account workspace must maintain an immutable device-registration record for every installation that has successfully restored or published a snapshot. A registration includes:

- workspace ID and device ID;
- first-seen and last-seen timestamps;
- protocol version and supported entity types;
- registration generation (incremented only by an explicit re-enrolment);
- status: active, retired, or recovery-required.

A device ID must never be silently reused for a different installation. Retiring a device is an explicit administrator action and must be auditable.

### Per-origin acknowledgements

After a receiver has durably applied a contiguous prefix of an origin's journal, it publishes an immutable acknowledgement containing:

- workspace ID;
- acknowledging device ID and registration generation;
- origin device ID;
- highest contiguous applied sequence;
- protocol version and creation time.

An acknowledgement is valid only if the corresponding local receive cursor and sync state agree and the acknowledged sequence is no greater than a sequence actually published by that origin. Gaps and conflicts cannot be acknowledged past.

Acknowledgements are monotonic. A lower or contradictory acknowledgement never replaces a higher verified one. Repeated publication is idempotent.

### Snapshot checkpoints

A checkpoint is a complete, transactionally consistent snapshot with:

- a unique snapshot ID and workspace ID;
- source device ID and source sequence baseline;
- schema/protocol compatibility declaration;
- entity counts and canonical content digest;
- creation time and manifest generation.

A checkpoint is eligible for restore only after its complete file is uploaded, downloaded again, and its outer and inner digests and metadata are verified. The workspace manifest pointer changes only after verification. Concurrent manifest changes fail closed.

A receiving device validates the entire checkpoint before opening its import transaction. It may restore automatically only when its business database is empty and its profile is still default. A non-empty receiver must never be overwritten by a checkpoint.

### Retention / garbage collection

No journal record may be deleted until all of the following hold:

1. A verified checkpoint covers the record's origin sequence.
2. Every non-retired registered device has published a valid acknowledgement at or beyond that checkpoint baseline for that origin, or has completed a verified checkpoint restore that establishes the same baseline.
3. No device is in conflict, waiting-for-sequence, recovery-required, or on an incompatible protocol.
4. The workspace manifest references the verified checkpoint generation.
5. The deletion candidate set is bounded and revalidated immediately before deletion.
6. A durable retention audit record is written before any Drive deletion begins.

If a device has been offline indefinitely, retention must preserve its needed history indefinitely unless an administrator explicitly retires that device after a clear warning that it must restore from a newer checkpoint and cannot later replay the deleted journal. Account sign-in alone does not prove a device is current.

Deletion must be idempotent and restartable. A crash during cleanup may leave extra old records, but must never leave fewer records than the retention proof permits. Unknown files, malformed metadata, duplicate sequence entries, and incomplete Drive listings always stop cleanup.

## Reconnection flow for an old device

1. Authenticate the same Google account and verify the saved workspace ID.
2. Read the workspace manifest and device registration.
3. Compare the device's receive cursors with retained journal coverage.
4. If the required journal prefix remains, replay only the contiguous suffix.
5. If required history was safely compacted, download the latest verified checkpoint and restore only if the local database is empty.
6. If the local database is non-empty and cannot be reconciled without overwriting, pause and require explicit recovery/export. Never silently replace it.
7. Publish fresh acknowledgements only after the restore/replay transaction commits.

## Implementation order

1. Add the account device registry and acknowledgement data contracts; do not enable deletion.
2. Add immutable Drive transport for registration and acknowledgement records, with duplicate detection and content verification.
3. Publish acknowledgements from the receiver only after its database transaction and cursor update have committed.
4. Add checkpoint generation and receiver restore with crash-recovery tests.
5. Add a read-only retention eligibility report and test it against offline, retired, conflicted, and incompatible devices.
6. Only after independent review, add conservative garbage collection behind a feature flag. Keep deletion disabled by default until two-computer acceptance tests prove recovery.

## Non-goals

- No age-only deletion.
- No deletion based on the currently connected device alone.
- No automatic retirement of inactive devices.
- No overwrite of non-empty local business data.
- No acknowledgement past a gap or conflict.
- No claim that a Drive file listing alone proves a complete or consistent journal.
