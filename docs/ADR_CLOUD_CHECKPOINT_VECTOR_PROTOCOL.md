# ADR: Multi-origin cloud checkpoint vector protocol

- Status: Accepted for implementation planning; implementation not yet enabled
- Date: 2026-12-26
- Scope: Internet-only Google Drive account workspace synchronization

## Context

The current initial snapshot protocol (version 1) describes one source device and
one `sourceLastSequence`. That is sufficient for the first computer's initial
snapshot and for an empty receiver to begin following that one source journal.
It is not sufficient for a later checkpoint after several computers have
published changes.

A synchronized business database can contain changes from multiple origin
devices. A safe checkpoint must describe exactly which sequence from every
origin is represented by the snapshot. A single sequence number cannot express
that state. Treating the current snapshot's source sequence as a global sequence
would cause one or more origins' changes to be skipped after restore.

The current snapshot exporter also reads the local device's next sequence and
business rows, but does not serialize the complete account receive-cursor
vector. The current account importer seeds one source cursor. Neither side
should be extended into multi-origin compaction by inference.

## Decision

Introduce a separately versioned account checkpoint protocol (protocol version
2) with a **per-origin sequence vector**. Do not change the meaning of version
1 snapshots or silently reinterpret their fields.

A checkpoint contains:

- product and workspace identity;
- immutable checkpoint UUID and creation timestamp;
- the full business state and tombstones;
- a sorted list of `{ originDeviceId, lastIncludedSequence }` entries;
- the complete registered-device generation set observed during creation;
- protocol and entity capability versions;
- a canonical content digest and exact serialized-file digest.

The vector is a map, not a scalar. Every registered origin must appear exactly
once, including origins whose included sequence is zero. Duplicate origins,
unknown origins, negative sequences, and missing registry entries are invalid.

## Source checkpoint creation

1. Acquire the account sync coordinator's exclusive checkpoint gate. Manual
   sync, scheduled sync, account changes, and local publication must not race
   the checkpoint.
2. Drain the source device's pending outbox through a contiguous, verified
   publication boundary. If any queued local change remains, stop.
3. In one SQLite read transaction, read business rows, tombstones, the complete
   active account device registry, and every account receive cursor. Require
   cursor values to agree with `sync_state.last_server_sequence`.
4. Require no unapplied incoming records, unresolved conflicts, sequence gaps,
   recovery-required state, or unsupported entity/protocol version.
5. Include the source device's own last published sequence from its verified
   publication ledger and each other origin's last durably applied sequence
   from the receive-cursor vector.
6. Hash the canonical checkpoint body. Upload as a new immutable checkpoint
   object. Verify Drive metadata, file size, file digest, body digest, vector,
   and registry generation set by downloading it again.
7. Publish a separate checkpoint manifest pointer only after the immutable
   object passes verification. The pointer must use compare-and-set semantics
   or a single-writer lease; if Drive cannot provide the required atomicity,
   concurrent checkpoint publication must fail closed rather than choose a
   winner.

A checkpoint never changes or deletes the journal during creation.

## Receiver restore and catch-up

1. Download and verify the entire checkpoint before opening a write transaction.
2. An empty receiver may import the business state atomically. A non-empty
   receiver must never be overwritten by checkpoint restore.
3. In the same transaction as business import, seed one receive cursor and
   matching sync state for **every** origin in the checkpoint vector.
4. Persist the checkpoint import receipt, registry generations, and checkpoint
   digest in that same transaction.
5. Catch up only journal records whose sequence is strictly greater than the
   corresponding origin's vector entry. Require contiguous sequence numbers,
   exact origin identity, unique change IDs, and valid content digests.
6. If any journal suffix is missing, duplicated, unsupported, or conflicting,
   pause that origin and preserve the imported checkpoint plus all existing
   local data. Do not jump the cursor.
7. A device returning after a long absence may restore a checkpoint only when
   its local database is genuinely empty. A non-empty old database must be
   preserved and routed to an explicit future recovery/merge workflow.

## Acknowledgements and retention

- Each registered active device publishes an acknowledgement for every origin
  only after its receive transaction commits and its cursor is durable.
- An acknowledgement is a per-origin contiguous sequence, not a claim that
  the device is globally up to date.
- A checkpoint's device set and generations are immutable. A new device
  registered after the checkpoint is not assumed to have restored it.
- A device may count as covered by a checkpoint only after a verified restore
  receipt explicitly records that checkpoint UUID and digest, or after it has
  acknowledged every relevant origin through the checkpoint vector.
- Retention eligibility must be computed separately for every journal origin
  and sequence. Every non-retired registered generation must be covered.
- Pending conflicts, waiting gaps, inactive-but-not-retired devices, unknown
  registrations, protocol incompatibility, or incomplete listings block
  retention.
- Device retirement and re-enrolment require an explicit audited operation;
  no age-only retirement is permitted.
- **No journal deletion is part of this ADR.** Even after a future eligibility
  report exists, deletion remains disabled until multi-computer recovery tests
  pass and a separately reviewed garbage-collection change is approved.

## Migration and compatibility

- Keep version 1 initial snapshots immutable and readable for existing installs.
- Add new tables for checkpoint metadata, per-origin checkpoint vector entries,
  and restore receipts. Do not repurpose legacy peer sync tables.
- Preserve existing account registration, publication-ledger, receive-cursor,
  acknowledgement, and conflict records.
- Do not automatically rewrite a version 1 initial snapshot as a version 2
  checkpoint. The first version 2 checkpoint is a new immutable object created
  only after all vector invariants can be proven.
- Old clients that do not support version 2 must fail closed if asked to restore
  a version 2 checkpoint; they must not treat it as a version 1 snapshot.

## Required tests before implementation is enabled

- A two-origin snapshot captures both origin cursors, not just the local one.
- A zero-sequence registered origin is represented explicitly.
- Cursor and `sync_state` mismatch blocks checkpoint creation.
- A pending local outbox item, incoming gap, conflict, or unsupported device
  capability blocks checkpoint creation.
- A concurrent local edit cannot fall between the business-state read and the
  captured vector.
- Upload success followed by process crash is safely retryable and does not
  create multiple active pointers.
- Restore seeds all vector cursors atomically with business rows and receipt.
- Catch-up starts at vector sequence plus one for each origin independently.
- A missing suffix pauses without advancing that origin's cursor.
- A non-empty old installation is never overwritten.
- A newly registered device and a retired device are handled explicitly.
- No test path deletes cloud journal history.

## Consequences

This design deliberately postpones checkpoint compaction. It adds complexity
now to avoid silent data loss later. Until this protocol is implemented and
tested, cloud journals remain append-only and may grow. The application must
surface storage/backlog limitations rather than deleting history unsafely.
