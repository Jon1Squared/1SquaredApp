# S2-10: Costs updates (`14`)

| | |
|---|---|
| Backlog | `14` (*Costs updates*, part 2 of 2; marks row `14` **Completed**) |
| Decision | Proposed [ADR 0048](../../decisions/0048-correspondence-log.md) (Part B) and Proposed [ADR 0047](../../decisions/0047-estimate-history-and-phase-budgets.md); locked Stage 2 decisions `S2-D5` and `S2-D11` |
| Stage plan | WP3, recommended **fourth** slice built (last in WP3; [stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-10-costs-updates`, from `S2-07` and `S2-09` |
| Change class | Core domain, core repository, migration `0039`, new scheduled job (`Bicep` + `jobOnly` permission), additive `@platform/core-api` bump, extracted host service, UI, Help |
| Layer | `core/src/api/`, `core/src/config-engine/`, `core/schemas/`, `core/src/domain/costs/`, `core/src/tenancy/`, `core/infra/`, `scripts/run-job.ts`, `src/server/costsUpdateServices.ts`, `src/server/actionPermissions.ts`, `src/components/`, `src/docs/articles/` |
| Size | **M** (3–4 days; no split needed) |
| Depends on | `S2-07` (1Squared estimate history and ex-VAT basis) and `S2-09` (permanent correspondence log and shared client email writer) |
| Blocking manual tasks | Product owner approval of demo costs-update wording (`stage-2-plan.md` §9) before live demo sign-off (does not block building with invented placeholder wording in `base.json`) |

### 1. What exists today (after `S2-07` and `S2-09`)

- **Estimates and PMS spend (`S2-07`):** `public.matter_estimate_revisions` holds versioned 1Squared ex-VAT fee estimates and agreed caps in `BIGINT` pence. `TenantPmsRepository.getMatterFinanceSummaryRows` (`core/src/tenancy/pmsRepository.ts:2849-2930`) computes `fees_billed_pence`, `unbilled_wip_pence`, `written_off_pence`, and `estimate_alert_pct` (`pms_matters.payload_json`, defaulting to `0.75` at `:1020, 2338`) dynamically. Import freshness lives in `pms_extract_metadata` (`as_at_date`, `imported_at`).
- **Inconsistent alert thresholds:** Three defaults remain in the codebase today: `75%` (`pmsRepository.ts:1020, 2338`, `HomeClient.tsx:2228, 4915`), `80%` (`attention.ts:193`, `MatterFinanceTab.tsx:289`), and `85%` (`HomeClient.tsx:3849`, `homeQueryServices.ts:1013`).
- **Client contact fields:** `public.matters` stores `client_id`, `instructing_contact_id`, `billing_contact_id`, and `additional_client_ids_json` (`migrations/index.ts:956-1010`), plus `public.matter_parties` (`:1012-1029`). Existing client email senders (`services.ts:38672-38699`, `moneyOnAccountServices.ts:537-608`, `services.ts:20092-20125`) ignore `billingContactId`; only `moneyOnAccountServices.ts` checks `additionalClientIds` and flags off-client emails (`isOffClientEmail`). `pms_matters.payload_json` holds `third_party_payer`.
- **Fee bases:** `MatterCostWorkBasis` (`src/domain/types.ts:1815-1820`) covers `'fixed_fee'`, `'hourly_rates'`, `'capped'`, `'conditional_fee_agreement'`, and `'damages_based_agreement'`. PMS also carries `'Retainer / Subscription'`.
- **Outbox template gate:** `CLIENT_FACING_OUTBOX_TEMPLATE_KEYS` (`core/src/tenancy/outboxRepository.ts:279-291`) lists 11 keys. Any unregistered client email template fails closed as `UNRECOGNISED_OUTBOX_TEMPLATE` (`:2828-2845`).
- **Scheduled jobs & Bicep:** `REGISTERED_CLI_JOBS` (`scripts/run-job.ts:59-149`), `JOB_PERMISSIONS` (`src/server/actionPermissions.ts:1164-1261`), `core/infra/main.bicep:117-147`, and `core/infra/modules/platform.bicep:191-202, 606-672` define 12 jobs (`88` total permissions: `76` user + `12` `jobOnly`). The single Log Analytics alert rule `alrt-jobs-${resourceSuffix}` automatically monitors any `caj-*` job.
- **Correspondence log (`S2-09`):** `enqueueClientEmailWithCorrespondenceInTx` logs client emails atomically with live delivery status, `'correspondence'` blob storage, and `is_financial_sensitive` gating.
- **Limits:** `services.ts` remains under `MAX_SERVICES_TS_LINE_COUNT = 40977` and `EXACT_TOTAL_INCLUDE_RESTRICTED = 203`. All new server code goes in `src/server/costsUpdateServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`).

### 2. Design — smallest change that works

#### A. Thresholds, triggers and unifying defaults (`S2-D5`)

- **Calculation:** Uses the active `S2-07` 1Squared ex-VAT budget (`agreed_cap_ex_vat_pence` for capped matters, otherwise `fee_estimate_ex_vat_pence`) measured against `fees_billed_pence + unbilled_wip_pence` in exact integer pence (`core/src/domain/costs/costsUpdateThresholds.ts`).
- **Configurable thresholds:** Add `matterCosts.costsUpdates` to `core/schemas/tenant-config.schema.json` and `core/src/config-engine/index.ts` with:
  - `thresholdPercentages`: integer array, default **`[75, 90, 100]`** (ascending, `1`–`500`).
  - `promptOnFixedFeeMatters`: boolean, default **`false`**.
  - `promptOnRetainerMatters`: boolean, default **`false`**.
  - `pmsMaxAgeDaysForPrompt`: integer, default **`14`** (skip automatic prompts when PMS data is older than this or missing).
  - `emailSubjectTemplate`, `emailIntroWording`, `emailClosingWording` (invented neutral placeholder wording in `base.json`; editable by `admin:access` + MFA in `tenant_module_configs`).
- **Per-matter override:** Optional nullable `costs_update_thresholds_json` on `public.matters` (added in `0039`) overrides the firm default percentages for that matter.
- **Unifying the 75% / 80% / 85% fallbacks:** Update `attention.ts:193`, `MatterFinanceTab.tsx:289`, `HomeClient.tsx:2228, 3849, 4915`, and `homeQueryServices.ts:1013` to read the first configured threshold from `matterCosts.costsUpdates.thresholdPercentages` (default `75%`). The PMS `estimate_alert_pct` value stays visible as read-only reference beside the PMS comparison only.

#### B. Who is prompted, deduplication, edge cases and fee bases

- **Recipient selection:** First active employee passing `canPersonAccessMatter` (`ViewerBarrierContext`) AND holding **`finance:view_matter`** in order: `leadFeeEarnerId` → `responsiblePartnerId` → `supervisingPartnerId`. If none qualifies (e.g. leaver or barrier), leave the prompt unassigned for `finance` / `managing_partner` review without leaking matter details.
- **Deduplication and non-repetition:** `public.matter_costs_update_prompts` enforces `UNIQUE (tenant_id, matter_id, estimate_revision_id, threshold_pct)`. A prompt at `75%` fires **once** for that estimate revision — never repeated every day.
- **When facts change:**
  - **Estimate revised (`S2-07`):** Previous revision's open prompts transition to `'superseded'` and their prompt tasks close; the new revision evaluates cleanly against its new thresholds.
  - **WIP falls below threshold:** Open un-sent prompt transitions to `'resolved_below_threshold'` (recorded once, no daily flicker).
  - **PMS data old or missing:** Skip creating automatic prompts when there is no PMS link or `pms_extract_metadata.as_at_date` exceeds `pmsMaxAgeDaysForPrompt`; show an informational notice on the Finance tab.
- **Fee bases:**
  - **Hourly / Estimate:** Prompts normally against `fee_estimate_ex_vat_pence`.
  - **Capped:** Prompts against `agreed_cap_ex_vat_pence`.
  - **Fixed fee:** Skipped by default (`promptOnFixedFeeMatters: false`) so clients are not warned about normal fixed-fee WIP; still allows manual costs updates anytime.
  - **Retainer:** Skipped by default (`promptOnRetainerMatters: false`) unless per-matter override thresholds are configured.
  - **CFA / DBA:** Prompts only if an active estimate is set on the matter.

#### C. Scheduled job (`ADR 0030`) and post-PMS-import trigger

- Add a dedicated daily scheduled job **`costs-update-prompts`** (`08:00` tenant local time, `0 * * * *` cron, `120s` timeout), matching `task-reminders` (`src/server/taskReminderServices.ts`) and `register-reminders` (`ADR 0030`). Also run the same pure sweep function right after `importPmsWorkbookToPostgres` finishes for a tenant so newly imported figures raise prompts promptly.
- **Wiring required for the new job:**
  1. New `jobOnly: true` permission **`costs_update:run_prompts`** in `PERMISSION_REGISTRY` and `@platform/core-api` (`88/76/12` → `89/76/13` across the 5 hardcoded test files: `rbac-core-and-overrides.test.ts:128-143`, `scheduler.test.ts:122-135`, `email-notifications-s026.test.ts:372-374`, `teams-digests-s029.test.ts:391-393`, `registers-engine-s024.test.ts:171-173`).
  2. `JOB_PERMISSIONS` (`actionPermissions.ts:1164-1261`) and `REGISTERED_CLI_JOBS` (`scripts/run-job.ts:59-149`), verified by `actionPermissionGuard.test.ts:749-767`.
  3. Bicep toggle `enableCostsUpdatePromptsJob` in `core/infra/main.bicep` and resource `caj-costs-upd-${environment}` in `core/infra/modules/platform.bicep` (+ update `alrt-jobs-${resourceSuffix}` description string and `core/tests/infra-bicep-contract.test.ts:357-375`).
- **Notifications (no ADR 0035 change):** Each prompt creates a standard `public.tasks` record (`autoTrigger: 'costs_update_prompt'`, **non-financial** wording with zero pound amounts in title/body) and sends a `'task_assigned'` notification via existing helpers.

#### D. Draft wording, human review, sending and stale-figure guard (`S2-D11`)

- **Never sent automatically (`S2-D11`):** Drafts always wait for a human holding **`matter:edit`** AND **`finance:view_matter`** (plus `canPersonAccessMatter`) to review, edit optional plain-text client note, and click **Send costs update** (or record an offline update).
- **Wording privacy rules:** The draft and generated PDF contain **only** approved firm wording, the current 1Squared ex-VAT estimate/cap, `fees_billed`, `unbilled_wip`, `total_spend`, percentage used, `pms_as_at_date`, and the sender's optional note. It **never** includes internal time-entry narratives, unagreed hourly rates, write-off amounts, or anything about another matter.
- **Exact figures and stale-draft guard:** The review screen shows the exact figures and `pms_as_at_date` copied into the draft. Inside the send transaction, the server recomputes current figures; if the active estimate revision ID, `fees_billed_pence`, `unbilled_wip_pence`, or `pms_as_at_date` changed since drafting, the send is refused with **`COSTS_UPDATE_FIGURES_CHANGED`** and the user refreshes the draft first.
- **Outbox template registration:** Register **`'costs_update.send'`** in `CLIENT_FACING_OUTBOX_TEMPLATE_KEYS` (`core/src/tenancy/outboxRepository.ts:279-291`) so `outbox-drain` never blocks it as `UNRECOGNISED_OUTBOX_TEMPLATE`.

#### E. Recipients, barriers, offline updates and permanent record (zero triple storage)

- **Recipient resolution:** Defaults to `billingContactId` → `instructingContactId` → `clientId`, allowing the sender to add/pick `additionalClientIds`. Shows a consent warning if `pms_matters.third_party_payer` is present or an external address is entered; flags off-client addresses in audit (`offClientEmail=true`, matching `moneyOnAccountServices.ts:606-608, 915`). Blocks send if there is no valid email address (prompting offline recording instead) or if an active barrier blocks the sender from any chosen client/matter.
- **Offline updates:** Users can record a costs update given by **phone**, **letter**, or **meeting** with date, figures snapshot, summary, and optional scanned attachment — creating a `'logged'` correspondence entry without queueing email.
- **Zero triple storage (`0039_costs_updates_expand`):**
  - `matter_estimate_revisions` (`S2-07`) holds estimate versions.
  - `public.matter_costs_update_prompts` (sequence `'CUP'`, ID `CUP-000001`) and `public.matter_costs_updates` (sequence `'CU'`, ID `CU-000001`) hold prompt state, draft review state, frozen numeric snapshot (`estimate_ex_vat_pence`, `spend_ex_vat_pence`, `fees_billed_pence`, `unbilled_wip_pence`, `used_pct_bps`, `pms_as_at_date`), `estimate_revision_id`, and `correspondence_entry_id`.
  - `public.correspondence_entries` (`S2-09`, `category = 'costs_update'`, `is_financial_sensitive = TRUE`) holds the sole permanent communication record, generated PDF (`storage_mode = 'correspondence_blob'`), and live email delivery status.
- **Handover and matter closure:** Because prompts use standard `public.tasks` rows, interactive and leaver handovers move them automatically through the existing `task` participant in `HANDOVER_RECORD_PARTICIPANTS` — **zero edits** to `matterHandoverServices.ts` or `leaverHandoverServices.ts`, and canonical lock order stays untouched. Closing, archiving, or aborting a matter transitions open prompts and drafts to `'cancelled_closed'` and closes prompt tasks non-blockingly.

### 3. Migration, rollback, hosting models, API, Help & backlog

- **Migration `0039_costs_updates_expand`:** Adds `public.matter_costs_update_prompts`, `public.matter_costs_updates`, sequences `'CUP'` and `'CU'`, and nullable `matters.costs_update_thresholds_json`. Existing matters start with zero prompts or updates. `downSql` drops both tables, sequences, and the nullable column; correspondence entries already logged in `S2-09` remain intact.
- **Hosting models:** Identical in `single_tenant` and `multi_tenant`; adds one Bicep Container Apps Job (`caj-costs-upd-${environment}`), automatically covered by `alrt-jobs-${resourceSuffix}`.
- **API & config schema:** `@platform/core-api` bumps additively `2.14.0 → 2.15.0` (`costs_update:run_prompts` `jobOnly` permission and types). Adds optional `matterCosts.costsUpdates` section (`tenant-config-usage.test.ts:518` green). Updates `actionPermissionGuard.test.ts:716-717` counts for new costs-update actions.
- **Help:** New article `src/docs/articles/costs-updates.ts` (registered in `src/docs/registry.ts`); update `src/docs/articles/finance-data-and-permissions.ts` and `src/docs/articles/correspondence-log.ts`.
- **Backlog (`docs/roadmap/feature-list.md` row `14` → `Completed`):** Add *"Automated threshold prompts (`costs-update-prompts` job + post-PMS-import sweep) measuring 1Squared ex-VAT estimate/cap against `fees_billed + unbilled_wip` with unified `[75, 90, 100]`% defaults, per-matter overrides, deduplication, human-reviewed draft wording excluding internal narratives/unagreed rates/write-offs, stale-figure send guard, multi-client/billing-contact/off-client handling, registered `'costs_update.send'` outbox delivery, offline phone/letter recording, and permanent `correspondence_entries` logging (`S2-10`, `S2-D5`, `S2-D11`, ADR 0048)."* What's missing: `–`.

### 4. Tests

- **`src/domain/__tests__/costsUpdateThresholds.test.ts`** (unit): threshold evaluation, fixed-fee/capped/retainer/CFA/DBA rules, stale/missing PMS handling, draft privacy (no narratives/rates/write-offs).
- **`core/tests/costs-updates-s210.test.ts`** (two-tenant PG16): tampered IDs, forged claims, active matter and client barriers, staff matters, non-finance exclusion (`legal_secretary` cannot draft/send/view), prompt deduplication and revision superseding, WIP drop resolution, `costs-update-prompts` job idempotency, `COSTS_UPDATE_FIGURES_CHANGED` stale-draft refusal, `'costs_update.send'` outbox drain (zero `UNRECOGNISED_OUTBOX_TEMPLATE`) & linked `correspondence_entries` status sync, multi-client & billing contact resolution, off-client audit flag, offline phone/letter recording, interactive/leaver handover moves prompt task, closure cleanup.
- **`e2e/s2-10-costs-updates.spec.ts`**: import PMS data crossing 75%, verify prompt task created, draft and review wording, send costs update, verify permanent correspondence log entry with queued/sent status, and log an offline phone update.

### 5. Out of scope

- Automatic client sending (`S2-D11`), third-party instruction chasing (`S2-11`).
- Replacing the demo placeholder wording before product owner approval.

### 6. Commits in order

1. Migration `0039`, `costsUpdateRepository.ts`, `costsUpdateThresholds.ts`, `@platform/core-api` `2.15.0`, `costs_update:run_prompts` (+ 5 test-count files), `matterCosts.costsUpdates` schema & `base.json` placeholders, `'costs_update.send'` registration.
2. `src/server/costsUpdateServices.ts`, `scripts/run-job.ts`, `JOB_PERMISSIONS`, Bicep `caj-costs-upd-${environment}` + `infra-bicep-contract.test.ts`, post-PMS-import trigger, closure cleanup, unified threshold read sites.
3. UI (Finance tab prompts/draft/review/send/offline modal, Admin wording settings), `actionPermissionGuard` counts, tests, E2E, Help articles, `feature-list.md` row `14` → `Completed`, release notes.

### 7. Risks

| Risk | Mitigation |
|---|---|
| New client email blocked by outbox allow-list | Register `'costs_update.send'` in `CLIENT_FACING_OUTBOX_TEMPLATE_KEYS` in Commit 1 with drain test |
| Stale figures sent to client after WIP import | In-TX `COSTS_UPDATE_FIGURES_CHANGED` check rejects mismatched estimate, spend, or `pms_as_at_date` |
| Sensitive narratives or unagreed rates leak in draft | Pure draft builder pulls strictly approved wording + aggregate numeric totals only |
| Prompt leaks matter details to barred or non-finance user | Recipient check enforces `ViewerBarrierContext` + `finance:view_matter`; task wording holds zero `£` figures |

### 8. Owner spot check (after Stage 2 demo update)

Review the demo costs-update wording, inspect a matter past 75% of its 1Squared estimate, confirm a prompt task was raised (and not duplicated on a second run), open the draft to verify exact figures and date with no internal narrative, send to a test address, check the Correspondence tab shows the permanent record, and record an offline phone update.
