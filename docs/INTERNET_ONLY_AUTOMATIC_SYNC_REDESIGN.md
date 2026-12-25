# Internet-only automatic synchronization redesign

## Status

Proposed implementation plan. This document does not change runtime behavior.

## Product decision

Brotherhood Movie Center synchronization will use Google Drive as its only transport. Local-network listeners, LAN key exchange, endpoint configuration, and manual QR/fingerprint pairing are not part of the target user experience.

A computer should need only to:
1. Install the application.
2. Sign in to the authorized Google account and select the shared synchronization folder once.
3. Remain connected to the Internet when synchronization is expected.

After enrollment, synchronization runs automatically in the background and resumes after offline periods.

## Trust and enrollment boundary

The Google account and access permissions to the selected synchronization folder form the enrollment boundary. Devices publish bounded, versioned, signed registration records into that folder. A device is not trusted merely because it can list a file: the application must validate the record format, folder identity, signing proof, device identity, freshness, and revocation state.

The product must make clear that anyone with write access to the synchronization folder may be able to enroll a device. The folder must therefore be treated as sensitive business infrastructure. If a stronger owner-only approval control is required, it must be an explicit, simple one-time authorization—not the current multi-screen QR pairing workflow.

## Cryptographic requirements

- Do not remove encryption or signature verification to simplify setup.
- Do not reuse Google OAuth access/refresh tokens as encryption keys.
- Do not embed a shared plaintext master key in the installer or Drive.
- Introduce a versioned device key-agreement protocol with per-device private keys protected by OS secure storage.
- Authenticate public-key registration records and bind every derived peer key to both device IDs, both key fingerprints, the selected folder identity, and the protocol version.
- Keep local database credential IDs local; cross-device identity comparisons use cryptographic public-key fingerprints.
- Preserve replay protection, revocation, idempotency, bounded payloads, and fail-closed behavior.

## Automatic bootstrap and ongoing sync

- A newly enrolled device with an empty business database may automatically discover an authorized source and receive a bootstrap snapshot.
- Never bootstrap over a non-empty database.
- Never replace local records with an empty snapshot.
- If more than one possible source exists, pause and present a clear source choice rather than guessing.
- After bootstrap, both devices automatically exchange journal changes and acknowledgements through Drive.
- Offline edits remain in the durable local outbox and retry with backoff when Internet access returns.
- Conflicts and invalid signatures stop the affected stream and remain visible; they are never silently discarded.
- Keep the current local SQLite database authoritative for immediate app use. Google Drive is a relay, not the live database.

## Migration and compatibility

- Add new protocol tables and versioned records using additive SQLite migrations.
- Preserve existing business records, sync journals, device identities, and backup data.
- Do not automatically delete old pairing, LAN, or bootstrap metadata during upgrade.
- Keep the existing protocol available only as a compatibility path until the new protocol is proven on two devices; then retire it in a later reviewed change.
- Never reset a device identity as a workaround for enrollment or receipt errors.

## Delivery phases

1. **Protocol foundation:** account/folder-bound device registry, key agreement, signatures, revocation, replay protection, and unit tests.
2. **Drive transport:** registry discovery, automatic peer state, and resilient control-message delivery.
3. **Automatic bootstrap:** empty-receiver-only snapshot transfer with integrity checks and recovery.
4. **Automatic journal sync:** bidirectional background sync, retry/backoff, acknowledgements, and conflict visibility.
5. **UI simplification:** replace pairing/LAN controls with one Google Drive connection status, enrolled-computer list, and automatic sync status.
6. **Retirement:** remove legacy pairing and LAN UI/runtime only after compatibility, migration, and real-device tests pass.

## Required verification before release

- Unit tests for key agreement, signed registry validation, tampering, replay, revocation, and unauthorized folder/device records.
- Integration tests with two independent databases and a simulated Drive transport.
- Upgrade tests proving existing business data and pending outbox work are preserved.
- Windows packaged-build tests.
- Real Main PC to clean Sandbox bootstrap, then bidirectional changes, offline/reconnect, duplicate delivery, restart recovery, and conflict tests.
- No release until every required check passes.
