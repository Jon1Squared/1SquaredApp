# S2-07: Estimate history (`7`, `14`)

| | |
|---|---|
| Backlog | `7` (*Matter planning and budget*, part 2 of 3; stays **Partly built** until `S2-08`) and `14` (*Costs updates*, part 1 of 2; stays **Partly built** until `S2-10`) |
| Decision | Accepted [ADR 0047](../../decisions/0047-estimate-history-and-phase-budgets.md); locked Stage 2 decision `S2-D5`; `R1218`–`R1229` approved 2 January 2027 |
| Stage plan | WP3, **third** slice built (after `S2-09a` and `S2-09b`, before `S2-08` and `S2-10`; [stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-07-estimate-history`, from `develop` (after `S2-02`, `S2-09a`, and `S2-09b`) |
| Change class | Core domain, core repository, migration `0038`, additive `@platform/core-api` bump, extracted host service, single-point redaction, UI, Help |
| Layer | `core/src/api/`, `core/src/config-engine/`, `core/schemas/`, `core/src/domain/costs/`, `core/src/domain/document-generation/`, `core/src/tenancy/`, `src/server/estimateRevisionServices.ts`, `src/server/authorize.ts`, `src/server/pageLoaders.ts`, `src/server/storePostgresImport.ts`, `src/components/`, `src/docs/articles/` |
| Size | **M–L** (3–5 days; includes `R1153`, `R1154`, `R1160`–`R1163`, `R1218`–`R1229`) |
| Depends on | `S2-02` (complete), `S2-09a` (complete), and `S2-09b` (complete; migration `0038` follows `0037`) |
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
- **Comparable ex-VAT basis, effective basis & missing/zero budgets (`R1154`, `R1219`, `R1226`):** `work_basis` stays `NULL` on migrated rows when `matterCosts.workBasis` is empty. Authoritative budget uses one shared effective-basis helper (`storedWorkBasis` or derived from stable `billingBasisId` + whether a cap is present, matching `mapBillingBasisLabelToWorkBasis`, never comparing labels): `agreed_cap_ex_vat_pence` when effective basis is `'capped'` (or estimate is `NULL`), else `fee_estimate_ex_vat_pence`. Actual fee spend = `fees_billed_pence + unbilled_wip_pence` (ex-VAT, fixing `MatterProfileClient.tsx:951-965`). When budget is `NULL` or `<= 0`, `"estimate used"` returns `null` and renders `"—"` (never `Infinity`, `NaN`, or `0%`). "Not a draft" means `matter_number` is non-empty and does not start with `DRAFT` across migration, import, and services (`R1226`).
- **Pre-merge S2-09b comment (`R1218`):** Clarifies `src/app/api/correspondence/upload/route.ts` comments: coarse permission and declared `Content-Length` are checked before the form is read, and access to the record is checked before any file is validated or stored.

#### B. Drafts, reason, single approval & client agreement (`R1154`, `R1161`, Decision 3)

- **`Draft` matters:** Hold working figures on `public.matters` only (`0` revisions). Leaving `Draft` creates immutable `v1` (`source_kind = 'initial'`).
- **No-op saves, submitted comparison & metadata completion (`R1154`, `R1222`):** Compare submitted estimate, cap, basis, disbursements, and VAT rate in pence/bps against the active version (or v1 while waiting), ignoring defaults added by `resolveMatterCostsSnapshot` and saves that leave costs out. Identical figures create one version; concurrent saves yield one version and one conflict. Filling in a missing `work_basis` or `vat_rate_bps` on a `'migrated'` `v1` without changing price updates metadata cleanly without demanding a price-change reason. Every fee-changing route (matter form, quote conversion, AI extraction, PMS creation, sign-off, both opening routes) runs through the same function (`createRecordFromPms` sets no estimate so those matters start with no version). Non-cost matter saves (notes, merges, conflict decisions, handovers) preserve active figures without creating versions. If an older app build updated JSON directly, a single resolver reads the matter JSON (with a `"not in the history yet"` notice) and the next change/form save records `reconciled_from_matter` first.
- **Reason requirement:** Price-changing revisions `v2+` require `reason_category` and a trimmed `reason` (`>= 5` chars), returning a typed error and keeping form contents when missing. The reason is free text visible to everyone with fee-term access (never in logs or notifications).
- **Single partner approval on the version (`R1161`, `R1221`):** Decide whether approval is needed via the existing `beforeMatterCostsCalculate` hook (`requiresPartnerSignOff`), treating hook failure as approval needed (run before the transaction, re-check figures inside it, `R1227`).
  - **Actor holds `matter:costs:sign_off`:** saves immediately with `approval_status = 'approved'`, `approved_by_id = actor`, `approved_at = NOW()`, and copies `partnerCostSignOff` to the matter only when active (never asked twice).
  - **Actor lacks `matter:costs:sign_off`:** inserts as `status = 'pending_approval'` without displacing `'active'`. Any earlier `'pending_approval'` row is marked **`status = 'withdrawn'`** first. Sends one `approval_requested` notification to the responsible partner (no amount, no reason, no self-notification).
  - **New matters:** if v1 needs approval, it is saved as `pending_approval` with no active version; the matter keeps the proposed figure so the opening check, opening record, and engagement letter work, and cannot open until signed off.
  - **Open matters:** the matter and every mirrored field (and existing `partnerCostSignOff`) keep the active figure until the waiting version becomes active.
  - **Approving/rejecting:** Requires `matter:costs:sign_off` and `expectedRevisionId` (refusing if changed since loaded). Rejecting requires a reason. Approving promotes the version (handling both `pending_approval` and one-time approval of an unapproved `active` v1) and copies `partnerCostSignOff` only when active. CFA/DBA cap checks run on every save, approval, and activation.
- **Client agreement rule (`R1220`, `R1231`, `R1235`):** See the full table in ADR 0047 §2.4: unopened matters while the engagement letter has not been sent never wait for the client (`R1235`); first versions never wait; new estimates on capped/hourly matters (unchanged cap/basis), lower caps/fixed fees, or first caps/fixed fees no higher than current budget take effect straight away with `"Awaiting client confirmation"` (with controls to record agreement or refusal on active estimates, `R1238`); on fixed-fee matters, raising **either** the estimate **or** the agreed fixed fee waits (`R1231`); higher caps/fixed fees, removing a cap/fixed fee, or switching to a basis without that limit wait as `status = 'pending_client_agreement'`. Effective bases are compared when detecting basis changes (`R1230a`), the locked pre-save `billingBasisId` is used for the current terms (`R1230b`), and `billingBasisId` follows the active version (`R1230c`). Waiting saves keep all prior fee fields; activating a version copies all fee fields including empty ones via one shared helper (`R1232`). Partner sign-off refuses missing or mismatched `expectedRevisionId` whenever an approvable revision exists (`R1233`). All five estimate actions re-read and re-check matter access inside the `FOR UPDATE` lock (`R1234`), merge omitted terms into the hook baseline (`R1239`), carry over disbursement lines and VAT settings (`R1236`), and timestamp client-response audit rows with real server time (`R1240`).

#### C. Immutability, non-live reset & concurrency (`R1162`, `R1181`)

- Trigger `trg_matter_estimate_revisions_immutable` rejects deletes and blocks edits to historical/financial columns, locking `'superseded'`, `'withdrawn'`, and `'rejected'` rows permanently. Allowed updates (`R1181`, `R1221`): (1) one-time `NULL → value` fill of `work_basis`/`vat_rate_bps` + derived VAT totals on `migrated` `v1`; (2) `pending_approval → active | pending_client_agreement | withdrawn | rejected`; (3) `pending_client_agreement → active | withdrawn | rejected`; (4) `active` with no approval (`approval_status = 'not_required' | 'pending'`) approved once (status, person, time, note only); (5) `active → superseded` or client-acceptance metadata. Submitting a new change while a row sits in `pending_client_agreement` marks that waiting row `'withdrawn'` before inserting the new revision.
- **Locking & connections (`R1227`):** Lock `public.matters FOR UPDATE` first, then its revisions (keeping existing lock order for clients, enquiries, quotes, and registers). Zero nested DB connections (allow-list count stays `13`).
- **Non-live reset (`R1162`, `R1226`):** `0038` adds `SECURITY DEFINER` `public.reset_non_live_estimate_revisions(TEXT)` in non-live databases only (raising `42501` in `_live`, mirroring `0008`). `storePostgresImport.ts` calls it before every clear of `matters`. `deleteMatterById` refuses to delete a matter that has versions with a plain error. No `app.allow_tenant_reset` variable.
- **Concurrency:** Every writer locks `matters FOR UPDATE`, validates `expectedRowVersion === matters.row_version` (`MATTER_CONCURRENCY_CONFLICT`), computes `MAX(version_number) + 1`, and increments `matters.row_version`.
- `reconcilePmsInboundMatterCommercials` (`src/domain/pms.ts:514`) treats `feeEstimateGbp` and `agreedFeeCapGbp` strictly as `onesquared_master`.

#### D. Fee terms vs financial performance (`R1153`, `R1160`, `R1163`, Decision 2)

| Group | Fields | Permission | Built-in Roles |
|---|---|---|---|
| **Group 1: Fee terms** | `feeEstimateGbp`/`Pence`, `agreedFeeCapGbp`/`Pence`, `workBasis`, disbursements estimate, `vatRatePercent`, `totalIncVatGbp`, `retainerMoniesOnAccount*`/POA, `matter_estimate_revisions` history & reason, `partnerCostSignOff*`, `matterOpeningSnapshot.billingAndFinancials` & PDF, Client Care letters, quotes, quote conversion, AI extraction | Matter access + `matter:create` / `matter:edit` (or `finance:view_matter`) | `admin`, `managing_partner`, `partner`, `risk_compliance`, `fee_earner`, `supervisor`, `legal_secretary`, `enquiries_coordinator`, `finance` *(view)* — **not** `intake` |
| **Group 2: Financial performance** | Unbilled WIP, billed totals, write-offs, `%` used, balances, aged debt, PMS figures & comparison warning, phase budgets/actuals/variance, costs updates | Matter access + `finance:view_matter` | `admin`, `managing_partner`, `partner`, `risk_compliance`, `finance`, `fee_earner`, `supervisor` — **not** `legal_secretary`, `enquiries_coordinator`, `intake` |

- **New matters, quote conversion & AI extraction (`R1153`):** Legal secretaries and enquiries coordinators can enter and edit fee terms normally, so quote conversion never loses an estimate.
- **Single-point redaction (`R1160`, `R1182`, `R1223`, `R1242`, `R1244`):** Enforced in `guardedAction` (`src/server/authorize.ts`) and `withPageShell` (`src/server/pageLoaders.ts`) — not in `guardedRoute` (none of the 16 API routes returns a `Matter` record). Strip Group 2 whenever `!finance:view_matter`, AND strip Group 1 fee terms on **matters only** (including `retainerMoniesOnAccountGbp`/`Pence`, opening-gate `funds_on_account` agreed amounts, `matterOpeningSnapshot`, `matterCosts`, `matterCostsGovernance`, `matterOpeningGate`, `partnerCostSignOff*`, and matter/money-on-account fee audit entries — keeping quotes on `quote:view`) whenever the actor holds none of `matter:create`, `matter:edit`, or `finance:view_matter` (such as `intake`). Users who cannot see fee terms cannot blank them by saving.
- **Audit entries:** Fee-term audit entries stay visible to Group 1 roles (never embedding WIP, billed, or `%` used figures) and hidden from actors lacking Group 1 access (`R1223`).
- **Document generation (`R1163`, `R1182`, `R1224`):** One shared helper governs `fieldCatalogue.ts`, `generationService.ts`, `approvalWorkflow.ts`, and `isTemplateAvailableInContext` (`src/domain/documentGeneration.ts`): only `financial.feeEstimate`, `financial.agreedFeeCap`, and `financial.retainerAmount` require `document:generate` (and for matters, at least one of `matter:create`, `matter:edit`, or `finance:view_matter`); every other or unknown `financial.*` key requires `finance:view`. Open matters use active figures only (never waiting figures). Existing saved templates are not rewritten (explained in Help).
- **Saved quotes, opening snapshot & Client Care PDFs:** Keep the exact figures they were created with.

#### E. Surface-by-surface updates & PMS comparison

- **Surface-by-surface updates & PMS comparison (`R1225`, `R1228`, `R1229`):** Server attaches separate, clearly named 1Squared budget, ex-VAT used (`fees_billed + unbilled_wip`), `%` used, effective basis, and comparison fields loaded in **one** batched query per page load without altering raw PMS fields. Unlinked PMS matters keep their PMS figure labelled `"PMS estimate"`; linked matters with no 1Squared estimate show `"—"` beside the PMS figure. `HomeClient.tsx` (over-cap label & write-off amount), `attention.ts`, `homeQueryServices.ts` (85% check keeping `R1064` totals/lists aligned), `MatterProfileClient.tsx`, `MatterFinanceTab.tsx`, `MattersListClient.tsx`, and `ClientFinanceSection.tsx` read those server fields. Keep 75%, 80%, and 85% alert levels (`S2-10` replaces them). New actions enforce matter access (barriers + staff matters -> uniform `NOT_FOUND`) and return slim DTOs (`R1229`, `R1207`).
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
