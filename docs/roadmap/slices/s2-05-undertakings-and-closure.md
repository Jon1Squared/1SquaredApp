# S2-05: Undertakings and closure (`12`, `21`, `B38`/`R957`, `B47`, `R1064`)

| | |
|---|---|
| Backlog | `12` (*Undertakings*), `21` (*Matter closure*, undertakings gate), `B38` (`R957` hidden key-date opening & closure checks), `B47` (undertakings Home panel only), `B49` (new: abort never-opened matters), `R1064` (partner-attention total dedupe) |
| Decision | Accepted [ADR 0032 amendment](../../decisions/0032-registers-engine.md) (keeps `S2-D8`: no second-person discharge approval); `S2-D7`, `S2-D8`, `S2-D15`, `S2-D19` |
| Stage plan | WP2, first slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-05-undertakings-and-closure`, from `develop` |
| Change class | Core domain/schema/repository + extracted host services + API routes + UI + Help |
| Layer | `core/src/api/`, `core/src/domain/registers/`, `core/src/config-engine/`, `core/schemas/`, `core/src/tenancy/`, `src/server/` (new `matterClosureServices.ts`, `undertakingServices.ts`), `src/app/api/evidence/`, `src/components/`, `src/docs/articles/` |
| Size | **M–L** (4–5 days) |
| Depends on | `S2-04a` (and builds on `S2-04b-2` Home layout for `S2-D19` and `R1064`) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (`develop` at `a6d165b`)

**Module headroom:** `src/server/services.ts` is `39,957` lines (ceiling `40,977` in `src/server/__tests__/serviceModuleBoundaries.test.ts:44`). New logic goes in `src/server/matterClosureServices.ts` and `src/server/undertakingServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`). `src/server/__tests__/includeRestrictedGuard.test.ts:22-44` caps bypasses at `203` (`keyDateRepository.ts: { max: 1, maxUncommented: 0 }`, `services.ts: { max: 114, maxUncommented: 105 }`); never raise any cap.

**Closure, opening gate and SharePoint (`a6d165b`):**
- `saveMatterRecord` (`src/server/services.ts:6435-9178`) calls `validateMatterClosurePreconditions` (`src/server/workTypeServiceHelpers.ts:569-677`) and calls `listKeyDatesForMatter` without `{ hasRestrictedMatterAccess }` (`:8275`, `:8382`).
- `updateMatterLifecycleStatusRecord` (`src/server/services.ts:28133-28492`) re-implements checks inline (`:28360-28397`), passes `{ hasRestrictedMatterAccess: closeRestricted }`, supports only `'close'` (`closed`) and `'reopen'` (`active`, accepting `closed`/`archived` only), and **never calls `syncMatterLifecycleOnSaveSync`**.
- `listKeyDatesForMatter` (`core/src/tenancy/keyDateRepository.ts:1265-1314`) silently returns `[]` when `checkMatterVisibleInTx` fails. Both closure errors list open key-date titles (`workTypeServiceHelpers.ts:610-619`, `services.ts:28388-28395`).
- Opening gate (`R957`): `src/server/keyDateCalendarSyncService.ts:611-629` calls `listKeyDatesForMatter` and `listNotApplicableForMatter` using the acting user's view rather than a tenant-scoped read, so hidden key dates/N/A flags are missed.
- `isClosedOrArchivedMatterStatus` (`src/domain/workTypeConfig.ts:1029-1042`) omits `aborted` (`matter_status.aborted_lost`) and `completed` (`matter_status.completed`). `MatterProfileClient.tsx:634` uses `isClosedMatterStatus` (omits `archived` and `aborted`); no `Completed` warning exists.
- No other route closes an existing matter (`createRecordFromPms` creates new matters only; `importPmsWorkbookToPostgres` writes `pms_*` only). Aborting a never-opened matter is impossible today and is deferred to **`B49`** (owner decision 4).
- Neither register writers (`createRegisterRecordService`, `transitionRegisterRecordService`, `updateRegisterRecordDetailsService`) nor key-date writers lock `public.matters FOR UPDATE` or reject closed matters.
- Engagement sends check closed status pre-TX only (`services.ts:38210-38215`, not re-checked after `FOR UPDATE` at `:38565-38580`).

**Undertakings, evidence, Home and `R1064` (`a6d165b`):**
- `CORE_REGISTER_TYPES.undertaking` (`core/src/domain/registers/index.ts:192-304`): non-terminal `open`, `varied`, `overdue`; terminal `discharged`, `cancelled`; `approvalRules: null`; optional `textarea` `dischargeEvidence`; mutable `givenByPersonId` (`services.ts:30927`); no `owner_id` transfer.
- `undertaking:manage` (`core/src/domain/rbac/registry.ts:781-789, 953-963`) excludes `admin` and `risk_compliance`.
- `EVIDENCE_PURPOSES` (`core/src/api/index.ts:2497-2504`) and `evidence_artifacts.purpose` `CHECK` (`migrations/index.ts:4179-4181`) lack `'undertaking_discharge'`; `subject_type` and `assertActorCanAccessEvidenceSubject` (`services.ts:32702-32770`) already support `'register'`.
- `register-reminders` (`core/src/domain/registers/index.ts:1596-1665`, `services.ts:33673-33696`): exact offsets `[14, 7, 1, 0, -1, -7]`, no `leadFeeEarnerId`, no auto-overdue, no core-lock on `undertaking` in `applyRegisterTypeOverride` (`:861-866`).
- `B47`: `high_risk_matters_and_pep_register`, `undertakings_and_file_reviews` (undertakings + any tenant custom `file_review` type), and `complaints_incidents_and_breaches` read `limit: 200` (`src/server/pageLoaders.ts:1191-1196`).
- `S2-D19`: `undertakings_and_file_reviews` is on `risk_compliance.summaryPanels` only (`src/domain/homeConfig.ts:500`). `supervisor` has no dedicated default role config — `syncHomeRolesWithEmployeeRoles` (`:559-641`) copies `fee_earner`'s layout for roles without one, and preserves saved `home_pages` panel lists verbatim.
- `R1064`: `loadHomePostFinanceMatterLookup` (`src/server/homeQueryServices.ts:951-974`) and `listHomePartnerAttentionCddMatters` (`core/src/tenancy/matterRepository.ts:5163-5215`) exclude by `matter_number` only, over-counting `totalAttentionCount` (`HomeClient.tsx:3900`) and consuming a `LIMIT 6` slot whenever PMS `matter_code !== 1Squared matterNumber`.

### 2. Design — smallest change that works

#### A. Unified closure, abort & opening gates (`src/server/matterClosureServices.ts`)
- Define `isClosedArchivedOrAbortedMatterStatus` (`closed`, `archived`, `aborted`) and reuse it across closure checks, chase stops, SharePoint sync, and `MatterProfileClient`.
- **`validateMatterClosurePreconditionsInTx`**: run inside `withTenantTransaction` after `SELECT id FROM public.matters ... FOR UPDATE` by **both** `saveMatterRecord` and `updateMatterLifecycleStatusRecord`. Active from deployment day (owner decision 5; no feature flag).
- Calls new system-scoped repository methods (`countOpenKeyDatesForMatterInTx` in `TenantKeyDateRepository` and `countOpenUndertakingsForMatterInTx` in `TenantRegisterRepository`) returning `{ totalOpen, visibleOpenItems, hasHiddenOpen }` with **zero** `includeRestricted` option in host code (`includeRestrictedGuard.test.ts` stays at `203`).
  - **Visible blockers only:** list visible open titles/statuses (passing `hasRestrictedMatterAccess` properly in `saveMatterRecord`).
  - **Hidden blockers only (`hasHiddenOpen === true`):** refuse with **`MATTER_CLOSURE_BLOCKED`**: *"This matter cannot be closed because an item you cannot view is still open. Contact Risk & Compliance or the supervising partner."* Zero count, type, title, or audit leakage.
  - **Both visible and hidden blockers together:** list the visible open items and append one generic sentence with no count or type: *"Another item you cannot view is also still open. Contact Risk & Compliance or the supervising partner."*
- **Opening gate (`R957`, `R1068`):** Update `src/server/keyDateCalendarSyncService.ts:611-629` to call a new system-scoped `listMatterKeyDateOpeningGateFactsInTx` method on `TenantKeyDateRepository` returning only `{ keyDateTypeId, status, isNotApplicable }` flags (zero titles, zero `includeRestricted` in host code), so hidden key dates and N/A decisions are evaluated accurately during opening.
- **Aborted after opening & reopening:** Treat opened `aborted` matters identically to `closed`: set `closedAt` and `destructionDueAt` (`calculateDestructionDate`), run the unified closure check, stop chases, and close SharePoint read-only. Extend `updateMatterLifecycleStatusRecord` and `MatterProfileClient` so `closed`, `archived`, and `aborted` opened matters can all reopen to `active` (clearing `closedAt` and `destructionDueAt`, restoring SharePoint read-write; stopped chases remain `'stopped'`).
- **Never-opened abort (`B49`):** Left out of `S2-05` (owner decision 4).
- **Locking & every route adding/reopening/linking children:** Each route below locks `SELECT id FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE` **first** (matching closure order) and refuses with `MATTER_CLOSED_MUTATION_FORBIDDEN` if the target matter is `closed`, `archived`, or `aborted`:
  - `createRegisterRecordService` (`services.ts:29645`) — creating an undertaking linked to a matter;
  - `transitionRegisterRecordService` (`:29929`) — reopening an undertaking (`varied`/`overdue` → `open`);
  - `updateRegisterRecordDetailsService` (`:30824`) — refuse moving/re-linking an undertaking onto a closed/archived/aborted matter (and keep `matterId` unchanged if not supported);
  - `createOrProposeKeyDateRecord` (`:25171`), `proposeProvisionalKeyDateRecord` (`:25413`), `verifyProposedKeyDateRecord` (`:25655`), `supersedeConfirmedKeyDateRecord` (`:25909`).
  *(Enquiry/quote conversion creates new matters only; `importKeyDates` is seed-only; resolving/marking N/A on legacy open key dates and discharging/cancelling/transferring existing undertakings on closed matters remain **allowed**.)*
- **`Completed` warning (`S2-D15`):** Stays editable, SharePoint stays writable. Load `{ visibleOpenCount, hasHiddenOpen }` in `pageLoaders.ts` and render a banner on `MatterProfileClient` and `MatterFormClient` (generic non-leaking wording when `hasHiddenOpen` is true).
- **Already-closed matters & `Closed -> Archived`:** Metadata edits and `Closed -> Archived` remain allowed when legacy open undertakings exist (showing the same warning banner).
- **Chases, engagement lock & SharePoint:** `Closed`, `Archived`, and `Aborted` stop `communication-chases` in-TX, re-check closed status inside TX on engagement sends (`services.ts:38565-38580`), and call `syncMatterLifecycleOnSaveSync` post-commit from **both** routes. If SharePoint fails post-save, the matter save stays committed, a queued `DocumentLifecycleJobRecord` (`maxAttempts: 3`) is stored, `document_store.lifecycle_sync_failed` is logged, and the UI shows a non-blocking warning. **Note (`R1091`):** until `S2-06b` adds scheduled retries, nothing retries that queued job automatically. **`register-reminders` continues running on all matters regardless of status** (`R1066`): existing undertakings on closed matters still become `overdue`, send reminders, and can be discharged, cancelled, or transferred.
- **Open undertakings filter & Admin count:** Add an **Open undertakings on matters** filter on `/registers?type=undertaking` (closure check is on from day 1 per decision 5). Any Administration count of open undertakings strictly applies `buildRegisterRecordVisibleSqlPredicate` (viewer-filtered only — never includes or reveals hidden matters).

#### B. Undertakings (`src/server/undertakingServices.ts`, Accepted ADR 0032 amendment)
- **Validate closure only on transition into a closed-like state:** Run open key-date and open undertaking blocker checks **only** when moving from a non-closed-like state into `closed`, `archived`, or `aborted` (never on metadata edits to already-closed matters, and always respecting `kdConfig.enabled` and per-matter-type `blockClosureWithOpenDates`).
- **Hidden-item parity:** Error codes, messages, logs, audit entries, and response fields must be identical whether a hidden blocker is a key date or an undertaking.
- **Discharge evidence (`'undertaking_discharge'`):** Add to `EVIDENCE_PURPOSES` (`@platform/core-api` `2.9.0 → 2.10.0`), widen `evidence_artifacts.purpose` `CHECK` in `0034`, add `'undertaking:manage'` to `POST /api/evidence/upload` and `'register:view'`, `'undertaking:manage'` to `GET /api/evidence/download` (preserving `R817`), add `dischargeEvidenceRefs` (`type: 'evidence'`) alongside optional `dischargeEvidence` (`textarea`). In `uploadEvidenceArtifactRecord`, require `subjectType === 'register'`, a verified `undertaking` record, `undertaking:manage`, and allow the wider `ALLOWED_EVIDENCE_MIMES` list used for CDD (including Word `.docx`). On `discharge`, verify server-side that every submitted ref belongs to **this** undertaking and tenant, has `purpose = 'undertaking_discharge'`, passed its scan (`scan_status = 'clean'`), and matches `blob_key`/`sha256` (`UNDERTAKING_DISCHARGE_EVIDENCE_REQUIRED`). Pre-`S2-05` discharged undertakings stay valid.
- **Automatic `overdue` (`R1071`):** In `executeRegisterRemindersForTenant` (tenant `timeZone`), move `open`/`varied` undertakings with `due_at` local date `< localDate` to `overdue` **before** evaluating reminders in the same run, regardless of matter status, audited as `'system:register-reminders'`. No `due_at` stays unchanged. Editing an `overdue` undertaking's `due_at` forward to `>= localDate` returns it to **`varied`** if the latest transition into `overdue` came from `varied`, otherwise **`open`** (audited under the editor) — this is **allowed on a closed matter** because it is not a `reopen`. Only the `reopen` transition is blocked.
- **Catch-up reminders & `R1088` (`R1065`, `R1069`, `R1088`):**
  - Exclude terminal/finished records in `listReminderCandidateRecords`.
  - Apply catch-up **strictly to `registerType.key === 'undertaking'`** (all other register types keep exact offset matching). Evaluate active schedule precedence: per-record `reminderScheduleDays`, else firm-saved `dueDaysBefore`, else core default. Stage lists may be in any order: the most urgent stage reached is the **smallest** offset `>= daysRemaining`. Build `idempotencyKey` from the **stage** reached, and pass the **real** `daysRemaining` separately so message text shows the true days remaining/overdue. If that most urgent stage was already dispatched for the current `dueLocalYmd`, send **nothing** (never fall back to an older unsent stage). Include `leadFeeEarnerId` and active permitted `givenByPersonId` in `matter_team_and_owner`.
  - **`R1088` (existing PK conflict fix, no migration):** `register_reminder_states`'s primary key is `(tenant_id, register_record_id, trigger_kind, stage_days_before)` (no due date), whereas `tryAcquireReminderDispatchInTx` previously used `ON CONFLICT (tenant_id, idempotency_key) DO NOTHING`. Moving a due date so the same stage came round again threw a PK violation and halted the sweep for every register type. Fix on PK conflict with `DO UPDATE ... WHERE idempotency_key <> EXCLUDED.idempotency_key` (returning acquired only when inserted or updated to a different key), and wrap each record in per-record error isolation (zero-PII log, continue sweep, report failure count in job summary).
- **Separate rollout table, no marker row (`R1065`, `R1089`, owner decision 3):** Leave `public.tenant_reminder_rollout` completely untouched (`taskWorkflowRepository.ts:2700` uses `ON CONFLICT (tenant_id)`). Migration `0034` adds `public.undertaking_reminder_rollout (tenant_id TEXT PRIMARY KEY, rollout_start_date DATE NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW())` with the same tenant protections, grants, and reset/purge handling as `tenant_reminder_rollout`. **Write no marker row to `register_reminder_states`.** On every run, send no due-date reminder for an undertaking whose `created_at` local date `< rollout_start_date` **and** whose `due_at` local date `< rollout_start_date`. When `due_at` is moved to today or later (`>= rollout_start_date`), reminders work as normal with nothing to reset. Review-date reminders are unaffected; status still becomes `overdue`, appears on Home, and blocks closure.
- **Owner transfer & immutable giver:** Reject edits to `givenByPersonId` after create (`REGISTER_IMMUTABLE_FIELD`) on both record editing and transition `fieldUpdates`. Add `transferUndertakingOwner` (requires `undertaking:manage`; incoming owner must be active, hold `undertaking:manage`, and pass `canPersonAccessMatter` when `matterId` is set). Undertakings with `matterId IS NULL` skip matter checks and closure gates.
- **Core-locking (`R1070`):** Lock `undertaking` in `applyRegisterTypeOverride`, `core/src/config-engine/index.ts`, and `core/schemas/registers.config.schema.json`. On **read**, never throw for already-saved weakened overrides: ignore the weakened setting, apply the core value, and log `registers.undertaking_override_clamped`. Refuse weakened values **only when saving**.

#### C. Home undertakings (`S2-D19`), `B47` partial fix (`R1072`, `R1073`) and `R1064`
- **Smallest `supervisor` & saved-layout design (`R1073`):** Keep **8** default roles — `supervisor` already inherits `fee_earner`'s layout via `syncHomeRolesWithEmployeeRoles`. Add `undertakings_and_file_reviews` to `fee_earner` (own/led/team open undertakings) and `partner` (supervised/responsible open undertakings), keeping `risk_compliance` (all visible open). For existing firms with saved `home_pages` configs, migration `0034` performs a **one-time additive update** adding `undertakings_and_file_reviews` to `fee_earner`, `partner`, and `supervisor` (if present) and records a marker in `home_pages.defaultPanelRollouts`. Loading a page **never** writes to the database, and if an admin later removes the panel it stays removed.
- **`B47` partial fix (`R1072`):** Add `listHomeOpenUndertakingsWithCount` inside `loadHomeBoundedBundle`'s single read TX (`LIMIT 8`, exact SQL count, barrier-filtered) with **View all** → `/registers?type=undertaking`. For `risk_compliance`, load `register_type_key IN ('undertaking', 'file_review')` so any firm-defined `file_review` register stays visible; for `fee_earner`, `supervisor`, and `partner`, load `undertaking` scoped to their matters. `high_risk_matters_and_pep_register` (HRO slice) and `complaints_incidents_and_breaches` remain open on `B47`.
- **`R1064`:** In `loadHomePostFinanceMatterLookup`, resolve finance-flagged `pmsCode` values via visibility-filtered `input.pmsLinks` to `excludeMatterIds`, pass them to `listHomePartnerAttentionCddMatters`, and add `AND m.id <> ALL($N::text[])` before `COUNT(*) OVER()` and `LIMIT 6` (never leaking hidden IDs).

### 3. Permissions, isolation, barriers and staff matters

Zero new permissions. Reuses `undertaking:manage`, `register:view`, `register:run_reminders`, `matter:edit`, `matter:restricted:access`. Closure and opening-gate system reads return booleans/counts/type-IDs only, never hidden titles or IDs. Evidence routes enforce stored `purpose`, `subject_type = 'register'`, linked matter barriers, and `R844` opaque 404s.

### 4. Migration (`0034`), rollback and existing data

- **`0034_undertaking_evidence_and_rollout_expand`** (leaves `public.tenant_reminder_rollout` untouched):
  1. Widen `public.evidence_artifacts` `purpose` `CHECK` to include `'undertaking_discharge'`.
  2. Create `public.undertaking_reminder_rollout (tenant_id TEXT PRIMARY KEY, rollout_start_date DATE NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`.
  3. One-time additive update of saved `home_pages` rows in `public.tenant_module_configs` to add `undertakings_and_file_reviews` to `fee_earner`/`partner`/`supervisor` with `defaultPanelRollouts` marker (`ON` once only).
- **Rollback (`downSql`, `R1074`):** Single rule — **fails closed** (`RAISE EXCEPTION`) if any row with `purpose = 'undertaking_discharge'` exists in `public.evidence_artifacts` (evidence is never silently deleted or widened). Otherwise drops `undertaking_reminder_rollout` and restores the prior `purpose` `CHECK`. Saved `home_pages` rows stay valid under prior code.
- **Existing data:** Pre-`S2-05` discharged undertakings stay valid. Already-overdue undertakings skip reminder emails only (decision 3), still turn `overdue`, show on Home, and block closure from day 1 (decision 5).

### 5. Both hosting models & API / schema compatibility

Identical in `single_tenant` and `multi_tenant` (`SET LOCAL ROLE`, tenant `timeZone`, zero new Bicep resources). `@platform/core-api` bumps additively `2.9.0 → 2.10.0`. `registers.config.schema.json` stays backward compatible (read clamping per `R1070`).

### 6. Help and backlog changes

- **Help:** Update `src/docs/articles/registers-engine.ts`, `src/docs/articles/matters-enquiries-tasks-and-navigation.ts`, and `src/docs/articles/home-and-profile-screens.ts`.
- **Exact backlog rows (`docs/roadmap/feature-list.md`):**
  - **`12` (*Undertakings*) → `Completed`:** Unified in-TX closure/abort gate (`S2-D7`), required `'undertaking_discharge'` evidence (`S2-D8`), auto-`overdue` (preserving `varied` on forward due-date edit), owner transfer with immutable `givenByPersonId`, undertaking-only catch-up reminders incl. `leadFeeEarnerId`, core-locked rules (read-clamped), bounded Home panel (`S2-D19`). What's missing: `–`.
  - **`21` (*Matter closure*) → `Partly built`:** Unified key-date + undertaking gate (`Closed`, `Archived`, `Aborted`), `R957` opening/closure non-disclosure, SharePoint sync on profile close/reopen, `Completed` warning (`S2-D15`). Remaining: final bill, balances, deeds, closing letter.
  - **`B38` → `Partly built`:** `R957` resolved (both opening and closure gates) in `S2-05`; keep `includeRestrictedGuard` cap and optional `R954`/container tuning.
  - **`B47` → `Partly built`:** `undertakings_and_file_reviews` moved to bounded SQL query (`undertaking` + `file_review`) in `S2-05`; `high_risk_matters_and_pep_register` (HRO slice) and `complaints_incidents_and_breaches` remain on the 200-record slice.
  - **`B49` (new) → `Not started`:** *Aborting a matter that was never opened* | `–` | No route can move an unopened `Draft` or `Prospective` matter to `aborted_lost` (`updateMatterLifecycleStatusRecord` returns `MATTER_NOT_OPENED`; `resolveNextMatterStatusId` forces `prospective`/`active`; `syncHighRiskOpeningForMatterInTx` `isAborted` branch unreachable). | Add an audited abandon/abort action for unopened matters that withdraws pending `high_risk_opening` sign-offs and stops chases. | Low | Later stage | Not started |

### 7. Tests

- **`core/tests/matter-closure-s205.test.ts`** (two-tenant PG16): both routes + `Closed`/`Archived`/`Aborted` + reopen from `aborted`; `Completed` warning; hidden-only AND visible+hidden (`R957`) closure refusal; **`R957` opening gate** hidden key date/N/A; concurrent `FOR UPDATE` race across all 7 write routes (incl. matter re-link); SharePoint sync on profile close/reopen + failure resilience; engagement in-TX check; legacy closed-matter edit & `Closed -> Archived`; tampered ID & forged tenant claim.
- **`core/tests/undertakings-s205.test.ts`** (two-tenant PG16): `'undertaking_discharge'` upload/download/`R817`/missing-evidence refusal/grandfathered discharge; auto-overdue on closed matters (`R1066`); discharge/cancel/transfer allowed on closed matters (`R1066`); forward edit restores `varied` vs `open` (`R1071`); undertaking-only catch-up (already-sent urgent stage skips older stage, real `daysRemaining`, saved/per-record schedules, `R1069`); `undertaking_reminder_rollout` skips only reminders (re-arms on edit, `task-reminders` unaffected, `R1065`); owner transfer + immutable giver + no-matter undertaking; read clamping vs save refusal (`R1070`).
- **`core/tests/home-undertakings-r1064-s205.test.ts`** (two-tenant PG16): `S2-D19` bounded panel >200 records, `file_review` kept for `risk_compliance` (`R1072`), `0034` saved `home_pages` rollout + admin removal stays removed (`R1073`), viewer-filtered Admin count (`R1074`), barrier/staff filtering, and **`R1064`** partner-attention exact total with mismatched PMS code.
- **`e2e/s2-05-undertakings-and-closure.spec.ts`**: discharge with PDF, close blocked then allowed, `Completed` warning, Home undertakings panel.

### 8. Out of scope

- Handover workflow and leaver transfer (`S2-06a`, `S2-06b`).
- Aborting never-opened matters (`B49`).
- Remaining two `B47` Home register panels.
- Final bill / zero-balance / closing-letter checklist (Stage 4, item `21`).
- Second-person discharge approval (`S2-D8`).

### 9. Commits in order

1. Migration `0034`, `@platform/core-api` `2.10.0`, core-locked read-clamped `undertaking` rules & immutable `givenByPersonId`.
2. `src/server/matterClosureServices.ts`, unified closure/abort/`R957` opening gates, SharePoint sync on profile close/reopen, concurrent `FOR UPDATE` guards, engagement in-TX check.
3. `src/server/undertakingServices.ts`, evidence upload/download routes, auto-overdue (`varied` preserved), undertaking-only catch-up & `undertaking_reminder_rollout`, owner transfer.
4. `S2-D19` bounded Home panel (`undertaking` + `file_review`), viewer-filtered Admin count, and `R1064` fix.
5. Tests, E2E, Help articles, `feature-list.md` (`12`, `21`, `B38`, `B47`, `B49`), and release notes.

### 10. Risks

| Risk | Mitigation |
|---|---|
| `0034` breaks running `task-reminders` | Separate `undertaking_reminder_rollout` table (`tenant_reminder_rollout` untouched) |
| Saved `registers` override breaks reads | Clamp silently on read (`registers.undertaking_override_clamped`); refuse on save |
| Deadlock between closure and child writes | Always lock `public.matters FOR UPDATE` before child rows |
| Rollback loses discharge evidence | `downSql` fails closed if `'undertaking_discharge'` rows exist |

### 11. Owner spot check (after Stage 2 demo update)

Try closing an open matter with an open undertaking (blocked, no override), discharge it with an uploaded PDF, reopen and re-close from the matter profile (folder lock updates), check **Completed** shows a warning without blocking edits, and confirm fee earners, supervisors, and partners see open undertakings on Home.

### 12. Home benchmark (`R1104`)

Measured on identical seeded data (`createSeedStore` at fixed timestamp `2026-12-10T10:00:00.000Z`, `ANALYZE` run on both databases) across two separate worktrees and PostgreSQL databases (`a6d165b` vs final `S2-05` branch code), using 3 warmups followed by **12 alternating warm runs** per role (`a6d165b` → `head` on even rounds, `head` → `a6d165b` on odd rounds). DB time is cumulative across parallel `Promise.all` queries intercepted via `pg.Client.prototype.query`.

| Role | Actor | `a6d165b` median total (ms) | `S2-05` median total (ms) | Total delta | `a6d165b` median DB (ms) | `S2-05` median DB (ms) | DB delta | Queries (`a6d165b` → `S2-05`) |
|---|---|---|---|---|---|---|---|---|
| `partner` | `P-000001` | 88.24 | 91.30 | +3.5% | 190.77 | 200.27 | +5.0% | 311 → 312 |
| `fee_earner` | `P-000002` | 62.21 | 66.38 | +6.7% | 108.47 | 114.81 | +5.8% | 223 → 231 |
| `risk_compliance` | `P-000003` | 73.09 | 73.59 | +0.7% | 159.30 | 166.47 | +4.5% | 271 → 274 |

All three roles are well within the 15% regression threshold (+0.7% to +6.7% total wall-clock time). The earlier 148 → 248 ms figure came from 3 un-alternated runs measured at different times.
