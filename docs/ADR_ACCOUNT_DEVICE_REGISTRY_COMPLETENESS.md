# ADR: Complete account device registry and its trust boundary

- Status: Accepted design; implementation pending
- Date: 2026-12-26
- Scope: Internet-only Google Drive account sync

## Problem

The current registry reconciler downloads every registration file returned by a fully paginated Drive appDataFolder listing. It detects duplicates, malformed metadata, unsupported generations, and any registration already known locally that is now missing from Drive.

That is not sufficient proof of historical completeness on a brand-new installation. A fresh computer has no local record of devices whose registration files may have been deleted before it joined. A successful Drive listing proves what exists now, not what existed in the past.

No checkpoint may be declared globally authoritative, no old journal may be deleted, and no device may be silently forgotten until this limitation is addressed explicitly.

## Trust boundary

The Google account is the authorization root. The application must treat its own appDataFolder records as append-only:
- no application feature may delete, overwrite, or rename a registration, registration event, acknowledgement, journal change, or checkpoint;
- any future cleanup feature must be separately designed and must never remove registry history;
- every listing must complete pagination and enforce hard bounds;
- a missing known record, duplicate identity, hash mismatch, or malformed record pauses sync.

This prevents ordinary app operation from deleting membership history. It does not protect against a compromised client, another authorized client version that deletes records, Google account compromise, or external loss of appDataFolder contents. A brand-new installation cannot cryptographically prove that no such deletion ever occurred. If stronger protection is required, an independently trusted service or user-held recovery anchor is necessary; Drive appDataFolder alone cannot provide that guarantee.

## Registry event model

For the current product trust model, evolve registration into an append-only event history:
- `device_registered`: immutable device ID, generation 1, device name, protocol, entity capabilities, registration time, and canonical digest;
- `device_retired`: immutable retirement event naming the exact device ID and generation, reason code, timestamp, and prior registration digest;
- future re-enrollment uses a new generation and an explicit audited event; it never edits or reactivates an old registration.

Events are uniquely identified by workspace, device ID, generation, and event type. Same identity with different content is a conflict. Repeated upload of identical content is idempotent. Retirement never deletes the original registration. Unknown event types or generation transitions fail closed.

A complete registry view is derived only after:
1. a complete, bounded, fully paginated scan of all registration events in the workspace;
2. downloading and validating every referenced event body and digest;
3. checking each device's legal generation and registration/retirement transition;
4. rejecting duplicate or contradictory events;
5. including every registered device in the resulting membership vector, including retired devices and their last generation;
6. persisting the verified event digests locally before any checkpoint operation.

A registry view is identified by a canonical digest of the sorted complete event set. The digest is an integrity identifier, not proof against deletion by a privileged/compromised authorized client. The trust assumption above remains explicit.

## Checkpoint eligibility

Every checkpoint baseline vector must cover exactly the complete registry view's device generations, including retired devices. Active devices must have safe contiguous cursors. Retired devices retain their last committed sequence and cannot publish new changes under that generation. A generation mismatch, missing cursor, unknown origin, or incomplete registry scan blocks checkpoint selection.

A candidate is eligible only if its registry digest matches the complete registry view used to capture it. Candidate comparison is permitted only within the same workspace, schema compatibility range, and registry digest. Different registry digests are not comparable; first reconcile registry history and capture a new checkpoint.

## Acknowledgements and retirement

Acknowledgements must identify the exact registry digest and checkpoint vector they have durably applied. Acknowledging a scalar sequence or an unqualified checkpoint ID is insufficient.

Retirement is not automatic. It requires an explicit audited event and a defined recovery path for that computer's local data. Retired-device history and tombstones remain available. A retired device must not be reactivated by merely signing in again.

## Failure behavior

Pause automatic checkpoint selection and preserve all cloud data when:
- pagination is incomplete or exceeds safe bounds;
- any registration event is missing, malformed, duplicated, contradictory, or has an unsupported generation;
- a known local registration/event disappears from the cloud listing;
- a candidate's registry digest does not match the verified event set;
- an active device has no safe baseline or a retired device has an ambiguous final sequence;
- the Google account or appDataFolder appears to have been reset.

Do not silently treat an incomplete registry as an empty or smaller account.

## Required tests

- New installation receives all registrations through multi-page listing.
- Incomplete pagination, over-limit listing, duplicate event identity, malformed event, digest mismatch, and wrong workspace fail closed.
- Registration followed by retirement preserves both immutable records and derives the retired state.
- Conflicting retirement events or invalid generation transitions fail closed.
- A known registration missing from Drive blocks an existing installation.
- Registry digest is deterministic regardless of Drive listing order.
- A checkpoint with missing, extra, or wrong-generation origin baseline is ineligible.
- Different registry digests are not compared.
- No code path deletes registration events.
- Simulated loss of historical registration data is documented as not provably detectable by a fresh installation under the Drive-only trust model; it must not be presented as a cryptographic guarantee.

## Consequences

This design makes registry membership auditable and prevents normal application cleanup from erasing device history. It does not claim a guarantee Drive cannot provide: a completely fresh installation cannot distinguish a genuinely one-device account from an account whose historical appDataFolder records were externally erased. If the business requires protection against that threat, add a separately trusted recovery anchor/service before enabling destructive retention or unattended restore.
