# ADR: signed account-device acknowledgements v2

Status: approved implementation design for `feature/internet-only-automatic-sync`

## Context

The current account-workspace acknowledgement protocol is version 1. Its SHA-256 digest detects a body/reference mismatch, but it does not prove which registered computer created the acknowledgement. A Google Drive account holder with write access can create a syntactically valid v1 acknowledgement naming another registered computer. V1 acknowledgements are therefore diagnostic only and must not count as authenticated device acknowledgements or retention coverage.

Each active account device already publishes an immutable Ed25519 credential binding. That binding ties a public key to the exact workspace, device registration generation, registration digest, and key fingerprint. The private key remains in that installation's secure local storage.

## Decision

Introduce a separate immutable acknowledgement protocol version 2. Do not reinterpret or overwrite v1 records.

The canonical signed body contains exactly:

- `protocolVersion: 2`;
- `workspaceId`;
- `acknowledgingDeviceId`;
- `registrationGeneration`;
- `credentialBindingId`;
- `credentialFingerprintSha256`;
- `originDeviceId`;
- `highestContiguousSequence`;
- `createdAt`.

The stored record adds `signatureBase64Url`. The signature is Ed25519 over the UTF-8 bytes of the canonical body prefixed by the domain separator:

`BMC-ACCOUNT-ACKNOWLEDGEMENT-V2:`

Canonicalization must sort object keys recursively and reject unsupported values. The signature must be exactly 64 bytes when decoded from canonical base64url. The body must not contain private key material or bearer credentials.

## Creation requirements

1. Build the acknowledgement only from the durable receive cursor and matching idle sync state.
2. Refuse to acknowledge an origin with a pending conflict, a sequence gap, an inactive/non-cloud origin, or inconsistent cursor/state values.
3. Include the local device's exact active registration generation and verified credential-binding identity.
4. Sign through the existing secure device-key operation. Never export or copy the private key.
5. Derive retry-stable content from durable cursor state so retries reproduce the same immutable record.
6. Publish under a v2-specific deterministic name and metadata namespace. V1 and v2 filenames must never collide.
7. Download and verify the uploaded body and digest before treating publication as complete.

## Verification requirements

A verifier must use the fully reconciled account registry, not only a set of device IDs. For each acknowledgement it must:

- match workspace, acknowledging device, active registration generation, and exact credential-binding ID/fingerprint;
- verify that the referenced credential binding itself matches the immutable registration and has a valid device signature;
- verify the acknowledgement's Ed25519 signature with that binding's public key and the v2 domain separator;
- reject unknown devices, retired/recovery-required devices, duplicate or conflicting immutable records, malformed metadata, incomplete pagination, and invalid signatures;
- verify that the origin is this installation's own journal and that the acknowledged sequence is covered by the locally verified contiguous publication ledger after the applicable checkpoint baseline;
- retain the greatest valid sequence per acknowledging device without allowing a lower record to replace a higher one.

A digest is an integrity check, not an identity proof. A valid v2 signature is the identity proof.

## Compatibility and safety

- V1 acknowledgements remain readable for diagnostics but are never counted as signed acknowledgement coverage.
- During rollout, a device that has not upgraded and published a v2 acknowledgement is not considered to have supplied signed coverage.
- No journal deletion, checkpoint compaction, automatic device retirement, or garbage collection is enabled by this ADR.
- Existing v1 records, registrations, checkpoints, journal entries, migrations, and local business data remain untouched.
- Missing, invalid, or unsupported v2 credentials cause synchronization/retention verification to pause safely; they must not be silently synthesized for remote devices.

## Trust limitations

A signature proves possession of the device private key corresponding to the previously published credential binding. It does not prove that the computer is uncompromised. The Google account remains the workspace trust root for enrollment and cloud access. A privileged attacker who controls a device and its signing key can produce valid acknowledgements for that device. An attacker who can delete cloud records may still cause denial of service or undermine historical completeness; signed acknowledgements alone do not provide an independently anchored append-only log.

Stronger protection against privileged Drive deletion would require an independent trusted service or a user-held recovery anchor. This protocol does not claim to solve that problem.

## Acceptance tests

- Valid v2 signature verifies against the exact active registration and credential binding.
- Altered sequence, origin, workspace, generation, binding ID, fingerprint, timestamp, or signature is rejected.
- A v1 record never counts as v2 coverage.
- A valid signature from an unregistered or retired device is rejected.
- Acknowledgement beyond a publication gap or beyond the local verified publication ledger is rejected.
- Pending conflicts and inconsistent receive cursors cannot produce acknowledgements.
- Duplicate/conflicting v2 cloud records and incomplete listings fail closed.
- Publication retry is idempotent and verifies the downloaded body.
- No test or production path deletes journal, checkpoint, registration, credential, or acknowledgement history.
