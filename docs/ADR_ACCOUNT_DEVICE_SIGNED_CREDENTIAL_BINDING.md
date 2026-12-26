# ADR: Immutable signed device credential bindings

- Status: accepted prerequisite for signed retirement and other account-level device proofs
- Date: 2026-12-26
- Scope: Google Drive account-wide automatic synchronization

## Context

Each installation already creates an Ed25519 key pair. Its private key is encrypted with the operating system's secure storage and remains local. The local `device_credentials` table stores the public key and fingerprint.

However, protocol-v1 cloud device registrations contain only workspace ID, device ID, generation, device name, supported entity types, and registration time. They do not contain a public key or credential fingerprint. Registration events authenticate only the registration JSON digest. Local credential IDs are independently generated on each installation and are not portable account identities.

Consequently, a remote computer cannot currently determine which public key belongs to a cloud-registered device. A signature checked against an arbitrary key supplied beside the signature would prove possession of that key, but would not bind the signer to the registered device. This blocks safe remote verification of retirement finalization records.

## Decision

Introduce a separate immutable signed credential-binding record. Do not change or reinterpret protocol-v1 registration or event payloads.

Each binding contains:
- protocol version and binding schema version;
- workspace ID;
- device ID and registration generation;
- SHA-256 digest of the exact immutable device registration;
- Ed25519 SubjectPublicKeyInfo DER public key (base64);
- SHA-256 fingerprint of the decoded DER public key;
- deterministic binding ID;
- canonical creation timestamp;
- detached Ed25519 signature over the canonical binding body, excluding the signature field.

The binding ID is deterministic for workspace, device, generation, and key fingerprint. A second different key for the same registration generation is a hard conflict. Key rotation requires a separately designed credential-rotation event and must not overwrite the original binding.

The signing message uses the existing `BMC-DEVICE-SIGNATURE-V1:` domain separator and the canonical UTF-8 binding body. The private key is accessed only through `signLocalDeviceMessage`; it must never be exported to renderer code or persisted unencrypted.

## Publication and verification

1. The device first verifies its local registration and active credential using the existing key-storage code.
2. It constructs the canonical binding from that registration and active Ed25519 public key.
3. It signs the binding body with the existing local signing key.
4. It publishes the binding as a uniquely named immutable appDataFolder record with bounded payload, strict metadata, digest, and retry-safe download verification.
5. A reader downloads the record, validates all fields and the registration digest, recomputes the public-key fingerprint, and verifies the detached signature against the public key contained in the binding.
6. The reader accepts the binding only if exactly one valid binding exists for that workspace/device/generation and it matches the immutable registration. Missing, duplicate, mismatched, or invalid records stop account-level security decisions.

The Google account workspace is the initial enrollment trust boundary. A valid binding proves that the key holder possessed the private key corresponding to the published public key when the binding was made. It does not protect against compromise of the Google account or a privileged client that can rewrite/delete Drive appDataFolder records. The product must continue to state this limitation and treat cloud records as append-only.

For legacy protocol-v1 devices, the binding can be published only by that device itself, using its already active local credential. A different computer must never synthesize or backfill another device's credential binding. Until a legacy device publishes and verifies its own binding, operations requiring its cryptographic identity remain unavailable.

## Retirement dependency

A retirement finalization record must include the exact credential-binding ID and fingerprint and be signed by that device. Verifiers must:
- resolve the binding from the complete cloud listing;
- validate it against the matching immutable registration;
- verify the finalization signature against that bound public key;
- check device ID, generation, workspace, and binding fingerprint all match.

A self-supplied public key in a finalization payload is never sufficient. A protocol-v1 timestamp-only `device_retired` event remains insufficient and must continue to pause synchronization.

## Compatibility and constraints

- Keep protocol-v1 registration and event records immutable and unchanged.
- Use a new versioned record type and deterministic filename prefix.
- Never trust Drive appProperties without downloading and verifying the body.
- Reject duplicate binding identities, invalid signatures, non-canonical encodings, unsupported key algorithms, and registration digest mismatches.
- Bound payloads and paginated listings; fail closed on incomplete reads.
- Do not store private keys, access tokens, or local credential IDs in cloud records.
- Do not silently rotate or replace a key when a binding already exists.
- Do not activate retirement, checkpoint exclusion, or journal retention merely because a binding exists; the separate retirement finalization and acknowledgement protocol must also pass.

## Consequences

This adds an explicit cryptographic identity layer to the account registry. It reuses the existing Ed25519 device keys without exposing private material and gives later retirement records a verifiable signer identity. Legacy devices must publish their own binding before they can participate in cryptographic retirement. No existing registration, sync journal, or business data is changed by this design.
