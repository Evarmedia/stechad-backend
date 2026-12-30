# Stechad platform and HR

Stechad provides a shared identity and organization foundation for an existing HR product and future business products.

## Language

**Global user**:
A person's single account across the suite, independent of any organization or product access.
_Avoid_: Employee account, tenant user

**Organization**:
A company using the platform, with its own members, configuration and business records.
_Avoid_: Company profile, project-manager company

**Deactivated organization**:
An organization its owners have closed for now. Nothing is deleted; members lose access, and owners can reactivate it, export its data or delete it. It is the owners' choice, unlike a suspension.
_Avoid_: Disabled, paused

**Deleted organization**:
An organization its owners have deleted (stored as status `archived`). It is gone for everyone at once, and its data is purged 30 days later; until then STECHAD support can restore it, as a deactivated organization. The organization row, its billing records, and its payroll wallet and payments outlive the purge, so its address is never reused.
_Avoid_: Archived organization (in the product), removed

**Purge**:
Erasing for good, once its 30 days are over, a deleted organization's data (every row with its `organization_id` except the organization itself, its product activations, billing records, payroll wallet and payments, and lifecycle audit entries, plus its stored files other than profile photos still in use) or a deleted account's own data (profile, CVs, chats, notifications, sign-in records; employer records stay).
_Avoid_: Hard delete, cleanup

**Confirmation code**:
A six-digit code emailed to the person asking for an irreversible action (deleting an organization or an account), valid for 10 minutes and five tries.
_Avoid_: OTP (that is email verification), PIN

**Suspended organization**:
An organization the platform has closed. Its owners can't undo it. Lifting a suspension returns an organization its owners had deactivated to deactivated.
_Avoid_: Deactivated, blocked

**Deleted account**:
A global user who deleted their own account. They are signed out and leave every organization at once, and support can restore the account for 30 days. Then the purge erases what was theirs alone, and the account remains only as "Deleted user" on employer records.
_Avoid_: Deactivated user, suspended user (that is the platform's choice)

**Referral code**:
A global user's own sign-up code (`users.referral_code`), with `users.referred_by` naming who referred them. Kept for a future platform-wide referral program; no HR product rewards referrals.
_Avoid_: HR referral, reward balance

**Membership**:
The relationship between a global user and an organization, including whether that relationship is active, suspended or removed.
_Avoid_: Global account, employee

**Organization administrator**:
A member authorized to manage an organization's settings and memberships. Organization administration does not by itself grant access to sensitive HR records.
_Avoid_: Universal admin

**HR profile**:
A member's employment details, reporting relationships and HR-specific configuration within one organization.
_Avoid_: Global user profile

**HR role**:
An organization's definition of the actions a member may perform within HR.
_Avoid_: Platform role

**HR super admin**:
A member with the highest administrative access within an organization's HR product. Existing Stechad super-admin access has this meaning unless platform authority is separately granted. The HR super admin has no personal attendance or expenses; HR admins clock in and claim expenses like other employees.
_Avoid_: Platform super admin

**Interval check-in**:
The attendance type where each session ends by itself after a set interval, the day's time continues when the person clocks back in, and location is required. The other type is Standard. See [docs/attendance.md](docs/attendance.md).
_Avoid_: Shift, timesheet

**Location trail**:
The places recorded during one Interval check-in day. Kept for 90 days, seen by the person and by people who can open their attendance record.
_Avoid_: Live tracking

**Platform administrator**:
An explicitly authorized operator of the shared platform, with authority separate from organization management and HR roles.
_Avoid_: HR super admin

**Talent**:
A candidate or contractor represented in an organization's HR recruitment and delivery workflows; their vetting and onboarding belong to that organization.
_Avoid_: Global candidate pool

**Talent page**:
An organization's public page, edited by its managers, where people join that organization's talent pool. It is the HR plan feature `hr.talent_page`.

**Talent pool**:
The talent of one organization. Someone who joins from a talent page is pending until the organization approves them, unless its page needs no approval; pending talent have no HR access.
A **sign-up** is approved or declined by the people who manage the talent page. Declined people can't sign up again, but can still be approved later. Talent can leave a pool; their applications stay, and joining again starts over.
A **talent pool invite** is an email with a personal link that lasts 14 days; someone who joins with the invited email skips approval.
_Avoid_: Shared talent pool

**Public job**:
A job marked to show on the talent page and the public job board. Other open jobs are seen only by the organization's approved talent. Publishing needs `hr.recruitment.publish`, which organization owners, admins and HR administrators have.

**HR project**:
A project managed by the existing HR product, including its managers and talent assignments. It is distinct from a future standalone Projects product.

**HR invoice**:
A staff, talent or project invoice handled by the existing HR product. It is distinct from platform subscription billing and future Finance invoices.

**Managed session**:
A revocable sign-in on one browser or device for a global user, independent of organization selection.
_Avoid_: Organization session

**Platform grant**:
An explicit assignment of platform authority to a global user, independent of HR roles or organization ownership.
_Avoid_: HR super-admin upgrade

**Platform assurance**:
Recent verification of a platform operator's additional authentication factor for one managed session.
_Avoid_: HR permission, permanent MFA bypass

**Product activation**:
An organization's enabled use of an available product. Activation alone grants no member access and is distinct from a commercial subscription.
_Avoid_: Member assignment, paid subscription

**Product assignment**:
An explicit grant of one product's access to an organization member through an organization-owned product role.
_Avoid_: Membership, employment profile

**Product role template**:
A versioned product default from which organizations create their own role copies. Publishing a new version does not change existing copies.
_Avoid_: Shared organization role

**Product role instance**:
An organization's own named set of permissions within one product, copied from a template or created locally.
_Avoid_: Global role, universal administrator

**Product plan**:
A versioned commercial offer for one product, defining its price, seat capacity and feature allowances.
_Avoid_: Product role, permission template

**Product subscription**:
An organization's commercial access to one product under a selected plan and billing period.
_Avoid_: Product activation, member assignment

**Product seat**:
Capacity for one active product assignment held by an active organization member.
_Avoid_: Invitation reservation, global user limit

**Feature entitlement**:
A product subscription's allowance to use a feature, separate from a member's authority to perform actions within it.
_Avoid_: HR permission, organization role

**Subscription invoice**:
The organization's request for payment for a product subscription, including its seats and metered usage.
_Avoid_: HR invoice, Finance invoice

**Metered usage**:
Successfully created HR projects or recruitment job postings, successful AI requests, and people paid through Payroll, counted within the organization's product billing period.
_Avoid_: Existing record count, attempted creation

**AI request**:
One user action answered by AI (one question, one CV, one receipt), however many provider calls it took. The unit of an organization's monthly AI cap.
_Avoid_: Token, API call

**AI provider**:
An outside AI service the platform sends requests to (Gemini, Groq, Claude). Platform super admins choose the primary provider and whether to fall back to others.
_Avoid_: Model, vendor

**Payroll**:
One organization's pay for one month, prepared, approved and paid together. It is the HR plan feature `hr.payroll`, behind a platform switch that starts off (see `docs/payroll.md`).
_Avoid_: Pay run, salary batch

**Payslip**:
One person's pay inside a payroll: earnings, deductions, tax and net pay.
_Avoid_: Payment, HR invoice

**Payment**:
One transfer attempt from an organization's payroll wallet, for a payslip or a withdrawal. A payslip has at most one live payment.
_Avoid_: Subscription payment, payslip

**Pay again**:
A preparer's request to repeat payments that failed. It makes new payments, once someone other than the asker approves them.
_Avoid_: Retry (a payment is only ever tried again under its own reference)

**On hold**:
A payroll being paid that isn't getting on, for a reason it names. It goes on by itself. Most reasons stop anything more from being sent; `unconfirmed`, a payment still not confirmed a day after approval, stops nothing.
_Avoid_: Failed, paused

**Payroll wallet**:
An organization's own sub-user wallet at FairsurePay. The organization funds it by bank transfer and its salaries are paid from it.
_Avoid_: STECHAD's main wallet, balance

**Wallet application**:
The company and director details STECHAD reviews before an organization gets a payroll wallet.
_Avoid_: Onboarding form, KYC request

**Payroll fee**:
What an organization owes STECHAD for paying people through Payroll: its plan's price for each payslip paid from the wallet, on its next subscription invoice. FairsurePay's own charge for each transfer is a transfer fee, and comes out of the wallet.
_Avoid_: Commission, transfer fee

**Withdrawal**:
Money sent from the payroll wallet back to the company account STECHAD verified, asked for by one person and approved by another: in Payroll by an approver, or in Organization settings by another owner. Only when there is nobody else may an owner who asked approve it. It is never on hold: one that certainly wasn't sent has failed, and is asked for again.
_Avoid_: Refund, payout

**Payday reminder**:
The notice three days before payday and on the day, to everyone who can prepare payroll, while that month's payroll isn't submitted.
_Avoid_: Payslip notice

**Preparer / approver**:
The person who submits a payroll, and the different person who approves it. An owner may be both only while nobody else in the organization can approve.
_Avoid_: HR admin (that alone gives no access to pay)

**Bank change**:
A person's request to be paid into a different bank account. It waits until someone else with payroll access decides (an owner decides their own only while nobody else can); until then the old account is paid.
_Avoid_: Profile edit
