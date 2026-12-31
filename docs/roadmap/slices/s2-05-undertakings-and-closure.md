# S2-05: Undertakings and closure (`12`, `21`, `B38`/`R957`, `B47`, `R1064`)

| | |
|---|---|
| Backlog | `12` (*Undertakings*), `21` (*Matter closure*, undertakings gate), `B38` (`R957` hidden key-date check), `B47` (undertakings Home panel only), plus `R1064` (partner-attention total dedupe) |
| Decision | Proposed [ADR 0032 amendment](../../decisions/0032-registers-engine.md) (keeps `S2-D8`: no second-person discharge approval); `S2-D7`, `S2-D8`, `S2-D15`, `S2-D19` |
| Stage plan | WP2, first slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-05-undertakings-and-closure`, from `develop` |
| Change class | Core domain/schema/repository + extracted host services + API routes + UI + Help |
| Layer | `core/src/api/`, `core/src/domain/registers/`, `core/src/config-engine/`, `core/schemas/`, `core/src/tenancy/`, `src/server/` (new `matterClosureServices.ts`, `undertakingServices.ts`), `src/app/api/evidence/`, `src/components/`, `src/docs/articles/` |
| Size | **M–L** (4–5 days) |
| Depends on | `S2-04a` (and builds on `S2-04b-2` Home layout for `S2-D19` and `R1064`) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (`develop` at `a6d165b`)

**Module headroom:** `src/server/services.ts` is `39,957` lines (ceiling `MAX_SERVICES_TS_LINE_COUNT = 40977` in `src/server/__tests__/serviceModuleBoundaries.test.ts:44` — `1,020` lines headroom). All new closure and undertaking logic goes into two new extracted modules (`src/server/matterClosureServices.ts` and `src/server/undertakingServices.ts`) registered in `EXTRACTED_SERVICE_MODULES` (`:19-37`). `src/server/__tests__/includeRestrictedGuard.test.ts:22-44` caps bypasses at `EXACT_TOTAL_INCLUDE_RESTRICTED = 203` (`keyDateRepository.ts: { max: 1, maxUncommented: 0 }`, `services.ts: { max: 114, maxUncommented: 105 }`); this slice must **not** raise any cap.

**Closure routes and gaps (confirmed at `a6d165b`):**
- `saveMatterRecord` (`src/server/services.ts:6435-9178`) calls `validateMatterClosurePreconditions` (`src/server/workTypeServiceHelpers.ts:569-677`). Both pre-TX (`:8275`) and in-TX (`:8382`), it calls `listKeyDatesForMatter(extensionCtx, mId, extensionCtx.actorId)` **without** `{ hasRestrictedMatterAccess }`.
- `updateMatterLifecycleStatusRecord` (`src/server/services.ts:28133-28492`) re-implements closure checks inline (`:28360-28397`), passes `{ hasRestrictedMatterAccess: closeRestricted }` (`:28380-28381`), supports only `'close'` (`closed`) and `'reopen'` (`active`), and **never calls `syncMatterLifecycleOnSaveSync`**, leaving SharePoint writable on profile close.
- `listKeyDatesForMatter` (`core/src/tenancy/keyDateRepository.ts:1265-1314`) silently returns `[]` if `checkMatterVisibleInTx` returns `false`, and accepts no `includeRestricted` option. Both error messages list every open key date's title and status (`workTypeServiceHelpers.ts:610-619`, `services.ts:28388-28395`).
- `isClosedOrArchivedMatterStatus` (`src/domain/workTypeConfig.ts:1029-1042`) checks only `closed` and `archived`, omitting `aborted` (`matter_status.aborted_lost`) and `completed` (`matter_status.completed`).
- Aborting an unopened (`Draft` / `Prospective`) matter is currently impossible: `updateMatterLifecycleStatusRecord` refuses with `MATTER_NOT_OPENED` (`:28285-28299`, `:28320-28333`), while `resolveNextMatterStatusId` (`:6115-6124`) forces `prospective`/`active` when `!existingHasOpened`, leaving the `isAborted` branch of `syncHighRiskOpeningForMatterInTx` (`:5828-5842`) unreachable.
- `MatterProfileClient.tsx:634` uses `isClosedMatterStatus` (omits `archived`), and neither `MatterProfileClient.tsx` nor `MatterFormClient.tsx` shows a `Completed` warning banner.
- No other route closes an existing matter: `createRecordFromPms` (`services.ts:17975-18008`) creates new matters only; `importPmsWorkbookToPostgres` writes `pms_*` tables only.
- Nothing locks `public.matters FOR UPDATE` or checks `isClosedOrArchivedMatterStatus` in `createRegisterRecordService` (`services.ts:29645-29927`), `transitionRegisterRecordService` (`:29929-30780`, except `high_risk_opening` `compliance_approve`), or any key-date writer (`services.ts:25171-26480`).
- `communication-chases` stop on close/archive (`chasingRepository.ts:376-442`); engagement dispatches check closed status pre-TX only (`services.ts:38210-38215`, not re-checked after `FOR UPDATE` at `:38565-38580`); `key-date-reminders`, `register-reminders`, and `task-reminders` do not skip closed matters.

**Undertakings, evidence, Home and `R1064` (confirmed at `a6d165b`):**
- `CORE_REGISTER_TYPES.undertaking` (`core/src/domain/registers/index.ts:192-304`): non-terminal `open`, `varied`, `overdue`; terminal `discharged`, `cancelled`; `approvalRules: null`; `dischargeEvidence` is an optional `textarea`; `givenByPersonId` is mutable (`services.ts:30927`); `owner_id` cannot be transferred (`registerRepository.ts:1212-1290`).
- `undertaking:manage` (`core/src/domain/rbac/registry.ts:781-789, 953-963`) excludes `admin` and `risk_compliance`.
- `EVIDENCE_PURPOSES` (`core/src/api/index.ts:2497-2504`) and `evidence_artifacts.purpose` `CHECK` (`migrations/index.ts:4179-4181`) allow `'cdd' | 'engagement_signed' | 'moa_receipt' | 'general'`. `subject_type` already allows `'register'` (`:3385-3400`), and `assertActorCanAccessEvidenceSubject` (`services.ts:32702-32770`) already handles `'register'`.
- `register-reminders` (`services.ts:33300-33810`, `core/src/domain/registers/index.ts:1596-1665`): exact offsets `[14, 7, 1, 0, -1, -7]` only; `matter_team_and_owner` (`:33673-33696`) omits `leadFeeEarnerId`; no automatic `overdue` transition; no core-lock on `undertaking` in `applyRegisterTypeOverride` (`:861-866`) or `core/schemas/registers.config.schema.json:58-70`.
- `B47` (`docs/roadmap/feature-list.md:143`): `high_risk_matters_and_pep_register`, `undertakings_and_file_reviews`, and `complaints_incidents_and_breaches` still read `limit: 200` (`src/server/pageLoaders.ts:1191-1196`).
- `S2-D19`: `undertakings_and_file_reviews` appears only on `risk_compliance.summaryPanels` (`src/domain/homeConfig.ts:500`); `supervisor` has no default `RoleHomeConfig`; saved `home_pages` configs preserve existing panel lists verbatim (`syncHomeRolesWithEmployeeRoles`, `:559-641`).
- **`R1064`:** `loadHomePostFinanceMatterLookup` (`src/server/homeQueryServices.ts:951-974`) passes raw PMS `mf.matter_code` in `excludeMatterNumbers`, and `listHomePartnerAttentionCddMatters` (`core/src/tenancy/matterRepository.ts:5163-5215`) excludes only `m.matter_number`. When PMS `matter_code !== 1Squared matterNumber`, `HomeClient.tsx:3868` hides the duplicate row, but `totalAttentionCount` (`:3900`) over-counts by 1 and the duplicate consumes a `LIMIT 6` slot.

### 2. Design — smallest change that works

#### A. Unified closure & abort check (`src/server/matterClosureServices.ts`)
- Define `isClosedArchivedOrAbortedMatterStatus` (covers `closed`, `archived`, `aborted`) and reuse it across closure checks, chase stops, SharePoint closing, and `MatterProfileClient`.
- Extract **`validateMatterClosurePreconditionsInTx`**: called **inside** `withTenantTransaction` (after `SELECT id FROM public.matters ... FOR UPDATE`) by **both** `saveMatterRecord` and `updateMatterLifecycleStatusRecord`.
- Uses new **system-scoped repository count methods** (`countOpenKeyDatesForMatterInTx` in `TenantKeyDateRepository` and `countOpenUndertakingsForMatterInTx` in `TenantRegisterRepository`) that **do not** use `includeRestricted` flags in host code (so `includeRestrictedGuard.test.ts` stays at `203`). They return `{ totalOpen, visibleOpenIds, hasHiddenOpen }`:
  - **Visible blockers:** existing title/status error text for items the actor can see (passing `hasRestrictedMatterAccess` properly in `saveMatterRecord`).
  - **Hidden blockers (`hasHiddenOpen === true`, also covering `R957`):** refuse with **`MATTER_CLOSURE_BLOCKED`** and plain-English message: *"This matter cannot be closed because an item you cannot view is still open. Contact Risk & Compliance or the supervising partner."* Neither the message, error code, count, item type, nor audit entry reveals how many hidden items exist or what they are.
- **Unopened matter aborted:** allow `saveMatterRecord` (and a new `'abort'` lifecycle option) to move an unopened `Draft` / `Prospective` matter to `aborted_lost` without `openedAt` or conflict clearance, withdrawing pending `high_risk_opening` sign-offs (`syncHighRiskOpeningForMatterInTx`), stopping chases, and still running the unified key-date/undertaking closure check.
- **Concluding locks & post-close guard:** Every undertaking create/reopen (`createRegisterRecordService`, `transitionRegisterRecordService`) and key-date create/propose/verify/supersede (`createOrProposeKeyDateRecord`, `proposeProvisionalKeyDateRecord`, `verifyProposedKeyDateRecord`, `supersedeConfirmedKeyDateRecord`) locks `SELECT id FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE` **first** (matching closure lock order, zero deadlock). If the matter is `closed`, `archived`, or `aborted`, refuse with `MATTER_CLOSED_MUTATION_FORBIDDEN`.
- **`Completed` warning (`S2-D15`):** `Completed` stays editable and is never blocked from saving. Load `{ visibleOpenCount, hasHiddenOpen }` in `pageLoaders.ts` and render a warning banner on `MatterProfileClient` and `MatterFormClient` naming visible open key dates/undertakings, or generically noting *"One or more items you cannot view remain open. Contact Risk & Compliance or the supervising partner."*
- **Already-closed matters & `Closed -> Archived`:** Editing metadata on an already-closed matter or moving `Closed -> Archived` when legacy pre-`S2-05` undertakings are still open is **permitted** with the same warning banner; reopening or adding new open undertakings/key dates is blocked until the matter is reopened (`active`).
- **Chases, engagement lock & SharePoint:**
  - `Closed`, `Archived`, and `Aborted`: stop `communication-chases` in-TX (`matter_closed`), re-check closed status inside TX on engagement sends (`services.ts:38565-38580`), skip closed/archived/aborted matters in `register-reminders` (keeping overdue undertakings visible in the pre-enforcement report and warnings), and call `syncMatterLifecycleOnSaveSync` post-commit from **both** routes (closing SharePoint folder read-only). `Completed` leaves SharePoint writable and chases running unless closed later.
  - **Reopen (`closed`/`archived`/`aborted` → `active`):** calls `syncMatterLifecycleOnSaveSync` post-commit to restore SharePoint read-write; stopped chases stay `'stopped'` (a new dispatch starts a new chase).
  - **SharePoint failure post-save:** committed matter save succeeds; `syncMatterLifecycleOnSaveSync` writes a retryable `DocumentLifecycleJobRecord` (`maxAttempts: 3`) and logs `document_store.lifecycle_sync_failed`, returning a non-blocking `documentStoreWarning` to the UI.
- **Pre-enforcement visibility:** Ship a read-only **Open undertakings on matters** filter on `/registers?type=undertaking` (plus an Administration count banner showing how many open/archived matters currently carry open undertakings) before turning the closure gate on for live firms.

#### B. Undertakings (`src/server/undertakingServices.ts`, Proposed ADR 0032 amendment)
- **Discharge evidence (`'undertaking_discharge'`):** Add to `EVIDENCE_PURPOSES` (`@platform/core-api` `2.9.0 -> 2.10.0`); widen `evidence_artifacts.purpose` `CHECK` in migration `0034`; add `'undertaking:manage'` to `POST /api/evidence/upload` (`actionPermissions.ts:1049-1053`) and `'register:view'`, `'undertaking:manage'` to `GET /api/evidence/download` (`:1054-1064`, preserving `R817`); add `dischargeEvidenceRefs` (`type: 'evidence'`) alongside optional `dischargeEvidence` (`textarea`). Validate artifact tenant, `subject_type = 'register'`, `subject_id = record.id`, `purpose = 'undertaking_discharge'`, `scan_status = 'clean'`, and `blobKey`/`sha256` on `discharge` (`UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED`). Pre-`S2-05` discharged undertakings remain valid.
- **Automatic `overdue`:** In `executeRegisterRemindersForTenant` (using tenant `timeZone`), transition `open`/`varied` undertakings with `due_at` local date `< localDate` to `overdue`, auditing `'system:register-reminders'`. No `due_at` stays unchanged. Editing an `overdue` undertaking's `due_at` forward to `>= localDate` transitions it back to `open` (audited under the editor). Re-runs are idempotent.
- **Catch-up reminders:** Replace `dueOffsets.includes(daysRemaining)` with highest crossed unsent stage (`daysRemaining <= offset`), emitting at most **1** reminder per undertaking per run. Include `leadFeeEarnerId` and active permitted `givenByPersonId` under `matter_team_and_owner`. First run after deployment seeds a per-job rollout date in `tenant_reminder_rollout` (`(tenant_id, job_key = 'register-reminders')`), sending at most one summary reminder per overdue undertaking from `rolloutStartDate` onward (skipping pre-rollout flood).
- **Owner transfer & immutable giver:** Reject changes to `fieldValues.givenByPersonId` after create (`REGISTER_IMMUTABLE_FIELD`). Add `transferUndertakingOwner` (requires `undertaking:manage`; new owner must be active, hold `undertaking:manage`, and pass `canPersonAccessMatter` when `matterId` is set). Undertakings with `matterId IS NULL` skip matter checks and closure gates while still enforcing evidence, overdue, catch-up, and owner rules.
- **Core-locking `undertaking`:** Lock `undertaking` in `applyRegisterTypeOverride`, `core/src/config-engine/index.ts`, and `core/schemas/registers.config.schema.json` (same pattern as `high_risk_opening`) so saved overrides cannot disable `undertaking`, disable its reminders, or narrow `recipientMode` below `matter_team_and_owner`.

#### C. Home undertakings (`S2-D19`), `B47` partial fix and `R1064`
- **`S2-D19` roles & scopes:** Add `undertakings_and_file_reviews` to `fee_earner` (own/led/team open undertakings), `partner` (supervised/responsible open undertakings), and a new default `supervisor` role config (or `syncHomeRolesWithEmployeeRoles` mapping); keep `risk_compliance` (all visible open undertakings). Track a one-time additive `defaultPanelRollouts` key inside `home_pages` so firms with saved custom layouts receive the panel once without overwriting later removals.
- **`B47` partial fix:** Add `listHomeOpenUndertakingsWithCount` inside `loadHomeBoundedBundle`'s single read TX (`LIMIT 8`, exact SQL count, barrier-filtered) with **View all** → `/registers?type=undertaking`. `high_risk_matters_and_pep_register` (HRO slice) and `complaints_incidents_and_breaches` remain open on `B47`.
- **`R1064`:** In `loadHomePostFinanceMatterLookup`, resolve finance-flagged `pmsCode` values via visibility-filtered `input.pmsLinks` to `excludeMatterIds`, pass them into `listHomePartnerAttentionCddMatters`, and add `AND m.id <> ALL($N::text[])` before `COUNT(*) OVER()` and `LIMIT 6` (never leaking hidden IDs).

### 3. Permissions, isolation, barriers and staff matters

- Zero new permissions. Reuses `undertaking:manage`, `register:view`, `register:run_reminders`, `matter:edit`, `matter:restricted:access`.
- System-scoped count reads in closure check return only booleans/counts for hidden items, never IDs or titles.
- Evidence upload/download enforce stored `purpose`, `subject_type = 'register'`, `actorCanViewRegisterType`, linked matter barriers, and `R844` opaque 404s.
- Home query and `R1064` exclusions enforce `buildRegisterRecordVisibleSqlPredicate` / `buildMatterHiddenFromViewerSql` with live `ViewerBarrierContext`.

### 4. Migration (`0034`), rollback and existing data

- **Migration `0034_undertaking_evidence_and_rollout_expand`:**
  1. Widen `public.evidence_artifacts` `purpose` `CHECK` to include `'undertaking_discharge'`.
  2. Expand `public.tenant_reminder_rollout` to add `job_key TEXT NOT NULL DEFAULT 'task-reminders'` and widen PK to `(tenant_id, job_key)` (keeping existing `task-reminders` rows intact).
- **Rollback (`downSql`):** Restores prior `tenant_reminder_rollout` PK (removing non-`'task-reminders'` rows), checks for `'undertaking_discharge'` rows (refusing unsafe silent drop or retaining metadata per runbook), and restores prior `evidence_artifacts` `purpose` `CHECK`.
- **Existing data on deployment:** Previously discharged undertakings stay valid with no evidence error. Existing open undertakings on open matters block future closure; existing open undertakings on already-closed matters show a warning only. First `register-reminders` run seeds `rollout_start_date` and avoids a historical flood.

### 5. Both hosting models & API / schema compatibility

- Identical in `single_tenant` and `multi_tenant` (per-tenant PostgreSQL DB, `SET LOCAL ROLE`, tenant `timeZone`, zero new Bicep resources).
- `@platform/core-api` bumps additively `2.9.0 -> 2.10.0` (`'undertaking_discharge'`). `registers.config.schema.json` stays backward compatible.

### 6. Help and backlog changes

- **Help articles:** Update `src/docs/articles/registers-engine.ts` (discharge evidence, auto-overdue, owner transfer, immutable giver, pre-closure report), `src/docs/articles/matters-enquiries-tasks-and-navigation.ts` (closure/abort checks, hidden-item message, `Completed` warning), and `src/docs/articles/home-and-profile-screens.ts` (`S2-D19` undertakings panel).
- **Exact backlog row updates (`docs/roadmap/feature-list.md`):**
  - **Row `12` (*Undertakings*) → `Completed`:** What exists: central `undertaking` register, unified in-TX closure/abort gate (no override, `S2-D7`), required `'undertaking_discharge'` evidence (`S2-D8`), automatic `overdue` transition, owner transfer with immutable `givenByPersonId`, catch-up reminders including `leadFeeEarnerId`, core-locked register rules, fee-earner/supervisor/partner/R&C bounded Home panel (`S2-D19`). What's missing: `–`.
  - **Row `21` (*Matter closure*) → `Partly built`:** Add unified in-TX key-date + undertaking gate (`Closed`, `Archived`, `Aborted / Lost`), `R957` hidden-blocker non-disclosure, SharePoint read-only on profile close/reopen, and `Completed` warning (`S2-D15`). Remaining: final bill, balances, deeds, closing letter checklist.
  - **Row `B38` → `Partly built`:** Note `R957` resolved in `S2-05` (remove from "What's missing"); keep `includeRestrictedGuard` cap and optional `R954`/container tuning.
  - **Row `B47` → `Partly built`:** Note `undertakings_and_file_reviews` moved to direct bounded SQL query in `S2-05`; `high_risk_matters_and_pep_register` (HRO slice) and `complaints_incidents_and_breaches` remain on the 200-record slice.

### 7. Tests

- **`core/tests/matter-closure-s205.test.ts`** (two-tenant PG16): both closure routes + `Closed`/`Archived`/`Aborted` + unopened abort; `Completed` warning & editability; hidden key-date/undertaking (`R957`) non-disclosure; concurrent `FOR UPDATE` race (create undertaking / key date vs close); SharePoint sync called on profile close/reopen + failure resilience; engagement TX closed check; legacy pre-`S2-05` closed-matter edit & `Closed -> Archived`; tampered ID & forged tenant claim.
- **`core/tests/undertakings-s205.test.ts`** (two-tenant PG16): `'undertaking_discharge'` upload/download/`R817`/missing-evidence refusal/grandfathered discharge; auto-overdue (time zone, no due date, forward edit, idempotent re-run); catch-up reminders (single most urgent stage, rollout start date, `leadFeeEarnerId` + giver, active barrier suppression); owner transfer + immutable `givenByPersonId` + no-matter undertaking; core-locked saved override refusal.
- **`core/tests/home-undertakings-r1064-s205.test.ts`** (two-tenant PG16): `S2-D19` bounded panel with >200 records, saved `home_pages` rollout, `supervisor`/`fee_earner`/`partner`/`risk_compliance` scopes, barrier/staff filtering, and **`R1064`** partner-attention exact total with mismatched PMS code vs 1Squared number.
- **`e2e/s2-05-undertakings-and-closure.spec.ts`**: upload discharge evidence, close blocked then allowed, `Completed` warning, Home undertakings panel.

### 8. Out of scope

- Handover workflow and leaver transfer (`S2-06`).
- Remaining two `B47` Home register panels (complaints/breaches and HRO 200-row slice).
- Final bill / zero-balance / closing-letter checklist (Stage 4, item `21`).
- Second-person discharge approval (explicitly declined by `S2-D8`).

### 9. Commits in order

1. Migration `0034`, `@platform/core-api` `2.10.0`, core-locked `undertaking` rules & immutable `givenByPersonId`.
2. `src/server/matterClosureServices.ts`, unified closure/abort gates, `R957`, SharePoint sync on profile close/reopen, concurrent `FOR UPDATE` guards, engagement in-TX check.
3. `src/server/undertakingServices.ts`, evidence upload/download routes, auto-overdue & catch-up `register-reminders` with `leadFeeEarnerId`, owner transfer.
4. `S2-D19` bounded Home panel, saved `home_pages` rollout, and `R1064` dedupe fix.
5. Tests, E2E, Help articles, `feature-list.md` (`12`, `21`, `B38`, `B47`), and release notes.

### 10. Risks

| Risk | Mitigation |
|---|---|
| Existing open undertakings block live closure unexpectedly | Pre-enforcement filter & Admin count banner before rollout |
| First `register-reminders` run floods users with overdue emails | `tenant_reminder_rollout` (`job_key = 'register-reminders'`) + max 1 reminder per undertaking per run |
| Deadlock between closure and child writes | Strict lock order: always lock `public.matters FOR UPDATE` before child rows |
| Saved `home_pages` hides `S2-D19` panel | One-time additive `defaultPanelRollouts` migration marker |

### 11. Owner spot check (after Stage 2 demo update)

Try closing an open matter that has an open undertaking (blocked, no override), discharge it with an uploaded PDF, reopen and re-close from the matter profile (folder lock updates), check **Completed** shows a warning without blocking edits, and confirm fee earners, supervisors, and partners see open undertakings on Home.
