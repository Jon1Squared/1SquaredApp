# S2-08: Phase plan and budget (`7`)

| | |
|---|---|
| Backlog | `7` (*Matter planning and budget*, part 3 of 3; marks row `7` **Completed**) |
| Decision | Accepted [ADR 0047](../../decisions/0047-estimate-history-and-phase-budgets.md); locked Stage 2 decision `S2-D6` and Decision 4 |
| Stage plan | WP3, **fourth** slice built (after `S2-09a`, `S2-09b`, and `S2-07`, before `S2-10`; [stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-08-phase-plan-and-budget`, from `S2-07` |
| Change class | Core domain, core repository, migration `0038`, config schema extension, additive `@platform/core-api` bump, extracted host service, UI, Help |
| Layer | `core/src/api/`, `core/src/config-engine/`, `core/schemas/`, `core/src/domain/costs/`, `core/src/tenancy/`, `src/server/phasePlanServices.ts`, `src/server/storePostgresImport.ts`, `src/components/`, `src/docs/articles/` |
| Size | **M–L** (4–5 days; no split needed) |
| Depends on | `S2-07` (uses `'active'` ex-VAT budget from `public.matter_estimate_revisions`) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (after `S2-07`)

- **Matter stage lists (`S2-02`):** `src/domain/matterStages.ts:77-253` resolves a matter's `matter_stage_group` strictly by ID across 9 active seeded groups (`default_group` with 7 stages, plus 8 work-type groups with 3–11 stages, 68 total). A matter's current stage may belong to a different group (`isCrossGroup`).
- **Work-type configuration schema:** `core/schemas/tenant-config.schema.json:1473+` (`additionalProperties: false`) and `WorkTypesConfigSchema` (`core/src/config-engine/index.ts:550-730`, `.strict()`) persist runtime overrides in `public.tenant_module_configs` (`'work_types'`). No phase or budget template property exists yet.
- **PMS time entries, legacy pound values & invoices (`R1165`):** Invoices live in `public.pms_invoices` (51 demo rows), disbursements in `public.pms_disbursements` (16 demo rows), and time entries in `public.pms_time_entries` (`migrations/index.ts:1765-1786`, 740 demo rows). **`pmsRepository.ts:159, 103, 2491` reads `payload_json->>'billed_value'` and `payload_json->>'write_off_value'` in pounds using `parsePayloadMoneyPence`** — rows imported before pence columns existed carry **only** pound text inside `payload_json`, not `billed_value_pence`. No phase code column or functional `activity` index exists.
- **Estimate history & Group 2 redaction (`S2-07`):** `public.matter_estimate_revisions` holds the `'active'` ex-VAT budget; single-point redaction (`R1160`) strips Group 2 financial-performance fields when `!finance:view_matter`.
- **Limits:** `services.ts` line cap `40977` and `EXACT_TOTAL_INCLUDE_RESTRICTED = 203` stay unchanged. New server code lives in `src/server/phasePlanServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`).

### 2. Design — smallest change that works

#### A. Phase plan templates in configuration (`S2-D6`, Decision 4)

- **Schema:** Add optional `phasePlanTemplate` to `workTypes.defaults` and `workTypes.items[]` in `core/schemas/tenant-config.schema.json` and `WorkTypesConfigSchema` (plus `mergeTenantConfigWithEnvironmentOverlay` and `tenant_module_configs` `'work_types'`):
  - `templateVersion`: positive integer (`>= 1`, incremented on each change).
  - `autoCreateOnOpen`: boolean (default **`false`** — on demand per Decision 4; firms may turn it on).
  - `phases`: ordered array of `{ phaseKey, name, linkedStageId: string | null, defaultBudgetShareBps: number | null }` (unique `phaseKey`, share sum `<= 10000`).
- **Stage-list fallback:** When a work type has no custom `phasePlanTemplate`, default phases derive automatically from its resolved `matter_stage_group` (`src/domain/matterStages.ts:77-153`).
- **Changes & existing matters:** Administrators (`admin:access` + MFA) edit templates in **Administration → Work Types** (audited in-TX). Every change increments `templateVersion`; matters with existing `public.matter_phases` rows keep their copy untouched (`template_version_applied` records the source version).

#### B. Creating a matter's plan & handling work-type changes

- **On demand (Decision 4):** Matters start with zero `matter_phases` rows. Holders of `matter:edit` click **Create plan from template** (or creation runs automatically on open when `autoCreateOnOpen: true`). Users can rename, reorder, add, remove, and set planning dates on phases.
- **Work-type or stage-list changes:** Never delete or overwrite existing rows. Show a non-destructive notice (*"Work type changed since this plan was created"*), allowing manual updates to phases or `linked_stage_id`.

#### C. Tables (`0038_matter_phase_plans_and_budgets_expand`)

1. **`public.matter_phases`** (sequence `'PH'`, ID `PH-000001`): `tenant_id`, `id`, `matter_id` (FK `ON DELETE RESTRICT`), `phase_key`, `name`, `sort_order`, `linked_stage_id`, `planned_start_date`, `planned_end_date` (`planned_end_date >= planned_start_date`), `budget_ex_vat_pence` (`>= 0` or `NULL`), `notes`, `template_version_applied`, `created_by_id`, `updated_by_id`, `created_at`, `updated_at`, `row_version`. `UNIQUE (tenant_id, matter_id, phase_key)`. **No `owner_id` column.**
2. **`public.pms_activity_phase_mappings`**: `tenant_id`, `id`, `work_type_id` (`NULL` = firm-wide), `activity_normalized`, `activity_display`, `phase_key`, `created_by_id`, `updated_by_id`, `updated_at`. Unique index on `(tenant_id, COALESCE(work_type_id, ''), activity_normalized)`.
3. **Functional index on `public.pms_time_entries`**: `(tenant_id, matter_code, lower(btrim(regexp_replace(COALESCE(payload_json->>'activity', ''), '\s+', ' ', 'g'))))`.

#### D. Soft budget reconciliation against `S2-07`

- Phase budgets do **not** have to sum exactly to the `'active'` `S2-07` budget. When `variancePence !== 0`, display a soft variance banner without blocking save.
- Revising the estimate never silently rescales phase budgets; a banner prompts manual review.

#### E. PMS activity mapping & mandatory `Unallocated` line

- Free-text `payload_json->>'activity'` is normalised (`lower(btrim(regexp_replace(..., '\s+', ' ', 'g')))`) and matched via `LEFT JOIN LATERAL` preferring exact `work_type_id` match over firm-wide (`work_type_id IS NULL`).
- Every blank, unmapped, or unrecognised activity falls into a mandatory **`Unallocated`** row — never hidden or dropped.
- **Admin unmapped-activities screen** (`admin:access` + MFA): returns distinct normalised activity label and aggregate entry count **only** — zero matter IDs, titles, client names, or fee earner names (zero barrier or staff-matter leakage).

#### F. Actuals, legacy pound values (`R1165`), disbursements & exact totals

- **Exact actual per phase (ex-VAT legal fees):**
  - `Billed` entries: read `billed_value_pence` if present, otherwise convert `payload_json->>'billed_value'` from decimal pounds to integer pence using the **same conversion logic** as `parsePayloadMoneyPence` (`pmsRepository.ts:159, 103, 2491`).
  - `Unbilled` entries: use `value_pence` (`0027` `BIGINT` column).
  - Secondary details: `hours`, `written_off_pence` (same `write_off_value_pence` / `payload_json->>'write_off_value'` rule), and `non_chargeable_pence`.
- **Never hide unreadable values (`R1165`):** If any entry's billed, unbilled, or write-off money text cannot be parsed, do **not** treat it as `0`. Return `isIncomplete: true` alongside `unreadableRowCount`, and show an explicit warning banner stating that the total is incomplete.
- **Guaranteed sum invariant:** Every time entry maps to at most one phase or `Unallocated`, so **`SUM(phase actuals) + Unallocated === matter total time actuals`** holds identically.
- **Billing adjustments & disbursements:** Fixed-fee/invoice differences (`pms_invoices` fees billed minus billed time entries) sit in a separate **"Fixed-fee / billing adjustment"** summary line. Disbursements (`pms_disbursements` ex-VAT) sit in their own separate summary line.

#### G. Stages, key dates, performance, permissions & demo reset

- `linked_stage_id` references existing `matter_stage` values; `planned_start_date` and `planned_end_date` carry no reminders or verification (critical dates stay in `public.key_dates`).
- Single PostgreSQL `GROUP BY` query (`core/src/tenancy/phasePlanRepository.ts`) using `(tenant_id, matter_code)` and the functional index — tested with 5,000 time entries on one matter.
- **Permissions (zero new permissions, Decision 2):** Phase names, stages, planning dates, and notes follow matter access (`canPersonAccessMatter`). Budgets, actuals, `hours`, variance, unmapped totals, billing adjustments, and disbursements are **Group 2 (`finance:view_matter`)**, stripped at the single browser boundary (`R1160`). Editing phases requires `matter:edit`; editing `budget_ex_vat_pence` additionally requires `finance:view_matter` (non-finance editors preserve stored budgets). Templates and mappings require `admin:access` + MFA.
- **Demo reset (`R1162`):** `storePostgresImport.ts` clears `matter_phases` and `pms_activity_phase_mappings` before clearing `matters`.
- **Handover impact:** Zero edits to `matterHandoverServices.ts` or `leaverHandoverServices.ts`; lock order unchanged.

### 3. Migration, rollback, hosting models, API, Help & backlog

- **Migration `0038_matter_phase_plans_and_budgets_expand`:** Purely additive tables, sequence `'PH'`, and functional index. `downSql` drops index, both tables, and sequence row. Existing matters get zero automatic rows.
- **Hosting models:** Identical in `single_tenant` and `multi_tenant`; zero Bicep or env var changes.
- **API & config schema:** `@platform/core-api` `2.13.0 → 2.14.0`; optional `workTypes.defaults.phasePlanTemplate` and `workTypes.items[].phasePlanTemplate` (`tenant-config-usage.test.ts:518` green). Updates `actionPermissionGuard.test.ts:716-717` counts.
- **Help:** New article `src/docs/articles/phase-plan-and-budget.ts` (registered in `src/docs/registry.ts`); update `finance-data-and-permissions.ts` and `tenant-settings.ts`.
- **Backlog (`feature-list.md` row `7` → `Completed`):** Add *"On-demand work-type phase plan templates (falling back to the firm's stage list, optional auto-create), per-matter phases with planning dates and ex-VAT budgets, soft reconciliation against `S2-07`, free-text PMS activity mapping with mandatory `Unallocated` line, SQL-aggregated budget-against-actual handling legacy pound-only `billed_value` rows and incomplete-total warnings (`R1165`), separate billing-adjustment and disbursement lines, and Group 2 redaction (`S2-08`, `S2-D6`, ADR 0047)."* What's missing: `–`.

### 4. Tests

- **`src/domain/__tests__/phaseBudget.test.ts`:** activity normalisation, stage-group fallback, work-type vs firm-wide precedence, soft variance, fixed-fee adjustment.
- **`core/tests/phase-plan-budget-s208.test.ts`** (two-tenant PG16): tampered IDs, forged claims, barriers, staff matters, `legal_secretary` sees names/stages/dates only (zero Group 2 budgets/actuals; save preserves budgets), Admin unmapped screen leaks zero matter/client/staff names, template versioning leaves existing matters untouched, work-type change notice, **legacy pound-only `billed_value` row (`R1165`) and unreadable value sets `isIncomplete: true`**, `5,000`-entry SQL aggregation exactness, `row_version` concurrency, `admin:access` + MFA, demo reset clears both tables (`R1162`).
- **`e2e/s2-08-phase-plan-and-budget.spec.ts`**: create plan on demand, allocate budgets with variance banner, map an activity in Admin, confirm `Unallocated` decreases and totals reconcile, check legal secretary sees stages/dates only.

### 5. Out of scope

- Per-phase owners, auto-generated tasks, reminders on planning dates, automatic budget rescaling, editing PMS source entries.

### 6. Commits in order

1. Migration `0038`, `phasePlanRepository.ts`, `phaseBudget.ts`, `workTypes.*.phasePlanTemplate` schema, `@platform/core-api` `2.14.0`, demo reset wiring.
2. `phasePlanServices.ts`, actions, `actionPermissionGuard` counts, zero-leak Admin unmapped-activities query.
3. UI (Phases & Budget view, Admin template & mapping editors, incomplete-total warning), Group 2 redaction check.
4. Tests (incl. legacy pound row & 5,000-entry SQL test), E2E, Help, `feature-list.md` row `7` → `Completed`, release notes.

### 7. Risks

| Risk | Mitigation |
|---|---|
| Legacy pound-only rows hide billed spend | Read `payload_json->>'billed_value'` via `parsePayloadMoneyPence` logic; warn with `isIncomplete: true` on unreadable values (`R1165`) |
| Unmapped activities drop time | Mandatory `Unallocated` line guarantees exact sum invariant |
| Admin unmapped screen leaks barriered matters | Query returns normalised activity string and count only |
| Thousands of time entries slow Matter page | Single PostgreSQL `GROUP BY` query with functional index; 5,000-row test |

### 8. Owner spot check (after Stage 2 demo update)

Open a linked matter, click **Create plan from template**, set phase budgets differing from the active estimate to confirm the variance banner appears, map an unmapped activity in Administration and confirm it moves out of **Unallocated**, and verify as a legal secretary that only phase names, stages, and dates appear.
