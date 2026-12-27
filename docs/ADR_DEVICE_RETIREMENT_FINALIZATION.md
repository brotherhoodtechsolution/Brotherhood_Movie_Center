# ADR: Safe device retirement and final journal acknowledgement

- Status: partially implemented; in-app retirement initiation remains deferred
- Date: 2026-12-26
- Scope: Google Drive account-wide automatic synchronization

## Context

The account registry is append-only and records immutable registration, finalization, acknowledgement, and retirement evidence. The v2 implementation verifies the retiring device's signed finalization and event, checks acknowledgements from the active peer set, persists a retirement-coverage proof, and requires the retired origin's exact final sequence before checkpoint capture.

The coordinator can publish a v2 retirement event when a valid finalization already exists and every active peer has acknowledged it. It rechecks registry membership immediately before publication and avoids capturing a checkpoint against the stale pre-retirement registry.

However, the application does not yet expose a complete retirement initiation workflow. In particular, no user-facing operation atomically freezes business writes, drains the retiring computer's outbox, derives the final sequence and journal digest, creates the signed finalization, and publishes it. Until that workflow is implemented and tested, ordinary users must not attempt to retire devices. Incomplete or legacy retirement history remains fail-closed.

## Decision

Retirement must be a two-phase, append-only protocol. A device is not excluded from the account registry or a checkpoint merely because a retirement event exists.

### Phase 1: finalization by the retiring computer

While the device is still active and has access to the original local database, it must:

1. Stop accepting new business writes and pause normal sync scheduling.
2. Drain its durable sync outbox until every locally committed sequence is published and verified in the cloud publication ledger.
3. Establish a final sequence number from the durable device counter and verify the publication ledger is contiguous from the prior checkpoint baseline through that number.
4. Publish an immutable, content-addressed retirement-finalization record containing workspace ID, device ID, registration generation, final sequence, prior checkpoint baseline, ordered journal digest, and protocol version.
5. Sign the canonical finalization record using that device's existing signing identity. The verifier must authenticate the registered public key and the exact finalization payload.
6. Publish a retirement event that references the finalization record ID and digest. The event must not be accepted if the finalization record is absent, invalid, or does not match the registration generation.

The finalization record and event are immutable. A retry with the same identity and digest is idempotent; a different body for the same identity is a hard conflict.

If the original device is lost, damaged, or cannot access its database and signing key, it cannot produce a valid finalization record. The account remains in recovery-required state; the system must not invent a final sequence or silently retire the device.

### Phase 2: account-wide receipt and checkpoint coverage

Every other active device must independently:

1. Download and verify the retirement finalization record, device signature, registration generation, journal digest, and complete journal sequence through the declared final sequence.
2. Replay all missing changes from its own durable cursor. Conflicts, gaps, pending inbox rows, or unresolved recovery state block retirement acknowledgement.
3. Publish an immutable acknowledgement specifically for the retirement-finalization record, containing the acknowledging device ID, retired origin ID/generation, final sequence, and finalization digest.
4. Verify acknowledgements from every active device in the registry at the time retirement began. The retiring device does not acknowledge itself.
5. Include the retired origin and its final sequence in a new v2 checkpoint baseline vector. The checkpoint must pass the normal complete-registry and content-integrity checks.

Only after these steps can a later registry epoch mark the origin as retired for checkpoint selection. The historical registration, finalization record, retirement event, journal, and acknowledgements remain retained.

## Registry and checkpoint semantics

- Preserve the retired origin in historical registry verification and in any checkpoint whose vector includes its final sequence.
- A later checkpoint may omit a retired origin only if it carries a separately verified retirement-coverage certificate that proves the final sequence is covered by the checkpoint content.
- Registry history is append-only. A retirement never deletes the registration or changes an earlier event.
- A new registration generation for the same device identity requires a valid retirement protocol for the preceding generation; a timestamp-only retirement event is insufficient.
- A checkpoint with a missing retired origin, insufficient final sequence, invalid signature, or incomplete acknowledgement set is ineligible.
- Incomparable checkpoint vectors remain a recovery conflict. Timestamps and Drive listing order must never select a winner.
- Do not garbage-collect journal entries, finalization records, or acknowledgements as part of this protocol. Retention requires a separate proven recovery and registry-completeness design.

## Lost-device recovery

When a device cannot finalize, the account must remain paused for automatic checkpoint advancement and new-device restore. A future explicit recovery workflow may permit a human administrator to attest that the device is permanently unavailable, but such an attestation must not be treated as proof of the missing local journal. It must preserve a visible data-loss warning and require an independently recoverable backup or manual reconciliation before the account can resume.

A Google account login alone proves access to the cloud workspace, not possession of another computer's unsynchronized local database or signing key.

## Security and implementation constraints

- Use a new, versioned finalization payload and event type/schema; do not reinterpret protocol v1 registry events.
- Bind every reference to workspace, device, generation, final sequence, and canonical content digest.
- Verify signatures and content after download; Drive appProperties are discovery metadata, not proof.
- Bound all listing, payload, and pagination sizes; fail closed on incomplete or duplicate results.
- Make the finalization transaction and local outbox freeze atomic with respect to business writes.
- Recheck the device registry and acknowledgement set immediately before accepting the retirement coverage certificate.
- Do not auto-retire inactive devices based on elapsed time or last-seen timestamps.
- Do not remove the existing fail-closed behavior until the complete protocol and migration tests are implemented.

## Consequences

This protocol is more work than a simple retirement flag, but it prevents a disconnected or lost computer from being silently excluded while it still contains the only copy of business changes. Until implemented, the current behavior—pause synchronization when a retired device is discovered—is the safe behavior.
