# ADR 0044: Core Information Barriers, Strict Allow/Deny Precedence, and Unified Visibility Enforcement (`S1-09`)

- **Date:** 2026-11-29
- **Status:** Proposed — Awaiting Claude Code plan review and product owner approval before `S1-09` build
- **Roadmap:** Stage 1 Work Package 4, slice `S1-09` ([docs/roadmap/slices/s1-09-information-barriers.md](../roadmap/slices/s1-09-information-barriers.md)); Stage 1 decisions `S1-D9` and `S1-D12`; backlog item `33` (superseding legacy `hasEthicalWall` storage from `B12`)
- **Builds on / amends:** Builds on [ADR 0014](./0014-staff-matter-access-by-permission.md) (HR staff-matter oversight), [ADR 0028](./0028-tenant-database-and-repositories.md) (per-tenant PostgreSQL & repositories), [ADR 0029](./0029-finance-data-delivery.md) (finance data delivery & PMS roll-ups), [ADR 0032](./0032-configurable-registers-engine.md) (registers engine), [ADR 0039](./0039-client-due-diligence-cdd-workflow.md) (`cdd` & client register visibility), [ADR 0042](./0042-generic-communication-chasing-mechanism.md) (chasing & Admin Email Outbox), and [ADR 0043](./0043-money-on-account-requests-and-receipts.md) (Money on Account). **Amends [ADR 0019](./0019-inheritance-based-document-permission-model.md) §5** for information-barrier SharePoint folders (see §4.4).

---

## 1. Context

Across Stage 0 and Stage 1 (`S0-03`, `S0-10`, `S0-16`–`S0-18`, `S0-24`, `S0-25`, `S1-02a`, `S1-04`–`S1-08`), ethical walls were represented only by a boolean column `public.matters.has_ethical_wall` and a JSONB cache array `public.matters.restricted_access_user_ids_json` (`core/src/tenancy/migrations/index.ts:946–1010`). That design fails Stage 1's exit requirements (Stage 1 plan §2 item `33`, `S1-D9`, `S1-D12`) for four verified reasons at `develop` (`cd64a46`):

1. **No first-class barrier entity or target diversity:** Legacy columns apply solely to `matters`. There is no table representing an information barrier with its own name, reason, recorded approver (`approved_by_person_id`, `approved_at`), explicit deny list, lifecycle history (`active` / `lifted`), or targets spanning **`matter`**, **`person`**, **`organisation`**, and **`document`**.
2. **`matter:restricted:access` currently bypasses ethical walls (`S1-D12` breach / `B4` note):**
   - `canAccessMatter` (`core/src/domain/rbac/resolver.ts:654–657`) returns `true` for any holder of `matter:restricted:access` as soon as `isRestricted` is true — before checking whether the matter is an ethical wall or whether the actor is excluded from `restrictedAccessUserIds`.
   - Every SQL repository mirrors that bypass via top-level `if (hasRestrictedMatterAccess)` branches that skip `buildMatterHiddenFromViewerSql` or inline restriction clauses (`matterRepository.ts:2058–2063, 3473`, `intakeQuoteRepository.ts:1452, 1532, 2281, 2320, 2391, 3107, 3423, 3455, 3479, 3511`, `taskWorkflowRepository.ts:988, 1092, 1708, 2208, 2535`, `keyDateRepository.ts:1225, 1586, 1894`, `registerRepository.ts:702, 813`, `searchRepository.ts:160`).
3. **Cache-column SQL predicates have not yet fully converged onto `buildMatterHiddenFromViewerSql`:**
   While `registerRepository.ts:40–48` converged onto `buildMatterHiddenFromViewerSql` (`intakeQuoteRepository.ts:908–939`) in `S1-04`, four repository families still inline raw checks against `restricted_access_user_ids_json`:
   - `matterRepository.ts:2237–2241, 2399–2403, 2589–2593, 2872–2876, 3094–3098, 3483–3487`
   - `taskWorkflowRepository.ts:505–525, 572–577, 634–638, 1753–1793, 2553–2558` (linked key dates, direct `task_linked_records` matter links, sign-offs / `SIGN_OFF_VISIBLE_SQL_PREDICATE`, notifications, and `recently_viewed`)
   - `keyDateRepository.ts:378, 884–888, 1044–1048, 1241–1245, 1276–1280, 1521–1525`
   - `searchRepository.ts:152–170` (which additionally ORs named participants/team members alongside `explicitAllowJson`, allowing an excluded participant through if another branch matched)
4. **ADR 0019 §5 SharePoint folder conflict with `S1-D12`:**
   Note that `feature-list.md` row `33` cites `ADR 0014, ADR 0029` (the finance delivery ADR excluding restricted matters from PMS roll-ups), while SharePoint folder permission compilation is governed by **`ADR 0019`** (`docs/decisions/0019-inheritance-based-document-permission-model.md`). Today, `compileMatterFolderPermissions` (`core/src/domain/documents/security.ts:264–318`) adds both `subject.matterTeamMemberIds` and `policy.restrictedMatter.groups` (oversight Entra groups) whenever `subject.isRestricted` is true, and `executeUserMatterDocumentOperation` (`core/src/domain/documents/index.ts:112–116`) lets `matter:restricted:access` through. Under `S1-D12`, oversight groups and `matter:restricted:access` holders must remain permitted on pure HR staff matters (`ADR 0014`), but must **never** gain SharePoint folder access on an information barrier unless explicitly allow-listed (and never when denied).

Because this defines new core database tables with composite foreign keys, a security-critical precedence rule across SQL and TypeScript, migration of existing walls, and an amendment to ADR 0019 §5, it requires an Architecture Decision Record before implementation begins.

---

## 2. Data Model (`0031_information_barriers_expand`)

All barrier state is stored per-tenant in three relational tables plus a monotonic sequence, managed solely through `TenantInformationBarrierRepository` and shared SQL visibility helpers inside `@platform/core`:

### 2.1 Sequence
- `CREATE SEQUENCE IF NOT EXISTS public.tenant_information_barrier_id_seq START WITH 1 INCREMENT BY 1;`
- Sequence key `'BAR'` registered in `public.tenant_record_sequences` (`BAR-000001`), following the `R460` non-`setval` allocation pattern (`migrations/index.ts:758–770`).

### 2.2 `public.information_barriers`
One header row per barrier instance (manual or conflict-triggered), carrying governance, approval, and lifecycle columns:

| Column | Type & Constraints | Purpose |
|---|---|---|
| `tenant_id` | `TEXT NOT NULL` | Verified tenant identifier (`$1` only) |
| `id` | `TEXT NOT NULL` | `BAR-000001` monotonic ID |
| `name` | `TEXT NOT NULL CHECK (length(trim(name)) > 0)` | Short non-confidential governance title (e.g. `Project Harbour conflict screen`) |
| `reason` | `TEXT NOT NULL CHECK (length(trim(reason)) > 0)` | Recorded compliance rationale |
| `status` | `TEXT NOT NULL CHECK (status IN ('active', 'lifted'))` | Only `'active'` barriers restrict access; `'lifted'` rows stay immutable for audit |
| `source_kind` | `TEXT NOT NULL CHECK (source_kind IN ('manual', 'conflict_decision', 'migrated_ethical_wall'))` | Origin of the barrier |
| `source_matter_id` | `TEXT NULL` | FK `(tenant_id, source_matter_id) REFERENCES public.matters (tenant_id, id) ON DELETE SET NULL` when created from a conflict decision or migrated wall |
| `source_conflict_match_id` | `TEXT NULL` | Conflict hit ID on `source_matter_id` when `source_kind = 'conflict_decision'` |
| `approved_by_person_id` | `TEXT NOT NULL` | Recorded approver (`people.id` in the same tenant, FK `(tenant_id, approved_by_person_id) REFERENCES public.people (tenant_id, id) ON DELETE RESTRICT`) |
| `approved_at` | `TIMESTAMPTZ NOT NULL` | Server-recorded UTC timestamp of approval |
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
- **Polymorphic target integrity & merge safety:** Every repository write adding a target locks the referenced target row (`public.matters`, `public.people`, `public.organisations`, or non-deleted `public.documents`) with `tenant_id = $1 AND id = $2 FOR SHARE` inside the same `withTenantTransaction`, refusing cross-tenant, missing, merged (`merged_into_id IS NOT NULL`), or employee-person targets (`is_employee = TRUE`). During person/organisation merge (`partyRepository.executeMergeInTransaction`, `core/src/tenancy/partyRepository.ts:2485`), any `information_barrier_targets` referencing the merged source record are moved idempotently (`ON CONFLICT DO NOTHING` + `DELETE`) onto the surviving master record inside the merge transaction.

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

- **Primary Key:** `PRIMARY KEY (tenant_id, barrier_id, person_id, effect)` *(keying on `(effect)` lets a barrier reject self-contradiction cleanly or represent explicit `deny` overriding an `allow` — including across two barriers targeting the same record, or even if both rows exist)*
- **Foreign Keys:**
  - `FOREIGN KEY (tenant_id, barrier_id) REFERENCES public.information_barriers (tenant_id, id) ON DELETE CASCADE`
  - `FOREIGN KEY (tenant_id, person_id) REFERENCES public.people (tenant_id, id) ON DELETE RESTRICT`
  - `FOREIGN KEY (tenant_id, added_by_person_id) REFERENCES public.people (tenant_id, id) ON DELETE RESTRICT`
- **Indexes:**
  - `idx_info_barrier_principals_person ON public.information_barrier_principals (tenant_id, person_id, effect, barrier_id)`
  - `idx_info_barrier_principals_barrier_effect ON public.information_barrier_principals (tenant_id, barrier_id, effect, person_id)`

### 2.5 Audit Trail & Setting a Barrier from a Conflict Decision
- **Immutable audit log (`public.audit_entries`):** Every barrier creation, update (name/reason/approver change, target added/removed, principal allow/deny added/removed), and lift writes an immutable, zero-PII audit entry (`record_type = 'information_barrier'`, `record_id = barrier.id`, action `'barrier-create'`, `'barrier-update'`, or `'barrier-lift'`, with `approvedByPersonId` / target counts / principal delta IDs only — never confidential client names or matter titles) inside the same `withTenantTransaction`.
- **Conflict-decision creation (`src/server/services.ts:10810–10834`):** When `updateMatterConflictRecord` saves a reviewed conflict match with `reviewerDecision === 'approved_with_conditions'` and `reviewerConditionType === 'information_barrier'`:
  1. Inside the same `withTenantTransaction`, if no active barrier already exists for `(tenant_id, matter.id, match.id)` (`uq_info_barriers_active_conflict_match`), it inserts an `active` row into `information_barriers` (`source_kind = 'conflict_decision'`, `source_matter_id = matter.id`, `source_conflict_match_id = match.id`, `approved_by_person_id = approverId`, `approved_at = approvedAtIso`, `reason` from conflict note / condition), adds `('matter', matter.id)` into `information_barrier_targets`, inserts `allow` principals from the designated matter team/explicit barrier allow-list (requiring non-empty valid `approvedByPersonId` resolved server-side — defaulting to the `risk_compliance`/`managing_partner` reviewer if holding approval rights, or explicit barrier approver selected in the review modal), and inserts any conflicting person/team principals explicitly marked `'deny'`.
  2. When a conflict match carries a conflicting party/matter reference, the reviewer may optionally extend the barrier targets (or create a paired barrier) on the client or document from `/barriers`.
  3. During the expand phase, `matters.has_ethical_wall` and `matters.restricted_access_user_ids_json` are kept synchronised via a transactional helper so legacy readers not yet migrated in external extensions still see a fail-closed flag; **runtime PostgreSQL and TS checks read the barrier tables authoritatively**.
  4. Post-commit, `recalculateMatterPermissionsJob` (`documentStoreServices.ts:1092`) syncs broken SharePoint folder permissions.

---

## 3. Access Rule (`S1-D12` + `ADR 0014` Composition)

For any viewer `V` (`viewerId` string) and protected entity `(targetType, targetId)`, evaluation executes in this exact precedence order across SQL and TypeScript:

1. **Step 1 — Explicit active Information Barriers (strict `S1-D12`, zero bypass):**
   Gather the active barrier IDs covering `target` (for a `matter`, that means any `'active'` barrier with `('matter', matter.id)` **plus** any `'active'` barrier cascading from a client/person/organisation — see Step 2).
   - If **at least one** active barrier covers the target:
     - **Deny beats everything:** If `V` appears in `information_barrier_principals` with `effect = 'deny'` on **any** covering active barrier -> **DENY (`false`)**, even if `V` is on another barrier's `allow` list, even if `V` is named partner/fee-earner on the matter, and even if `V` holds `matter:restricted:access`, `admin:access`, or `barrier:manage`.
     - **Everyone not on the allow-list is excluded (`S1-D12`):** For **every** covering active barrier `B`, `V` **must** appear in `information_barrier_principals` with `(barrier_id = B.id, person_id = V, effect = 'allow')`. If `V` lacks an `allow` row on even one covering barrier (including when a barrier's allow-list is empty) -> **DENY (`false`)**. Holders of `matter:restricted:access` and COLP/Managing Partner roles **do NOT bypass Step 1**.
2. **Step 2 — Client (`person` / `organisation`) barrier cascade & employee-person guard:**
   - A barrier targeting `('person', P)` or `('organisation', O)` hides `P`/`O` across People/Organisations lists, detail/edit profiles, search (`S0-25`), pickers, PMS client bundles, client documents, and `cdd`/register rows (`buildClientRegisterVisibleSql`), **and cascades** to hide every matter where `(client_id = target_id OR additional_client_ids_json ? target_id)` (plus by inheritance every enquiry, quote, task, sign-off, key date, email outbox item, chase, MoA request, and generated document linked to those matters or directly to that client).
   - **Employee guard:** Active/leaver firm employees (`people.is_employee = TRUE`) cannot be selected as `target_type = 'person'` barrier subjects (so a firm lawyer cannot accidentally lock themselves out of employee directory / team operations; restrict their matter or external client instead).
   - A barrier targeting `('document', D)` hides generated document `D` across `documents`, document lists, downloads (`GET /api/documents/download`), and global search without hiding its parent matter or SharePoint matter folder.
3. **Step 3 — Defensive legacy `has_ethical_wall` fail-closed fallback (expand phase):**
   - If `matters.has_ethical_wall = TRUE` despite zero active `'active'` rows in `information_barrier_targets` (belt-and-braces defensive check for partial/unmigrated fixtures during tests), `matter:restricted:access` still **does NOT** bypass; `V` passes only if `restricted_access_user_ids_json` (explicit allow-list) is non-empty and contains `V` (`B12` fail-closed).
4. **Step 4 — Pure HR Staff Matters (`is_staff_matter = TRUE`, `ADR 0014` preserved):**
   - If the matter is `is_staff_matter = TRUE` and **no active information barrier blocks `V`** (note: if an active information barrier *is* placed on a staff matter, Step 1 already excluded `V` unless `allow`-listed and not `deny`-listed!):
     - If `V` holds `matter:restricted:access` -> **ALLOW (`true`)** (`ADR 0014` HR/COLP oversight preserved).
     - Otherwise, evaluate explicit allow-list (`restrictedAccessUserIds`), or empty-allow-list fallback to named matter participants (`canAccessMatter`, `core/src/domain/rbac/resolver.ts:661–686`).
5. **Step 5 — Unrestricted records:** Accessible (subject to functional RBAC permissions and existing personal `Draft` enquiry / employee-client CDD / own-matter finance rules).

---

## 4. Enforcement Architecture, Convergence & `ADR 0019` Amendment

### 4.1 One Shared SQL Module (`core/src/tenancy/visibilitySql.ts`)
Move and unify all entity visibility SQL builders into **`core/src/tenancy/visibilitySql.ts`** (re-exported via existing symbols in `intakeQuoteRepository.ts` / `registerRepository.ts` / `taskWorkflowRepository.ts` so external signatures remain additive):

- **`buildTargetBarrierHiddenSql(targetType, targetIdExpr, viewerParamIndex)`**:
  Returns SQL `TRUE` when `(targetType, targetIdExpr)` has at least one active barrier blocking `$viewerParamIndex`:
  ```sql
  (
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
  )
  ```
- **`buildMatterHiddenFromViewerSql(alias, viewerParamIndex, hasRestrictedAccessParamIndex)`** (or bool literal `'FALSE'` for outbox/diary where `matter:restricted:access` is never exempt):
  Enforces in exact SQL order matching §3:
  1. Direct matter barrier hidden (`buildTargetBarrierHiddenSql('matter', `${alias}.id`, viewerParamIndex)`) -> `TRUE` (unbypassable)
  2. Client barrier cascade (`person` / `organisation` via `${alias}.client_id` or `additional_client_ids_json`) -> `TRUE` (unbypassable)
  3. Defensive legacy `has_ethical_wall = TRUE` without `hasRestrictedAccess` bypass -> `TRUE` unless explicit allow-list matches `$viewerParamIndex`
  4. HR staff matter (`is_staff_matter = TRUE`) or non-wall `restricted_access_user_ids_json`: hidden iff `NOT ($<hasRestricted>::boolean = TRUE)` AND allow/participant check fails.
- **`buildPersonVisibleSql`**, **`buildOrganisationVisibleSql`**, **`buildDocumentVisibleSql`**, **`buildEnquiryVisibleSqlPredicate`**, **`buildQuoteVisibleSqlPredicate`**, **`buildTaskVisibleSqlPredicate`**, **`buildSignOffVisibleSqlPredicate`**, **`buildRegisterRecordVisibleSqlPredicate`**, **`buildKeyDateVisibleSqlPredicate`**, **`buildAdminOutboxVisibleWhereSql`**: all compose exclusively from `buildTargetBarrierHiddenSql` and `buildMatterHiddenFromViewerSql`.

**Eliminating repository `if (hasRestrictedMatterAccess)` bypasses:**
No repository method may branch to skip matter visibility SQL when `options.hasRestrictedMatterAccess` is `true`! Instead, all repository queries (`listVisibleMatters`, `getMatterById`, `listVisibleEnquiries`, `listVisibleQuotes`, `listVisibleTasks`, `listVisibleSignOffs`, `listVisibleRegisterRecords`, `listVisibleKeyDates`, `queryKeyDatesForDiary`, `listNotificationsForUser`, `getRecentlyViewedForUser`, `searchRecords`) pass `$hasRestrictedAccess` (`$3::boolean` / named param) into the SQL predicate so `matter:restricted:access` applies **solely** inside Step 4 (pure HR staff matters), while Steps 1–3 hold unconditionally. `includeRestricted: true` remains restricted exclusively to trusted internal background/system paths (`guardedJob` sweeps, migration/import, in-service pre-check followed immediately by `canPersonAccessMatter` — verified and gated).

### 4.2 Converging Remaining Cache-Column Predicates
As required by Stage 1 §5 (`S1-09`), all four remaining inline cache-column predicate sites converge onto `visibilitySql.ts`:
1. **`core/src/tenancy/matterRepository.ts`** (`:2237, 2399, 2589, 2872, 3094, 3483, 3509`) -> calls `buildMatterHiddenFromViewerSql`.
2. **`core/src/tenancy/taskWorkflowRepository.ts`** (`:505–525, 572–577, 634–638, 1753–1793, 2553–2558`, covering direct `matter` links in `TASK_VISIBLE_SQL_PREDICATE`, linked key dates, `SIGN_OFF_VISIBLE_SQL_PREDICATE`, `listNotificationsForUser`, and `getRecentlyViewedForUser`) -> calls `buildMatterHiddenFromViewerSql` (and converges `SIGN_OFF_VISIBLE_SQL_PREDICATE` + `REGISTER_RECORD_VISIBLE_SQL_PREDICATE` cleanly).
3. **`core/src/tenancy/keyDateRepository.ts`** (`:378, 884–888, 1044–1048, 1241–1245, 1276–1280, 1521–1525`) -> calls `buildMatterHiddenFromViewerSql` (and stops reading raw `is_staff_matter` / `has_ethical_wall` / `restricted_access_user_ids_json` cache assumptions).
4. **`core/src/tenancy/searchRepository.ts`** (`:139–382`, including `buildMatterAccessibleSql`, `person_hits`, `organisation_hits`, `document_hits`) -> converges onto `buildMatterHiddenFromViewerSql`, `buildPersonVisibleSql`, `buildOrganisationVisibleSql`, and `buildDocumentVisibleSql`.

### 4.3 Exact In-Memory / TypeScript Parity & Proving Test
- **`core/src/domain/rbac/barriers.ts`** exports pure evaluation helpers (`isViewerBlockedByBarriers`, `resolveEffectiveBarrierAccess`, `ActiveInformationBarrierSnapshot`), exported additively via `@platform/core-api` (`CORE_API_VERSION = '2.7.0'`, Rule 7).
- **`canAccessMatter`** (`core/src/domain/rbac/resolver.ts:629–687`) accepts optional `activeBarriers` (and client barrier snapshots) on `MatterAccessRecord` and executes the exact 4-step precedence in §3.
- **Boundary enforcement:** On every interactive server path (`canPersonAccessMatter` in `src/server/rbacRuntime.ts`, `buildRecordVisibility` in `src/server/visibility.ts`, `documentGenerationServices.ts`, `documentStoreServices.ts`, `financeServices.ts`, and `services.ts`), the host hydrates active barriers from `TenantInformationBarrierRepository.listActiveBarrierSnapshots(ctx)` (scoped/per-request, `O(1)` fast query) — never trusting stale in-memory flags — and passes them into `canAccessMatter`. `canAccessMatter` throws/fails closed if `activeBarriers` indicates `hasEthicalWall` mismatch or empty barrier allow-list.
- **Cartesian parity proof test (`core/tests/information-barriers-s109.test.ts`):** Evaluates **every combination** of `{ isStaffMatter ∈ {T,F} × hasEthicalWall ∈ {T,F} × activeBarrier ∈ {none, singleAllow, singleDeny, singleAllowAndDeny, twoOverlappingAllowAndNotAllow} × hasRestrictedAccessPerm ∈ {T,F} × onLegacyAllowList ∈ {T,F} × clientBarrier ∈ {none, block} }` against **both** PostgreSQL `buildMatterHiddenFromViewerSql` and TypeScript `canAccessMatter` / `canPersonAccessMatter`, asserting **100% boolean equality** across every matrix cell.

### 4.4 Amending ADR 0019 §5 for Information-Barrier SharePoint Folders
Today `core/src/domain/documents/security.ts:264–318` treats `isStaffMatter` and `hasEthicalWall` identically via a single `subject.isRestricted` boolean, granting `policy.restrictedMatter.groups` (and all `matterTeamMemberIds`) onto broken-inheritance folders. Under `S1-D12`, this ADR amends `ADR 0019 §5`:
1. Extend `MatterRoutingSubject` (`core/src/domain/documents/types.ts:195–198`) additively with `hasActiveInformationBarrier?: boolean` and `barrierEffectiveAllowedUserIds?: readonly string[]` (`allow \ deny`).
2. When `hasActiveInformationBarrier === true`, `compileMatterFolderPermissions` breaks inheritance (`inherit: false`, `reason: 'information_barrier'`), removes department and team groups, grants **ONLY** `barrierEffectiveAllowedUserIds`, and **omits** `policy.restrictedMatter.groups` and non-allow-listed `matterTeamMemberIds`. If `isStaffMatter === true` and `hasActiveInformationBarrier === false`, existing ADR 0019 behaviour (`restrictedAccessUserIds` + `matterTeamMemberIds` + `policy.restrictedMatter.groups`) is preserved unchanged.
3. `executeUserMatterDocumentOperation` (`core/src/domain/documents/index.ts:112–116`) and `checkMatterAccessForActor` / `browseMatterDocumentStoreFolder` (`src/server/documentStoreServices.ts:1280–1388`) enforce `canActorAccessMatterRecord` with active barrier allow/deny rules and remove the `matter:restricted:access` bypass when an active information barrier is present.
4. Any barrier create, principal change, or lift targeting a `'matter'` enqueues `recalculateMatterPermissionsJob` cleanly after transaction commit.
5. `document`-target barriers govern 1Squared generated documents (`public.documents`) via SQL and `canActorAccessGeneratedDocument` without fragmenting per-file ACLs on SharePoint matter folders (preserving ADR 0019's 5,000 unique-scope threshold).

---

## 5. Migrating Existing `hasEthicalWall` Matters & Zero-Drift Guarantee

Migration `0031_information_barriers_expand` migrates all pre-existing rows in `public.matters` where `has_ethical_wall = TRUE` inside the same per-tenant migration transaction:
1. Inserts one `'active'` barrier into `public.information_barriers` (`source_kind = 'migrated_ethical_wall'`, `source_matter_id = m.id`, `name = 'Migrated ethical wall (' || COALESCE(NULLIF(m.matter_number, ''), m.id) || ')'`, `reason = 'Migrated from legacy ethical wall flag by migration 0031.'`, `approved_at = COALESCE(m.updated_at, NOW())`).
2. Resolves `approved_by_person_id` deterministically from existing valid tenant employee rows using fallback order:
   `m.conflict_cleared_by_id` (if valid in `public.people`) -> `m.responsible_partner_id` -> `m.supervisor_id` -> `m.responsible_fee_earner_id` -> first non-merged employee in `public.people` (setting `status = 'active'` cleanly; note if a completely empty test DB creates a dummy matter without any person, migration requires a valid approver FK or uses an explicit deterministic test-safe lookup only when rows with `has_ethical_wall = TRUE` exist).
3. Inserts `('matter', m.id)` into `public.information_barrier_targets`.
4. Populates `'allow'` rows into `public.information_barrier_principals` from `buildMatterExplicitAllowJsonSql('m')` where non-empty (validated against existing `public.people.id` rows); if the explicit allow-list JSONB is empty, falls back to `[m.responsible_partner_id, m.supervisor_id, m.responsible_fee_earner_id, ...m.opening_record_json->'teamMemberIds']` **only if** `restricted_access_user_ids_json` was null/empty per `B12` fail-closed semantics (Wait: on matters where `has_ethical_wall = TRUE` and `opening_record_json->>'hasRestrictedAccessUserIds' = 'true'` with `[]`, keep the principal list empty so it continues to fail closed as before!).
5. **Access invariance guarantee & proof:**
   - Every user who was on the legacy ethical-wall allow-list (or named fallback where allow-list was unset) receives an `'allow'` row and keeps exact access on migration day (`0` unintended lockouts).
   - No excluded user gains access (`0` unintended leaks).
   - By design under `S1-D12` (Stage 1 §4 & §7 Risk `R5`), holders of `matter:restricted:access` who are **not** named on the migrated allow-list cease to bypass ethical walls upon cut-over and must be added by name on `/barriers` where the firm requires oversight access — whereas pure HR staff matters (`is_staff_matter = TRUE`, `has_ethical_wall = FALSE`) retain full `ADR 0014` `matter:restricted:access` visibility untouched.
   - Note that `data/seed-not-a-law-firm.json` currently has `0` `hasEthicalWall = TRUE` matters, so `core/tests/information-barriers-s109.test.ts` (and `core/tests/migrations-postgres.test.ts`) explicitly seeds pre-`0031` legacy `has_ethical_wall = TRUE` (populated allow-list + empty fail-closed allow-list) and `is_staff_matter = TRUE` matters in both tenants at schema `0030`, captures pre-migration access vectors (except the intentional `S1-D12` `matter:restricted:access` removal on walls), runs `0031`, and asserts identical access for every non-oversight user, participant, allow-listed senior user, and HR staff-matter oversight holder.

---

## 6. Reversible Expand Migration `0031` & Rollback Policy

- **Version & tracking:** `0031_information_barriers_expand`, `CORE_REQUIRED_SCHEMA_VERSION = '0031'`, `dependsOn: ['0009', '0010', '0013', '0014', '0030']`, tracked per tenant in `public.schema_migrations` (`core/src/tenancy/migrations/index.ts`).
- **Expand/contract discipline (Rule 8):** Migration `0031` is purely additive (`CREATE SEQUENCE`, `CREATE TABLE` × 3, indexes, constraints, idempotent backfill of `has_ethical_wall = TRUE` matters). Legacy `matters.has_ethical_wall` and `matters.restricted_access_user_ids_json` columns are retained and dual-synced during `S1-09`; dropping `matters.has_ethical_wall` is deferred to a future Release N+1 contract migration once `S1-09` has soaked in production.
- **Reversible `downSql`:** Drops indexes, `public.information_barrier_principals`, `public.information_barrier_targets`, `public.information_barriers`, `public.tenant_information_barrier_id_seq`, and deletes `counter_key = 'BAR'` from `public.tenant_record_sequences`. Verified in `core/tests/migrations-postgres.test.ts` and `migrations-down-cli.test.ts` (`up -> down -> up`).
- **Rollback Data-Loss Statement (matching `docs/runbooks/demo-deployment.md:265` / PR `#87` style):**
  > **Rolling back deletes data.** Undoing `0031` deletes every information barrier record, target link (matter, person, organisation, and document), principal allow/deny entry, and recorded barrier approver metadata. Pre-existing `has_ethical_wall` and `restricted_access_user_ids_json` columns on `public.matters` remain untouched, so matter-level legacy walls continue to apply on `0030` (under pre-`S1-D12` rules), **but** every explicit deny entry, non-matter barrier (person, organisation, or document), named approver record, and barrier lift history recorded after upgrading to `S1-09` is permanently deleted. Follow the mandatory newest-first rollback rule (execute `0031 -> 0030` using the `S1-09` container image before rolling back containers). Only roll back `0031` before a tenant goes live, or on the demo tenant; after go-live, take a full database export first and agree the rollback with the firm's COLP/MLRO because information barriers are regulatory compliance records — a forward fix is normally the safer choice.

---

## 7. Both Hosting Models (Rule 6)

The exact same build runs in both single-tenant (dedicated client Azure deployment) and multi-tenant (hosted database-per-tenant SaaS) modes with zero code branches:
- **Database per tenant:** Every tenant database runs `0031_information_barriers_expand` via `caj-migrate-<env>`, maintaining per-tenant sequence counters (`BAR-`) and composite `(tenant_id, ...)` foreign keys enforced inside `SET LOCAL ROLE`.
- **Context sourcing:** Barrier queries, approvals, lifts, and visibility filters take `tenantId` and `actorId` exclusively from `TenantContext` built out of `VerifiedOidcTokenClaims` (`src/platform/tenantRuntime.ts`).
- **Zero infrastructure changes:** Uses existing PostgreSQL 16 Flexible Server, existing App Configuration / TenantConfiguration JSON schema, and existing scheduled jobs; no new Bicep resources or environment variables are needed.

---

## 8. Performance Analysis, Indexes, and Measurement Plan

### 8.1 Scale Context & Index Strategy
At verified demo scale (`data/seed-not-a-law-firm.json`: `16` matters, `52` people, `16` organisations, `12` enquiries, `6` quotes, `29` tasks), barrier tables contain `0–5` active rows and fit inside a single 8 KB heap page. At mid-tier hosted firm scale (`10,000` matters, `25,000` people/organisations, `50–200` active barriers, `20` principals per barrier), the hot-path query is the correlated `NOT EXISTS` visibility filter on `information_barrier_targets`:
1. **`idx_info_barrier_targets_lookup (tenant_id, target_type, target_id, barrier_id)`** makes `EXISTS (SELECT 1 FROM information_barrier_targets ibt ... WHERE ibt.tenant_id = $1 AND ibt.target_type = 'matter' AND ibt.target_id = m.id)` an **`Index Only Scan` on `(tenant_id, target_type, target_id)`**: for the ~98–99% of rows with **no** barrier target, PostgreSQL stops immediately at the leaf index probe in `< 2 µs` without touching heap pages or joining `information_barriers` / `information_barrier_principals`.
2. For the `~1%` of rows that *are* barriered, `PRIMARY KEY (tenant_id, barrier_id)` on `information_barriers` checks `status = 'active'` in `O(1)`, and `PRIMARY KEY (tenant_id, barrier_id, person_id, effect)` on `information_barrier_principals` resolves `deny` and `allow` via two exact B-tree index lookups.

### 8.2 Expected Per-Surface Overhead
| Surface | Expected Extra Cost (Demo Scale) | Expected Extra Cost (`10k` Matters / `25k` Parties / `50` Barriers) | Why It Stays Cheap |
|---|---|---|---|
| **Matter lists & detail** (`matterRepository.listVisibleMattersPageWithCount`) | `< 0.05 ms` | `< 3–5 ms` | Paginated `LIMIT/OFFSET`; index-only probe on `idx_info_barrier_targets_lookup` skips unbarriered rows and only checks client cascade via `additional_client_ids_json` GIN / scalar `client_id` lookup. |
| **Global Search (`S0-25`)** (`searchRepository.searchRecords`) | `< 1–2 ms` | `< 8 ms` | `0018` GIN / trigram indexes match search terms first (`~5–50` candidate rows per CTE), so `buildTargetBarrierHiddenSql` runs only on text-matched candidates rather than full tables. *(Also add partial expression index if `EXPLAIN` shows client cascade probing > 10 ms at 10k rows.)* |
| **PMS Roll-ups (`S0-10`)** (`financeServices.ts` + `pmsRepository.getFirmFinanceRollupsSql`) | `< 1 ms` | `< 2–4 ms` | `verifyFinanceActorAndPermission` resolves the viewer's hidden `pms_links` matter codes + barriered client codes **once** per request (via SQL `listHiddenMatterAndClientPmsCodes`) and passes small exclusion arrays into `getFirmFinanceRollupsSql` (`!= ANY`), costing **zero** `EXISTS` checks across millions of `pms_time_entries` / `pms_invoices` rows. |

### 8.3 Measurement Plan
Before opening the `S1-09` PR, run a deterministic `EXPLAIN (ANALYZE, BUFFERS)` verification script (as a temporary measurement test / diagnostic in PG16 — removed before commit or kept as an optional non-flaky benchmark assertion on `EXPLAIN` plan node types) against:
1. Seeded demo database (`16` matters / `52` people); and
2. Synthetic scale database (`2,000` matters, `5,000` people/organisations, `50` active barriers across matters/clients/documents, `500` principals).
Verify zero `Seq Scan` nodes on `information_barrier_targets` or `information_barrier_principals` (`Index Only Scan` / `Index Scan` only) and `< 15 ms` p95 delta on `searchGlobalRecords`, `listVisibleMattersPageWithCount`, and `getFirmFinanceRollupsSql`, recording the measured timings in the `S1-09` PR description.

---

## 9. Consequences & Alternatives Considered

- **Chosen (`information_barriers` + `_targets` + `_principals`, indexed `EXISTS`/`NOT EXISTS`):** Clean relational model supporting all 4 target types, explicit allow & deny lists, approvers, lifecycle audit, zero stale allow-list copies, and exact parity between SQL and TypeScript (`S1-D9`, `S1-D12`).
- **Rejected Alternative A (Extending JSONB arrays on `matters`, `people`, `organisations`, `documents`):** Cannot share approver/reason metadata cleanly across multi-target barriers, cannot track lift history or explicit deny precedence cleanly without duplicating logic across four schemas, and risks drift between cache columns (`R546`, `R676`).
- **Rejected Alternative B (PostgreSQL Row-Level Security policies using GUC session variables):** Ties barrier visibility to custom GUCs over PgBouncer transaction pooling rather than explicit parameterized `$1`/`$2` predicates that compose with personal `Draft` enquiries, `cdd` employee-client rules, and ADR 0028's explicit `WHERE tenant_id = $1` standard.
- **Rejected Alternative C (Dropping `matters.has_ethical_wall` immediately in `0031`):** Violates Rule 8 expand/contract safety; retaining and dual-syncing the legacy flag during Stage 1 guarantees a clean reversible rollback path.
