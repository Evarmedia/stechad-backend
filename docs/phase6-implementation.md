# Phase 6: HR modularization and frontend workspaces

Approved scope: backend issue #23 and frontend issue #12; preserve completed Phases 1–5 and the selected horizontal workspace. No CRM/Finance/Projects implementation, production deployment, application-database migration or real-account grant is included.

## Inspection and changes

The frontend was one React/TypeScript/Vite npm package with separate customer/internal HTML entries. It now uses npm workspaces and pinned Turborepo, with `apps/customer`, `apps/platform-admin`, `packages/ui` and `packages/platform-client`, one lockfile and declared dependency/import boundaries. Customer HR routes, persona pages, domain providers, feature controls and services are colocated under its lazy HR module. Existing customer/HR URLs, global workspace/account flows and independent platform authorization are preserved. Shared identity transport has no app/product imports; shared UI and API contracts have explicit exports.

Apps build independently, then compose into root `dist` with collision validation and a check that shared utility CSS was generated. Root development serves both apps on the existing origin; production preserves `/platform-admin.html` before the customer fallback. Root environment-file behavior and backend/socket variables remain compatible and participate in cache keys. Tailwind content paths resolve from the configuration file, including when builds run from workspace directories. No existing dependency version was changed; Turborepo and workspace links are the additions.

`DESIGN.md`, `UX-CONTRACT.md` and `design-qa.md` were reconciled into one frontend root `DESIGN.md`, retaining current tokens, interactions and historical evidence while superseding obsolete phase limitations. References, UI tooling and agent instructions now point there; both repositories tell agents to consult it before design/UI contract work. Screenshots remain evidence files, not competing design documents.

Backend `modules/hr/index.js` owns existing HTTP/realtime/scheduler composition without moving routes, rewriting controllers or duplicating Sequelize models. The explicit scoped HR facade no longer exports raw global/platform/billing models or unwrap helpers. HR response serialization and public Talent enrollment moved behind named HR adapters, removing product controllers' dependency on the identity controller and its OAuth setup. `modules/hr/features.js` centralizes commercial metadata consumed by middleware, billing/repositories and files; the actual `talent_project` association is mapped to HR project entitlement. Existing sockets, jobs and resource transactions retain their live access checks and ordering.

No database migration, table/role identifier change or API contract change was needed. `docs/architecture.md` describes the current global identity/membership/profile model and module ownership.

## Verification

- Backend full regression: **188/188 passing, zero skips** against disposable PostgreSQL test schemas, including tenant isolation, role/permission and subscription enforcement. New regressions cover HR composition/metadata, explicit model exports and actual `talent_project` association access through the tenant repository under a disabled entitlement. Historical chat/workforce fixtures explicitly select legacy session mode; socket connection waits fail promptly instead of hanging. Production session-enforcement suites remain enabled.
- Frontend root `npm test`: **154/154 Vitest tests** (customer 121, platform administration 12, platform client 21) plus **3/3 Node boundary checks** for dependency/export ownership, lazy HR route/provider ownership and the sole design contract.
- Clean lockfile installation: `npm ci --offline --ignore-scripts --no-audit --no-fund` passed from verified cached lockfile artifacts; frontend tests and production build then passed. Root `npm run build` independently builds both apps and validates composed output, conflicting assets and generated utility CSS.
- Real isolated API/PostgreSQL/Chrome journeys passed in development and composed production modes. The final production run made 80 requests with zero uncaught exceptions and zero console errors; the only HTTP denial was the deliberate last-owner 409. Global sign-in stays outside HR data providers, HR authority refresh/navigation works, future products remain disabled, organization/member/invitation/subscription flows and organization switching work, and 390px account/settings navigation has no document overflow. The existing platform MFA/PKCE/cross-tab session and product-management browser fixtures also passed against composed production output.
- Final visual comparison preserves selected option 2. The frontend root `DESIGN.md` records matching state/dimensions, source/render desktop comparisons, mobile/account evidence and the accepted P3 token/icon differences. No actionable P0/P1/P2 regression was found. Evidence is under frontend `docs/phase6/`.
- Independent Spec and Standards reviews reported no substantive findings against the implementation and production-browser adapter. `git diff --check` and changed JavaScript syntax checks passed.

Known inherited frontend diagnostics: 20 TypeScript errors, 41 ESLint errors and 14 warnings; the complete diagnostic sets match the Phase 5 baseline after path/line normalization, with no additions. These checks do not pass. Large customer/HR bundle and old Browserslist data advisories remain. The framework/dependency versions and approved visual direction are preserved.

The existing `scripts/verify-unified-workspace-browser.mjs` supports `WORKSPACE_FRONTEND_MODE=production` to build both workspace apps and exercise the composed result with real isolated sessions/API/PostgreSQL; development mode remains compatible. It removes its owned fixture schema and child processes. No external payment, mail, OAuth-provider or storage transport is needed for these checks.

Next roadmap phase: Phase 7 CRM, pending a separate explicit user instruction after this phase is delivered.

## Support access (remediation)

Platform staff never see tenant HR data by default. Support access is a customer-approved exception:

1. A platform super admin or operator (`platform.support.request`, MFA) sends `POST /api/platform/organizations/:organizationId/support-access` with `{ reason, duration_minutes }`. The duration is 15–60 minutes, default 60. Organization owners are emailed when `EMAIL_USER`/`EMAIL_PASS` are set; the request also shows in organization settings.
2. An organization owner or admin lists requests with `GET /api/organizations/:organizationId/support-access`, then calls `POST …/:grantId/approve` (optionally with a shorter `duration_minutes`) or `…/reject`. Unanswered requests lapse after 24 hours.
3. While active, the operator reads fixed views with `GET /api/platform/support-access/:grantId/:resource`, where the resource is `overview`, `people`, `departments`, `leave-requests` or `audit-log`. Views carry employment fields only (no birth date, location or credentials). There are no write routes, and no membership or tenant session is created.
4. Access ends at `expires_at`. Before that, the customer can `POST …/:grantId/revoke` and the operator can `DELETE /api/platform/support-access/:grantId`.

Each request, decision, read and end is recorded in the platform audit and in the organization's own audit log (`support_access.*`). Migration: `20261211140000-support-access-grants.js`.
