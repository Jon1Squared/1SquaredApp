# Stage 0 plan: Foundations and hardening

| | |
|---|---|
| Status | **Complete.** Exit criteria met (some with recorded caveats) and signed off by the product owner on 22 November 2026. See [stage-0-exit-report.md](stage-0-exit-report.md). |
| Baseline | `fix/testing-fixes`, commit `a0a5534` (6 November 2026) |
| Exit baseline | `develop` at `b3bcce1` (22 November 2026), deployed to the Azure demo |
| Backlog | `docs/roadmap/feature-list.md` (IDs in this plan refer to it) |
| Standard | Platform Architecture Standard, especially sections 8, 9 and 14 |

## 1. Goal

Make what already exists safe, tenant-isolated and shared, so that stages 1 to 5 build on solid ground and no real client data is at risk.

Stage 0 adds no new user-facing features, apart from the registers engine and the search and notification improvements that later stages depend on.

## 2. Exit criteria

Outcome: all criteria met, six with caveats (S2, S4, O2, O5, O7 and H2). See [the exit report](stage-0-exit-report.md), section 2.

Stage 0 is done when every statement below is true and has been confirmed by re-running the status review.

**Safe**
- All High bugs (B1, B3, B4, B5, B7, B9, B10, B11, B12) and B8 are fixed, each with a regression test.
- No secrets in the repository or the browser bundle. The Ideal Postcodes key has been rotated *(agreed exception for Stage 0 exit, product owner, 18 November 2026 — standing conditions in §8 continue to apply)*, and CI secret scanning blocks new secrets (P5).
- Every server action and API route declares the permission it requires, and a guard test fails the build if one does not (P1).
- Finance data reaches only people with a finance permission, and every firm-wide roll-up excludes restricted matters (P4).
- No demo branches or fabricated statuses in product code. Demo content exists only as seed data loaded into a demo tenant (P6).
- Every tenant setting in the schema is applied at runtime or removed (P7).

**Solid**
- Every module reads and writes through a tenant-scoped repository backed by a real database per tenant. The JSON store is used only to seed dev and demo tenants, and ADR 0001 is superseded (P2).
- PMS data is tenant-scoped (P3).
- Two-tenant isolation tests cover every module (P8).
- A tenant-aware scheduler runs key date reminders and retention jobs (P9).
- The app runs on Azure Container Apps (D1). Bicep provisions the Container Apps environment, the database, Application Insights and the PDF converter (P12).
- A demo tenant, loaded from seed data, supports sales demos (D5).
- Email is sent through one `EmailSender` interface; the demo tenant sends real email from a 1Squared.co.uk mailbox, only to allowed recipients (D9).

**Shared**
- Items 28 to 32 meet the Completed bar, including tests (P10) and help (P11).
- The registers engine (31) is in the core, with sign-offs migrated onto it as its first consumer.

## 3. Scope

**In scope:** items 28 to 32; P1 to P12; bugs B1, B3, B4, B5, B7, B8, B9, B10, B11 and B12.

Stage 0 delivers everything listed under "What’s missing" for items 28 to 32, so that each meets the Completed bar. That includes the work-type behaviour (29), negotiated rates and CFA/DBA (30), and Teams delivery and digests (32). Section 5a maps every stage 0 backlog row to its slices.

**Out of scope:** new features from stages 1 to 5. B2 and B6 stay in stage 1, although B6 becomes simple once matter numbers come from a database sequence (slice S0-16). Undertakings, complaints and the other registers are built on the engine in stages 2 and 3, not here.

**Before the first hosted client (not stage 0; recorded so they aren't lost):**
- `azure-blob` document storage provider with short-lived user-delegation SAS tokens and Defender scan integration (Stage 0 exit decision D4 ([ADR 0008](../decisions/0008-document-storage-provider-abstraction.md)); removes the Stage 0 single-replica `local-fs` demo exception and unblocks `live` web deployment). Note: `core/infra/modules/tenant.bicep` currently names the Blob container from `tenantSlug` (`tenant-${tenantSlug}-${environment}`); before enabling `azure-blob`, enforce `tenantSlug === tenantId` or update Bicep to derive the container name from `tenantId` so it matches `expectedBlobContainerName(tenantId, environment)` (`core/src/tenancy/blobStorage.ts`).
- move hosted web compute from one Container App / container image per tenant ([ADR 0036](../decisions/0036-stage-0-per-tenant-hosted-web-app.md)) to shared multi-tenant web compute loading tenant configurations and extensions per request without per-tenant images, separating container readiness from single-tenant DB health checks (`/api/health/ready` currently probes only the process's configured tenant, `R618`; standard §7)
- build and publish one immutable container image from CI (`ci.yml`) and promote that digest across environments rather than per-environment manual `az acr build` runs (standard §2, §7)
- `B23` (Stage 1 item `46` / `E9` PDF converter hardening): add a Key Vault-backed shared-secret authentication header on internal `ca-pdf` `POST /convert` requests (`DOC_CONVERTER_URL` is VNet-internal in `snet-aca`, so any app in the Container Apps environment can reach `/convert` without an application-level secret today)
- `B24` (Stage 1 item `46` / `E9` PDF converter reproducible builds): pin the `docker/pdf-converter/Dockerfile` base image by SHA-256 digest and replace unpinned `apt-get upgrade` with pinned package versions for reproducible container builds
- add an ESLint / CI rule enforcing that client extensions import only from `@platform/core-api`, and extend the client-name check to cover tenant slugs and `.bicep` / `.bicepparam` files such as `demo.bicepparam` (standard §4)
- add `description` to the 116 schema properties and `default` to the 83 leaf properties missing them in `core/schemas/`, enforced by a schema lint test (standard §5)
- per-tenant backup and restore, tested (standard 8.9)
- offboarding process (8.10)
- per-tenant rate limits (8.12)
- per-tenant encryption keys (8.5)
- break-glass emergency access procedures and controls for platform staff (standard §9)
- audit entries for every interactive sign-in and every data/report export (standard §10)
- release tags and a `training` environment (standard §11)
- automated dependency vulnerability scanning and static analysis in CI (standard §12)
- runbooks, per-tenant Cost Management budgets, and per-tenant operational dashboards (standard §13)
- an independent penetration test (8)
- confirmation of the compliance defaults (wording and checklists) and client bank details before the first live client (Stage 1 exit decision D2)
- `B26` (sign-out that also ends the Microsoft Entra ID session)
- `B27` (5-year post-relationship CDD evidence retention and disposal job)
- `B29` (non-draft `matter_number` unique constraint)
- `B32` (remaining deferred Stage 1 pre-hosted-client hardening recorded in `feature-list.md`)
- `B34` (Release N+1 contract migration dropping the 20 deprecated float PMS columns)
- an install, upgrade and rollback runbook for single-tenant (client Azure) deployments
- `B43` (set PostgreSQL JIT to off explicitly in the Azure templates)

## 4. Decisions to make before building

Each of these gets a decision record in `docs/decisions/` before the slices that depend on it.

| No. | Decision | Recommendation or decision | Status | Needed before |
|---|---|---|---|---|
| D1 | Hosting platform. The standard confirms Azure Container Apps, but `main.bicep` provisions a Linux App Service. | **Container Apps**, as the standard says. Replace the App Service resources in Bicep. Use Container Apps jobs for scheduled work (D6) and a separate container app for the PDF converter. Shared platform resources and per-tenant resources become separate Bicep modules. [ADR 0024](../decisions/0024-azure-container-apps-hosting.md). | Decided | S0-13 |
| D2 | Permission enforcement pattern | One helper (for example `authorize(actor, permission, resource?)`) used by every server action and route, plus a registry mapping each action to its permission. A guard test enumerates exports and fails on any undeclared action. Start the guard with a baseline list of known gaps that can only shrink. [ADR 0025](../decisions/0025-permission-enforcement-pattern.md), building on ADR 0010. | Decided | S0-02 |
| D3 | Persistence and migration | Postgres database per tenant (already confirmed). One repository per module behind the tenant-scoped data layer. Because there is no live client data yet, cut over module by module with a one-off import from the JSON store, rather than dual-writing. Revised 9 Nov 2026: shared hosted server with a platform-managed key (recorded exception to standard 8.5; dedicated server for any tenant needing its own key), Postgres role per tenant, migrations run as a job, the services layer becomes `async`, audit log moves with key dates, operations spanning modules move together, single-tenant restore runbook, in-memory simulation deleted. [ADR 0028](../decisions/0028-tenant-database-and-repositories.md). | Accepted | S0-14 |
| D4 | Finance data delivery | Take finance out of the app snapshot. Load it on demand through gated endpoints, so it never reaches someone without permission. Accepted: [ADR 0029](../decisions/0029-finance-data-delivery.md). | Accepted | S0-10 |
| D5 | Demo mode | **A separate demo tenant** loaded from seed data. Product components never check whether demo data is present. Unbuilt features show an honest empty state or are hidden. Until S0-17 the demo tenant is a separate non-live deployment. [ADR 0026](../decisions/0026-separate-demo-tenant.md). | Decided | S0-11a, S0-11b |
| D6 | Scheduler | Container Apps jobs on a timer (follows D1), running a tenant-aware job runner that iterates tenants and refuses to run a job without a tenant context, as the standard requires. Revised 9 Nov 2026: a tenant registry in core, a `guardedJob` wrapper with job-only permissions, a recorded exception to rule 4 limited to the job entry point, `job_runs` idempotency, hourly runs acting once per local day, two-tenant job tests, and jobs move only after their data is in Postgres. [ADR 0030](../decisions/0030-tenant-aware-scheduler.md). | Accepted | S0-19 |
| D7 | Registers engine design | Register types defined as configuration (fields, states, owner, due dates, optional approval rules, reminder schedule). One core implementation (`public.tenant_module_configs['registers']`, `public.register_records`, `public.register_transitions`, `public.register_reminder_states`) for records, lifecycle, optional approvals (no self-approval when an approval rule is configured; undertakings are created directly by fee earners without two-person approval, with `'undertaking:manage'` granted by default only to `fee_earner`, `supervisor`, `partner` and `managing_partner`), `register-reminders` (`'register:run_reminders'`) through the scheduler, and audit, plus `sign_off` migrated off `public.sign_offs` (retiring `'SO-000003'`). Extension points (`register.beforeCreate`, `register.beforeTransition`, `register.afterTransition`) for client-specific steps. Key dates stay separate for now and may move onto the engine later. [ADR 0032](../decisions/0032-registers-engine.md). | Accepted | S0-24 |
| D8 | Contact personas (Q1) | One canonical `PersonRecord` linked in different capacities per matter via `MatterPartyTaxonomy`; the relationship code (`CL`, `JC`, `CC`, `OP`, `CP`, `CO`, `TP`, `NO`) and capacity are chosen on each matter, with `'person_role'` (`'person_role.private_client'`) seeded cleanly in `Private client`, and conflict searches traverse all party links and capacities (`isStaffMatter` / `hasEthicalWall` redacted to non-permitted viewers). Single-transaction `executeMerge` keeps survivor links. [ADR 0033](../decisions/0033-contact-personas.md). | Accepted | S0-21 |
| D9 | Email delivery | **One `EmailSender` interface in the core, with adapters chosen per tenant in configuration** (credentials as Key Vault references): a dev catcher such as Mailpit for dev and test; Microsoft Graph sending app-only (certificate-authenticated via Key Vault) from a 1Squared.co.uk shared mailbox, restricted to that mailbox with Exchange Online RBAC for Applications, for the demo tenant and pilots; Azure Communication Services Email later for the hosted service (`acs` fail-closed placeholder in Stage 0); and Graph from the firm’s own mailbox for client-hosted installations. Non-live and demo tenants only send to an allow-list of recipients. Transactional `public.email_outbox` + `outbox-drain` job (`outboxContentRetentionDays`) and `GraphAppTokenProvider` RS256/token cache added by Accepted amendment. Teams delivery via ADR 0035. [ADR 0027](../decisions/0027-email-sender-interface.md). | Accepted | S0-26 |
| D10 | Fee arrangements model | Rates resolved in a fixed 4-tier order via `resolveApplicableRates`: `public.matter_rate_overrides`, then client (`organisation`) row in `public.client_rate_overrides`, then `client_group` row in `public.client_rate_overrides`, then department/grade rate card (`'RATE_OVERRIDE_DATE_OVERLAP'` rejected). Money stored in integer minor units in `core/src/domain/money/index.ts` (`roundHalfAwayFromZeroFromBasisPoints` in `BigInt`) with configurable `matterCosts.vatRatePercent` and immutable costs/quote snapshots. CFA and DBA added as fee bases, with statutory caps shipped in `core/src/domain/costs/statutory-fee-caps.json`, validated in `matterCosts.feeArrangementCaps` (`workTypeCapOverrides` up to `statutoryMax`, no relaxation), and fail-closed (`FEE_CAP_CATEGORY_UNMAPPED`, `FEE_CAP_BASE_MISMATCH`, `FEE_CAP_EXCEEDED_*`). [ADR 0034](../decisions/0034-fee-arrangements-and-caps.md). | Accepted | S0-28a, S0-28b |
| D11 | Teams delivery and digests | Digests: scheduled `notification-digests` job (`guardedJob`, `'notification:send_digests'`, `08:00` local `tenantConfig.timeZone`, `job_runs` + `digest_sent_at`) builds a per-user daily or weekly summary (default `daily_digest` per S4) of unread notifications, tasks due and key dates, respecting `public.user_notification_preferences` (12 exact `NotificationKind`s) and sending via `public.email_outbox` / `EmailSender`. Teams: activity-feed notifications via Microsoft Graph (`TeamsActivity.Send`) resolved by `recipientPersonId` -> `entraObjectId`, behind per-tenant `TeamsNotifier` (`integrations.teams`, default `disabled`) writing to `public.teams_activity_outbox` drained by `outbox-drain` with allow-list and content-scrubbing rules. Amends ADR 0027 pt 5 (“Teams delivery later”). [ADR 0035](../decisions/0035-digests-and-teams-delivery.md). | Accepted | S0-29 |
| D12 | AI provider choice for matter extraction | Add `anthropic` to `integrations.aiProviderChoice` (additive; default stays `disabled`). AI matter extraction runs only when `featureFlags.enableAiMatterExtraction` is true **and** `aiProviderChoice === 'anthropic'`. `azure_openai_uk` stays reserved for a UK-resident option. [ADR 0031](../decisions/0031-ai-provider-choice-anthropic.md). | Decided | S0-06 |

All decision records in this table (`D1`–`D12`, ADRs `0024`–`0035`) plus [ADR 0036](../decisions/0036-stage-0-per-tenant-hosted-web-app.md), foundational ADRs `0002`–`0003` and `0005`–`0023`, and [ADR 0037](../decisions/0037-extension-api-v2-least-privilege-config-context.md) are Decided or Accepted ([ADR 0029](../decisions/0029-finance-data-delivery.md) Accepted 8 November 2026; [ADR 0004](../decisions/0004-document-permissions-and-finance-view.md) Superseded by Accepted ADRs `0010`–`0015`; [ADR 0001](../decisions/0001-shared-repo-and-transitional-store.md) Superseded by Accepted ADRs `0028` and `0026`; foundational ADRs `0002`–`0003` and `0005`–`0023` Accepted 20 November 2026 under Stage 0 exit decision D7 (foundational ADRs) in [docs/decisions/](../decisions/); [ADR 0037](../decisions/0037-extension-api-v2-least-privilege-config-context.md) **Accepted (21 November 2026)** under Stage 0 exit decision D8 (ADR 0037)). Any future or amended decision record is approved before the slice that depends on it is built.

## 5. Phases and slices

Each slice is one pull request on its own branch named `s0-NN-short-name` (for example `s0-03-lock-down-approvals`), targeting `develop`. CI runs on `s0-*` branches from S0-01 onwards. Detailed slice plans are kept in [`slices/`](slices/). Every slice must meet the section 14 definition of done: tests (two-tenant where it touches data), help updated where users are affected, and `feature-list.md` updated in the same pull request.

Size is relative: S is up to a day, M is a few days, L is a week or more.

### Phase 0A: Make it safe

Do these first, in this order (S0-27 sits between S0-02 and S0-03). S0-01 should happen today. S0-08 and S0-11a have no dependencies and can run alongside the permission slices.

| Slice | Work | Backlog IDs | Size | Depends on |
|---|---|---|---|---|
| S0-01 | Rotate the Ideal Postcodes key; move it to Key Vault behind a server-side lookup route. Read the key only from the server-side setting `IDEAL_POSTCODES_API_KEY`: no `NEXT_PUBLIC_` variant and no fallback in code. Remove `apiKeyOverride` from the extraction route and clear any key saved in browsers; add the two Key Vault references to `main.bicep`; add secret scanning to CI; run CI on `s0-*` branches. | P5 | S | Manual: key rotation |
| S0-02 | Permission helper, action-to-permission registry and guard test, with a baseline of current gaps. Decision record D2. | P1 | M | – |
| S0-27 | Role journey smoke tests: Playwright tests that sign in as each built-in role (test-only sign-in: a Playwright global setup mints a signed session cookie with a test-only `AUTH_SECRET`; no sign-in bypass in product code) and walk its main journeys, run in CI. The safety net for S0-03 to S0-07. | P10 | M | S0-02 |
| S0-03 | Lock down destructive and approval actions: clear and reset data (admin, MFA, non-live only, audited); approve and discuss sign-off (permission, matter access, assigned partner, no self-approval); enquiry anonymisation (permission, retention check always applied). Person save (B11): reject `roles`, `permissionOverrides`, `appRole`, `employeePermissions` and `documentPermissions` in `savePersonRecord` (they change only through the RBAC actions, with self-escalation checks), require create or edit permission for contact changes and `employee:edit_core` whenever employee status, role, department or employment changes. Ethical walls (B12): `canAccessMatter` in the core treats `hasEthicalWall` as restricted even when the allow-list is empty (fail closed), with two-tenant and tampered-ID tests. | P1, B3, B11, B12 | L | S0-02, S0-27 |
| S0-04 | Admin saves: teams, lists, custom fields, picklists, org structure, enquiry and task settings, matter costs config, party taxonomy, PMS links. All require admin permissions and MFA. | P1, E8 | M | S0-02 |
| S0-05 | Record actions: task save and reassign; task comments (matter access); enquiry create, edit, assign, close and reopen permissions; merge and party relationships; leaver reassignment (permission, confirm leaver, respect restricted matters, re-permission SharePoint folders, audit each moved record). | P1, B8, B9, item 13 | L | S0-02 |
| S0-06 | AI extraction route: require create permissions, never create employees, apply `aiProviderChoice` and `enableAiMatterExtraction`. Record which data goes to which AI provider for each tenant (standard section 10) in a help article and the configuration notes. | B10, P7 | M | S0-02 |
| S0-07 | Conflict fixes: quote conversion runs the full conflict check and blocking rules; enquiry conversion checks `matter:create` before creating records and records a decision for new organisations; the search covers instructing and billing contacts and a person’s organisation links, in **both** conflict searches (`searchMatterConflicts` in `src/domain/matterConflicts.ts` and `runEnquiryConflictSearch` in `src/domain/enquiries.ts`), and records what was searched. | B5, B7, item 1a | M | S0-02 |
| S0-08 | Risk assessment: keep the wizard answers on save and score risk on the server, with tests for new and edited matters. | B1, item 4 | M | – |
| S0-09 | Merge: repoint every reference in one operation, with tests for each record type: matters (client person and organisation, `additionalClientIds`, instructing, billing and referrer contacts, parties, conflict record party links), enquiries, quotes, tasks, PMS links, person–organisation links (de-duplicated), organisation `relationshipPartnerId`, generated documents and document links (including the tenant document repository), and notes. Refuse to merge employee records. Keep the merged-away record as a tombstone (`mergedIntoId`) so old links and audit entries still resolve. | B4, item 28 | L | S0-05 |
| S0-10 | Finance gating: finance out of the snapshot (D4); gate on `finance:view` and `finance:view_matter`; remove the hard-coded `canViewFinance: true`; filter the four firm roll-ups for restricted matters. | P4 | M | S0-02 |
| S0-11a | Remove demo content from product code (D5), one branch with one commit per area: Home, matter profile, person and organisation profiles, search and domain, and the CI check. Remove fake compliance statuses and the hard-coded firm name; add a CI check for demo literals. | P6 | L | – |
| S0-11b | Demo tenant (ADR 0026): a seed command that loads demo data into a tenant, and a non-live demo deployment with demo mode and the email allow-list, so demos keep working. Becomes a tenant in the shared deployment after S0-17c. **Deployed and verified on Azure Container Apps (`rg-onesquared-demo-uksouth`, `ca-web-platform-demo`, `psql-platform-demo`, `caj-provision-demo`, `caj-migrate-demo`, `caj-seed-demo-demo`) on 15 Nov 2026.** | P6, P12, E9 | M | S0-11a; email allow-list arrives with S0-26 |
| S0-12 | Tenant settings: apply or remove each of the seven ignored settings; add a test that every schema key is used at runtime or marked reserved. | P7 | S | S0-06 |
| S0-30 | Employee identity binding (B13, [slice plan](slices/s0-30-employee-identity-binding.md)): changing an employee’s email needs `employee:edit_core` and is audited (with MFA required when adding or changing an address to a new value, and not when removing or deactivating one); sign-in links by email only within the tenant’s linking domains (new additive `rbac.identityMapping.emailLinking` settings), never to a privileged persona or an ambiguous address; two-tenant and role tests; help. Must land before the demo deployment and any real tenant’s onboarding. Updates `docs/runbooks/demo-deployment.md` (`--entra-map` or Admin → Users required for privileged personas) and `scripts/seed-demo-tenant.ts` (warns when run without `--entra-map` how many privileged personas remain unbound, naming no email addresses). | B13, P1, P8 | M | S0-03 |

**Checkpoint A:** re-run the status review for the 0A rows and update `feature-list.md`.

### Phase 0B: Make it solid

| Slice | Work | Backlog IDs | Size | Depends on |
|---|---|---|---|---|
| S0-13 | Infrastructure (D1, ADR 0024; [slice plan](slices/s0-13-container-apps-infrastructure.md)): split `main.bicep` into shared platform and per-tenant modules; replace App Service with a Container Apps environment and app; add PostgreSQL Flexible Server (explicit PgBouncer `TRANSACTION` pooling, separate `migrate` admin vs `NOINHERIT` `runtime` Managed Identities, optional dedicated server per tenant), Log Analytics, Application Insights with job failure/timeout alert rules, `migrate` / `store-import` / scheduler job definitions, Key Vault Private Endpoints (`keyVaultUri` outputs) and the internal PDF converter; cost tags per tenant. Second pull request (S0-13b, [slice plan](slices/s0-13b-telemetry.md)): `@azure/monitor-opentelemetry` telemetry with correlation and tenant IDs and no personal data (standard 13), bundled `dist/jobs/` entry points, `Dockerfile`, Key Vault tenant isolation test, and failing closed when `PLATFORM_ENVIRONMENT` is unset in production. | P12, P8 | L + M | Manual: Azure access |
| S0-14 | Replace the in-memory Postgres simulation with a real per-tenant database, environment tenant registry (`tenantRegistry.ts`), and migration runner (the simulation is deleted; [slice plan](slices/s0-14-tenant-database.md)). Migrations (`0001`–`0006`) run on direct port `5432` as `migrateIdentity` before a release takes traffic, while unmigrated tenants fail closed (`TENANT_SCHEMA_NOT_READY`). Add `TenantScopedRepository` running every read/write in a transaction with `SET LOCAL ROLE` over PgBouncer (`NOINHERIT` `runtimeIdentity` + per-tenant object privileges), **move Document Generation and Document Store metadata off the JSON store** (deleting both JSON sync bridges), add CI `postgres:16` + `pgbouncer` (`transaction` mode), and add `tenant-database-restore.md` and `store-cut-over.md`. Decision record D3. | P2, P8, item 10 | L | S0-13, S0-13b |
| S0-15 | Move key dates onto `TenantKeyDateRepository` at runtime, and move the append-only (`SELECT, INSERT`) audit log with them ([slice plan](slices/s0-15-key-dates-and-audit-log.md)), with record-scoped profile audit queries, so every moved module writes its audit entries in the same transaction as its data (ADR 0028). Unmoved JSON modules use a per-process async write lock (`storeLock.ts`) + per-record delta compensation and temporary Postgres audit adapter. Re-check S0-16 / S0-17a–c estimates after S0-15 (§7). | P2, P8 | L | S0-14 |
| S0-16 | Move people (`person_emails` all-address lookup preserving B13), organisations, links and notes; then matters and parties (matter numbers from a per-tenant sequence fixing B6, plus end-to-end `row_version` optimistic concurrency from form through all matter writers; [slice plan](slices/s0-16-people-and-matters.md)). Kept as one slice so `saveMatterRecord` and `executeMerge` move directory and matter writes in a single Postgres transaction (`matter_restriction_metadata` drop deferred to S0-20). | P2, P8, B6 | L | S0-15 |
| S0-17a | Move intake (`enquiries`, `enquiry_settings`), `quotes` and `quote_reference_sequences`, `tasks` and `task_settings`, `notifications`, `sign_offs` and `recentlyViewed` onto PostgreSQL ([slice plan](slices/s0-17-remaining-modules.md)), unifying conversion, matter-opening and key-date reminder writes into single Postgres transactions. | P2, P8 | L | S0-16 |
| S0-17b | Move HR (`employee_employment_records` and `employee_sensitive_records` with `ON DELETE RESTRICT`, maintaining `firmWorkEmail` in `person_emails` and same-transaction payroll/sensitive audit entries), `teams` and `tenant_rbac_configs` onto PostgreSQL ([slice plan](slices/s0-17-remaining-modules.md); `people.employment_json` drop deferred to S0-20). | P2, P8 | M | S0-17a |
| S0-17c | Move firm profile, choice lists and values, custom field definitions (activating `[x-reserved:S0-17]` `customFields`), org structure, matter party taxonomy, Home pages config and matter costs config onto PostgreSQL ([slice plan](slices/s0-17-remaining-modules.md)). | P2, P7, P8 | M | S0-17b |
| S0-18 | PMS data (`pms_*` tables) and `pms_links` per tenant in PostgreSQL (`TenantPmsRepository`), preserving ADR 0029 (`S0-10`) rules, fixing `integrations.pmsSync` config deep-merging, and **keeping `pmsConnectionSecretVaultRef` and every `integrations.pmsSync.*` setting reserved** (`backlog`, alongside `companiesHouseApiKeyVaultRef` for F17), with two-tenant database tests ([slice plan](slices/s0-18-pms-per-tenant.md)). | P3, P7, P8 | M | S0-14 (stacked on S0-17c in WP4 4b) |
| S0-19 | Tenant-aware scheduler on Container Apps jobs (D6, ADR 0030; [slice plan](slices/s0-19-scheduler.md)): `timeZone` config, `guardedJob` (`system:<jobKey>`), job-only permissions (including `tenant:migrate` for `migrate`), `job_runs` (recording both scheduled and manual `"run now"` runs with `pg_try_advisory_xact_lock`) and two-tenant job tests. Move the daily key date reminder check and document-generation usage retention purge (`[x-reserved:S0-19]`) onto it. | P9, P7, P8 | M | S0-13, S0-14, S0-15, S0-17a (stacked on S0-18 in WP4 4c) |
| S0-19b | Move enquiry retention anonymisation onto the scheduler ([slice plan](slices/s0-19b-anonymisation-job.md)), inside `guardedJob` (`system:enquiry-retention-anonymise`), with the retention check always applied (B3) and manual buttons retained and recorded in `job_runs`. | P9, P8 | S | S0-17a, S0-19 |
| S0-20 | Retire the JSON store and run contract migration `0014_transitional_bridges_contract` dropping `matter_restriction_metadata` and `people.employment_json` ([slice plan](slices/s0-20-retire-json-store.md)): keep seed builders only for dev and demo seeding; remove `src/server/store.ts` runtime persistence, `storeLock.ts` and `firebase-admin` Firestore sync; supersede ADR 0001. | P2 | S | S0-18, S0-19b |

**Checkpoint B:** run the full two-tenant test suite; re-run the status review.

### Phase 0C: Make it shared

S0-24 (the registers engine) can start once S0-17a and S0-19 are done, and can run alongside the other 0C slices. It must be finished before stage 2’s undertakings and stage 3’s registers. S0-26 can be brought forward if real email is needed for demos sooner; the `EmailSender` interface does not depend on the store migration, only notification scheduling does. S0-28 and S0-29 are needed for items 30 and 32 to meet the Completed bar.

| Slice | Work | Backlog IDs | Size | Depends on |
|---|---|---|---|---|
| S0-21 | Clients, contacts and parties: persona decision (D8), merge execution tests, two-tenant test, help. | 28, Q1 | M | S0-16 |
| S0-22 | Departments and work types: tests and help. Work types drive (a) automatic task templates, chosen by work type when a matter opens; (b) the risk questionnaire, with questions varying by work type, building on S0-08’s server-side scoring; and (c) retention periods, setting the matter destruction date on closure. All three are tenant configuration with schema entries. Also advances items 4, 9 and 23. | 29 | L | S0-17c, S0-08 |
| S0-23 | Rates and charging: tests for rate lookup, the costs snapshot and quote maths; VAT rate as tenant configuration. | 30 | M | S0-17c |
| S0-24 | Registers engine in the core (D7), with sign-offs migrated onto it as the first consumer; contract tests for its extension points; two-tenant isolation tests for register records, including tampered record IDs. | 31 | L | S0-17a, S0-19 |
| S0-25 | Search: server-side search covering documents, quotes and key dates, respecting visibility; tests, including two-tenant tests that search never returns another tenant’s records or restricted matters. | 32 | M | S0-17c |
| S0-26 | Email and notifications (D9): the `EmailSender` interface and the dev catcher, Graph and placeholder ACS adapters; transactional `public.email_outbox` + `outbox-drain` scheduler job (`outboxContentRetentionDays`), `public.user_notification_preferences`, `GraphAppTokenProvider` RS256 + encrypted token cache; tenant configuration for provider, sender address, Key Vault references and recipient allow-list (schema change, backward compatible); notification email delivery with user preferences (channel and frequency per notification type); tests, including that a non-live tenant never sends outside its allow-list. Enquiry and quote sending (items 1 and 3) are wired to it in stage 1. | 32 | L | S0-19 |
| S0-28a | Negotiated rates (D10): client-, client-group- and matter-level effective-dated rate overrides (`public.client_rate_overrides`, `public.matter_rate_overrides`, migration `0016`) with date-overlap rejection and 4-tier `resolveApplicableRates` precedence across quotes, matter costs and costs snapshots; tests for every precedence path; two-tenant test; help. | 30 | M | S0-23 |
| S0-28b | CFA/DBA and statutory fee caps (D10): CFA and DBA fee bases across quotes and matter costs with core `statutory-fee-caps.json`, validated tenant cap configuration (`matterCosts.feeArrangementCaps`, `workTypeCapOverrides` up to `statutoryMax`), and fail-closed cap enforcement; tests for every fee basis and cap check; two-tenant test; help. | 30 | M | S0-28a |
| S0-29 | Teams delivery and digests (D11): digest job on the scheduler, per-user preferences, digest email through `EmailSender`; Teams activity-feed adapter behind a per-tenant setting (default off); tests, including that a non-live tenant never sends outside its allow-list; help. | 32 | M | S0-26, S0-19 |

> **[Approved WP5 Phase 1 adjustments — approved 15 Nov 2026]**
>
> Detailed slice plans written under Phase 1 (`WP5a` -> `WP5b` -> `WP5c`):
> - **`WP5a`:** [S0-21](slices/s0-21-clients-contacts-and-parties.md) -> [S0-22](slices/s0-22-departments-and-work-types.md) -> [S0-23](slices/s0-23-rates-and-charging.md)
> - **`WP5b`:** [S0-28a + S0-28b](slices/s0-28-negotiated-rates-and-cfa-dba.md) -> [S0-24](slices/s0-24-registers-engine.md) -> [S0-25](slices/s0-25-server-side-search.md)
> - **`WP5c`:** [S0-26](slices/s0-26-email-and-notifications.md) -> [S0-29](slices/s0-29-teams-delivery-and-digests.md)
>
> Approved adjustments (15 Nov 2026):
> 1. **Split `S0-28` (`L`) into `S0-28a` (`M`, `s0-28a-negotiated-rates`) + `S0-28b` (`M`, `s0-28b-cfa-dba-and-caps`):** `S0-28a` delivers negotiated rate overrides (`public.client_rate_overrides`, `public.matter_rate_overrides`, 4-tier `resolveApplicableRates`, migration `0016`); `S0-28b` delivers CFA/DBA fee bases, `statutory-fee-caps.json`, work-type overrides (`R486`) and fail-closed cap validation. Both scopes are detailed cleanly inside [s0-28-negotiated-rates-and-cfa-dba.md](slices/s0-28-negotiated-rates-and-cfa-dba.md).
> 2. **Resize `S0-26` from `M` to `L`:** reflects the Accepted ADR 0027 Outbox Amendment (`public.email_outbox`, `public.user_notification_preferences`, `outbox-drain` scheduler job + `caj-outbox-drain-<env>` Bicep resource, `GraphAppTokenProvider` RS256 + encrypted token cache, all-adapter allow-list tests, and certificate provisioning runbook).
> 3. **Sequential per-tenant migration chain (`0016`–`0020`, starting from `0015` on `develop`):** `0016_negotiated_rates_expand` (`S0-28a`) -> `0017_registers_engine_expand` (`S0-24`) -> `0018_tenant_search_indexes_expand` (`S0-25`) -> `0019_email_outbox_and_preferences_expand` (`S0-26`) -> `0020_teams_outbox_and_digests_expand` (`S0-29`). `S0-21`, `S0-22` and `S0-23` require no database migrations.
> 4. **Backlog alignment & scope notes (Section 5a & `feature-list.md`):**
>    - `S0-21` closes `28` + `Q1`; `S0-22` closes `29` (explicitly builds **no** deletion job, setting `matters.destruction_date` only) and advances `4`, `9`, `21`, `23` and `P13`; `S0-23` advances `30` (kept `Partly built` until `S0-28a`/`S0-28b`), `3`, `7`, `44`, retires `[x-reserved:S0-23]` (`P7`), and applies the approved re-tag of `documentAccess.autoRemediateDrift` from `[x-reserved:S0-25]` to `backlog`.
>    - `S0-28a` + `S0-28b` complete `30` and advance `3`, `F1`; `S0-24` closes `31` (`Built differently` -> `Completed`), advances `20` and `E8`, and removes demo sign-off `'SO-000003'`; `S0-25` advances `32` (`Partly built` until `S0-29`).
>    - `S0-26` advances `32` (`Partly built`) and `P6`; `S0-29` completes `32` and advances `P9`. Live Graph mail (`S0-26`) and live Graph Teams (`S0-29`) remain gated on Section 8 manual tasks while all mocked/dev-catcher/two-tenant CI tests run unblocked.

**Exit review:** re-run the status review against section 2 of this plan. Stage 1 planning starts when every exit criterion is met. Done 19–22 November 2026 in four sessions; see [stage-0-exit-report.md](stage-0-exit-report.md).

## 5a. Coverage of the stage 0 backlog

Every stage 0 row in `feature-list.md` and the slices that deliver it. Any new stage 0 backlog row must be added to this table, with a slice, in the same pull request.

| Backlog | Slices |
|---|---|
| 28 Clients, contacts and parties | S0-04, S0-05, S0-09, S0-16, S0-21 |
| 29 Departments and work types | S0-04, S0-17c, S0-22 |
| 30 Rates and charging | S0-04, S0-23, S0-28a, S0-28b |
| 31 Registers engine | S0-24 |
| 32 Search and notifications | S0-11a, S0-25, S0-26, S0-29 |
| P1 Permission checks | S0-02 to S0-07, S0-10, S0-30 |
| P2 Off the transitional store | S0-14 to S0-16, S0-17a to S0-17c, S0-20 |
| P3 PMS per tenant | S0-18 |
| P4 Finance exposure | S0-10 |
| P5 Secrets | S0-01 (plus the deferred key rotation) |
| P6 Demo content | S0-11a, S0-11b |
| P7 Ignored settings | S0-06, S0-12, S0-17c, S0-18, S0-19 |
| P8 Two-tenant tests | S0-03, S0-13b, S0-14 to S0-16, S0-17a to S0-17c, S0-18, S0-19, S0-19b, S0-21, S0-24, S0-25, S0-28a, S0-28b, S0-30 |
| P9 Scheduler | S0-19, S0-19b |
| P10 Test coverage | S0-27, and tests in every slice |
| P11 Help articles | Every slice |
| P12 Infrastructure | S0-13, S0-13b |
| B1 | S0-08 |
| B3 | S0-03 |
| B4 | S0-09 |
| B5, B7 | S0-07 |
| B8, B9 | S0-05 |
| B11, B12 | S0-03 |
| B10 | S0-06 |
| B13 | S0-30 |

## 5b. Work packages

To cut the number of hand-offs, slices are built and reviewed in five work packages. Antigravity builds every slice in a package in order; Claude Code reviews the package once and returns one fix list; Antigravity applies the fixes once.

| Package | Slices, in order | Starts | Blocked by |
|---|---|---|---|
| WP1 Safety foundations | S0-01 review fixes (R229–R235), S0-02, S0-27, S0-08 | Now | Nothing |
| WP2 Lock-down and bug fixes | S0-03, S0-04, S0-05, S0-06, S0-07, S0-09, S0-12 | After WP1 merges | Nothing |
| WP3 Finance and demo | S0-10, S0-11a, S0-11b | After WP2 | D4 accepted; demo Entra app (manual) |
| WP3a Identity binding fix | S0-30, on its own branch from `develop` | Now, alongside the WP3 fixes | Nothing |
| WP4 Make it solid (0B) | S0-13, S0-13b, S0-14 to S0-16, S0-17a to S0-17c, S0-18, S0-19, S0-19b, S0-20 | After D3 and D6 are accepted | Azure subscription access (manual) |
| WP5 Make it shared (0C) | S0-21 to S0-26, S0-28a, S0-28b, S0-29 | After WP4 | D7, D8, D10, D11; Teams app, mailbox and CFA/DBA caps (manual) |

Rules:
- Each slice keeps its own branch (`s0-NN-short-name`, from `develop` or stacked on the slice it depends on), its own commits and its own `feature-list.md` update.
- The builder does not push or open pull requests. It hands the whole package back with a report per slice.
- After the review fixes, the product owner pushes and opens one pull request per slice, merged in dependency order.
- S0-11a sits in WP3, with the demo tenant that replaces the demo content, to keep WP1 reviewable.

## 6. How to run each slice

1. **Plan.** In Claude Code plan mode: “Plan slice S0-NN from `docs/roadmap/stage-0-plan.md`. Read the backlog rows it lists, the architecture standard and CLAUDE.md. List the files you will change, the tests you will add (including two-tenant tests), any decision record needed, and the `feature-list.md` rows to update. Don’t write code yet.”
2. **Review the plan** with Antigravity before coding, for the L-sized slices and any slice touching data access, permissions or the conflict search.
3. **Build** on the slice branch.
4. **Review the pull request** with the other tool, against section 14 of the standard and this slice’s acceptance criteria.
5. **Update** `feature-list.md` statuses (strict Completed bar), the Help & documentation pages and `docs/release-notes.md` in the same pull request, then merge.

Keep one tool editing a branch at a time. With work packages (section 5b), steps 1 to 5 run once per package: one prompt, one build of all its slices, one review, one round of fixes, then one pull request per slice.

## 7. Risks

| Risk | Mitigation |
|---|---|
| The store migration (S0-14 to S0-17c) is the largest piece and could stall the stage. | Move one module group per pull request, starting with document metadata (S0-14) and key dates + audit log (S0-15), where the repositories already exist. Re-check estimates after S0-15. |
| The permission sweep breaks working screens. | The guard test’s baseline list lets gaps close one at a time; add an end-to-end test of each role’s main journeys before S0-03. |
| Removing demo content weakens sales demos. | The demo tenant (D5) keeps a full demo, from seed data only. |
| Hosting mismatch (D1) causes rework in infrastructure. | Decide D1 before S0-13. |
| Adding the work-type, fee arrangement and Teams work (S0-22, S0-28a, S0-28b, S0-29) makes stage 0 longer. | These slices are in phase 0C and run in parallel once their dependencies are met. Stage 1 planning (not building) can start during phase 0C. |
| Stage 0 runs long and delays visible progress. | Phase 0A is short and urgent. If needed, stage 1 planning (not building) can start during phase 0C. |

## 8. Manual setup tasks (not for Claude Code)

These need a person with the right admin access. Claude Code should list them in its slice plans where they block work, not attempt them.

| Task | For | Notes |
|---|---|---|
| Rotate the Ideal Postcodes API key in the Ideal Postcodes account and store the new one in Key Vault. | S0-01, stage 0 exit | **Agreed exception for Stage 0 exit** (product owner, 18 November 2026; follows initial 6 November 2026 deferral): the existing test key is in local `.env.local` and is scheduled to be replaced soon. All three standing conditions still stand: rotate and revoke the old key before any real client data goes in, before anyone else gets repository access, and in any case when the key is replaced. `P5` remains `Partly built` until rotated. |
| Create a shared mailbox on 1Squared.co.uk (for example `notifications@1squared.co.uk`). | S0-26 | **Done (12 November 2026)**: `notifications@1squared.co.uk` shared mailbox provisioned. |
| Register an Entra ID app for email, grant Mail.Send through Exchange Online RBAC for Applications scoped to that mailbox only, and do not grant the tenant-wide Graph Mail.Send permission. | S0-26 | **Done (12–18 November 2026)**: Email Entra app `fcdf1a96-eb5d-4ee9-8b7b-4cf6c88c64a1` (directory `f8218d9a-e055-463f-add2-f03679aad7f2`) registered and granted Exchange Online RBAC scoped solely to `notifications@1squared.co.uk`; PEM certificate `graph-mail-certificate` (`secretProperties.contentType = "application/x-pem-file"`, thumbprint `C5428D7F519AE513A5B8CE027D291876CEDA40D3`) and `email-recipient-allowlist` created in `kvnotalawfi2cdo3cw7vuafm` with `.cer` uploaded to Entra (prior certificate removed). Post-deploy live Graph verification completed on 18 November 2026 and `demo.json` permanently enables `"provider": "graph"` (`senderAddress: "notifications@1squared.co.uk"`, `recipientAllowList: ["@1squared.co.uk"]`, `docs/runbooks/email-certificate-setup.md`). |
| Add SPF, DKIM and DMARC records for 1Squared.co.uk if they aren’t already in place. | S0-26 | **Done (12 November 2026)**: SPF, DKIM and DMARC DNS records configured for `1squared.co.uk`. |
| Confirm Azure subscription access for creating the Container Apps environment and database. | S0-13 | **Done** (confirmed 14 November 2026; `1Squared Non-Live` subscription `rg-onesquared-demo-uksouth`). |
| Create and approve the 1Squared Teams app (manifest upload by a Teams administrator) and grant `TeamsActivity.Send` to its app registration. | S0-29 | **Done (16–18 November 2026)**: `TeamsActivity.Send` admin consent granted on `76474047-ac1f-49ee-83f3-5a2a58c2b3f8` (`User.Read` removed); Teams app package (`core/integrations/teams/app-package/`, `npm run teams:package`) uploaded and allowed in Teams Admin Center with an App Setup Policy assigned to the demo users; PEM certificate `graph-teams-client-cert` (`secretProperties.contentType = "application/x-pem-file"`, thumbprint `6A23E571EA3F43D1DB39C187A201B40454159D3B`) and `teams-recipient-allowlist` created in `kvnotalawfi2cdo3cw7vuafm` with `.cer` uploaded to Entra. Post-deploy live Graph verification completed on 18 November 2026 and `demo.json` permanently enables `"provider": "graph"` (`recipientAllowList: ["@1squared.co.uk"]`, `docs/runbooks/teams-app-setup.md`). |
| Confirm the CFA and DBA cap values to use as configuration defaults. | S0-28b | **Done** (confirmed 12 November 2026 in [WP5-owner-decisions](../../PlanReviews/WP5-owner-decisions.md) and codified in [ADR 0034](../decisions/0034-fee-arrangements-and-caps.md); product configuration decision, not legal advice). |
| Turn on GitHub secret scanning and push protection for the repository. | S0-01 | **Done** (confirmed 6 November 2026). Complements the CI scan. |
| Put `ANTHROPIC_API_KEY` in Key Vault (and local `.env.local`) for environments that use AI extraction. | S0-01 | **Local `.env.local` done** (6 November 2026). Key Vault follows when an Azure environment exists (S0-13). The browser key box is removed. |
| Create the demo deployment's Entra app registration and test users for each role. | S0-11b, S0-27 | **Done** (confirmed 14–15 November 2026; `1Squared Demo` app registration + 8 invented demo personas seeded via `demo-entra-map` in Key Vault). |
| Temporarily open Key Vault `publicNetworkAccess` (scoped to the operator's IP) during manual secret seeding in `docs/runbooks/demo-deployment.md`, and return both platform and tenant Key Vaults to `publicNetworkAccess: 'Disabled'` immediately afterwards. | S0-11b, S0-13, Stage 0 exit (`R595`) | Manual operational step (`docs/runbooks/demo-deployment.md`); must be verified disabled on every environment check. |
| Supply `alertRecipientEmail` (for `demo` and `live` deployments) and confirm the Azure Monitor Action Group subscription email so `jobFailureAlertRule` alerts reach an active inbox. | S0-13, Stage 0 exit (`R581`) | Owner sets `alertRecipientEmail` in Bicep parameters / Key Vault deployment and confirms the Action Group email link. |
| Run the manual database migration job (`caj-migrate-demo`) on the Azure demo environment after merging Stage 0 exit Session 2 to apply per-tenant migrations `0021_stable_keys_and_team_metadata_backfill` and `0022_key_date_calendar_sync_lease_expand`, and run **Load demo dataset** in **Admin → Demo data** (or `caj-seed-demo-demo`) alongside it to configure demo team metadata (`systemKey`, including `'intake'`, `departmentId`, `orgTeamId`; or set an intake team's `systemKey` / `enquiries.fallbackTeamId` in **Admin → Teams** / **Admin → Enquiry settings** for upgraded tenants). | Stage 0 exit (`R604`, `R619`, `R627`, `R636`) | Required before the updated demo web app (`CORE_REQUIRED_SCHEMA_VERSION = '0022'`) passes `/api/health/ready`, routes enquiries via backfilled canonical `systemKey`s and active intake team metadata (avoiding unmapped-enquiry `'no active fallback intake team'` warnings, `R636`), and tracks Outlook calendar sync leases (`docs/runbooks/demo-deployment.md`). |

## 9. Decisions log

| Date | Decision |
|---|---|
| 6 Nov 2026 | D1: host on Azure Container Apps, as the standard says. |
| 6 Nov 2026 | D5: a separate demo tenant is acceptable for sales demos. |
| 6 Nov 2026 | D9: email through one interface with per-tenant adapters; Graph from a 1Squared.co.uk mailbox now, so demos send real email; Azure Communication Services for the hosted service later. |
| 6 Nov 2026 | Item 2 (Conflict check) shown as Partly built until B7 is fixed. |
| 6 Nov 2026 | Plan v3: checked against the code at `a0a5534`. ADRs 0024 (D1), 0026 (D5) and 0027 (D9) accepted; ADR 0025 (D2) proposed. Added S0-27, split S0-11 into S0-11a and S0-11b, recorded the pre-go-live items, added the AI data-flow record to S0-06, and set the rule that the Ideal Postcodes key is read only from server-side `IDEAL_POSTCODES_API_KEY`. |
| 6 Nov 2026 | D2 decided: ADR 0025 accepted, and ADR 0010 accepted with an amendment (the registry file is the authoritative permission list). |
| 6 Nov 2026 | Ideal Postcodes key rotation deferred while in test; must happen before real client data, wider repository access or stage 0 exit. GitHub secret scanning and push protection are on. Anthropic key set locally. |
| 6 Nov 2026 | Stage 0 delivers all of items 28 to 32: added S0-28 (negotiated rates, CFA/DBA) and S0-29 (Teams and digests), widened S0-22 and S0-26, added D10 and D11 and the coverage table (section 5a). |
| 6 Nov 2026 | Antigravity review of the plan (findings AG1–AG12): added B11 (person save allows self-granted roles) and B12 (ethical walls fail open) to S0-03, which grows to L; widened S0-07 (both conflict searches) and S0-09 (all merge references, no employee merges; now L); two-tenant tests for S0-24 and S0-25; S0-01 and S0-02 slice plans and ADRs 0024 and 0025 corrected. AG12 rejected (the cited references are not in the documents). |
| 6 Nov 2026 | Work packages (section 5b): five packages, one review each; S0-11a moved to WP3. Draft ADRs 0028 (D3), 0029 (D4) and 0030 (D6) added as Proposed. |
| 7 Nov 2026 | D12 decided: ADR 0031 accepted (`integrations.aiProviderChoice` gains `anthropic`, default remains `disabled`; extraction runs only when `enableAiMatterExtraction` is true and `aiProviderChoice === 'anthropic'`; `azure_openai_uk` stays reserved). |
| 8 Nov 2026 | D4 decided: ADR 0029 accepted. S0-11a delivered as one branch (`s0-11a-remove-demo-content`) with one commit per area (Home, matter profile, person and organisation profiles, search and domain, and the CI check) rather than one pull request per area. |
| 9 Nov 2026 | Added B13 (employee sign-in can be taken over: email edits need only `contact:edit`, and sign-in links by email to any unbound employee) and slice S0-30 to fix it, as package WP3a, built from `develop` alongside the WP3 fixes and landing before the demo deployment. Found in the WP3 second retest (R373); predates WP3. Backlog ID list in `CLAUDE.md`, `AGENTS.md` and `feature-list.md` updated for P13 (added in S0-11a) and B13, with the owner’s approval. |
| 9 Nov 2026 | ADRs 0028 (D3) and 0030 (D6) revised after review; still Proposed. Owner decisions: shared hosted Postgres server with a platform-managed key, recorded as an exception to standard 8.5, with a dedicated server for any tenant needing its own key; the audit log moves with key dates in S0-15; S0-19 depends on S0-15, and anonymisation moves in a new S0-19b after S0-17; the in-memory Postgres simulation is deleted in S0-14. |
| 9 Nov 2026 | D3 and D6 decided: ADRs 0028 and 0030 accepted as revised. WP4 can start once Azure subscription access is in place. |
| 9 Nov 2026 | WP4 Phase 1 slice plans (`docs/roadmap/slices/s0-13-*.md` to `s0-20-*.md`) reviewed (R401–R416) and owner decisions confirmed: (1) sizing accepted — S0-17 is split into **S0-17a** (intake, quotes, tasks, notifications, sign-offs, recently viewed), **S0-17b** (HR, employment, sensitive and payroll records, teams, RBAC overrides) and **S0-17c** (firm profile, lists, custom fields, org structure, party taxonomy, Home and costs configuration), each as its own branch and PR; S0-16 stays one slice; S0-15 is resized from M to L; (2) Document Generation and Document Store metadata move off the JSON store in **S0-14**, not S0-17c (R405); and (3) **S0-18** moves only the PMS data and `pms_links` per tenant into PostgreSQL, keeping every `integrations.pmsSync.*` setting and `pmsConnectionSecretVaultRef` reserved (R411). |
| 15 Nov 2026 | S0-11b live Azure demo deployment completed in `rg-onesquared-demo-uksouth` (`uksouth`) across Stage 1 foundation (`acronesquareddemo2lwvta`, `kvpplatforms4rs5dr3bberk`, `kvnotalawfi2cdo3cw7vuafm`, `psql-platform-demo` / `pg_tenant_not_a_law_firm_demo`, `cae-platform-demo`) and Stage 2 apps/jobs (`ca-web-platform-demo`, `caj-provision-demo`, `caj-migrate-demo`, `caj-seed-demo-demo`, and scheduled jobs `caj-kd-rem-demo`, `caj-doc-prg-demo`, `caj-enq-anon-demo`), with live Entra ID smoke verification and a monthly Cost Management budget alert (`E9` -> `Completed`; `P12` stays `Partly built` until overnight `job_runs` and forced `alrt-jobs-platform-demo` alert checks are recorded, `R485`). |
| 15 Nov 2026 | WP5 Phase 0 decisions `D7`–`D11` accepted: ADRs `0032` (with two owner undertaking changes: remove `admin` from `undertaking:manage` default grants so only `fee_earner`, `supervisor`, `partner` and `managing_partner` hold it, and remove two-person approval for undertaking sign-offs), `0033` (Q1 closed), `0034`, `0035`, and the `0027` outbox/certificate amendment all marked `Accepted` on `chore/wp5-decisions`. |
| 15 Nov 2026 | Owner approved WP5 Phase 1 plan adjustments: split `S0-28` (`L`) into `S0-28a` (`M`, negotiated overrides + `0016`) and `S0-28b` (`M`, CFA/DBA & statutory caps), resize `S0-26` from `M` to `L`, and re-tag `documentAccess.autoRemediateDrift` from `[x-reserved:S0-25]` to `backlog`; authorised WP5 Checkpoint 5a (`S0-21` -> `S0-22` -> `S0-23`). |
| 18 Nov 2026 | R485 live verification completed in `rg-onesquared-demo-uksouth` (`law-platform-demo`): verified 3 consecutive nights (`16–18 Nov 2026`, `02:00 GMT`) of scheduled job runs (`caj-kd-rem-demo`, `caj-doc-prg-demo`, `caj-enq-anon-demo`) plus live `caj-reg-rem-demo`, `caj-ntf-dig-demo`, and `caj-outbox-drain-demo` runs; fixed case-sensitive `BackOffLimitExceeded` KQL and CLI job OpenTelemetry flush on `fix/r485-job-failure-alert-and-telemetry`, redeployed `alrt-jobs-platform-demo`, and confirmed forced job failure `caj-seed-demo-demo-0mv6m7v` fired `alrt-jobs-platform-demo` (`Sev2`, `Fired` at `2026-11-18T18:16:59Z`), closing `P12` as `Completed`. |
| 18 Nov 2026 | **Agreed exception (P5 Stage 0 exit):** Product owner agreed to keep the current Ideal Postcodes test key for now (to be replaced soon anyway), rather than rotating it before Stage 0 exit. Standing conditions remain in force (§8): rotate before any real client data goes in, before anyone else gets repository access, and in any case when the key is replaced (`P5` stays `Partly built`). Changing `/api/address-lookup` from `GET` to `POST` with a multi-premise address picker (`R371`) moves to Stage 1 item `34`. |
| 20 Nov 2026 | **Stage 0 exit decision D4 ([ADR 0008](../decisions/0008-document-storage-provider-abstraction.md)):** local disk document storage (`local-fs`, pinned to 1 replica) is permitted for the non-live demo only, `live` refuses `local-fs` fail-closed, and the `azure-blob` provider with short-lived user-delegation SAS tokens moves to "Before the first hosted client" (R578, R613). |
| 20 Nov 2026 | **Stage 0 exit decision D5 ([ADR 0024](../decisions/0024-azure-container-apps-hosting.md)):** the built-in OpenXML PDF converter is the Stage 0 converter (`enablePdfConverterContainerApp = false` in `demo.bicepparam`), and the dedicated PDF converter Container App is carried to Stage 1 as item `46` (R582). |
| 20 Nov 2026 | **Stage 0 exit decision D6 (B21):** PMS floating-point pound columns and sums (`DOUBLE PRECISION`) remain unchanged for Stage 0 and are carried to Stage 1 as bug `B21` (R583). |
| 20 Nov 2026 | **Stage 0 exit decision D7 (foundational ADRs):** foundational Proposed ADRs `0002`–`0003` and `0005`–`0023` relied on by the codebase are marked `Accepted (2026-11-20)` in [docs/decisions/](../decisions/) (R594). |
| 21 Nov 2026 | **Stage 0 exit decision D8 (ADR 0037) accepted & exit decisions D4–D8 disambiguated (`R642`):** Product owner approved [ADR 0037](../decisions/0037-extension-api-v2-least-privilege-config-context.md) (`Accepted (2026-11-21)`) for `@platform/core-api` `2.0.0` (strict `config:read` context narrowing, `manifest.hooks` enforcement, and Stage 0 Rule 7 exception). Documentation across `docs/` now names the five Stage 0 exit decisions explicitly in full—**Stage 0 exit decision D4 (ADR 0008)**, **Stage 0 exit decision D5 (ADR 0024)**, **Stage 0 exit decision D6 (B21)**, **Stage 0 exit decision D7 (foundational ADRs)**, and **Stage 0 exit decision D8 (ADR 0037)**—to keep them distinct from §4 plan decisions `D4`–`D8` above. |
| 21 Nov 2026 | Stage 0 exit decision D9: negotiated rate override writes are limited to `matter:costs:sign_off`, `finance:credit_control` or `admin:access`, and client override writes need MFA (R643). |
| 21 Nov 2026 | Stage 0 exit decision D10: PR #1 and its commits and tests are accepted as closure evidence for R1–R189 ([fix-ID register](stage-0-fix-id-register.md)). |
| 22 Nov 2026 | Live-checklist faults fixed and re-tested on the demo. Matter opening failed because extension manifests weren't in the runtime image (R655). The enquiry privacy notice wasn't shown as required (R656). The demo was redeployed at `b3bcce1`. |
| 22 Nov 2026 | **Stage 0 exit signed off by the product owner.** The items carried into Stage 1 and to "Before the first hosted client" are listed in section 9 of [the exit report](stage-0-exit-report.md). |
