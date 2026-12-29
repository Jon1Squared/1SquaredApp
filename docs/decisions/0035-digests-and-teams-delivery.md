# ADR 0035: Notification Digests, Per-User Channel Preferences and Microsoft Teams Activity Feed Delivery

- **Date:** 2026-11-15
- **Status:** Accepted
- **Roadmap:** Stage 0 decision D11, slice S0-29 (`docs/roadmap/stage-0-plan.md`); backlog item 32 (*Search and notifications*)
- **Amends:** [ADR 0027](./0027-email-sender-interface.md), point 5 ("Teams delivery comes later")
- **Related:** [ADR 0018](./0018-two-identity-authentication-model.md) (per-capability app registrations), [ADR 0027](./0027-email-sender-interface.md) (one `EmailSender` interface with per-tenant adapters), [ADR 0030](./0030-tenant-aware-scheduler.md) (tenant-aware scheduler)

## Context

In-app notifications are persisted in `public.notifications`, and [ADR 0027](./0027-email-sender-interface.md) defines `EmailSender` (`S0-26`) for transactional email delivery. However:

1. **No per-user channel or frequency preferences exist.** Users cannot choose per notification kind whether they want in-app only, immediate email, a daily or weekly email digest, or Microsoft Teams activity feed notifications.
2. **No digest scheduler exists.** Without a daily/weekly digest job, users who prefer batched summaries over individual emails have no delivery mechanism.
3. **ADR 0027 point 5 deferred Microsoft Teams delivery ("Teams delivery comes later").** Backlog item 32 (*Search and notifications*) and slice `S0-29` bring Microsoft Teams activity feed notifications and daily/weekly digests into Stage 0C ("Make it shared").

Under the Platform Architecture Standard:
- Background jobs must obey [ADR 0030](./0030-tenant-aware-scheduler.md) (`guardedJob`, job-only permissions, `pg_try_advisory_xact_lock`, `public.job_runs` idempotency or the recorded `outbox-drain` variant in [ADR 0027 §6.4](./0027-email-sender-interface.md), correlation ID and tenant ID in structured logs, and no client content or personal data in logs).
- Non-live environments (`environment !== 'live'`) must never send notifications (email or Teams) to real recipients outside an explicit per-tenant allow-list, and no personal identifiers or Entra Object IDs may be committed to configuration files.
- Staff-matter confidentiality (`isStaffMatter` restricted to `restrictedAccessUserIds`, Architecture Standard section 7) and ethical walls (`B12`) must be re-checked at digest assembly and delivery time, in case a user was removed from `restrictedAccessUserIds` after an in-app notification was created.

## Decision

### 1. Per-user notification preferences (`public.user_notification_preferences`)

A forward + down per-tenant migration adds `public.user_notification_preferences`:

- **Primary key:** `(tenant_id, person_id, notification_kind)` where `notification_kind` is a validated `NotificationKind` key (`'task_assigned'`, `'team_task_arrived'`, `'task_comment'`, `'enquiry_assigned'`, `'task_due_soon'`, `'task_overdue'`, `'approval_requested'`, `'approval_decided'`, `'key_date_approaching'`, `'credit_control_escalation'`, `'register_review_assigned'`, `'general'`, preserving all 5 existing live kinds alongside the 7 new kinds).
- **Columns:**
  - `in_app_enabled BOOLEAN NOT NULL DEFAULT TRUE`
  - `email_frequency TEXT NOT NULL DEFAULT 'daily_digest'` (`'off' | 'immediate' | 'daily_digest' | 'weekly_digest'`)
  - `teams_enabled BOOLEAN NOT NULL DEFAULT FALSE`
  - `digest_day_of_week SMALLINT NOT NULL DEFAULT 1` (`1` = Monday through `5` = Friday for `'weekly_digest'`)
  - `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`
- **Defaults (`S4`, confirmed by the product owner on 15 November 2026):** When a user has no row for a `NotificationKind`, the core resolver applies deterministic defaults (`in_app_enabled: true`, `email_frequency: 'daily_digest'` for routine reminders and `'immediate'` for urgent approvals/escalations, `teams_enabled: false`). Keeping a daily email digest as the out-of-the-box default was confirmed by the product owner on 15 November 2026; the Help & documentation page for notifications (`S0-26` / `S0-29`) must explain clearly how users can change their frequency or switch to in-app only (`'off'`).
- **Self-service and RBAC:**
  - Any authenticated user can read and update their own notification preferences via `getMyNotificationPreferencesAction` (`'notification:view_own'`) and `updateMyNotificationPreferencesAction` (`'notification:manage_own_preferences'`, self-only check `ctx.actorPersonId === targetPersonId` in the server action).
  - Preferences are read inside the same tenant-scoped PostgreSQL transaction when creating notifications or assembling digests.

### 2. Daily and weekly digest job (`notification-digests`)

Following [ADR 0030](./0030-tenant-aware-scheduler.md):

1. **Job guard and job-only permission:**
   - The job runs through `guardedJob('notification-digests', handler)` with `JOB_PERMISSIONS['notification-digests']` (`src/server/actionPermissions.ts:706-768`) requiring `'notification:send_digests'`.
   - `'notification:send_digests'` is registered in `PERMISSION_REGISTRY` (`core/src/domain/rbac/registry.ts`) with `jobOnly: true`. It is granted to **no role** in `DEFAULT_RBAC_ROLES` (including `'admin'`), and `resolvePersonPermissionSet`, `updatePersonPermissionOverrides`, and `updateTenantRbacConfig` reject any `jobOnly` permission so no interactive user can ever acquire or invoke it.
   - `guardedJob` builds a synthetic `TenantContext` with `sub: 'system:notification-digests'`, `roles: []`, and `mfaVerified: false`.
2. **Time-zone-aware schedule and idempotency (`public.job_runs`):**
   - In Azure Container Apps, `caj-ntf-dig-<env>` runs on an hourly cron (`0 * * * *`) and evaluates `tenantConfig.timeZone` (default `'Europe/London'`).
   - It acts only when the tenant's local wall-clock hour is at or after `tenantConfig.notifications.digestHourLocal` (default `8`, i.e. 08:00 local time across both GMT and BST) on a working day, and has not yet completed for `(tenantId, localDateIso)`.
   - Inside `withTenantTransaction`, the job acquires `pg_try_advisory_xact_lock(hashtext('notification-digests:' || tenantId))` and claims `idempotencyKey = 'notification-digests:' || tenantId || ':' || localDateIso` in `public.job_runs`. If already `'succeeded'` (or `'running'` in another worker), it exits cleanly as a no-op (`skippedAlreadySucceeded: true`).
3. **Digest assembly and staff-matter re-verification:**
   - For each active person in the tenant who has undigested notifications (`digest_sent_at IS NULL`) and a preference of `'daily_digest'` (or `'weekly_digest'` when the local day of week matches `digest_day_of_week`):
     - If a notification links to a matter (`matter_id IS NOT NULL`), the job re-verifies inside the transaction that the recipient still has access to that matter (checking `isStaffMatter`, `hasEthicalWall`, and `restrictedAccessUserIds`). Any notification for a matter the recipient can no longer view is excluded from the digest and marked suppressed.
     - The job writes one `OutgoingEmail` row to `public.email_outbox` (`template_key = 'notification-digest-daily'` or `'notification-digest-weekly'`, `idempotency_key = 'digest:' || tenantId || ':' || personId || ':' || localDateIso`), sets `digest_sent_at = NOW()` on the included `public.notifications` rows, and writes an `audit_entries` row (`action = 'notification-digest-queued'`, recording only `recipientPersonId`, `itemCount`, and `correlationId` — never subject lines or body text) in the **same transaction** as marking `public.job_runs.status = 'succeeded'`.
   - Post-commit, the job triggers a best-effort pass of the shared `outbox-drain` processor (with the scheduled `outbox-drain` job handling retries).

### 3. Microsoft Teams activity feed adapter (`TeamsNotifier`)

Amending [ADR 0027](./0027-email-sender-interface.md) point 5:

1. **Core interface (`@platform/core-api`) and recipient resolution (`R491`):**
   ```ts
   export interface OutgoingTeamsActivity {
     readonly recipientPersonId: string;
     readonly activityType: string;
     readonly previewText: string;
     readonly templateParameters: ReadonlyArray<{ name: string; value: string }>;
     readonly deepLinkPath: string;
     readonly correlationId: string;
   }

   export interface TeamsSendResult {
     readonly status: 'sent' | 'dropped_not_allow_listed' | 'dropped_unbound' | 'disabled';
     readonly providerRequestId?: string;
   }

   export interface TeamsNotifier {
     sendActivity(ctx: TenantContext, activity: OutgoingTeamsActivity): Promise<TeamsSendResult>;
   }
   ```
   - Callers pass the internal **`recipientPersonId`** (`P-xxxxxx`), never an Entra Object ID from configuration.
   - Inside core, the dispatcher resolves the recipient's `Person` record from the tenant database (`TenantPartyRepository`) to obtain their bound `entraObjectId` (for Graph `POST /users/{entraObjectId}/teamwork/sendActivityNotification`) and verified email address(es). If the person has no bound `entraObjectId`, delivery returns `{ status: 'dropped_unbound' }` without calling Graph.
2. **Per-tenant configuration (`integrations.teams`) and credential caching (`R491`, `R493`):**
   Additive schema addition in `core/schemas/tenant-config.schema.json`:
   ```json
   "teams": {
     "provider": "'disabled' | 'dev_catcher' | 'graph'",
     "teamsAppId": "string (optional catalog/external app ID)",
     "graph": {
       "tenantId": "string (UUID)",
       "clientId": "string (UUID)",
       "certificateVaultRef": "kv://<vault>/<secret>",
       "certificateThumbprint": "string (40-char hex SHA-1)"
     },
     "recipientAllowList": ["string (@domain suffix or P-xxxxxx personId; never OIDs or personal emails)"],
     "recipientAllowListVaultRef": "kv://<vault>/<secret> (optional; exact allowed emails)"
   }
   ```
   - Defaults to `provider: 'disabled'`.
   - Dedicated Entra app registration per [ADR 0018](./0018-two-identity-authentication-model.md) (for demo: client ID `76474047-ac1f-49ee-83f3-5a2a58c2b3f8`, separate from web sign-in and email).
   - Uses certificate authentication from Key Vault (`certificateVaultRef` validated by `assertTenantOwnsKeyVaultSecretRef`), never client secrets, and acquires tokens via the same `GraphAppTokenProvider` named-exception access-token-only cache specified in [ADR 0027 §7.2](./0027-email-sender-interface.md) (keyed by `(tenantId, entraTenantId, clientId, certificateThumbprint, scope)`, never caching private keys, and verified with two-tenant token isolation tests).
   - Calls Microsoft Graph `POST /users/{entraObjectId}/teamwork/sendActivityNotification` with application permission `TeamsActivity.Send`.
3. **Non-live allow-list enforced in core before any adapter runs (`R491`):**
   - Exactly like `EmailSender`, committed configuration files (`demo.json`, `dev.json`, `test.json`) never contain personal email addresses or Entra Object IDs (Rule 5): `integrations.teams.recipientAllowList` holds `@domain` suffixes (e.g. `["@1squared.co.uk"]`) or `P-xxxxxx` person IDs, and exact allowed emails may be supplied through `recipientAllowListVaultRef` (`assertTenantOwnsKeyVaultSecretRef`).
   - When `environment !== 'live'`, the core `TeamsNotifier` wrapper checks the allow-list **before** calling `dev_catcher` or `graph`:
     - **Fail closed:** If the combined allow-list (`recipientAllowList` + `recipientAllowListVaultRef`) is empty, or if `recipientAllowListVaultRef` is configured and unreadable/invalid, **nothing is sent** (all notifications are blocked before any adapter runs, audited/logged with counts and error codes only).
     - Matching is performed by the recipient's `recipientPersonId` or verified database email address (never by an OID typed into configuration). If the recipient is not matched, the core wrapper drops the notification, writes an `audit_entries` row (`action = 'teams-notification-dropped-allowlist'`), and returns `{ status: 'dropped_not_allow_listed' }` without calling the adapter.
4. **Transactional outbox (`public.teams_activity_outbox`), shared `outbox-drain` job, and content scrubbing (`R492`, `R494`, `S3`):**
   - Teams activity notifications are written to `public.teams_activity_outbox` (with `(tenant_id, idempotency_key)` uniqueness, `status`, `attempt_count`, `next_attempt_at`, `claimed_at`, `claim_token`, `last_error_code`, and `content_scrubbed_at`) inside the domain transaction so no external HTTP call ever runs inside an open database transaction.
   - `public.teams_activity_outbox` is drained post-commit and on a 5-minute retry schedule (`*/5 * * * *`) by the **shared `outbox-drain` job** (`caj-outbox-drain-<env>`, `guardedJob('outbox-drain', ...)`, job-only permission `'notification:drain_outbox'`, recorded [ADR 0030](./0030-tenant-aware-scheduler.md) variant) described in [ADR 0027 §6.4](./0027-email-sender-interface.md), including `FOR UPDATE SKIP LOCKED` claiming, 5-minute stale `'sending'` reclamation, `failed_permanent` transition + `audit_entries` + Application Insights telemetry alert after `maxAttempts` (`5`), and **at-least-once** external Graph delivery semantics.
   - At the end of each `outbox-drain` tenant pass, terminal `teams_activity_outbox` rows older than `integrations.email.outboxContentRetentionDays` (`default: 30`) have `preview_text` and `template_parameters_json` scrubbed (`NULL` / `'[]'::jsonb`, `content_scrubbed_at = NOW()`), preserving delivery metadata and audit entries.
   - Logs and `audit_entries` record only `correlationId`, `tenantId`, `outboxId`, `activityType`, and `status` — never preview text, parameter values, or personal data.

## Alternatives Considered

- **Send digests or Teams notifications directly inside interactive server actions.** Rejected: external HTTP calls inside a database transaction hold row locks and cannot be rolled back if the transaction later fails.
- **Share one Entra app registration between Email (`Mail.Send`) and Teams (`TeamsActivity.Send`).** Rejected: violates [ADR 0018](./0018-two-identity-authentication-model.md) least-privilege separation of duties.
- **Check non-live allow-lists inside individual adapters (`graph`, `dev_catcher`), or commit user OIDs/emails in config.** Rejected: enforcing `recipientAllowList` + `recipientAllowListVaultRef` in core by person ID / verified email (and `@domain` entries) before invoking any adapter prevents PII/OIDs in git and guarantees every adapter obeys the exact same fail-closed safety invariant.

## Consequences

- Backlog item 32 (*Search and notifications*) has a complete, tenant-isolated, testable architecture for per-user channel preferences, daily/weekly digests, and Teams activity feed notifications in `S0-29`.
- Live Microsoft Graph Teams delivery in the demo tenant requires two manual steps by the owner in the Microsoft Teams Admin Center / Entra portal (uploading the Teams app manifest declaring `activityTypes` and granting `TeamsActivity.Send` on app `76474047-ac1f-49ee-83f3-5a2a58c2b3f8`). Those are tracked as manual setup blockers for live verification only; all unit, two-tenant isolation, allow-list, and `dev_catcher` / mock Graph contract tests run in CI without them.

## Amendment (2026-12-29) — Key date notification kinds and non-disableable alerts (S2-D20)

- **Status:** **Accepted, 29 December 2026**
- **Roadmap:** Stage 2 decision `S2-D20`, slice `S2-01`, backlog items `8`, `32` and `B44`.

### Context

Key date reminders and unacknowledged escalations currently emit in-app notifications under `kind = 'task_assigned'` (`src/domain/keyDateReminders.ts:693-707, 816-830, 918-931`). Because they share the `"Task assigned to you"` setting, a user who turns `task_assigned` emails off also silences limitation-date reminders and escalations. In addition, `key_date_approaching` is defined in `@platform/core-api` and `DEFAULT_NOTIFICATION_PREFERENCES_BY_KIND` (`core/src/tenancy/outboxRepository.ts:80, 109`), but hidden in the preferences screen (`src/components/NotificationPreferencesPanel.tsx:21-81`).

Note on terminology: migration `0019` (`core/src/tenancy/migrations/index.ts:2648-2660`) and the runtime validator enforce `email_frequency IN ('immediate', 'daily_digest', 'weekly_digest', 'none')`. This amendment uses `'none'` (referred to informally as `'off'` in the original 2026-11-15 text).

### Decision

1. **Dedicated notification kinds.** Key date alerts stop reusing `task_assigned`:
   - **`key_date_approaching`** (existing key, unhidden in the UI) is used for staged key date reminders (approaching and past-due stages). Its default changes from `'daily_digest'` to **`inAppEnabled: true`, `emailFrequency: 'immediate'`, `teamsEnabled: false`** so key date reminders arrive promptly out of the box. Users may change `emailFrequency` (`'immediate'`, `'daily_digest'`, `'weekly_digest'`, or `'none'`) and toggle `teamsEnabled`.
   - **`key_date_escalation`** (new key) is used for unacknowledged key date escalations. Its default is **`inAppEnabled: true`, `emailFrequency: 'immediate'`, `teamsEnabled: false`**. Users may toggle `teamsEnabled` only.

2. **Server-enforced mandatory channels.**
   - `inAppEnabled` is permanently locked to `true` for both `key_date_approaching` and `key_date_escalation`.
   - `emailFrequency` is permanently locked to `'immediate'` for `key_date_escalation`.
   - Disabling a control on the settings screen is not sufficient. The lock is enforced in three server layers:
     1. `updateMyNotificationPreferences` (`src/server/services.ts:13318-13485`) rejects any update payload that attempts to set a locked channel to a disallowed value (`PREFERENCE_LOCKED` validation failure) before writing to PostgreSQL.
     2. `loadShellContext` (`src/server/pageLoaders.ts:947-961`) ignores any stored `in_app_enabled = FALSE` row for locked kinds when filtering the in-app notification bell.
     3. `enqueueNotificationEmailIfImmediate` and `executeNotificationDigestsForTenant` clamp effective `emailFrequency` to `'immediate'` for `key_date_escalation` regardless of any stored database row.
   - `NotificationPreferencesPanel` unhides both kinds; locked controls render checked/fixed and disabled with a plain-English explanation.

3. **Existing users who saved settings or turned `"Task assigned to you"` off.**
   - `public.user_notification_preferences` is keyed by `(tenant_id, person_id, notification_kind)`, and `getNotificationPreference` (`core/src/tenancy/outboxRepository.ts:1841-1925`) falls back to `DEFAULT_NOTIFICATION_PREFERENCES_BY_KIND[kind]` only when no row exists for that exact kind.
   - `NotificationPreferencesPanel.tsx` always sends `digestDayOfWeek` when saving, and `updateMyNotificationPreferences` (`src/server/services.ts:13424-13453`) then upserts a row for **every** kind in `ALL_NOTIFICATION_KINDS`, hidden ones included. Any user who has ever saved their notification settings therefore already has a stored `key_date_approaching` row set to `'daily_digest'`.
   - **Migration `0033` backfill:** update existing `public.user_notification_preferences` rows where `notification_kind = 'key_date_approaching'` to `in_app_enabled = TRUE, email_frequency = 'immediate', updated_at = NOW()`, keeping `digest_day_of_week` and `teams_enabled` unchanged. This is safe because the settings screen never offered `key_date_approaching`.
   - **Rollback (`down`):** `0033`'s `down` migration drops the new tables created by `0033`, and intentionally leaves `user_notification_preferences` rows untouched because users may have edited `key_date_approaching` after upgrade and `'immediate'` is already valid under migration `0019`'s `CHECK` constraint.
   - Users who have never saved settings have no stored row for either `key_date_approaching` or `key_date_escalation` and start on the new defaults (`inAppEnabled: true`, `emailFrequency: 'immediate'`). Users who previously turned `task_assigned` off never inherit `'none'` or `in_app_enabled = FALSE` onto key date kinds.

4. **Notifications already saved under the old kind (`task_assigned`).**
   - Historical `public.notifications` rows written with `kind = 'task_assigned'` remain unchanged as audit and inbox records; no destructive rewrite is performed.
   - Rows already processed by `notification-digests` keep `digest_sent_at` stamped. Any pre-upgrade row still holding `digest_sent_at IS NULL` is handled once on the next digest run under the user's `task_assigned` preference (`'immediate'` is stamped without emailing; `'daily_digest'` or `'weekly_digest'` is digested once). All newly emitted key date reminders and escalations use `key_date_approaching` and `key_date_escalation`.

5. **How digests and Teams alerts treat the new kind.**
   - **Email digests (`notification-digests`):**
     - `key_date_approaching` honours the user's chosen frequency. `'immediate'` is queued on creation and stamped by the digest without re-emailing; `'daily_digest'` and `'weekly_digest'` batch undigested items after in-transaction matter, enquiry and barrier re-checks; `'none'` is stamped without emailing.
     - `key_date_escalation` is always clamped to `'immediate'`, so its email is queued immediately inside the reminder transaction and drained post-commit; the digest stamps `digest_sent_at` without sending a second copy.
   - **Microsoft Teams alerts (`CoreTeamsNotifier`):**
     - `SAFE_TEAMS_ACTIVITY_TYPE_BY_KIND` and `SAFE_TEAMS_PREVIEW_BY_KIND` (`core/src/integrations/teams/scrubber.ts:19-58`) are typed `Record<NotificationKind, string>`, so `key_date_escalation` receives an explicit entry (`activityType: 'keyDateEscalated'` with zero-PII preview text).
     - `INTERNAL_OUTBOX_TEMPLATE_KEYS` (`core/src/tenancy/outboxRepository.ts:271-275`) derives `notification.<kind>` automatically from `ALL_NOTIFICATION_KINDS`.
     - `core/integrations/teams/app-package/manifest.json` adds the `keyDateEscalated` entry under `activityTypes` (`keyDateApproaching` is already declared). Live Graph Teams delivery for `keyDateEscalated` requires a manual Teams app package re-upload in the Microsoft Teams Admin Center; until then, `teamsEnabled` defaults to `false` and unit/mock tests cover the new activity type.

6. **Public API compatibility, migration backfill and version bump.**
   - Adding `'key_date_escalation'` to `NotificationKind` (alongside exported locked-preference metadata and the new `task:run_reminders` job-only permission in `S2-01`) is an **additive, backward-compatible** change under Architecture Rule 7.
   - `CORE_API_VERSION` (`core/src/api/index.ts:8`) bumps from **`2.8.0` to `2.9.0`** (minor version bump; existing `^2.0.0` extension manifests remain compatible).
   - Migration `0033` includes the targeted `key_date_approaching` preference backfill described in point 3 above.
