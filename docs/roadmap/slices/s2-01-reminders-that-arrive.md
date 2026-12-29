# S2-01: Reminders that arrive (`B44`, items `8`, `9`, `32`)

| | |
|---|---|
| Backlog | `B44` (High), items `8` (*Key dates and limitation*), `9` (*Task and diary management*), `32` (*Search and notifications*) |
| Decision | Amendment to [ADR 0035](../../decisions/0035-digests-and-teams-delivery.md) (`S2-D20`) — **Accepted, 29 December 2026** |
| Stage plan | WP1, first slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-01-reminders-that-arrive`, from `develop` (`c3bd5a4`), targeting `develop` |
| Change class | Core feature + host application + infrastructure (Bicep) |
| Layer | `core/src/api/`, `core/src/domain/rbac/`, `core/src/tenancy/`, `core/src/integrations/teams/`, `core/schemas/`, `core/infra/modules/platform.bicep`, `src/domain/`, `src/server/` (new extracted modules), `src/components/`, `src/docs/articles/` |
| Size | **M** (3–4 days) |
| Depends on | – |
| Blocking manual tasks | Re-uploading the updated Microsoft Teams app package (`core/integrations/teams/app-package/manifest.json`) in the Teams Admin Center for live `keyDateEscalated` Teams alerts. Does not block build, tests or email delivery. |

### 1. What exists today (`develop` at `c3bd5a4`)

**Module headroom:** `src/server/services.ts` is at 40,962 lines against `MAX_SERVICES_TS_LINE_COUNT = 40977` (15 lines left), and `src/server/informationBarrierServices.ts` is at 6,271 lines against `6274` (3 lines left) (`src/server/__tests__/serviceModuleBoundaries.test.ts:39, 45`). Never raise these limits. New server logic goes in extracted modules (`src/server/notificationDeliveryServices.ts` and `src/server/taskReminderServices.ts`) registered in `EXTRACTED_SERVICE_MODULES` (`serviceModuleBoundaries.test.ts:18-31`).

**All four bare `putNotification` fault sites** (verified across all of `src/` and `core/src/`):

| # | Site (`file:line`) | Caller / purpose | Current `kind` | Fault |
|---|---|---|---|---|
| 1 | `src/server/services.ts:2949` | `conflictCheckOnHire` inside `savePersonRecord` (tx starts `:2873`) | `task_assigned` | Writes in-app only; default `immediate` email dropped by digest; Teams never queued |
| 2 | `src/server/services.ts:20094` | `remindTeamLeadOverdueCompliance` (tx starts `:20092`) | `task_overdue` | Writes in-app only; default `immediate` email dropped by digest; Teams never queued |
| 3 | `src/server/services.ts:25652` | `commitKeyDateDomainWritesInPostgres` (tx starts `:25618`, called from `executeKeyDateRemindersForTenant` `:27896-27904`) | `task_assigned` | Writes in-app only (**B44**); digest marks rows sent without emailing; Teams never queued |
| 4 | `src/server/informationBarrierServices.ts:5648` | `notifyUnassignedLeaverBarrierReviews` (called post-commit from `services.ts:2018`) | `general` | Works on default `daily_digest`, but drops email if user selects `immediate` and never queues Teams |

The other two non-test callers are legitimate: `src/server/storePostgresImport.ts:557` (seed importer) and `src/server/services.ts:13199` (`pushNotification`, which calls email and Teams outbox helpers).

**Key date reminders and escalations:**
- `runTenantKeyDateReminderJob` (`src/domain/keyDateReminders.ts:659-935`) creates one notification per stage transition (`:693-707` first seen, `:816-830` closer stage) and one per escalation (`:918-931`), all using `kind = 'task_assigned'`.
- **Single-recipient defect:** Lines `:695`, `:818` and `:908-919` notify only element `[0]` of `recipients` / `permittedAssignees` / `escalatedRecipients`, ignoring additional responsible or escalated people.
- **Missing `matterId` on escalations:** `src/domain/keyDateReminders.ts:918-931` omits `matterId` (unlike `:702` and `:825`). Once emailed, `email_outbox.matter_id` would be `NULL`, allowing a post-enqueue barrier to be bypassed at drain time.
- **Missing `enquiryId` on outbox enqueue:** `enqueueNotificationEmailIfImmediate` (`src/server/services.ts:12937-12956`) and `enqueueNotificationTeamsActivityIfEnabled` (`:13054-13077`) do not pass `enquiryId`, even though `checkEmailOutboxBarrierAccess` and `checkTeamsOutboxBarrierAccess` (`core/src/tenancy/outboxRepository.ts:2759-2954`) already check `enquiries` (including client barriers and `converted_matter_id`) when `enquiry_id` is populated.
- **Double-email check today:** `syncReminderForConfirmedKeyDate` (`src/domain/keyDateReminders.ts:287-495`) creates or updates the linked `Task` in memory, and `commitKeyDateDomainWritesInPostgres` (`services.ts:25634-25647`) writes it via bare `taskRepo.putTask` without emitting a `task_assigned` notification.
- **Missed days and contention:** `evaluateActiveReminderStage` (`src/domain/keyDateReminders.ts:81-118`) compares `stageDaysBefore < currentStageDaysBefore` (`:738`), jumping cleanly to the current active stage without bursting skipped stages. `executeKeyDateRemindersForTenant` (`services.ts:27745-27966`) uses `FOR UPDATE SKIP LOCKED`, retries locked candidates once after `skippedLockRetryDelayMs ?? 50`, and returns `deferDailyCompletion: true` when `skippedCount > 0` so the next hourly tick retries.

**Pre-existing bug in `executeRegisterRemindersForTenant` (`src/server/services.ts:34742-34794`):** It enqueues email and Teams inside `withTenantTransaction` with `drainImmediately: false` (the right pattern), but then calls `drainNotificationOutboxesBestEffort` at `:34788-34794` **while still inside `work`**. Because `hasActiveTenantTransaction(ctx)` is still `true`, the drain exits early at `:13108-13110`. By contrast, `executeNotificationDigestsForTenant` (`:35718-35738`) calls the drain **after** `executeControlledTenantJobRun` commits.

**Preferences and `provider: 'disabled'`:**
- `CORE_API_VERSION` is `'2.8.0'` (`core/src/api/index.ts:8`). `NotificationKind` has 13 values (`:2271-2284`). `PERMISSION_REGISTRY` has 97 keys (`11` `jobOnly`).
- `NotificationPreferencesPanel.tsx:21-81` hides `task_due_soon`, `key_date_approaching` and `credit_control_escalation`.
- `inAppEnabled` is ignored on write (`services.ts:13199`) and filtered only on read (`src/server/pageLoaders.ts:947-961`).
- `updateMyNotificationPreferences` (`src/server/services.ts:13318-13485`) enforces no locked preferences today.
- **Outbox asymmetry on `demo.json` (`integrations.email.provider: 'disabled'` at `:21`, Teams `'graph'` at `:34`):** `enqueueNotificationEmailIfImmediate` (`services.ts:12872-12874`) returns `null` when `provider === 'disabled'` (zero `pending` rows), whereas `executeNotificationDigestsForTenant` (`services.ts:35656-35675`) inserts `pending` rows even while `disabled`.
- **Task reminders:** Neither `task_due_soon` nor automated `task_overdue` reminders exist (`remindTeamLeadOverdueCompliance` is manual only). `core/schemas/tenant-config.schema.json` has no `tasks` subtree; `notifications` (`:2121-2134`) allows only `digestHourLocal`.

### 2. Design (smallest change that works)

**1. Shared delivery module (`src/server/notificationDeliveryServices.ts`).** Extract the pure transactional queueing helpers and drain wrapper so all callers—including `services.ts` and `informationBarrierServices.ts`—call one helper:
- `enqueueNotificationInTx(tx, ctx, notification, options)`: writes `upsertNotificationInTx`, checks `canRecipientReceiveNotification` (or honours `accessAlreadyVerified: true` when pre-checked by the job), passes `matterId`, `enquiryId`, `relatedMatterIds`, `targetPersonId` and `targetOrganisationId` into both `email_outbox` and `teams_activity_outbox`, enforces `S2-D20` preference clamping, and always sets `drainImmediately: false`.
- `drainNotificationOutboxesAfterCommit(ctx, tenantConfig, triggeredById)`: called **only after** `withTenantTransaction` or `executeControlledTenantJobRun` resolves.

**2. Fix all four fault sites + register-reminders drain bug.**
- Sites 1, 2 and 3 (`services.ts:2949`, `:20094`, `:25652`) and site 4 (`informationBarrierServices.ts:5648`) replace bare `putNotification` with `enqueueNotificationInTx` inside their existing transaction, followed by `drainNotificationOutboxesAfterCommit` after commit.
- Move `drainNotificationOutboxesBestEffort` in `executeRegisterRemindersForTenant` (`services.ts:34788-34794`) to run **after** `executeControlledTenantJobRun` returns.
- For site 4 (`notifyUnassignedLeaverBarrierReviews`), wrap its write in a transaction so notification and outbox rows commit atomically. **Leave `matterId`, `enquiryId` and `relatedMatterIds` off the notification, `email_outbox` and `teams_activity_outbox` rows** (counts only in the text body, per ADR 0044 Decision 15), so drain-time barrier checks never drop the review notice for a Risk & Compliance reviewer who sits outside the barrier.

**3. Key date kinds, `S2-D20` locks, matter/enquiry links and recipients.**
- Add `'key_date_escalation'` to `NotificationKind` (`CORE_API_VERSION = '2.9.0'`), `ALL_NOTIFICATION_KINDS`, `SAFE_TEAMS_ACTIVITY_TYPE_BY_KIND` (`'keyDateEscalated'`), `SAFE_TEAMS_PREVIEW_BY_KIND`, and `core/integrations/teams/app-package/manifest.json`.
- Change `key_date_approaching` default `emailFrequency` from `'daily_digest'` to `'immediate'`.
- Export `LOCKED_NOTIFICATION_PREFERENCES` from `@platform/core-api`: `inAppEnabled` locked `true` for `key_date_approaching` and `key_date_escalation`; `emailFrequency` locked `'immediate'` for `key_date_escalation`.
- Enforce the lock in three server places: reject disabling payloads in `updateMyNotificationPreferences` (`PREFERENCE_LOCKED`), ignore stored `in_app_enabled = FALSE` for locked kinds in `pageLoaders.ts:947-961`, and clamp `key_date_escalation` to `'immediate'` in both immediate enqueue and `executeNotificationDigestsForTenant`.
- In `src/domain/keyDateReminders.ts`: emit `key_date_approaching` for stage reminders and `key_date_escalation` for escalations; set `matterId: keyDate.matterId ?? null` and `enquiryId: keyDate.enquiryId ?? null` on all three emission sites (fixing escalation `:918-931`); notify **every** permitted recipient (approved scope, replacing `[0]`-only at `:695, 818, 908-919`) using per-recipient idempotency keys `keydate:<id>:stage:<stage>:person:<personId>` and `keydate:<id>:esc:<level>:person:<personId>`.
- In `NotificationPreferencesPanel.tsx`: unhide `key_date_approaching`, `key_date_escalation` and `task_due_soon`; render locked controls disabled with a plain-English note. Keep `credit_control_escalation` hidden until Stage 3/after-MVP wires it.

**4. Prevent double emails from key-date tasks.** Key-date tasks already have `task.linked_key_date_id IS NOT NULL` and are written without emitting `task_assigned`. The new `task-reminders` job strictly filters `WHERE linked_key_date_id IS NULL`, so one key date can never generate both a key-date reminder email and a task reminder email.

**5. New `task-reminders` job (`src/server/taskReminderServices.ts`).**
- Add `task:run_reminders` (`jobOnly: true`) in `core/src/domain/rbac/registry.ts`, `JobOnlyPermissionKey`, `JOB_PERMISSIONS['task-reminders']`, `scripts/run-job.ts` and `core/infra/modules/platform.bicep` (`caj-task-rem-<env>`, hourly cron `0 * * * *`, local run hour default `07:00` in `tenantConfig.timeZone`, plus `jobFailureAlertRule` description).
- **Recipients for `task_due_soon` and `task_overdue`:**
  - Assigned open tasks (`status IN ('To do', 'In progress', 'Waiting')`): union of `assigned_person_ids_json` and `assigned_person_id`, filtered through `isEligibleNotificationRecipient` (excludes leavers, archived, merged, non-employees) and `canRecipientReceiveNotification` (enforces restricted matters, active matter/client/document barriers, and personal draft enquiries).
  - Unassigned team tasks (`assigned_team_id IS NOT NULL`, no eligible person assignees): eligible leads of that team (`teams.leadIds`), each checked through `canRecipientReceiveNotification`.
  - Completely unassigned tasks (no person and no team): eligible `created_by_id` if active and permitted; otherwise skipped (no broadcast to unrelated staff).
- **Start date for `task-reminders` (no day-one burst):** Migration `0033` creates `public.tenant_reminder_rollout (tenant_id TEXT PRIMARY KEY, rollout_start_date DATE NOT NULL, recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW())` **empty**, plus `public.task_reminder_states (tenant_id, task_id, reminder_kind, recipient_person_id, due_at_snapshot, notified_at, PRIMARY KEY(...))`. Optional tenant setting: `notifications.reminderDueSoonDays` (default `2`) — no `reminderRolloutDate` setting (tests set the table row directly).
  - **First run:** If no row exists for `tenant_id`, `task-reminders` inserts `(tenant_id, localDate)` inside the transaction. Tasks with `due_at::date < rollout_start_date` are skipped for `task_overdue`. A task that became overdue on `rollout_start_date` before the first run is reminded normally; a task that crossed midnight between a late-evening deployment and the first 07:00 local run (`due_at::date = rollout_start_date - 1`) is treated as pre-rollout history and skipped — an acceptable one-time trade-off to prevent an overdue burst.
  - **Key date reminders need no start date:** Existing confirmed key dates already have `KeyDateReminderState` rows created on confirmation, and `runTenantKeyDateReminderJob` (`keyDateReminders.ts:659-935`) notifies only when a date crosses into a closer stage or next escalation threshold. Do **not** read `tenant_reminder_rollout` in `key-date-reminders`.
- **Halfway failure, double runs, missed days:** Uses `executeControlledTenantJobRun` (advisory lock + `public.job_runs`). Each task-recipient notification inserts its `task_reminder_states` row and outbox rows in the same transaction; a double run or retry after mid-sweep failure skips already-recorded rows via `ON CONFLICT DO NOTHING` and deterministic outbox `idempotency_key`. Missed days catch up cleanly because the query evaluates `due_at <= today + dueSoonDays` (for `task_due_soon`) and `due_at < today AND due_at >= rollout_start_date` (for `task_overdue`).
- **While email provider is `disabled` (demo):** Immediate emails return `null` from `enqueueNotificationEmailIfImmediate` and create zero `pending` rows. However, users on `daily_digest` or `weekly_digest` (including default `task_due_soon`) **will** have `pending` digest rows inserted by `notification-digests` (`services.ts:35656-35675`). Therefore **S2-14 (`S2-D18`) must still cancel all waiting `pending` rows with an audit entry before enabling `graph`**.

**6. Guard test against a fifth bare write.** Add `src/server/__tests__/noBareNotificationWriteGuard.test.ts` (static TypeScript AST scan across `src/` and `core/src/`) failing if any file other than `core/src/tenancy/taskWorkflowRepository.ts`, `src/server/storePostgresImport.ts` or `src/server/notificationDeliveryServices.ts` calls `putNotification`, `putNotifications` or `upsertNotificationInTx`.

### 3. Permissions, tenant isolation and barriers

- New job-only permission: `task:run_reminders` (granted to no role, including `admin`; rejected in overrides and RBAC config).
- Existing self-service permissions `notification:view_own` and `notification:manage_own_preferences` unchanged.
- **Drain-time barrier enforcement:** Escalations carry both `matterId` and `enquiryId` into `email_outbox` and `teams_activity_outbox`. If a barrier is added on a matter, on the client of an enquiry-only key date, or on a matter converted from that enquiry **after** enqueue and **before** drain, `checkEmailOutboxBarrierAccess` / `checkTeamsOutboxBarrierAccess` drops the row as `'dropped_barrier'` with zero provider call and a zero-PII audit entry.
- **Logs and audits:** Correlation ID and tenant ID only; never task titles, key date titles, subject lines, or personal data.

### 4. Migrations, rollback and existing data

- **Migration `0033_task_reminders_and_rollout_expand`** (reversible expand, Rule 8):
  - Creates **empty** `public.tenant_reminder_rollout` (`tenant_id`, `rollout_start_date`, `recorded_at`).
  - Creates `public.task_reminder_states` with indexes on `(tenant_id, task_id)` and `(tenant_id, notified_at)`.
  - **Backfills stored `key_date_approaching` preference rows:** `UPDATE public.user_notification_preferences SET in_app_enabled = TRUE, email_frequency = 'immediate', updated_at = NOW() WHERE notification_kind = 'key_date_approaching'`, preserving `digest_day_of_week` and `teams_enabled`. Needed because `NotificationPreferencesPanel.tsx` always sends `digestDayOfWeek` and `updateMyNotificationPreferences` (`src/server/services.ts:13424-13453`) wrote a `'daily_digest'` row for every hidden kind whenever a user saved settings.
  - **`down`:** Drops `task_reminder_states` and `tenant_reminder_rollout`. Intentionally leaves `user_notification_preferences` untouched because users may have edited `key_date_approaching` after upgrade and `'immediate'` is already valid under migration `0019`.
- **Existing data on deployment:** Historical `public.notifications` rows keep `kind = 'task_assigned'` untouched. Users who previously saved settings (and therefore held a stored `key_date_approaching = 'daily_digest'` row) move to `in_app_enabled = TRUE` and `'immediate'`; users who never saved settings start on the new defaults. Users who turned `task_assigned` off never inherit `'none'` on key date kinds. Pre-rollout overdue tasks do not burst on the first `task-reminders` run.

### 5. Hosting models

Identical code runs in both single-tenant (client Azure) and multi-tenant (hosted) modes. Each tenant has its own `tenant_reminder_rollout`, `task_reminder_states`, `job_runs` and outbox rows in its own database, governed by its own `tenantConfig.timeZone` and `integrations.email.provider`.

### 6. Help and backlog changes

- **`src/docs/articles/key-dates-reminders.ts`**: Update in plain British English — explain separate key date reminder and escalation settings, mandatory in-app and escalation emails, and digest choices.
- **`src/docs/articles/home-and-profile-screens.ts`**: Update notification preferences section (12 visible categories: `key_date_approaching`, `key_date_escalation` and `task_due_soon` unhidden; only `credit_control_escalation` still hidden).
- **`src/docs/articles/matters-enquiries-tasks-and-navigation.ts`**: Explain due-soon and overdue task reminders and who receives them.
- **Backlog:** Update `B44` (`Completed` on merge), items `8` and `9` (note email delivery and task reminders done; remaining Calendar Sync / Diary work still missing), and `32` (only `credit_control_escalation` still reserved).

### 7. Tests

- **New `core/tests/reminders-delivery-s201.test.ts`** (two-tenant PostgreSQL 16 + PgBouncer):
  - All 4 fault sites + `register-reminders` enqueue email and Teams inside TX and actually drain post-commit (asserting zero skipped drains).
  - Rollback atomicity: forcing failure after enqueue rolls back both notification and outbox rows.
  - **Post-enqueue barrier test:** enqueue key-date escalation while user has access → add active matter barrier (and separately: client barrier on an enquiry-only key date, and barrier on a converted matter) → drain marks rows `'dropped_barrier'` with zero sends.
  - Multi-recipient key dates (2+ responsible people) notify all permitted people and skip barred/leaver people.
  - `task-reminders`: due-soon, overdue, unassigned team task (team leads), completely unassigned task, leaver excluded, restricted matter excluded, `linkedKeyDateId` excluded (no double email), rollout watermark prevents day-one burst, double-run/retry idempotency, missed-day catch-up.
  - **Barrier review notice (`R1024`):** `notifyUnassignedLeaverBarrierReviews` writes no `matterId`, `enquiryId` or `relatedMatterIds` onto notification, email outbox or Teams outbox rows, and a Risk & Compliance reviewer **outside** the barrier still receives the count-only notice across in-app, email outbox and Teams outbox after drain.
  - **Preference backfill (`R1021`):** user saves settings before migration `0033` (producing a stored `key_date_approaching = 'daily_digest'` row with custom `digestDayOfWeek` and `teamsEnabled`), `0033` runs, and the user now has `inAppEnabled = true` and `emailFrequency = 'immediate'` with `digestDayOfWeek` and `teamsEnabled` preserved.
  - `S2-D20` locks: user with `task_assigned = 'none'` receives `key_date_approaching` and `key_date_escalation` defaults; server rejects disabling locked channels; `pageLoaders` ignores stored `in_app_enabled = FALSE`; digest/enqueue clamps stored `key_date_escalation` to `'immediate'`.
  - `provider: 'disabled'`: immediate email inserts 0 pending rows; digest inserts pending rows (documenting S2-14 expectation).
  - Two-tenant forged-claim and tampered-ID isolation across `task-reminders` and preferences.
- **New `src/server/__tests__/noBareNotificationWriteGuard.test.ts`**: fails if any 5th file calls bare `putNotification` / `upsertNotificationInTx`.
- **Update:** `core/tests/teams-digests-s029.test.ts` (14 kinds), `core/tests/infra-bicep-contract.test.ts` (`caj-task-rem-<env>`), `src/server/__tests__/actionPermissionGuard.test.ts` (`task:run_reminders`), `src/server/__tests__/serviceModuleBoundaries.test.ts` (register 2 new modules).

### 8. Out of scope

- Switching demo email from `disabled` to `graph` or cancelling existing pending rows (`S2-14`).
- Outlook calendar sync (`S2-15`) and `credit_control_escalation` (`item 40`).
- Appointments and supervisor task view (`S2-12`).
- Catch-up reminders for undertakings (`S2-05`).

### 9. Commits in order

1. `core/src/api/`, `core/src/domain/rbac/`, `core/src/integrations/teams/`, Teams manifest: add `key_date_escalation`, `LOCKED_NOTIFICATION_PREFERENCES`, `task:run_reminders`, bump `CORE_API_VERSION` to `2.9.0`, default `key_date_approaching` to `'immediate'`.
2. Migration `0033_task_reminders_and_rollout_expand` (including `key_date_approaching` backfill) + repository helpers + `tenant-config.schema.json` optional `notifications.reminderDueSoonDays`.
3. Extract `notificationDeliveryServices.ts`, fix all 4 bare `putNotification` sites, fix `register-reminders` post-commit drain, add `enquiryId` to outbox enqueue, add `noBareNotificationWriteGuard.test.ts`.
4. Update `keyDateReminders.ts` (new kinds, `matterId`/`enquiryId` on escalations, all permitted recipients) + enforce `S2-D20` locks across service/loader/digest/UI.
5. Add `taskReminderServices.ts`, register `task-reminders` CLI job and `caj-task-rem-<env>` in `platform.bicep`.
6. Tests (`reminders-delivery-s201.test.ts` + updated suites), Help articles, release notes and `feature-list.md`.

### 10. Risks

| Risk | Mitigation |
|---|---|
| First run bursts pre-existing overdue tasks | Empty `tenant_reminder_rollout` populated on first `task-reminders` run; tested explicitly |
| Post-enqueue barrier bypassed on escalation or enquiry-only key date | Populate both `matterId` and `enquiryId` on outbox rows; explicit drain-time barrier test |
| Live Teams `keyDateEscalated` rejected before manifest re-upload | `teamsEnabled` defaults to `false`; manual re-upload listed in §9 of the stage plan |
| Growing `services.ts` past its 15-line headroom | New code lives in `notificationDeliveryServices.ts` and `taskReminderServices.ts` |

### 11. Owner spot check (after WP1 deploy)

1. Open **Profile → Notifications**: confirm **Key date approaching**, **Key date escalation** and **Task due soon** are visible, and that in-app key date alerts and escalation emails cannot be turned off.
2. Turn **Task assigned to you** email off, save, reload: confirm key date settings remain unchanged.
3. Trigger a test key date reminder (or check **Administration → Email Outbox** once a digest runs) and confirm the notification and queued record appear with the right wording and no duplicate for the key date's linked task.
