# Account cloud journal retention and safe compaction

Status: accepted safety policy for `feature/internet-only-automatic-sync`

## Current behavior

- Cloud change objects are immutable and identified by workspace, origin device,
  per-device sequence, change ID, and SHA-256 digest.
- The receiver currently reads at most 100 Drive pages and 10,000 change
  references in one run. If the listing exceeds those bounds, it pauses before
  applying any change from that run.
- The application does not delete cloud journal objects. A disconnected
  computer may return much later and still need changes published while it was
  offline.
- The current initial snapshot is a bootstrap baseline, not a compaction
  checkpoint. It is created when the workspace is first initialized and is
  not yet advanced as devices synchronize.

## Non-negotiable retention rule

Never delete or overwrite a journal record merely because one computer has
received it, because the local publication ledger says it was uploaded, or
because a newer snapshot exists.

A device's local receive cursor is not visible to other computers. The current
protocol therefore cannot prove that every computer which may reconnect has
advanced beyond a proposed deletion point. Until the acknowledgement and
membership protocol below exists, retain all journal objects and fail closed
at the receiver's explicit processing bound.

## Requirements before compaction is implemented

1. **Versioned checkpoint:** publish a complete, validated snapshot with a
   unique checkpoint ID, workspace ID, source device, per-origin high-water
   marks, canonical digest, object digest, and protocol version. A single
   source-device sequence is insufficient once several computers publish.
2. **Atomic workspace pointer:** update a manifest that points to one verified
   checkpoint. Use conditional updates/ETags or an equivalent concurrency
   control. If the provider cannot guarantee compare-and-swap semantics, do
   not advance the pointer automatically.
3. **Device membership and acknowledgements:** each installed device must
   register a stable device ID and periodically publish an authenticated
   acknowledgement containing the checkpoint ID and the per-origin cursors
   it has durably applied.
4. **Offline-device policy:** define how a device that has been offline for
   months is handled. Do not silently expire it and delete its required history.
   Either retain history indefinitely, or require an explicit re-bootstrap
   onto a checkpoint with a safe empty/non-empty receiver policy.
5. **Safe deletion boundary:** a journal object may be deleted only when every
   non-expired registered device has acknowledged a checkpoint whose
   high-water mark covers that object's origin and sequence, and the checkpoint
   has been downloaded and verified independently.
6. **Crash-safe compaction:** write and verify the new checkpoint, advance the
   workspace pointer, verify the pointer, and only then delete eligible old
   journal objects in bounded batches. Every step must be retryable and
   idempotent after an application or machine crash.
7. **Tombstone retention:** preserve deletion tombstones in every checkpoint
   until all eligible devices have advanced past the deletion. Otherwise an
   old record could be resurrected by a stale computer.
8. **Conflict and corruption handling:** duplicate origin/sequence identities,
   missing sequence ranges, unsupported protocol versions, invalid
   acknowledgements, or competing/incomparable checkpoint candidates must stop compaction and
   preserve all existing journal objects.

## Required tests

- Two or more devices publish interleaved sequences and checkpoint high-water
  marks cover each origin independently.
- A device that has not acknowledged the checkpoint prevents deletion.
- A long-offline device follows the explicit re-bootstrap policy without
  overwriting non-empty local data.
- Crash/retry at each upload, verification, pointer update, and deletion step
  never loses the only recoverable copy.
- Tombstones remain until every eligible device has advanced.
- Duplicate records, missing sequences, invalid acknowledgements, and
  concurrent checkpoint candidates fail closed.
- A large journal beyond the current receiver bound pauses without partially
  applying a run or deleting cloud records.

## Decision

Do not implement journal garbage collection yet. The current safe behavior is
to retain immutable history and pause with a clear recovery requirement when
the bounded receiver cannot process the backlog. Build checkpoint membership,
per-origin acknowledgements, and crash-safe pointer advancement before any
cloud history deletion is introduced.
