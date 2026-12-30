import type { DocArticle } from '../registry';

export const developmentProcessArticle: DocArticle = {
  slug: 'development-process',
  title: 'Engineering process, quality assurance & release governance',
  section: 'architecture-security',
  summary:
    'How 1Squared designs, tests, audits (including independent Claude Code verification on develop), and releases software safely across isolated branches and deployment rings.',
  updated: '2026-12-30',
  body: `
For a law firm, a software update cannot be a leap of faith. 1Squared is engineered around a **Zero-Trust, Architecture-First Software Development Lifecycle (SDLC)** where every change passes through **six independent quality and security gates** before reaching live production.

> **Core governance principle**: No engineer or AI tool can commit directly to \`develop\` or \`main\` (live), and the system that writes code never approves its own work unchallenged. Every release undergoes automated two-tenant isolation testing and an independent **Claude Code** architecture and security audit on \`develop\` before promotion to live.

## 1. The six quality gates from idea to live production

\`\`\`
[Gate 1: ADR & Classification]
       ↓
[Gate 2: Isolated Feature Branch (feat/*) + Synthetic Data Only]
       ↓
[Gate 3: GitHub Actions Platform CI + Two-Tenant Isolation Suite]
       ↓
[Gate 4: Staging Integration on develop]
       ↓
[Gate 5: Independent Claude Code Senior Developer & Security Audit]
       ↓
[Gate 6: Expand-Then-Contract Migration & Ring-Based Release to main]
\`\`\`

## 2. Step-by-step engineering lifecycle

### Gate 1: Architecture-first design & change classification
Before a single line of production code is written, every change is classified under the Platform Architecture Standard and any structural feature requires a formal **Architecture Decision Record (ADR)** in \`docs/decisions/\`:

| Change Class | Mandatory Engineering Requirements |
| --- | --- |
| **Core Feature** | Formal ADR, two-tenant isolation tests, reversible migration plan, user & admin documentation |
| **Core Extension Point** | Versioned API contract in \`@platform/core/api\`, contract tests, backward-compatibility guarantee |
| **Configuration Option** | JSON Schema entry in \`tenant-config.schema.json\`, safe default value, runtime validation |
| **Client Extension** | Isolated in the firm’s private repository (\`client-<firm>/\`), manifest permission review, sandbox timeout tests |
| **Client Configuration** | Validated against the tenant JSON Schema before deployment |
| **Infrastructure** | Declarative Bicep (\`core/infra/\`) only, with cost and security review |

### Gate 2: Isolated feature branches & 100% synthetic test data
- **Branch Isolation**: All development takes place on isolated branches (\`feat/*\`, \`fix/*\` and \`chore/*\`), with roadmap slices on \`s0-NN-short-name\` branches as set out in \`docs/roadmap/stage-0-plan.md\`. Each slice is one Pull Request to \`develop\` and updates the backlog (\`docs/roadmap/feature-list.md\`) in the same Pull Request. Direct pushes to \`develop\` or \`main\` are blocked.
- **11 Immutable Architecture Rules**: Enforced via \`AGENTS.md\` and \`CLAUDE.md\`—prohibiting client-specific code in the core, requiring all data access to use a token-derived \`TenantContext\`, banning secrets in code or config, and requiring every change to create or update the relevant pages in **Help & documentation** in the same Pull Request (Rule 11).
- **Zero Real Client Data in Dev/Test**: Engineers never develop or test with real client PII. All development uses purpose-built synthetic law firm fixtures (*Not A Law Firm LLP* and *Pembroke Vaughan*) confined to \`data/\` and \`src/seed/\`. In Platform CI, \`scripts/verify-invented-fixtures.mjs\` verifies that seed fixtures use only RFC 2606 domains and Ofcom drama telephone numbers, while \`scripts/verify-no-demo-literals.mjs\` scans git-tracked product code under \`src/components/\` and \`src/domain/\` to ensure no demo firm names, seed person/organisation names, matter numbers, record IDs, or fake \`"Sanctions & PEP: Clear"\` statuses appear in product code.
- **Per-Tenant PostgreSQL 16 & Deterministic Seeding**: Every workspace screen loads only the records that the signed-in user is permitted to see, while duplicate and conflict previews run on the server as details are typed and Help pages load without querying firm data, so large firms stay fast. Overdue quotes are evaluated safely without modifying data when viewed and are marked expired automatically each day by the scheduled background task; technical implementation details live in the platform developer documentation. A fresh tenant database always starts clean until seeded explicitly from **Administration → Demo data**.

### Gate 3: Automated Platform CI & adversarial two-tenant isolation tests
Every Pull Request targeting \`develop\` or \`main\`, and every push to \`main\` or \`develop\`, triggers the automated **Platform CI** workflow (\`.github/workflows/ci.yml\`). To keep checks fast without removing any protection, Platform CI runs independent jobs in parallel:
1. **Static Checks & Unit Tests**: Runs secret scanning, infrastructure template checks, strict TypeScript type-checking (\`tsc --noEmit\`), linting, synthetic-data checks, and fast tests that do not need a database.
2. **Database Tests Across Three Parallel Machines**: Splits the PostgreSQL-backed unit, contract, and adversarial two-tenant isolation tests across three separate test machines running at the same time. Each machine provisions two isolated firms (*Tenant A* and *Tenant B*) and tests cross-tenant record reads, updates, deletes, and forged sign-in claim injection.
3. **Production Build & Container Smoke Tests**: Verifies the immutable production build (\`npm run build\`), scans the browser bundle to make sure no keys are leaked, and tests both the web application container and the PDF converter container.
4. **Browser Role Journey Smoke Tests (\`npm run e2e\`)**: Runs Playwright browser tests against a production \`next start\` server across the eight seeded roles.
5. **Final Gate Check**: Fails unless the static checks, all three database test shards, and the production build and container checks all passed (the browser role journey tests run in parallel as their own separate check). It also confirms that every test file in the repository ran exactly once (no test was missed or run twice), that no test stalled, and that no new nested database connection appeared outside the reviewed test-only list.
6. **Framework & Dependency Security Patching**: Security advisories (such as Next.js runtime advisories) are patched on isolated \`fix/*\` branches and verified across the full Platform CI and Playwright role-journey suite before promotion.

**Running PostgreSQL-backed tests**: Database test files share one local PostgreSQL instance, so run Vitest serially for database tests (while pure unit tests that do not touch the database run one file at a time in their own job without a database via \`--project unit\`); running several database Vitest processes at the same time can cause deadlocks. Tests that reset demo data should find new audit entries by time window (\`auditEntriesWrittenSince\`), not by \`AU-…\` number, because a demo reset restarts the audit sequence. Every mutation and its firm audit entry commit atomically inside a single tenant-scoped transaction. The main firm workflows reuse that single open connection rather than opening a second concurrent connection to the same tenant, and an automated single-connection test checks key workflows (matter saving, enquiry conversion, leaver handover, key dates, billing requests, automatic tasks, and information barriers) on every run against pool starvation. In Platform CI, tests connect through PgBouncer in transaction pooling mode and record diagnostic summaries of slow tests, connection pool pressure, and nested connection attempts (restricted in code to test environments so they can never be enabled in production). The automated test databases also turn off PostgreSQL's just-in-time query compiler to match the Azure database servers and prevent intermittent slow test runs.

### End-to-end tests
Browser-level role journey smoke tests live in \`e2e/\` and are configured in \`playwright.config.ts\` (\`npm run e2e\`). Before each run, \`e2e/global-setup.ts\` restores \`data/seed-not-a-law-firm.json\` into the per-tenant PostgreSQL database via \`importFirmStoreModulesToPostgres\` and mints HMAC-SHA256 signed \`onesquared_entra_session\` cookies in test code only (never via a sign-in bypass in product code).

The suite covers the eight roles with seeded holders in *Not A Law Firm LLP*:
- **Fee earner** (\`P-000002\` — Dafydd Evans)
- **Partner** (\`P-000001\` — Rhian Morgan)
- **Legal secretary** (\`P-000010\` — Nia Edwards)
- **Enquiries coordinator** (\`P-000042\` — Lowri Ellis)
- **Finance** (\`P-000009\` — Gethin Powell)
- **Risk and compliance** (\`P-000003\` — Bethan Rees)
- **Managing partner** (\`P-000038\` — Gethin Lloyd)
- **Admin** (\`P-000004\` — Huw Pritchard, tested both with \`mfaVerified: true\` and \`mfaVerified: false\`)

*(Note: \`supervisor\` and \`intake\` have no dedicated seeded holder in \`data/seed-not-a-law-firm.json\` and are covered by the unit RBAC suite.)*

Each role journey verifies:
1. Home loads without runtime errors and displays the expected active Home role.
2. The navigation menu shows only the areas allowed for that role.
3. One primary end-to-end journey for that role succeeds (such as opening a matter workspace, saving a draft enquiry, or opening the Finance, Risk, or Admin workspaces).
4. An unauthorised page or navigation item is hidden or refused (including redirecting away from Administration unless signed-in multifactor verification is present).
5. Creating a new contact or enquiry displays live duplicate warnings and preliminary conflict hits checked on the server.

### Gate 4 & Gate 5: Staging on \`develop\` & independent Claude Code audit
To eliminate single-perspective blind spots, 1Squared enforces an adversarial **Builder vs. Auditor** model combining distinct AI systems with human principal oversight:

- **Automated Pull Request Review (\`claude-review.yml\`)**: Every Pull Request is automatically inspected against the 10 Architecture Rules.
- **Pre-Release \`develop\` Audit with Claude Code**: Once features are integrated into the \`develop\` staging branch—and before they are ever pushed to \`main\` (live)—**Claude Code** is run as an independent Senior Developer and Principal Architecture Reviewer across the \`develop\` branch to verify:
  - Zero client-specific identifiers, branches, or credentials exist in the core.
  - Every API route, database query, cache key, and background job enforces \`TenantContext\` from the verified token only.
  - Both [deployment models](/docs/deployment-and-security) (Model B Hosted Cloud and Model A Client Self-Hosted Azure) work identically.
  - Edge cases, error handling, and permission boundaries are thoroughly covered by tests.

### Gate 6: Reversible migrations & ring-based production rollout
- **Expand-Then-Contract Migrations**: Database migrations (\`core/src/tenancy/migrations/\`) are tracked per tenant, strictly additive/backward-compatible, and paired with tested \`down\` rollback scripts.
- **Controlled Deployment Rings**:
  - **Ring 0**: 1Squared internal validation tenant.
  - **Ring 1**: Pilot / Training environment built from semantic release tags (\`vX.Y.Z\`).
  - **Ring 2**: Live production rollout across hosted tenants (and signed container + Bicep release for self-hosted firms).

## 3. Client presentation blueprint (6 slides)

When presenting 1Squared’s development and release governance to a law firm’s Risk Committee, CIO, or Managing Partner:

1. **Slide 1 — Built for Legal-Grade Reliability**: Overview of the 6 mandatory quality gates from ADR design to ring-based live release.
2. **Slide 2 — Architecture-First Design**: How ADRs, the 10 Architecture Rules, and 100% synthetic test fixtures protect confidentiality from day one.
3. **Slide 3 — Automated Two-Tenant Security Testing**: How every commit must pass adversarial cross-tenant tampering and forged-claim tests in GitHub Actions.
4. **Slide 4 — Independent Multi-Model AI Audit ("Builder vs. Auditor")**: How **Claude Code** independently audits the \`develop\` branch against our architecture and security standards before any release is promoted to live.
5. **Slide 5 — Zero-Downtime Upgrades & Rollback Safety**: Expand-then-contract database migrations, schema-validated customisations, and ring rollouts.
6. **Slide 6 — Governance Summary Checklist**: Due-diligence matrix covering branch protection, ADRs, isolation gates, independent Claude Code review, synthetic data privacy, and reversible releases.
`,
};
