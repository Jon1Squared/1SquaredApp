# S2-10: Costs updates (`14`)

| | |
|---|---|
| Backlog | `14` (*Costs updates*, part 2 of 2; marks row `14` **Completed**) |
| Decision | Accepted [ADR 0048](../../decisions/0048-correspondence-log.md) (Part B) and Accepted [ADR 0047](../../decisions/0047-estimate-history-and-phase-budgets.md); Decisions 7–10, `S2-D5`, `S2-D11` |
| Stage plan | WP3, **fifth** (last) slice built ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-10-costs-updates`, from `S2-07` and `S2-09b` |
| Change class | Core domain, core repository, migration `0039`, new scheduled job (`Bicep` + `jobOnly` permission), additive `@platform/core-api` bump, extracted host service, UI, Help |
| Layer | `core/src/api/`, `core/src/config-engine/`, `core/schemas/`, `core/src/domain/costs/`, `core/src/tenancy/`, `core/infra/`, `scripts/run-job.ts`, `src/server/costsUpdateServices.ts`, `src/server/storePostgresImport.ts`, `src/server/actionPermissions.ts`, `src/components/`, `src/docs/articles/` |
| Size | **M** (3–4 days; no split needed) |
| Depends on | `S2-07` (estimate history and client agreement state) and `S2-09b` (permanent correspondence log, manual entries, and uploads) |
| Blocking manual tasks | Product owner approves real demo wording before the Stage 2 demo check (Decision 10; built with neutral placeholder text) |

### 1. What exists today (after `S2-07`, `S2-08`, and `S2-09b`)

- **Estimates & PMS spend (`S2-07`):** `public.matter_estimate_revisions` holds versioned 1Squared ex-VAT fee estimates and caps (nullable legacy fields; `'pending_client_agreement'` on higher caps/fixed fees; `client_communicated_at` / `client_acceptance_status`). `TenantPmsRepository.getMatterFinanceSummaryRows` (`core/src/tenancy/pmsRepository.ts:2849-2930`) computes `fees_billed_pence` and `unbilled_wip_pence` dynamically. **Committed demo workbook `data/pms/1Squared_PMS_Demo_Data.xlsx` has `as_at_date = 2026-10-16` (`src/pms/pms.test.ts:31`)** — more than 14 days old relative to `2027-01-01` (`R1171`).
- **Inconsistent alert thresholds:** `75%` (`pmsRepository.ts:1020, 2338`, `HomeClient.tsx:2228, 4915`), `80%` (`attention.ts:193`, `MatterFinanceTab.tsx:289`), and `85%` (`HomeClient.tsx:3849`, `homeQueryServices.ts:1013`).
- **Client contacts:** `public.matters` stores `client_id`, `instructing_contact_id`, `billing_contact_id`, and `additional_client_ids_json`. Existing client email senders ignore `billingContactId`; `moneyOnAccountServices.ts` checks `additionalClientIds` and flags off-client emails.
- **Outbox allow-list:** `CLIENT_FACING_OUTBOX_TEMPLATE_KEYS` (`core/src/tenancy/outboxRepository.ts:279-291`) lists 11 keys; unregistered client templates fail closed as `UNRECOGNISED_OUTBOX_TEMPLATE`.
- **Scheduled jobs & Bicep:** 12 jobs (`88` permissions: `76` user + `12` `jobOnly`) in `scripts/run-job.ts:59-149`, `src/server/actionPermissions.ts:1164-1261`, `core/infra/main.bicep:117-147`, and `core/infra/modules/platform.bicep:191-202, 606-672`. `alrt-jobs-${resourceSuffix}` automatically matches any `caj-*` job.
- **Limits:** `services.ts` line cap `40977` and `EXACT_TOTAL_INCLUDE_RESTRICTED = 203` stay unchanged. New server code lives in `src/server/costsUpdateServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`).

### 2. Design — smallest change that works

#### A. Thresholds, single daily job (Decisions 7 & 8) & unified fallbacks

- **Calculation:** Active `S2-07` 1Squared ex-VAT budget (`agreed_cap_ex_vat_pence` when capped or estimate is `NULL`, else `fee_estimate_ex_vat_pence`) vs `fees_billed_pence + unbilled_wip_pence` in exact integer pence (`core/src/domain/costs/costsUpdateThresholds.ts`). When budget is `NULL` or `<= 0`, skip automatic prompts (`R1154`).
- **Configuration (`matterCosts.costsUpdates`):**
  - `thresholdPercentages`: integer array, default **`[75, 90, 100]`** (per-matter override in nullable `matters.costs_update_thresholds_json`).
  - `promptOnFixedFeeMatters`: default **`false`**; `promptOnRetainerMatters`: default **`false`**.
  - `pmsMaxAgeDaysForPrompt`: default **`14`** (skip automatic prompts when PMS data is older or missing).
  - `emailSubjectTemplate`, `emailIntroWording`, `emailClosingWording` (neutral placeholder text in `base.json`; real demo wording approved before the Stage 2 demo check per Decision 10).
- **One daily job only (Decision 7):** Dedicated scheduled job **`costs-update-prompts`** (`08:00` tenant local time, `0 * * * *` cron, `120s` timeout, ADR 0030). **No second trigger after a PMS import.**
  - New `jobOnly: true` permission **`costs_update:run_prompts`** (`88/76/12` → `89/76/13` in the 5 hardcoded test files: `rbac-core-and-overrides.test.ts:128-143`, `scheduler.test.ts:122-135`, `email-notifications-s026.test.ts:372-374`, `teams-digests-s029.test.ts:391-393`, `registers-engine-s024.test.ts:171-173`).
  - Register in `JOB_PERMISSIONS`, `REGISTERED_CLI_JOBS` (`actionPermissionGuard.test.ts:749-767`), `core/infra/main.bicep` (`enableCostsUpdatePromptsJob`), and `core/infra/modules/platform.bicep` (`caj-costs-upd-${environment}` + `alrt-jobs-${resourceSuffix}` description + `infra-bicep-contract.test.ts:357-375`).
- **Unified defaults:** Update `attention.ts:193`, `MatterFinanceTab.tsx:289`, `HomeClient.tsx:2228, 3849, 4915`, and `homeQueryServices.ts:1013` to use the first configured threshold (default `75%`). PMS `estimate_alert_pct` stays read-only reference only.

#### B. Prompt lifecycle (`R1166`, `R1167`, `R1168`, `R1169`)

- **Recipient selection:** First active employee passing `canPersonAccessMatter` (`ViewerBarrierContext`) AND holding **`finance:view_matter`** in order: `leadFeeEarnerId` → `responsiblePartnerId` → `supervisingPartnerId`. If none qualifies, leave unassigned for `finance` / `managing_partner` review without leaking matter details. Prompts create standard `public.tasks` rows (`autoTrigger: 'costs_update_prompt'`, zero pound amounts in title/body) and `'task_assigned'` notifications (no ADR 0035 change).
- **One prompt for the highest crossed threshold (`R1166`):** If spending crosses multiple thresholds at once (e.g. 50% → 95%, or first run over 100%), raise **one** `'open'` prompt for the **highest** (`90%`) and record the lower crossed thresholds as `status = 'covered_by_higher'`.
- **Falling below and rising again (`R1169`, `R1184`):** Partial unique index `uq_costs_prompts_active_or_sent` covers `(tenant_id, matter_id, estimate_revision_id, threshold_pct) WHERE status IN ('open', 'awaiting_delivery', 'completed', 'covered_by_higher', 'cancelled_closed')`. Rows in **`'resolved_below_threshold'`** are **excluded**. When spending falls below a threshold before any update is sent (e.g. 95% → 50%), transition **both** the open higher prompt (`90%`) **and** all lower `'covered_by_higher'` rows (`75%`) to `'resolved_below_threshold'`, so passing 75% again raises a new prompt (`R1184`). Add a test for 95% → 50% → 78%.
- **Estimate revision must not hide client notification (`R1167`, `R1183`):** Raise `prompt_kind = 'revision_not_notified'` **only for real revisions (`source_kind = 'revision'`)** where `client_communicated_at IS NULL` — never for `'migrated'` or `'initial'` `v1` rows, avoiding a flood across existing matters (`R1183`). Give `revision_not_notified` prompts their **own** partial unique index on `(tenant_id, matter_id, estimate_revision_id) WHERE prompt_kind = 'revision_not_notified'` (since `threshold_pct` is `NULL` and PostgreSQL treats `NULL`s as distinct in unique indexes). Sending a costs update (or recording an offline one) stamps `client_communicated_at = NOW()` and `client_acceptance_status = 'pending'` on that revision (unless already `'accepted'`).
- **Delivery-linked completion (`R1168`):** Queueing a costs update email transitions its prompt to **`'awaiting_delivery'`**. It transitions to **`'completed'`** (closing its task) **only** when `outboxDrain.ts` marks the email `'sent'`, or when an offline update is recorded. If the email ends as `dropped_allowlist`, `dropped_barrier`, `dropped_chase_stopped`, or `failed_permanent`, the prompt and its task **reopen** (`'open'`) with `last_failure_code` explaining why.

#### C. Human review, wording, recipients & joint clients (`S2-D11`, Decision 9, `R1170`)

- **Review and send:** Requires **`matter:edit`** AND **`finance:view_matter`** (plus `canPersonAccessMatter`). Shows exact figures and `pms_as_at_date`. Draft and PDF contain **only** approved firm wording, aggregate ex-VAT estimate/cap, `fees_billed`, `unbilled_wip`, `total_spend`, `%` used, `pms_as_at_date`, and optional note — **never** internal narratives, unagreed rates, write-offs, or other matters.
- **Stale-draft guard:** Inside the send transaction, recompute figures; reject with **`COSTS_UPDATE_FIGURES_CHANGED`** if the active estimate revision ID, `fees_billed_pence`, `unbilled_wip_pence`, or `pms_as_at_date` changed since drafting.
- **Outbox registration:** Add **`'costs_update.send'`** to `CLIENT_FACING_OUTBOX_TEMPLATE_KEYS` (`outboxRepository.ts:279-291`).
- **Recipients & joint clients (Decision 9, `R1170`):**
  - Default recipient is **`instructingContactId`**, then **`clientId`**. **`billingContactId` is never selected by default** because it may be a third party.
  - On **joint-client matters** (`additionalClientIds` non-empty), select **`clientId` and all `additionalClientIds` by default**, letting the sender untick any recipient.
  - Warn if `pms_matters.third_party_payer` exists or an outside address is entered (logging `offClientEmail=true` in audit). Enforce active barrier checks across every selected recipient and the matter.
- **Offline updates:** Record updates given by phone, letter, or meeting (logging a `'logged'` `correspondence_entries` row and completing the prompt immediately per `R1168`).

#### D. Zero triple storage, non-live reset (`R1162`), handover & demo workbook (`R1171`)

- **Tables (`0039_costs_updates_expand`):**
  1. `public.matter_costs_update_prompts` (sequence `'CUP'`, ID `CUP-000001`): `prompt_kind` (`'threshold' | 'revision_not_notified'`), `threshold_pct`, `status` (`'open' | 'awaiting_delivery' | 'completed' | 'covered_by_higher' | 'resolved_below_threshold' | 'cancelled_closed'`), `task_id`, `last_failure_code`.
  2. `public.matter_costs_updates` (sequence `'CU'`, ID `CU-000001`): `estimate_revision_id`, `prompt_id`, `correspondence_entry_id`, frozen numeric snapshot (`estimate_ex_vat_pence`, `spend_ex_vat_pence`, `fees_billed_pence`, `unbilled_wip_pence`, `used_pct_bps`, `pms_as_at_date`), `status` (`'draft' | 'awaiting_delivery' | 'sent' | 'failed' | 'logged_offline' | 'cancelled_closed'`).
  3. Nullable `matters.costs_update_thresholds_json`.
  - Sole permanent communication record, PDF (`'correspondence'` blob), and live delivery status stay in `public.correspondence_entries` (`category = 'costs_update'`).
- **Non-live reset (`R1162`):** `0039` creates `SECURITY DEFINER` `public.reset_non_live_costs_updates(TEXT)` in non-live databases only (`0008` pattern; raises `42501` in `_live`). `storePostgresImport.ts` calls it before clearing `correspondence` / `matters`.
- **Handover & closure:** Prompt tasks move automatically via the existing `task` participant in `HANDOVER_RECORD_PARTICIPANTS` (zero edits to `matterHandoverServices.ts` or `leaverHandoverServices.ts`; lock order unchanged). Closing/archiving/aborting a matter sets open prompts and drafts to `'cancelled_closed'` and closes tasks non-blockingly.
- **Demo workbook date (`R1171`):** Because `data/pms/1Squared_PMS_Demo_Data.xlsx` is dated **`2026-10-16`**, it exceeds `pmsMaxAgeDaysForPrompt = 14` on `2027-01-01`. Do **not** weaken the 14-day rule: automated tests seed a fresh `as_at_date` (today) alongside a negative stale-date test, and the Stage 2 demo update refreshes the demo extract's `as_at_date` to within 14 days so the owner check triggers a real prompt.

### 3. Migration, rollback, hosting models, API, Help & backlog

- **Migration `0039_costs_updates_expand`:** Additive tables, sequences `'CUP'`/`'CU'`, nullable `matters.costs_update_thresholds_json`, and non-live `public.reset_non_live_costs_updates(TEXT)`. `downSql` drops function, tables, sequences, and column.
- **Hosting models:** Identical in `single_tenant` and `multi_tenant`; adds `caj-costs-upd-${environment}` (`alrt-jobs-${resourceSuffix}`).
- **API & config schema:** `@platform/core-api` `2.14.0 → 2.15.0` (`costs_update:run_prompts` `jobOnly` permission and types). Optional `matterCosts.costsUpdates` (`tenant-config-usage.test.ts:518` green). Updates `actionPermissionGuard.test.ts:716-717` counts.
- **Help:** New article `src/docs/articles/costs-updates.ts` (registered in `src/docs/registry.ts`); update `finance-data-and-permissions.ts` and `correspondence-log.ts`.
- **Backlog (`feature-list.md` row `14` → `Completed`):** Add *"Single daily `costs-update-prompts` job (`costs_update:run_prompts`), unified `[75, 90, 100]`% defaults (fixed-fee/retainer off by default), highest-threshold single prompt (`R1166`), drop-and-re-cross re-prompting (`R1169`), revision-not-notified prompts (`R1167`), delivery-linked completion/reopen (`R1168`), instructing-contact + joint-client default recipients (`R1170`), human-reviewed wording excluding internal narratives/rates/write-offs, `COSTS_UPDATE_FIGURES_CHANGED` guard, registered `'costs_update.send'` outbox delivery, offline updates, and permanent `correspondence_entries` record (`S2-10`, `S2-D5`, `S2-D11`, ADR 0048)."* What's missing: `–`.

### 4. Tests

- **`src/domain/__tests__/costsUpdateThresholds.test.ts`:** highest-threshold collapse (`R1166`), fee bases, stale/missing PMS (`NULL`/`0` budget), draft privacy.
- **`core/tests/costs-updates-s210.test.ts`** (two-tenant PG16): tampered IDs, forged claims, barriers, staff matters, `legal_secretary` blocked (Group 2), single prompt on 50%→95% jump (`R1166`), drop-below then re-cross re-raises (`R1169`), estimate revision without client notice keeps/raises prompt and send stamps `client_communicated_at` (`R1167`), email queued=`'awaiting_delivery'`, `'sent'`=`'completed'`, dropped/failed reopens prompt+task (`R1168`), `instructingContactId`→`clientId` (never `billingContactId`) and joint clients pre-selected (`R1170`), off-client flag, `COSTS_UPDATE_FIGURES_CHANGED`, `'costs_update.send'` drain, offline update, handover moves task, closure cleanup, fresh vs stale `2026-10-16` PMS extract (`R1171`), non-live reset function (`R1162`).
- **`e2e/s2-10-costs-updates.spec.ts`**: seed fresh `today` PMS extract crossing 75%/90% (`R1171`), run daily job, confirm single 90% prompt, review and send, confirm prompt stays `'awaiting_delivery'` until drained `'sent'`, and record an offline phone update.

### 5. Out of scope

- Automatic client sending (`S2-D11`), post-PMS-import trigger (Decision 7), changing the 14-day rule (`R1171`), third-party instruction chasing (`S2-11`).

### 6. Commits in order

1. Migration `0039` (incl. non-live reset), `costsUpdateRepository.ts`, `costsUpdateThresholds.ts`, `@platform/core-api` `2.15.0`, `costs_update:run_prompts` (+ 5 test-count files), `matterCosts.costsUpdates` schema & placeholder wording, `'costs_update.send'`.
2. `costsUpdateServices.ts`, `scripts/run-job.ts`, `JOB_PERMISSIONS`, Bicep `caj-costs-upd-${environment}` + `infra-bicep-contract.test.ts`, delivery-linked prompt completion hook, closure cleanup, unified threshold read sites.
3. UI (Finance tab prompts/review/send/offline modal, Admin wording settings), `actionPermissionGuard` counts, tests, E2E, Help, `feature-list.md` row `14` → `Completed`, release notes.

### 7. Risks

| Risk | Mitigation |
|---|---|
| Demo workbook (`2026-10-16`) is older than 14 days | Tests seed fresh `today` extract; Stage 2 demo update refreshes `as_at_date` without weakening rule (`R1171`) |
| Blocked/failed email falsely closes prompt | Complete only on confirmed `'sent'` or offline log; reopen with reason otherwise (`R1168`) |
| Revision hides uncommunicated spend | Keep/raise `revision_not_notified` prompt until client told (`R1167`) |
| Billing contact emailed when third party | Default strictly to `instructingContactId` → `clientId` (+ joint clients); never `billingContactId` (`R1170`) |

### 8. Owner spot check (after Stage 2 demo update)

Approve the real demo wording (Decision 10). With demo PMS `as_at_date` refreshed within 14 days (`R1171`), run the daily job on a matter past 90%, confirm **one** prompt is raised (not 75% and 90% separately), open the draft checking instructing/joint-client defaults (not billing contact) and exact figures, send to a test address, confirm status updates only on delivery, and record an offline phone update.
