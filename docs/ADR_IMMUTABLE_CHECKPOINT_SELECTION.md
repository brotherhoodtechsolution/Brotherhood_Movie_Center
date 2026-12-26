# ADR: Immutable checkpoint selection without Drive compare-and-swap

- Status: Accepted for design; implementation pending
- Date: 2026-12-26
- Scope: Internet-only Google Drive account sync, protocol v2

## Context

Google Drive API v3 provides file creation, listing, download, and update operations. Its public `files.update` contract does not document an atomic ETag/If-Match compare-and-swap guarantee suitable for a shared coordination manifest. The protocol must not assume that a stale writer will be rejected. A read-then-write sequence or post-write readback is not an atomic lock and cannot prevent a concurrent writer from replacing another writer's state.

The prior ADR proposing a mutable versioned manifest with ETag preconditions is superseded. Do not implement it.

## Decision

Use immutable checkpoint candidates and deterministic validation/selection. No shared mutable "current checkpoint" pointer is written to Google Drive.

Each checkpoint candidate remains immutable and contains:
- workspace and checkpoint identity;
- complete business snapshot;
- a per-origin highest-contiguous-sequence vector;
- per-origin registration generation;
- schema compatibility, supported entities, record counts, and content digest.

Candidate filenames and appProperties are identifiers, not authority. Timestamps, filename order, Drive modifiedTime, and upload order must never decide which candidate is latest.

### Discovery and validation

- Discover all candidates for the workspace with complete pagination. If pagination is incomplete, duplicated identities exist, metadata is malformed, or discovery exceeds bounded safety limits, pause automatic checkpoint selection.
- Download and validate every candidate considered for selection: Drive file identity, workspace, protocol, size, file digest, internal checkpoint digest, schema, counts, and unique origin vector.
- Candidates sharing a checkpoint ID must be byte-for-byte identical; otherwise stop.
- Registration generation and membership must be checked against a complete, authoritative account registry before treating candidate vectors as comparable.
- Until the registry has a complete monotonic epoch/digest contract, no candidate is eligible for automatic restore as a globally authoritative checkpoint. Existing per-device registry reconciliation is not sufficient to prove historical completeness for a brand-new computer.

### Vector comparison

For two candidates with the same workspace, schema compatibility, and authoritative registry epoch, candidate A dominates candidate B only when:
- A contains every origin in the registry with the same registration generation;
- for every origin, A's highest contiguous sequence is greater than or equal to B's;
- at least one origin sequence is strictly greater.

A candidate is a unique maximal checkpoint only if it dominates or equals every other eligible candidate. If there are multiple incomparable maximal candidates, there is no single checkpoint that can safely be called latest. Do not choose one by timestamp, total sequence sum, device priority, or file ID.

### Recovery when no unique maximal checkpoint exists

- A new receiver may fall back to replaying the immutable cloud journal from sequence 1 for every registered origin, but only if the complete registry is authoritative and every origin journal is present and contiguous from sequence 1.
- If any origin's history is missing, has a gap, or has ambiguous registration generation, automatic restore stops and requests recovery.
- A checkpoint plus journal replay from its per-origin baseline may be used only when the checkpoint is eligible and every origin has a complete contiguous journal suffix from baseline+1 through the selected replay watermark.
- The receiver must not mix business rows from one checkpoint with baselines from another.
- A restored database, its per-origin cursors, registration generations, and durable receipt must be committed atomically.
- A non-empty receiver is never overwritten or silently merged.

### Concurrent publishers

- Multiple computers may publish immutable candidates concurrently. This is allowed.
- A candidate that is incomplete, corrupted, duplicated with different content, or not yet read back is ignored and never used.
- Concurrent incomparable candidates are represented as a conflict in checkpoint selection, not resolved by last-write-wins.
- Once additional journal changes or a later candidate causally covers the competing histories, selection may become unique. This must be proven by vectors and journal continuity, not guessed.
- No candidate, journal record, registration, acknowledgement, or prior checkpoint may be deleted in this phase.

### Retention

Retention and garbage collection remain disabled until all of the following are implemented and verified:
1. authoritative complete registry epoch with active/retired membership;
2. checkpoint eligibility and vector-dominance selection;
3. per-origin acknowledgements tied to a selected checkpoint vector;
4. long-offline device recovery policy;
5. journal continuity proof for every device that may restore;
6. crash-safe recovery and explicit audit evidence.

## Required tests

- Candidate discovery pagination, duplicates, corrupt metadata, wrong workspace, file tampering, content tampering, size bounds.
- Candidate retries with identical content are idempotent; same ID with different bytes is rejected.
- Vector equality, strict dominance, incomparable vectors, missing origin, generation mismatch, duplicate origin, invalid sequence.
- No timestamp or filename can break an incomparable-vector tie.
- Incomplete registry or unknown registry epoch makes every candidate ineligible.
- Full-journal restore requires every origin to begin at sequence 1 and remain contiguous.
- Checkpoint restore requires every origin's suffix to begin at baseline+1 and remain contiguous through the chosen watermark.
- Missing journal record, concurrent publication, process crash, and non-empty receiver all fail closed.
- Atomic import commits business rows, all origin cursors, generations, and receipt together.
- Existing v1 bootstrap and journal protocols remain unchanged.

## Consequences

The protocol deliberately prefers a visible sync/recovery pause over silently selecting a stale or concurrent cloud copy. Immutable records avoid relying on unsupported Drive locking semantics. The trade-off is that some concurrent or long-offline situations may require journal replay or manual recovery until authoritative registry and retention safeguards are complete.
