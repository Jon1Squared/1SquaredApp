# ADR 0044: Core Information Barriers, Strict Allow/Deny Precedence, and Unified Visibility Enforcement (`S1-09a`, `S1-09b`)

- **Date:** 2026-11-29
- **Status:** Accepted (29 Nov 2026) — Incorporates `R884`–`R903` and Owner Decisions `5–17`
- **Roadmap:** Stage 1 Work Package 4, slices `S1-09a` ([docs/roadmap/slices/s1-09a-barrier-core-and-matter-barriers.md](../roadmap/slices/s1-09a-barrier-core-and-matter-barriers.md)) and `S1-09b` ([docs/roadmap/slices/s1-09b-client-and-document-barriers.md](../roadmap/slices/s1-09b-client-and-document-barriers.md)); Stage 1 decisions `S1-D9`, `S1-D12`, and WP4 decisions `5–17` (`29 Nov 2026`); backlog item `33` (superseding legacy `hasEthicalWall` storage from `B12`)
- **Builds on / amends:** Builds on [ADR 0014](./0014-staff-matter-access-by-permission.md) (HR staff-matter oversight), [ADR 0028](./0028-tenant-database-and-repositories.md) (per-tenant PostgreSQL & repositories), [ADR 0029](./0029-finance-data-delivery.md) (finance data delivery & PMS roll-ups), [ADR 0032](./0032-registers-engine.md) (registers engine), [ADR 0039](./0039-registers-engine-extensions-cdd-high-risk.md) (`cdd` & client register visibility), [ADR 0042](./0042-generic-communication-chasing-mechanism.md) (chasing & Admin Email Outbox), and [ADR 0043](./0043-money-on-account-requests-and-receipts.md) (Money on Account). **Amends [ADR 0019](./0019-inheritance-based-document-permission-model.md) §5** for information-barrier SharePoint folders (see §4.4). *(Note: `ADR 0019` governs SharePoint folder permissions; `ADR 0029` governs finance and PMS data delivery.)*

---

## 1. Context

Across Stage 0 and Stage 1 (`S0-03`, `S0-10`, `S0-16`–`S0-18`, `S0-24`, `S0-25`, `S1-02a`, `S1-04`–`S1-08`), ethical walls were represented only by a boolean column `public.matters.has_ethical_wall` and a JSONB array `public.matters.restricted_access_user_ids_json` (`core/src/tenancy/migrations/index.ts:946–1010`). That design fails Stage 1's exit requirements (`stage-1-plan.md` §2 item `33`, `S1-D9`, `S1-D12`) for four verified reasons at `develop` (`cd64a46`):

1. **No first-class barrier entity or target diversity:** Legacy columns apply solely to `matters`. There is no table representing an information barrier with its own name, reason, recorded approver (`approved_by_person_id`, `approved_at`), explicit deny list, lifecycle history (`active` / `lifted`), or targets spanning **`matter`**, **`person`**, **`organisation`**, and **`document`**.
2. **`matter:restricted:access` currently bypasses ethical walls (`S1-D12` breach / `B4` note):**
   - `canAccessMatter` (`core/src/domain/rbac/resolver.ts:654–657`) returns `true` for any holder of `matter:restricted:access` as soon as `isRestricted` is true — before checking whether the matter is an ethical wall or whether the actor is excluded from `restrictedAccessUserIds`.
   - Every SQL repository mirrors that bypass via top-level `if (hasRestrictedMatterAccess)` branches that skip `buildMatterHiddenFromViewerSql` or inline restriction clauses (`matterRepository.ts:2058–2063, 3091, 3473`, `intakeQuoteRepository.ts:1452, 1532, 2281, 2320, 2391, 3107, 3423, 3455, 3479, 3511`, `taskWorkflowRepository.ts:988, 1092, 1708, 2208, 2535`, `keyDateRepository.ts:1225, 1586, 1894`, `registerRepository.ts:702, 813`, `searchRepository.ts:160`).
3. **Four divergent restriction rules across TypeScript and SQL today (`R886`):**
   Instead of a single rule, `develop` (`cd64a46`) enforces four inconsistent rules across surfaces (`Rule A` TypeScript `canAccessMatter` with participant fallback; `Rule B` `intakeQuoteRepository.ts` / `registerRepository.ts` SQL with participant fallback and `hasRestrictedMatterAccess` skip; `Rule C` allow-list-only SQL with zero participant fallback in `matterRepository.ts:1946–1957`, `keyDateRepository.ts:370–395`, `taskWorkflowRepository.ts:505–640, 1753–1793, 2553–2558`, plus a search OR leak in `searchRepository.ts:161–168` (`R891`); and `Rule D` in `documentStoreServices.ts:450, 1288–1324`, which ignores matters restricted solely by an allow-list and unions omitted participants back into SharePoint allow-lists).
4. **ADR 0019 §5 SharePoint folder conflict with `S1-D12`:**
   SharePoint folder permission compilation is governed by **`ADR 0019`** (`docs/decisions/0019-inheritance-based-document-permission-model.md`). Today, `compileMatterFolderPermissions` (`core/src/domain/documents/security.ts:264–318`) adds both `subject.matterTeamMemberIds` and `policy.restrictedMatter.groups` (oversight Entra groups) whenever `subject.isRestricted` is true, and `executeUserMatterDocumentOperation` (`core/src/domain/documents/index.ts:112–116`) lets `matter:restricted:access` through. Under `S1-D12` and Decision 10, oversight groups and `matter:restricted:access` holders retain SharePoint folder access on pure HR staff matters (`ADR 0014`), but are **omitted** on information-barrier SharePoint folders unless explicitly allow-listed (and never when denied).

Because this introduces new core database tables with composite foreign keys, a mandatory compile-time barrier context parameter across core and host functions, migration of existing ethical walls, and an amendment to ADR 0019 §5, it requires an Architecture Decision Record before implementation begins.

### 1.1 Delivery Split (`S1-09a` and `S1-09b`)

Per WP4 plan decision `12` (`29 Nov 2026`), implementation is split across two sequential branches targeting `develop` so each pull request stays reviewable while delivering the complete design:

| Component in ADR 0044 | Delivered in **`S1-09a`** (Core & Matter Barriers) | Delivered in **`S1-09b`** (Client & Document Barriers) |
|---|---|---|
| **Database migration `0031`** | Runs `0031_information_barriers_expand` in full: creates barrier tables (full 4-value `target_type` CHECK), outbox link/`recipient_person_id`/`'dropped_barrier'` columns, and migrates pre-existing `has_ethical_wall = TRUE` matters (`R885`, `R887`, `R888`). | **No migration** required (all schema structures already exist from `0031`). |
| **Target types enabled** | **`matter` only.** Services, `/barriers`, and conflict-decision creation explicitly refuse `'person'`, `'organisation'`, and `'document'` with named error `BARRIER_TARGET_TYPE_NOT_ENABLED_YET` (covered by an automated test). | Lifts the `S1-09a` refusal; enables **`person`**, **`organisation`**, and **`document`**, plus Decision 5 client cascade via `client_id` & `additional_client_ids_json` and Decision 6 employee-person refusal (`BARRIER_EMPLOYEE_TARGET_FORBIDDEN`). |
| **TypeScript `ViewerBarrierContext` (`R884`) & `R889`** | Required `ViewerBarrierContext` across all `6` core/host access functions; `listBarrierContextForTargets`; `NO_BARRIERS_SYSTEM_CONTEXT` AST guard test. | Extends `listBarrierContextForTargets` and `ViewerBarrierContext` checks to `person`, `organisation`, and `document` targets + client cascades. |
| **Single rule convergence & legacy columns (`R885`, `R886`)** | `visibilitySql.ts` created; removes `if (hasRestrictedMatterAccess)` bypasses; converges Rules B/C/D onto Rule A; derives `has_ethical_wall` without touching `restricted_access_user_ids_json`; fixes `#26` download `matters: []` fail-open bug, `R891` search leak, `#25` audit log, `#34` child lists, `#35` calendar sync, Decision 13 leaver task. | Applies unified barrier SQL (`buildPersonVisibleSql`, `buildOrganisationVisibleSql`, `buildDocumentVisibleSql`) and client cascades across party profiles/notes/links/merges (`#28`, `#40`–`#42`), pickers (`#29`), rate overrides (`#33`), client CDD (`#43`), per-document downloads/deletes (`#44`), and client-cascaded enquiries/quotes/PMS/tasks/outbox (`#45`). |
| **`JOB_PERMISSIONS` recipient check (`R894`) & drain (`#24`)** | Establishes job recipient rule; wires recipient `ViewerBarrierContext` and outbox drain `'dropped_barrier'` re-check for matter targets across all 11 jobs & in-app outbox callers. | Extends job recipient checks and outbox `'dropped_barrier'` drain re-checks to `target_person_id`, `target_organisation_id`, and client-cascaded matters. |
| **`ADR 0019 §5` SharePoint & generated docs** | Implements `ADR 0019 §5` amendment (Decision 10) for SharePoint matter folders (`documentStoreServices.ts` & `core/src/domain/documents/*`); enforces generated-doc inheritance from barriered matters (`#19`, `#26`). | Enforces per-`document` barriers across `public.documents`, `/api/documents/download`, `deleteGeneratedDocumentService`, and search; states generated-docs-only limit (`R896`). |
| **SQL vs TS parity proof (`R890`) & UI** | Proves matter-level & 4-rules-to-1 SQL/TS parity; delivers `/barriers` (matter targets, `"Migrated, no approver recorded"`, conflict-decision creation, Admin masked active count) and Help article (matter scope). | Extends parity test (`R890`) to people, organisations, documents, both client columns, and linked enquiries/quotes; enables full `/barriers` UI with `R897` pre-filled allow-list & cascade counts; completes Help & row `33`. |

---

## 2. Data Model (`0031_information_barriers_expand`)

All barrier state is stored per-tenant in three relational tables plus a monotonic sequence, managed solely through `TenantInformationBarrierRepository` and shared SQL visibility helpers inside `@platform/core`. Additionally, `0031` adds outbox recipient/target attribution columns so `#24` (`outbox-drain`) can enforce recipient access without parsing HTML bodies and `S1-09b` requires no follow-on migration.

### 2.1 Sequence
- `CREATE SEQUENCE IF NOT EXISTS public.tenant_information_barrier_id_seq START WITH 1 INCREMENT BY 1;`
- Sequence key `'BAR'` registered in `public.tenant_record_sequences` (`BAR-000001`), following the `R460` non-`setval` allocation pattern (`migrations/index.ts:758–770`).

### 2.2 `public.information_barriers`
One header row per barrier instance (manual, conflict-triggered, or migrated legacy ethical wall), carrying governance, approval, and lifecycle columns:

| Column | Type & Constraints | Purpose |
|---|---|---|
| `tenant_id` | `TEXT NOT NULL` | Verified tenant identifier (`$1` only) |
| `id` | `TEXT NOT NULL` | `BAR-000001` monotonic ID |
| `name` | `TEXT NOT NULL CHECK (length(trim(name)) > 0)` | Short non-confidential governance title (e.g. `Project Harbour conflict screen`) |
| `reason` | `TEXT NOT NULL CHECK (length(trim(reason)) > 0)` | Recorded compliance rationale |
| `status` | `TEXT NOT NULL CHECK (status IN ('active', 'lifted'))` | Only `'active'` barriers restrict access; `'lifted'` rows remain immutable for audit |
| `source_kind` | `TEXT NOT NULL CHECK (source_kind IN ('manual', 'conflict_decision', 'migrated_ethical_wall'))` | Origin of the barrier |
| `source_matter_id` | `TEXT NULL` | FK `(tenant_id, source_matter_id) REFERENCES public.matters (tenant_id, id) ON DELETE SET NULL` when created from a conflict decision or migrated wall |
| `source_conflict_match_id` | `TEXT NULL` | Conflict hit ID on `source_matter_id` when `source_kind = 'conflict_decision'` |
| `approved_by_person_id` | `TEXT NULL` | Recorded approver (`people.id` in the same tenant, FK `(tenant_id, approved_by_person_id) REFERENCES public.people (tenant_id, id) ON DELETE RESTRICT`); **`NULL` permitted ONLY when `source_kind = 'migrated_ethical_wall'`** (`R887`) |
| `approved_at` | `TIMESTAMPTZ NULL` | Server-recorded UTC timestamp of approval; **`NULL` when unrecorded on migrated walls** (`R887`) |
| `created_by_person_id` | `TEXT NOT NULL` | FK `(tenant_id, created_by_person_id) REFERENCES public.people (tenant_id, id) ON DELETE RESTRICT` |
| `created_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | Server creation timestamp |
| `updated_by_person_id` | `TEXT NOT NULL` | FK `(tenant_id, updated_by_person_id) REFERENCES public.people (tenant_id, id) ON DELETE RESTRICT` |
| `updated_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | Last update timestamp |
| `lifted_by_person_id` | `TEXT NULL` | FK `(tenant_id, lifted_by_person_id) REFERENCES public.people (tenant_id, id) ON DELETE RESTRICT` |
| `lifted_at` | `TIMESTAMPTZ NULL` | When lifted |
| `lift_reason` | `TEXT NULL` | Mandatory compliance reason when lifted |
| `row_version` | `INTEGER NOT NULL DEFAULT 1 CHECK (row_version >= 1)` | Optimistic concurrency counter |

- **Primary Key:** `PRIMARY KEY (tenant_id, id)`
- **Check Constraints:**
  - `chk_info_barriers_approver_consistency` (`R887`):
    `((approved_by_person_id IS NULL) = (approved_at IS NULL)) AND (source_kind = 'migrated_ethical_wall' OR (approved_by_person_id IS NOT NULL AND approved_at IS NOT NULL))`
    *(Non-migrated barriers MUST have a real server-recorded approver and timestamp; migrated barriers start with `NULL`/`NULL` so no approver or date is invented, and may later have an approver recorded cleanly via `/barriers`.)*
  - `chk_info_barriers_lift_consistency`: `(status = 'active' AND lifted_at IS NULL AND lifted_by_person_id IS NULL AND lift_reason IS NULL) OR (status = 'lifted' AND lifted_at IS NOT NULL AND lifted_by_person_id IS NOT NULL AND length(trim(COALESCE(lift_reason, ''))) > 0)`
- **Indexes:**
  - `idx_info_barriers_tenant_status_updated ON public.information_barriers (tenant_id, status, updated_at DESC, id ASC)`
  - `idx_info_barriers_tenant_source_matter ON public.information_barriers (tenant_id, source_matter_id) WHERE source_matter_id IS NOT NULL`
  - `uq_info_barriers_active_conflict_match ON public.information_barriers (tenant_id, source_matter_id, source_conflict_match_id) WHERE status = 'active' AND source_matter_id IS NOT NULL AND source_conflict_match_id IS NOT NULL`

### 2.3 `public.information_barrier_targets`
Associates a barrier with one or more protected records across the four target kinds required by Stage 1 §2 item `33`:

| Column | Type & Constraints | Purpose |
|---|---|---|
| `tenant_id` | `TEXT NOT NULL` | Verified tenant identifier |
| `barrier_id` | `TEXT NOT NULL` | Parent barrier |
| `target_type` | `TEXT NOT NULL CHECK (target_type IN ('matter', 'person', 'organisation', 'document'))` | Protected record kind |
| `target_id` | `TEXT NOT NULL` | Target record ID in same tenant |
| `added_by_person_id` | `TEXT NOT NULL` | Audit actor |
| `added_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | Audit timestamp |

- **Primary Key:** `PRIMARY KEY (tenant_id, barrier_id, target_type, target_id)`
- **Foreign Keys:**
  - `FOREIGN KEY (tenant_id, barrier_id) REFERENCES public.information_barriers (tenant_id, id) ON DELETE CASCADE`
  - `FOREIGN KEY (tenant_id, added_by_person_id) REFERENCES public.people (tenant_id, id) ON DELETE RESTRICT`
- **Indexes:**
  - `idx_info_barrier_targets_lookup ON public.information_barrier_targets (tenant_id, target_type, target_id, barrier_id)` *(hot-path index for SQL `EXISTS` visibility checks across matters, people, organisations, and documents)*
- **Polymorphic target integrity, employee guard & merge safety:**
  - Every repository write adding a target locks the referenced target row (`public.matters`, `public.people`, `public.organisations`, or non-deleted `public.documents`) with `tenant_id = $1 AND id = $2 FOR SHARE` inside the same `withTenantTransaction`, refusing cross-tenant, missing, or merged (`merged_into_id IS NOT NULL`) targets.
  - **Employee-person refusal (Decision 6):** Writes adding `'person'` reject active and former firm employees (`people.is_employee = TRUE OR employment records present`) with named error `BARRIER_EMPLOYEE_TARGET_FORBIDDEN`. Staff confidentiality uses HR staff matters (`ADR 0014`) with an optional explicit barrier targeting the matter.
  - **S1-09a target-kind gate:** Until `S1-09b` enables client and document enforcement, application services, `/barriers`, and conflict-decision creation refuse `'person'`, `'organisation'`, and `'document'` with named error `BARRIER_TARGET_TYPE_NOT_ENABLED_YET`, ensuring no unenforceable barrier target can be created in `S1-09a`.
  - **Merge repointing:** During person/organisation merge (`partyRepository.executeMergeInTransaction`, `core/src/tenancy/partyRepository.ts:2485`), any `information_barrier_targets` referencing the merged source record are moved idempotently (`ON CONFLICT DO NOTHING` + `DELETE`) onto the surviving master record inside the merge transaction.

### 2.4 `public.information_barrier_principals`
Stores explicit allow-list and deny-list principals per barrier:

| Column | Type & Constraints | Purpose |
|---|---|---|
| `tenant_id` | `TEXT NOT NULL` | Verified tenant identifier |
| `barrier_id` | `TEXT NOT NULL` | Parent barrier |
| `person_id` | `TEXT NOT NULL` | Employee person ID |
| `effect` | `TEXT NOT NULL CHECK (effect IN ('allow', 'deny'))` | Whether this principal entry allows or explicitly denies |
| `added_by_person_id` | `TEXT NOT NULL` | Audit actor |
| `added_at` | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | Audit timestamp |
| `note` | `TEXT NULL` | Optional rationale (e.g. conflicted role / side) |

- **Primary Key:** `PRIMARY KEY (tenant_id, barrier_id, person_id, effect)`
- **Foreign Keys:**
  - `FOREIGN KEY (tenant_id, barrier_id) REFERENCES public.information_barriers (tenant_id, id) ON DELETE CASCADE`
  - `FOREIGN KEY (tenant_id, person_id) REFERENCES public.people (tenant_id, id) ON DELETE RESTRICT`
  - `FOREIGN KEY (tenant_id, added_by_person_id) REFERENCES public.people (tenant_id, id) ON DELETE RESTRICT`
- **Indexes:**
  - `idx_info_barrier_principals_person ON public.information_barrier_principals (tenant_id, person_id, effect, barrier_id)`
  - `idx_info_barrier_principals_barrier_effect ON public.information_barrier_principals (tenant_id, barrier_id, effect, person_id)`

### 2.5 Outbox Attribution Columns in `0031` (`#24` / `R894`)
Today at `cd64a46`, `enqueueNotificationEmailIfImmediate` (`src/server/services.ts:13731`) and `executeNotificationDigestsForTenant` (`services.ts:36429`) insert rows into `public.email_outbox` without setting `matter_id`, `quote_id`, `enquiry_id`, or `recipient_person_id`, and `public.teams_activity_outbox` (`core/src/tenancy/migrations/index.ts:2672`) stores `recipient_person_id` and `deep_link_path` without `matter_id`, `quote_id`, or `enquiry_id`. So that `outbox-drain` (`#24`) can re-check every internal message's live barrier access reliably and `S1-09b` adds no migration, `0031` additively alters:
- **`public.email_outbox`:** adds nullable `recipient_person_id TEXT NULL`, `target_person_id TEXT NULL`, `target_organisation_id TEXT NULL`, `related_matter_ids_json JSONB NULL` (for multi-item digests), and extends `status CHECK` to include `'dropped_barrier'`.
- **`public.teams_activity_outbox`:** adds nullable `matter_id TEXT NULL`, `quote_id TEXT NULL`, `enquiry_id TEXT NULL`, `target_person_id TEXT NULL`, `target_organisation_id TEXT NULL`, and extends `status CHECK` to include `'dropped_barrier'`.

### 2.6 Audit Trail, Conflict-Decision Creation & Derived Legacy Column (`R885`, Decision 9)
- **Immutable audit log (`public.audit_entries`):** Every barrier creation, update (name/reason/approver change, target added/removed, principal allow/deny added/removed), and lift writes an immutable, zero-PII audit entry (`record_type = 'information_barrier'`, `record_id = barrier.id`, action `'barrier-create'`, `'barrier-update'`, or `'barrier-lift'`, with `approvedByPersonId`, target IDs/counts, and principal delta IDs only — never confidential client names or matter titles) inside the same `withTenantTransaction`.
- **Conflict-decision creation (`src/server/services.ts:10810–10834`):** When `updateMatterConflictRecord` saves a reviewed conflict match with `reviewerDecision === 'approved_with_conditions'` and `reviewerConditionType === 'information_barrier'`:
  1. Inside the same `withTenantTransaction`, if no active barrier already exists for `(tenant_id, matter.id, match.id)` (`uq_info_barriers_active_conflict_match`), it inserts an `'active'` row into `information_barriers` (`source_kind = 'conflict_decision'`, `source_matter_id = matter.id`, `source_conflict_match_id = match.id`, `approved_by_person_id = approverId`, `approved_at = approvedAtIso`, `reason` from conflict note/condition). Per **Decision 9**, the recording `risk_compliance` or `managing_partner` user may record themselves as `approved_by_person_id` (single compliance approver) or select another eligible approver (`barrier:manage` holder).
  2. It inserts `('matter', matter.id)` into `information_barrier_targets`, inserts `'allow'` principals from the designated barrier allow-list, and inserts any conflicted principals marked `'deny'`.
  3. **One source of truth & derived `has_ethical_wall` (`R885`, `R898`):** Inside the same transaction, a single core helper updates `public.matters.has_ethical_wall = EXISTS (active barrier targeting ('matter', m.id))`. **With the single `R898` exception noted below, barrier code NEVER writes `public.matters.restricted_access_user_ids_json`**, leaving that column for HR staff-matter allow-lists (`ADR 0014`). **Only exception (`R898`):** when the **last active barrier** on a **non-staff matter** (`is_staff_matter = FALSE`) is lifted, and that barrier came from `source_kind = 'migrated_ethical_wall'`, the lift clears `public.matters.restricted_access_user_ids_json` (`'[]'::jsonb`) in the same transaction and records the previous person IDs in the `'barrier-lift'` audit entry so the change can be undone; HR staff matters (`is_staff_matter = TRUE`) always keep their `restricted_access_user_ids_json`.
  4. **Pending internal outbox cancellation & calendar sync (`#24`, `#35`):** Within the same transaction, pending `'pending'` internal `email_outbox` and `teams_activity_outbox` items linked to affected target(s) whose recipient is no longer allowed under the new/updated barrier are marked `'dropped_barrier'` with zero-PII audit entries. Post-commit, `recalculateMatterPermissionsJob` (`documentStoreServices.ts:1092`) updates broken SharePoint folder permissions (`Decision 10`) and `runPostCommitKeyDateCalendarSync` (`services.ts:26118`) removes any previously synced Outlook events on affected key dates (`#35`).

---

## 3. Settled Access, Governance & Reassignment Rules (`S1-D12`, `ADR 0014`, Decisions 5–10, 13, 15, 17)

### 3.1 Record Visibility Precedence (One Rule Across SQL and TypeScript)

For any viewer `V` (`viewerId` string) and entity `(targetType, targetId)`, evaluation runs in this exact order across SQL and TypeScript:

1. **Step 1 — Active Information Barriers (strict `S1-D12`, zero bypass):**
   Collect every `'active'` barrier in `information_barriers` covering `(targetType, targetId)` directly (for `matter`, `person`, `organisation`, `document`) OR by cascade (Step 2).
   - If **at least one** active barrier covers the target:
     - **Deny beats everything:** If `V` has `effect = 'deny'` in `information_barrier_principals` on **any** covering active barrier -> **DENY (`false`)**, even if `V` is on another barrier's `allow` list, is named responsible partner/fee-earner, or holds `matter:restricted:access`, `admin:access`, or `barrier:manage`.
     - **Everyone outside the allow-list is excluded (`S1-D12`):** For **every** covering active barrier `B`, `V` **must** hold `effect = 'allow'` on `B`. Missing an `allow` entry on any single covering barrier (including an empty allow-list) -> **DENY (`false`)**. Holders of `matter:restricted:access`, `admin:access`, `risk_compliance`, and `managing_partner` do **NOT** bypass Step 1.
   - **Conflict search and duplicate detection always match barriered records (`R900`):** Across all target types (`matter`, `person`, `organisation`), conflict searches and duplicate checks must never suppress or drop a barriered record from matching. For a viewer outside the barrier, any match against a barriered record shows only as a redacted restricted match (no name, no matter, no ID — e.g. *"possible duplicate: restricted record, refer to Risk & Compliance"*), is counted, and sends conflict checks to Risk & Compliance as restricted matches do today (while dismissing or merging such a duplicate candidate stays refused).
2. **Step 2 — Client (`person` / `organisation`) Cascade (`S1-09b`, Decision 5):**
   - An active barrier targeting `('person', P)` or `('organisation', O)` hides `P`/`O` across People/Organisations lists, detail/edit profiles, notes/links/merge history, pickers, client rate overrides (`#33`), client CDD/registers, client documents, and PMS client summaries, **and cascades** to cover every matter where `(client_id = target_id OR additional_client_ids_json ? target_id)` (plus every enquiry, quote, task, sign-off, register, key date, calendar sync, chase, MOA request, notification, outbox item, and generated document linked to those matters or directly to `P`/`O`) — while keeping conflict search and duplicate detection matching with redacted output (`R900`).
   - An active barrier targeting `('document', D)` (`S1-09b`) hides generated document `D` (`public.documents`) across document lists, downloads (`GET /api/documents/download`), deletions, audit logs, and global search without hiding its parent matter or SharePoint matter folder.
3. **Step 3 — HR Staff Matters (`is_staff_matter = TRUE`, `ADR 0014` preserved — NO legacy fallback):**
   - The former runtime `has_ethical_wall` legacy fallback is **removed** (`R885`): after `0031`, active information barrier tables are the sole runtime authority for ethical walls.
     - *Definitive integrity check only (`R885`):* If any runtime query observes `matters.has_ethical_wall = TRUE` with **zero rows at all (neither `'active'` nor `'lifted'`)** in `information_barrier_targets`, it emits a structured zero-PII error telemetry event `barrier.integrity_mismatch` (`{ tenantId, correlationId, matterId }`) rather than maintaining a parallel access rule.
     - *Only exception on lifting a migrated wall (`R898`):* Lifting the **last active barrier** on a **non-staff matter** (`is_staff_matter = FALSE`) where `source_kind = 'migrated_ethical_wall'` clears `matters.restricted_access_user_ids_json` in the same transaction (recording the previous person IDs in the `'barrier-lift'` audit entry) so legacy allow-lists do not keep the matter restricted after lift. Staff matters (`is_staff_matter = TRUE`) always retain their `restricted_access_user_ids_json`.
   - If the matter is `is_staff_matter = TRUE` (or carries a non-empty `restricted_access_user_ids_json`) and **no active barrier blocks `V`** (note: if an active barrier *does* also cover that staff matter and excludes/denies `V`, Step 1 already returned `false`):
     - If `V` holds `matter:restricted:access` -> **ALLOW (`true`)** (`ADR 0014`).
     - Else if `restricted_access_user_ids` is **non-empty** -> **ALLOW iff `V` is in `restricted_access_user_ids`** (named participants left off a non-empty staff-matter allow-list remain excluded).
     - Else (`restricted_access_user_ids` is empty) -> **ALLOW iff `V` is a named participant** defined **once** across the codebase (one TypeScript list plus one SQL fragment generated from it, used identically by `visibilitySql.ts`, `canAccessMatter`, migration `0031` backfill, and the SharePoint compiler — `R899`, Decision 17): **`responsiblePartnerId` (`responsible_partner_id`), `supervisingPartnerId` (`supervisor_id`), `leadFeeEarnerId` (`responsible_fee_earner_id`), or in `teamMemberIds` (`opening_record_json->'teamMemberIds'`)**. **`relationshipPartnerId` (and the former `originatingSolicitorId` / `responsibleSolicitorId` document-path fields) is NOT a named participant** (`Rule A` unified everywhere across SQL, SharePoint document store, search, notifications, key dates, and TypeScript, `R886`, `R899`).
4. **Step 4 — Unrestricted Records:** Accessible, subject to functional RBAC permissions and existing personal `Draft` enquiry / employee-client CDD / own-matter finance rules.

### 3.2 Barrier Administration, Role Separation & Self-Denial Guard (Decisions 7, 8 & 9)

- **Decision 7 (Strict Role Matrix):** Only **`risk_compliance`** and **`managing_partner`** hold `'barrier:view'` (`requiresMfa: false`) and `'barrier:manage'` (`requiresMfa: true`). The **`admin`** role holds **neither** permission. The Administration page may display only an aggregate masked count (`Active information barriers: N`), returning zero barrier names, target IDs, or principals.
- **Decision 8 (Non-Denied Governance Separation vs Self-Denial Prohibition):**
  1. A holder of `barrier:view` / `barrier:manage` (with MFA verified for mutations) who is **NOT** on a barrier's allow-list and **NOT** on its `deny` list may view and administer that barrier's governance record (`BAR-...`, non-confidential name, compliance reason, source kind, approver, and principal lists) and update targets/principals/approver or lift it. All protected targets (`matter`, `person`, `organisation`, `document`) for which that manager fails §3.1 have their confidential titles/numbers/names replaced by **`Restricted target — outside your allow-list`**.
  2. **Anyone listed with `effect = 'deny'` on a barrier CANNOT view, change, or lift that barrier under any circumstance, regardless of holding `barrier:view`, `barrier:manage`, `admin:access`, or `matter:restricted:access` (`SELF_DENIAL_OVERRIDE_FORBIDDEN`).**
- **Decision 9 (Approver Rule):** The `risk_compliance` or `managing_partner` user recording a manual or conflict-decision barrier may name **themselves** as `approved_by_person_id` (single compliance approver) or select another eligible `barrier:manage` employee.

### 3.3 Leaver Reassignment Rule (Decisions 13 & 15, `#27`)

When `reassignLeaverOwnedRecords` (`src/server/services.ts:2936–3085`) transfers a leaver's matters to `toEmployeeId`:
1. **No automatic barrier widening:** Reassignment **NEVER** inserts `toEmployeeId` into (or removes `fromLeaverId` from) `information_barrier_principals` or any barrier allow-list. Adding someone to a barrier is an audited compliance approval decision.
2. **Existing non-barriered staff matters unchanged:** For matters where `isStaffMatter = TRUE` (or non-empty `restrictedAccessUserIds`) and **no active barrier covers the matter**, `services.ts:2961–2970` retains its exact existing behaviour (replacing `fromLeaverId` with `toEmployeeId` in `restricted_access_user_ids_json`).
3. **Open tasks & enquiries move with the barriered matter, staying hidden (Decision 15):** Open tasks and open enquiries linked to a transferred barriered matter also move (`task.assignedPersonId` / `enquiry.assignedToId` updated to `toEmployeeId`) inside the same transaction so nothing is left unassigned. They remain hidden from `toEmployeeId` across UI/SQL until Risk & Compliance decides (and `R894` recipient checks stop reminders reaching them).
4. **Risk & Compliance review task on barriered matters:** Whenever ownership (`responsiblePartnerId`, `supervisingPartnerId`, or `leadFeeEarnerId`) of a matter covered by one or more active barriers moves to `toEmployeeId` and `toEmployeeId` fails §3.1 access for that matter, `reassignLeaverOwnedRecords` updates the matter ownership (and linked open tasks/enquiries) inside the same transaction without granting barrier access (`toEmployeeId` cannot view them), and idempotently raises a Risk & Compliance review task (`task_type` `systemKey: 'review'`, `autoTrigger: 'barrier_leaver_reassignment'`, linked to `('information_barrier', barrier.id)`, assigned to active non-denied `barrier:manage` holders, using strictly non-confidential wording naming only the barrier ID `BAR-...` and **how many tasks and enquiries moved with the matter as a count only**, never confidential client/matter titles).

---

## 4. Enforcement Architecture, Required Barrier Context & `ADR 0019` Amendment

### 4.1 One Shared SQL Module (`core/src/tenancy/visibilitySql.ts`)

Move and unify all entity visibility SQL builders into **`core/src/tenancy/visibilitySql.ts`** (re-exported via existing symbols in `intakeQuoteRepository.ts` / `registerRepository.ts` / `taskWorkflowRepository.ts` so internal repository imports remain additive):

- **`buildTargetBarrierHiddenSql(targetType, targetIdExpr, viewerParamIndex)`:**
  ```sql
  EXISTS (
    SELECT 1
    FROM public.information_barrier_targets ibt
    JOIN public.information_barriers ib
      ON ib.tenant_id = ibt.tenant_id
     AND ib.id = ibt.barrier_id
    WHERE ibt.tenant_id = $1
      AND ib.status = 'active'
      AND ibt.target_type = '<targetType>'
      AND ibt.target_id = <targetIdExpr>
      AND (
        EXISTS (
          SELECT 1
          FROM public.information_barrier_principals ibp_d
          WHERE ibp_d.tenant_id = ib.tenant_id
            AND ibp_d.barrier_id = ib.id
            AND ibp_d.person_id = $<viewer>::text
            AND ibp_d.effect = 'deny'
        )
        OR NOT EXISTS (
          SELECT 1
          FROM public.information_barrier_principals ibp_a
          WHERE ibp_a.tenant_id = ib.tenant_id
            AND ibp_a.barrier_id = ib.id
            AND ibp_a.person_id = $<viewer>::text
            AND ibp_a.effect = 'allow'
        )
      )
  )
  ```
- **`buildMatterHiddenFromViewerSql(alias, viewerParamIndex, hasRestrictedAccessParamIndex)`** (or boolean `'FALSE'` for outbox/diary where `matter:restricted:access` is never exempt):
  Enforces in exact SQL order matching §3.1:
  1. Direct matter barrier hidden (`buildTargetBarrierHiddenSql('matter', `${alias}.id`, viewerParamIndex)`) -> `TRUE` (unbypassable).
  2. Client barrier cascade (`person` / `organisation` via `${alias}.client_id` and `${alias}.additional_client_ids_json`, active in `S1-09b` — tables queried safely via `'person'`/`'organisation'` targets which are empty in `S1-09a`) -> `TRUE` (unbypassable).
  3. Unified **`Rule A`** HR staff-matter / explicit-allow-list check (`is_staff_matter = TRUE OR jsonb_array_length(explicitAllow) > 0`): hidden iff `NOT ($<hasRestricted>::boolean = TRUE)` AND (when explicitAllow non-empty: NOT `explicitAllow ? $<viewer>`; when explicitAllow empty: NOT named participant/teamMember). *(Zero `has_ethical_wall` runtime bypass or fallback!)*
- **`buildPersonVisibleSql`**, **`buildOrganisationVisibleSql`**, **`buildDocumentVisibleSql`**, **`buildEnquiryVisibleSqlPredicate`**, **`buildQuoteVisibleSqlPredicate`**, **`buildTaskVisibleSqlPredicate`**, **`buildSignOffVisibleSqlPredicate`**, **`buildRegisterRecordVisibleSqlPredicate`**, **`buildKeyDateVisibleSqlPredicate`**, **`buildAdminOutboxVisibleWhereSql`**: compose exclusively from `buildTargetBarrierHiddenSql` and `buildMatterHiddenFromViewerSql`.

**Eliminating repository `if (hasRestrictedMatterAccess)` bypasses:**
No repository method may branch to skip matter visibility SQL when `options.hasRestrictedMatterAccess` is `true`! All scoped queries pass `$hasRestrictedAccess` into `buildMatterHiddenFromViewerSql`, where `matter:restricted:access` applies **solely** inside Step 3 (non-barriered HR staff matters).

### 4.2 Converging All Cache-Column Predicates & Four Rules (`R886`, `R891`)

`S1-09a` converges every inline predicate onto `core/src/tenancy/visibilitySql.ts`:
1. **`core/src/tenancy/matterRepository.ts`** (`:1946–1957, 2237, 2399, 2589, 2872, 3051–3100, 3483, 3509`) -> calls `buildMatterHiddenFromViewerSql` everywhere (including `countVisibleActiveMattersByOrgIds`).
2. **`core/src/tenancy/taskWorkflowRepository.ts`** (`:505–525, 572–577, 627–640, 1753–1793, 2553–2558`) -> direct matter links, linked key dates, `SIGN_OFF_VISIBLE_SQL_PREDICATE`, `listNotificationsForUser`, and `getRecentlyViewedForUser` call `buildMatterHiddenFromViewerSql` (+ `S1-09b` client links).
3. **`core/src/tenancy/keyDateRepository.ts`** (`:370–395, 884, 1044, 1241, 1276, 1521`) -> calls `buildMatterHiddenFromViewerSql`.
4. **`core/src/tenancy/searchRepository.ts`** (`:139–382`, including **`R891`** leak at `:161–168` where participants are ORed alongside `explicitAllowJson`) -> converges onto `buildMatterHiddenFromViewerSql`, `buildPersonVisibleSql`, `buildOrganisationVisibleSql`, and `buildDocumentVisibleSql`.

### 4.3 Mandatory In-Memory `ViewerBarrierContext`, Repository Scoping & Parity (`R884`, `R889`, `R890`)

1. **Required `ViewerBarrierContext` parameter (`R884` — Blocking):**
   Every in-memory matter/document/visibility access helper takes a **required** parameter of nominal branded type **`ViewerBarrierContext`** (e.g. `barrierContext: ViewerBarrierContext`):
   - `canAccessMatter` (`core/src/domain/rbac/resolver.ts:629`)
   - `canPersonAccessMatter` (`src/domain/rbac.ts:540` & `src/server/rbacRuntime.ts:210`)
   - `canActorAccessMatterRecord` (`core/src/domain/document-generation/permissions.ts:223`)
   - `canActorAccessGeneratedDocument` (`core/src/domain/document-generation/permissions.ts:276`)
   - `canUserAccessMatter` (`src/domain/employment.ts:879` & `src/server/rbacRuntime.ts:378`)
   - `buildRecordVisibility` (`src/server/visibility.ts:19`)
   - **Rule 7 verified unaffected (`cd64a46`):** `core/src/api/index.ts` (2,931 lines) exports **none** of these six functions (`0` matches in `core/src/api/index.ts`), so making `ViewerBarrierContext` required breaks zero client extensions under Rule 7. (Pure barrier types / snapshot interfaces added to `@platform/core-api` v`2.7.0` remain strictly additive.)
   - **Closed construction (`R884`):** Only `TenantInformationBarrierRepository` (in `core/src/tenancy/informationBarrierRepository.ts`) constructs a live `ViewerBarrierContext` for a tenant/viewer/target set, plus one explicit constant **`NO_BARRIERS_SYSTEM_CONTEXT`** exported from `@platform/core` for non-user-facing system operations only.
   - **Hard prohibition:** **`NO_BARRIERS_SYSTEM_CONTEXT` is NEVER allowed on a path that returns data to a user or sends a message to a person.**
   - **Compile-time + AST Guard verification:** `tsc --noEmit` rejects any un-updated call site out of the **`102`** verified non-test call sites (`S1-09a §2.2b`). In addition, a new AST guard test **`src/server/__tests__/noBarriersSystemContextGuard.test.ts`** scans every TypeScript file in `core/src/` and `src/` for any reference to `NO_BARRIERS_SYSTEM_CONTEXT` and asserts every occurrence belongs to a small, named allow-list that can only shrink (currently at most `3` system paths: `storePostgresImport.ts:201` seed/import helper, `documentStoreServices.ts:2380/2428` background SharePoint sync/reconciliation worker prior to response filtering, and `services.ts:18890` `rerunAutomaticPmsMatching` which returns `{ totalLinks }` only).
   - *(Note: The earlier draft note that "`canAccessMatter` throws/fails closed if `activeBarriers` indicates a `hasEthicalWall` mismatch" is removed because mandatory `ViewerBarrierContext` covers all barrier types at compile time and `R885` eliminates dual sources of truth.)*

2. **Target-scoped hydration — zero whole-tenant barrier load (`R889`):**
   - `TenantInformationBarrierRepository` exposes **`listBarrierContextForTargets(ctx, viewerId, targets)`** where `targets` specifies the exact `{ matterIds?, personIds?, organisationIds?, documentIds? }` (plus automatic `client_id` / `additional_client_ids_json` lookup for matters in `S1-09b`). It queries `information_barrier_targets`, `information_barriers`, and `information_barrier_principals` strictly filtered by `target_id = ANY(...)` — never loading all tenant barriers onto a request path.
   - Multi-row lists use `visibilitySql.ts` SQL predicates directly. `src/server/__tests__/noWholeTenantLoadInRequestPaths.test.ts` remains green with **zero** new allow-list entries.

3. **Extended Cartesian SQL-vs-TS Parity Test (`R890`, `R899`, Decision 17):**
   - **`S1-09a` (`core/tests/information-barriers-s109a.test.ts`):** Proves 100% boolean equality between SQL `buildMatterHiddenFromViewerSql` and TS `canAccessMatter` / `canPersonAccessMatter` across `{ isStaffMatter ∈ {T,F} × hasEthicalWall ∈ {T,F} × activeBarrier ∈ {none, singleAllow, singleDeny, singleAllowAndDeny, twoOverlappingAllowAndNotAllow} × hasRestrictedAccessPerm ∈ {T,F} × restrictedAllowList ∈ {empty, includesViewer, excludesViewer} × participantRole ∈ {none, responsiblePartner, supervisingPartner, leadFeeEarner, teamMember, relationshipPartner} }`, varying each participant role separately and explicitly testing `relationshipPartner` as its own case (excluded from named participants).
   - **`S1-09b` (`core/tests/information-barriers-s109b.test.ts`):** Extends the parity matrix across `person`, `organisation`, and `document` targets, client-to-matter cascades via **both** `matters.client_id` and `matters.additional_client_ids_json`, and enquiries & quotes linked to a barriered client (`linked_person_id`, `linked_organisation_id`, `converted_matter_id`, `source_enquiry_id`).

### 4.4 Mandatory Rule for All Background Jobs & Outbound Senders (`R894`, `#24`, `#35`)

> **Rule (`R894`):** A background job may read across the tenant, **but everything it sends or shows to a person MUST be checked against that recipient's `ViewerBarrierContext`** (`listBarrierContextForTargets` covering all referenced matters, clients, and documents).

Verification across **every job in `JOB_PERMISSIONS`** (`src/server/actionPermissions.ts:1061–1157`) plus in-app sending paths at `cd64a46`:

| Job / Sending Path | `JOB_PERMISSIONS` / Source `file:line` (`cd64a46`) | Sends to People? | Recipient `ViewerBarrierContext` Check (`S1-09a` + `S1-09b`) |
|---|---|---|---|
| **`provision`** (`tenant:provision`) | `actionPermissions.ts:1062–1069` | No (infra DB provisioning only) | N/A — emits zero user data or messages. |
| **`migrate`** (`tenant:migrate`) | `actionPermissions.ts:1070–1077` | No (schema migration only) | N/A — `0031` logs `{ count }` of migrated walls only (`R887`), zero names. |
| **`seed-demo`** (`tenant:seed_demo`) | `actionPermissions.ts:1078–1085` | No (non-live seeding only) | N/A — synthetic fixture seeding only. |
| **`key-date-reminders`** (`keydate:run_reminders`) | `actionPermissions.ts:1086–1094`; `services.ts:28344–28580`; `src/domain/keyDateReminders.ts:165–222`; `src/domain/keyDates.ts:638–665` | **Yes** (reminders, tasks, notifications) | Hydrates per-recipient `ViewerBarrierContext` for candidate recipients on due matter (`S1-09a`) + matter's primary/additional clients (`S1-09b`); blocked recipients receive zero reminders/tasks/notifications. |
| **`usage-retention-purge`** (`document_generation:purge_usage`) | `actionPermissions.ts:1095–1102` | No (retention delete + count log) | N/A — sends nothing to people. |
| **`enquiry-retention-anonymise`** (`enquiry:run_retention_anonymise`) | `actionPermissions.ts:1103–1112` | No (PII anonymisation + count log) | N/A — sends nothing to people. |
| **`register-reminders`** (`register:run_reminders`) | `actionPermissions.ts:1113–1121`; `services.ts:35110, 35231, 35291` | **Yes** (overdue review notifications/emails/Teams) | Passes recipient's `ViewerBarrierContext` into `canPersonAccessMatter` (`S1-09a`) and client barrier check for `personId`/`organisationId` registers (`S1-09b`); suppresses blocked recipients cleanly. |
| **`outbox-drain`** (`notification:drain_outbox`) | `actionPermissions.ts:1122–1129`; `services.ts:35889`; `core/src/integrations/email/outboxDrain.ts:175`; `core/src/integrations/teams/outboxDrain.ts:128` | **Yes (`#24`)** (email & Teams delivery) | **Before** `sender.send` / `notifier.sendActivity`: for internal messages (`email_outbox.recipient_person_id IS NOT NULL` or any `teams_activity_outbox` row) linked to `matter_id`, `quote_id`, `enquiry_id`, `related_matter_ids_json`, `target_person_id`, or `target_organisation_id`, re-checks recipient's live `ViewerBarrierContext`; blocked messages transition to **`'dropped_barrier'`** with zero-PII audit/telemetry. Wait-window barrier creation also cancels pending internal outbox rows in-TX. |
| **`notification-digests`** (`notification:send_digests`) | `actionPermissions.ts:1130–1138`; `services.ts:36180, 36329, 36429` | **Yes** (daily/weekly digest emails) | Re-verifies every undigested notification item against recipient's `ViewerBarrierContext` (`S1-09a` matter + `S1-09b` client/doc) via `canPersonAccessMatter`; excludes blocked items (incrementing `suppressedRevokedCount`); stamps `recipient_person_id` & `related_matter_ids_json` on queued digest row for `#24` drain re-check. |
| **`quote-expiry`** (`quote:run_expiry`) | `actionPermissions.ts:1139–1147`; `services.ts:35665–35803` | No (transitions overdue quotes to `Expired`, stops chases, writes zero-PII audit only) | N/A — sends zero user messages or notifications (`cd64a46` verified). |
| **`communication-chases`** (`communication:run_chases`) | `actionPermissions.ts:1148–1157`; `services.ts:42398, 42788, 43230` | **Yes** (day-7/14 external chase emails + day-21 internal escalation tasks & notifications) | Day-21 escalation checks each candidate fee-earner/partner/team-lead with recipient's `ViewerBarrierContext` (`S1-09a` matter + `S1-09b` client cascade); outbound client emails address external client contacts only. |
| **In-app notification enqueue** (`pushNotification` & immediate email/Teams) | `services.ts:13307–13963` (`:13636, 13657, 13767, 13889`) | **Yes** | `canRecipientReceiveNotification` checks recipient `ViewerBarrierContext` (`matterId` in `S1-09a`; client/document links in `S1-09b`) before inserting `notifications` / `email_outbox` / `teams_activity_outbox`, and stamps attribution columns (`recipient_person_id`, `matter_id`/`quote_id`/`enquiry_id`, target client IDs) onto outbox rows. |
| **Post-commit Key-Date Outlook Calendar Sync** | `services.ts:26118–26165`; `src/domain/keyDateCalendarSync.ts:211–246` | **Yes (`#35`)** (syncs key dates to Entra calendars) | Treats active matter (`S1-09a`) or cascading client (`S1-09b`) barrier as restricted (`isRestricted = true`): never creates Outlook events and deletes existing `externalEvents`. Creating/updating a barrier triggers `runPostCommitKeyDateCalendarSync` post-commit so existing synced events are removed immediately. |

### 4.5 Amending `ADR 0019 §5` for Information-Barrier SharePoint Folders (Decision 10 & `R896`)

Today `core/src/domain/documents/security.ts:264–318` merges `isStaffMatter` and `hasEthicalWall` into a single `subject.isRestricted` boolean, granting `policy.restrictedMatter.groups` (and all `matterTeamMemberIds`) onto broken-inheritance SharePoint folders. Under `S1-D12` and Decision 10, this ADR amends **`ADR 0019 §5`**:
1. Extend `MatterRoutingSubject` (`core/src/domain/documents/types.ts:195–198`) additively with `hasActiveInformationBarrier?: boolean` and `barrierEffectiveAllowedUserIds?: readonly string[]` (`allow \ deny`).
2. **Decision 10:** When `hasActiveInformationBarrier === true`, `compileMatterFolderPermissions` breaks inheritance (`inherit: false`, `reason: 'information_barrier'`), removes department and team groups, grants **ONLY** `barrierEffectiveAllowedUserIds`, and **omits `policy.restrictedMatter.groups` and unallowed `matterTeamMemberIds`**. When `isStaffMatter === true` (or non-empty `restrictedAccessUserIds` for Rule D convergence) and `hasActiveInformationBarrier === false`, existing ADR 0014 / ADR 0019 oversight groups (`policy.restrictedMatter.groups`) and staff-matter allow-list rules are preserved unchanged.
3. `executeUserMatterDocumentOperation` (`core/src/domain/documents/index.ts:112–116`) and `checkMatterAccessForActor` / `browseMatterDocumentStoreFolder` (`src/server/documentStoreServices.ts:1277–1388`) take required `ViewerBarrierContext` into `canActorAccessMatterRecord` and remove the Rule D participant-union and `matter:restricted:access` bypasses.
4. Any barrier create, target change, principal change, or lift affecting a `'matter'` (or client-cascading matter in `S1-09b`) enqueues `recalculateMatterPermissionsJob` cleanly after commit.
5. **Generated-documents-only scope (`R896`):** `document`-target barriers govern 1Squared generated documents (`public.documents`) in `S1-09b` via SQL and `canActorAccessGeneratedDocument` without creating per-file SharePoint ACLs on individual uploaded files (preserving ADR 0019's 5,000 unique-scope ceiling). Restricting a single file uploaded straight into SharePoint requires putting a barrier on its matter.

---

## 5. Migrating Existing `hasEthicalWall` Matters & Zero-Drift Rule (`R887`, `R888`)

Migration `0031_information_barriers_expand` migrates every pre-existing row in `public.matters` where `has_ethical_wall = TRUE` inside the same per-tenant migration transaction:
1. Inserts one `'active'` row into `public.information_barriers` (`source_kind = 'migrated_ethical_wall'`, `source_matter_id = m.id`, `name = 'Migrated ethical wall (' || COALESCE(NULLIF(m.matter_number, ''), m.id) || ')'`, `reason = 'Migrated from legacy ethical wall flag by migration 0031.'`).
2. **No invented approver (`R887`):** Sets **`approved_by_person_id = NULL`** and **`approved_at = NULL`** unconditionally on every migrated barrier (`chk_info_barriers_approver_consistency` enforces `NULL` approvers only for `source_kind = 'migrated_ethical_wall'`). The `/barriers` list renders `"Migrated, no approver recorded"`, and `job.migrate` logs only `{ migratedEthicalWallCount: N }` (`correlationId` + `tenantId`, zero matter/client names) so the firm can review migrated walls.
3. Inserts `('matter', m.id)` into `public.information_barrier_targets`.
4. **One settled rule for legacy allow-lists (`R888`, `R899`, Decision 17):**
   - If `buildMatterExplicitAllowJsonSql('m')` contains one or more valid employee `people.id` rows in `public.people`, migrate those exact IDs as `'allow'` principals in `information_barrier_principals`.
   - If `buildMatterExplicitAllowJsonSql('m')` is empty (`[]` or `NULL`), migrate the matter's named participants using the **single generated SQL participant fragment** (`m.responsible_partner_id`, `m.supervisor_id`, `m.responsible_fee_earner_id`, and `m.opening_record_json->'teamMemberIds'`; **never** `relationship_partner_id`) validated against `public.people` as `'allow'` principals. This matches TypeScript **Rule A** (`core/src/domain/rbac/resolver.ts:669–684`, using that single shared participant definition), `visibilitySql.ts`, and the SharePoint compiler (`R886`, `R899`).
   - **Lifting a migrated wall (`R898` — sole write exception):** When the **last active barrier** on a **non-staff matter** (`is_staff_matter = FALSE`) is lifted, and that barrier came from `source_kind = 'migrated_ethical_wall'`, the lift clears `public.matters.restricted_access_user_ids_json` (`'[]'::jsonb`) in the same transaction and records the previous person IDs in the `'barrier-lift'` audit entry so the change can be undone. This is the **only** exception to *"barrier code never writes `restricted_access_user_ids_json`"*, strictly limited to non-staff matters; staff matters (`is_staff_matter = TRUE`) always keep their `restricted_access_user_ids_json`.
5. **Access invariance guarantee & proof (`R888`, `R898`, `R899`):**
   - The zero-drift invariance test (`core/tests/information-barriers-s109a.test.ts` + `migrations-postgres.test.ts`) seeds pre-`0031` matters (`has_ethical_wall = TRUE` with explicit allow-list, `has_ethical_wall = TRUE` with empty allow-list under Rule A including a seeded `relationshipPartnerId`, pure `is_staff_matter = TRUE`, and unrestricted open) and verifies after `0031`:
     - Every user permitted by Rule A before `0031` retains exact access (`0` unintended lockouts), and a seeded `relationshipPartnerId` (not otherwise listed or a team member) is not backfilled as an allow principal (`R899`);
     - Excluded standard users gain `0` access;
     - Holders of `matter:restricted:access` outside the allow-list lose their pre-`S1-D12` bypass on walled matters by design while keeping `ADR 0014` access on pure HR staff matters (`is_staff_matter = TRUE, has_ethical_wall = FALSE`);
     - Lifting a migrated wall with an explicit legacy list on a **non-staff** matter clears `restricted_access_user_ids_json`, audits previous person IDs, and restores normal access, whereas its **staff-matter twin** keeps its legacy list (`R898`).
   - **Documented intended convergence change (Rule C -> Rule A & `R899`):** Before `0031`, pre-migration Rule C queries (`matterRepository.canViewerAccessMatterRow`, key-date SQL, `SIGN_OFF_VISIBLE_SQL_PREDICATE`, notifications, recently viewed) hid `has_ethical_wall = TRUE` (and `is_staff_matter = TRUE`) matters with empty allow-lists even from named participants who *could* open them under Rule A on `/matters/[id]`, while `documentGeneration.ts` previously populated `originatingSolicitorId` from `relationshipPartnerId`. Converging all paths onto the single participant rule aligns lists/calendars/sign-offs/notifications/SharePoint cleanly and intentionally removes relationship-partner access through the document path (`S1-09a` PR notes).

---

## 6. Reversible Expand Migration `0031` & Rollback Policy (`R885`, `R898`, `R902`)

- **Version & tracking:** `0031_information_barriers_expand`, `CORE_REQUIRED_SCHEMA_VERSION = '0031'`, `dependsOn: ['0009', '0010', '0013', '0014', '0019', '0020', '0028']`, tracked per tenant in `public.schema_migrations` (`core/src/tenancy/migrations/index.ts`).
- **Expand/contract discipline (Rule 8):** Migration `0031` is purely additive (`CREATE SEQUENCE`, `CREATE TABLE` × 3, indexes, constraints, additive nullable columns + widened status CHECK on `email_outbox` and `teams_activity_outbox`, idempotent backfill of `has_ethical_wall = TRUE` matters). Legacy `matters.has_ethical_wall` and `matters.restricted_access_user_ids_json` columns remain in place (`has_ethical_wall` maintained as a derived transaction-synced boolean; `restricted_access_user_ids_json` never written by barrier code **with the single `R898` exception** when lifting the last active `'migrated_ethical_wall'` barrier on a non-staff matter).
- **Reversible `downSql` (`R902`):** Drops added `email_outbox` / `teams_activity_outbox` columns and restores their prior `status` CHECKs by mapping `'dropped_barrier'` rows to `'dropped_allowlist'` before constraint restoration (do **not** delete those rows, preserving delivery history; matching `migrations/index.ts:2609`), drops barrier indexes, `public.information_barrier_principals`, `public.information_barrier_targets`, `public.information_barriers`, `public.tenant_information_barrier_id_seq`, and deletes `counter_key = 'BAR'` from `public.tenant_record_sequences`. Verified in `core/tests/migrations-postgres.test.ts` and `migrations-down-cli.test.ts` (`up -> down -> up`).
- **Rollback Data-Loss Statement (`0030` runbook style — `R885`, `R898`, `R902`):**
  > **Rolling back deletes barrier data, maps dropped outbox statuses, and narrows `0030` allow-list enforcement on newly walled matters.** Running `0031 -> 0030` deletes every `information_barriers`, `information_barrier_targets`, and `information_barrier_principals` row: all explicit `'deny'` entries, non-matter barriers (`person`, `organisation`, `document`), approver records, and lift history recorded since `0031` are permanently lost, and outbox rows marked `'dropped_barrier'` are mapped to `'dropped_allowlist'` rather than deleted so delivery history stays intact. Pre-existing `has_ethical_wall` and `restricted_access_user_ids_json` columns on `public.matters` remain untouched on unlifted barriers and HR staff matters (lifted `'migrated_ethical_wall'` non-staff matters retain their cleared `[]` allow-list under `R898`). **Because `0031` barrier creation never writes allow principals into `restricted_access_user_ids_json`, any matter that first received an information barrier after upgrading to `0031` retains `has_ethical_wall = TRUE` with an empty `restricted_access_user_ids_json` — under `0030` TypeScript Rule A (`canAccessMatter`), named participants on that matter (and holders of `matter:restricted:access`) can see it again after rolling back to `0030`.** Follow the mandatory newest-first rollback rule (run `0031 -> 0030` using the `S1-09a` migrate container before deploying old app containers). Never roll back `0031` on a live client database without taking a backup and consulting the COLP/MLRO — a forward fix is normally safer.

---

## 7. Both Hosting Models (Rule 6)

The exact same build runs in both single-tenant (dedicated client Azure deployment) and multi-tenant (hosted database-per-tenant SaaS) modes with zero code branches:
- **Database per tenant:** Every tenant database runs `0031_information_barriers_expand` via `caj-migrate-<env>`, maintaining per-tenant sequence counters (`BAR-`) and composite `(tenant_id, ...)` foreign keys enforced inside `SET LOCAL ROLE`.
- **Context sourcing:** Barrier queries, approvals, lifts, and `ViewerBarrierContext` checks take `tenantId` and `actorId` exclusively from `TenantContext` built out of `VerifiedOidcTokenClaims` (`src/platform/tenantRuntime.ts`).
- **Zero infrastructure changes:** Uses existing PostgreSQL 16 Flexible Server, existing App Configuration / TenantConfiguration JSON schema, and existing scheduled jobs; no new Bicep resources or environment variables are needed.

---

## 8. Performance Analysis, Indexes, and Measurement Plan

### 8.1 Scale Context & Index Strategy
At verified demo scale (`data/seed-not-a-law-firm.json`: `16` matters, `52` people, `16` organisations, `12` enquiries, `6` quotes, `29` tasks), barrier tables contain `0–5` active rows and fit inside a single 8 KB heap page. At mid-tier hosted firm scale (`10,000` matters, `25,000` people/organisations, `50–200` active barriers, `20` principals per barrier), the hot-path query is the correlated `EXISTS` visibility probe on `information_barrier_targets`:
1. **`idx_info_barrier_targets_lookup (tenant_id, target_type, target_id, barrier_id)`** makes `EXISTS (SELECT 1 FROM information_barrier_targets ibt ... WHERE ibt.tenant_id = $1 AND ibt.target_type = 'matter' AND ibt.target_id = m.id)` an **`Index Only Scan` on `(tenant_id, target_type, target_id)`**: for the ~98–99% of rows with **no** barrier target, PostgreSQL stops immediately at the leaf index probe in `< 2 µs` without touching heap pages or joining `information_barriers` / `information_barrier_principals`.
2. For the `~1%` of rows that *are* barriered, `PRIMARY KEY (tenant_id, barrier_id)` on `information_barriers` checks `status = 'active'` in `O(1)`, and `PRIMARY KEY (tenant_id, barrier_id, person_id, effect)` on `information_barrier_principals` resolves `deny` and `allow` via two exact B-tree index lookups.

### 8.2 Expected Per-Surface Overhead
| Surface | Expected Extra Cost (Demo Scale) | Expected Extra Cost (`10k` Matters / `25k` Parties / `50` Barriers) | Why It Stays Cheap |
|---|---|---|---|
| **Matter lists & detail** (`matterRepository.listVisibleMattersPageWithCount`) | `< 0.05 ms` | `< 3–5 ms` | Paginated `LIMIT/OFFSET`; index-only probe on `idx_info_barrier_targets_lookup` skips unbarriered rows and only checks client cascade via `client_id` / `additional_client_ids_json`. |
| **Global Search (`S0-25`)** (`searchRepository.searchRecords`) | `< 1–2 ms` | `< 8 ms` | `0018` GIN / trigram indexes match search terms first (`~5–50` candidate rows per CTE), so `buildTargetBarrierHiddenSql` runs only on text-matched candidates rather than full tables. |
| **PMS Roll-ups (`S0-10`)** (`financeServices.ts` + `pmsRepository.getFirmFinanceRollupsSql`) | `< 1 ms` | `< 2–4 ms` | `verifyFinanceActorAndPermission` resolves the viewer's hidden `pms_links` matter codes + barriered client codes **once** per request (via SQL `listHiddenMatterAndClientPmsCodes`) and passes small exclusion arrays into `getFirmFinanceRollupsSql` (`!= ANY`), costing **zero** `EXISTS` checks across millions of `pms_time_entries` / `pms_invoices` rows. |

### 8.3 Measurement Plan
Before opening the `S1-09a` PR (and re-verified on `S1-09b` for client cascades), run a deterministic `EXPLAIN (ANALYZE, BUFFERS)` diagnostic against:
1. Seeded demo database (`16` matters / `52` people); and
2. Synthetic scale database (`2,000` matters, `5,000` people/organisations, `50` active barriers across matters/clients/documents, `500` principals).
Verify zero `Seq Scan` nodes on `information_barrier_targets` or `information_barrier_principals` (`Index Only Scan` / `Index Scan` only) and `< 15 ms` p95 delta on `searchGlobalRecords`, `listVisibleMattersPageWithCount`, and `getFirmFinanceRollupsSql`, recording the measured timings in the `S1-09a` and `S1-09b` PR descriptions.

---

## 9. Consequences & Alternatives Considered

- **Chosen (`information_barriers` + `_targets` + `_principals`, indexed `EXISTS`/`NOT EXISTS`, required `ViewerBarrierContext`):** Clean relational model supporting all 4 target types, explicit allow & deny lists, nullable approvers solely for legacy migrated walls (`R887`), single Rule A convergence (`R886`), compile-time impossible-to-forget barrier context (`R884`), zero stale allow-list copies (`R885`), and exact SQL-vs-TS parity (`R890`).
- **Rejected Alternative A (Extending JSONB arrays on `matters`, `people`, `organisations`, `documents`):** Cannot share approver/reason metadata cleanly across multi-target barriers, cannot track lift history or explicit deny precedence without duplicating logic across four schemas, and risks cache-column drift (`R885`).
- **Rejected Alternative B (Optional `activeBarriers` parameter on `canAccessMatter`):** Fails silently whenever a new or existing call site omits hydration (`R884` Blocking). Required `ViewerBarrierContext` turns missing enforcement into a compile error.
- **Rejected Alternative C (Dropping `matters.has_ethical_wall` immediately in `0031`):** Violates Rule 8 expand/contract safety; retaining `has_ethical_wall` as a purely derived write-only column keeps `0030` rollback safe while preventing runtime dual truth (`R885`).

---

## Amendment (2026-12-31) — Staff-Matter Handover Guard and Extended Leaver Barrier Coverage (`S2-06a`, `S2-06b`)

- **Status:** Accepted (31 December 2026)
- **Roadmap:** Stage 2 Work Package 2, slices `S2-06a` ([docs/roadmap/slices/s2-06a-interactive-handover.md](../roadmap/slices/s2-06a-interactive-handover.md)) and `S2-06b` ([docs/roadmap/slices/s2-06b-leaver-handover.md](../roadmap/slices/s2-06b-leaver-handover.md)), companion to [ADR 0046](./0046-matter-handover.md); backlog item `13` (*Matter transfer*)

### Context

Section 3.3 (Decisions 13 & 15) currently covers `matters`, `people`, `organisations`, `tasks`, and `enquiries` during `reassignLeaverOwnedRecords` (`src/server/services.ts:1634-2047`). Two gaps exist at `develop` (`a6d165b`):

1. **Staff-matter self-handover risk:** On an unbarriered staff matter (`isStaffMatter = TRUE` or non-empty `restrictedAccessUserIds`), `reassignLeaverOwnedRecords` (`src/server/services.ts:1853-1864`) unconditionally removes `fromLeaverId` from and adds `toEmployeeId` to `restricted_access_user_ids_json`. It does **not** check whether `toEmployeeId` is the person the staff matter is about. In addition, `computeStaffMatterStatus` (`src/domain/employment.ts:838-868`) checks only `clientId` and `additionalClientIds`, not `matter_parties`.
2. **Newly moved record types in `S2-06`:** `S2-06` extends leaver reassignment to open `key_dates`, open `register_records` (including undertakings), and open `quotes`. `createAllLeaverBarrierReviewTasksInTx` (`src/server/informationBarrierServices.ts:5283-5476`) currently accepts and counts only matters, people, organisations, tasks, and enquiries, and `keyDates.ts:1085-1087, 1792-1794` rejects assigning a responsible person who cannot access the matter.

### Decision

1. **A staff matter must never pass to the person it is about.**
   - Before transferring any matter or modifying `restricted_access_user_ids_json` (in either interactive or leaver handover), check whether `toPersonId` matches any of:
     - `matters.client_id`,
     - any element of `matters.additional_client_ids_json`, or
     - any row in `public.matter_parties` for that matter where `(entity_type = 'person' AND entity_id = toPersonId)` or `acting_solicitor_person_id = toPersonId`.
   - **Interactive handover:** Refuse with the uniform non-leaking error `HANDOVER_RECIPIENT_INELIGIBLE` (no hint whether the refusal was a staff-matter conflict, party match, or barrier).
   - **Leaver handover:** Never add `toEmployeeId` to `restricted_access_user_ids_json`, and never move that staff matter (or its open tasks, enquiries, quotes, key dates, or register records) to `toEmployeeId`. Hold the matter back with its existing owner unchanged and raise an urgent, idempotent, count-only review task (`autoTrigger: 'staff_matter_leaver_reassignment'`, strictly non-confidential wording naming no client, employee, or matter title) assigned to active, non-conflicted holders of `matter:restricted:access` or `barrier:manage`. Because built-in Risk & Compliance does not hold `matter:reassign_ownership` (`R1090`), the task tells reviewers — without naming the matter to anyone who cannot see it — that someone holding both `matter:reassign_ownership` and access to the matter must propose the handover (add no permissions; `S2-06a` permits `from_person_id` to be a leaver so the held-back matter can later be handed over to a third eligible person). If no eligible holder exists, notify active admins with a count-only alert (same pattern as `notifyUnassignedLeaverBarrierReviews`). **Non-disclosure (`R1082`):** No count, result field, handover audit entry, `matter_handover_items` row, or confirmation task returned to or readable by the person running the handover or `toEmployeeId` (even when they are the same person) may reveal that a staff matter was held back. Only the restricted `staff_matter_leaver_reassignment` review task and restricted `staff_matter_review` audit entry — visible solely to active non-conflicted `matter:restricted:access` / `barrier:manage` reviewers — record it.
   - This supersedes the previous sentence in §3.3 item 2 (*"retains its exact existing behaviour"*) solely for the case where `toEmployeeId` is the subject/party of the staff matter. Non-conflicted staff-matter replacements continue to replace `fromLeaverId` with `toEmployeeId` in `restricted_access_user_ids_json` as before.

2. **Extend Decisions 13 & 15 to key dates, non-approval register records and quotes (employment fields stay manual).**
   - During a leaver handover touching a matter or client covered by an active information barrier that excludes or denies `toEmployeeId`:
     - `information_barrier_principals` is **never** widened.
     - Eligible open `key_dates`, open non-approval `register_records` (`approvalRules === null`, moving `owner_id` — never `givenByPersonId`, and never `owner_id` on approval registers such as `sign_off`, `high_risk_opening`, or `breach`; eligible pending `assigned_approver_id` may move per [ADR 0046](./0046-matter-handover.md)), and open `quotes` (`prepared_by_id`) move inside the handover transaction so nothing is orphaned, while remaining hidden from `toEmployeeId` across SQL, UI, reminders, and calendar sync.
     - The leaver handover uses a dedicated repository update rather than `reassignKeyDateTeamAndOwners` (which throws `KEY_DATE_VALIDATION_ERROR` for blocked recipients), and runs `syncKeyDateCalendarsForMatterIds` (`src/server/keyDateCalendarSyncService.ts:534`) post-commit so the leaver's Outlook events are removed and none are created for the blocked recipient.
     - `createAllLeaverBarrierReviewTasksInTx` includes moved key-date, register-record, and quote counts in its count-only Risk & Compliance review task (`barrier_leaver_reassignment`) without revealing record titles, client names, or matter numbers.
   - Employment supervision fields (`lineManagerId`, `supervisingPartnerId`, `timesheetApproverId`, `holidayApproverId`, `onboardingBuddyId`, `people.supervisor_id`, `showsWorkOfId`, `supportsIds`) are **never** moved automatically during leaver handover because line manager and supervising partner grant HR record access (`src/domain/rbac.ts:402-416`).

### Consequences

- Two-tenant isolation tests in `S2-06a` and `S2-06b` must cover: (a) leaver handover of a staff matter where `toEmployeeId` (including when `runner === toEmployeeId`) is `client_id`, in `additional_client_ids_json`, or in `matter_parties` (verifying no transfer, no allow-list edit, zero leakage to runner/replacement in results, `matter_handover_items`, audit, or confirmation task, and restricted count-only review task created); (b) interactive handover refusal with uniform `HANDOVER_RECIPIENT_INELIGIBLE`; and (c) leaver handover of a barriered matter moving key dates, undertakings, and quotes without widening the barrier or leaking names/titles.

### Corrections (`S2-06b`, 1 January 2027 — `R1134`, `R1135`, `R1137`)

- **`R1134`:** Staff-matter hold-back also applies to open child records on a staff matter about `toEmployeeId` when the leaver does **not** own that matter, and applies identically to a separate `undertakingsToEmployeeId`. Held-back undertakings are excluded from the `undertaking:manage` check before refusal. No `matter_handover_items` row is written for anything linked to a held-back matter (including cancelled outbox messages). Open interactive handover proposals on a held-back matter are left alone unless the leaver is `to_person_id`.
- **`R1135`:** Leaver handover responses return only the count of moved items visible to the runner, omit `unassignedBarrierReviewCount`, and omit record counts from the leaver's audit entry. Screens always show `"Records you can't view may also have moved"`.
- **`R1137`:** Non-approval registers other than undertakings (`complaint`, `cdd`, custom types) move `owner_id` only when the replacement holds that register type's permission; otherwise `owner_id` stays unchanged, `flagged_manual` is recorded, and a count-only line is added to a Risk & Compliance review task.

### Corrections (`S2-06b` PR #108 review, 1 January 2027 — `R1142`, `R1145`)

- **Who can see review tasks (`R1142`):** Tasks with `auto_trigger` in `barrier_leaver_reassignment`, `staff_matter_leaver_reassignment`, or `flagged_register_leaver_reassignment` are visible **only** to the colleagues assigned to them (`assigned_person_id` or `assigned_person_ids_json`). This rule is enforced in the shared SQL visibility predicate (`buildAssigneeOnlyReviewTaskHiddenSql`), `_vis_hidden_tasks`, `canViewTask`, `filterVisibleTaskIdsInTx`, direct by-ID reads, counts, search, audit entries about the task, and handover ledger filtering. Being the creator or person who ran the handover is never sufficient.
- **Flagged register task trigger & fallback (`R1142`):** Flagged register manual-reassignment tasks use their own trigger (`flagged_register_leaver_reassignment`) and are never assigned to the replacement or undertakings recipient. When no primary reviewer is available for `staff_matter_leaver_reassignment` or `flagged_register_leaver_reassignment`, the task falls back to active `admin:access` holders who are not the leaver, either recipient, or a client/party on a held-back matter (preserving unassigned `barrier_leaver_reassignment` behaviour when all `barrier:manage` holders are denied). Unassigned alerts exclude conflicted parties.
- **Reviewer departure & ordinary task routes (`R1142`):** When a reviewer leaves, these three task types never move to the leaver's replacement: the leaver is removed, remaining reviewers stay, and eligible reviewers are re-selected only if none remain. Ordinary `saveTaskRecord` and `takeTaskRecord` routes refuse claiming, team assignment, forging/changing triggers, or assigning ineligible/excluded colleagues (including barrier-denied principals).
- **Staff-matter hold-back accuracy & indirect links (`R1145`):** A `staff_matter_leaver_reassignment` task and `staff_matter_review` audit entry are raised only when something on a staff matter was genuinely held back (closed staff matters and undertakings-only conflicts without undertakings no longer trigger false reviews). Indirect links are discovered and held back too: task → quote, task → enquiry, task → key date (`linked_key_date_id` and `task_linked_records`), key date → enquiry, and register record → enquiry.
