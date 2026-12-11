# Backend Architecture

## Overview

The backend is a modular Express monolith. REST APIs and Socket.IO run on the same Node.js HTTP server, use the same JWT identity model, and persist data through Sequelize to PostgreSQL.

```mermaid
flowchart LR
    C[Web client] -->|HTTPS / JSON| E[Express API]
    C <-->|Socket.IO| S[Realtime chat]

    subgraph Node[Node.js backend]
        E --> M[Security, CORS, rate limit, parsing]
        M --> R[Domain routes]
        R --> A[JWT, role and permission checks]
        A --> CT[Controllers]
        CT --> U[Domain utilities]
        S --> CP[Chat policy and events]
        CP --> U
        CT --> ORM[Sequelize models]
        U --> ORM
    end

    ORM --> DB[(PostgreSQL)]
    CT --> GCS[Google Cloud Storage]
    CT --> MAIL[SMTP email]
    CT --> ZOHO[Zoho Books]
    CT --> GEO[Geoapify]
    E --> OAUTH[Google OAuth]
```

## Request flow

1. `server.js` applies Helmet, CORS, compression, rate limiting, and body parsing.
2. A route under `/api/*` validates input and applies authentication or authorization middleware.
3. The controller coordinates the use case and calls Sequelize models or a domain utility.
4. Sequelize reads or writes PostgreSQL. Uploads are streamed to Google Cloud Storage and exposed with signed URLs.
5. Chat and notification changes are also published to authenticated Socket.IO user rooms.

## Main modules

| Area | Routes | Main responsibility |
|---|---|---|
| Identity | `/api/auth` | Signup, login, refresh tokens, invitations, password flows, Google OAuth |
| Talent | `/api/talents` | Onboarding, profiles, jobs, applications, assigned projects |
| Project management | `/api/pm`, `/api/jobs`, `/api/applications`, `/api/projects`, `/api/interviews` | Job publishing, hiring workflow, project assignment and interviews |
| HR administration | `/api/admin`, `/api/analytics`, `/api/export` | Organization HR workforce data, roles, settings, reporting and exports |
| Platform | `/api/platform`, `/api/organizations`, product/billing routes | Explicit internal authority, memberships, product catalog and subscription management |
| Workforce | `/api/staff` | Attendance, leave, expenses, invoices, KPI appraisals, holidays and profiles |
| Messaging | `/api/chat`, `/api/notifications`, Socket.IO | Direct/group chat, membership, message state and realtime notifications |
| Supporting features | `/api/upload`, `/api/referrals` | Managed uploads, referrals and rewards |

Swagger UI is served at `/api-docs`; health checks are available at `/api/health` and `/`.

## Data architecture

`User` is global identity. `OrganizationMembership` connects it to organizations; `HRProfile` owns employment and organization-specific role data. `Role` identities are retained for explicit HR product assignments; Talent, ProjectManager and Admin are organization-owned persona records. Platform grants and commercial subscriptions are independent of organization administration and HR role names.

```mermaid
erDiagram
    USER ||--o{ ORGANIZATION_MEMBERSHIP : joins
    ORGANIZATION ||--o{ ORGANIZATION_MEMBERSHIP : contains
    ORGANIZATION_MEMBERSHIP ||--o| HR_PROFILE : owns
    ROLE ||--o{ HR_PROFILE : assigns
    USER ||--o| TALENT : extends
    USER ||--o| PROJECT_MANAGER : extends
    USER ||--o| ADMIN : extends
    DEPARTMENT ||--o{ HR_PROFILE : contains
    HR_PROFILE ||--o{ HR_PROFILE : manages

    USER ||--o{ JOB : posts
    JOB ||--o{ APPLICATION : receives
    TALENT ||--o{ APPLICATION : submits
    PROJECT_MANAGER ||--o{ PROJECT : manages
    TALENT }o--o{ PROJECT : assigned_to
    JOB ||--o{ INTERVIEW : relates_to
    TALENT ||--o{ INTERVIEW : attends

    USER }o--o{ CHAT : participates
    CHAT ||--o{ MESSAGE : contains
    USER ||--o{ MESSAGE : sends
    USER ||--o{ NOTIFICATION : receives
    USER ||--o{ CHAT_USER_STATE : owns

    USER ||--o{ ATTENDANCE : records
    USER ||--o{ LEAVE_REQUEST : requests
    USER ||--o{ EXPENSE_CLAIM : submits
    USER ||--o{ INVOICE : submits
    USER ||--o{ KPI : receives
    KPI ||--o{ KPI_APPRAISAL : contains

    USER ||--o{ REFERRAL : creates
    REWARD ||--o{ USER_REWARD : grants
    USER ||--o{ USER_REWARD : receives
```

Chat membership is stored through `ChatParticipants`; `ChatUserState` stores each participant's personal clear/delete and read boundaries. The `talent_project` join table stores Talent-to-Project assignments.

## Security and permissions

- Managed access tokens identify a live global device session. HR authentication additionally revalidates active organization membership, product activation, subscription eligibility, assignment, HR profile and role.
- Managed HR roles use explicit finite permission keys; role/persona names determine compatible navigation, never universal authority. Historical compatibility fixtures deliberately select their legacy mode.
- Workforce actions use the canonical grant resolver and retained additive personal grants. Platform operations require separate live platform permission and recent session-bound MFA.
- Chat applies its own centralized contact, membership, posting, and visibility policies to both REST and Socket.IO operations.
- Multer validates uploads in memory and enforces a 2 MB limit before storage in GCS.

## Realtime and background processing

- Socket.IO authenticates the connection with JWT, tracks online users, and uses organization-qualified personal/chat rooms plus separate identity/session rooms; every recipient and tenant action is revalidated.
- Chat events include sending, typing, read receipts, presence, membership updates, and notification changes.
- Holiday notification and attendance auto-close schedulers start after database initialization.

## Database startup and migrations

Startup follows this order:

```mermaid
flowchart LR
    A[Authenticate PostgreSQL] --> B[Reconcile role storage]
    B --> C[Reconcile chat storage]
    C --> D[Run pending Umzug migrations]
    D --> E[Verify chat and roles]
    E --> F[Seed default rewards]
    F --> G[Start schedulers and HTTP server]
```

Versioned Sequelize migrations live in `migrations/` and are recorded in `SequelizeMeta`. The role and chat reconcilers are idempotent compatibility steps for fresh and upgraded installations. Automatic `sequelize.sync()` is currently disabled, so schema changes should be delivered as migrations.

## Code layout

| Path | Purpose |
|---|---|
| `server.js` | Application composition, middleware, routes, Socket.IO and startup |
| `routes/` | HTTP contracts and endpoint-level middleware |
| `controllers/` | Use-case orchestration and response formatting |
| `models/` | Sequelize entities and associations |
| `utils/` | Chat, notifications, roles, schedulers and external-service helpers |
| `middleware/` | Authentication, authorization, validation and uploads |
| `migrations/` | Transactional schema and stored-value changes |
| `seeders/` | System roles, super admin and default rewards |
| `templates/` | Transactional email templates |
| `test/` | Node and PostgreSQL integration tests |

## Integrated account and workforce controls

`controllers/userManagementController.js`, `utils/userLifecycle.js` and `utils/audit.js` own the soft-deletion lifecycle, audit storage, session versions, personal clock-out and sound settings, location consent transactions, reporting-manager provenance, delegated management APIs and notification broadcasts. `utils/permissions.js` is the shared permission catalog and resolver. Audit hooks are installed after migrations; model mutations and audit inserts share a transaction, and notification publication runs after commit.


## Phase 6 HR module ownership

`modules/hr/index.js` is the composition entry for existing HR HTTP routes, Socket.IO initialization and HR schedulers. Identity, organization/product management and application-owned billing remain independently composed in `server.js`; route URLs and the one Sequelize registry are unchanged. Public recruitment and HR invoices/projects remain HR concepts.

`services/hrModels.js` exposes an explicit frozen set of scoped HR model facades, preserving existing model/role identifiers and query behavior. It no longer exports raw global/platform/billing records or public unwrap helpers. This is a developer dependency boundary, not an ORM sandbox: trusted infrastructure retains the raw registry for explicit audited operations. Product controllers use this facade; HR serialization lives in `modules/hr/identity.js` rather than importing the identity controller and initializing its Google strategy. Public Talent enrollment uses `modules/hr/enrollment.js` under the existing identity validation and transaction semantics.

`modules/hr/features.js` owns commercial feature keys, metering and table/route/file mappings. Middleware, billing, repositories and files consume it; grants remain separate in `services/hrProductPermissions.js`. The actual `talent_project` association now maps to `hr.projects`, including direct tenant-repository access. HTTP, sockets, files and scheduled jobs retain their existing live checks and transaction/after-commit ordering. No schema migration or API response change is introduced.

The frontend sibling now uses npm workspaces and Turborepo with customer/platform-admin apps and shared UI/identity packages, composed for the same origin. Its root `DESIGN.md` is the sole UI design and interaction reference.
