# S2-07: Estimate history (`7`, `14`)

| | |
|---|---|
| Backlog | `7` (*Matter planning and budget*, part 2 of 3; stays **Partly built** until `S2-08`) and `14` (*Costs updates*, part 1 of 2; stays **Partly built** until `S2-10`) |
| Decision | Proposed [ADR 0047](../../decisions/0047-estimate-history-and-phase-budgets.md); locked Stage 2 decision `S2-D5` |
| Stage plan | WP3, recommended **second** slice built (after `S2-09`, before `S2-08` and `S2-10`; [stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-07-estimate-history`, from `develop` (after `S2-02` and `S2-09`) |
| Change class | Core domain, core repository, migration `0037`, additive `@platform/core-api` bump, extracted host service, UI, Help |
| Layer | `core/src/api/`, `core/src/config-engine/`, `core/schemas/`, `core/src/domain/costs/`, `core/src/tenancy/`, `src/server/estimateRevisionServices.ts`, `src/server/pageLoaders.ts`, `src/domain/`, `src/components/`, `src/docs/articles/` |
| Size | **M** (3–4 days; no split needed) |
| Depends on | `S2-02` (complete) and recommended after `S2-09` (migration `0037` follows `0036`) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (at `0e062f9`)

- **Dual pound-denominated estimate fields:** `public.matters` (`core/src/tenancy/migrations/index.ts:956-1002`) has no dedicated fee estimate or agreed cap columns. `Matter.feeEstimateGbp` and `agreedFeeCapGbp` (`src/domain/types.ts:1032-1035`) are stored in pounds inside both `costs_json` and `opening_record_json` (`core/src/tenancy/matterRepository.ts:957-962, 1016-1017`), while `fieldValues.matterCosts.totalEstimateGbp` and `agreedCapGbp` (`src/domain/types.ts:1864-1896`) live separately in `fields_json` (`matterRepository.ts:1084`). Only `retainer_monies_on_account_pence` has a `BIGINT` pence column (`migrations/index.ts:3931-3932`).
- **Divergent precedence:** `saveMatterRecord` (`src/server/services.ts:7592-7593, 7825`) does not force equality between the two estimates. `documentGeneration.ts:909-915` prefers `matterCosts.totalEstimateGbp`; `resolveMatterSignOffEstimateGbp` (`services.ts:4364-4370`) prefers `matter.feeEstimateGbp`; `MatterProfileClient.tsx:923, 943-949` ignores `matterCosts.totalEstimateGbp`.
- **PMS prioritised over 1Squared (`S2-D5` conflict):** With a PMS link, `MatterProfileClient.tsx:942-950` uses `pmsFin.fee_estimate`, then `agreedFeeCapGbp`, then `feeEstimateGbp` (without a link at line `923`, it prefers cap before estimate). `MatterFinanceTab.tsx:287` displays only `pmsFin.fee_estimate`. `computeDerivedMatterFinancials` (`core/src/tenancy/pmsRepository.ts:1001-1004`) computes `estimate_used_pct` solely against `pmsFin.fee_estimate`, feeding `attention.ts:191-212`, `MattersListClient.tsx:558-560`, `ClientFinanceSection.tsx:438-441`, `HomeClient.tsx:2226-2229, 3829, 4872-4874`, and `homeQueryServices.ts:938, 1012-1015`.
- **Unaccepted PMS estimates and inconsistent thresholds:** `pmsRepository.ts:890-904` picks the latest `pms_fee_estimates` row by `date_given DESC, estimate_id DESC` ignoring `accepted_by_client` (`'Yes' | 'No' | 'Pending'`). `pms_links` enforces strict 1-to-1 linking via two unique indexes (`migrations/index.ts:1611-1615`). Three alert fallbacks exist: `75%` (`pmsRepository.ts:1020, 2338`, `src/pms/importPms.ts:319`, `HomeClient.tsx:2228, 4915`), `80%` (`attention.ts:193`, `MatterFinanceTab.tsx:289`), and `85%` (`HomeClient.tsx:3849`, `homeQueryServices.ts:1013`).
- **Write routes and sign-off:** Estimates are written via `saveMatterAction` / `saveMatterRecord` (`src/app/actions.ts:427-473`, `services.ts:6081`, including quote conversion UI pre-fill and `POST /api/matters/extract` JSON pre-fill), `createRecordFromPms` (`services.ts:17910-17927`, leaves estimate unset), and `signOffMatterCostsRecord` (`services.ts:10233-10840`, freezes `matterCosts` and writes `partnerCostSignOff`). `saveMatterRecord` (`services.ts:7889-7896`) clears `partnerCostSignOff` when `estimatedFeeGbp` changes. `reconcilePmsInboundMatterCommercials` (`src/domain/pms.ts:514`, interface at `:496`) has zero production callers. The extension `nalf-matter-costs-governance` (`src/index.ts:1-67`) reads only `input.estimatedFeeGbp` passed by the host.
- **Unredacted finance fields (Finding 6):** `loadMattersListPageData`, `loadMatterProfilePageData`, and `loadMatterFormPageData` (`src/server/pageLoaders.ts:2771-2790, 3195-3299, 3742-3766`) send unredacted `feeEstimateGbp`, `agreedFeeCapGbp`, `fieldValues.matterCosts`, and `matterOpeningSnapshot.billingAndFinancials` to the browser. `MattersListClient.tsx:535` hides its column when `!canViewFinance`, but `HomeClient.tsx:2328-2329`, `MatterProfileClient.tsx:5965-6068, 2097` (audit entries containing `£` amounts from `services.ts:10783`), and `MatterFormClient.tsx` (zero `canViewFinance` checks) render or allow editing financial fields without `finance:view_matter`. `generationService.ts:143-148` gates financial document fields on `finance:view`, not `finance:view_matter`.
- **Line and guard limits:** `src/server/services.ts` is at `40,392` lines (`MAX_SERVICES_TS_LINE_COUNT = 40977` in `serviceModuleBoundaries.test.ts:52`). `EXACT_TOTAL_INCLUDE_RESTRICTED = 203` (`includeRestrictedGuard.test.ts:46`). Neither cap may be raised. All new logic lives in `src/server/estimateRevisionServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`).

### 2. Design — smallest change that works

#### A. Authoritative estimate figure, existing matters and comparable basis

- **One master table:** `public.matter_estimate_revisions` (sequence `'EST'`, ID `EST-000001`), defined in Proposed ADR 0047 §2.1, stores every immutable revision in `BIGINT` integer pence. Two new nullable columns on `public.matters` (`fee_estimate_pence`, `agreed_fee_cap_pence`) and the legacy JSON fields (`costs_json`, `opening_record_json`, `fields_json.matterCosts`) are kept strictly synchronised inside every write transaction from the active revision via `core/src/domain/money/index.ts`.
- **Backfilling version 1 on deployment:** Migration `0037` inserts `version_number = 1` (`source_kind = 'migrated'`, `status = 'active'`) for every existing non-draft matter that has at least one estimate or cap figure. Precedence: `fieldValues.matterCosts.totalEstimateGbp` if set and non-null, else `feeEstimateGbp`. If both exist and differ in pence, `migration_note` records the secondary figure verbatim so nothing is silently lost. Matters with neither figure receive zero revisions until an estimate is entered. `recorded_at` uses `COALESCE(matterCosts.capturedAt, matters.updated_at, matters.created_at)`; `recorded_by_id` is `NULL` (shown as `"Recorded before estimate history"`), never inventing an author.
- **Comparable ex-VAT basis:** Authoritative budget is `agreed_cap_ex_vat_pence` when `work_basis === 'capped'` and set; otherwise `fee_estimate_ex_vat_pence` (legal fees ex-VAT). Agreed cap is stored on every revision alongside the estimate so cap changes are versioned identically. Actual fee spend is `fees_billed_pence + unbilled_wip_pence` (legal fees ex-VAT), fixing `MatterProfileClient.tsx:951-965` which mixed inc-VAT `outstanding_debt` into spend. Disbursements (ex-VAT + `disbursements_snapshot_json`) and VAT (`vat_rate_bps`, `fee_vat_pence`, `disbursements_vat_pence`, `total_inc_vat_pence`) are stored and displayed separately.

#### B. Triggers, drafts, reason, approval and client acceptance

- **What creates a version:** `Draft` matters hold working figures on `public.matters` only (`0` revisions). Leaving `Draft` (`Prospective`, `Referred`, or `Active`) creates immutable `v1` (`source_kind = 'initial'`). Saving a matter without changing `fee_estimate_ex_vat_pence`, `agreed_cap_ex_vat_pence`, `disbursements_ex_vat_pence`, `vat_rate_bps`, or `work_basis` never creates a revision. Changing any of those on a non-draft matter creates `v2+` (`source_kind = 'revision'`).
- **Reason and approval:** `v2+` requires `reason_category` (`'scope_change' | 'complexity' | 'client_instruction' | 'error_correction' | 'other'`) and a trimmed `reason` of at least 5 characters. When `enableMatterCostsGovernance` is on, the fee estimate meets or exceeds `matterCosts.partnerSignOffThresholdGbp`, and the actor lacks `matter:costs:sign_off`, the revision saves as `status = 'pending_approval'` (`approval_status = 'pending'`) without displacing the `'active'` revision. A `matter:costs:sign_off` holder approves (atomically promoting the revision and superseding the previous `'active'`) or rejects it (leaving `'active'` untouched).
- **Client acceptance:** An `'active'` revision takes effect internally immediately and shows `"Awaiting client confirmation"` until client acceptance or decline is recorded on the revision (`client_acceptance_status`, `client_communicated_at`, `client_responded_at`, `client_response_note`).

#### C. Immutability, concurrency and `reconcilePmsInboundMatterCommercials`

- **Database immutability trigger:** `trg_matter_estimate_revisions_immutable` (`BEFORE UPDATE OR DELETE`) rejects all deletes (except when `app.allow_tenant_reset = 'on'` in `storePostgresImport.ts`), blocks edits to monetary, author, timestamp, version, and reason columns, locks `'superseded'` and `'rejected'` rows permanently, and permits only controlled status/approval/client-acceptance transitions.
- **Optimistic concurrency:** Every writer (`saveMatterRecord`, `reviseMatterEstimateAction`, `decideEstimateRevisionApprovalAction`, `recordEstimateClientResponseAction`, `signOffMatterCostsRecord`) follows the existing `row_version` pattern (`src/server/services.ts:8041-8069`, `core/src/tenancy/matterRepository.ts:1632-1770`): lock `public.matters FOR UPDATE`, verify `expectedRowVersion === matters.row_version` (returning `MATTER_CONCURRENCY_CONFLICT` on stale tabs), allocate `MAX(version_number) + 1`, write the revision, and increment `matters.row_version`.
- **`reconcilePmsInboundMatterCommercials` (`src/domain/pms.ts:514`):** Update to enforce `feeEstimateGbp` and `agreedFeeCapGbp` strictly as `onesquared_master` (`S2-D5`).

#### D. Surface-by-surface estimate and `"estimate used"` table

| Surface (`file:line`) | Behaviour after `S2-07` | Deferred to `S2-10` |
|---|---|---|
| `MatterProfileClient.tsx:922-976` | Active 1Squared ex-VAT estimate/cap over `fees_billed + unbilled_wip`; shows PMS comparison badge | — |
| `MatterFinanceTab.tsx:287-405` | 1Squared estimate primary with full revision history & PMS comparison card | Threshold prompt history & draft button |
| `MattersListClient.tsx:542-569` | `est. used %` measured against 1Squared estimate when set; hides column if `!canViewFinance` | — |
| `ClientFinanceSection.tsx:438-441` | `used %` measured against 1Squared estimate (PMS fallback only if 1Squared unset) | — |
| `HomeClient.tsx:2226-2332` | Uses 1Squared estimate; gates fallback branch (`:2328`) on `canViewFinance` | — |
| `HomeClient.tsx:3829, 4872-4918` | Uses 1Squared estimate where set | Unified `[75, 90, 100]` prompt thresholds |
| `homeQueryServices.ts:938, 1012-1015` | Deduplicates using 1Squared estimate where set | Unified threshold config |
| `attention.ts:191-212` | Compares spend vs 1Squared estimate (PMS fallback clearly labelled) | Full prompt/task engine (`S2-D11`) |
| `documentGeneration.ts:909-915` | Reads synced `fee_estimate_pence` / `agreed_fee_cap_pence`; gates on `finance:view_matter` | — |
| `services.ts:4364-4370` | Reads synced `fee_estimate_pence` / `agreed_fee_cap_pence` | — |
| `pmsRepository.ts:890-1045` | Keeps raw PMS `fee_estimate` as accepted-only baseline + exposes pending flag; `estimate_used_pct` remains PMS-only inside PMS repo | — |

#### E. PMS comparison (`core/src/domain/costs/estimateComparison.ts`)

- Compares active 1Squared ex-VAT estimate (or agreed cap for capped matters) in exact integer pence against the latest **accepted** PMS estimate (`accepted_by_client = 'Yes'`, fallback `pms_matters.fee_estimate_pence`).
- Any `deltaPence !== 0` raises a `"Differs from PMS"` warning showing exact pounds and pence (zero silent rounding tolerance).
- Unaccepted (`'Pending'` or `'No'`) rows in `pms_fee_estimates` do not replace the accepted baseline; they trigger an amber `"Unaccepted PMS revision"` notice.
- No PMS link returns `'no_pms_link'`. `pms_links` prevents multiple PMS matters per 1Squared matter (`migrations/index.ts:1611-1615`). Displays `pms_extract_metadata.as_at_date` with a stale warning when older than `matterCosts.pmsStaleWarningDays` (default `7`) or older than the active 1Squared revision.

#### F. Permissions, Finding 6 redaction, barriers and preserved records

- **Zero new permissions:** Reuses `matter:edit`, `finance:view_matter`, and `matter:costs:sign_off`.
- **Finding 6 server redaction:** `redactMatterFinancialsForViewer` runs in `loadMattersListPageData`, `loadMatterProfilePageData`, `loadMatterFormPageData`, and `loadHomePageData` whenever `!canViewMatterFinance`: strips `feeEstimateGbp`, `agreedFeeCapGbp`, `feeEstimatePence`, `agreedFeeCapPence`, `retainerMoniesOnAccount*`, `fieldValues.matterCosts`, `fieldValues.partnerCostSignOff*`, and `fieldValues.matterOpeningSnapshot.billingAndFinancials`. `MatterFormClient.tsx` hides/locks Step 2 financial inputs for non-finance editors, and `saveMatterRecord` preserves existing server financial fields untouched on save. Opening Snapshot PDF download and `audit` summaries strip financial amounts (new audit entries store zero `£` figures; `services.ts:10783` stops embedding literal `£`). `generationService.ts:143-148` checks `finance:view_matter` for matter estimate/cap fields. Global search does not index estimates (`searchRepository.ts:239-247`).
- **Barriers and staff matters:** Every read/write enforces `listBarrierContextForTargets` and `canPersonAccessMatter` (returning uniform `404 NOT_FOUND` on denied or tampered IDs).
- **Historical records untouched:** Saved quotes (`public.quotes`), frozen `matterOpeningSnapshot`, and already-generated Client Care PDFs (`public.documents`) retain the figures they were created with.
- **Handover impact:** Zero edits to `src/server/matterHandoverServices.ts` or `src/server/leaverHandoverServices.ts`; lock order unchanged.

### 3. Migration, rollback, hosting models, API, Help & backlog

- **Migration `0037_matter_estimate_revisions_expand`:** Adds `public.matter_estimate_revisions`, trigger `trg_matter_estimate_revisions_immutable`, sequence `'EST'`, and nullable `matters.fee_estimate_pence` / `agreed_fee_cap_pence`. Backfills `v1` for existing non-draft matters as above. `downSql` drops trigger, table, sequence row, and two columns (`matters` JSON mirrors stay intact).
- **Hosting models:** Identical in `single_tenant` and `multi_tenant`; zero Bicep or env var changes.
- **API & config schema:** `@platform/core-api` bumps additively `2.12.0 → 2.13.0` (revision types and audit action). Adds optional `matterCosts.pmsStaleWarningDays` (default `7`, min `1`, max `365`) to `core/schemas/tenant-config.schema.json` and `core/src/config-engine/index.ts`, read in runtime code (`tenant-config-usage.test.ts:518` green). Updates `actionPermissionGuard.test.ts:716-717` counts for new revision actions (`reviseMatterEstimateAction`, `decideEstimateRevisionApprovalAction`, `recordEstimateClientResponseAction`).
- **Help:** Update `src/docs/articles/finance-data-and-permissions.ts` and `src/docs/articles/matter-opening-and-risk.ts` (1Squared master estimate, version history, approval, PMS comparison, non-finance redaction).
- **Backlog (`docs/roadmap/feature-list.md`):**
  - Row `7` (stays **Partly built**): append *"Immutable versioned estimate history in integer pence with reason, approval, client acceptance tracking, PMS comparison, and server-side finance redaction (`S2-07`, ADR 0047)."* What's missing: *"Phase or task plan and budget by phase (`S2-08`)."*
  - Row `14` (stays **Partly built**): append *"Versioned 1Squared estimate history in integer pence with master-estimate comparison against accepted PMS estimates and non-finance redaction (`S2-07`, `S2-D5`)."* What's missing: *"Threshold prompts, draft review, sending, and permanent record of costs updates (`S2-10`, `S2-D11`)."*

### 4. Tests

- **`src/domain/__tests__/estimateComparison.test.ts`** (unit): exact pence comparison, unaccepted `'Pending'`/`'No'` PMS rows, missing link, staleness warning, capped vs hourly/fixed basis, ex-VAT spend math.
- **`core/tests/estimate-history-s207.test.ts`** (two-tenant PG16): tampered IDs, forged tenant claims, active matter and client barriers, staff matters, Finding 6 redaction for `legal_secretary` across loaders/form-save preservation/Opening Snapshot PDF/DocGen/audit, migration `v1` backfill (matching, differing, neither, missing author), no-op save skips revision, draft holds zero revisions, mandatory reason on `v2+`, approval gating and promote/reject, DB immutability trigger blocking edits/deletes, concurrent `row_version` conflict, quotes/Client Care PDF preservation.
- **`e2e/s2-07-estimate-history.spec.ts`**: create estimate revision with reason, verify `v1` preserved, PMS comparison warning displayed, partner approves above-threshold revision, non-finance user sees zero estimate figures.

### 5. Out of scope

- Phase plans and budgets (`S2-08`), correspondence log (`S2-09`), threshold prompts and sending costs updates (`S2-10`).
- Multi-PMS-matter linking (`pms_links` remains 1-to-1).

### 6. Commits in order

1. Migration `0037`, `estimateRevisionRepository.ts`, DB immutability trigger, `estimateComparison.ts`, `@platform/core-api` `2.13.0`, `matterCosts.pmsStaleWarningDays`.
2. `src/server/estimateRevisionServices.ts`, `saveMatterRecord` sync, `signOffMatterCostsRecord` & `reconcilePmsInboundMatterCommercials`, server actions, `actionPermissionGuard` counts.
3. Finding 6 `redactMatterFinancialsForViewer`, DocGen `finance:view_matter` gate, UI updates across Finance tab, Profile, Matters list, Home, and Matter Form.
4. Tests, E2E, Help articles, `feature-list.md` rows `7` & `14`, and release notes.

### 7. Risks

| Risk | Mitigation |
|---|---|
| Existing matters hold differing `feeEstimateGbp` vs `matterCosts.totalEstimateGbp` | `0037` backfill uses `matterCosts.totalEstimateGbp` first and preserves the other value in `migration_note` |
| Non-finance editors lose financial fields on form save | `saveMatterRecord` preserves stored server financial fields when `!canViewMatterFinance` |
| `services.ts` exceeds line limit | All new logic goes in `estimateRevisionServices.ts` registered in `EXTRACTED_SERVICE_MODULES` |
| Concurrent saves produce duplicate version numbers | `matters FOR UPDATE` + `row_version` check + `UNIQUE (tenant_id, matter_id, version_number)` |

### 8. Owner spot check (after Stage 2 demo update)

Open a linked matter as a fee earner, revise the estimate with a reason, confirm version 1 remains visible beside the PMS figure with a difference warning, test partner approval above the threshold, then sign in as a legal secretary and confirm no estimate figures appear on the matter page, form, Opening Snapshot, or audit log.
