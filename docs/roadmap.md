# Roadmap

This page tracks progress on the multi-tenant plan in [multitenant_Instructions.md](multitenant_Instructions.md). Day-to-day work is tracked in GitHub issues: one issue per phase per repository, with a PR into `multi-tenancy`. This page only records each phase's status and where its details live. A phase starts only when the owner explicitly approves it.

| Phase | Status | Details |
| --- | --- | --- |
| 1. Multi-tenancy foundation | Done | [phase1](phase1-implementation.md), [tenancy foundation](tenancy-foundation.md), [memberships](organization-memberships.md) |
| 2. Authentication and platform authorization | Done | [phase2](phase2-implementation.md), [sessions](managed-sessions.md), [platform administration](platform-administration.md) |
| 3. Product management and access | Done | [phase3](phase3-implementation.md), [product cutover](product-access-cutover.md) |
| 4. Subscriptions and entitlements | Done | [phase4](phase4-implementation.md) |
| 5. Unified frontend | Done | [phase5](phase5-implementation.md); frontend `DESIGN.md` |
| 6. HR modularization | Done | [phase6](phase6-implementation.md) |
| 7. CRM | Not started; waiting for approval | — |
| 8. Finance | Not started | — |
| 9. Projects | Not started | — |
| 10. Cross-product integrations | Not started | — |

## Phase 1–6 remediation (December 2026)

This work closed the gaps found in the Phase 1–6 review. It stayed within Phase 1–6 scope.

**Backend:**
- Organization join codes: owners and admins approve each request.
- Runtime no longer uses the legacy user columns; an opt-in contraction script removes them.
- Flutterwave and FairsurePay payments, with platform switches to enable or disable each provider.
- Support access: time-boxed, read-only, approved by the customer.
- Business account sign-up.
- The lost Phase 3 fixes were recovered.

**Frontend:**
- TypeScript and lint pass, and CI enforces them.
- A suite marketing site with an HR product page and careers page.
- The `/get-started` business flow.
- Organization settings for join codes and support access.
- Platform-admin panels for payment providers and support access.

Rollout order for a database:
1. Back up the database.
2. Run `db:migrate` up to and including `20261122110000-explicit-platform-authority.js`.
3. Run the tenancy CLI: dry-run, apply, verify.
4. Run the remaining migrations.
5. Run the product-access cutover, then the billing cutover.
6. Optionally, run the legacy-identity contraction.

Each CLI takes an explicit `--database-url` and `--schema`. The product-access migration fails if it runs before the tenancy CLI.

## AI track

AI features run beside the phases and never block them. The master list of all 44 features and their delivery chunks is the [AI features tracker](https://claude.ai/artifact/P3ApahxoZUkYgbbz8JAF2K); each chunk gets one issue per repository when it starts. How the AI layer works: [ai.md](ai.md).

| Chunk | Status | Details |
| --- | --- | --- |
| 0. Foundation: AI gateway, platform AI settings, usage log, caps | Done | backend #89, frontend #103 |
| 1. Job description writer | Done | backend #91, frontend #105 |
| 2. CV parsing and receipt OCR | Done | backend #94, frontend #108 |
| 3. Ask your HR data | Done | 3a merged (backend #97, frontend #111): ask, chart, table; 3b merged (backend #99, frontend #113): private saved history, reopen with no AI; 3c merged 2026-12-21 (backend #101, frontend #115): CSV/Excel downloads, up to 8 pinned answers on the admin dashboard (rolling periods, no AI) |
| 6. Talent search, vetting assistant, duplicate checks | Done | 6a merged 2026-12-21 (backend #104, frontend #117): describe who you need, AI filters as chips on the Talents page; 6b merged 2026-12-21 (backend #107, frontend #119): vetting notes from profile and CV in the Vet dialog, Copy to remark, nothing stored; 6c merged 2026-12-21 (backend #109, frontend #122): possible duplicate flag on waiting sign-ups (same phone, or same name and birthday), Show and Not the same person; needs migration 20261221120000-talent-duplicate-dismissals |
| 8. Stechad Assistant (side panel with actions, #43) | Done | 8a merged 2026-12-21 (backend #111): assistant starting actions moved into services/workforceActions.js, no behaviour change; 8b merged 2026-12-22 (backend #113, frontend #124): engine, reading actions, panel in the shared header on HR pages, daily limit; 8c merged 2026-12-22 (backend #115, frontend #126): Confirm cards for clock in/out, leave requests and leave decisions, pages reload after a change, chart link and daily-limit time zone fixes; no migration. 2026-12-22: Ask your data moved into the Assistant (backend #118, frontend #128): data answers with chart and table in the panel, the page became Data answers (history, pins, downloads); fix #116 adds hr.ai to the usage check (migration 20261222100000-ai-usage-meter); 8d merged 2026-12-22 (backend #121): attendance checks against fixed rules and monthly work summaries as Assistant actions (yourself, direct reports, anyone for HR admins); no migration; 8e merged 2026-12-22 (backend #123, frontend #132): work report email as a PDF to your line manager, drafted by AI from your work summaries, Preview PDF before sending, 5 a month; new dependency pdfkit, no migration; 8f merged 2026-12-22 (backend #125, frontend #133): HR policy in Organization settings (owners and admins write it with a markdown preview, every member reads it, 20,000 characters, audit-logged), the Assistant answers policy questions from it with the leave balance and holidays; no migration. Chunk 8 leftovers done. |
| 11. Projects AI | Done | 11a merged 2026-12-22 (backend #136, frontend #137): Draft tasks with AI in the project form, up to 12 tasks with assignees only from the team names, nothing saved until the form is. 11b merged 2026-12-22: project status in the Assistant (#18), with rules flagging overdue, behind and stalled projects and the AI summarising. #17 team suggestions Not needed (team is free text). No milestones, no migration. |
| 13. Organization admin AI | Done | 13a merged 2026-12-22 (backend #128): role and permission helper and audit log explainer as Assistant actions, read-only; 13b merged 2026-12-22 (backend #130): setup checklist as an Assistant action; 13c (backend, this PR): bulk staff import endpoints (AI column matching, dry run, batches of 25, 7-day invitations, audit counts). 13d import page merged (frontend #135). |
| 14. Platform admin AI | Done | 14a merged 2026-12-22 (backend #140, frontend #139): platform AI path (no organization: master switch and spend cap only, logged with organization_id null; migration 20261222110000-ai-usage-platform, applied to production 2026-12-22) and Triage with AI on demo requests (#37). 14b merged 2026-12-22 (backend #142, frontend #141): Accounts to watch on the platform Organizations page (#40), fixed rules, no AI, no migration. 14c merged 2026-12-22 (backend #144, frontend #143): Draft with AI on the HR broadcast form (#39, moved from platform announcements), org allowance, no migration. #38 support copilot Not needed (no support inbox). |

## HR Payroll track

Organizations pay their people from a wallet at FairsurePay. The contract, its API and the list of what must happen before launch are in [payroll.md](payroll.md). It is built in five slices behind a platform switch that is off, and stays off until that list is done.

| Slice | Status | What it adds |
| --- | --- | --- |
| 1. Foundations | Done | Payroll permissions, the platform switch, pay settings, pay details, bank accounts and the calculation |
| 2. Payrolls and payslips | Done | Drafts, submitting, returning, PDF payslips |
| 3. Wallets | Done | Wallet applications, STECHAD's review, wallets, freezing |
| 4. Paying | In review | Approval with an emailed code, transfers, holds, paying again, the webhook |
| 5. Fee, reports and closing | In progress | The payroll fee, PAYE and pension reports, the payday reminder, exports, closing and erasing. Withdrawals come last |

## Open follow-ups

- **Flutterwave** uses API v3. v4 lacks hosted checkout and token charging. Revisit when v4 supports both.
- **FairsurePay:**
  - Confirm `verify_by_reference` against sandbox keys.
  - Confirm webhook signing and amount fields against sandbox keys.
  - Renewal is manual.
- **Frontend lint:** 14 `react-hooks/exhaustive-deps` warnings remain under a fixed ceiling. Fixing them could change behavior, so each needs its own review.
- **Platform admin:** stays on the app origin; the `admin.` host redirects there. Moving it to its own origin needs a session handoff design.
