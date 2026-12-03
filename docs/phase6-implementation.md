# Phase 6: HR modularization and frontend workspaces

Approved scope: backend issue #23 and frontend issue #12; preserve completed Phases 1–5 and the selected horizontal workspace. No CRM/Finance/Projects implementation, production deployment, application-database migration or real-account grant is included.

## Inspection and changes

The frontend was one React/TypeScript/Vite npm package with separate customer/internal HTML entries. It now uses npm workspaces and pinned Turborepo, with `apps/customer`, `apps/platform-admin`, `packages/ui` and `packages/platform-client`, one lockfile and declared dependency/import boundaries. Customer HR routes, persona pages, domain providers, feature controls and services are colocated under its lazy HR module. Existing customer/HR URLs, global workspace/account flows and independent platform authorization are preserved. Shared identity transport has no app/product imports; shared UI and API contracts have explicit exports.

Apps build independently, then compose into root `dist` with collision validation and a check that shared utility CSS was generated. Root development serves both apps on the existing origin; production preserves `/platform-admin.html` before the customer fallback. Root environment-file behavior and backend/socket variables remain compatible and participate in cache keys. Tailwind content paths resolve from the configuration file, including when builds run from workspace directories. No existing dependency version was changed; Turborepo and workspace links are the additions.

`DESIGN.md`, `UX-CONTRACT.md` and `design-qa.md` were reconciled into one frontend root `DESIGN.md`, retaining current tokens, interactions and historical evidence while superseding obsolete phase limitations. References, UI tooling and agent instructions now point there; both repositories tell agents to consult it before design/UI contract work. Screenshots remain evidence files, not competing design documents.

Backend `modules/hr/index.js` owns existing HTTP/realtime/scheduler composition without moving routes, rewriting controllers or duplicating Sequelize models. The explicit scoped HR facade no longer exports raw global/platform/billing models or unwrap helpers. HR response serialization and public Talent enrollment moved behind named HR adapters, removing product controllers' dependency on the identity controller and its OAuth setup. `modules/hr/features.js` centralizes commercial metadata consumed by middleware, billing/repositories and files; the actual `talent_project` association is mapped to HR project entitlement. Existing sockets, jobs and resource transactions retain their live access checks and ordering.

No database migration, table/role identifier change or API contract change was needed. `docs/architecture.md` describes the current global identity/membership/profile model and module ownership.

## Verification

Verification in progress; final results and independent reviews will replace this checkpoint. New regressions cover workspace dependency/design ownership, HR route/provider ownership, explicit model exports and actual association access through the tenant repository under a disabled entitlement. Historical chat/workforce fixtures explicitly select legacy session mode; socket connection waits fail promptly instead of hanging. Production session-enforcement suites remain enabled.

Known inherited frontend diagnostics: 20 TypeScript errors, 41 ESLint errors and 14 warnings; compare normalized paths after moves, do not claim those checks pass. Large customer/HR bundle and old Browserslist data advisories remain. The framework/dependency versions and approved visual direction are preserved.

The existing `scripts/verify-unified-workspace-browser.mjs` supports `WORKSPACE_FRONTEND_MODE=production` to build both workspace apps and exercise the composed result with real isolated sessions/API/PostgreSQL; development mode remains compatible. It removes its owned fixture schema and child processes. No external payment, mail, OAuth-provider or storage transport is needed for these checks.

Next roadmap phase: Phase 7 CRM, pending a separate explicit user instruction after this phase is delivered.
