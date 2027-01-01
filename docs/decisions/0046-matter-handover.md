# ADR 0046: Matter Handover Workflow, Ownership Controls and Extended Leaver Transfer (`S2-06a`, `S2-06b`)

- **Date:** 2026-12-31
- **Status:** Accepted (31 December 2026; implementation corrections `R1106`–`R1116` applied 1 January 2027)
- **Roadmap:** Stage 2 Work Package 2, slices `S2-06a` ([docs/roadmap/slices/s2-06a-interactive-handover.md](../roadmap/slices/s2-06a-interactive-handover.md)) and `S2-06b` ([docs/roadmap/slices/s2-06b-leaver-handover.md](../roadmap/slices/s2-06b-leaver-handover.md)); Stage 2 decisions `S2-D9`, `S2-D10` and `S2-D14`; backlog item `13` (*Matter transfer*)
- **Builds on:** [ADR 0014](./0014-staff-matter-access-by-permission.md) (staff matters), [ADR 0025](./0025-permission-enforcement-pattern.md) (permission enforcement), [ADR 0028](./0028-tenant-database-and-repositories.md) (tenant databases and repositories), [ADR 0032](./0032-registers-engine.md) (registers engine and undertaking owner transfer), [ADR 0044](./0044-information-barriers.md) (information barriers, Decisions 13 & 15 and staff-matter handover amendment)

---

## 1. Context

At `develop` (`a6d165b`), matter ownership changes happen in two disconnected ways:

1. **Direct edits on the matter form (`saveMatterRecord`, `src/server/services.ts:6759-6779`):** Checks `matter:reassign_ownership` only for `owningDepartmentId` and `owningTeamId`, omits `config: { rbac: matterRbacConfig }`, and runs under `if (existing)` (blocking drafts and prospective matters too). Fee earner, responsible partner, and supervising partner changes require only `matter:edit`.
2. **Bulk leaver reassignment (`reassignLeaverOwnedRecords`, `src/server/services.ts:1634-2047`):** Moves `responsiblePartnerId`, `supervisingPartnerId`, and `leadFeeEarnerId` on **all** matters (including closed, archived, and aborted), moves open tasks and open enquiries, and syncs SharePoint permissions for restricted matters only. It skips `teamMemberIds`, `relationshipPartnerId`, `recordOwnerId`, `register_records` (including undertakings), `key_dates`, `quotes`, and ordinary-matter SharePoint sync, and adds `toEmployeeId` to `restrictedAccessUserIds` on unbarriered staff matters without checking whether `toEmployeeId` is the person the matter is about.

Stage 2 decisions `S2-D9`, `S2-D10`, and `S2-D14`, plus the product owner's 31 December 2026 decisions, require splitting delivery into **`S2-06a`** (permissions and interactive handover) and **`S2-06b`** (unified leaver handover), with strict non-leaking barrier, staff-matter, and approval-history guarantees.

---

## 2. Decision

### 2.1 Roles covered and ownership rules (`S2-D10`, `S2-D14`)

- A matter handover covers **`leadFeeEarnerId`**, **`responsiblePartnerId`**, and **`supervisingPartnerId`**. One handover may transfer one, two, or all three roles held by `from_person_id`, plus an optional swap of `from_person_id` to `to_person_id` in `opening_record_json.teamMemberIds`.
- **`teamMemberIds` stays on `matter:edit`:** Changing `opening_record_json.teamMemberIds` does **not** require `matter:reassign_ownership`, so fee earners can still add colleagues to their own matters.
- **Opened matters change via handover only (with empty-role exception, `R1092`, `R1109`):** On **opened** matters (`matterHasOpened(existing)`), replacing **or clearing** a populated `leadFeeEarnerId`, `responsiblePartnerId`, or `supervisingPartnerId` is permitted **only** through a handover (preventing a clear-then-fill bypass). One exception applies: a holder of `matter:reassign_ownership` (evaluated with `config: { rbac: matterRbacConfig }`) may fill an **empty (`null`)** role directly on the edit form, passing the same party, barrier, staff-matter, and role-eligibility checks plus an audit entry. On existing matters, omitted role fields (`undefined`) mean "no change" (the `?? opts.byId` default applies only on create). These rules apply to every caller of `saveMatterRecord`, including `pms_import`. Department and team changes continue to require `matter:reassign_ownership`.
- **Interactive handover never changes access lists (`R1114`):** `restrictedAccessUserIds` and information barrier membership are never modified by an interactive handover; the incoming person must already have access. An optional team swap avoids duplicates and keeps `teamMemberRoles` aligned with `teamMemberIds`.
- **Draft and Prospective matters (`S2-D14`, `R1110`):** Remain freely editable by anyone holding `matter:edit` on both the server and the form. Changing `practiceAreaId` on an opened matter leaves all three roles alone.
- **Closed-like matters untouched:** Matters with `matter_status` `systemKey` `'closed'`, `'archived'`, or `'aborted'` (`aborted_lost`) are excluded from interactive and leaver handovers. `'completed'` matters remain eligible (`S2-D15`).

### 2.2 Data model (`0035_matter_handovers_expand`, introduced in `S2-06a` and reused by `S2-06b`)

1. **`public.matter_handovers`** (ID `HO-000001` via `tenant_record_sequences` counter `'HO'`):
   - `tenant_id TEXT NOT NULL`, `id TEXT NOT NULL` (`PRIMARY KEY (tenant_id, id)`).
   - `kind TEXT NOT NULL CHECK (kind IN ('interactive', 'leaver'))`.
   - `matter_id TEXT NULL` (FK to `public.matters` `ON DELETE RESTRICT`; required for `'interactive'`, nullable for `'leaver'` batch headers).
   - `from_person_id TEXT NOT NULL`, `to_person_id TEXT NOT NULL` (FKs to `public.people` `ON DELETE RESTRICT`).
   - `undertakings_to_person_id TEXT NULL` (optional separate recipient holding `undertaking:manage` during `'leaver'` handovers).
   - `roles_to_transfer_json JSONB NOT NULL` (subset of `['leadFeeEarner', 'responsiblePartner', 'supervisingPartner']`).
   - `move_team_membership BOOLEAN NOT NULL DEFAULT FALSE`.
   - `handover_note TEXT NULL CHECK (kind = 'interactive' OR handover_note IS NULL)` (**no free-text note on leaver handovers**, `R1086`).
   - `status TEXT NOT NULL CHECK (status IN ('proposed', 'accepted', 'declined', 'withdrawn', 'completed', 'cancelled'))`.
   - `proposed_by_id TEXT NOT NULL`, `proposed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
   - `decided_by_id TEXT NULL`, `decided_at TIMESTAMPTZ NULL`, `decision_note TEXT NULL`.
   - `acceptance_task_id TEXT NULL`, `confirmation_task_id TEXT NULL`, `confirmed_at TIMESTAMPTZ NULL`, `confirmed_by_id TEXT NULL`.
   - `row_version INTEGER NOT NULL DEFAULT 1`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
   - **One open proposal per matter (`R1080`):** `CREATE UNIQUE INDEX uq_matter_handovers_one_open_per_matter ON public.matter_handovers (tenant_id, matter_id) WHERE status = 'proposed' AND matter_id IS NOT NULL;`
2. **`public.matter_handover_items`** (immutable zero-PII ledger per handover):
   - `tenant_id`, `id`, `handover_id` (FK `ON DELETE CASCADE`), `record_type` (`'matter' | 'task' | 'enquiry' | 'quote' | 'key_date' | 'register_record' | 'person' | 'organisation' | 'outbox_email' | 'outbox_teams'`), `record_id`, `field_key`, `outcome` (`'moved' | 'skipped_closed' | 'deferred_barrier' | 'cancelled_outbox' | 'flagged_manual'`), `occurred_at`.
   - **Read rules (`R1082`):** A row in `matter_handover_items` is readable only by users who can access the linked record under live `ViewerBarrierContext` (and never contains held-back staff matters — those are recorded solely in the restricted `staff_matter_leaver_reassignment` review task and restricted `staff_matter_review` audit entry visible to non-conflicted `matter:restricted:access` / `barrier:manage` reviewers).
3. **Outbox status `'cancelled_handover'` (`R1081`, `R1115`):**
   - Added separately to the `status CHECK` constraint and partial retention index on `public.email_outbox` (retaining `dropped_chase_stopped`, email-only) and `public.teams_activity_outbox` (retaining `dropped_unbound`, Teams-only), to both `scrubExpiredOutboxContent` and `scrubExpiredTeamsOutboxContent`, to `@platform/core-api` outbox status types, and to the Administration Email Outbox screen and status filter. Only `pending` internal rows addressed to `from_person_id` about moved records are cancelled (leaving `'sending'`, other recipients, client emails, and matter-level messages when `from_person_id` still holds another role on the matter). Reusing `'dropped_barrier'` or `'dropped_allowlist'` would mislead compliance reviewers auditing barrier breaches vs routine handovers.

### 2.3 Interactive handover lifecycle (`S2-06a`)

- **States:** `proposed` → `accepted` (transfers ownership atomically), `declined`, `withdrawn`, or `cancelled`.
- **Staleness rule, lock order & closure (`R1075`, `R1090`, `R1106`, `R1108`, `R1111`):** Unrelated matter edits do **not** cancel an open proposal (no `expected_matter_row_version` check). Only opened matters that are not `closed`, `archived`, or `aborted` can be proposed (`R1108`). Accept locks in strict order: `matters FOR UPDATE` → `matter_handovers FOR UPDATE` → linked records in ascending `id` order, rechecks each linked record's owner and status on the locked row, and increments `matters.row_version` so stale edit forms receive a concurrency conflict (`R1111`). Accept verifies that: (a) the matter is not `closed`, `archived`, or `aborted`, (b) each selected role still belongs to `from_person_id`, (c) the **incoming** person (`to_person_id`) is an active employee (`from_person_id` may be a leaver so a staff matter held back during `S2-06b` can still be handed over to a third person — `R1090`), and (d) `to_person_id` is still eligible (including access to every linked record that would move — `R1112`). Closing, archiving, or aborting a matter cancels any open proposal and closes its `handover_accept` task in-TX on both matter-status routes without blocking closure (`R1108`). The existing leaver process cancels open proposals where the leaver is `to_person_id` (closing the `handover_accept` task instead of moving it) and cancels open proposals whose selected role it just moved (`R1106`).
- **Recipient notification & task protection (`R1078`, `R1107`):** Proposing creates a linked `'handover_accept'` `autoTrigger` task plus an in-app notification and email using existing notification helpers (subject to normal task reminders), containing **no** confidential matter details. Ordinary task routes (save, take, reassign, status change) refuse edits to `'handover_accept'` tasks with a plain message pointing to the handover (comments remain allowed). The task closes on accept, decline, withdraw, or cancel, and never moves with the matter's other open tasks (`R1107`). If a barrier is added before acceptance, the task, `handover_note`, and matter title hide immediately from `to_person_id`, and attempting to accept (or running the barrier update) cancels the proposal with a generic non-leaking notice.
- **Permissions (zero new permissions):** Propose/withdraw requires `matter:reassign_ownership` + `canPersonAccessMatter` (live `ViewerBarrierContext`); accept/decline is permitted only to the named active `to_person_id`.
- **Non-leaking eligibility, register permissions & role-fit checks (`R1079`, `R1112`, `R1113`):** On propose, accept, and empty-role fill, check in constant order: (a) active employee, (b) eligible for the target role using `filterEmployeesForMatterDepartment`, (c) holds `undertaking:manage` if open undertakings will move (`R1084`), (d) not a primary/additional client or `matter_parties` person / acting solicitor, and (e) passes `canPersonAccessMatter` (live `ViewerBarrierContext`) plus access to every linked record that would move (`R1112`). For non-undertaking, non-approval register records (`complaint` and custom types), if `to_person_id` lacks that register type's permission, leave `owner_id` unchanged and record `flagged_manual` (visible only to viewers of that record); undertakings still refuse (`R1113`). Transfer register owners using `updateRegisterRecordOwnerInTx`. Refusals return one uniform code **`HANDOVER_RECIPIENT_INELIGIBLE`** (*"This person cannot take over this matter. Choose another colleague or contact Risk & Compliance."*), identical across responses, logs, and audit entries, with zero barrier details, counts, or recipient alerts. If the proposer cannot view a moving linked record, it still moves, preview counts only visible items, and always displays `"Open items you can't view may also move"`.

### 2.4 Leaver handover (`S2-06b`, `S2-D9`), registers (`R1067`) and HR fields (`R1083`)

- Requires `employee:edit_core` and `matter:reassign_ownership`.
- **Single transaction (`R1085`):** Runs in **one `withTenantTransaction`** under a per-leaver `pg_try_advisory_xact_lock`, locking eligible `matters` in ascending `id` order before child records. Large-leaver timing is measured and recorded in `S2-06b`.
- **Register `owner_id` rule (`R1067`):** `register_records.owner_id` **stays** on `sign_off`, `high_risk_opening`, `breach`, and **any** firm-defined register type where `approvalRules !== null` (preserving request attribution and self-approval guards, `core/src/domain/registers/index.ts:1448`). It moves only on non-approval types (`approvalRules === null`, such as `undertaking`, `complaint`, `cdd`, or custom non-approval types). Pending `assigned_approver_id` moves when eligible (and differs from requester/previous approver), else clears and flags.
- **Undertaking recipient check (`R1084`):** If the leaver owns open undertakings, the receiving owner (main replacement or explicit `undertakingsToEmployeeId`) must hold `undertaking:manage` — otherwise the handover refuses before moving anything. `admin` can still run the handover to that eligible recipient without gaining interactive `undertaking:manage` or `keydate:edit`.
- **HR supervision fields never auto-move (`R1083`):** `employee_employment_records` (`lineManagerId`, `supervisingPartnerId`, `timesheetApproverId`, `holidayApproverId`, `onboardingBuddyId`), `people.supervisor_id`, `showsWorkOfId`, and `supportsIds` never move automatically because line manager and supervising partner confer HR record access (`src/domain/rbac.ts:402-416`). They are shown as an HR follow-up checklist.
- **Confirmation task (`S2-D9`):** Ownership moves immediately and creates a `'handover_confirm'` task showing counts of accessible moved items only. Unconfirmed tasks stay open without reverting ownership.
- **Persisted SharePoint jobs & scheduled retry (`R1087`, `R1091`):** Leaver SharePoint permission updates enqueue `public.document_lifecycle_jobs` (`status = 'queued'`, `job_type = 'recalculate_permissions'`, `max_attempts = 3`) inside/alongside the handover and drain with bounded concurrency (`4`). Because no background worker currently retries `document_lifecycle_jobs` and `syncMatterLifecycleOnSaveSync` requires a signed-in user session, `S2-06b` adds a retry sweep inside an existing scheduled job (prefer `outbox-drain`, avoiding new Bicep resources): a tenant-scoped permission/lifecycle updater running without a user session, atomic claiming (`FOR UPDATE SKIP LOCKED` or equivalent) across overlapping runs, stopping at `max_attempts`, recovering stale `running` rows left by restarts, and surfacing final failures to administrators.
- **Barriers & staff matters:** Follow [ADR 0044](./0044-information-barriers.md) amendment (including `R1082` non-disclosure when `runner === toEmployeeId`).

### 2.5 Simple extension seam for `S2-11` and `S2-12`

`src/server/matterHandoverServices.ts` exposes a static typed array `HANDOVER_RECORD_PARTICIPANTS` (`recordType`, `previewInTx`, `transferInTx`, `barrierCheckKey`). No dynamic framework is built.

### 2.6 Audit and `handover_note` visibility

- `handover_note` exists only on `'interactive'` handovers and is readable solely by viewers passing `canPersonAccessMatter` (live `ViewerBarrierContext`) on `matter_id`.
- `audit_entries` logs IDs, roles, outcome, and aggregate accessible counts only — never `handover_note`, held-back staff matters, client names, matter titles, or barrier names.

---

## 3. Both Hosting Models (Rule 6)

Identical in single-tenant and multi-tenant modes. Tables, `'HO'` sequence, advisory locks, `document_lifecycle_jobs`, and outbox updates run inside the authenticated tenant's database under `SET LOCAL ROLE`, with zero new environment variables or Bicep resources.

---

## 4. Migration and Rollback (Rule 8)

- Migration `0035_matter_handovers_expand` is purely additive and reversible (`S2-06b` adds no migration).
- Reset, purge, delete, and person merge (`R1116`): `matter_handovers` / `matter_handover_items` are cleared before `matters` and `people` in `storePostgresImport.ts`; single matter/person deletes guard cleanly against `ON DELETE RESTRICT`; person merge (`survivor_id` / `merged_id`) repoints `from_person_id`, `to_person_id`, and actor columns.
- `downSql` maps `email_outbox` and `teams_activity_outbox` rows with `status = 'cancelled_handover'` to `'dropped_allowlist'` before restoring prior `CHECK` constraints and retention indexes (preserving history), drops `matter_handover_items` and `matter_handovers`, and deletes counter `'HO'` from `tenant_record_sequences`.
- Existing records are unaffected on deployment; rolling back drops handover workflow rows while keeping already-transferred ownership.

---

## 5. Alternatives Considered

- **Allow direct editing of populated roles on opened matters:** Rejected by owner decision (31 December 2026) — handover-only enforces acceptance and leaves a complete ledger.
- **Grant `admin` `undertaking:manage` / `keydate:edit` for leavers:** Rejected; handover authority moves records to an eligible recipient without widening `admin`.
- **Reuse `'dropped_barrier'` or `'dropped_allowlist'` for cancelled handover emails:** Rejected (`R1081`); distinct `'cancelled_handover'` avoids misleading compliance reviews.

---

## 6. Consequences

- Zero new permissions in `PERMISSION_REGISTRY`.
- `@platform/core-api` bumps additively `2.10.0 → 2.11.0` in `S2-06a` (no bump in `S2-06b`).
- One extracted service (`src/server/matterHandoverServices.ts`) governs both interactive and leaver handovers while leaving `src/server/services.ts` within its line ceiling.

## 7. Review Amendments (`S2-06a`, 1 January 2027)

- **`R1117`–`R1119` (Visibility parity across accept, preview, and history):** Accepted handover responses pass ledger items through `filterVisibleHandoverItemsInTx` and omit item counts from `matter-handover-accepted` audit text. Preview counts and handover history filter tasks (including all linked records and secondary matters), quotes (linked clients), and register records (linked parties and register-type permissions) through shared visibility helpers without exposing hidden counts.
- **`R1120` (SharePoint sync fidelity):** `acceptMatterHandoverRecord` snapshots the full locked `previousMatter` in-TX and reloads the full saved `nextMatter` post-commit before calling `syncMatterLifecycleOnSaveSync`, keeping sync failures non-fatal.
- **`R1121` (Two-stage approver history):** Approval-gated register handover reassignment shares `hasActorAlreadyApprovedInActiveCycle` with `core/src/domain/registers/index.ts`, enforcing `mustDifferFromPreviousApprover` against transition history.
- **`R1122` (Barrier lock order & additional clients):** `cancelBlockedHandoversInTx` lives in `src/server/handoverBarrierCancellation.ts`, locks affected matters in ascending ID order before open proposals, and shares `buildBarrierLookupForMatter` covering primary and additional clients.
- **`R1123` (Cancellation & refusal audit):** `cancelOpenHandoverProposalAndCloseTaskInTx` writes one generic `matter-handover-cancelled` entry per cancelled proposal (no barrier-revealing reason). Ineligible recipient refusals write `matter-handover-refused` on `recordType: 'matter'`.
- **`R1124` (Non-handover stale overwrites):** `addNoteToRecord`, `markEngagementLetterDrafted`, `liftMatterRestriction`, `runMatterConflictSearchRecord`, and `savePersonRecord` new-starter updates lock and re-read matters inside their transactions before applying their own change.
- **`R1125` (`recordOwnerId`):** Supplying `leadFeeEarnerId`/`responsiblePartnerId` on a draft/prospective matter updates `recordOwnerId`; omitting role fields leaves it unchanged. Handover moves `recordOwnerId` only when the outgoing person holds none of the three roles afterwards.
- **`R1126`–`R1127` (Merge, task page, UI labels, uniform `NOT_FOUND`):** Person merge delegates to `TenantMatterHandoverRepository.repointMergedPersonInTx`. `loadTaskDetailPageData` omits `linkedHandover` when the viewer cannot see the matter. Plain-English role/status labels are shared via `src/domain/matterHandoverLabels.ts`, `MatterHandoverDrawer` passes `supervisingPartnerByEmployeeId`, and accept/decline/withdraw return uniform `NOT_FOUND` replies for unknown or unauthorised proposals.
- **`R1128` (Carried forward to `S2-06b`):** Leaver handover lock ordering and transactional matter re-reading are deferred to `S2-06b`.

## 8. Review & `S2-06b` Amendments (`R1129`–`R1141`, 1 January 2027)

- **MFA posture (`R1130`):** Interactive handover propose and withdraw rely on the tenant's sign-in MFA enforcement (ADR 0045) and require no separate per-action MFA prompt.
- **Migration `0035` rollback note (`R1130`):** Running `0035`'s `downSql` is destructive: it drops `matter_handovers` and `matter_handover_items` (losing handover history) and relabels `'cancelled_handover'` outbox rows to `'dropped_allowlist'` (so audit consumers cannot distinguish them afterwards). `0035` itself is merged and unchanged.
- **Accept SharePoint reload (`R1129`):** `acceptMatterHandoverRecord` passes the recipient's `hasRestrictedMatterAccess` (`matter:restricted:access`) to the post-commit matter reload and surfaces/logs a warning if reload returns `null`.
- **Leaver handover design (`R1131`–`R1141`):**
  - Extracted into `src/server/leaverHandoverServices.ts`, loading staff/teams/RBAC once per handover and executing set-based updates under `matters` → `matter_handovers` → linked records lock order (`R1128`, `R1131`).
  - Re-checks permissions, leaver status, active recipients, and `undertaking:manage` inside the transaction; uses a per-leaver advisory lock returning a plain `"already in progress"` reply (`R1132`).
  - Uses person-scoped `transferForPersonInTx` participants so non-matter and closed-matter open records move; cancels every `pending` internal outbox message (including digests) (`R1133`).
  - Holds back staff matters about either recipient (even when not owned by the leaver), excludes held-back undertakings from the `undertaking:manage` check, omits held-back items from `matter_handover_items`, and leaves open proposals alone unless the leaver is incoming (`R1134`).
  - Returns runner-visible moved counts only, omits `unassignedBarrierReviewCount` and audit counts, always displays `"Records you can't view may also have moved"` (`R1135`), and validates every `MatterHandoverItemRecordType` (fail-closed) in `filterVisibleHandoverItemsInTx` (`R1136`).
  - Applies S2-06a register permission rules (`flagged_manual` + count-only R&C review task line) to `complaint`, `cdd`, and custom non-approval registers (`R1137`).
  - Uses protected `handover_confirm` tasks with zero stored counts/names (live viewer-filtered counts on open), closed on later departure, plus non-confidential notification to a separate undertakings recipient (`R1138`).
  - Excludes closed/archived/aborted matters from `findRecordsOwnedByLeavers`, adds quotes/key dates/registers preview with exact viewer-filtered totals, gates HR checklist (including direct reports) on employment visibility, and adds optional undertakings recipient and confirmation step (`R1139`).
  - Reuses existing `document_lifecycle_jobs` rows via `existingJobId`, `FOR UPDATE SKIP LOCKED` claiming, `updated_at`/`attempt_count`-derived backoff and stale lease, current-state execution, retryable-type restriction, remaining-time slice in `outbox-drain`, explicit verified `tenantConfig`, once-only failure alert, and Admin UI exhausted-job retry (`R1140`, `R1141`).
  - **PR #108 review fixes (`R1142`–`R1150`):**
    - Restricts `barrier_leaver_reassignment`, `staff_matter_leaver_reassignment`, and `flagged_register_leaver_reassignment` tasks strictly to assigned reviewers across SQL visibility, direct loads, search, audit, and ledger filters; adds non-excluded `admin:access` fallback (staff/flagged only), alert exclusions, reviewer-departure handling, and ordinary edit/take protection (`R1142`).
    - Locks and re-reads required/leaver-owned `people` and leaver-owned `organisations` in ascending ID order (`FOR NO KEY UPDATE`) after matters and proposals, rechecks actor/leaver/recipient/`undertaking:manage` post-lock, and applies owner-only JSONB `||` patches so concurrent edits and third-party owners are never lost (`R1143`). Aligns `informationBarrierRepository.ts:lockAndVerifyTargetsAndPrincipalsInTx` to lock direct and cascaded matters in ascending ID order first, preventing deadlocks against concurrent leaver handovers.
    - Returns `newOwnerId` from `HANDOVER_RECORD_PARTICIPANTS` so register audit entries always record the actual target display name and ID (`R1144`).
    - Counts `actuallyHeldBackMatterIds` only when something was really held back, and expands discovery/hold-back to indirect links via quotes, enquiries, and key dates (`R1145`).
    - Reuses one open `handover_confirm` task per `(fromPersonId, toPersonId)` pair across repeated runs; summary counts and confirmation cover all unconfirmed handovers sharing that task (`R1146`).
    - Shares `isRegisterRecordTransferableByLeaver` across `findRecordsOwnedByLeavers`, preview, and transfer (approval registers count only pending `assignedApproverId`; unknown types ignored) and surfaces viewer-filtered `flaggedManualCount` separately (`R1147`).
    - Gates `hrChecklist` in `reassignLeaverOwnedRecords` (and preview) through `filterEmploymentForUser` (`R1148`).
    - Serialises concurrent `claimNextDueLifecycleJob` workers with per-`(tenant, matter)` `pg_try_advisory_xact_lock` on an unlocked candidate list so busy matters never block other matters (`R1149`), and scopes `hasNewerSucceededLifecycleJobForMatter` by `payload->>'locationId'` with strict `created_at >` comparison (`R1150`).
