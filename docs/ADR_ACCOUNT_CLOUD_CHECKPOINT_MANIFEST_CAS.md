# ADR: Account cloud checkpoint manifest and compare-and-swap

- Status: Superseded (2026-12-26)

> This ADR's ETag/If-Match compare-and-swap decision is withdrawn. Google Drive API v3 documentation does not establish the atomic conditional-update guarantee required by this protocol. See `ADR_IMMUTABLE_CHECKPOINT_SELECTION.md`.
- Date: 2026-12-26
- Scope: Internet-only Google Drive account sync, protocol v2

## Context

Protocol v2 can now capture a complete business snapshot and independent per-origin sequence baselines. The candidate transport uploads uniquely named immutable checkpoint candidates, reads them back, verifies the file SHA-256, and validates the v2 envelope. A candidate alone is not authoritative: a crash or concurrent upload must not cause a receiver to guess which candidate represents the latest account state.

The v1 initial-snapshot transport is a one-time bootstrap file with fixed naming. It is not a rolling checkpoint manifest and must not be reused or reinterpreted.

## Decision

Use one versioned account manifest in the Google Drive appDataFolder. The manifest is the only authority that selects the current checkpoint candidate.

Manifest fields:
- protocolVersion = 2
- workspaceId
- generation: monotonically increasing positive integer
- previousManifestDigest (null only for generation 1)
- checkpoint reference: Drive file ID, checkpoint ID, file SHA-256, checkpoint content SHA-256, byte size
- registry epoch and registry digest (required before retention or deletion is enabled)
- createdAt
- manifest content digest

### Candidate publication

1. Capture a v2 checkpoint in one SQLite read transaction.
2. Upload it as a uniquely named immutable candidate.
3. Read it back and validate file size, file SHA-256, workspace/checkpoint identity, v2 schema, per-origin baseline vector, and checkpoint content digest.
4. Do not update the manifest if any validation fails.
5. A candidate not referenced by a committed manifest is an orphan. It is harmless and must never be selected merely because it is newest by timestamp or filename.
6. Retry with the same checkpoint ID is idempotent only when metadata and bytes match exactly. A mismatch or duplicate candidate identity pauses sync.

### Manifest creation and updates

- Discovery must prove there is exactly one manifest or none; incomplete pagination, duplicates, malformed content, wrong workspace, or digest mismatch pauses sync.
- Initial generation 1 is created only after candidate read-back verification. Because Drive does not provide a unique-name constraint, concurrent first-manifest creation can produce duplicates; after creation, reread and require exactly one. If duplicates exist, pause and do not choose a winner.
- Existing manifest updates use its observed ETag as an HTTP If-Match precondition. A 412/precondition failure means another publisher advanced the manifest: reread and reconcile; never retry by dropping the precondition.
- Each successful update increments generation by exactly one, records the prior manifest digest, and points only to a candidate already read back and verified.
- After update, reread the manifest and verify its generation, digest, workspace, candidate reference, and ETag. If the result is ambiguous, pause; do not assume success.
- The ETag is a concurrency token, not a cryptographic signature. The manifest digest detects accidental/corrupt content; Google account access remains the trust boundary.

### Restore

- A new computer reads the single authoritative manifest, downloads exactly its referenced candidate, and verifies every digest and identity before import.
- Restore is allowed only into an empty/default local database.
- Business rows, per-origin cursors, registration generations, and durable restore receipt must be committed atomically.
- After restore, replay only origin sequences strictly greater than that origin's checkpoint baseline.
- A non-empty receiver is never overwritten or silently merged.
- If manifest generation changes during download/restore preparation, reread and restart before the import transaction; never mix candidate content from one generation with metadata from another.

### Retention and garbage collection

- No candidate, journal entry, registration, acknowledgement, or prior manifest may be deleted in this phase.
- Retention is disabled until an authoritative registry epoch proves complete active and retired membership, all required active devices have acknowledged the selected checkpoint, and recovery policy for long-offline devices is implemented and tested.
- Candidate cleanup, if ever enabled, must retain the current manifest target, at least one prior committed checkpoint, candidates referenced by any retained manifest, and all candidates needed by unresolved recovery.

## Required tests

- First manifest creation, exactly-one discovery, duplicate initial creation, incomplete pagination, wrong workspace, corrupt digest.
- ETag If-Match success, stale ETag/412, concurrent publishers, retry after ambiguous timeout, generation monotonicity, prior-digest chain.
- Candidate upload succeeds but manifest update fails: candidate remains orphan and is not selected.
- Manifest update succeeds but response is lost: reread identifies whether it committed without publishing a second generation.
- Candidate or manifest tampering, wrong candidate file ID, mismatched hashes, size limits, malformed references.
- Receiver downloads the exact manifest target and refuses non-empty local DB.
- Restore applies per-origin baselines atomically and replays baseline+1 only.
- Existing v1 bootstrap behavior and old workspaces remain unchanged.

## Consequences

The manifest, not file timestamps or the newest uploaded candidate, defines the latest cloud state. A conflict or ambiguous Drive result stops automatic sync rather than risking data loss. Google Drive appDataFolder is private to the authorized app/account, but SHA-256 is not encryption; the account remains the authorization boundary.
