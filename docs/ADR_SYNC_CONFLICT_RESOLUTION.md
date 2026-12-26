# Account sync conflict resolution policy

Status: accepted safety policy for `feature/internet-only-automatic-sync`

## Current behavior

- A conflicting cloud change is stored in `sync_conflict_records` with the local
  snapshot (when one exists), the incoming payload, versions, reason, and source
  identity.
- The inbox entry is marked as a conflict and the source-device receive cursor
  advances past that exact change. Later changes from that source remain paused
  while its sync state is `conflict`.
- The Internet Sync page shows a limited diagnostic summary. It deliberately
  does not expose full customer or financial payloads.
- There are no resolution buttons yet. This is intentional: marking a conflict
  resolved without creating a new, durable synchronization decision would make
  the two computers diverge.

## Non-negotiable rules

1. Never delete a conflict record or its stored payload as part of resolution.
2. Never silently choose local or cloud data, and never advance a paused origin
   merely because an administrator opened or dismissed a warning.
3. Every resolution must be an audited, immutable decision with the actor,
   timestamp, original conflict ID, selected policy, and resulting change IDs.
4. A resolution must create a new versioned synchronization event. It must not
   rewrite an already-published journal record or reuse its change ID/sequence.
5. Revalidate the current local entity, tombstones, payment history, and pending
   changes inside one database transaction immediately before applying a
   resolution. The saved conflict snapshot may be stale.
6. If the conflict cannot be safely represented by the current sync protocol,
   keep the origin paused and require explicit export/manual reconciliation.
7. Never offer an unrestricted “force overwrite” action for financial records.

## Resolution classes

### Safe to consider for a future versioned resolver

- A simple version mismatch on an existing transaction or expense with no
  protected payment history and no conflicting parent relationship.
- A profile update when both computers share the same profile sync identity.

The resolver must produce a new version greater than both observed versions,
write the selected canonical payload locally, and enqueue a new local change.
The remote computer then receives that new change through the ordinary journal.
The old conflict remains in the audit history.

### Manual reconciliation only

- A business day date collision where two different sync IDs claim the same
  Ethiopian date.
- A tombstone conflict, because accepting the incoming entity could resurrect
  a deletion.
- A transaction with payment history or a payment total that would exceed its
  price.
- Append-only bill-payment event conflicts or missing parent transactions.
- A business-profile identity mismatch.
- Missing sequence ranges, duplicate origin/sequence records, or corrupted
  payloads.

These cases need domain-specific reconciliation or a separately designed
restore protocol. A generic local/cloud choice is unsafe.

## Required implementation sequence

1. Add an audit table for resolution decisions and an explicit resolution
   status transition with compare-and-set semantics.
2. Add a read-only detail endpoint that returns a redacted, schema-validated
   comparison for the selected conflict. Keep full payloads in the main process.
3. Implement one narrowly scoped resolver for simple transaction/expense
   version conflicts, with transaction-level revalidation and a new outbox
   event. Do not enable the UI until its integration tests pass.
4. Keep unsupported conflict classes visibly paused with an explanation and
   export/manual-reconciliation guidance.
5. Only resume the affected origin after the resolution transaction has
   durably recorded the decision and the compensating event. Re-run the receiver
   from the next sequence and verify cursor/state consistency.
6. Test crashes before, during, and after local apply, outbox insertion, audit
   insertion, and origin resume. All steps must be atomic or safely retryable.

## Required tests

- A stale conflict cannot overwrite a newer local edit.
- Two concurrent resolution attempts cannot both succeed.
- A successful resolution writes exactly one new outbox change and one audit
  decision, then safely resumes only the affected origin.
- Repeated resolution requests are idempotent.
- Payment-history, tombstone, date-collision, profile-identity, and payment
  conflicts cannot use the generic resolver.
- Failure at any transaction boundary leaves the conflict pending and the
  origin paused.
- The other device receives the compensating change without a duplicate,
  sequence gap, or silent overwrite.

## Decision

Do not add generic “keep local” / “use cloud” buttons until the audited,
versioned resolution path exists. A visible unresolved conflict is safer than
a button that appears to fix synchronization while losing or duplicating
financial history.
