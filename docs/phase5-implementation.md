# Phase 5: unified customer workspace

Specification: [backend #21](https://github.com/Evarmedia/stechad-backend/issues/21), [frontend #10](https://github.com/Evarmedia/stechad-talent-hub/issues/10). The user selected displayed design option 2, the horizontal workspace, and requested an illustration with future products available. Source mock and illustrative future state are retained in the frontend `docs/phase5/`; future products remain unavailable in the running application.

## Inspection and approach

The existing React/TypeScript/Vite application has shared authentication, per-tab organization selection, separate HR data/chat providers, role-based HR navigation and a separate platform HTML entry. Product management and billing were complete but had separate customer headers. Existing Express/Sequelize APIs already support organization names, memberships, invitations, product access and billing. Phase 5 adapts these boundaries; it does not replace the app, create a new prototype runtime or redo completed domain work. No database migration is required.

## Implementation

- Shared responsive customer header and horizontal organization navigation, existing organization selector, lazy access-aware product switcher, account menu and sign-out. The HR sidebar and notification toolbar remain contextual below the shared header, with measured sticky-header offsets.
- `/workspace` is the default authenticated home. It uses the product API without mounting HR providers, displays actual activation/access/role/subscription state, and revalidates the selected organization before opening HR. Only registered implemented products can open; CRM, Finance and Projects remain coming soon.
- Existing product activation, assignment, local roles and subscription management are embedded under the shared shell. Existing HR URLs, custom-role permissions and talent onboarding stay enforced. Subscription expiry preserves workspace and billing recovery.
- `/organization/settings` reuses organization APIs for name changes, read-only member access, member search/roles/pause/restoration/removal, membership-only invitation and confirmed leaving. Server checks retain owner/admin separation, last-owner/last-HR-admin protection and subscription seat limits. No invitation grants HR access or exposes a bearer token.
- Password/Google sign-in defaults to workspace while explicit internal destinations remain intact. Google destination state is one-use and rejects external or ambiguous URLs. Global account security remains accessible without an HR role; HR preferences appear only with HR authority.
- A small member-scoped product projection adds access reason/role and manager-only subscription summary, without invoices, payment methods or private HR data. Organization management validates path/header/body/query consistency; unexpected errors are redacted. Existing APIs remain backward compatible apart from rejecting conflicting tenant identifiers.
- Real-browser testing exposed a pre-existing client classification issue that stripped the organization from HR notification-preference requests. HR preferences now carry tenant context and reject stale responses after a switch; global session/platform calls retain their identity scope.
- Existing Inter/Montserrat families are served locally as licensed variable WOFF2 assets, avoiding remote-font delays. Existing palette and Lucide icons remain canonical.

## Verification

Verification in progress. Focused workspace/redirect/request-scope frontend checks pass; initial complete frontend run 149/149. Backend billing/membership and product enforcement focused checks pass. Final full regression, source-versus-rendered QA and independent reviews will replace this checkpoint.

Browser harness: `scripts/verify-unified-workspace-browser.mjs`, explicit `PHASE5_FRONTEND_ROOT`, `PRODUCT_TEST_DATABASE_URL`, optional `PHASE5_EVIDENCE_DIR` and `PHASE5_VISUAL_TARGET`. It uses newly marked disposable schemas and real managed sessions/API/Vite/Chrome, records sanitized evidence and removes its processes/schema. It never loads application credentials or calls a payment provider. The separate local preview uses its own disposable fixture.

Existing frontend baseline: 20 TypeScript errors, 41 ESLint errors and 14 warnings; these are not passing checks. No application-database migration, real-account grant or explicit production deployment is included. Product Design `design-qa.md` in the frontend records the required comparison evidence and final result. Phase 6 remains unstarted.
