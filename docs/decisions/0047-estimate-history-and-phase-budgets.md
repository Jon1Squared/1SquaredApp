# ADR 0047: Estimate History and Phase Budgets (`S2-07`, `S2-08`)

- **Date:** 2027-01-01
- **Status:** Proposed
- **Roadmap:** Stage 2 Work Package 3, slices `S2-07` ([docs/roadmap/slices/s2-07-estimate-history.md](../roadmap/slices/s2-07-estimate-history.md)) and `S2-08` ([docs/roadmap/slices/s2-08-phase-plan-and-budget.md](../roadmap/slices/s2-08-phase-plan-and-budget.md)); Stage 2 decisions `S2-D5` and `S2-D6`; backlog items `7` (*Matter planning and budget*) and `14` (*Costs updates*)
- **Builds on:** [ADR 0028](./0028-tenant-database-and-repositories.md) (tenant databases and repositories), [ADR 0029](./0029-finance-data-delivery.md) (finance data delivery and `finance:view_matter`), [ADR 0034](./0034-fee-arrangements-and-caps.md) (fee arrangements, caps and integer-pence money handling), [ADR 0041](./0041-pms-money-as-integer-pence.md) (PMS money as integer pence), [ADR 0044](./0044-information-barriers.md) (information barriers and staff matters)

---

## 1. Context

Verified against `develop` (`0e062f9`), matter estimates and budgets have seven defects that prevent reliable tracking of costs and plans:

1. **Dual pound-denominated estimate storage:** `public.matters` has no dedicated estimate or cap columns (`core/src/tenancy/migrations/index.ts:956-1002`). `Matter.feeEstimateGbp` and `agreedFeeCapGbp` live in both `costs_json` and `opening_record_json` (`core/src/tenancy/matterRepository.ts:957-962, 1016-1017`), while `fieldValues.matterCosts.totalEstimateGbp` and `agreedCapGbp` live separately in `fields_json` (`matterRepository.ts:1084`). All are floating-point pounds, not integer pence. `saveMatterRecord` (`src/server/services.ts:7592-7593, 7825`) does not force equality between them, and consumers disagree on precedence: `documentGeneration.ts:909-915` prefers `matterCosts.totalEstimateGbp`, `services.ts:4364-4370` (`resolveMatterSignOffEstimateGbp`) prefers `matter.feeEstimateGbp`, and `MatterProfileClient.tsx:923, 943-949` ignores `matterCosts.totalEstimateGbp`.
2. **Snapshots overwritten instead of versioned:** Editing `matterCosts` overwrites the stored JSON in place with no immutable revision history, reason, or revision audit entry.
3. **Screens favour the PMS figure over 1Squared (`S2-D5` violation):** `MatterProfileClient.tsx:942-950` takes `pmsFin.fee_estimate`, then `matter.agreedFeeCapGbp`, then `matter.feeEstimateGbp` (with no PMS link at line `923`, it takes cap before estimate). `MatterFinanceTab.tsx:287` shows only the PMS figure. `computeDerivedMatterFinancials` (`core/src/tenancy/pmsRepository.ts:1001-1004`) always measures `estimate_used_pct` against the PMS estimate, feeding `attention.ts:191-212`, `MattersListClient.tsx:558-560`, `ClientFinanceSection.tsx:438-441`, `HomeClient.tsx:2226-2229, 3829, 4872-4874`, and `homeQueryServices.ts:938, 1012-1015`.
4. **Unaccepted PMS estimates treated as current:** `pmsRepository.ts:890-904` picks the latest `pms_fee_estimates` row by `date_given DESC, estimate_id DESC` regardless of `accepted_by_client` (`'Yes' | 'No' | 'Pending'`).
5. **Three inconsistent alert thresholds:** `75%` (`pmsImport` / `pmsRepository.ts:1020, 2338` / `HomeClient.tsx:2228, 4915`), `80%` (`attention.ts:193` / `MatterFinanceTab.tsx:289`), and `85%` (`HomeClient.tsx:3849` / `homeQueryServices.ts:1013`). Unlinked matters never alert.
6. **Financial fields sent without `finance:view_matter`:** `loadMattersListPageData`, `loadMatterProfilePageData`, and `loadMatterFormPageData` (`src/server/pageLoaders.ts:2771-2790, 3195-3299, 3742-3766`) send unredacted `feeEstimateGbp`, `agreedFeeCapGbp`, `fieldValues.matterCosts`, and `matterOpeningSnapshot.billingAndFinancials` to the browser. Although `MattersListClient.tsx:535` hides its column without `canViewFinance`, `HomeClient.tsx:2328-2329`, `MatterProfileClient.tsx:5965-6068, 2097` (audit entries containing `£` amounts from `services.ts:10783`), and `MatterFormClient.tsx` (zero `canViewFinance` checks) display or allow editing financial fields without `finance:view_matter`.
7. **Free-text PMS time activity:** `public.pms_time_entries` (`migrations/index.ts:1765-1786`, 740 demo rows) holds free-text `activity` inside `payload_json` with no phase code or functional index.

---

## 2. Decision

### Part A — Estimate History (`S2-07`, `S2-D5`)

#### 2.1 Authoritative table: `public.matter_estimate_revisions` (`0037_matter_estimate_revisions_expand`)

A monotonic sequence `'EST'` in `public.tenant_record_sequences` allocates IDs formatted `EST-000001`.

Columns of `public.matter_estimate_revisions`:
- Identity and link: `tenant_id TEXT NOT NULL`, `id TEXT NOT NULL` (`PRIMARY KEY (tenant_id, id)`), `matter_id TEXT NOT NULL` (FK `(tenant_id, matter_id)` → `public.matters (tenant_id, id) ON DELETE RESTRICT`).
- Versioning and lifecycle: `version_number INTEGER NOT NULL CHECK (version_number >= 1)`, `status TEXT NOT NULL CHECK (status IN ('active', 'pending_approval', 'superseded', 'rejected'))`, `source_kind TEXT NOT NULL CHECK (source_kind IN ('initial', 'revision', 'migrated'))`, `work_basis TEXT NOT NULL`.
- Money in integer pence (`BIGINT`, matching ADR 0034 and ADR 0041): `fee_estimate_ex_vat_pence BIGINT NOT NULL CHECK (fee_estimate_ex_vat_pence >= 0)`, `agreed_cap_ex_vat_pence BIGINT NULL CHECK (agreed_cap_ex_vat_pence IS NULL OR agreed_cap_ex_vat_pence >= 0)`, `disbursements_ex_vat_pence BIGINT NOT NULL DEFAULT 0`, `vat_rate_bps INTEGER NOT NULL CHECK (vat_rate_bps >= 0 AND vat_rate_bps <= 10000)`, `fee_vat_pence BIGINT NOT NULL DEFAULT 0`, `disbursements_vat_pence BIGINT NOT NULL DEFAULT 0`, `total_inc_vat_pence BIGINT NOT NULL DEFAULT 0`, `disbursements_snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb`.
- Attribution and rationale: `reason TEXT NULL`, `reason_category TEXT NULL`, `migration_note TEXT NULL`, `recorded_by_id TEXT NULL` (nullable solely for legacy `'migrated'` rows without reliable author metadata), `recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
- Approval and superseding: `approval_status TEXT NOT NULL CHECK (approval_status IN ('not_required', 'pending', 'approved', 'rejected'))`, `approved_by_id TEXT NULL`, `approved_at TIMESTAMPTZ NULL`, `approval_note TEXT NULL`, `superseded_by_revision_id TEXT NULL`.
- Client acceptance tracking: `client_acceptance_status TEXT NOT NULL DEFAULT 'not_sent' CHECK (client_acceptance_status IN ('not_sent', 'pending', 'accepted', 'declined'))`, `client_communicated_at TIMESTAMPTZ NULL`, `client_responded_at TIMESTAMPTZ NULL`, `client_response_note TEXT NULL`.

Constraints and indexes:
- `UNIQUE (tenant_id, matter_id, version_number)`.
- Partial unique index: at most one `'active'` revision per `(tenant_id, matter_id)`.
- Partial unique index: at most one `'pending_approval'` revision per `(tenant_id, matter_id)`.
- Composite index: `(tenant_id, matter_id, status, version_number DESC)`.

#### 2.2 Single-source synchronisation on `public.matters`

`0037` adds two nullable columns on `public.matters`: `fee_estimate_pence BIGINT NULL` and `agreed_fee_cap_pence BIGINT NULL`. Inside every write transaction, the server updates these columns and synchronises `costs_json`, `opening_record_json`, and `fields_json.matterCosts` from the active revision using the pure integer-pence helpers in `core/src/domain/money/index.ts`. Existing pound fields remain populated as exact derived mirrors for backward compatibility.

`reconcilePmsInboundMatterCommercials` (`src/domain/pms.ts:514`, currently zero production callers) treats `feeEstimateGbp` and `agreedFeeCapGbp` strictly as `onesquared_master` (`S2-D5`), never overwriting them from PMS data.

#### 2.3 Comparable ex-VAT fee basis

- **Authoritative budget:** When `work_basis === 'capped'` and `agreed_cap_ex_vat_pence` is set, the budget is `agreed_cap_ex_vat_pence`; otherwise `fee_estimate_ex_vat_pence` (legal fees ex-VAT).
- **Actual fee spend:** `fees_billed_pence + unbilled_wip_pence` (legal fees ex-VAT). This fixes `MatterProfileClient.tsx:951-965`, which previously summed `outstanding_debt` (inc-VAT) into `usedTotalPence`.
- **Separate totals:** Disbursements (ex-VAT) and VAT are stored and displayed separately from fee budget and fee spend.

#### 2.4 Drafts, version creation, reason and approval

- **`Draft` matters:** Hold working figures on `public.matters` only with zero rows in `matter_estimate_revisions`.
- **First immutable version (`v1`):** Created automatically (`source_kind = 'initial'`) when a matter leaves `Draft` (`Prospective`, `Referred`, or `Active`), or backfilled on deployment for existing non-draft matters (`source_kind = 'migrated'`).
- **No-op saves:** Saving a matter without changing any monetary field (`fee_estimate_ex_vat_pence`, `agreed_cap_ex_vat_pence`, `disbursements_ex_vat_pence`, `vat_rate_bps`, or `work_basis`) never creates a revision.
- **Reason requirement:** Revisions `v2+` require `reason_category` and `reason` with at least 5 trimmed characters.
- **Approval workflow:** When `featureFlags.enableMatterCostsGovernance` is enabled, the proposed fee estimate meets or exceeds `matterCosts.partnerSignOffThresholdGbp`, and the actor lacks `matter:costs:sign_off`, the revision is inserted as `status = 'pending_approval'` (`approval_status = 'pending'`) without displacing the current `'active'` revision. Approving it (by a `matter:costs:sign_off` holder) atomically supersedes the prior `'active'` revision and promotes the new one. Rejecting it leaves `'active'` unchanged.
- **Client acceptance:** Once `'active'`, a revision takes effect internally immediately and displays an `"Awaiting client confirmation"` badge until client acceptance or decline is recorded.

#### 2.5 Server-enforced immutability and concurrency

A `BEFORE UPDATE OR DELETE` PostgreSQL trigger `trg_matter_estimate_revisions_immutable` enforces permanence:
- Rejects all `DELETE` statements unless the transaction sets `app.allow_tenant_reset = 'on'` (used solely by `storePostgresImport.ts` during non-live resets).
- Rejects any modification to monetary columns, `version_number`, `source_kind`, `reason`, `reason_category`, `recorded_by_id`, or `recorded_at`.
- Locks `'superseded'` and `'rejected'` rows completely against further updates.
- Permits only controlled transitions: `pending_approval` → `active` or `rejected` (recording approver/timestamp/note), `active` → `superseded` (setting `superseded_by_revision_id`), and client-acceptance metadata updates on `'active'` revisions.

Every writer locks `public.matters FOR UPDATE`, validates `expectedRowVersion === matters.row_version` (`MATTER_CONCURRENCY_CONFLICT`), computes `MAX(version_number) + 1`, writes the revision, and increments `matters.row_version`.

#### 2.6 PMS comparison rules

`core/src/domain/costs/estimateComparison.ts` compares 1Squared's active `fee_estimate_ex_vat_pence` (or `agreed_cap_ex_vat_pence` for capped matters) in exact integer pence against the latest **accepted** PMS estimate (`accepted_by_client = 'Yes'`, falling back to `pms_matters.fee_estimate_pence` when no accepted estimate row exists):
- Zero tolerance for differences (`deltaPence !== 0` is reported as differing, showing exact pounds and pence).
- Latest `'Pending'` or `'No'` rows in `pms_fee_estimates` do not override the accepted baseline; they appear as a separate amber notice.
- Unlinked matters return `status = 'no_pms_link'`. `public.pms_links` enforces strict 1-to-1 linking via two unique indexes (`migrations/index.ts:1611-1615`), so multiple PMS matters cannot link to a single 1Squared matter today.
- Shows `pms_extract_metadata.as_at_date` and marks data stale if older than `matterCosts.pmsStaleWarningDays` (optional schema field, default `7`) or if the active 1Squared revision is newer than `pms_extract_metadata.imported_at`.

#### 2.7 Finance permission redaction (Finding 6)

`redactMatterFinancialsForViewer` runs server-side in page loaders whenever `!canViewMatterFinance` (`finance:view_matter`): strips `feeEstimateGbp`, `agreedFeeCapGbp`, `feeEstimatePence`, `agreedFeeCapPence`, `retainerMoniesOnAccountGbp`, `retainerMoniesOnAccountPence`, `fieldValues.matterCosts`, `fieldValues.partnerCostSignOff`, `fieldValues.partnerCostSignOffCompleted`, and `fieldValues.matterOpeningSnapshot.billingAndFinancials`.
- Audit entry summaries written by `estimateRevisionServices.ts` and `signOffMatterCostsRecord` contain no literal `£` amounts.
- `saveMatterRecord` preserves existing financial fields untouched when the editor lacks `finance:view_matter`.
- Document generation gates matter estimate and cap fields on `finance:view_matter` (tightening `generationService.ts:143-148`, which currently checks `finance:view`).
- Saved quotes (`public.quotes`), frozen `matterOpeningSnapshot`, and already-generated Client Care PDFs (`public.documents`) retain the exact figures they were created with.

---

### Part B — Phase Plan and Budget (`S2-08`, `S2-D6`)

#### 2.8 Configuration templates

`workTypes.defaults.phasePlanTemplate` and `workTypes.items[].phasePlanTemplate` are added additively to `core/schemas/tenant-config.schema.json` and `WorkTypesConfigSchema` (with runtime overrides in `tenant_module_configs` `'work_types'`, edited by `admin:access` with MFA). Each template holds `templateVersion` (`>= 1`), `autoCreateOnOpen` (default `false`), and ordered phases (`phaseKey`, `name`, `linkedStageId`, `defaultBudgetShareBps`). When a work type defines no custom template, default phases derive automatically from its resolved `matter_stage_group` (`src/domain/matterStages.ts`). Updating a template increments `templateVersion` and never alters existing matters.

#### 2.9 Tables (`0038_matter_phase_plans_and_budgets_expand`)

1. **`public.matter_phases`** (sequence `'PH'`, ID `PH-000001`): `tenant_id`, `id` (`PRIMARY KEY (tenant_id, id)`), `matter_id` (FK `ON DELETE RESTRICT`), `phase_key TEXT NOT NULL`, `name TEXT NOT NULL`, `sort_order INTEGER NOT NULL`, `linked_stage_id TEXT NULL`, `planned_start_date DATE NULL`, `planned_end_date DATE NULL`, `budget_ex_vat_pence BIGINT NULL CHECK (budget_ex_vat_pence IS NULL OR budget_ex_vat_pence >= 0)`, `notes TEXT NULL`, `template_version_applied INTEGER NULL`, `created_by_id TEXT NOT NULL`, `updated_by_id TEXT NOT NULL`, `created_at TIMESTAMPTZ NOT NULL`, `updated_at TIMESTAMPTZ NOT NULL`, `row_version INTEGER NOT NULL DEFAULT 1`. Unique on `(tenant_id, matter_id, phase_key)`. **No `owner_id` column** — phases share the matter's ownership, avoiding duplicate assignment and leaving handover code untouched.
2. **`public.pms_activity_phase_mappings`**: `tenant_id`, `id`, `work_type_id TEXT NULL`, `activity_normalized TEXT NOT NULL`, `activity_display TEXT NOT NULL`, `phase_key TEXT NOT NULL`, `created_by_id TEXT NOT NULL`, `updated_by_id TEXT NOT NULL`, `updated_at TIMESTAMPTZ NOT NULL`. Unique index on `(tenant_id, COALESCE(work_type_id, ''), activity_normalized)`.
3. **Functional index on `public.pms_time_entries`**: `(tenant_id, matter_code, lower(btrim(regexp_replace(COALESCE(payload_json->>'activity', ''), '\s+', ' ', 'g'))))`.

#### 2.10 Soft reconciliation, actuals and `Unallocated`

- Phase budgets reconcile softly against the active `S2-07` ex-VAT fee estimate: any difference displays a variance banner without blocking save. Revising the estimate never silently rescales phase budgets.
- Actual fee spend per phase is aggregated strictly in PostgreSQL `GROUP BY` (joining mappings via `LEFT JOIN LATERAL`, preferring a `work_type_id` match over firm-wide `work_type_id IS NULL`): `SUM(billed_value_pence)` for `billing_status = 'Billed'` plus `SUM(value_pence)` for `billing_status = 'Unbilled'`. `hours`, `written_off_pence`, and `non_chargeable_pence` appear as secondary details.
- Every time entry whose normalised `activity` has no matching mapping (or matches a `phase_key` absent from the matter's plan) falls into a mandatory **`Unallocated`** row. Invariant: `SUM(phase actuals) + Unallocated === matter total time actuals`.
- Invoice/fixed-fee billing adjustments and disbursements appear as their own separate summary lines, never folded into phase time actuals.

#### 2.11 Relation to stages, key dates and permissions

`linked_stage_id` references existing `matter_stage` IDs (no second stage list). `planned_start_date` and `planned_end_date` are lightweight planning dates with no reminders or two-step verification (critical dates stay in `public.key_dates`). Matter viewers without `finance:view_matter` see phase names, linked stages, and planning dates only; budgets, actuals, variance, and unmapped monetary totals are stripped server-side.

---

## 3. Both Hosting Models (Rule 6)

Identical in `single_tenant` and `multi_tenant` modes. Tables, triggers, sequences, and functional indexes live inside the authenticated tenant's PostgreSQL database under `SET LOCAL ROLE`. No new environment variables or Azure resources are introduced.

---

## 4. Migration and Rollback (Rule 8)

- **`0037_matter_estimate_revisions_expand` (`S2-07`):** Additive tables, trigger, sequence `'EST'`, and nullable `matters.fee_estimate_pence` / `agreed_fee_cap_pence`. Backfills `v1` (`source_kind = 'migrated'`) for existing non-draft matters (`migration_note` records any `feeEstimateGbp` vs `matterCosts.totalEstimateGbp` mismatch). `downSql` drops the trigger, table, sequence row, and two nullable columns (destructive for revision history only; `matters` JSON remains intact).
- **`0038_matter_phase_plans_and_budgets_expand` (`S2-08`):** Additive tables, sequence `'PH'`, and functional index. Existing matters receive zero automatic rows. `downSql` drops the index, both tables, and sequence row.

---

## 5. Alternatives Considered

- **Keep estimates inside `fields_json` and snapshot on save:** Rejected; JSON arrays cannot enforce DB-level immutability triggers, unique active-revision constraints, or exact `BIGINT` pence comparisons.
- **Add a `phase_code` column to `pms_time_entries`:** Rejected; PMS extracts supply free-text `activity` only and are wiped/replaced on import (`pmsRepository.ts:1679-1697`).
- **Auto-rescale phase budgets when the estimate changes:** Rejected; silently altering agreed phase budgets masks variance and hides deliberate reallocations.
- **Add `owner_id` to `matter_phases`:** Rejected; duplicates matter ownership and would needlessly expand handover locking.

---

## 6. Consequences

- Zero new user or job permissions in `PERMISSION_REGISTRY`.
- `@platform/core-api` bumps additively: `2.12.0 → 2.13.0` (`S2-07`) and `2.13.0 → 2.14.0` (`S2-08`).
- Existing ADRs `0034`, `0041`, `0044`, and `0046` remain unchanged; this record implements `S2-07` and `S2-08` within their rules.
