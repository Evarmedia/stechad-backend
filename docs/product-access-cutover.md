# HR product access cutover

HR access requires active global identity, organization, membership, HR activation, explicit member assignment and an aligned, available HR profile. A profile or a legacy role claim never grants product access. The application always enables `PRODUCT_ACCESS_ENFORCED`; only historical isolated test fixtures disable it.

The `20261122120000-product-access.js` migration adds product storage. `20261122130000-hr-product-access-cutover.js` adds a pending checkpoint and nullable legacy role references for membership-only identities/invitations. Neither migration backfills assignments. Production and serverless readiness refuse traffic until the explicit cutover completes. This phase does not authorize applying any command to an application database.

For a separately authorized deployment, drain old HR enrollment and role writers, apply versioned schema migrations, then use explicit database/schema arguments:

```sh
node scripts/migrate-product-access.js --dry-run --database-url "$CUTOVER_DATABASE_URL" --schema "$CUTOVER_SCHEMA"
node scripts/migrate-product-access.js --apply --database-url "$CUTOVER_DATABASE_URL" --schema "$CUTOVER_SCHEMA"
node scripts/migrate-product-access.js --verify --database-url "$CUTOVER_DATABASE_URL" --schema "$CUTOVER_SCHEMA"
```

The first apply transaction locks organizations in stable order, snapshots existing profiles/roles/configured workforce permission rows and personal grants, converts legacy roles to finite explicit grants, and creates legacy activations and assignments. Credentials, role/profile IDs, names, personal grants, invitation tokens and retained HR records are preserved. Known system roles retain template origin metadata for later explicit template adoption. No platform grants are created. Inactive memberships and archived/deleted profiles remain unavailable through live checks.

Repeat apply verifies the frozen snapshot without overwriting assignments, activation status or customized role grants/names. It does not enroll later profiles, restore revoked assignments, reactivate products or repair deleted authority records. Verify reports missing anchored records, unmanaged roles and invalid organization relationships; deliberate revocation, suspension and customization are valid. Keep old writers drained until the application that enforces products is serving requests.

For a fresh development database, use the isolated launcher in [the local testing procedure](phase3-implementation.md). It creates a random marked schema on an explicit disposable PostgreSQL URL, performs the prior tenancy/session migrations and the product dry-run/apply/apply/verify sequence, and supplies reserved `.test` accounts. It never loads application environment files or changes an application database:

```sh
node scripts/local-product-demo.js --prepare --database-url "$LOCAL_DEMO_DATABASE_URL" --config /tmp/stechad-local-product-demo.json
node scripts/local-product-demo.js --serve --config /tmp/stechad-local-product-demo.json
```

Organization creation and ordinary membership invitations create no HR profile or assignment. Membership-only identities may have a null legacy `User.role_id`. Explicit HR invitations and public Talent enrollment remain deliberate HR workflows, requiring active HR activation and the shared assignment writer; an older invitation cannot undo a revoked assignment. Restoring membership retains its separate assignment state. Organization owners/admins may deliberately assign themselves any supported HR role through the audited product API; activation and platform provisioning assign nobody.

Managed `Role.permission_keys` plus retained additive personal workforce grants are authoritative. Surface and resource capabilities are the finite catalog returned by product management. No managed role has a wildcard, and a system role key does not bypass edited grants. Employment persona still controls attendance exclusions, invoice/profile business rules and URLs. Legacy role/matrix endpoints write the same role grants; the matrix reads actual managed settings, including Super Admin. Changes to its Super Admin column require HR role-management capability. Startup reseeding preserves managed names, descriptions and grants.

Assignment changes and product suspension disconnect affected organization/member HR sockets after commit. Every event, recipient delivery, repository operation and file-signing request also checks current product authority. Scheduled attendance and holiday work skip unavailable products/assignments. Global sessions and unrelated organizations/devices survive HR revocation. Already issued storage URLs retain their bounded expiry (one hour for explicitly requested recruitment links; other existing helpers default to seven days); issuing new URLs is denied immediately after revocation.
