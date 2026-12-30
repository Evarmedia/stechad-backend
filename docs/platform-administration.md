# Explicit platform administration

Platform grants are global and independent of HR roles, organization ownership and memberships. No identity receives a platform grant on signup, Google sign-in, organization creation or migration. The initial catalog is fixed in `services/platformCatalog.js`:

| Role | Authority |
| --- | --- |
| `platform_super_admin` | Organization/user metadata and status, grants/catalog and platform audits |
| `platform_operator` | Organization/user metadata and status, platform audits; cannot mutate privileged identities |
| `platform_viewer` | Organization/user metadata and platform audits |

Platform grants confer no HR access. Customer HR routes continue to require active organization membership, an HR profile and the applicable tenant HR permission. The internal administration frontend uses the separate `/platform-admin.html` entry; production hostnames remain a deployment configuration choice.

## Configuration and migration

Set `PLATFORM_MFA_ENCRYPTION_KEY` to one cryptographically random 32-byte key, encoded as canonical base64. Generate it with the deployment secret manager or `node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))"` in a trusted operator environment. Store it as a secret, supply the same value to every API instance, and protect its backup separately from database backups. Never commit it, log it, or put it in browser configuration.

Run the existing versioned migration workflow with an explicitly selected database/schema during an approved rollout. `20261122100000-managed-auth-sessions.js` must precede `20261122110000-explicit-platform-authority.js`; the latter adds five global tables and seeds only the three role records. It never grants a user. Follow with `migrate-tenancy --verify` for the same explicit database/schema. The global tables must have no `organization_id` ownership column.

Missing or invalid MFA encryption configuration fails closed with `503 MFA_UNAVAILABLE`. Existing ciphertext is bound to its user ID with AES-256-GCM. Replacing the environment key alone makes current factors unreadable; there is no automatic key-rotation or factor-reset bypass. Preserve the existing key while designing and approving any later rotation/recovery procedure. A restored database needs its matching key and current managed-session state.

## Deliberate initial bootstrap

Choose an existing active global identity whose email is verified. Bootstrap does not create an identity, verify an email, alter an HR role, create a membership or enable organization creation.

```sh
node scripts/bootstrap-platform-super-admin.js \
  --database-url "$TARGET_DATABASE_URL" --schema "$TARGET_SCHEMA" \
  --email operator@example.com --reason 'Approved initial platform operator'
```

This defaults to a read-only dry-run and returns the selected identity and intended role. Review the exact database/schema and identity before the separately authorized application step. Add `--apply` to apply; it creates an explicit grant and a `platform.bootstrap.super_admin_granted` identity audit event atomically. An already active grant is idempotent. Command output never includes credentials or MFA secrets. Real privilege assignment was not performed during implementation; tests use disposable fixture identities and schemas only.

Sign in with password or verified Google authentication, open the internal administration entry, and enroll an authenticator within ten minutes. A session created by legacy refresh exchange cannot authorize first enrollment; sign in again. Before MFA, `/api/platform/me` exposes only the current operator's identity, roles, permissions and MFA state. The MFA provisioning endpoints disclose no organization/user listings.

## MFA and session behavior

Enrollment returns the secret and `otpauth://` URI once for that pending setup, which expires after ten minutes and is bound to the initiating managed session. Keep pending secrets off logs and error trackers. Confirmation validates a six-digit RFC 6238 TOTP (SHA-1, 30 seconds, at most one adjacent timestep) and returns ten high-entropy recovery codes once. Store those codes securely outside the authenticator device. Only hashes persist; consumed codes cannot be reused.

Successful TOTP or recovery verification grants at most fifteen minutes of assurance to that managed session and credential version. Refresh never extends assurance. Other sessions must verify separately. Expired assurance returns `MFA_EXPIRED`; absent assurance returns `MFA_REQUIRED`; unenrolled operators receive `MFA_SETUP_REQUIRED`. These responses do not end the ordinary HR session.

Replay state and five-attempt/15-minute lockout persist per global identity, so concurrent requests and other devices cannot bypass them. A consumed or older TOTP timestep fails even in a different session. Factor replacement requires fresh assurance plus `replace: true` and an audit reason; the old factor and recovery codes remain valid until confirmation, which rechecks assurance. Successful replacement increments the credential version, replaces recovery codes and invalidates older session assurances. TOTP is not phishing-resistant; this implementation does not claim an assurance-level certification.

## Administrative operations

Every `/api/platform` request requires a live active managed session, verified identity and current explicit grant. Every metadata operation also checks fresh MFA and its catalog permission. JWT role claims are ignored. Lists accept `page` (default 1), `limit` (default 25, maximum 100), and applicable `search`/`status` or `user_id`/`action` filters. Pagination is `{page, limit, total, total_pages}`. DTO allowlists exclude HR records, organization settings, credentials, refresh/session hashes, MFA secrets and recovery hashes.

Organization/global-user status changes and grant creation/revocation require a nonempty reason of at most 1,000 characters. Reasons are audit records: avoid putting credentials or personal case details in them. Organization suspension disconnects only that organization's socket memberships; unrelated organization access and global sessions continue. Global identity suspension invalidates its version and revokes every managed session. Reactivation does not restore old sessions. Owners can deactivate their own organization (see `organization-memberships.md`); the platform can still suspend it, and lifting that suspension (`status: "active"`) returns it to `deactivated` rather than active. The organization list accepts `status=deactivated` and returns `deactivated_at`. An organization its owners deleted (`status: "archived"`) refuses other status changes (`409 ORGANIZATION_DELETED`); `status: "deactivated"` restores it, but only before its `purge_after` and while `purged_at` is empty (`409 ORGANIZATION_NOT_RESTORABLE` otherwise). A restore clears the archive fields, returns it to deactivated and emails its owners. The list also returns `archived_at`, `purge_after` and `purged_at`. Deleted accounts are listed with `purge_after` and `purged_at` (filter `status=deleted`; `active` and `suspended` exclude them, and erased placeholders appear only under `status=deleted`). They refuse `is_active` changes (`409 ACCOUNT_DELETED`); `{ "restore": true, "reason" }` restores one before its purge (`409 ACCOUNT_NOT_RESTORABLE` otherwise), reactivating the memberships it left where possible, and returns `organizations_restored` and `organizations_not_restored`. The person is emailed.

Only grant-managing super admins can mutate identities that have platform grants. Self-lockout is rejected. Grant revocation and privileged global-account changes share a database transaction lock and preserve an active verified platform super admin once bootstrapped. Platform audit reads select `platform.*` events and explicitly allowlisted changes. Audit entries contain no submitted verification code, factor secret or raw recovery code.

## Public holidays

STECHAD keeps one list of Nigerian public holidays (`public_holidays`) and copies it into every organization's own holidays. `platform.holidays.read` shows it; `platform.holidays.manage` (super admin only) changes it, with fresh MFA. Every change is audited (`platform.holidays.added`, `.updated`, `.removed`).

- **Filling:** at start-up and once a day, from today to the end of next year. A new organization is filled when it is created. A date the organization already has a holiday for everyone on is skipped, and a copy it deleted does not come back. Filling notifies nobody.
- **Dates:** real dates only. When the government declares a Monday for a holiday on a weekend, add that Monday by hand. Eid-el-Fitr, Eid-el-Kabir and Eid-ul-Maulud are estimates from the Islamic calendar and stay `expected: true` until someone confirms them here.
- **Correcting a day** (`PATCH` or `DELETE /api/platform/holidays/:holidayId`) changes every copy an organization has not edited or deleted, and works out the arrival marks of those days again. When the change is within the next 7 days, each active person gets one notification.
- **An organization with its own holiday for everyone on the date** gets no copy, also when the day is moved later. Its admin adds the day by hand. A holiday that is Optional, Regional or limited to a region doesn't count: the organization gets the copy beside it.

## Payroll

`platform.payroll.read` shows the payroll switch, wallet applications and wallets; `platform.payroll.manage` changes them. Changes need fresh MFA and a reason (see `payroll.md`, "API").

- **The switch** (`PUT /api/platform/payroll`) is off until everything under "Before launch" in `payroll.md` is done. While it is off, Payroll and its price are also left out of the public plan list.
- **The price** is set per plan version: `features['hr.payroll'].unit_amount_minor` for each person paid, and `included_units` for how many come free each month. Payroll can't have a `hard_limit`, and HR Free can't include it. A plan version without a price charges nothing for payroll.
- **Money left after a deletion:** when money arrives in the wallet of an organization whose data was erased, everyone with `platform.payroll.manage` is emailed once. Return the money from the FairsurePay dashboard. The wallet closes by itself within an hour of being empty.
- **Money that arrives in a closed wallet** isn't lost. A closed wallet is `TERMINATED` at FairsurePay: it refuses payouts but still accepts deposits, and nothing here watches it any more. In the FairsurePay dashboard, set it `ACTIVE` again, return the money, then set it `TERMINATED` again (tested in the sandbox on 2026-12-26).
- **A withdrawal that stays `sending`** blocks the organization's other withdrawals and payrolls, because it may have gone out. Everyone with `platform.payroll.manage` is emailed its reference. When its wallet is frozen or the organization suspended, lift that first. Otherwise have FairsurePay say what became of that reference: it settles by itself once their record of it is right. Nothing here can end it by hand.
- **The company account of an organization** is where withdrawals go, and nowhere else. Only STECHAD changes it (`PUT /api/platform/payroll/wallets/:organizationId/withdrawal-account`), with a reason. Before that, check that the new account belongs to the company: `name_differs` means the bank's name for it isn't the legal name. It can't change while a withdrawal waits or is being sent.

Implementation checks use actual HTTP, PostgreSQL, Socket.IO and the bootstrap CLI through `PLATFORM_TEST_DATABASE_URL`; versioned migration CLI and tenancy verification are covered by the application-readiness rehearsal. All database checks require disposable schemas and fake external transports only.
