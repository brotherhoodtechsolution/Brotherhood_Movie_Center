# Account-scoped initial snapshot and receiver protocol

Status: implementation decision for `feature/internet-only-automatic-sync`

## Goal

A computer that signs into the same Google account and discovers the existing
Brotherhood Movie Center workspace should restore the latest complete business
state automatically, then consume the workspace journal. No peer pairing,
QR exchange, device fingerprint approval, or source/receiver selection is part
of this flow.

## Existing implementation constraints

- `createSyncBootstrapSnapshot` already produces a consistent snapshot of the
  business profile, business days, transactions, expenses, payment events,
  tombstones, and the source device's last committed sequence.
- `importSyncBootstrapSnapshot` is deliberately strict about an empty
  receiver, but its current finalization path requires an active paired peer,
  a signing credential, and a pending peer-delivery row. It must not be called
  unchanged by the account-only workflow.
- The existing encrypted bootstrap package requires a key handoff through the
  old pairing secret. Reusing that envelope would silently reintroduce pairing.
- The cloud journal is incremental. It cannot reconstruct records that existed
  before journal triggers were installed, so journal-only restore is unsafe.
- SHA-256 detects accidental corruption but does not authenticate a publisher.
  Google-account authorization is the trust boundary for this product mode.

## Snapshot object protocol

1. The first connected computer creates a complete snapshot from one SQLite
   read transaction. It includes `snapshotId`, `sourceDeviceId`,
   `sourceLastSequence`, creation time, every supported entity, tombstones,
   and a canonical content digest.
2. The snapshot is uploaded to the workspace's hidden Drive `appDataFolder`
   using a resumable upload. The object metadata binds product ID, workspace
   ID, protocol version, snapshot ID, source device ID, source sequence,
   content digest, and object type. The metadata is not treated as proof of
   authenticity independently of the authenticated Google account.
3. A workspace manifest points to exactly one current complete snapshot and
   records its baseline sequence. Updating the pointer is a separate,
   compare-and-verify step; concurrent or duplicate candidates stop automatic
   sync instead of selecting one arbitrarily.
4. A receiver lists and downloads the manifest-selected snapshot, validates
   metadata, bounds, digest, protocol, and every snapshot entity before
   attempting a database transaction.
5. The snapshot importer is a distinct account-workspace entry point. It may
   bypass peer approval only after the caller has verified the active account
   token and the exact stored workspace ID. It must retain all empty receiver
   checks and must never overwrite a non-empty database.
6. The importer registers the source device and initializes its per-origin
   receive cursor to `sourceLastSequence` in the same transaction as the
   imported data. It must not create local outbox events while inserting the
   snapshot. It records an auditable import manifest with snapshot digest,
   workspace ID, source ID, and counts.
7. Only after the snapshot transaction commits does the receiver fetch journal
   entries strictly after that source's baseline. Each origin has an
   independent sequence cursor; records are applied in sequence, with gaps,
   duplicate sequence identities, digest mismatches, and unsupported records
   causing a safe pause.
8. A non-empty receiver with a different local history is never reset or
   silently merged. Automatic sync pauses and reports that existing data needs
   a separately designed conflict-safe merge/recovery path.

## Encryption and account trust

The account-only design must not use the old recipient-bound pairing key
envelope. The initial implementation can rely on Google's authenticated
private appDataFolder plus TLS for access control and transport, but the UI
must explain that anyone controlling the connected Google account can access
the workspace. Recommend two-step verification. Do not claim that a Drive
metadata digest is a signature or end-to-end encryption.

If client-side encryption is added later, key recovery must be designed for
new devices under the same account; a key stored only in one computer's OS
secure storage is not recoverable by another computer. Do not place an
unencrypted encryption key beside ciphertext and describe that as
end-to-end encryption.

## Rollout gates

- Do not remove legacy pairing/bootstrap migrations or stored records.
- Do not connect the account-only outbox to the scheduler until the receiver,
  snapshot pointer, per-origin cursor, retries, and conflict handling are
  implemented and tested.
- Test first restore on a genuinely empty database, then incremental catch-up,
  then two-way edits, offline retry, duplicate delivery, missing sequence,
  interrupted snapshot upload/download, and reconnect after token expiry.
- Test an existing non-empty receiver and verify byte-for-byte that its
  business tables remain unchanged when restore is refused.
- Keep the existing release data isolation rule: no development/test database
  may enter the installer.
