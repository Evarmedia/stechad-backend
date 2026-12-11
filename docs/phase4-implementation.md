# Phase 4: subscriptions and billing

Phase 4 extends the existing Express/Sequelize/PostgreSQL and React/Vite applications. Product activation, membership, product assignment, HR permissions, commercial subscription and feature entitlement remain separate. Existing HR invoices are unchanged. Specification: [backend #19](https://github.com/Evarmedia/stechad-backend/issues/19), [frontend #8](https://github.com/Evarmedia/stechad-talent-hub/issues/8).

## Implemented contracts

- Immutable, versioned NGN monthly plans, organization billing accounts, independent product subscriptions, invoice price/quantity snapshots, payment attempts, subscription history and transactional audit entries. Existing plan versions and invoices retain historical prices.
- New HR activations receive the latest available free-plan version, initially five seats. An explicit one-time cutover preserves existing activations on an unlimited legacy free plan. Publishing plan versions changes no existing customer automatically. Paid sample prices exist only in the isolated local demo and tests.
- Explicit one-time trials (default 14 days), seven-day renewal grace, period-end cancellation and plan/seat changes without proration. A first paid term after free/trial access starts only after verified payment. An overdue invoice whose quoted service window has elapsed starts a fresh service month on settlement; historical line prices remain fixed. Trials never initiate payment automatically. Effective cancellation is finalized atomically, cannot be undone, and offers free selection or a new paid term; a verified new term clears the old cancellation.
- Seats count active product assignments to active memberships, with no reservation for pending invitations. Assignment creation and membership/invitation restoration serialize on the organization. Pending lower capacity and an in-flight first-term checkout constrain further assignments; reductions below current usage are rejected.
- Plan feature entitlements are enforced separately from finite HR RBAC. Successful project and job-post creation is recorded in the resource transaction, by organization, product, feature and billing period. Quota failure rolls back the resource; reselecting a free plan preserves its usage period. Configured free/trial allowances are hard limits; paid plans can include per-unit overage rates and hard caps. Existing records never become retroactive billable usage.
- An extensible payment-provider boundary currently exposes configured Paystack hosted checkout. Backend verification binds success to the local reference, amount, currency, mode, customer and invoice metadata. Raw-body signature validation supports current timestamped `Paystack-Signature` and legacy `x-paystack-signature`. Repeated events and concurrent payment/renewal attempts cannot extend access or charge twice.
- Automatic renewal requires explicit customer consent and a reusable authorization encrypted with a dedicated runtime key. Unknown payment outcomes remain reconcilable; they never trigger a second charge merely because a request timed out. Known failures can retry after a day. A newer renewal opt-out survives late settlement. Neither browser redirects nor initialized checkouts grant product access.
- Time-derived eligibility protects HTTP, repositories, files, sockets, public recruiting and background HR work, independently of scheduler execution. Product or subscription suspension preserves global identity, membership, history and access to billing management. Privileged platform controls require separate live permissions, fresh MFA and reasons.

## Storage and APIs

Migration `20261202120000-product-billing.js` adds plans, accounts, private payment methods, subscriptions, platform invoices, payment attempts, usage events, history, sanitized webhook inbox and billing-cutover checkpoint. Composite foreign keys bind organization/product relationships. Database triggers protect immutable plans/invoices and append-only usage/history. Billing tables have explicit platform ownership outside the HR facade.

| Boundary | Operations |
| --- | --- |
| `/api/organizations/:organizationId/billing` | Owner/admin summary, invoices, payment/history and usage; usable without HR assignment. |
| Billing `/plans` | Active-member public plan catalog. |
| Billing `/products/hr/quote`, `/trial`, `/changes`, `/cancellation`, `/renewal-preference`, `/checkout` | Reviewed prices, explicit trials, subscription controls and first-term payments. |
| Billing `/invoices/:invoiceId/payments`, `/payments/:reference/verify` | Scoped invoice checkout and server reconciliation. |
| `/api/billing/webhooks/:providerKey` | Public signed raw-body payment events for `paystack`, `flutterwave` or `fairsure`; no identity or tenant header. |
| `/api/platform/billing/providers` | `GET` lists each processor's switch, configuration and mode (`platform.billing.read`); `PATCH /:providerKey` with `{ enabled, reason }` turns it on or off (`platform.billing.manage`, MFA, audited). |
| `/api/platform/billing/plans`, `/billing/products/hr/plans`, `/billing/plans/:planId` | MFA-protected catalog read, immutable publication and availability. |
| `/api/platform/organizations/:organizationId/billing` and `/billing/products/hr` | Metadata read and reasoned subscription suspension/resumption. |

Customer UI: `/organization/billing`, outside HR data/chat providers. Internal billing is a separate view of `/platform-admin.html`. Both discard stale responses. Only configured processors appear as choices. Broader dashboard/navigation restructuring remains Phase 5.

## Migration and operation

This delivery authorizes disposable test schemas only. A real application cutover/deployment requires separate authorization. Drain old activation/enrollment writers, complete the existing tenancy/product cutovers and apply schema migrations before the explicit billing cutover:

```sh
node scripts/migrate-billing.js --dry-run --database-url "$CUTOVER_DATABASE_URL" --schema "$CUTOVER_SCHEMA"
node scripts/migrate-billing.js --apply --database-url "$CUTOVER_DATABASE_URL" --schema "$CUTOVER_SCHEMA"
node scripts/migrate-billing.js --verify --database-url "$CUTOVER_DATABASE_URL" --schema "$CUTOVER_SCHEMA"
```

First apply freezes existing activation identities. Repeated apply/verify does not enroll later activations as legacy or restore subsequent cancellation/suspension/customization. Startup refuses requests until verified billing storage/cutover exists.

Private runtime configuration: `PAYSTACK_SECRET_KEY`, matching `PAYSTACK_PUBLIC_KEY`, and stable `BILLING_PAYMENT_ENCRYPTION_KEY` (32 random bytes, base64). Retain this key securely with encrypted authorization backups; changing it requires a deliberate payment-method re-enrollment or re-encryption process. Set `PAYSTACK_WEBHOOK_SECRET` when timestamped signing is enabled in the Paystack dashboard; configuring it requires modern signatures and disables legacy fallback. Never put keys in source control or frontend environment variables. Hosted checkout does not require exposing the public key to browser code.

Standalone startup runs billing work each minute. Serverless deployments need an authenticated external scheduler invoking the bounded runner; there is no unauthenticated financial cron endpoint:

```sh
node scripts/run-billing.js --dry-run --database-url "$BILLING_DATABASE_URL" --schema "$BILLING_SCHEMA"
node scripts/run-billing.js --apply --database-url "$BILLING_DATABASE_URL" --schema "$BILLING_SCHEMA" --limit 100
```

These commands require explicit database arguments and never load application dotenv files. The apply runner can charge only subscriptions with stored consent/reusable authorization. Configure runtime credentials in its private environment. Unknown processor outcomes require reconciliation/provider investigation rather than forced retry. Already issued storage URLs retain their existing bounded expiry; issuing new URLs is denied immediately when access is unavailable.

For local testing, prepare a **new** disposable demo with `scripts/local-product-demo.js` as described in the Phase 3 report. Preparation now exercises both cutovers and seeds a clearly named local test paid plan. An existing Phase 3 dataset needs separately applied additive billing migration/cutover; ordinary serve never silently upgrades it. To enable payment testing on the local helper:

```sh
node scripts/local-product-demo.js --serve --config /tmp/stechad-local-product-demo.json --payment-config /tmp/stechad-phase4-paystack.json
```

The optional payment JSON must be an owned, mode-0600 regular file under the temporary directory, containing the three runtime keys above. The helper accepts **test keys only**; it never inherits integration keys from application dotenv. An optional literal-loopback `PAYSTACK_API_BASE_URL` is supported only for controlled local HTTP fixtures. Real deployments always use Paystack's HTTPS endpoint. Register the real webhook URL in Paystack when a separately authorized deployment is ready; localhost cannot receive remote webhooks.

## Verification and limits

- Full backend regression: 183/183 tests, zero skips.
- Frontend: 136/136 tests in 30 files; production Vite build passes. Final TypeScript/ESLint diagnostics match the existing baseline below, with no billing-file diagnostics.
- Disposable Chrome with the real local API/PostgreSQL: free activation without HR assignment, reviewed trial, 390px layout, expiry recovery, verified settlement, duplicate webhook idempotency, renewal changes/cancellation, TOTP-protected plan publication and reasoned subscription suspension/resumption. Screenshots and sanitized result: `/tmp/stechad-phase4-browser/`.
- Supplied Paystack test credentials accepted: real hosted-checkout initialization and server verification of an unpaid transaction preserve expired access. Real-provider browser evidence: `/tmp/stechad-phase4-paystack-browser/`. A controlled HTTP provider exercises successful payment settlement and reusable authorization; an actual Paystack card charge/renewal and remote webhook delivery were not performed. No credentials appear in source or browser code.
- Local demo migration verification exercises repeated additive migration/cutover and preservation of legacy access without promoting later activations. All browser-created schemas, accounts and processes are removed after checks.

Reproduce the browser checks against a disposable loopback database:

```sh
PHASE4_FRONTEND_ROOT=/absolute/path/to/stechad-talent-hub \
PRODUCT_TEST_DATABASE_URL=postgresql://user@127.0.0.1:55432/postgres \
node scripts/verify-local-billing-browser.mjs
```

Set `PHASE4_PAYMENT_CONFIG` to the private test-only JSON to exercise real Paystack initialization/verification instead of the loopback provider. The harness creates fresh isolated fixtures and removes them; real test checkouts remain unpaid in the provider's test history.

### Standards

Independent review identified suspension bypass, revoked consent restoration, duplicate final usage billing and canceled-to-free recovery defects. All were corrected with HTTP regressions. Targeted follow-up found the late-cancellation undo race, also corrected; final targeted Standards review reported no remaining actionable findings.

### Spec

Independent review identified consent restoration, duplicate initial checkout and free-quota reset defects. All were corrected with HTTP regressions. Follow-up covered atomic effective cancellation and a canceled-to-new-paid-term settlement retaining the old cancellation flag; the latter now clears the old flag and honors fresh consent. Final targeted Spec review reported no remaining actionable findings.

Baseline frontend diagnostics remain an explicit gate: 20 existing TypeScript errors and 41 ESLint errors/14 warnings, never reported as passing checks. No production migration/deployment or real-account privilege grants are part of this phase. NGN monthly billing is supported; automated tax, refunds/credits, annual billing, coupons, additional implemented processors/products and the Phase 5 shell are outside this approved phase.

## Payment providers (remediation)

Three processors share one normalized adapter in `services/billing/providers.js`. Every settlement passes the same checks: reference, amount in kobo, currency, mode and customer email, plus invoice metadata when the processor echoes it.

| Processor | Checkout | Automatic renewal | Settlement record |
| --- | --- | --- | --- |
| Paystack | Hosted checkout | Yes (saved authorization) | Transaction verify |
| Flutterwave | v3 hosted link (`POST /v3/payments`) | Yes (card token, `POST /v3/tokenized-charges`) | `GET /v3/transactions/{id}/verify`; webhook `verif-hash` |
| FairsurePay | Hosted checkout URL (GET with public key) | No: renewals are paid manually inside the grace period | Live: `GET /api/v1/transactions/{reference}`. Test: the HMAC-SHA512 signed webhook, because sandbox lookups only know a fixed reference |

- Flutterwave uses **v3**. The v4 documentation covers OAuth but not hosted checkout or token charging. Its by-reference verify (`verify_by_reference`) is used only for background checks without a transaction id; confirm it against a sandbox account.
- A Flutterwave tokenized charge that asks for 3-D Secure is recorded as failed with `PAYMENT_AUTHENTICATION_REQUIRED`. The invoice stays open for manual payment.
- Migration `20261211130000-billing-payment-providers.js` adds `billing_payment_providers`. It seeds Paystack enabled and the other two disabled. Customers see a processor only when it is enabled and its keys are configured. Disabling blocks new checkouts and automatic charges; payments already in flight still settle through verify and webhooks.
- Webhook URLs to register: `<API origin>/api/billing/webhooks/flutterwave` and `<API origin>/api/billing/webhooks/fairsure`. The Paystack URL is unchanged.
