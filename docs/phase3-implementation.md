# Phase 3: explicit product access

Phase 3 adds the product catalog, organization activations, explicit member assignments and versioned HR role templates. HR remains the only executable product. Activation is free/manual access; subscriptions, billing and other products belong to later phases.

## Data and API contracts

Global product metadata and immutable template versions are separate from organization-owned activations, assignments and HR roles. Existing Role IDs remain authoritative; managed roles store finite explicit permission keys. Composite database constraints bind assignments to the same organization, product, membership/user, activation and role. Activation initializes local template copies without assigning members. Publishing a template changes no organization copy; explicit adoption requires a reviewed version, selected role IDs and their expected revisions.

| Boundary | Access and behavior |
| --- | --- |
| `/api/products` | Authenticated catalog metadata. CRM, Finance and Projects remain nonexecutable. |
| `/api/organizations/:organizationId/products` | Active membership; usable without an HR profile or assignment. Owner/admin membership governs product management. |
| Product `/activate`, `/access`, `/assignments/:membershipId`, `/roles`, `/template-preview`, `/template-adoptions` | Explicit activation, role/assignment management and selected template adoption; organization administration alone does not expose HR records. |
| `/api/platform/products` and `/api/platform/organizations/:organizationId/products` | Live explicit platform permissions, managed session and fresh session-bound MFA; reasons on privileged mutations; metadata only. |
| Existing HR HTTP, repositories, files and Socket.IO | Live identity, organization, membership, active HR activation and assignment, aligned HR profile and effective explicit permissions. |

Responses use `{success:true,data:{…}}`; failures use `{success:false,message,code}`. Product-specific denial preserves global identity and organization selection. Role keys retain employment/persona meaning; they do not bypass managed permissions or resource ownership rules. Personal workforce grants retain their additive semantics.

## Migration and cutover

Versioned migration `20261122120000-product-access.js` adds product storage. `20261122130000-hr-product-access-cutover.js` adds a pending cutover checkpoint. Versioned migrations and ordinary startup do not infer or apply the legacy HR data cutover: the explicit `scripts/migrate-product-access.js` command owns `--dry-run`, `--apply` and `--verify`, each requiring a database URL and schema. The local preparer runs the complete historical migration chain, tenancy cutover, additive Phase 3 migrations, product dry-run, apply twice and verify.

The first explicit apply snapshots existing profiles, roles, configured role switches and retained personal grants under deterministic organization locks, converts legacy role permissions and creates legacy HR activations/assignments while retaining identity credentials, role/profile IDs and business history. Its durable anchor excludes later profiles. Repeated apply never repairs later revocation, suspension or role customization. Startup requires a completed verified checkpoint. Drain old HR enrollment and role writers before a separately authorized real cutover; do not use an old binary to create unsnapshotted HR state during migration.

This delivery executes cutover only against disposable schemas. Production migration and deployment require separate authorization.

## Isolated local human testing

In this workspace, the separate human PostgreSQL 17 cluster has been initialized at `/tmp/stechad-local-pg` on `127.0.0.1:55433`, database `postgres`, user `mosi`. Do not run `initdb` again against that directory. The local-testing-ready checkpoint is prepared at `/tmp/stechad-local-product-demo.json` (private mode `0600`) in its own marked schema. Its fresh organization starts without HR activation, assignments or profiles; the platform operator is not MFA-enrolled. The real API startup and `/api/health` were verified against this disposable schema. To restart the existing cluster if stopped, use the start command near the end of this section.

On a fresh machine, create a dedicated local PostgreSQL cluster for human testing. PostgreSQL 17 is the verified version; `pg_config` discovers your installed binaries. Run these commands once (the data directory must be new):

```bash
PG_BIN="$(pg_config --bindir)"
LOCAL_DEMO_PGDATA=/tmp/stechad-local-pg
"$PG_BIN/initdb" -D "$LOCAL_DEMO_PGDATA" -U "$(id -un)" --auth=trust
"$PG_BIN/pg_ctl" -D "$LOCAL_DEMO_PGDATA" -l /tmp/stechad-local-pg.log -o "-h 127.0.0.1 -p 55433 -k $LOCAL_DEMO_PGDATA" start
export LOCAL_DEMO_DATABASE_URL="postgresql://$(id -un)@127.0.0.1:55433/postgres"
```

Set the disposable URL in each shell that needs to prepare a dataset. In this workspace:

```bash
export LOCAL_DEMO_DATABASE_URL=postgresql://mosi@127.0.0.1:55433/postgres
```

From the backend repository, prepare the dataset once, unless the checkpoint already supplied the existing `/tmp/stechad-local-product-demo.json` config:

```bash
npm ci
node scripts/local-product-demo.js --prepare --database-url "$LOCAL_DEMO_DATABASE_URL" --config /tmp/stechad-local-product-demo.json
```

Alternatively, set `LOCAL_DEMO_DATABASE_URL` to another disposable loopback PostgreSQL database. The launcher only creates a new dedicated schema. The cluster above uses local trust authentication and binds only to loopback; it is for these disposable fixtures.

The command prints a generated demo password. The mode-0600 configuration contains that password, random local signing/MFA keys and a new `stechad_demo_…` schema. It refuses an existing config file, never reuses a schema, accepts only literal loopback database addresses, and does not load the application's `.env` or configured database. All demo emails use reserved `.test` domains. Automated tests use separate configs, random schemas and unused ports; they do not reset the human dataset.

In terminal 1, from the backend repository:

```bash
node scripts/local-product-demo.js --serve --config /tmp/stechad-local-product-demo.json
```

In terminal 2, from the sibling frontend repository:

```bash
cd ../stechad-talent-hub
npm ci
VITE_BACKEND_URL=http://127.0.0.1:5000/api npm run dev -- --host 127.0.0.1 --port 8080 --strictPort
```

Open `http://127.0.0.1:8080/organization/products` for customers and `http://127.0.0.1:8080/platform-admin.html` for platform administration. Both share the generated password:

| Account | Purpose |
| --- | --- |
| `org-owner@example.test` | Owner of Local Product Demo; starts without HR activation, assignment or profile. Activate HR, then deliberately assign a role to yourself or the member. |
| `org-member@example.test` | Regular member of Local Product Demo; initially has no HR access. |
| `legacy-hr-admin@example.test` | Preserved HR administrator in Stechad; exercises the full legacy-to-product migration chain with unchanged credentials and role ID. |
| `platform-operator@example.test` | Explicit local platform super-admin fixture with zero organization memberships; set up an authenticator through the real platform MFA UI before provisioning. |

Activation alone grants nobody access. The owner can assign HR roles after activation; using an HR admin role is an explicit sensitive-access grant within this isolated dataset. Publishing templates, provisioning or suspending products requires platform MFA and a reason. Other product entries remain unavailable for activation.

The helper uses the real Express routes, managed sessions and Socket.IO composition, with explicit storage readiness before listening only on `127.0.0.1:5000`. Email and cloud storage transports are disabled; Google OAuth and Zoho credentials are absent. Timer-driven schedulers are excluded from this helper. This dataset is intended for local product-access and MFA flows, rather than external email/OAuth/file integration testing. Stop both processes with Ctrl-C; the dataset remains for another local session.

To remove only this dataset after stopping the API:

```bash
node scripts/local-product-demo.js --remove --config /tmp/stechad-local-product-demo.json
```

Removal verifies the generated schema name and its independent database ownership marker, then removes that schema and its config. It never drops a database or touches `public`. A fresh prepare creates fresh accounts, keys, schema and MFA enrollment. Do not manually delete the config before removal: it carries the marker required for cleanup.

The dedicated human PostgreSQL cluster can be stopped and restarted without resetting its data:

```bash
"$(pg_config --bindir)/pg_ctl" -D /tmp/stechad-local-pg stop
"$(pg_config --bindir)/pg_ctl" -D /tmp/stechad-local-pg -l /tmp/stechad-local-pg.log -o "-h 127.0.0.1 -p 55433 -k /tmp/stechad-local-pg" start
```

For another isolated verification process, `--serve --port 0 --frontend-port PORT` selects an unused API port and an explicit frontend CORS origin. The human commands above retain ports 5000/8080 and their saved dataset.

## Verification status

Phase 3 verification is complete against isolated PostgreSQL and local browser fixtures:

- Backend: 166/166 tests passed with all disposable PostgreSQL test families enabled and zero skips. The isolated local-demo preparation exercised tenancy/product cutover dry-run, apply twice and verify; integration tests exercised actual HTTP flows, explicit activation/assignment/revocation, preserved legacy credentials/roles, standalone server startup/readiness, and migration verification of profile/assignment role alignment without repairing later valid revocations or role customizations.
- Frontend: 128/128 tests passed; the production build passed. The existing diagnostics remain at the documented baseline of 20 TypeScript errors and 41 ESLint errors (14 warnings).
- Browser: the Phase 2 and Phase 3 Chrome checks passed after building with `VITE_BACKEND_URL=/api`. A real local-app/API smoke test verified owner activation without implicit access, denied HR navigation before assignment, successful member access after explicit Staff assignment, and MFA-protected platform provisioning/suspension/reactivation on the disposable demo schema.

The browser-fixture build command is documented in the frontend README and `premium-ui.json`; using `/api` prevents a machine-local `.env` backend URL from bypassing the fixtures. No production migration, deployment or real-account grant was performed or authorized.
