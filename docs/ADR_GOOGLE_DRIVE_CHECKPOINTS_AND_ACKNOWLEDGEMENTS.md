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

## Current implementation audit (2026-12-26)

The current account receiver already has a durable per-workspace/per-origin cursor in
`sync_cloud_receive_cursors`. The cursor and `sync_state.last_server_sequence`
are checked for equality before applying a change, and both advance inside the
same sync-apply transaction after an applied change or a recorded conflict.
This is a sound basis for an acknowledgement, but a conflict cursor is not a
successful acknowledgement: it must block retention for that origin until the
conflict is resolved and a safe recovery point is established.

The existing `sync-google-drive-acknowledgement.ts` module is a legacy,
peer-directed receipt format. It depends on approved peer transport keys,
LAN frame encryption/signatures, and an expected peer/change tuple. It is
not an account-workspace acknowledgement protocol and must not be reused
or wired into the new internet-only flow. Its test file only verifies that
legacy format. Keep it and its historic schema/data until a complete migration
and reference audit proves deletion is safe.

The existing `devices` and `sync_state` tables are also shared with historic
sync paths. Account cloud origins are currently inserted with status `cloud`.
A future registry migration must add account-workspace registration as a
separate keyed record rather than repurposing or rewriting these shared rows.
It must also preserve installations already restored from a snapshot.

The current Drive journal transport lists only `recordType=change` records.
Registration and acknowledgement records therefore need an explicit,
versioned record contract and independent validation; they must not be
smuggled into the change payload or counted as business changes.

No retention or deletion implementation is authorized by this audit. The
first acknowledgement implementation must be additive, tested with a
transactional cursor fixture, and read-only with respect to Drive history.

## Account device registry implementation update (2026-12-26)

Migration 026 adds a separate local account-workspace registry keyed by
workspace, device, and registration generation. It does not repurpose the
legacy shared `devices` table. A stable registration builder persists the
installation's initial device name, protocol version, supported entity types,
and registration timestamp. A retired or modified registration fails closed;
the builder does not silently reactivate it or change its identity.

The Drive transport publishes deterministic immutable registration files in
`appDataFolder`, verifies upload metadata and downloaded content digests,
supports idempotent retries, and provides bounded listing and verified
download. The account connection flow publishes this computer's registration
only after the initial snapshot has been safely published or restored. If
registration publication fails, account setup remains not-ready and the user
can retry connection; the app does not start normal background sync.

This is the first registration layer, not yet a complete registry authority.
The next work must reconcile the complete cloud registry, validate each
acknowledgement against actual origin publication-ledger sequences, and define
audited retirement/re-enrolment. No device is auto-retired and no cloud journal
history is deleted.

## Acknowledgement verification implementation update (2026-12-26)

The account sync coordinator now verifies the latest acknowledgement from each
registered computer for its own origin journal. It downloads and checks the
acknowledgement body against the Drive reference, requires the acknowledging
installation to exist in the reconciled account device registry, and checks
the claimed sequence against the local post-upload-verified publication
ledger.

For a source snapshot, the immutable per-workspace source baseline is the
starting sequence. Every later sequence claimed by an acknowledgement must
have a matching local publication-ledger row with no gap. Acknowledgements
older than the current snapshot baseline are verified but do not count as
proof for the current journal suffix. Invalid, unregistered, or ahead-of-ledger
acknowledgements pause verification. The coordinator records only a count of
verified acknowledgements for diagnostics.

This verifier is read-only. It does not delete journal files, retire devices,
resolve conflicts, advance cursors, or grant retention eligibility by itself.
Checkpoint publication and independent retention eligibility remain future
work and deletion stays disabled.

### Acknowledgement signer-authentication limitation

The current account acknowledgement protocol is version 1 and is **not
cryptographically signed by the acknowledging device**. Its SHA-256 digest
detects body/reference mismatch, but it does not prove that the registered
device named in the body actually created the acknowledgement. A Google
account holder with write access to the workspace can create a structurally
valid acknowledgement for another device.

Consequently, the current verifier's "verified acknowledgement" means only
that the Drive reference and downloaded body are internally consistent, the
device IDs are present in the currently verified registry, and the claimed
sequence is covered by the local publication ledger. It is not proof of
device-origin authenticity and must never be treated as a retention or
garbage-collection acknowledgement.

Before any retention eligibility report can count acknowledgements, a new
protocol version must bind each acknowledgement to the acknowledging
device's registration generation and immutable signed credential binding,
and verify an Ed25519 signature over a domain-separated canonical body. The
private key must remain local and signing must use the existing secure device
key storage. Version 1 records remain readable for diagnostics but cannot
satisfy signed acknowledgement coverage. No migration or deletion of old
acknowledgement records is authorized by this note.

Journal deletion, checkpoint-based compaction, and automatic device retirement
remain disabled.

## Registry reconciliation hardening (2026-12-26)

Registry reconciliation now also compares the complete cloud listing against
registrations already known to the local database. If a previously known
computer or generation disappears from the cloud listing, synchronization
pauses instead of silently shrinking the device set. This protects against
accidental deletion or partial registry rollback relative to this installation.

This local comparison cannot prove that a brand-new installation has seen the
complete historical registry if Drive records were deleted before it joined.
A future registry manifest/epoch with an authenticated complete-set digest and
audited membership changes is still required before checkpoint coverage or
retention decisions can rely on the registry. This change does not retire
devices and does not authorize journal deletion.
