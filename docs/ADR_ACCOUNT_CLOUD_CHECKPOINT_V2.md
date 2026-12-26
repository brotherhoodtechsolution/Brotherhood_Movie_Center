# Account cloud checkpoint v2: multi-origin recovery

Status: design decision; implementation not yet enabled  
Branch: `feature/internet-only-automatic-sync`  
Date: 2026-12-26

## Decision

Do not extend or reinterpret the existing `SyncBootstrapSnapshot` in place. It is a version-1, single-source bootstrap contract with one `sourceDeviceId` and one `sourceLastSequence`. Keep it immutable for existing installations and introduce a separate version-2 account checkpoint envelope.

A v2 checkpoint represents one complete business-state image plus a **vector of per-origin sequence baselines**. A single global sequence is invalid because each computer owns an independent sequence space.

## Proposed envelope

The v2 envelope contains:

- `protocolVersion: 2`, unique checkpoint ID, workspace ID, creation time;
- the complete portable business snapshot body (business profile, days, transactions, expenses, payments, tombstones);
- `originBaselines[]`, each with origin device ID, registration generation, and highest contiguous sequence represented in the snapshot;
- schema compatibility declaration and supported entity types;
- record counts and canonical content digest.

The canonical digest covers the complete envelope except the digest field itself. The outer file digest covers the exact serialized bytes. Drive appProperties bind product, workspace, protocol, checkpoint ID, generation, file digest, content digest, and bounded size.

No local integer IDs, credentials, refresh tokens, signing secrets, local file paths, or machine-specific settings enter the checkpoint.

## Consistent source capture

Checkpoint capture must run in one SQLite read transaction. Before reading business rows, validate:

1. Every known account origin has a durable `sync_cloud_receive_cursors` row.
2. For each origin, `sync_state.last_server_sequence` equals `sync_cloud_receive_cursors.last_applied_sequence`.
3. Every origin is idle; no unresolved conflict, waiting-for-sequence, recovery-required state, or pending incoming inbox item exists.
4. No malformed or duplicate origin identity exists, and the local installation is active in the reconciled account registry.
5. The local origin baseline is the highest locally committed sequence represented by the snapshot; remote origin baselines are their durable contiguous receive cursors.
6. The complete business state and all baseline values are read from the same SQLite transaction.

If any check fails, do not create a checkpoint. Do not infer a missing baseline as zero and do not skip an origin.

The snapshot includes changes already committed to local business tables even if their journal publication is still pending. Once the checkpoint is verified and the manifest commits its new generation, the per-origin baselines become the replay starting points for receivers. The outbox must treat those covered sequences as checkpointed, without deleting their local audit/publication rows prematurely.

## Cloud publication and manifest commit

1. Create a candidate checkpoint with a new immutable ID and generation.
2. Upload to Drive `appDataFolder` with bounded request/response sizes.
3. Download the candidate and verify exact file digest, canonical inner digest, workspace, checkpoint ID, protocol, generation, entity counts, and every origin baseline.
4. Update a versioned workspace manifest using an explicit compare-and-swap precondition against the previously read manifest generation/ETag.
5. Re-read and verify the committed manifest pointer and checkpoint reference.
6. Only after the pointer is verified may the checkpoint be considered current.

Concurrent writers must not silently overwrite one another. A precondition failure leaves an unreferenced candidate file and triggers a fresh discovery/reconciliation cycle; it must never select an arbitrary winner. Unreferenced candidates are not automatically deleted.

The current initial-snapshot transport has immutable single-snapshot naming and no manifest pointer/CAS. It is not sufficient for checkpoint rotation and must not be repurposed as if it supported generations.

## Restore and replay

1. Discover the single current manifest and verify its complete-set digest and generation.
2. Download and fully validate the referenced v2 checkpoint before opening a write transaction.
3. Restore only if the local business database and sync history are empty, and the business profile is still default. Existing non-empty receivers remain untouched and enter an explicit recovery path.
4. In one import transaction, import all business entities and tombstones, create the account workspace import receipt, and seed every origin's `sync_cloud_receive_cursors` and `sync_state.last_server_sequence` to the corresponding checkpoint baseline.
5. Record the checkpoint ID, manifest generation, file digest, and the complete imported origin-baseline vector locally.
6. Replay only journal entries strictly greater than each origin's own baseline, in contiguous sequence order.
7. Publish acknowledgements only after restore and replay transactions commit.

A missing origin baseline, registry-generation mismatch, journal gap, unsupported entity type, digest mismatch, or conflicting manifest generation stops restore. Never fall back to a partial import or start that origin at sequence zero.

A non-empty device that has missed retained history cannot be overwritten by checkpoint restore. It requires a separately designed, audited export/reconciliation workflow.

## Registry completeness prerequisite

The current registry reconciliation detects a previously known local registration disappearing from Drive. It cannot prove that a brand-new installation has seen a complete historical registry if cloud records were deleted before it joined.

Before v2 checkpoints can support retention decisions, introduce a versioned registry manifest/epoch containing the complete active and retired registration set, monotonic generation, canonical digest, and audited membership-change history. A new installation must validate this complete-set authority before trusting device membership. Account sign-in alone is not proof of registry completeness.

Retirement and re-enrolment require explicit administrator intent, a durable audit record, generation changes, and a recovery warning. No age-based or automatic retirement.

## Failure and security rules

- No journal deletion, checkpoint pruning, or automatic device retirement in this implementation.
- Candidate upload without manifest commit is harmless orphaned storage; it is not authoritative.
- Crash after manifest commit is recovered by re-reading the manifest and verifying the pointed checkpoint.
- Drive pagination must be complete and bounded; duplicate generations, duplicate origins, malformed metadata, or unknown records fail closed.
- SHA-256 detects corruption but is not end-to-end encryption or proof of account ownership. Google account access remains the trust boundary.
- The app must never overwrite a non-empty local business database automatically.

## Required test matrix before implementation is enabled

- Multi-origin snapshot captures independent baselines (e.g. origin A at 12 and origin B at 4).
- Snapshot capture rejects cursor/state disagreement, gaps, conflicts, pending inbox records, inactive registration, and missing origins.
- Baseline vector and business state are from the same SQLite transaction.
- Canonical digest changes when any baseline or business record changes.
- Upload/download tampering, wrong workspace, wrong generation, size overflow, incomplete listing, and duplicate candidates are rejected.
- Manifest compare-and-swap prevents concurrent checkpoint writers from overwriting each other.
- Crash at every boundary (candidate upload, verification, manifest CAS, manifest reread, local receipt) is restartable.
- Empty receiver restores all origins and resumes at baseline + 1 independently per origin.
- Non-empty receiver is unchanged on every restore failure.
- Replay applies only contiguous suffixes and stops at gaps/conflicts.
- Existing v1 initial-snapshot restore and historical migrations remain compatible.

## Implementation sequence

1. Add the v2 envelope types, canonical validator, and read-only checkpoint capture builder.
2. Add capture tests for multi-origin baselines and every fail-closed precondition.
3. Add immutable candidate transport and independent post-upload verification.
4. Add versioned manifest generation and compare-and-swap.
5. Add atomic v2 restore receipt and per-origin cursor seeding.
6. Add per-origin replay integration and crash-recovery tests.
7. Add read-only retention eligibility reporting only after registry completeness is proven.
8. Consider garbage collection only after independent review and successful real two-computer acceptance tests.

Until all steps are complete, v1 bootstrap remains the only restore contract, cloud journal deletion remains disabled, and long-offline recovery is not claimed as supported.
