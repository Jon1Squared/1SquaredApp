# ADR 0047: Estimate History and Phase Budgets (`S2-07`, `S2-08`)

- **Date:** 2027-01-01
- **Status:** Accepted (1 January 2027; incorporates `R1153`, `R1154`, `R1160`–`R1163`, `R1165`, and `R1218`–`R1229` approved 2 January 2027)
- **Roadmap:** Stage 2 Work Package 3, slices `S2-07` ([docs/roadmap/slices/s2-07-estimate-history.md](../roadmap/slices/s2-07-estimate-history.md)) and `S2-08` ([docs/roadmap/slices/s2-08-phase-plan-and-budget.md](../roadmap/slices/s2-08-phase-plan-and-budget.md)); Stage 2 decisions `S2-D5` and `S2-D6`; backlog items `7` (*Matter planning and budget*) and `14` (*Costs updates*)
- **Builds on:** [ADR 0028](./0028-tenant-database-and-repositories.md) (tenant databases and repositories), [ADR 0029](./0029-finance-data-delivery.md) (finance data delivery and `finance:view_matter`), [ADR 0034](./0034-fee-arrangements-and-caps.md) (fee arrangements, caps and integer-pence money handling), [ADR 0041](./0041-pms-money-as-integer-pence.md) (PMS money as integer pence), [ADR 0044](./0044-information-barriers.md) (information barriers and staff matters)

---

## 1. Context

Verified against `develop` (`0e062f9`), matter estimates and budgets have seven defects:

1. **Dual pound-denominated estimate storage:** `public.matters` has no dedicated estimate or cap columns (`core/src/tenancy/migrations/index.ts:956-1002`). `Matter.feeEstimateGbp` and `agreedFeeCapGbp` live in both `costs_json` and `opening_record_json` (`core/src/tenancy/matterRepository.ts:957-962, 1016-1017`), while `fieldValues.matterCosts.totalEstimateGbp` and `agreedCapGbp` live separately in `fields_json` (`matterRepository.ts:1084`). All are floating-point pounds. `saveMatterRecord` (`src/server/services.ts:7592-7593, 7825`) does not force equality, and consumers disagree on precedence: `documentGeneration.ts:909-915` prefers `matterCosts.totalEstimateGbp`, `services.ts:4364-4370` prefers `matter.feeEstimateGbp`, and `MatterProfileClient.tsx:923, 943-949` ignores `matterCosts.totalEstimateGbp`. **All 16 matters in `data/seed-not-a-law-firm.json` carry a pound figure with no `matterCosts` / `workBasis`.**
2. **Snapshots overwritten instead of versioned:** Editing `matterCosts` overwrites JSON in place with no revision history, reason, or revision audit entry.
3. **Screens favour the PMS figure over 1Squared (`S2-D5` violation):** `MatterProfileClient.tsx:942-950` takes `pmsFin.fee_estimate`, then `agreedFeeCapGbp`, then `feeEstimateGbp` (without a PMS link at `:923`, cap before estimate). `MatterFinanceTab.tsx:287` shows only the PMS figure. `computeDerivedMatterFinancials` (`core/src/tenancy/pmsRepository.ts:1001-1004`) always measures `estimate_used_pct` against the PMS estimate.
4. **Unaccepted PMS estimates treated as current:** `pmsRepository.ts:890-904` picks the latest `pms_fee_estimates` row by `date_given DESC, estimate_id DESC` ignoring `accepted_by_client` (`'Yes' | 'No' | 'Pending'`).
5. **Three inconsistent alert thresholds:** `75%`, `80%`, and `85%` are hardcoded in different files. Unlinked matters never alert.
6. **Financial performance fields reach browsers without `finance:view_matter`:** Page loaders and server actions return full `Matter` payloads across 10+ screens (`loadMatterDetailPageData` at `pageLoaders.ts:2865`, `loadMattersListPageData`, `loadMatterFormPageData`, person, organisation, enquiry, quote, task, and key-date loaders). **Fee terms** (estimate, cap, fee basis, disbursements estimate, VAT, retainer/POA) must stay accessible to `matter:create` / `matter:edit` roles such as legal secretaries and enquiries coordinators who already write quotes and client care letters (`R1153`), while **financial performance** (WIP, billed, write-offs, `%` used, balances, PMS figures, phase budgets, costs updates) must remain strictly gated on `finance:view_matter`.
7. **Free-text PMS time activity:** `public.pms_time_entries` (`migrations/index.ts:1765-1786`, 740 demo rows) holds free-text `activity` inside `payload_json` with no phase code or functional index.

---

## 2. Decision

### Part A — Estimate History (`S2-07`, `S2-D5`)

#### 2.1 Authoritative table: `public.matter_estimate_revisions` (`0038_matter_estimate_revisions_expand`)

Sequence `'EST'` allocates IDs formatted `EST-000001`. Monetary columns use `BIGINT` integer pence (ADRs 0034 and 0041). Nullable columns allow existing matters whose work basis, VAT rate, or estimate is unknown to migrate cleanly without inventing values (`R1154`):

- Identity: `tenant_id TEXT NOT NULL`, `id TEXT NOT NULL` (`PRIMARY KEY (tenant_id, id)`), `matter_id TEXT NOT NULL` (FK `ON DELETE RESTRICT`).
- Lifecycle: `version_number INTEGER NOT NULL CHECK (version_number >= 1)`, `status TEXT NOT NULL CHECK (status IN ('active', 'pending_approval', 'pending_client_agreement', 'superseded', 'withdrawn', 'rejected'))`, `source_kind TEXT NOT NULL CHECK (source_kind IN ('initial', 'revision', 'migrated', 'reconciled_from_matter'))`, `work_basis TEXT NULL`.
- Money (nullable where unknown — **never** invent `0`, basis, or VAT): `fee_estimate_ex_vat_pence BIGINT NULL CHECK (fee_estimate_ex_vat_pence IS NULL OR fee_estimate_ex_vat_pence >= 0)`, `agreed_cap_ex_vat_pence BIGINT NULL CHECK (agreed_cap_ex_vat_pence IS NULL OR agreed_cap_ex_vat_pence >= 0)`, `disbursements_ex_vat_pence BIGINT NULL CHECK (disbursements_ex_vat_pence IS NULL OR disbursements_ex_vat_pence >= 0)`, `vat_rate_bps INTEGER NULL CHECK (vat_rate_bps IS NULL OR (vat_rate_bps >= 0 AND vat_rate_bps <= 10000))`, `fee_vat_pence BIGINT NULL`, `disbursements_vat_pence BIGINT NULL`, `total_inc_vat_pence BIGINT NULL`, `disbursements_snapshot_json JSONB NOT NULL DEFAULT '[]'::jsonb`.
- Presence check (`R1154`): `CHECK (fee_estimate_ex_vat_pence IS NOT NULL OR agreed_cap_ex_vat_pence IS NOT NULL)`.
- Attribution: `reason TEXT NULL`, `reason_category TEXT NULL`, `migration_note TEXT NULL`, `recorded_by_id TEXT NULL` (nullable solely for legacy `'migrated'`/`'reconciled_from_matter'` rows), `recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
- Approval: `approval_status TEXT NOT NULL CHECK (approval_status IN ('not_required', 'pending', 'approved', 'rejected'))`, `approved_by_id TEXT NULL`, `approved_at TIMESTAMPTZ NULL`, `approval_note TEXT NULL`, `superseded_by_revision_id TEXT NULL`.
- Client acceptance: `client_acceptance_status TEXT NOT NULL DEFAULT 'not_sent' CHECK (client_acceptance_status IN ('not_sent', 'pending', 'accepted', 'declined'))`, `client_communicated_at TIMESTAMPTZ NULL`, `client_responded_at TIMESTAMPTZ NULL`, `client_response_note TEXT NULL`.

Constraints and indexes:
- `UNIQUE (tenant_id, matter_id, version_number)`.
- Partial unique index: at most one `'active'` revision per `(tenant_id, matter_id)`.
- Partial unique index: at most one `'pending_approval'` revision per `(tenant_id, matter_id)`.
- Partial unique index: at most one `'pending_client_agreement'` revision per `(tenant_id, matter_id)`.
- Composite index: `(tenant_id, matter_id, status, version_number DESC)`.

#### 2.2 Single-source synchronisation, demo import & rolling deploys (`R1162`)

- `0038` adds nullable `fee_estimate_pence BIGINT NULL` and `agreed_fee_cap_pence BIGINT NULL` on `public.matters`, kept strictly synced in-TX with `costs_json`, `opening_record_json`, and `fields_json.matterCosts` from the `'active'` revision using `core/src/domain/money/index.ts`.
- `reconcilePmsInboundMatterCommercials` (`src/domain/pms.ts:514`) enforces `feeEstimateGbp` and `agreedFeeCapGbp` as `onesquared_master` only (`S2-D5`).
- **`importMatters` backfill (`R1162`):** Demo and test data are loaded via `storePostgresImport.ts:488` *after* migrations run. `importMatters` creates `v1` (`source_kind = 'migrated'`) for every imported non-draft matter carrying an estimate or cap (plus matching `partnerCostSignOff` when present).
- **Rolling-deploy / post-rollback drift (`R1162`, `R1180`):** If an older build writes JSON figures directly, the next **save** detects `matters` JSON differing from the `'active'` revision and records a `source_kind = 'reconciled_from_matter'` revision preserving the JSON figure rather than silently overwriting it. A page load **never** writes — it displays the matter's current figure with a notice that it is not in the revision history yet.

#### 2.3 Comparable ex-VAT fee basis, effective basis & zero/missing budgets (`R1154`, `R1219`)

- **Effective basis (`R1219`):** Migrated rows keep `work_basis = NULL` when `matterCosts.workBasis` is empty (never guess). One shared helper resolves the effective basis: stored `work_basis` when present, otherwise derived from stable `billingBasisId` (never display labels) and whether a cap is present, matching `mapBillingBasisLabelToWorkBasis` (including treating an hourly matter with a cap as `'capped'`). Saving the form later fills in that same basis so the budget never shifts.
- **Authoritative budget:** `agreed_cap_ex_vat_pence` when effective basis is `'capped'` (or when `fee_estimate_ex_vat_pence IS NULL`), else `fee_estimate_ex_vat_pence` (legal fees ex-VAT).
- **Actual fee spend:** `fees_billed_pence + unbilled_wip_pence` (legal fees ex-VAT), fixing `MatterProfileClient.tsx` (which mixed inc-VAT `outstanding_debt` into spend). Disbursements and VAT stay separate.
- **Missing or zero budget (`R1154`):** `"Estimate used"` is `null` (displayed as `"—"`) whenever budget is `NULL` or `<= 0` — never `Infinity`, `NaN`, or `0%`.

#### 2.4 Drafts, creation, reason, single approval & client agreement (`R1154`, `R1161`, Decision 3)

- **`Draft` matters:** Hold working figures on `public.matters` only (`0` revisions). Leaving `Draft` creates immutable `v1` (`source_kind = 'initial'`).
- **No-op saves & metadata completion (`R1154`):** Saving without changing monetary fields never creates a revision. Filling in a missing `work_basis` or `vat_rate_bps` on a `'migrated'` `v1` without changing price updates cleanly without demanding a price-change reason.
- **Reason requirement:** Price-changing revisions `v2+` require `reason_category` and a trimmed `reason` of at least 5 characters.
- **Single partner approval on the version (`R1161`, `R1221`):** Whether approval is required comes from the existing `beforeMatterCostsCalculate` hook (`requiresPartnerSignOff`), run outside the transaction (`R1227`) with figures re-checked inside it; if the hook fails, approval is treated as required.
  - If the actor holds `matter:costs:sign_off`, record the revision with `approval_status = 'approved'`, `approved_by_id = actor`, `approved_at = NOW()`, and copy `partnerCostSignOff` to the matter only when the version becomes active (never asked twice).
  - Otherwise, insert as `status = 'pending_approval'` without displacing `'active'`. Any earlier `'pending_approval'` revision is marked `status = 'withdrawn'` first. Send one `approval_requested` notification to the responsible partner linked to the matter (no amount, no reason, no self-notification).
  - **New matters:** if v1 needs approval, save it as `pending_approval` with no active version; the matter keeps the proposed figure so opening checks, opening record, and engagement letter work, and cannot open until signed off.
  - **Open matters:** the matter, every mirrored field, and existing `partnerCostSignOff` keep the active figure until the waiting version becomes active.
  - Approving and rejecting require `matter:costs:sign_off` and `expectedRevisionId` (refusing if changed since loaded). Rejecting requires a reason. Approving promotes the version (including one-time approval of an unapproved `active` v1) and copies `partnerCostSignOff` only when active. CFA/DBA cap checks run on every save, approval, and activation.
- **Client agreement table (`R1220`, updated for `R1231` and `R1235`, approved by the product owner 2 January 2027):**

| Change | Takes effect |
|---|---|
| Unopened matter while the engagement letter has **not** been sent (`R1235`) | Once approved, if approval is needed. It never waits for the client before the letter is sent, because the letter will carry the new figure |
| First version on a matter | Once approved, if approval is needed. It never waits for the client here, because the engagement letter covers it |
| New estimate on a **capped or hourly** matter, with the cap and basis unchanged (`R1231`) | Straight away, with `"Awaiting client confirmation"` |
| Fixed-fee matter where **either** the estimate **or** the agreed fixed fee goes up (`R1231`) | Waits for the client's agreement |
| Lower cap or lower fixed fee (or lowering estimate/agreed fee on a fixed-fee matter) | Straight away, with the same badge |
| First cap or fixed fee on a matter that had only an estimate | Straight away if it is no higher than the current budget. Otherwise it waits |
| Higher cap or higher fixed fee | Waits for the client's agreement |
| Removing a cap or fixed fee, or changing to a basis without that limit | Waits for the client's agreement |

  Disbursements and VAT do not affect this. Anyone with `matter:edit` and access to the matter can record the client's agreement or refusal (with date and note); a refusal rejects a waiting version, and on an active estimate records the refusal while leaving the figure in place. The client response audit entry uses the server time, while the typed date is stored on the revision (`R1240`).
- **Submitted comparison & drift (`R1222`):** Compare submitted estimate, cap, basis, disbursements, and VAT rate in pence/bps (never defaults added by `resolveMatterCostsSnapshot`, and never saves that omit costs). Missing reasons return a typed error and keep form contents. Every fee-changing route uses the same function (`createRecordFromPms` sets no estimate so those matters start with no version). Non-cost saves preserve active figures. Older-app JSON drift is read via one resolver with a `"not in the history yet"` notice and recorded as `reconciled_from_matter` before the next estimate change or matter form save.
- **Migrated sign-off (`R1154`):** If a migrated matter has `partnerCostSignOffCompleted === true` and `partnerCostSignOff.signedOffEstimateGbp` matches the migrated `v1` figure, carry `approval_status = 'approved'`, `approved_by_id`, `approved_at`, and `approval_note` onto `v1`.

#### 2.5 Server-enforced immutability, non-live reset & concurrency (`R1162`, `R1181`)

- Trigger `trg_matter_estimate_revisions_immutable` (`BEFORE UPDATE OR DELETE`) rejects all deletes and blocks edits to monetary, author, timestamp, version, and reason columns, locking `'superseded'`, `'withdrawn'`, and `'rejected'` rows permanently. Allowed updates (`R1181`):

| From state | Allowed update |
|---|---|
| `migrated` (`v1`) | One-time fill of `NULL` `work_basis` or `vat_rate_bps` to a value, plus derived `fee_vat_pence`, `disbursements_vat_pence`, and `total_inc_vat_pence` |
| `pending_approval` | Transition to `active`, `pending_client_agreement`, `withdrawn`, or `rejected` (recording approver/timestamp/note when decided) |
| `pending_client_agreement` | Transition to `active`, `withdrawn`, or `rejected` (recording client response metadata) |
| `active` | One-time approval when `OLD.approval_status IN ('not_required', 'pending')` (`R1221`: status, approver, timestamp, note only) |
| `active` | Transition to `superseded` (setting `superseded_by_revision_id`) or update client-acceptance metadata (`client_acceptance_status`, `client_communicated_at`, `client_responded_at`, `client_response_note`) |

  If another estimate/cap change is submitted while a row sits in `pending_client_agreement`, mark the waiting row `status = 'withdrawn'` before inserting the new revision (never leaving two waiting rows or triggering a unique-index error).
- **Non-live reset (`R1162`):** Following `reset_non_live_audit_log` in `0008` (`migrations/index.ts:712-731`), `0038` defines `SECURITY DEFINER` `public.reset_non_live_estimate_revisions(TEXT)` only in non-live databases (raising `42501` in `_live`). No session variable bypass (no `app.allow_tenant_reset`).
- **Concurrency:** Every writer locks `public.matters FOR UPDATE`, validates `expectedRowVersion === matters.row_version` (`MATTER_CONCURRENCY_CONFLICT`), computes `MAX(version_number) + 1`, writes the revision, and increments `matters.row_version`.

#### 2.6 PMS comparison rules

`core/src/domain/costs/estimateComparison.ts` compares 1Squared's `'active'` figure in exact integer pence against the latest **accepted** PMS estimate (`accepted_by_client = 'Yes'`, fallback `pms_matters.fee_estimate_pence`). Any `deltaPence !== 0` shows a difference warning. `'Pending'`/`'No'` rows trigger an amber notice. `pms_links` enforces 1-to-1 linking (`migrations/index.ts:1611-1615`). Shows `pms_extract_metadata.as_at_date` with a stale warning past `matterCosts.pmsStaleWarningDays` (default `7`) or when the active revision is newer than the last import.

#### 2.7 Fee terms vs financial performance (`R1153`, `R1160`, `R1163`, Decision 2)

| Group | Fields | Required Permission | Built-in Roles With Access |
|---|---|---|---|
| **Group 1: Fee terms** | `feeEstimateGbp`/`Pence`, `agreedFeeCapGbp`/`Pence`, `workBasis`, `disbursementsTotalGbp`/estimate, `vatRatePercent`, `totalIncVatGbp`, `retainerMoniesOnAccount*`/POA, `matter_estimate_revisions` history & reason, `partnerCostSignOff*`, `matterOpeningSnapshot.billingAndFinancials` & PDF, Client Care letters, quotes, quote conversion, AI extraction | Matter access + `matter:create` / `matter:edit` (or `finance:view_matter`) | `admin`, `managing_partner`, `partner`, `risk_compliance`, `fee_earner`, `supervisor`, `legal_secretary`, `enquiries_coordinator` *(create/edit scope)*, `finance` *(view)* — **not** `intake` |
| **Group 2: Financial performance** | Unbilled WIP, billed totals, write-offs, `%` used, client/office balances, aged debt, PMS figures & comparison warning, phase budgets/actuals/variance, costs updates | Matter access + `finance:view_matter` | `admin`, `managing_partner`, `partner`, `risk_compliance`, `finance`, `fee_earner`, `supervisor` — **not** `legal_secretary`, `enquiries_coordinator`, `intake` |

- **Single-point redaction (`R1160`, `R1182`, `R1223`, `R1242`, `R1244`):** Enforced as a separate unconditional step in `guardedAction` (`src/server/authorize.ts`) and `withPageShell` (`src/server/pageLoaders.ts`), covering every page loader and server action. `guardedRoute` does **not** run payload redaction (none of the 16 API routes returns a `Matter` record). Group 2 fields are stripped whenever `!finance:view_matter`; Group 1 fee terms are stripped on **matters only** (never quotes, which keep following `quote:view`; matters detected by stable fields, not `amlStatus`) including `retainerMoniesOnAccountGbp`/`Pence`, opening-gate `funds_on_account` agreed amounts, `matterOpeningSnapshot`, `matterCosts`, `matterCostsGovernance`, `matterOpeningGate`, `partnerCostSignOff*`, and matter/money-on-account fee audit entries whenever the actor holds **none** of `matter:create`, `matter:edit`, or `finance:view_matter` (such as `intake`). Users without fee-term access cannot blank figures by saving.
- **Audit entries:** Fee-term audit entries remain visible to Group 1 roles (without WIP, billed, or `%` used figures) and hidden from actors lacking Group 1 access (`R1223`).
- **Document generation (`R1163`, `R1182`, `R1224`):** One shared helper governs `fieldCatalogue.ts`, `generationService.ts`, `approvalWorkflow.ts`, and `isTemplateAvailableInContext` (`src/domain/documentGeneration.ts`): only `financial.feeEstimate`, `financial.agreedFeeCap`, and `financial.retainerAmount` require `document:generate` (and for matters, at least one of `matter:create`, `matter:edit`, or `finance:view_matter`); every other or unknown `financial.*` key requires `finance:view`. Open matters render active figures only (never waiting figures). Existing saved templates are not altered (explained in Help).
- Saved quotes, frozen `matterOpeningSnapshot`, and already-generated Client Care PDFs keep the exact figures they were created with.

---

### Part B — Phase Plan and Budget (`S2-08`, `S2-D6`)

#### 2.8 Configuration templates & on-demand creation (Decision 4)

`workTypes.defaults.phasePlanTemplate` and `workTypes.items[].phasePlanTemplate` live in `tenant-config.schema.json` and `WorkTypesConfigSchema` (overrides in `tenant_module_configs` `'work_types'`, edited by `admin:access` + MFA). Each template holds `templateVersion` (`>= 1`), `autoCreateOnOpen` (default `false`), and ordered phases (`phaseKey`, `name`, `linkedStageId`, `defaultBudgetShareBps`). Missing custom templates derive from `matter_stage_group` (`src/domain/matterStages.ts`). Template updates increment `templateVersion` and never alter existing matters.

#### 2.9 Tables (`0039_matter_phase_plans_and_budgets_expand`)

1. **`public.matter_phases`** (sequence `'PH'`, ID `PH-000001`): `tenant_id`, `id`, `matter_id` (FK `ON DELETE RESTRICT`), `phase_key`, `name`, `sort_order`, `linked_stage_id`, `planned_start_date`, `planned_end_date`, `budget_ex_vat_pence`, `notes`, `template_version_applied`, `created_by_id`, `updated_by_id`, `created_at`, `updated_at`, `row_version`. Unique on `(tenant_id, matter_id, phase_key)`. No `owner_id` column.
2. **`public.pms_activity_phase_mappings`**: `tenant_id`, `id`, `work_type_id`, `activity_normalized`, `activity_display`, `phase_key`, `created_by_id`, `updated_by_id`, `updated_at`. Unique on `(tenant_id, COALESCE(work_type_id, ''), activity_normalized)`.
3. **Functional index on `public.pms_time_entries`**: `(tenant_id, matter_code, lower(btrim(regexp_replace(COALESCE(payload_json->>'activity', ''), '\s+', ' ', 'g'))))`.

#### 2.10 Soft reconciliation, actuals & legacy pound values (`R1165`)

- Phase budgets reconcile softly against the `'active'` `S2-07` budget (variance banner, no hard save block; never silently rescaled).
- Actual fee spend per phase is aggregated strictly in PostgreSQL `GROUP BY` (`LEFT JOIN LATERAL`, work-type mapping over firm-wide). **Legacy pound-only rows (`R1165`):** reads `billed_value_pence` when present, otherwise converts `payload_json->>'billed_value'` (and `write_off_value`) using the same decimal-pound-to-pence conversion as `pmsRepository.ts:159, 103, 2491`. If any row has an unreadable money value, it is **never** silently treated as `0` — the query returns `isIncomplete: true` and the UI displays an incomplete-total warning.
- Unmapped or unrecognised activity falls into a mandatory **`Unallocated`** row so `SUM(phases) + Unallocated === matter total time actuals`. Billing adjustments and disbursements appear on separate summary lines.
- `linked_stage_id` references existing `matter_stage` IDs; planning dates carry no reminders or verification. Phase names, stages, and dates follow matter access; budgets, actuals, hours, and variance are Group 2 (`finance:view_matter`).

---

## 3. Both Hosting Models (Rule 6)

Identical in `single_tenant` and `multi_tenant` modes. Tables, triggers, sequences, non-live reset function, and functional index live inside the tenant database under `SET LOCAL ROLE`. Zero new env vars or Azure resources.

---

## 4. Migration and Rollback (Rule 8)

- **`0038_matter_estimate_revisions_expand` (`S2-07`):** Additive table, trigger, sequence `'EST'`, nullable `matters.fee_estimate_pence` / `agreed_fee_cap_pence`, and non-live `public.reset_non_live_estimate_revisions(TEXT)`. Backfills `v1` for existing non-draft matters (leaving unknown basis/VAT `NULL`). `downSql` drops function, trigger, table, sequence row, and two columns (`matters` JSON mirrors stay intact).
- **`0039_matter_phase_plans_and_budgets_expand` (`S2-08`):** Additive tables, sequence `'PH'`, and functional index. `downSql` drops index, both tables, and sequence row.
- **Demo reset order (`storePostgresImport.ts`):** Clears `matter_phases`, `pms_activity_phase_mappings`, and calls `reset_non_live_estimate_revisions(tenantId)` before clearing `matters`.

---

## 5. Alternatives Considered

- **Block legal secretaries from seeing fee terms:** Rejected (`R1153`, Decision 2); they already create matters, quotes, and client care letters.
- **Use a session variable (`app.allow_tenant_reset`) to bypass immutability:** Rejected (`R1162`); matches `0008`'s non-live-only `SECURITY DEFINER` function.
- **Coerce missing `billed_value_pence` to `0`:** Rejected (`R1165`); hides real spend on legacy pound-only rows.

---

## 6. Consequences

- Zero new user or job permissions in `PERMISSION_REGISTRY`.
- `@platform/core-api` bumps additively: `2.12.0 → 2.13.0` (`S2-07`) and `2.13.0 → 2.14.0` (`S2-08`).
- Existing ADRs `0034`, `0041`, `0044`, and `0046` require no amendment.
