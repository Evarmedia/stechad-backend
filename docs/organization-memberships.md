# Organization memberships and sessions

Global identity and credentials remain on User. `/api/auth/me` and successful password login return `data.user`, `data.organizations` and `data.active_organization_id`. Send `X-Organization-ID` when selecting HR access. A single active organization can be inferred; multiple organizations require selection for protected HR requests (`409 ORGANIZATION_REQUIRED`). A suspended or removed membership returns `403 MEMBERSHIP_UNAVAILABLE` for HR while global authentication, password changes and access to other organizations remain available.

Organization management uses active membership roles: owner, admin and member. Owners/admins can manage settings and members without an HR profile. Only owners can assign organization owners or alter an owner's membership. HR permissions do not grant organization management roles. Every membership lifecycle write locks the organization before checking its active owners, preventing concurrent removal or demotion of the final owner. Lifecycle changes are audited with their organization and revoke only that organization's sockets after commit.

Organization creation is enabled by default; set `ENABLE_ORGANIZATION_CREATION=false` to turn it off. With product access enforced, the creator receives only an owner membership: HR access requires explicit activation and assignment. Pre-cutover fixtures still provision a basic staff HR role/profile. Ownership never supplies wildcard HR grants. No new HR super-admin role is automatically created; existing migrated Stechad HR super-admin grants remain intact. Further HR role assignment uses explicit organization-scoped HR administration/invitations.

| Method | Endpoint | Body / response |
| --- | --- | --- |
| GET | `/api/organizations` | `data.organizations` lists active memberships and organization metadata |
| POST | `/api/organizations` | `{name,slug}`; returns `data.organization` and `data.membership` |
| GET/PATCH | `/api/organizations/:organizationId` | PATCH accepts `{name?,settings?}`; returns `data.organization` |
| GET | `/api/organizations/:organizationId/members` | Organization administrators receive `data.members` |
| PATCH | `/api/organizations/:organizationId/members/:membershipId` | `{membership_role?,status?}`; returns `data.membership` |
| DELETE | `/api/organizations/:organizationId/members/:membershipId` | Marks only the organization membership removed |
| POST | `/api/organizations/:organizationId/leave` | Leaves own membership, preserving the final owner |
| POST | `/api/organizations/:organizationId/invitations` | `{email,role_id,membership_role?,first_name?,last_name?,department_id?,job_title?}`; returns safe `data.invitation` |
| GET/PATCH | `/api/organizations/:organizationId/join-code` | Owners/admins; PATCH `{enabled}`; returns `{enabled,join_code,rotated_at}` (code shown only while enabled) |
| POST | `/api/organizations/:organizationId/join-code/rotate` | Owners/admins; issues a new code and invalidates the previous one |
| GET | `/api/organizations/:organizationId/join-requests?status=pending` | Owners/admins; `data.requests` with requester email and name |
| POST | `/api/organizations/:organizationId/join-requests/:requestId/approve` or `/reject` | Owners/admins; approval grants a `member` membership only |
| GET/POST | `/api/organizations/join-requests` | Own requests; POST `{code}` creates (201) or returns the existing pending request (200); 20 attempts per 15 minutes per identity |
| DELETE | `/api/organizations/join-requests/:requestId` | Cancels the caller's own pending request |
| POST | `/api/auth/accept-invite/:token` | Existing accounts supply Bearer authentication; new accounts supply `{new_password,confirm_password,first_name?,last_name?}` |

Invitation emails hold a random single-use bearer; only its SHA-256 digest is stored for new invitations. Existing raw-token invitations remain redeemable until expiration, and a stored digest cannot itself act as a bearer. The service locks the organization and invitation before redemption. Existing invitees must authenticate an active verified global identity whose normalized email matches the invitation; their password and other organizations' profiles remain untouched. New identities verify email through possession of the emailed token and set a validated password. Password login does not itself mark an email verified. Invitations expire after one hour, reject replay, and accept only explicit HR roles belonging to the addressed organization; new super-admin invitations are rejected.

Run the additive `20261121120000-organization-invitations.js` migration through `npm run db:migrate` before using the routes. Run all versioned migrations before the tenancy CLI. Production HR enforcement is composed by server startup after a verified tenancy checkpoint; the authentication middleware permits only test/pre-cutover compatibility for identities with no membership, no selected organization and `TENANCY_ENFORCED` disabled.

Verification uses disposable PostgreSQL schemas: set `MEMBERSHIP_TEST_DATABASE_URL` for the organization HTTP suite and versioned migration CLI suite; set `AUTH_TEST_DATABASE_URL` for existing email/password regression tests. SMTP is captured only at the external mail boundary. These tests cover selected/global sessions, role separation, membership suspension, management without HR, concurrent final-owner departures, invitation identity binding, unchanged existing passwords, concurrent single use, expiration, stored-digest rejection, legacy bearer compatibility, creation gating and Stechad signup provisioning. Live Google OAuth provider delivery requires configured external credentials; Google identities must supply Google's verified-email assertion before provisioning.

## Deactivating and reactivating

Any owner can deactivate an organization from the danger zone: `POST /api/organizations/:id/deactivate` with `{ "confirmation": "deactivate <slug>" }` (case and spacing forgiven; otherwise `400 CONFIRMATION_MISMATCH`).

**While deactivated (`status: "deactivated"`, `deactivated_at` set):**
- **Members:** the organization drops out of their `/api/auth/me` organizations, and requests return `403 MEMBERSHIP_UNAVAILABLE`. Their live connections end.
- **Owners:** they still see it, with `status: "deactivated"`, no HR features and no role. They can use only `GET /api/organizations/:id`, the data export and `POST …/reactivate`. Settings changes return 403.
- **Public entry points:** the talent page, public jobs, invitations and join codes behave as for any organization that isn't active (404 or invalid).
- **Billing:** auto-renewal is turned off, stored card authorizations are deleted, and a checkout that settles afterwards saves no card. Renewals don't run. Nothing is refunded.
- **Notice:** every member except the acting owner and talent-pool-only members is emailed. It is audited as `organization.deactivated`.

**With Payroll:** deactivating and deleting are refused while a payroll payment is unfinished (`409 PAYROLL_PAYMENTS_UNFINISHED`), while the payroll wallet holds more than ₦100 (`409 PAYROLL_WALLET_NOT_EMPTY`), or when FairsurePay can't be asked (`502 PAYROLL_PROVIDER_UNAVAILABLE`). It is checked after the typed confirmation and before the emailed code is used up.

**Reactivating** (`POST …/reactivate`, owners only, `409` unless deactivated) returns `plan`:
- `continues`: the paid period was still running.
- `moved_to_free`: the period had ended and everyone using HR fits HR Free.
- `payment_required`: the period had ended and the team doesn't fit. The subscription gets `grace_waived`, so HR stays closed until an owner pays the renewal invoice. Paying clears it.

Members are emailed, and it is audited as `organization.reactivated`.

**A platform suspension wins:** owners get `409 ORGANIZATION_SUSPENDED`, and the organization leaves their list. Lifting the suspension returns it to `deactivated`.

## Deleting an organization

Only a deactivated organization can be deleted (`409 ORGANIZATION_NOT_DEACTIVATED` otherwise), by any of its owners, in two steps:

1. `POST /api/organizations/:id/deletion-code` with `{ "confirmation": "delete <slug>" }` emails the owner a six-digit confirmation code and returns `{ expires_at, email }`. A new code can be requested after 60 seconds (`429 CONFIRMATION_CODE_RECENT` with `retry_at`); it replaces the old one. `502 EMAIL_UNAVAILABLE` if the email could not be sent.
2. `POST /api/organizations/:id/delete` with `{ "confirmation", "code" }`. The phrase is checked before the code, so a typo costs no attempt. A wrong code returns `400 CONFIRMATION_CODE_INVALID`; after five wrong tries or 10 minutes the code is spent.

Codes are stored only as an HMAC (`CONFIRMATION_CODE_SECRET`, falling back to `JWT_SECRET`), in `confirmation_codes`, and belong to the owner they were sent to.

**Once deleted** (`status: "archived"`, `archived_at`, `archived_by_user_id`, `purge_after` = 30 days later): it leaves every list, owners included, and every route refuses it. Everyone, talent-pool members included, is disconnected and emailed with the purge date, except the owner who deleted it. It is audited as `organization.deleted`. The slug and join code stay taken.

**Purge:** an hourly job (`services/organizationPurge.js`) erases each organization whose `purge_after` has passed.
- **Deleted:** every row in a base table carrying its `organization_id`, in foreign-key order. Tables that point at each other, like chats and messages, go in one statement.
- **Kept:**
  - the organization row, with `purged_at` set and its slug and join code (disabled) still reserved;
  - `organization_products`;
  - the billing tables, payment methods included;
  - its payroll wallet, without who froze it and why, because money may still be in it at FairsurePay, and the payments made from it (see `payroll.md`);
  - the audit entries of its lifecycle (deactivated, reactivated, deletion code sent, deleted), with only the actor's name.
- **Payroll wallet:** after the erasing, the hourly job closes the wallet at FairsurePay and marks it `closed` (`organization.payroll_wallet_closed`), retrying every hour until FairsurePay answers. If money arrived since the deletion the wallet stays open and STECHAD's payroll operators are emailed once.
- **Files:** it removes the stored files it knows about, then anything else in its `organizations/<id>/` folder. Profile photos that accounts still use are kept.
- **Checks:** columns it reads files from are checked first, so a missing one never aborts the purge.
- **Record:** the purge is recorded as `organization.purged` in the identity audit log. Users keep their accounts.
- **Before the purge:** an export requested before the deletion is not built (`failure_code: ORGANIZATION_DELETED`), and talent-pool actions on it return 404.

**Restore:** until the purge, STECHAD support can restore it from the platform console (see `platform-administration.md`). It comes back deactivated, and its owners are emailed.

## Deleting an account

Anyone can delete their own account from My settings, in two steps like deleting an organization:

1. `GET /api/account/deletion` returns `{ phrase, purge_days, leaving, blocking, platform_staff }`: the organizations they would leave, and the ones where they are the only active owner.
2. `POST /api/account/deletion-code` with `{ "confirmation": "delete my account" }` emails a confirmation code (purpose `account_deletion`, same rules as above). It is refused with `409 ACCOUNT_LAST_OWNER` (with `organizations`) while they are the only owner of any organization that isn't deleted, and with `409 PLATFORM_ROLE_ACTIVE` while they hold a platform role.
3. `POST /api/account/delete` with `{ confirmation, code }`.

**Once deleted** (`is_active` false and `purge_after` = 30 days later; `users.deleted_at` stays the legacy HR soft delete, which would hide employer records): every session ends and sockets disconnect. Every active or suspended membership becomes `removed`, pending or approved talent pools become `left`, and pending join requests are cancelled. The person is emailed, and it is audited as `account.deleted` in the identity audit log, with what they left. Signing in with the right password returns `403 ACCOUNT_DELETED` with the date to contact support by; a wrong password still returns the usual 401. The email stays taken until the purge.

**Purge** (`services/accountPurge.js`, hourly): it erases what was theirs alone.
- **Cleared on the user row:** name (it becomes "Deleted user"), password, phone, avatar, links and location. The email becomes `deleted-<id>@deleted.invalid`, so the address can sign up again.
- **Removed:** the CV and personal fields on their talent profiles, their name on applications (now "Deleted user"), their chat messages (left as deleted placeholders, attachments removed), notifications, chat states, personal exports and sign-in records, and from Payroll their tax ID, pension PIN and bank accounts. Stored files are removed too.
- **Kept:** employer records (attendance, leave, expenses, applications, memberships, HR profiles, payslips and payroll payments).
- **Audit:** `account.purged`.

**Restore:** until the purge, support can restore it from the platform console. The memberships and talent pools it left come back too, unless the organization was deleted or has no seat for them.

## Business sign-up

`POST /api/auth/signup` with `role: "account"` creates a global identity only: no organization, product, HR or talent membership. The person verifies their email (`/auth/send-otp`, `/auth/verify-email`), then creates an organization or submits a join code. Organization creation requires a verified email (`403 EMAIL_VERIFICATION_REQUIRED`). Google sign-in started with `return_to=/google-auth/account` (sign-in, business sign-up and talent pages) or `/platform-admin.html` follows the same rule; only `/google-auth`, the talent sign-up, enrolls new identities in the talent pool. `role: "talent"` sign-up is unchanged.

## Join codes

A join code is a shareable, rotatable 10-character code (shown as `XXXXX-XXXXX`, Crockford base32). It is disabled until an owner or admin enables it. A verified global user who submits it creates a pending join request; the requester learns only the organization name. Approval creates or restores a `member` membership and never assigns product access, HR profiles or seats. Suspended members must be restored by an administrator; active members receive `409 ALREADY_MEMBER`. Unknown, disabled, rotated-out and suspended-organization codes all return `404 JOIN_CODE_INVALID`. Audit entries record enabling, rotation, requests and decisions, never the code itself.

Apply `20261211120000-organization-join-requests.js` with the post-tenancy versioned migrations (after the tenancy CLI, like the product and billing migrations). Startup readiness reports the missing storage before serving requests.
