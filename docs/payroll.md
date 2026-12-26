# HR Payroll

The contract for payroll in both repositories. Decided with the owner on 2026-12-25 (rounds Q1-Q37). Change this file in the same PR as any behaviour it describes.

Organizations pay their staff from a wallet at FairsurePay. STECHAD is the Fairsure merchant; each organization has its own sub-user wallet, which it funds by bank transfer. Payroll is the HR plan feature `hr.payroll`, behind a platform master switch that starts **off**.

## Words

- **Payroll**: one organization's pay for one month (`YYYY-MM`).
- **Payslip**: one person's pay inside a payroll. **Payment**: one transfer attempt for a payslip, or a withdrawal.
- **Wallet application**: the company and director details STECHAD reviews before a wallet exists.
- **Preparer / approver**: the person who submits a payroll / the different person who approves it.

## Money rules (never break these)

1. Amounts are integer kobo in `*_minor` columns and in every API field ending `_minor`. Convert to naira only in the Fairsure adapter and in display.
2. **Never call `/api/v1/payouts/bulk`.** Tested 2026-12-25: it ignores `walletId`, `sourceWalletId` and `externalUserRef` and debits STECHAD's own main wallet. Salaries and withdrawals use `/api/v1/payouts/single` **with `externalUserRef`**, one call per payment. The adapter refuses a payout without `externalUserRef`.
3. One live payment per payslip, enforced by the database: a unique index on `payroll_payments (payslip_id) WHERE status <> 'failed'`.
4. A payment row is committed as `sending` **before** its HTTP call. A timeout, network error or 5xx is *unknown*, not failed: look the payment up by reference, and if Fairsure has no record, send again with the **same** reference (Fairsure answers 409 to a repeat). Only a failure confirmed by Fairsure becomes `failed`, and only then may a new payment (new reference) be made.
5. Webhooks are hints. Check the `X-Paysure-Signature` header (HMAC-SHA512 of the raw body with `FAIRSURE_PRIVATE_KEY`, as `services/billing/providers.js` does), and still ask Fairsure for the real status before changing anything.
6. Production talks only to `https://wallet.fairsurepay.com`; every other environment only to `https://staging-wallet.fairsurepay.com`. No setting can change this (loopback URLs are allowed under `NODE_ENV=test`, like `services/billing/providers.js`). Wallet keys carry no test/live marker, so the host is the guard. The shared docs key `fairsurepaymentlimited2026` is refused in production.
7. BVN and NIN: encrypted with `encrypt()` from `services/billing/providers.js`, erased once the wallet exists, last four digits kept. Fairsure's sub-user lookup returns them in full: never log, store or forward that response. Never put salaries, account numbers, BVN or NIN in logs, audit `changes` or emails.

## Fairsure facts (sandbox, 2026-12-25; docs v2.1.0 are wrong in places)

- Header `X-Api-Key` (`FAIRSURE_WALLET_API_KEY`). Set a 10 s connect-attempt timeout: Node's 250 ms default fails on slow links.
- `POST /api/v1/wallet/sub-users`: firstName, lastName, emailAddress, phoneNumber (11 digits), bvn, nin, dob `DD-MMM-YYYY`, externalUserRef, businessName, customerType `CORPORATE` (undocumented, accepted). 201 returns walletId, accountNumber, bankName, kycTier, isSpendRestricted, restrictionReason. Same ref again: 409 with the wallet ID in the message; then read it with `GET /api/v1/wallet/sub-users/{ref}`.
- `GET /api/v1/wallet/balance?externalUserRef=` returns `data.balance` (naira). `GET /api/v1/wallet/transactions?externalUserRef=&page=&size=` (`page` from 0, `size` up to 100) returns `data.totalCount` and `data.transactions`, newest first: `transactionId`, `type` FUNDING | PAYOUT, `status` SUCCESS | PENDING | FAILED, `amount`, `fee`, `balanceBefore`, `balanceAfter`, `reference`, `narration`, `createdAt`. What a deposit was charged is only visible as `amount − (balanceAfter − balanceBefore)`.
- Times carry no zone (`2026-12-25T09:56:31.254748`) and are Lagos time.
- `POST /api/v1/payouts/single`: recipientAccountNumber, recipientBankCode, amount (naira), merchantReference, narration, externalUserRef. 201 returns status, fee, transactionId. Statuses: SUCCESS, PENDING, PENDING_APPROVAL, FAILED. `GET /api/v1/payouts/{merchantReference}`: 404 when unknown. Records carry `walletType` (`MERCHANT_SUB_USER`, or `MERCHANT_MAIN` for STECHAD's own wallet) and `externalUserRef`.
- A repeated reference answers 409 `Transaction with reference '…' already processed.` before the amount limit, the balance, the wallet and its state are looked at, also when it comes from another wallet or twice at the same instant (tested 2026-12-26). Only the request's format is checked before it.
- What a refused payout says, word for word (tested 2026-12-26). Any other words are a hold:
  - 400 `Validation failed: recipientAccountNumber recipientAccountNumber must be 10 digits`
  - 400 `Validation failed: recipientBankCode recipientBankCode is required`
  - 400 `Sub-user '…' is SUSPENDED. Outgoing payouts are suspended.`, or `is TERMINATED.` for a closed wallet
  - 403 `Wallet is spend-restricted: Balance of ₦399650.00 exceeds TIER_1 limit of ₦300000.00. Upgrade KYC to unlock spend.`
  - 404 `Sub-user wallet not found for externalUserRef '…' under merchant '…'` (we treat it as a hold)
  - 422 `Single payout amount 1000001 exceeds maximum permitted limit of 1000000.00`
  - 422 `Insufficient balance in wallet <id>. Available: 1980.00, Required: 50025.00 (Transfer: 50000 + Fee: 25.00)`
- It accepts an account number of ten letters and a bank code nobody has, so our own checks when an account is saved are what stops them.
- The restriction shows nowhere until a payment is refused: reading a wallet or its balance returns neither `kycTier` nor `isSpendRestricted`, only `status` (tested 2026-12-26). So we compare the balance with `FAIRSURE_WALLET_LIMIT_NAIRA`. The sandbox accepts a 3-digit BVN, so our own checks are the only ones we know of.
- Errors: 400 validation or suspended wallet; 403 `spend-restricted` when a TIER_1 wallet holds over ₦300,000; 422 insufficient balance, or a single amount above ₦1,000,000.
- `PATCH /api/v1/wallet/sub-users/{ref}/status` `{ status, reason }`, status ACTIVE | SUSPENDED | TERMINATED. Its answer also holds the director's details: drop it. Deposits still arrive in a SUSPENDED wallet. TERMINATED is accepted with money inside, so check the balance first. Setting it twice succeeds. A TERMINATED wallet refuses payouts but still accepts deposits, and can be set ACTIVE again (tested 2026-12-26).
- `GET /api/v1/banks` (35 in sandbox), `POST /api/v1/payouts/name-enquiry` (sandbox accepts anything and answers "SANDBOX TEST RECIPIENT").
- Expected fees per payout: up to ₦20,000 ₦10; above that to below ₦50,000 ₦25; ₦50,000 and above ₦50. Sandbox charges ₦25 always. Record the `fee` Fairsure returns. Deposits lose about 1%, at most ₦350, not shown in their `fee` field.

## Access

- Permissions `hr.payroll.prepare` and `hr.payroll.approve` in `services/hrProductPermissions.js`. `hr.super_admin` implies both (saved roles in existing organizations don't have the new keys, so check through one helper in `services/payroll/access.js`). Other admins see nothing about pay. Either permission reads pay and decides bank changes; saving salaries and settings needs `prepare`. A role holding either key is a protected HR role, so inside HR only people who manage protected HR accounts can hand it out. Workspace owners and admins can give anyone, themselves included, any HR role on the Products page (docs/product-access-cutover.md), and that covers payroll; each change is audited.
- Everyone with a staff-side HR profile (every HR role except talent) can be paid and sees only their own bank details and payslips.
- Someone whose membership is no longer active (suspended or removed, in the organization or in HR, or their HR access was revoked) stays payable while they have saved pay details and their last day of pay (`pay_until`) is not set or is on or after the first day of last month. So their last month can be paid whether HR sets the last day before or after removing them. A payroll includes them up to the month of `pay_until`; without a last day they are in every draft with a problem that blocks submitting. HR can turn `included` off instead: they are in no payroll, and stay on the People page, so that can be undone, until the month after next. A bank change they asked for before leaving can still be decided. Deleted accounts and talent are never payable. They have no access to the organization, so `me/*` is closed to them; HR can open their payslips. A payroll already submitted never changes when someone leaves.
- Plans: `hr.payroll` is a later feature, on for every plan except Free. Trials can set up and preview but get no wallet.
- Master switch: table `payroll_settings` (one row, like `ai_settings`), permission `platform.payroll.manage`, reason and MFA required. Off hides Payroll and stops new applications, wallets, payrolls and approvals. Payments already sent finish; organizations with a wallet can still see it and withdraw, and staff can still see payslips and their own bank details (not change them).
- Error codes: `PAYROLL_OFF` (403), `PAYROLL_FORBIDDEN` (403), `FEATURE_NOT_ENTITLED` (403, existing). They are checked in this order: permission, switch, plan. Another organization's IDs answer 404.

## Tables

All carry `organization_id` and composite same-organization keys where they point at a member, and are listed in `PLATFORM_TENANT_TABLES`. `payroll_settings` goes in `GLOBAL_SECURITY_TABLES`. Queries name the organization explicitly.

| Table | Slice | Holds |
| --- | --- | --- |
| `payroll_settings` | 1 | `settings_key='platform'`, `enabled` (default false), who changed it |
| `payroll_organization_settings` | 1 | split in basis points (basic 5000, housing 2000, transport 2000, other 1000; must total 10000), `pension_enabled` (true), `payday` 1-31 (28), `revision` |
| `payroll_people` | 1 | per member: `gross_minor`, `included`, `paid_outside`, `annual_rent_minor`, `nhf_enabled`, `tax_state`, `tax_id`, `pension_provider`, `pension_pin`, `recurring_items` jsonb `[{id, kind: allowance|deduction, label, amount_minor, taxable}]`, `pay_from`, `pay_until`, `revision` |
| `payroll_bank_accounts` | 1 | `user_id`, bank code and name, account number and name, `status` pending / active / replaced / rejected, who asked, who decided and why. One active and one pending per person (partial unique indexes) |
| `payroll_runs` | 2 | `period`, `status`, who created it, preparer and when submitted, who returned it, when and why, approver and when, `totals`, the hold (`hold_code`, `hold_reason`, `held_at`, and `holds_told`, the ones people heard about), the waiting Pay again (who asked, when, which payslips), `revision`. One non-cancelled run per organization and period (partial unique index); a run past `draft` always has a preparer |
| `payroll_payslips` | 2 | one per run and person, copied so later changes never reach it: `person` (name, job title, state, tax ID, pension provider and PIN, salary, rent, recurring items, dates), `settings` (split, pension on or off), `bank` (code, name, full account number, account name, or null), `calculation` (days, earnings, deductions, tax working with the rates' date), the totals as `*_minor` columns, and the preparer's edits `one_off_items`, `days_override`, `paid_outside`. `paid_at` is set by slice 4 when Fairsure confirms the transfer, `told_at` when the person is told their payslip is ready, `fee_due_at` and `fee_entries` (slice 5) follow the payroll fee. `revision` |
| `payroll_applications` | 3 | company, director, documents, encrypted identity, withdrawal account, consent, status, review |
| `payroll_wallets` | 3 | one per organization: `external_ref` (ours, made from the organization ID so an organization can never get two), Fairsure's wallet ID, account number, bank, tier, restriction, `status` creating / active / frozen / closed, who froze it, when and why, whether Fairsure confirmed the freeze, `revision`. Outlives a purge, without who froze it and why: money may still be in it |
| `payroll_payments` | 4 | see money rules; `kind` salary / withdrawal, `attempt`, `reference`, amount, fee, status, bank snapshot, Fairsure's transaction ID, failure reason, who approved, and when it was approved, sent and settled. The database refuses any change to the amount, the reference, the account or whose payment it is. Outlives a purge on its own (`run_id` and `payslip_id` ON DELETE SET NULL) |
| `payroll_withdrawals` | 5 | one per withdrawal asked for: amount, `status` waiting / cancelled / approved, who asked and who approved, the payment that carries it out, `revision`. At most one unfinished per organization. The account isn't here while it waits: it is always the verified one of the application, copied to the payment on approval |
| `payroll_application_documents` | 3 | one per application and kind: type, size, `object_name` in private storage under `organizations/<id>/payroll-application/`. Not in `stored_files`, so no HR role and no data export can open them |

## Calculation (`services/payroll/calculate.js`, pure, no database)

Input: person, organization settings, period, one-off items. Output: every line shown on the payslip plus the tax working.

1. Part month: `gross × days employed in the month ÷ days in the month` (calendar days, from `pay_from`/`pay_until`; the preparer can override the days). Split it by the basis points, housing, transport and other rounded down; the remainder goes to basic. Recurring items are not prorated.
2. Employee pension 8% and employer pension 10% of basic + housing + transport, when the organization has pension on. NHF 2.5% of basic, when on for the person.
3. PAYE. Annual bands on chargeable income: first ₦800,000 0%; next ₦2,200,000 15%; next ₦9,000,000 18%; next ₦13,000,000 21%; next ₦25,000,000 23%; above 25%.
   - Regular annual income = 12 × (this month's regular taxable pay − employee pension − NHF) − rent relief, never below 0. Rent relief = lower of 20% of annual rent and ₦500,000.
   - Month's tax = annual tax ÷ 12, plus, for taxable one-off items, the extra annual tax they cause, charged in full this month.
   - No PAYE when the month's total taxable pay is ₦70,000 or less.
4. Net = earnings + non-taxable items − PAYE − employee pension − NHF − deductions. A negative net blocks submission and names the person.
5. Rates live in one dated table (`effective_from: '2026-01-01'`). Sources: PwC and Legal 500, not yet checked against the Act. A Nigerian payroll accountant approved `docs/payroll-examples.md` (approved 2026-12-25, reported by the owner); the pension base, bonuses and part months follow our reading in it.

## Payroll states

`draft` → `submitted` → `paying` → `paid` or `part_paid`. The approver can return `submitted` to `draft` with a reason; `draft` and `submitted` can be cancelled. Submitting freezes the payslips. Nothing is editable from `paying` on; corrections go in the next month.

- The preparer is whoever submitted last. They may pull their own payroll back to `draft` without a reason; anyone else needs `hr.payroll.approve` and a reason. Cancelling needs `prepare` and is final: the same month can then be started again.
- A draft keeps the salaries, settings and bank details it was made with until someone refreshes it. It cannot be submitted while those differ from the live ones, so what is frozen is both current and what the preparer saw.

- Approving needs `hr.payroll.approve`, a person other than the preparer, and an emailed six-digit code (`services/confirmationCodes.js`, purpose `payroll_approval`). Only if nobody else in the organization can approve (nobody else who is active, still here and holds the permission) may an organization owner approve their own. The code belongs to the payroll as the approver saw it: any change to it, and a new code is needed.
- Approval checks, in one transaction with the organization locked: switch on, plan includes payroll, wallet active and not restricted, everyone has an active bank account or is paid outside, nobody paid from the wallet is over ₦1,000,000, and Fairsure's live balance covers all net pay plus expected fees. Otherwise it is refused with the exact shortfall. Never pay part of a payroll because money is short. The wallet checks apply only when there is something to send. It is also refused while any payment of the organization is unfinished, and when a payslip's bank account is no longer the person's active one: HR replaced it, so the payroll goes back to draft and is refreshed.
- `paid_outside` people get a payslip and appear in reports, with no payment and no payroll fee.
- Failed payments: the rest are paid, the run becomes `part_paid`. After the bank details are fixed, **Pay again** creates new payments that need the same second-person approval and code; the second person is anyone but the one who asked. The amounts can't change. Just before a new payment is sent, Fairsure is asked about the earlier ones: when one went through after all, or is moving again, it counts and the new one is not sent.
- A wallet-wide refusal (restricted, suspended, short) puts the run on hold with `hold_reason` and leaves unsent payments queued; the scheduler tries again. So do the switch being off, a frozen wallet and an organization that is no longer active.

**Paying**

1. Each payment is claimed by one worker, committed as `sending`, then sent. Statuses: `queued` (not sent) → `sending` (sent, no clear answer yet) → `pending` (Fairsure is working on it) → `succeeded` or `failed`.
2. After an unknown outcome the payment is looked up at once, then after 30 seconds, 1 minute, 2 minutes and so on up to an hour, for as long as it takes. When a later look finds no record it is `queued` again and keeps its `sent_at`: it may have gone out. Such a payment is looked up before anything else is done with it, also while its payroll is on hold, and is sent again with the same reference. A payment Fairsure accepted is never sent again.
3. `failed` needs Fairsure's own record saying FAILED or REVERSED, or a clear refusal of the person's bank details or amount on a payment that can't have gone out before, with no record of the reference. Any other refusal is a hold.
4. A record whose amount or wallet isn't ours (STECHAD's own wallet, another organization's, or one Fairsure doesn't name) is a hold, and STECHAD is told. Nothing more is sent for that payroll until the record matches.
5. Before anything is sent the wallet must cover everything that is still queued, with fees. A payment that was never sent must also still be for the person's active bank account: when HR replaced it after approval, the payment becomes `failed` and Pay again uses the new one.
6. A finished payment is looked up once more a day later, and whenever a webhook names it. If Fairsure now says a succeeded one failed or was reversed, it becomes `failed`, the payslip is unpaid again and the payroll `part_paid`. If it says a failed one went through, the payslip is paid; when a second payment was already sent by then, STECHAD is told that someone may have been paid twice.
7. A payroll never stays `paying` in silence. When a payment is unfinished 24 hours after its approval and there is no other hold, the payroll gets the hold `unconfirmed`. It stops nothing. A payment sent only after a long hold first gets about a quarter of an hour. When Fairsure can't be reached, an earlier hold about the wallet or the switch no longer counts.

## API

All under `/api/payroll` with `X-Organization-ID`, answers `{ success, data }`. `me/*` is for the signed-in person. Lists of people never include account numbers beyond the last four digits, except where HR decides a bank change.

**Slice 1**
- `GET /status` → `{ enabled, included, can_prepare, can_approve, is_payee, wallet: null | { status } }`. Never fails for an HR member; the menus use it.
- `GET|PUT /settings` → `{ split: { basic, housing, transport, other }, pension_enabled, payday, revision }` (split in basis points). `revision` is 0 until the first save; send back the one you read (409 `PAYROLL_CHANGED` when stale). Bad values: 400 `PAYROLL_SETTINGS_INVALID`.
- `GET /people?search=&page=&size=` (25 a page, at most 100) → `{ people: [{ user_id, name, email, employee_id, job_title, department, avatar, left, setup: { gross_minor, included, paid_outside, annual_rent_minor, nhf_enabled, tax_state, tax_id, pension_provider, pension_pin, recurring_items, pay_from, pay_until, revision } | null, bank: { status: 'missing'|'pending'|'active', bank_name, last4, account_name } }], total, summary: { people, ready, missing_pay, missing_bank, monthly_gross_minor } }`.
  - `left` is true for someone who left but can still be paid (see Access), false for everyone else. They can be edited like anyone else and count in `summary`. `department` is its name and `avatar` a URL, or null. Bank `pending` means a change waits for a decision: the details shown are still the active account, which keeps being paid.
  - `total` follows the search; `summary` is always the whole organization. People with `included: false` count only in `people`. `missing_pay` is a monthly gross of 0 or no setup, `missing_bank` is no active account and not paid outside. `ready` is neither, and `monthly_gross_minor` the monthly pay, of the people this month's payroll can pay: not those whose last day was before this month, nor those who left without a last day (that blocks submitting).
- `PUT /people/:userId` with the whole `setup` object → the saved `setup`. `revision` is 0 (or left out) when `setup` was null (409 `PAYROLL_CHANGED` when stale). Amounts are whole kobo from 0 to 100000000000 (₦1,000,000,000); `tax_state` is null or one of `STATES` in `services/payroll/people.js` (the 36 states and `FCT Abuja`); optional text and dates are null when empty; dates are `YYYY-MM-DD`. A recurring item without an `id` gets one. Bad values: 400 `PAYROLL_PERSON_INVALID`.
- `GET /banks` → `[{ code, name }]`, cached for a day. `POST /bank-lookup { bank_code, account_number }` → `{ account_name }`, 10 a minute per person, shared with saving an account (429 `PAYROLL_LOOKUP_LIMITED`). Everyone who can be paid may use both. Not found: 422 `PAYROLL_ACCOUNT_NOT_FOUND`; Fairsure unreachable: 502 `PAYROLL_PROVIDER_UNAVAILABLE`.
- `GET /me/bank-account` → `{ active, pending }`, each null or `{ bank_code, bank_name, account_number, account_name, requested_at }` (your own account, in full); `PUT /me/bank-account { bank_code, account_number }` → the same shape: the server looks the name up itself. The first account is active at once; a change is pending until HR decides, and the person is emailed on request and decision. Asking again replaces the waiting change; asking for the active account is 400 `PAYROLL_BANK_UNCHANGED`. `status` and `me/*` work without the plan.
- `GET /bank-changes` → pending changes with old and new account: `[{ id, user_id, name, email, requested_at, can_decide, old: { bank_name, account_number, account_name }, new: { bank_name, account_number, account_name } }]`, oldest first; `POST /bank-changes/:id { action: 'approve'|'reject', reason }` → `{ id, status: 'active'|'rejected' }`. A reason is required to reject and is emailed to the person. Nobody decides their own (`can_decide: false`, 403 `PAYROLL_OWN_BANK_CHANGE`), except an organization owner when nobody else in the organization can. Already decided or replaced: 409 `PAYROLL_BANK_CHANGE_CLOSED`.
- Platform: `GET|PUT /api/platform/payroll` → `{ enabled, updated_at, updated_by, provider: { configured, environment: 'live'|'sandbox' } }` (`updated_by` is a name or null), body `{ enabled, reason }`. Permissions `platform.payroll.read` and `platform.payroll.manage`.

**Slice 2**

Reading needs either permission; creating, editing, refreshing, submitting and cancelling need `prepare`. Every change sends back the `revision` it read (409 `PAYROLL_CHANGED` when stale) and is refused in the wrong state (409 `PAYROLL_WRONG_STATUS`). Unknown or another organization's IDs: 404 `PAYROLL_RUN_NOT_FOUND` or `PAYROLL_PAYSLIP_NOT_FOUND`. Checks run in the order 404, state, revision, values.

- A **run** is `{ id, period, status, revision, totals, created_at, created_by, preparer, submitted_at, returned }`.
  - `period` is `YYYY-MM`; `status` is `draft`, `submitted`, `paying`, `paid`, `part_paid` or `cancelled`. `revision` moves with every change to the run or any of its payslips.
  - `totals` is `{ people, gross_minor, paye_minor, pension_employee_minor, pension_employer_minor, nhf_minor, net_minor, wallet_people, wallet_net_minor }`. The `wallet_*` two leave out people paid outside: `wallet_net_minor` is what the wallet must send, before fees, and `wallet_people` how many transfers that is (someone with nothing to take home needs none).
  - `created_by` and `preparer` are `{ user_id, name }`. `preparer` and `submitted_at` are the last submission, null before the first, and stay after a return.
  - `returned` is null or `{ by: { user_id, name }, at, reason }`, kept until the next submission. `reason` is null when the preparer pulled it back without one.
- A **payslip** is `{ id, user_id, name, employee_id, job_title, left, tax_state, tax_id, pension_provider, pension_pin, monthly_gross_minor, bank, paid_outside, one_off_items, days_override, days, earnings, deductions, gross_minor, paye_minor, pension_employee_minor, pension_employer_minor, nhf_minor, net_minor, tax, paid_at, revision }`.
  - `left` is true when the person had left by the time the payslip was made or refreshed. `bank` is null or `{ bank_name, last4, account_name }`. `monthly_gross_minor` is the full monthly salary; `gross_minor` is what was earned this month, with allowances. `net_minor` may be negative in a draft.
  - `one_off_items` is `[{ id, kind: 'allowance'|'deduction', label, amount_minor, taxable }]`, as recurring items. `days_override` is null or the days to pay; `days` is `{ employed, in_month }` as used.
  - `earnings` is `[{ key, label, amount_minor, taxable }]` (`key`: `basic`, `housing`, `transport`, `other`, `recurring`, `one_off`); `deductions` is `[{ key, label, amount_minor }]` (`key`: `paye`, `pension`, `nhf`, `recurring`, `one_off`). Lines of 0 are left out.
  - `tax` is `{ effective_from, taxable_minor, rent_relief_minor, annual_chargeable_minor, annual_tax_minor, monthly_tax_minor, one_off_tax_minor, minimum_wage_exempt, bands: [{ rate, amount_minor, tax_minor }] }`: `rate` in percent, bands for a whole year.
  - `paid_at` is when the transfer was confirmed, null until then and always null for people paid outside.
- `GET /runs?page=&size=` (25 a page, at most 100) → `{ runs: [run], total }`, latest month first, cancelled ones included.
- `POST /runs { period }` → the new draft `run`. It holds everyone on the People page with `included` true who is employed for at least one day of the month (by `pay_from` and `pay_until`); people without a saved salary are in it and show as a problem. Allowed months: from `2026-01`, the oldest tax rates, to next month (Lagos time); anything else is 400 `PAYROLL_PERIOD_INVALID`. A month with a payroll that isn't cancelled: 409 `PAYROLL_RUN_EXISTS`. A draft may be empty.
- `GET /runs/:id?search=&page=&size=` (25 a page, at most 100) → `{ run, payslips: [payslip], total, problems, out_of_date }`.
  - Payslips with a problem come first, then by name. `search` matches names and employee IDs (at most 100 characters, else 400 `PAYROLL_SEARCH_INVALID`); `total` follows it.
  - `problems` always covers the whole payroll: `[{ user_id, payslip_id, name, code, message }]`, empty once submitted. `code` is `missing_pay` (monthly gross of 0), `missing_last_day` (they left and have no last day of pay), `missing_bank` (no active account and not paid outside), `negative_net`, or `over_limit` (net over 100000000, ₦1,000,000, while paid from the wallet). One person can have several.
  - `out_of_date` is true when a draft no longer matches the live salaries, people, settings or bank details: offer Refresh. Always false after `draft`.
- `PUT /runs/:id/payslips/:payslipId { one_off_items, days_override, paid_outside, revision }` → `{ payslip, run }`. Send all four; `revision` is the **payslip's**, so two people can edit different people at once. At most 20 items, whole kobo from 1 to 100000000000, labels up to 80 characters, `days_override` null or 0 to the days in the month: else 400 `PAYROLL_PAYSLIP_INVALID`. An item without an `id` gets one. The salary is not re-read.
- `POST /runs/:id/refresh { revision }` → `run`. Re-reads people, salaries, settings and bank details. One-off items, days and a changed `paid_outside` stay; people who are no longer included, employed that month or payable drop out with their edits, new ones are added.
- `POST /runs/:id/submit { revision }` → `run`. Works everything out again on the server and freezes it. Refused, in this order: 409 `PAYROLL_OUT_OF_DATE` (refresh first), 422 `PAYROLL_EMPTY`, 422 `PAYROLL_HAS_PROBLEMS` with `problems` beside `code` and `message`.
- `POST /runs/:id/return { reason, revision }` → `run`, from `submitted` only. For someone with `approve`, or the preparer pulling it back (else 403 `PAYROLL_FORBIDDEN`). `reason` is up to 500 characters and required unless you are the preparer: else 400 `PAYROLL_REASON_INVALID`.
- `POST /runs/:id/cancel { revision }` → `run`, from `draft` or `submitted`.
- `GET /payslips/:id/pdf` → `application/pdf`, any payslip of the organization. One that isn't paid yet says so on the page ("Draft", "Not paid yet" or "Cancelled").
- `GET /me/payslips` → `[{ id, period, gross_minor, net_minor, paid_outside, paid_at }]`, latest month first, not paged: your own, from runs in `paid` or `part_paid`, that are paid (`paid_at`) or paid outside. `GET /me/payslips/:id/pdf` → the PDF of one of those; any other is 404. Both work without the plan and with the switch off.
- In-app notifications, with no amounts or account numbers. The screens live at these paths in the customer app:
  - a bank change is asked for → everyone who can decide it, except the person asking: `/admin/payroll/bank-changes`;
  - a payroll is submitted → everyone with `approve`, except the preparer: `/admin/payroll/runs/:id`;
  - a payroll is returned → its preparer, unless they pulled it back: `/admin/payroll/runs/:id`.
  - Staff payslips are at `/dashboard/staff/payslips` (slice 4 tells people they are ready).

**Slice 3**

An organization has one wallet application and, once STECHAD approves it, one wallet. The customer screens live at `/admin/payroll/wallet`, the platform ones at `/platform-admin.html?view=payroll`.

*Application* (`/api/payroll/application...`). Everything needs `prepare` (403 `PAYROLL_FORBIDDEN`) and the switch on (403 `PAYROLL_OFF`), but not the plan: Free and trial organizations may fill in the draft. **Every call answers with the whole application**:

`{ status, revision, company, director, withdrawal_account, documents, missing, submitted_at, submitted_by, decided_at, rejection_reason, terms_version, can_submit, paid_plan }`
- `status` is `draft`, `submitted`, `approved` or `rejected`. Before the first save it is an empty `draft` with `revision` 0. `draft` and `rejected` can be edited; `submitted` and `approved` are locked (409 `PAYROLL_APPLICATION_LOCKED`). A rejected application stays `rejected`, with its reason, until it is submitted again.
- `revision` moves with every change, documents and withdrawal account included, so keep the one from the latest answer.
- `company` is `{ legal_name, rc_number, tin, address, expected_payroll_minor }`; `director` is `{ first_name, last_name, phone, email, date_of_birth, bvn: { set, last4 }, nin: { set, last4 }, consent }`. Empty values are null, `consent` is true or false; a new BVN or NIN starts it again, so ask for it again. BVN and NIN are never sent back: `set` says one is stored and `last4` is its last four digits. After approval they are erased, so `set` is false and `last4` stays.
- `withdrawal_account` is null or `{ bank_code, bank_name, account_number, account_name }`: the only account the wallet's money may ever go back to. `account_name` is the bank's own.
- `documents` is `[{ id, kind, type, size_bytes, uploaded_at }]`, at most one of each `kind`: `cac_certificate`, `proof_of_address`, `director_id`. `type` is `application/pdf`, `image/jpeg` or `image/png`. File names aren't kept, and the organization can replace a document but not open it again.
- `missing` lists what still stops it being submitted, in form order: `legal_name`, `rc_number`, `tin`, `address`, `expected_payroll_minor`, `first_name`, `last_name`, `phone`, `email`, `date_of_birth`, `bvn`, `nin`, `consent`, `withdrawal_account`, `cac_certificate`, `proof_of_address`, `director_id`.
- `submitted_by` is a name or null. `rejection_reason` is null unless `rejected`.
- `terms_version` is the version of the payroll terms the server accepts now (`services/payroll/terms.js`; the text is in the frontend). `can_submit`: this person is an organization owner or admin. `paid_plan`: the organization pays for a plan with payroll. That excludes Free and trials; the grace period after a missed renewal and the preserved legacy plan count.

Calls:
- `GET /application`.
- `PUT /application { revision, company, director }` saves both objects whole. Every key must be there; null or `""` leaves it empty, and a value that isn't empty must be valid. `bvn` and `nin` are different: left out or null keeps the stored one, 11 digits replaces it, `""` erases it. 409 `PAYROLL_CHANGED` when stale; bad values 400 `PAYROLL_APPLICATION_INVALID`.
  - `legal_name` up to 200 characters, `address` up to 500, `rc_number` up to 20 (letters, digits, spaces, `-` and `/`), `tin` 8 to 20 (digits and `-`), `expected_payroll_minor` whole kobo from 1 to 1000000000000. `first_name` and `last_name` up to 100, `phone` exactly 11 digits, `email` up to 254, `date_of_birth` `YYYY-MM-DD` and at least 18 years ago. Control characters and broken characters are refused; only `address` may have line breaks.
- `PUT /application/withdrawal-account { bank_code, account_number }`: the server asks the bank for the name. Errors and the 10-a-minute limit are those of `POST /bank-lookup`, which shares the count: 400 `PAYROLL_ACCOUNT_INVALID`, 422 `PAYROLL_ACCOUNT_NOT_FOUND`, 429 `PAYROLL_LOOKUP_LIMITED`, 502 `PAYROLL_PROVIDER_UNAVAILABLE`. No `revision`.
- `POST /application/documents`, multipart: `kind` and one `file`, PDF, JPG or PNG up to 5 MB, recognised by its content and not its name. It replaces the document of that kind. No `revision`. 400 `PAYROLL_DOCUMENT_INVALID` (no file or an unknown kind), 413 `PAYROLL_DOCUMENT_TOO_LARGE`, 415 `PAYROLL_DOCUMENT_TYPE`. `DELETE /application/documents/:id`: 404 `PAYROLL_DOCUMENT_NOT_FOUND`.
- `POST /application/submit { revision, terms_version }`: submitting accepts the payroll terms for the company, so who, when and which version are kept. Refused, in this order: 403 `PAYROLL_SUBMIT_FORBIDDEN` (not an owner or admin), 400 `PAYROLL_TERMS_OUTDATED` (any version but the current one), 409 `PAYROLL_PAID_PLAN_REQUIRED`, 409 `PAYROLL_APPLICATION_LOCKED`, 409 `PAYROLL_CHANGED`, 422 `PAYROLL_APPLICATION_INCOMPLETE` (see `missing`).
- `POST /application/reopen` pulls a submitted application back to `draft`, by anyone with `prepare`. Once STECHAD has started approving it: 409 `PAYROLL_APPLICATION_LOCKED`. On a draft or rejected one it changes nothing.

*Wallet*
- `GET /wallet?page=&size=` (25 a page, at most 100) needs either permission. Once the wallet is open it works with the switch off and without the plan. Before that the usual checks apply (`PAYROLL_OFF`, `FEATURE_NOT_ENTITLED`), then 404 `PAYROLL_WALLET_NOT_FOUND`. → `{ status, opened_at, frozen_at, account: { bank_name, account_number }, tier, live, balance_minor, spending: { restricted, limit_minor, explanation }, deposit_charge: { rate_bp, cap_minor }, transactions, total }`.
  - `status` is `active`, `frozen` or `closed`. `account` is where the organization sends money to fund the wallet.
  - `live` is false when Fairsure couldn't be reached: `balance_minor` is then null, and `tier` and `spending` are the last ones known. `transactions` and `total` are null when those couldn't be read. Never an error page.
  - `spending.restricted` is true when the wallet holds more than `limit_minor`, or Fairsure has suspended it. `limit_minor` comes from `FAIRSURE_WALLET_LIMIT_NAIRA` (300000 unless set; 0 gives null, no limit). `explanation` is a sentence to show as it is, or null when there is nothing to say.
  - `deposit_charge` is what Fairsure takes from money coming in: about `rate_bp` 100 (1%), at most `cap_minor` 35000.
  - `transactions` is `[{ id, type: 'deposit'|'payment'|'other', status: 'successful'|'pending'|'failed', amount_minor, charge_minor, balance_after_minor, narration, created_at }]`, newest first; `total` counts them all. `charge_minor` is what Fairsure took for it, worked out from the balances for deposits. `narration` and `balance_after_minor` can be null.
- `GET /status`: `wallet` is null or `{ status }`, `creating` included (STECHAD is opening it).
- For slice 4: `state(organizationId)` in `services/payroll/wallets.js` → null or `{ status, external_ref, tier, restricted, balance_minor, live }`. Pay only when `status` is `active`, `live` is true, `restricted` is false and `balance_minor` covers it. It calls Fairsure, so call it before opening a transaction (the production pool has two connections), then check `status` again inside.

*Platform* (`/api/platform/payroll/...`). Reading needs `platform.payroll.read`, changing needs `platform.payroll.manage`; both need MFA. Drafts are not shown (404).
- `GET /applications?status=&page=&size=` (`status` is `submitted` by default, or `approved` or `rejected`; else 400 `PAYROLL_STATUS_INVALID`; 25 a page, at most 100) → `{ applications: [row], total, counts: { submitted, approved, rejected } }`. Submitted ones come oldest first, the others by latest decision. A `row` is `{ id, organization: { organization_id, name, slug, status }, status, legal_name, expected_payroll_minor, submitted_at, decided_at, approval_unfinished }`. `approval_unfinished` is true when an approval was started and the wallet isn't confirmed yet: approve again to finish.
- `GET /applications/:id` → `row` plus `{ revision, company, director, withdrawal_account, documents, submitted_by, terms: { version, accepted_at }, paid_plan, decided_by, rejection_reason, problem, wallet }`. `company`, `director` and `documents` are as above. `withdrawal_account` also has `name_differs`: the bank's name for the account isn't the legal name (case, punctuation and Ltd/Limited are ignored). `submitted_by` and `decided_by` are `{ name, email }` or null. `revision` goes back with the decision. `problem` is null or why the last approval was refused (`PAYROLL_WALLET_REFUSED` or `PAYROLL_WALLET_MISMATCH`). `wallet` is null or a wallet row, below. Unknown: 404 `PAYROLL_APPLICATION_NOT_FOUND`.
- `GET /applications/:id/documents/:documentId` → `{ url, type, expires_in: 60 }`, a private link that opens the file for one minute. Needs `platform.payroll.manage`: these are identity documents. Each one is audited. 404 `PAYROLL_DOCUMENT_NOT_FOUND`.
- `POST /applications/:id/approve { revision }` → the application as above. `revision` is the one from the detail the reviewer looked at: 409 `PAYROLL_CHANGED` when it is missing or the application was changed since, so reload and review it again. An unfinished approval keeps its revision. It opens the wallet at Fairsure, so it can take up to a minute. Approving again is always safe: it finishes an unfinished approval or answers with the approved application. It never opens a second wallet.
  - 409 `PAYROLL_APPLICATION_NOT_SUBMITTED` (draft or rejected), 409 `PAYROLL_APPROVAL_RUNNING` (someone else is approving it now), 403 `PAYROLL_OFF`, 409 `PAYROLL_ORGANIZATION_INACTIVE` (deactivated, suspended or deleted), 409 `PAYROLL_PAID_PLAN_REQUIRED`.
  - 422 `PAYROLL_WALLET_REFUSED`: Fairsure refused the details. The message says which to check, without their values; it stays in `problem` and the application stays `submitted`. Reject it with a reason so the organization can correct it.
  - 409 `PAYROLL_WALLET_MISMATCH`: Fairsure already has a wallet under our reference with another BVN or NIN (one opened late, for a director who was rejected since). Nothing is approved, the application stays `submitted`, and the message, kept in `problem`, says what to do: have Fairsure remove that wallet and approve again, or reject.
  - 502 `PAYROLL_WALLET_UNCONFIRMED`: no clear answer. The application stays `submitted` with `approval_unfinished`. A wallet read back without its full BVN and NIN counts as no clear answer.
  - 409 `PAYROLL_IDENTITY_UNREADABLE`: the stored BVN and NIN can't be decrypted. Reject it and ask for them again.
- `POST /applications/:id/reject { revision, reason }` → the application. `revision` works as for approving. A reason of 1 to 1000 characters is required (400 `AUDIT_REASON_REQUIRED`) and is shown and emailed to the organization, with any run of 10 or more digits hidden, spaced or punctuated ones too. 409 `PAYROLL_APPLICATION_NOT_SUBMITTED` or `PAYROLL_APPROVAL_RUNNING`. After an unfinished approval Fairsure is asked first: 409 `PAYROLL_WALLET_EXISTS` when the wallet is there (approve to finish), 502 `PAYROLL_WALLET_UNCONFIRMED` when it can't say.
- `GET /wallets?status=&page=&size=` (`status` optional: `creating`, `active`, `frozen`, `closed`) → `{ wallets: [row], total }`, newest first. A `row` is `{ organization: { organization_id, name, slug, status }, status, external_ref, bank_name, account_last4, tier, restricted, opened_at, frozen_at, freeze_reason, bank_side_pending }`, from what we stored, without asking Fairsure.
- `POST /wallets/:organizationId/freeze { reason }` and `/unfreeze { reason }` → the wallet `row`. No open wallet: 404 `PAYROLL_WALLET_NOT_FOUND`.
  - Freezing stops our side first. `bank_side_pending: true` in the answer means Fairsure hasn't answered that it is suspended; freeze again to finish it. Deposits still arrive in a frozen wallet.
  - Unfreezing opens Fairsure's side first. If that fails it answers 502 `PAYROLL_PROVIDER_UNAVAILABLE` and the wallet stays frozen; 409 `PAYROLL_CHANGED` when someone froze it again meanwhile. Unfreezing a wallet that is already `active` checks Fairsure's side and opens it if a late freeze still holds it (502 when Fairsure can't be reached).
  - Owners are told by email and in the app when the state changes, not on repeats. The reason stays with STECHAD: the notice doesn't carry it.

*Notices*: a new application emails everyone who can decide it (`platform.payroll.manage`). An approval or rejection reaches the submitter and the owners by email and in the app. BVN, NIN, dates of birth and account numbers are never in them.

**Slice 4**

*What slice 2's shapes gain*
- A **run** also has `approver` (`{ user_id, name }` or null, the latest approval), `approved_at`, `hold`, `payments` and `pay_again`.
  - `hold` is null or `{ code, reason, since }`: why the payroll isn't getting on right now. `reason` is a sentence to show as it is. `code` is `payroll_off`, `organization_inactive`, `wallet_frozen`, `wallet_closed`, `wallet_restricted`, `wallet_short`, `refused` (Fairsure refused and we can't tell why), `record_mismatch` (its record isn't ours) or `unconfirmed` (a day after approval a payment still isn't confirmed; unlike the others it stops nothing). It clears by itself. Only a `paying` payroll has one.
  - `payments` is null until something is sent from the wallet, then `{ total, paid, failed, unfinished, paid_minor, fees_minor }`: people by their latest payment, and for the ones that succeeded what they were sent (`paid_minor`, without fees) and what Fairsure charged. What left the wallet is the two together.
  - `pay_again` is null or `{ by: { user_id, name }, at, payslip_ids }`: a Pay again that waits for approval.
- A **payslip** also has `payment`: null, or its latest one `{ status, attempt, fee_minor, failure_reason, sent_at, settled_at }`. `status` is `queued`, `sending`, `pending`, `succeeded` or `failed`. `fee_minor` is null until Fairsure says. `failure_reason` is a sentence, null unless `failed`. `sent_at` is null while it certainly never left; a `queued` payment that has one may have gone out.
- `GET /runs/:id` lists failed payments first.

*Approving*. Every POST sends the `revision` it read, and 409 `PAYROLL_CHANGED` means what the person looked at has moved: load it again before anything else. A payroll waits for approval when it is `submitted`, or `part_paid` with a `pay_again`; otherwise 409 `PAYROLL_WRONG_STATUS`.
- `GET /runs/:id/approval` needs either permission. It asks Fairsure for the balance, so it can take a few seconds. → `{ run, payslips, transfers, net_minor, fees_minor, total_minor, balance_minor, shortfall_minor, blockers, may_approve, why_not }`.
  - `payslips` is null for a whole payroll (they are on `GET /runs/:id`), and for a Pay again the payslips to be paid, with their new bank account and the payment that failed.
  - `transfers` is how many payments approving makes, `net_minor` their sum, `fees_minor` the fees we expect, `total_minor` both. `transfers` 0 means everyone is paid outside or takes nothing home: approving finishes it, and no wallet is needed.
  - `balance_minor` is the wallet's balance now, null without a wallet or when Fairsure can't be reached. `shortfall_minor` is how much is missing, 0 when it is enough, null when the balance is.
  - `blockers` is `[{ code, message, people }]`, empty when nothing is in the way. `message` is a sentence to show as it is, `people` is `[{ user_id, payslip_id, name }]`, often empty. `code` is `payments_unfinished` (another payroll is still being paid; `message` names its month), `wallet_missing`, `wallet_frozen`, `wallet_closed`, `wallet_unreachable`, `wallet_restricted`, `wallet_short`, `bank_changed` (return it to draft and refresh; for a Pay again, ask for it again) or `over_limit` (return it to draft and mark them as paid outside).
  - `may_approve` is about the person, not the payroll. When false, `why_not` is `{ code, message }`: `PAYROLL_FORBIDDEN` (no `approve`) or `PAYROLL_OWN_RUN` (they submitted it, or asked for the Pay again, and someone else must approve). Otherwise null.
- `POST /runs/:id/approval-code { revision }` → `{ email, expires_at }`: emails the signed-in person a six-digit code for this payroll as it is now. It lasts 10 minutes, works once, and five wrong tries use it up. 403 `PAYROLL_FORBIDDEN` or `PAYROLL_OWN_RUN`, 429 `CONFIRMATION_CODE_RECENT` with `retry_at` (one a minute), 502 `EMAIL_UNAVAILABLE`.
- `POST /runs/:id/approve { revision, code }` → `run`, now `paying`, or `paid` when there was nothing to send. Everything is checked again with the organization locked. Refused, in this order: 404, 409 `PAYROLL_WRONG_STATUS`, 409 `PAYROLL_CHANGED`, 403 `PAYROLL_FORBIDDEN` or `PAYROLL_OWN_RUN`, 409 `PAYROLL_APPROVAL_BLOCKED` with `blockers` beside `code` and `message`, 400 `CONFIRMATION_CODE_INVALID`. A blocked approval doesn't use up the code, unless something came in the way in the same moment: then a new code is needed. Paying starts at once and goes on by itself: read `GET /runs/:id` to follow it.

*Failed payments*
- `POST /runs/:id/pay-again { payslip_ids, revision }` → `run` with `pay_again`, still `part_paid`. Needs `prepare`, from `part_paid` only. It takes each person's bank account again from the active one and tells the approvers. Asking again replaces what was waiting. 400 `PAYROLL_PAY_AGAIN_INVALID` (not a list of different payslips), 404 `PAYROLL_PAYSLIP_NOT_FOUND`, 409 `PAYROLL_PAYSLIP_NOT_FAILED` (it is paid, or was never sent from the wallet), 422 `PAYROLL_HAS_PROBLEMS` with `problems` (`missing_bank`).
- Then the approval calls above. A new payment that turns out not to be needed, because the old one went through after all, is never sent: the payslip shows the old one again.

*Webhook*. `POST /api/payroll-webhooks/fairsure`: public, raw JSON body up to 64 KB, header `X-Paysure-Signature`. A missing or wrong signature: 401 `PAYROLL_WEBHOOK_SIGNATURE_INVALID`. Everything signed answers 200 at once, known or not, so repeats are harmless. It only makes us look up our own reference sooner; `wallet.funded` makes held payrolls of that wallet try again.

*Notices* in the app, without amounts or account numbers, at `/admin/payroll/runs/:id` unless said otherwise:
- a Pay again is asked for → everyone with `approve`, except the person asking;
- a payroll finished, was partly paid, went on hold, or a paid transfer came back → its preparer, its approver and whoever asked for the last Pay again. Each reason for a hold is told once until the hold is over, not each time we try. The one for `unconfirmed` is titled "Some payments are not confirmed yet" and says nothing is stopped;
- a payslip is ready, when the payroll finishes → everyone paid by it or paid outside, by email too, at `/admin/payslips` (HR admins and super admins), `/dashboard/pm/payslips` (project managers) or `/dashboard/staff/payslips` (everyone else). People who left aren't told: they can't open it. Someone whose transfer came back is told that too;
- `wallet_restricted`, `refused`, `record_mismatch` and `unconfirmed` also email everyone at STECHAD with `platform.payroll.manage`.

*For slice 5*: `unfinished(organizationId, transaction)` in `services/payroll/payments.js` counts an organization's unfinished payments; `kind` `withdrawal` is allowed by the table and nothing makes one yet.

**Slice 5**

*Payroll fee* (no route of its own)
- A plan's `features['hr.payroll']` takes `unit_amount_minor` (the price for each person paid) and `included_units` (0 when a price is set without it) like the other meters. A `hard_limit` on it is 400 `BILLING_FEATURE_INVALID`: a limit must never stop pay. Free can't include payroll, and legacy has no price.
- One unit is one payslip paid from the wallet. Trying again, or paying again after a failure, never counts it twice. People paid outside and withdrawals cost nothing. It is recorded within about a minute after the payment succeeds, apart from it: if billing is unavailable or the plan has lapsed it is tried again every hour, and the payment never notices. When a bank returns a payment, its unit is given back if the billing period it was counted in is still running; paying that person again then counts once more.
- On an invoice it is a line like any other metered one: `{ kind: 'usage', feature_key: 'hr.payroll', description, quantity, unit_amount_minor, amount_minor }`, where `description` is "People paid through Payroll", or "People paid through Payroll, after the first 20" when 20 are included.
- `GET /api/organizations/:id/billing`: `usage.quantities['hr.payroll']` is there only while the master switch is on, or when somebody was paid in the period. Screens label it "People paid through Payroll".
- The public plan list and `GET /api/organizations/:id/billing/plans` leave `features['hr.payroll']` out while the master switch is off. The platform's own list always has it.

*Reports*. Either permission.
- `GET /reports/paye?period=YYYY-MM` and `GET /reports/pension?period=YYYY-MM` → an .xlsx file (`Content-Disposition: attachment`, `paye-2027-01.xlsx` and `pension-2027-01.xlsx`), made from that month's payslips as they were approved. They exist from approval on (`paying`, `paid` or `part_paid`) and include people paid outside and people whose payment failed: tax and pension are due on the payroll, not on the transfer. 400 `PAYROLL_PERIOD_INVALID`, 404 `PAYROLL_REPORT_NOT_READY` with a sentence to show. Errors are JSON.
- PAYE: a `Summary` sheet (state, people, gross, taxable pay, PAYE, and a total), then a sheet for each tax state in alphabetical order, and `No tax state` last for people without one. Columns: name, employee ID, tax ID, gross pay, taxable pay, reliefs, PAYE. Gross pay is this month's, taxable pay is the part of it that can be taxed, and reliefs are what comes off that first: the month's pension, housing fund and a twelfth of the yearly rent relief. Someone on the minimum wage has a PAYE of 0.
- Pension: a `Summary` sheet (provider, people, pensionable pay, 8%, 10%, total), then `Contributions` grouped by provider, people without one last (name, employee ID, PIN, provider, pensionable pay, employee 8%, employer 10%, total), and `Housing fund` (name, employee ID, basic pay, 2.5%) when someone pays it. People without a pension this month aren't listed.
- Every amount is a number in naira, and the totals are the payroll's own `totals`. Making a report is audited (`payroll.report_downloaded`, which one and the month).

*Withdrawals*: money from the wallet back to the company account STECHAD verified in the wallet application, and nowhere else.
- A **withdrawal** is `{ id, status, amount_minor, fee_minor, account: { bank_name, account_number, account_name }, asked_by, asked_at, approved_by, approved_at, settled_at, failure_reason, revision }`.
  - `status` is `waiting` (for approval), `cancelled`, `sending` (approved, and not finished), `succeeded` or `failed`. A failed one stays failed: ask again. A bank can return a succeeded one later, which makes it `failed`.
  - `fee_minor` is what Fairsure charged, null until it says. `failure_reason` is a sentence to show as it is, null unless `failed`. People are `{ user_id, name }` or null.
- Two doors lead to the same withdrawals:
  - `/api/payroll/withdrawals…` for people with a payroll permission. Like `GET /wallet` it works with the switch off and without the plan, once the wallet is open. Asking and cancelling need `prepare`, approving needs `approve`.
  - `/api/organizations/:organizationId/payroll-wallet/withdrawals…` for the organization's owners, whatever happened to the plan, HR or payroll, and also while the organization is deactivated. Not an owner: 403 `ORGANIZATION_OWNER_REQUIRED`; suspended by STECHAD: 409 `ORGANIZATION_SUSPENDED`. `GET /api/organizations/:organizationId/payroll-wallet` → exactly what `GET /wallet` answers.
  - No open wallet: 404 `PAYROLL_WALLET_NOT_FOUND`. `GET /wallet` also has `withdrawal_account`: `{ bank_name, account_number, account_name }`.
- `GET …/withdrawals?page=&size=` (25 a page, at most 100) → `{ withdrawals: [withdrawal], total }`, newest first.
- `POST …/withdrawals { amount_minor }` or `{ everything: true }` → the new withdrawal, `waiting`. `amount_minor` is whole kobo from 100 (₦1) to 100000000 (₦1,000,000). `everything` is the balance now less the expected fee, at most ₦1,000,000: `amount_minor` in the answer says how much that came to. Refused: 400 `PAYROLL_WITHDRAWAL_INVALID` (also for `everything` when nothing is left after the fee), 409 `PAYROLL_WITHDRAWAL_UNFINISHED` (one is waiting or being sent already), 409 `PAYROLL_WITHDRAWAL_BLOCKED` with `blockers`.
- `POST …/withdrawals/:withdrawalId/cancel { revision }` → the withdrawal, `cancelled`. Only while it is waiting, by anyone who could ask or approve.
- `GET …/withdrawals/:withdrawalId/approval` → `{ withdrawal, fees_minor, total_minor, balance_minor, shortfall_minor, blockers, may_approve, why_not }`, as for a payroll. `blockers[].code` is `payments_unfinished`, `wallet_frozen`, `wallet_closed`, `wallet_unreachable`, `wallet_restricted` or `wallet_short`; `why_not.code` is `PAYROLL_FORBIDDEN` or `PAYROLL_OWN_WITHDRAWAL` (they asked for it, so someone else must approve).
- `POST …/withdrawals/:withdrawalId/approval-code { revision }` → `{ email, expires_at }` and `POST …/withdrawals/:withdrawalId/approve { revision, code }` → the withdrawal, `sending`. They work, and are refused, like the approval of a payroll: 404 `PAYROLL_WITHDRAWAL_NOT_FOUND`, 409 `PAYROLL_WRONG_STATUS`, 409 `PAYROLL_CHANGED`, 403 `PAYROLL_FORBIDDEN` or `PAYROLL_OWN_WITHDRAWAL`, 409 `PAYROLL_WITHDRAWAL_BLOCKED` with `blockers`, 400 `CONFIRMATION_CODE_INVALID`.
- The second person: whoever asked can't approve. In Payroll an owner may, only while nobody else in the organization can approve payroll. Through the owners' door the second person is another owner, and a sole owner approves alone.
- Sending uses the worker, references and look-ups of salaries. Whatever Fairsure refuses without moving money makes the withdrawal `failed` with the reason (short because its fee was higher than expected, for example), never a hold.
- Platform: `PUT /api/platform/payroll/wallets/:organizationId/withdrawal-account { bank_code, account_number, reason }` → the wallet `row` with `withdrawal_account: { bank_name, account_number, account_name, name_differs }`. Only STECHAD changes that account, and the bank's name for it is looked up. `platform.payroll.manage` and MFA. 404 `PAYROLL_WALLET_NOT_FOUND`, 400 `AUDIT_REASON_REQUIRED`, the errors of `POST /bank-lookup`, 409 `PAYROLL_WITHDRAWAL_UNFINISHED` while one is waiting or being sent. Owners are told by email and in the app; the reason stays with STECHAD.

*Closing an organization*. `POST /api/organizations/:id/deactivate` and `/delete` are also refused, after the owner and the typed confirmation were checked and before the emailed code is used up, with a message that says what to do:
- 409 `PAYROLL_PAYMENTS_UNFINISHED`: a payment is still being made;
- 409 `PAYROLL_WALLET_NOT_EMPTY`: the wallet holds more than ₦100, by Fairsure's live balance. Withdraw it first;
- 502 `PAYROLL_PROVIDER_UNAVAILABLE`: Fairsure couldn't be asked. Try again.

An organization without an open wallet is never asked about it. Payments that were unfinished when STECHAD suspended an organization, or that come back after it was deactivated, are still followed to their end.

*Erasing*
- An erased organization keeps its `payroll_payments` and its `payroll_wallets` row; the applications, documents, payrolls, payslips, withdrawals, pay details and bank accounts go. Its wallet is then closed: at most ₦100 left, Fairsure is asked to set it `TERMINATED` and it becomes `closed`. If more arrived meanwhile the wallet stays open and everyone with `platform.payroll.manage` is emailed once. No answer from Fairsure is tried again every hour. None of this delays the erasing.
- An erased account loses its tax ID, pension PIN and bank accounts in every organization. Payslips and payments are the organization's records and stay.

*Exports*
- The organization's export has `payroll/settings`, `payroll/pay_details`, `payroll/bank_accounts`, `payroll/payrolls`, `payroll/payslips` and `payroll/payments`. Account numbers are the last four digits, everywhere. The wallet application isn't in it, so BVN and NIN never are.
- A person's export has `payroll/payslips` (the ones they can open at `me/payslips`) and `payroll/bank_accounts` (their own, in full).
- Support access has no payroll view, and the audit entries it shows carry no amounts or account numbers.

*Payday reminder*: three days before payday and on the day, from 08:00 Lagos time, once each, in the app and by email to everyone with `prepare`, without amounts, at `/admin/payroll/runs`. Only while the switch is on, the plan includes payroll, the wallet is `active` and payday's month has no payroll that is submitted or further. Payday 31 (or 29, 30) is the last day of a shorter month.

*Notices* in the app, at `/admin/payroll/wallet`, without amounts: a withdrawal is asked for → everyone who may approve it, except the person asking; it is sent, failed or came back → whoever asked and whoever approved.

## Before launch

- [ ] Fairsure confirms in writing that a company's payroll money may sit in a wallet opened with a director's BVN and NIN, and who is liable.
- [ ] Fairsure lifts the ₦300,000 TIER_1 limit. Fairsure confirmed on 2026-12-25 that the limit also applies in production and will raise it for STECHAD; the KYC details are still to come. Confirm that the raise covers every organization's wallet, including new ones. Then set `FAIRSURE_WALLET_LIMIT_NAIRA` to the new limit. If needed, it raises the ₦1,000,000 payout limit too.
- [ ] Fairsure confirms live payout and deposit fees and that wallet webhooks are signed with the private key (the owner said so on 2026-12-25; it is not yet seen on a real wallet webhook).
- [x] The accountant approves `docs/payroll-examples.md` (approved 2026-12-25, reported by the owner).
- [ ] A lawyer approves the payroll terms and the privacy update.
- [ ] Webhook URL set in the Fairsure dashboard: `https://<backend>/api/payroll-webhooks/fairsure` (separate from the subscription payments URL).
- [ ] The migrations up to the last `payroll` one are applied, and the backend is deployed before the frontend.
- [ ] Billing shows "People paid through Payroll" as its own usage line (an older frontend calls every meter it doesn't know "Job postings created"; the line only appears once the switch is on).
- [ ] A plan version with a payroll price is published (`unit_amount_minor` and `included_units` on `hr.payroll`; without a price nobody is charged), then the master switch is turned on. Check that the public pricing page then shows Payroll.
