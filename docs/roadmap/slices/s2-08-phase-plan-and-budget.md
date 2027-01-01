# S2-08: Phase plan and budget (`7`)

| | |
|---|---|
| Backlog | `7` (*Matter planning and budget*, part 3 of 3; marks row `7` **Completed**) |
| Decision | Proposed [ADR 0047](../../decisions/0047-estimate-history-and-phase-budgets.md); locked Stage 2 decision `S2-D6` |
| Stage plan | WP3, recommended **third** slice built (after `S2-09` and `S2-07`, before `S2-10`; [stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-08-phase-plan-and-budget`, from `S2-07` |
| Change class | Core domain, core repository, migration `0038`, config schema extension, additive `@platform/core-api` bump, extracted host service, UI, Help |
| Layer | `core/src/api/`, `core/src/config-engine/`, `core/schemas/`, `core/src/domain/costs/`, `core/src/tenancy/`, `src/server/phasePlanServices.ts`, `src/server/pageLoaders.ts`, `src/components/`, `src/docs/articles/` |
| Size | **M–L** (4–5 days; no split needed) |
| Depends on | `S2-07` (uses active ex-VAT fee estimate from `public.matter_estimate_revisions`) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (after `S2-07`)

- **Matter stage lists (`S2-02`):** `src/domain/matterStages.ts:77-253` resolves a matter's `matter_stage_group` strictly by ID across 9 active seeded groups (`default_group` with 7 stages, plus 8 work-type groups with 3–11 stages, 68 total; `data/seed-not-a-law-firm.json:3791+, 6121+`). A matter's current stage may belong to a different group (`isCrossGroup`), which is already detected by `resolveMatterStageList`.
- **Work-type configuration schema:** `core/schemas/tenant-config.schema.json:1473+` (`additionalProperties: false`) and `WorkTypesConfigSchema` (`core/src/config-engine/index.ts:550-730`, `.strict()`) hold `defaults` and `items[]` with `autoTaskTemplates`, `riskQuestions`, `retention`, `openingGate`, `priceTransparency`, and CFA/DBA caps. Runtime overrides persist in `public.tenant_module_configs` (`'work_types'`). No phase or budget template property exists today.
- **PMS time, disbursements and invoices:** There is no `pms_bills` table; invoices live in `public.pms_invoices` (51 demo rows). Time entries live in `public.pms_time_entries` (`migrations/index.ts:1765-1786`, 740 demo rows) with `value_pence BIGINT` (`0027`, `:3920-3921`), `billing_status` (`'Unbilled' | 'Billed' | 'Written off' | 'Non-chargeable'`), and free-text `activity` inside `payload_json` alongside `billed_value_pence` and `write_off_value_pence`. No phase code column or functional `activity` index exists. Disbursements live in `public.pms_disbursements` (16 demo rows).
- **Estimate history (`S2-07`):** `public.matter_estimate_revisions` provides the active ex-VAT fee estimate (`fee_estimate_ex_vat_pence`) or cap (`agreed_cap_ex_vat_pence`) and enforces server-side `finance:view_matter` redaction.
- **Limits:** `src/server/services.ts` remains under `MAX_SERVICES_TS_LINE_COUNT = 40977` (`serviceModuleBoundaries.test.ts:52`) and `EXACT_TOTAL_INCLUDE_RESTRICTED = 203` (`includeRestrictedGuard.test.ts:46`). All new server code goes in `src/server/phasePlanServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`).

### 2. Design — smallest change that works

#### A. Phase plan templates in configuration (`S2-D6`)

- **Schema location and validation:** Add optional `phasePlanTemplate` to both `workTypes.defaults` and `workTypes.items[]` in `core/schemas/tenant-config.schema.json` and `WorkTypesConfigSchema` (plus `mergeTenantConfigWithEnvironmentOverlay` and `tenant_module_configs` `'work_types'`). Fields:
  - `templateVersion`: positive integer (`>= 1`, incremented on each change).
  - `autoCreateOnOpen`: boolean (default `false`; opt-in by firm).
  - `phases`: ordered array of `{ phaseKey, name, linkedStageId: string | null, defaultBudgetShareBps: number | null }` (unique `phaseKey` values, `defaultBudgetShareBps` sum `<= 10000` when provided).
- **Stage-list fallback (`S2-D6`):** When a work type has no custom `phasePlanTemplate`, default phases derive automatically from its resolved `matter_stage_group` (`resolveMatterStageGroup` in `src/domain/matterStages.ts:77-153`), using each active top-level `matter_stage`'s stable ID as `linkedStageId` and `phaseKey` slug.
- **How firms change templates and existing matters:** Administrators (`admin:access` + MFA) edit templates in **Administration → Work Types** (saved to `tenant_module_configs` `'work_types'`, audited in-TX). Every change increments `templateVersion`. Matters already carrying rows in `public.matter_phases` keep their own copy untouched (`template_version_applied` records which version seeded them); template edits affect only newly created plans.

#### B. Creating a matter's plan and handling work-type changes

- **Creation:** Matters start with zero rows in `public.matter_phases`. Users holding `matter:edit` click **"Create plan from template"** on the matter's Phases & Budget view (or, if a firm sets `autoCreateOnOpen: true`, creation runs automatically when opening a matter). Users may rename, reorder, add, remove, or set dates on phases after creation.
- **Work-type or stage-list changes:** Changing a matter's work type or stage group never deletes or overwrites existing phase rows. The UI shows a non-destructive notice (*"Work type changed since this plan was created"*), letting a user manually add new phases or re-link `linked_stage_id` values. Cross-group stages already detected by `matterStages.ts` are surfaced clearly without data loss.

#### C. Tables (`0038_matter_phase_plans_and_budgets_expand`)

1. **`public.matter_phases`** (sequence `'PH'`, ID `PH-000001`):
   - `tenant_id TEXT NOT NULL`, `id TEXT NOT NULL` (`PRIMARY KEY (tenant_id, id)`).
   - `matter_id TEXT NOT NULL` (FK `(tenant_id, matter_id)` → `public.matters (tenant_id, id) ON DELETE RESTRICT`).
   - `phase_key TEXT NOT NULL`, `name TEXT NOT NULL`, `sort_order INTEGER NOT NULL`.
   - `linked_stage_id TEXT NULL` (references `matter_stage` ID; soft reference so archived catalogue stages stay readable).
   - `planned_start_date DATE NULL`, `planned_end_date DATE NULL` (`CHECK (planned_end_date IS NULL OR planned_start_date IS NULL OR planned_end_date >= planned_start_date)`).
   - `budget_ex_vat_pence BIGINT NULL CHECK (budget_ex_vat_pence IS NULL OR budget_ex_vat_pence >= 0)`.
   - `notes TEXT NULL`, `template_version_applied INTEGER NULL`.
   - `created_by_id TEXT NOT NULL`, `updated_by_id TEXT NOT NULL`, `created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `row_version INTEGER NOT NULL DEFAULT 1`.
   - `UNIQUE (tenant_id, matter_id, phase_key)`.
   - **No `owner_id` column:** Phases inherit matter ownership, avoiding a duplicate owner model and keeping handover code unchanged.
2. **`public.pms_activity_phase_mappings`**:
   - `tenant_id TEXT NOT NULL`, `id TEXT NOT NULL` (`PRIMARY KEY (tenant_id, id)`).
   - `work_type_id TEXT NULL` (`NULL` means firm-wide mapping; populated overrides firm-wide for that work type).
   - `activity_normalized TEXT NOT NULL` (`lower(btrim(regexp_replace(activity, '\s+', ' ', 'g')))`).
   - `activity_display TEXT NOT NULL` (original label for Admin UI).
   - `phase_key TEXT NOT NULL`, `created_by_id TEXT NOT NULL`, `updated_by_id TEXT NOT NULL`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
   - `UNIQUE INDEX uq_pms_activity_phase_map ON public.pms_activity_phase_mappings (tenant_id, COALESCE(work_type_id, ''), activity_normalized)`.
3. **Functional index on `public.pms_time_entries`:**
   - `CREATE INDEX idx_pms_time_entries_matter_norm_activity ON public.pms_time_entries (tenant_id, matter_code, lower(btrim(regexp_replace(COALESCE(payload_json->>'activity', ''), '\s+', ' ', 'g'))));`

#### D. Budget reconciliation with the estimate (`S2-07`)

- **Soft reconciliation (no hard block):** Phase budgets do **not** have to sum exactly to the active `S2-07` estimate. The UI computes `variancePence = sum(budget_ex_vat_pence) - activeEstimateExVatPence` in integer pence (`core/src/domain/costs/phaseBudget.ts`) and displays a clear banner when `variancePence !== 0` (showing allocated total, unallocated budget headroom or over-allocation). Saving partial or draft phase budgets is never blocked.
- **When the estimate is revised:** Existing phase budgets are **never** silently rescaled. A banner notes that the active estimate changed since the phase budgets last matched, prompting the user to adjust phase allocations manually if needed.

#### E. PMS activity mapping and unmapped visibility

- **Normalisation and matching:** Each time entry's free-text `payload_json->>'activity'` is normalised (`lower(btrim(regexp_replace(..., '\s+', ' ', 'g')))`). A `LEFT JOIN LATERAL` resolves the matching mapping row, preferring an exact `work_type_id` match over a firm-wide (`work_type_id IS NULL`) match.
- **`Unallocated` line (mandatory):** Every time entry whose activity is blank, unmapped, or maps to a `phase_key` absent from the matter's current plan rolls into a mandatory **`Unallocated`** row at the bottom of the phase table. Unmapped time is never dropped or hidden.
- **Admin unmapped-activities screen:** Inside **Administration → Work Types** (gated on `admin:access` + MFA), administrators see distinct normalised unmapped activity strings across the tenant with entry count and a picker to map each to a `phase_key` (firm-wide or per work type). To prevent barrier or staff-matter leakage, the Admin query exposes **only** the activity label and aggregate entry count — **zero** matter IDs, titles, client names, or fee earner names.

#### F. Actuals definition, disbursements, fixed fees and exact totals

- **Exact actual per phase (ex-VAT legal fees):**
  - `actual_ex_vat_pence = SUM(billed_value_pence WHERE billing_status = 'Billed') + SUM(value_pence WHERE billing_status = 'Unbilled')` (using `BIGINT` integer pence from `0027`, with safe `0` fallback when missing).
  - Secondary breakdown displayed in a tooltip/expandable row per phase: `hours`, `written_off_pence` (`payload_json->>'write_off_value_pence'`), and `non_chargeable_pence` (`value_pence WHERE billing_status = 'Non-chargeable'`).
- **Guaranteed sum invariant:** Because every `pms_time_entries` row for the linked `matter_code` matches **at most one** phase (via `LEFT JOIN LATERAL ... LIMIT 1`) or falls into `Unallocated`, **`SUM(phase actuals) + Unallocated actual === matter total time actuals`** holds identically in every case.
- **Billing adjustments and disbursements:** Fixed-fee or invoice-level variances (`pms_invoices` fees billed minus sum of billed time entries) appear as a single **"Fixed-fee / billing adjustment"** summary line beneath the phase table. Disbursements (`pms_disbursements` billed and unbilled ex-VAT) appear in their own separate summary line — never mixed into phase time budgets. On fixed-fee matters, phase budgets remain useful for tracking internal time cost against the fee.

#### G. Stages, key dates, performance and permissions

- **No second stage or key-date model:** `linked_stage_id` references existing `matter_stage` catalogue values. `planned_start_date` and `planned_end_date` are lightweight planning dates with no reminders, escalations, or two-step verification. Existing `public.key_dates` are displayed beside phases via their matter link without duplicating them.
- **Performance for thousands of time entries:** All aggregation runs in **one** PostgreSQL `GROUP BY` query (`core/src/tenancy/phasePlanRepository.ts`) using `(tenant_id, matter_code)` and the new functional activity index — never loading individual time entries into Node.js memory. An automated test inserts 5,000 time entries on a single matter and asserts exact totals and sub-second execution.
- **Permissions and redaction:** Zero new permissions.
  - **Viewing:** Anyone passing `canPersonAccessMatter` (`ViewerBarrierContext`) sees phase names, linked stages, planning dates, and notes. Monetary columns (`budget_ex_vat_pence`, actuals, `hours`, variance, unmapped amounts, billing adjustment, disbursements) are strictly gated on **`finance:view_matter`** and stripped server-side when absent.
  - **Editing phases:** Requires `matter:edit` + matter access; changing `budget_ex_vat_pence` additionally requires `finance:view_matter` (non-finance editors preserve existing budgets on save).
  - **Editing templates and activity mappings:** Requires `admin:access` with `mfaVerified === true`.
- **Handover impact:** Zero edits to `src/server/matterHandoverServices.ts` or `src/server/leaverHandoverServices.ts`; lock order unchanged.

### 3. Migration, rollback, hosting models, API, Help & backlog

- **Migration `0038_matter_phase_plans_and_budgets_expand`:** Purely additive (`public.matter_phases`, `public.pms_activity_phase_mappings`, sequence `'PH'`, functional index on `public.pms_time_entries`). Existing matters start with zero phase rows. `downSql` drops the index, both tables, and sequence row.
- **Hosting models:** Identical in `single_tenant` and `multi_tenant`; zero Bicep or env var changes.
- **API & config schema:** `@platform/core-api` bumps additively `2.13.0 → 2.14.0` (phase plan and activity mapping types). Adds optional `workTypes.defaults.phasePlanTemplate` and `workTypes.items[].phasePlanTemplate` to `tenant-config.schema.json` and `WorkTypesConfigSchema`, consumed in runtime code (`tenant-config-usage.test.ts:518` green). Updates `actionPermissionGuard.test.ts:716-717` counts for new phase plan and mapping actions.
- **Help:** New article `src/docs/articles/phase-plan-and-budget.ts` (registered in `src/docs/registry.ts`), plus updates to `src/docs/articles/finance-data-and-permissions.ts` and `src/docs/articles/tenant-settings.ts`.
- **Backlog (`docs/roadmap/feature-list.md` row `7` → `Completed`):** Add *"Work-type phase plan templates (falling back to the firm's stage list), per-matter phases with planning dates and ex-VAT budgets, soft reconciliation against the active `S2-07` estimate, free-text PMS activity-to-phase mapping with mandatory `Unallocated` line, SQL-aggregated budget-against-actual with separate billing-adjustment and disbursement lines, and non-finance redaction (`S2-08`, `S2-D6`, ADR 0047)."* What's missing: `–`.

### 4. Tests

- **`src/domain/__tests__/phaseBudget.test.ts`** (unit): activity normalisation, template fallback to `matter_stage_group`, work-type vs firm-wide mapping precedence, soft reconciliation variance math, fixed-fee adjustment calculation.
- **`core/tests/phase-plan-budget-s208.test.ts`** (two-tenant PG16): tampered IDs, forged tenant claims, active matter and client barriers, staff matters, `legal_secretary` redaction (sees phase names/stages/dates only, zero budgets/actuals; save preserves existing budgets), Admin unmapped-activities screen returns zero matter/client/staff names, template versioning leaves existing matters untouched, work-type change non-destructive notice, `5,000`-row `pms_time_entries` SQL aggregation exactness (`SUM(phases) + Unallocated === matter total`), `row_version` concurrency, `admin:access` + MFA required for mappings/templates.
- **`e2e/s2-08-phase-plan-and-budget.spec.ts`**: create a phase plan from a work-type template, allocate budgets showing soft variance, map an unmapped PMS activity in Administration, confirm `Unallocated` decreases and totals reconcile, verify non-finance user sees dates and stages without pound figures.

### 5. Out of scope

- Per-phase owners or task auto-generation from phases.
- Reminders or verification on planning dates (use `public.key_dates`).
- Automatic rescaling of phase budgets on estimate revision, or editing PMS source time entries.

### 6. Commits in order

1. Migration `0038`, `phasePlanRepository.ts`, `phaseBudget.ts`, `workTypes.*.phasePlanTemplate` schema, `@platform/core-api` `2.14.0`.
2. `src/server/phasePlanServices.ts`, server actions, `actionPermissionGuard` counts, Admin unmapped-activities query (zero leakage).
3. UI: Phases & Budget view on Matter profile, Administration → Work Types template & activity mapping editors, non-finance redaction.
4. Tests (incl. 5,000-entry SQL benchmark), E2E, Help articles, `feature-list.md` row `7` → `Completed`, and release notes.

### 7. Risks

| Risk | Mitigation |
|---|---|
| Unmapped PMS activities hide spend or distort totals | Mandatory `Unallocated` line ensures `SUM(phases) + Unallocated === matter total` |
| Admin unmapped-activity screen leaks barriered matter names | SQL returns distinct normalised activity label and count only |
| Thousands of time entries slow the matter page | Single PostgreSQL `GROUP BY` query backed by functional activity index; 5,000-row test |
| Template changes overwrite in-flight matter plans | Matters copy phases at creation; template updates increment `templateVersion` for future plans only |

### 8. Owner spot check (after Stage 2 demo update)

Open a linked matter, click **Create plan from template**, set phase budgets that differ slightly from the active estimate to confirm the variance banner appears without blocking save, view actuals with unmapped time shown under **Unallocated**, map one activity in Administration, confirm it moves into its phase, and check as a legal secretary that only phase names, stages, and dates appear.
