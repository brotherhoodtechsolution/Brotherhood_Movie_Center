# Google-account workspace administrator recovery

Status: approved implementation direction for `feature/internet-only-automatic-sync`

## Decision

Use the Google account as the identity that recognizes and authorizes access to one
Brotherhood Movie Center cloud workspace. Keep Brotherhood username/password
authentication as the local application sign-in.

Do not copy the `users` table, password hashes, login-attempt state, sessions,
or audit credentials into cloud checkpoints. The current business checkpoint
intentionally contains business profile, business days, transactions, expenses,
payments, tombstones, and synchronization baselines; administrator credentials
remain device-local.

## First installation and first workspace

1. The user creates a local administrator so the first installation is protected
   before Google authorization.
2. The administrator connects a Google account using the existing OAuth flow.
3. If that account has no Brotherhood workspace, the initialized source computer
   claims the workspace owner identity using the authenticated Google subject
   and the current administrator username. Publish and verify this owner record
   before marking account setup ready.
4. The first computer keeps its existing local username and password. It does
   not need to re-create its local administrator.

The owner identity record belongs in the private Drive `appDataFolder`, is
bound to the workspace ID and product/protocol identity, and is immutable during
ordinary sync. Use Google's stable OpenID Connect `sub` as the account key;
email is mutable and must not be the authorization key. A verified email may be
shown as descriptive UI only if the app explicitly requests and validates it.

## New computer and restore

1. The new installation creates a temporary local setup administrator.
2. The user authorizes Google. The app discovers the existing workspace and
   verifies that the current Google subject matches the workspace owner record.
3. The app validates and restores the complete business checkpoint using the
   existing empty-receiver protections. It must never replace a non-empty local
   database.
4. After the business restore commits, the app enters administrator recovery.
   It presents the original workspace administrator username and asks the user
   to set a new local password on this computer.
5. Only after the new local administrator is committed does the app retire the
   temporary setup account, record an audit event, and restart into the normal
   Brotherhood login screen.
6. The new computer uses the original administrator username and the password
   chosen locally during recovery. The original computer's password is not
   transmitted or recovered from Drive.

The temporary administrator must not be allowed to silently become the
workspace owner or overwrite an existing owner identity. If owner metadata is
missing, malformed, duplicated, or bound to a different Google subject or
workspace, pause setup and preserve local and cloud data. Do not create a new
workspace as a fallback when a saved or discovered workspace is ambiguous.

## Ownership and recovery safeguards

- The stable Google subject is the cloud-workspace identity. A different Google
  account must not be accepted merely because it knows the workspace ID.
- The Google account is a trust boundary: anyone who controls it can access the
  workspace. Recommend Google two-step verification.
- A workspace owner record is not an application session and does not bypass
  the local Brotherhood password.
- Never upload plaintext passwords, password hashes, session tokens, or the
  local `users` table to Drive.
- Owner transfer is a separate, explicit, audited recovery operation. Ordinary
  reconnect, device registration, and sync must never change the owner.
- A new device must not claim ownership of an already initialized workspace
  simply because its local setup administrator is an admin on that device.
  Only the established workspace initialization path may create the first
  owner record; later devices must verify it.
- If recovery fails at any point, keep the local setup account and restored
  business data intact, show a recoverable error, and do not restart or delete
  local data automatically.
- Do not expose Google subject values, OAuth tokens, workspace IDs, or customer
  data in diagnostic UI or logs.

## Required implementation and test gates

- Add a versioned, bounded, strictly validated owner-record protocol and
  transport in Drive `appDataFolder`.
- Bind the owner record to the exact workspace ID and product ID. Detect
  duplicate or conflicting owner records; never select one arbitrarily.
- Add a durable local first-run/recovery state machine so interrupted setup
  resumes safely after app restart.
- Keep local setup-admin privileges limited to setup until recovery is complete.
- Ensure source-device existing credentials remain unchanged.
- Test first workspace owner publication, same-account recognition, different
  Google account rejection, changed email with stable subject, duplicate and
  conflicting owner records, interrupted restore, interrupted password setup,
  temporary-admin retirement, and app restart.
- Test that a non-empty receiver is unchanged when restore or owner verification
  is refused.
- Run lint, unit tests, typecheck, production build, and Windows packaging in CI.
  Do not ask the user to test until all implementation gates pass.
