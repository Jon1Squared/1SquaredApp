# S2-07: Estimate history (`7`, `14`)

| | |
|---|---|
| Backlog | `7` (*Matter planning and budget*, part 2 of 3; stays **Partly built** until `S2-08`) and `14` (*Costs updates*, part 1 of 2; stays **Partly built** until `S2-10`) |
| Decision | Accepted [ADR 0047](../../decisions/0047-estimate-history-and-phase-budgets.md); locked Stage 2 decision `S2-D5` |
| Stage plan | WP3, **third** slice built (after `S2-09a` and `S2-09b`, before `S2-08` and `S2-10`; [stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-07-estimate-history`, from `develop` (after `S2-02`, `S2-09a`, and `S2-09b`) |
| Change class | Core domain, core repository, migration `0038`, additive `@platform/core-api` bump, extracted host service, single-point redaction, UI, Help |
| Layer | `core/src/api/`, `core/src/config-engine/`, `core/schemas/`, `core/src/domain/costs/`, `core/src/domain/document-generation/`, `core/src/tenancy/`, `src/server/estimateRevisionServices.ts`, `src/server/authorize.ts`, `src/server/pageLoaders.ts`, `src/server/storePostgresImport.ts`, `src/components/`, `src/docs/articles/` |
| Size | **M–L** (3–5 days; includes `R1153`, `R1154`, `R1160`–`R1163`) |
| Depends on | `S2-02` (complete), `S2-09a`, and `S2-09b` (migration `0038` follows `0037`) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (at `0e062f9`)

- **Dual pound-denominated estimate fields:** `public.matters` (`core/src/tenancy/migrations/index.ts:956-1002`) has no estimate or cap columns. `Matter.feeEstimateGbp` and `agreedFeeCapGbp` live in `costs_json` and `opening_record_json` (`core/src/tenancy/matterRepository.ts:957-962, 1016-1017`), while `fieldValues.matterCosts.totalEstimateGbp` and `agreedCapGbp` live in `fields_json` (`:1084`). `saveMatterRecord` (`src/server/services.ts:7592-7593, 7825`) does not force equality. `documentGeneration.ts:909-915` prefers `matterCosts.totalEstimateGbp`; `resolveMatterSignOffEstimateGbp` (`services.ts:4364-4370`) prefers `matter.feeEstimateGbp`; `MatterProfileClient.tsx:923, 943-949` ignores `matterCosts.totalEstimateGbp`. **All 16 committed demo matters in `data/seed-not-a-law-firm.json` carry a figure with no `matterCosts` / `workBasis`.**
- **PMS prioritised over 1Squared (`S2-D5` conflict):** `MatterProfileClient.tsx:942-950` takes `pmsFin.fee_estimate`, then `agreedFeeCapGbp`, then `feeEstimateGbp` (without a link at `:923`, cap before estimate). `MatterFinanceTab.tsx:287` displays only `pmsFin.fee_estimate`. `computeDerivedMatterFinancials` (`core/src/tenancy/pmsRepository.ts:1001-1004`) measures `estimate_used_pct` solely against `pmsFin.fee_estimate`, ignoring `accepted_by_client` (`:890-904`). `pms_links` enforces 1-to-1 linking (`migrations/index.ts:1611-1615`). Three alert fallbacks exist: `75%`, `80%`, and `85%`.
- **Write routes and sign-off:** `saveMatterAction` / `saveMatterRecord` (`src/app/actions.ts:427-473`, `services.ts:6081`, incl. quote conversion and AI extraction pre-fill), `createRecordFromPms` (`services.ts:17910-17927`), and `signOffMatterCostsRecord` (`services.ts:10233-10840`). `saveMatterRecord` (`:7889-7896`) clears `partnerCostSignOff` when `estimatedFeeGbp` changes. `reconcilePmsInboundMatterCommercials` (`src/domain/pms.ts:514`) has zero production callers. `nalf-matter-costs-governance` reads only `input.estimatedFeeGbp`.
- **Existing single-point browser redaction (`R1160`):** `redactMatterCddInBrowserPayload` wraps every server action (`src/server/authorize.ts:403, 451`) and every page loader via `withPageShell` (`src/server/pageLoaders.ts:1100`). Note: the matter detail loader is **`loadMatterDetailPageData`** (`pageLoaders.ts:2865`), not `loadMatterProfilePageData`. At least ten loaders (matters list/detail/form, person, person form, organisation, enquiry list/detail, quote, task, key date) return `Matter` objects.
- **Document generation (`R1163`):** All `financial.*` fields in `core/src/domain/document-generation/fieldCatalogue.ts:470-575` currently require `finance:view`. Every built-in role with `finance:view` also holds `finance:view_matter`.
- **Demo import & non-live reset (`R1162`):** Demo/test data are loaded by `matterRepo.importMatters` (`src/server/storePostgresImport.ts:488`) *after* migrations run. `0008` defines `public.reset_non_live_audit_log(TEXT)` (`migrations/index.ts:712-731`) in non-live databases only; `app.allow_tenant_reset` does not exist.
- **Limits:** `services.ts` line cap `40977` and `EXACT_TOTAL_INCLUDE_RESTRICTED = 203` stay unchanged. New logic goes in `src/server/estimateRevisionServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`).

### 2. Design — smallest change that works

#### A. Schema, nullable legacy fields & `v1` backfill (`R1154`, `R1162`)

- **Table `public.matter_estimate_revisions`** (sequence `'EST'`, ID `EST-000001`, Accepted ADR 0047 §2.1):
  - `fee_estimate_ex_vat_pence`, `agreed_cap_ex_vat_pence`, `work_basis`, `disbursements_ex_vat_pence`, `vat_rate_bps`, `fee_vat_pence`, `disbursements_vat_pence`, and `total_inc_vat_pence` are all **nullable** so unknown values are never invented as `0`, default basis, or default VAT.
  - Presence check: `CHECK (fee_estimate_ex_vat_pence IS NOT NULL OR agreed_cap_ex_vat_pence IS NOT NULL)`.
  - `status`: `'active' | 'pending_approval' | 'pending_client_agreement' | 'superseded' | 'withdrawn' | 'rejected'`.
  - `source_kind`: `'initial' | 'revision' | 'migrated' | 'reconciled_from_matter'`.
  - Partial unique indexes: at most one `'active'`, one `'pending_approval'`, and one `'pending_client_agreement'` per `(tenant_id, matter_id)`.
- **Two sources of backfill (`R1154`, `R1162`):**
  1. **Migration `0038`:** inserts `v1` (`source_kind = 'migrated'`, `status = 'active'`) for existing non-draft matters with an estimate or cap (`matterCosts.totalEstimateGbp` first, else `feeEstimateGbp`; mismatches stored in `migration_note`). Matters with neither get zero revisions. `recorded_by_id` is `NULL` when unknown.
  2. **`importMatters` (`storePostgresImport.ts:488`):** creates the exact same `v1` for imported non-draft demo/test matters (covering all 16 seed matters with `work_basis = NULL`).
  - **Carried partner sign-off (`R1154`):** if a migrated matter has `partnerCostSignOffCompleted === true` and `signedOffEstimateGbp` matches `v1`, copy `approval_status = 'approved'`, `approved_by_id`, `approved_at`, and `approval_note` onto `v1`.
- **Rolling-deploy / post-rollback drift (`R1162`, `R1180`):** If an older build updates `matters` JSON directly, the next **save** compares JSON figures against the `'active'` revision and records a `source_kind = 'reconciled_from_matter'` revision preserving the JSON figure. A page load **never** writes — it displays the current figure with a notice that it is not yet in the history.
- **Comparable ex-VAT basis & missing/zero budgets (`R1154`):** Authoritative budget = `agreed_cap_ex_vat_pence` when `work_basis === 'capped'` (or estimate is `NULL`), else `fee_estimate_ex_vat_pence`. Actual fee spend = `fees_billed_pence + unbilled_wip_pence` (ex-VAT, fixing `MatterProfileClient.tsx:951-965`). When budget is `NULL` or `<= 0`, `"estimate used"` returns `null` and renders `"—"` (never `Infinity`, `NaN`, or `0%`).

#### B. Drafts, reason, single approval & client agreement (`R1154`, `R1161`, Decision 3)

- **`Draft` matters:** Hold working figures on `public.matters` only (`0` revisions). Leaving `Draft` creates immutable `v1` (`source_kind = 'initial'`).
- **No-op saves & metadata completion (`R1154`):** Saving unchanged monetary fields creates zero revisions. Filling in a missing `work_basis` or `vat_rate_bps` on a `'migrated'` `v1` without changing price updates metadata cleanly without demanding a price-change reason.
- **Reason requirement:** Price-changing revisions `v2+` require `reason_category` and a trimmed `reason` (`>= 5` chars).
- **Single partner approval (`R1161`):** When `enableMatterCostsGovernance` is on and the figure meets or exceeds `matterCosts.partnerSignOffThresholdGbp`:
  - **Actor holds `matter:costs:sign_off`:** saves immediately with `approval_status = 'approved'`, `approved_by_id = actor`, `approved_at = NOW()`, and updates `partnerCostSignOff` in-TX (never asked twice).
  - **Actor lacks `matter:costs:sign_off`:** inserts as `status = 'pending_approval'` without displacing `'active'`. Any earlier `'pending_approval'` row is marked **`status = 'withdrawn'`** first (avoiding raw unique-index errors). If other matter fields save alongside the pending estimate, the UI returns a clear banner stating the estimate is awaiting partner approval.
  - **Approving/rejecting:** Approving promotes the revision and updates `partnerCostSignOff` atomically in the same transaction; rejecting leaves `'active'` unchanged.
- **Client agreement rule (Decision 3, `R1161`):**
  - A new **estimate** (once approved if required) becomes `'active'` immediately with an `"Awaiting client confirmation"` badge until client acceptance/decline is recorded.
  - A higher **agreed cap** or higher **fixed fee** (once approved if required) waits as `status = 'pending_client_agreement'` until client agreement is recorded (`client_acceptance_status = 'accepted'`). Until then, spend continues measuring against the previous `'active'` figure.

#### C. Immutability, non-live reset & concurrency (`R1162`, `R1181`)

- Trigger `trg_matter_estimate_revisions_immutable` rejects deletes and blocks edits to historical/financial columns, locking `'superseded'`, `'withdrawn'`, and `'rejected'` rows permanently. Allowed updates (`R1181`): (1) one-time `NULL → value` fill of `work_basis`/`vat_rate_bps` + derived VAT totals on `migrated` `v1`; (2) `pending_approval → active | pending_client_agreement | withdrawn | rejected`; (3) `pending_client_agreement → active | withdrawn | rejected`; (4) `active → superseded` or client-acceptance metadata. Submitting a new change while a row sits in `pending_client_agreement` marks that waiting row `'withdrawn'` before inserting the new revision.
- **Non-live reset (`R1162`):** `0038` adds `SECURITY DEFINER` `public.reset_non_live_estimate_revisions(TEXT)` in non-live databases only (raising `42501` in `_live`, mirroring `0008`). `storePostgresImport.ts` calls it before clearing `matters`. No `app.allow_tenant_reset` variable.
- **Concurrency:** Every writer locks `matters FOR UPDATE`, validates `expectedRowVersion === matters.row_version` (`MATTER_CONCURRENCY_CONFLICT`), computes `MAX(version_number) + 1`, and increments `matters.row_version`.
- `reconcilePmsInboundMatterCommercials` (`src/domain/pms.ts:514`) treats `feeEstimateGbp` and `agreedFeeCapGbp` strictly as `onesquared_master`.

#### D. Fee terms vs financial performance (`R1153`, `R1160`, `R1163`, Decision 2)

| Group | Fields | Permission | Built-in Roles |
|---|---|---|---|
| **Group 1: Fee terms** | `feeEstimateGbp`/`Pence`, `agreedFeeCapGbp`/`Pence`, `workBasis`, disbursements estimate, `vatRatePercent`, `totalIncVatGbp`, `retainerMoniesOnAccount*`/POA, `matter_estimate_revisions` history & reason, `partnerCostSignOff*`, `matterOpeningSnapshot.billingAndFinancials` & PDF, Client Care letters, quotes, quote conversion, AI extraction | Matter access + `matter:create` / `matter:edit` (or `finance:view_matter`) | `admin`, `managing_partner`, `partner`, `risk_compliance`, `fee_earner`, `supervisor`, `legal_secretary`, `enquiries_coordinator`, `finance` *(view)* — **not** `intake` |
| **Group 2: Financial performance** | Unbilled WIP, billed totals, write-offs, `%` used, balances, aged debt, PMS figures & comparison warning, phase budgets/actuals/variance, costs updates | Matter access + `finance:view_matter` | `admin`, `managing_partner`, `partner`, `risk_compliance`, `finance`, `fee_earner`, `supervisor` — **not** `legal_secretary`, `enquiries_coordinator`, `intake` |

- **New matters, quote conversion & AI extraction (`R1153`):** Legal secretaries and enquiries coordinators can enter and edit fee terms normally, so quote conversion never loses an estimate.
- **Single-point redaction (`R1160`, `R1182`):** Extend the single browser boundary alongside `redactMatterCddInBrowserPayload` (`src/server/authorize.ts:403, 451` and `src/server/pageLoaders.ts:1100`) as a separate check across every loader and server action: strip Group 2 whenever `!finance:view_matter`, AND strip Group 1 fee terms whenever the actor holds none of `matter:create`, `matter:edit`, or `finance:view_matter` (such as `intake`).
- **Audit entries:** Fee-term audit entries stay visible to Group 1 roles (never embedding WIP, billed, or `%` used figures).
- **Document generation (`R1163`, `R1182`):** In `fieldCatalogue.ts:470-575`, move **only** `financial.feeEstimate`, `financial.agreedFeeCap`, and `financial.retainerAmount` to `document:generate`, **and update `generationService.ts`** so its template check allows those three fields without `finance:view`. Every other `financial.*` field stays on `finance:view` in both files.
- **Saved quotes, opening snapshot & Client Care PDFs:** Keep the exact figures they were created with.

#### E. Surface-by-surface updates & PMS comparison

- `MatterProfileClient.tsx:922-976`, `MatterFinanceTab.tsx:287-405`, `MattersListClient.tsx:542-569`, `ClientFinanceSection.tsx:438-441`, `HomeClient.tsx:2226-2332, 3829, 4872-4918`, `homeQueryServices.ts:938, 1012-1015`, `attention.ts:191-212`: use `'active'` 1Squared ex-VAT figure primary (Group 2 only); `documentGeneration.ts:909-915` and `services.ts:4364-4370` read synced pence columns. Unified `[75, 90, 100]` prompt thresholds land in `S2-10`.
- `estimateComparison.ts` compares in exact integer pence against the latest **accepted** PMS estimate (`accepted_by_client = 'Yes'`, fallback `pms_matters.fee_estimate_pence`); surfaces `'Pending'`/`'No'` rows as an amber notice, `'no_pms_link'`, and `pms_extract_metadata.as_at_date` staleness warning (`matterCosts.pmsStaleWarningDays`, default `7`).
- **Handover impact:** Zero edits to `matterHandoverServices.ts` or `leaverHandoverServices.ts`; lock order unchanged.

### 3. Migration, rollback, hosting models, API, Help & backlog

- **Migration `0038_matter_estimate_revisions_expand`:** Additive table, trigger, sequence `'EST'`, nullable `matters.fee_estimate_pence` / `agreed_fee_cap_pence`, and non-live `public.reset_non_live_estimate_revisions(TEXT)`. `downSql` drops function, trigger, table, sequence row, and two columns.
- **Hosting models:** Identical in `single_tenant` and `multi_tenant`; zero Bicep or env var changes.
- **API & config schema:** `@platform/core-api` `2.12.0 → 2.13.0`; optional `matterCosts.pmsStaleWarningDays` (default `7`, min `1`, max `365`). Updates `actionPermissionGuard.test.ts:716-717` counts.
- **Help:** Update `finance-data-and-permissions.ts` and `matter-opening-and-risk.ts` (fee terms vs financial performance, revision history, approval, client-agreement hold on higher caps/fixed fees, PMS comparison).
- **Backlog (`feature-list.md` rows `7` & `14`, both stay `Partly built`):** Record `S2-07` immutable pence estimate history, nullable legacy backfill & `importMatters`, single partner approval, client-agreement rule for higher caps/fixed fees, PMS comparison, and fee-terms vs financial-performance split (`R1153`, `R1160`, `R1163`).

### 4. Tests

- **`src/domain/__tests__/estimateComparison.test.ts`:** pence diff, `'Pending'`/`'No'` PMS rows, missing link, staleness, `NULL`/`0` budget returns `null` (`"—"`).
- **`core/tests/estimate-history-s207.test.ts`** (two-tenant PG16): tampered IDs, forged claims, barriers, staff matters, `R1153` legal secretary creates matter/converts quote/sees fee terms/Opening Snapshot PDF/Client Care while `R1160` strips Group 2 across loaders & actions, `R1163` DocGen test (fee-term fields work with `document:generate`; WIP/billed/balance still require `finance:view`), `R1154` nullable legacy backfill + `importMatters` + metadata completion without reason + carried sign-off, `R1161` self-approval/auto-withdraw/single sign-off/higher cap `pending_client_agreement`, `R1162` rolling-deploy reconciliation & non-live reset function, immutability trigger, `row_version` conflict.
- **`e2e/s2-07-estimate-history.spec.ts`**: revise estimate with reason, verify higher cap waits for client agreement, verify legal secretary can enter fee terms on a new matter and see Opening Snapshot while seeing no WIP or PMS figures.

### 5. Out of scope

- Phase plans (`S2-08`), correspondence (`S2-09a`/`S2-09b`), costs prompts/sending (`S2-10`), multi-PMS links.

### 6. Commits in order

1. Migration `0038` (nullable legacy fields, trigger, non-live reset), `estimateRevisionRepository.ts`, `estimateComparison.ts`, `importMatters` backfill, `@platform/core-api` `2.13.0`, `matterCosts.pmsStaleWarningDays`.
2. `estimateRevisionServices.ts`, `saveMatterRecord` sync & rolling-deploy reconciliation, single approval / withdraw / client-agreement rules, actions.
3. Single-point Group 2 redaction (`authorize.ts`, `pageLoaders.ts`), DocGen `fieldCatalogue.ts` split (`R1163`), UI updates.
4. Tests, E2E, Help, `feature-list.md` rows `7` & `14`, release notes.

### 7. Risks

| Risk | Mitigation |
|---|---|
| Legacy matters fail backfill on `NULL` basis/VAT | Nullable columns + presence check (`R1154`); `importMatters` backfills seed/test data (`R1162`) |
| Second edit hits pending unique index | Auto-mark prior `'pending_approval'` row `'withdrawn'` in-TX (`R1161`) |
| Legal secretary blocked from quoting/creating matters | Group 1 fee terms stay open to `matter:create`/`matter:edit`; Group 2 stripped at single boundary (`R1153`, `R1160`) |
| Older build writes JSON directly mid-deploy | Reconcile drift as `reconciled_from_matter` revision (`R1162`) |

### 8. Owner spot check (after Stage 2 demo update)

As a legal secretary, open a new matter and enter an estimate (and convert a quote), confirming fee terms and the Opening Snapshot PDF work while WIP, billed amounts, `%` used, and PMS figures are hidden. As a fee earner, revise an estimate with a reason and confirm it takes effect with an `"Awaiting client confirmation"` badge, then raise an agreed cap and confirm spend measures against the old cap until client agreement is recorded.
