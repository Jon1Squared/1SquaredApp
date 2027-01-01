# S2-06b: Matter handover — unified leaver handover (`13`)

| | |
|---|---|
| Backlog | `13` (*Matter transfer*, part 2 of 2; marks row `13` **Completed**) |
| Decision | Accepted [ADR 0046](../../decisions/0046-matter-handover.md) and Accepted [ADR 0044 amendment](../../decisions/0044-information-barriers.md); `S2-D9` |
| Stage plan | WP2, third slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-06b-leaver-handover`, from `S2-06a` |
| Change class | Core repository + extracted host service (`leaverHandoverServices.ts`, `matterHandoverServices.ts`) + UI + Help |
| Layer | `core/src/tenancy/`, `core/src/domain/documents/`, `src/server/leaverHandoverServices.ts`, `src/server/matterHandoverServices.ts`, `src/server/documentStoreServices.ts`, `src/server/informationBarrierServices.ts`, `src/server/pageLoaders.ts`, `src/components/`, `src/docs/articles/` |
| Size | **M–L** (3–4 days; increased from M to cover scheduled retry worker in `outbox-drain` per `R1091`) |
| Depends on | `S2-06a` (reuses `0035` tables, `HANDOVER_RECORD_PARTICIPANTS`, `'cancelled_handover'`, and register `owner_id` rules) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (after `S2-06a`)

- `reassignLeaverOwnedRecords` (`src/server/services.ts:1634-2047`) still runs the old logic: moves closed/archived/aborted matters too (`matterRepository.ts:2456-2462, 2725-2767`); skips `teamMemberIds`, `relationshipPartnerId`, `recordOwnerId`, `register_records` (incl. undertakings), `key_dates`, `quotes`, and ordinary-matter SharePoint sync (`:2000-2029` syncs restricted matters only).
- **Staff-matter self-handover bug (`services.ts:1853-1864`):** Replaces `fromLeaverId` with `toEmployeeId` inside `restrictedAccessUserIds` on unbarriered staff matters without checking whether `toEmployeeId` is the subject. `computeStaffMatterStatus` (`src/domain/employment.ts:838-868`) checks `clientId` and `additionalClientIds` only, missing `matter_parties`.
- **HR access escalation risk (`src/domain/rbac.ts:402-416`):** `employee_employment_records.lineManagerId` and `supervisingPartnerId` grant access to the employee's HR record.
- **`keyDates.ts` throw (`src/domain/keyDates.ts:1085-1087, 1792-1794`):** `reassignKeyDateTeamAndOwners` throws `KEY_DATE_VALIDATION_ERROR` for barrier-blocked recipients, and solo-`admin` lacks `keydate:edit` (`:273-280`).
- **Profile preview cap:** `LEAVER_HANDOVER_LIMIT = 500` (`src/server/pageLoaders.ts:306, 1987, 1994`) bounds the Person profile preview only; the service has no 500-row cap.
- **Unpersisted SharePoint updates:** `syncMatterLifecycleOnSaveSync` fires in the web request (`void ...`); a server restart loses pending updates for a large leaver.
- **`createAllLeaverBarrierReviewTasksInTx`** (`src/server/informationBarrierServices.ts:5283-5476`) counts only matters, people, organisations, tasks, and enquiries.

### 2. Design — smallest change that works

#### A. Single transaction, confirmation & no leaver note (`R1085`, `R1086`, `S2-D9`)
- **Single transaction (`R1085`):** Runs inside **one `withTenantTransaction`** under a per-leaver `pg_try_advisory_xact_lock`, locking eligible `matters` in ascending `id` order before child tables. No hybrid batching. Measure and record execution time on an invented large leaver fixture (e.g. 250 open matters, 1,000 child records) in the PR notes.
- **No free-text note (`R1086`):** Leaver handovers store `handover_note = NULL` (enforced by `0035`'s `CHECK (kind = 'interactive' OR handover_note IS NULL)`), avoiding any cross-matter confidentiality problem when `matter_id IS NULL`.
- **Confirmation task (`S2-D9`):** Ownership moves immediately and creates a `'handover_confirm'` task for `to_person_id` showing non-confidential counts of **accessible** moved items only (never barriered details or held-back staff matters). Confirming stamps `confirmed_at`/`confirmed_by_id`; leaving it unconfirmed keeps the task visible without reverting ownership.
- **Undertaking recipient check (`R1084`, `R1093`):** If the leaver owns any open undertaking, the receiving owner (main `to_person_id`, or optional separate `undertakingsToEmployeeId`) **must** be an active employee holding `undertaking:manage` — otherwise refuse **before moving anything**. **Non-disclosure (`R1093`):** the refusal message MUST be viewer-filtered so it never reveals an undertaking on a matter the runner cannot see (if hidden undertakings require a separate recipient, return a generic message without revealing counts, titles, or matter details). An `admin` may still execute the leaver handover to that eligible recipient without gaining interactive `undertaking:manage` or `keydate:edit`.

#### B. Complete responsible-person table (`R1067`, `R1083`)

| Table / field (`migrations/index.ts`) | Leaver handover action | Why |
|---|---|---|
| `matters.responsible_fee_earner_id` / `responsible_partner_id` / `supervisor_id` | **Moves** (open/`completed` only) | `closed`/`archived`/`aborted` untouched |
| `matters.opening_record_json.teamMemberIds` / `relationshipPartnerId` / `recordOwnerId` | **Moves** (`from` → `to`, deduped; open/`completed` only) | Avoids orphaned matter participants |
| `matters.restricted_access_user_ids_json` | Swaps on unbarriered staff matter **unless `to` is subject/party** | ADR 0044 + staff-matter amendment |
| `matters.department_id` / `team_id` | **Stays** | Organisational unit unchanged |
| `tasks.assigned_person_id` / `assigned_person_ids_json` (open only) | **Moves** | Closed tasks, comments, `created_by_id` stay history |
| `enquiries.assigned_to_id` (open only) | **Moves** | `taken_by_id` and closed enquiries stay history |
| `quotes.prepared_by_id` (`feeEarnerId`, open only) | **Moves** | Terminal quotes and `sent_by_person_id` stay history |
| `key_dates.responsible_person_ids` (non-terminal only) | **Moves** via dedicated leaver repo update (skips `keyDates.ts` throw) | Resolved/waived/N/A stay history |
| `undertaking` (`approvalRules: null`) | **`owner_id` moves** (`undertaking:manage` required, `R1084`); **`givenByPersonId` stays** | Direct owner transfer; giver immutable |
| `complaint`, `cdd` (`approvalRules: null`) | **`owner_id` moves** | Non-approval operational records |
| `sign_off`, `high_risk_opening`, `breach` (`approvalRules !== null`) | **`owner_id` stays**; pending `assigned_approver_id` moves if eligible, else clears & flags | Preserves requester & self-approval guard (`taskWorkflowRepository.ts:566`, `registers/index.ts:1448`) |
| Custom firm register types | **`owner_id` stays** if `approvalRules !== null`; **moves** if `approvalRules === null` | Same invariant for tenant-defined types |
| `people` (`relationshipOwnerId`, `recordOwnerId`, `verificationReviewerId`) & `organisations` (`relationship_partner_id`, `recordOwnerId`, `reviewerId`) | **Moves** (existing behaviour) | Non-matter CRM ownership |
| `employee_employment_records` (`lineManagerId`, `supervisingPartnerId`, `timesheetApproverId`, `holidayApproverId`, `onboardingBuddyId`) | **Stays — HR checklist** (`R1083`) | Line manager & supervising partner grant HR record access (`rbac.ts:402-416`) |
| `people.supervisor_id`, `showsWorkOfId`, `supportsIds` | **Stays — HR checklist** (`R1083`) | Never auto-reassign line management or delegation |
| `teams.member_ids_json` / `lead_ids_json` | **Stays — flagged** (`savePersonRecord` strips leaver; warn if 0 leads) | Avoids silent team-lead privilege grant |
| `communication_chases` | Dynamic on next sweep (`needs_owner` re-checked) | No stored owner column |
| `email_outbox` / `teams_activity_outbox` (`pending` internal for leaver) | **Cancelled** (`'cancelled_handover'`) | Prevents stale emails; scrubbed by retention (`R1081`) |
| Historical actors (`created_by_id`, `decided_by_id`, `verifiedById`, docs, MOA, audit, `matter_parties`, `information_barrier_principals`) | **Stays immutable** | History / ADR 0044 Decision 13 |

#### C. Staff-matter non-disclosure (`R1082`) & extended barrier tasks
- **Staff matter where `to_person_id` is the subject:** Check `matters.client_id`, `matters.additional_client_ids_json`, AND `public.matter_parties` (`entity_type = 'person' AND entity_id = to_person_id`, plus `acting_solicitor_person_id`).
  - Hold that matter and all its open child records back unchanged (never edit `restricted_access_user_ids_json`).
  - Create an urgent idempotent count-only review task (`autoTrigger: 'staff_matter_leaver_reassignment'`, zero titles/client names) assigned to active non-conflicted `matter:restricted:access` / `barrier:manage` holders (falling back to count-only admin alert). Because built-in Risk & Compliance does not hold `matter:reassign_ownership` (`R1090`), the task must state — without naming the matter to anyone who cannot see it — that someone holding both `matter:reassign_ownership` and access to the matter must propose the handover. Add no permissions. Because `S2-06a` permits `from_person_id` to be a leaver (`R1090`), that held-back matter can then be handed over to a third eligible person via the interactive handover flow.
  - **Strict non-disclosure:** No count, response field, runner-visible audit entry, `matter_handover_items` row, or confirmation task may reveal a held-back staff matter to the person running the handover or `to_person_id` — **even when they are the same person**. Only the restricted review task and a restricted `staff_matter_review` audit entry (visible solely to non-conflicted `matter:restricted:access` / `barrier:manage` reviewers) record it.
- **`matter_handover_items` read rules:** Readable only by users who can access each linked record under live `ViewerBarrierContext` (and held-back staff matters are never written to `matter_handover_items`).
- **Active barriers (ADR 0044 Decisions 13 & 15 extended):** Never widen `information_barrier_principals`. Move blocked open matters and their open tasks, enquiries, quotes, key dates (via dedicated leaver repository update), and non-approval register records (keeping them hidden from `to_person_id`). Extend `createAllLeaverBarrierReviewTasksInTx` to count moved key dates, register records, and quotes in the count-only `barrier_leaver_reassignment` R&C task.

#### D. Persisted SharePoint jobs (`R1087`), Outlook cleanup & exact preview totals
- **SharePoint (`R1087`, `R1091`):** Enqueue one row per moved matter (ordinary and restricted) into `public.document_lifecycle_jobs` (`status = 'queued'`, `job_type = 'recalculate_permissions'`, `max_attempts = 3`), then drain post-commit with **concurrency capped at `4`**. **Scheduled retry (`R1091`):** today no background code picks up `queued` or `failed` rows in `document_lifecycle_jobs`, and `syncMatterLifecycleOnSaveSync` requires a signed-in user session. `S2-06b` adds a retry sweep inside an existing scheduled job (prefer `outbox-drain`, avoiding any new Bicep resources) with: (1) a tenant-scoped permission/lifecycle updater that runs for a named tenant without a user session; (2) atomic row claiming (`FOR UPDATE SKIP LOCKED` or equivalent) so overlapping runs cannot process the same job twice; (3) stopping at `max_attempts`; (4) recovering rows left `running` after a server restart (stale lease timeout); and (5) surfacing final failures to administrators.
- **Outlook:** Run `syncKeyDateCalendarsForMatterIds` (`keyDateCalendarSyncService.ts:534`) post-commit to remove leaver events and create eligible recipient events (never creating events for barrier-blocked recipients).
- **Exact preview totals (`R1093`):** Keep `LEAVER_HANDOVER_LIMIT = 500` on the Person profile UI preview (`pageLoaders.ts:306`), adding exact SQL total counts beside each list so large leavers never look truncated — **counting only records the viewer is allowed to see** (never revealing hidden or barred matters).
- **Extension seam:** Invoke `HANDOVER_RECORD_PARTICIPANTS` inside the leaver transaction so `S2-11` and `S2-12` join automatically later.

### 3. Migration, rollback, hosting models, Help & backlog

- **Migration:** **None** (reuses `0035` tables and existing `public.document_lifecycle_jobs`).
- **Permissions / API:** Zero new permissions; no `@platform/core-api` bump. Identical in `single_tenant` and `multi_tenant`.
- **Help:** Update `src/docs/articles/leavers-and-reassignment.ts` (closed matters untouched, extended record types, `undertakingsToEmployeeId`, HR follow-up checklist, confirmation task, exact preview totals) and `src/docs/articles/information-barriers.ts`.
- **Backlog (`docs/roadmap/feature-list.md` row `13` → `Completed`):** Unified leaver handover (open matters only, tasks, enquiries, quotes, key dates, non-approval registers with `undertaking:manage` check & immutable `givenByPersonId`, team membership, `'cancelled_handover'` outbox scrub, persisted SharePoint jobs, Outlook cleanup, HR checklist, confirmation task, exact preview totals), ADR 0044 staff-matter non-disclosure and extended count-only R&C tasks. What's missing: `–`.

### 4. Tests

- **`core/tests/leaver-handover-s206b.test.ts`** (two-tenant PG16): `closed`/`archived`/`aborted` untouched & `completed` moved; moves quotes, key dates (no `keyDates.ts` throw under barrier), undertakings (`admin` runner, `undertaking:manage` recipient check + viewer-filtered error message `R1093` + `undertakingsToEmployeeId` + immutable `givenByPersonId`), tasks, enquiries, team membership; `sign_off`/`high_risk_opening`/`breach`/custom-approval `owner_id` stays (`R1067`); staff-matter hold-back across `client_id`, `additional_client_ids`, `matter_parties` **including `runner === toEmployeeId === subject`** verifying zero leakage in counts, response, `matter_handover_items`, runner audit, or confirmation task (`R1082`), **plus holding a staff matter back from a leaver and then handing it over to a third person via `S2-06a` (`R1090`)**; HR supervision/approval/support fields untouched and listed in checklist (`R1083`); `handover_note` is `NULL` (`R1086`); persisted `document_lifecycle_jobs` queued with bounded concurrency `4` (`R1087`) **and scheduled retry via `outbox-drain` without a user session, atomic claiming across overlapping runs, `max_attempts` stop, stale `running` recovery, and admin failure visibility (`R1091`)**; extended count-only R&C task; `S2-D9` confirmation task; >500 preview exact viewer-filtered totals (`R1093`); measured large-leaver TX timing (`R1085`); tampered ID & forged tenant claim.
- **`e2e/s2-06b-leaver-handover.spec.ts`**: run leaver handover on a colleague with open undertakings, key dates, a closed matter, and a line-manager link; verify closed matter untouched, undertakings moved with giver unchanged, HR checklist shown, and confirmation task created.

### 5. Out of scope

- Interactive handover (`S2-06a`), `S2-11`, `S2-12`.
- Automatic reassignment of HR line-management, approval, delegation, or team-lead fields.

### 6. Commits in order

1. Unified leaver transaction in `matterHandoverServices.ts` (open matters only, child records, register `owner_id` rule, `undertaking:manage` check, outbox cancellation, HR checklist).
2. ADR 0044 staff-matter non-disclosure guard (`runner === toEmployeeId` safe) & extended count-only barrier review tasks.
3. Persisted `document_lifecycle_jobs` draining (max 4 concurrent), Outlook calendar cleanup, `S2-D9` confirmation task, exact preview totals.
4. UI updates, tests (incl. large-leaver timing), E2E, Help, `feature-list.md` row `13`, and release notes.

### 7. Risks

| Risk | Mitigation |
|---|---|
| Large single TX holds locks too long | Per-leaver advisory lock, ascending `matters.id` lock order, measured timing test |
| Server restart drops SharePoint updates | Persisted `document_lifecycle_jobs` drained post-commit (concurrency `4`) and retried by `outbox-drain` with stale `running` recovery and `max_attempts` cap (`R1091`) |
| Held-back staff matter leaked to runner | Zero rows/counts in response, `matter_handover_items`, runner audit, or confirmation task |
| Auto-moving line manager widens HR access | Employment/supervision fields stay untouched in an HR checklist |

### 8. Owner spot check (after Stage 2 demo update)

Run a leaver handover on a colleague with open undertakings, key dates, a closed matter, and a direct report: verify the closed matter stays untouched, undertakings move with giver unchanged, the direct report stays on an HR checklist, and the replacement receives a confirmation task.

### 9. Carried forward from `S2-06a` review (`R1128`)

- **Lock order and stale matter overwrite in the leaver process (`R1128`):** Today `reassignLeaverOwnedRecords` locks tasks before handover proposals, does not lock the matter first when the leaver is only the incoming person on an open proposal, and reads matters before its transaction and writes them back without a version check (`expectedRowVersion: null`). As a result, it can deadlock with an interactive handover accept or overwrite an accepted handover. `S2-06b` must lock matters first (ascending ID order), then proposals, then linked records, and re-read each locked matter row inside the transaction before mutating it.

### 10. Build corrections (`R1129`–`R1141`, 1 January 2027)

- **`R1129` (SharePoint reload on accept):** `acceptMatterHandoverRecord` passes the recipient's real `hasRestrictedMatterAccess` (`matter:restricted:access`) when reloading the matter for SharePoint sync, and returns and logs a SharePoint warning if reload still returns `null`.
- **`R1130` (PR #107 review notes):** Updates `docs/rbac-reference.md` row for `matter:reassign_ownership`, tests that accept/decline require both the action permission gate (`matter:edit` or `task:edit`) and named `toPersonId` identity (with a comment beside the policy), records MFA/rollback notes in ADR 0046, and notes exhaustive-switch impact for `'cancelled_handover'` in the `2.11.0` release note. Leaves migration `0035` unchanged.
- **`R1131` (Structure & speed):** Places leaver handover logic in new extracted module `src/server/leaverHandoverServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`, old body removed from `services.ts`, keeping `reassignLeaverOwnedRecords` exported). Loads staff, teams, and RBAC config once per handover and performs set-based updates rather than per-row `putMatterWithInTxRestrictions`. Follows `R1128` lock order (`matters` → `matter_handovers` → linked records, ascending IDs), including matters where the leaver is only `to_person_id` on an open proposal. Large-leaver target: `< 10s` for 250 open matters and 1,000 child records (measured locally, not a timed CI test).
- **`R1132` (In-TX rechecks & advisory lock):** Rechecks inside the transaction that the actor holds `employee:edit_core` and `matter:reassign_ownership`, source is still a leaver, both recipients are active employees, and the undertaking recipient still holds `undertaking:manage`. Returns a plain `"already in progress"` message if the per-leaver advisory lock is held. Repeat runs move only remaining items with zero duplicate tasks.
- **`R1133` (Person-level participants & non-matter records):** Adds `transferForPersonInTx` to each `HANDOVER_RECORD_PARTICIPANTS` participant to move records owned by a person in sets, including records with `matter_id IS NULL` or open items on closed matters. Discovers matters where the leaver is only a team member, relationship partner, or record owner. Cancels every `pending` internal outbox message to the leaver (including digests), leaving client messages and `'sending'` rows untouched.
- **`R1134` (Staff-matter hold-back):** Also holds back open records on a staff matter about the replacement when the leaver does not own that matter, and applies the same check for `undertakingsToEmployeeId`. Excludes held-back undertakings from the `undertaking:manage` check. Writes no `matter_handover_items` row for anything linked to a held-back matter (including cancelled outbox messages), and leaves open proposals on held-back matters alone unless the leaver is the incoming person.
- **`R1135` (Non-disclosing counts & audit):** Reply returns only the count of moved items visible to the runner; removes `unassignedBarrierReviewCount` from the reply; omits counts from the leaver's audit entry; always displays `"Records you can't view may also have moved"`.
- **`R1136` (Complete ledger visibility filter):** Extends `filterVisibleHandoverItemsInTx` to check every record type (`matter`, `task`, `quote`, `register_record`, `enquiry`, `key_date`, `person`, `organisation`, `outbox_email`, `outbox_teams`) and hide any unrecognised type.
- **`R1137` (Register permissions):** Reuses S2-06a register-type permission check (`R1113`): if the replacement lacks permission for `complaint`, `cdd`, or a custom non-approval register type, leaves `owner_id` unchanged and records `flagged_manual`, adding a count-only line to a Risk & Compliance review task. Reuses `canPersonBeAssignedRegisterApprover` (including `mustDifferFromPreviousApprover`) for approval registers.
- **`R1138` (`handover_confirm` task):** Adds `handover_confirm` trigger protected from ordinary task edits/takes, with one confirm action guarded to the named person. Stores zero counts or names in the task; computes visible counts dynamically when opened. Closes the task instead of moving it if the replacement later leaves. Sends a non-confidential notification to a separate undertakings recipient.
- **`R1139` (Leaver profile & preview):** Excludes closed/archived/aborted matters from `findRecordsOwnedByLeavers` (and checks all callers). Previews quotes, key dates, and registers alongside existing types with exact viewer-filtered totals. Shows HR checklist (including direct reports) only to viewers permitted to see those employment fields. Adds optional undertakings recipient, explicit confirmation step, and post-handover remaining checklist.
- **`R1140` (SharePoint queue without migration):** Adds `existingJobId` to `recalculateMatterPermissionsJob`, `closeMatterFolderJob`, and `reopenMatterFolderJob` so one queued job keeps one row up to `max_attempts`. Claims rows in a short `FOR UPDATE SKIP LOCKED` transaction (one active job per matter at a time), deriving backoff and stale lease from `updated_at` and `attempt_count`. Always uses the matter's current state, re-runs if the matter changed mid-call, and marks superseded older rows succeeded without calling SharePoint. Retries only `recalculate_permissions`, `close_matter_folder`, and `reopen_matter_folder`, queueing only provisioned matters. Inserts rows in-TX and drains post-commit in background with concurrency capped at `4`.
- **`R1141` (`outbox-drain` retry, calendar & Admin UI):** Sends email and Teams first inside `outbox-drain`, then allocates a fixed share of remaining time (within the existing 120s timeout) to SharePoint retries inside `try/catch`. Passes explicit verified `tenantConfig` into document lifecycle and calendar sync loaders (never falling back to process-global config). Displays exhausted jobs (`attempt_count >= max_attempts`) in Administration with date, error code, masked matter names/numbers for inaccessible matters, and an audited MFA-guarded **"Try again"** button. Emits the job failure alert once per exhausted job.

## PR #108 review fixes (`R1142`–`R1150`)

- **`R1142` (Blocking — review task visibility & lifecycle):** Added `flagged_register_leaver_reassignment`, `ASSIGNEE_ONLY_REVIEW_TASK_TRIGGERS`, `buildAssigneeOnlyReviewTaskHiddenSql` (with `profile_json->>'autoTrigger'` fallback), and `src/server/reviewTaskAccess.ts`. Wired across `buildTaskVisibleSqlPredicate`, `_vis_hidden_tasks`, `canViewTask`, `filterVisibleTaskIdsInTx`, preview exclusion, reviewer departure in `matterHandoverServices.ts`, `saveTaskRecord` / `takeTaskRecord` guards, non-excluded `admin:access` fallback (preserving S1-09a/b unassigned barrier behaviour), and `excludePersonIds` alert filtering.
- **`R1143` (Concurrent party edits & canonical lock order):** Added `lockAndLoadPeopleForLeaverInTx`, `lockAndLoadOrganisationsForLeaverInTx` (`FOR NO KEY UPDATE`, locked after matters and proposals), `batchPatchPersonOwnersInTx`, and `batchPatchOrganisationOwnersInTx` (JSONB `||` owner-only patches). Re-checks permissions, leaver status, active recipients, and `undertaking:manage` post-lock. Updated `informationBarrierRepository.ts:lockAndVerifyTargetsAndPrincipalsInTx` to lock direct and cascaded matters first in ascending ID order.
- **`R1144` (Register audit owner name/ID):** Returned `newOwnerId` from `HANDOVER_RECORD_PARTICIPANTS` and resolved display names via `peopleById` for audit entries.
- **`R1145` (Staff-matter hold-back precision & indirect links):** Tracked `actuallyHeldBackMatterIds` so closed staff matters and undertakings-only conflicts without undertakings raise no review task or `staff_matter_review` audit entry. Expanded `discoverLeaverCandidateMatterIdsInTx` and `loadIndirectHoldBackLinkMapsInTx` for indirect links via quotes, enquiries, and key dates (`linked_key_date_id` and `task_linked_records`).
- **`R1146` (Confirmation task reuse):** Added `findOpenConfirmationTaskForPairInTx` and `listHandoversByConfirmationTaskId[InTx]` so repeated handovers for the same `(from, to)` pair reuse one open `handover_confirm` task whose counts and confirmation cover all unconfirmed runs together.
- **`R1147` (Transferable register preview rule):** Extracted shared `isRegisterRecordTransferableByLeaver` in `src/domain/employment.ts` (treating `undefined` `approvalRules` as non-approval), reused in `findRecordsOwnedByLeavers`, preview, and transfer, and displayed viewer-filtered `flaggedManualCount` separately in `LeaverHandoverPanel`.
- **`R1148` (HR checklist gating):** Gated `buildHrChecklistForLeaver` through `filterEmploymentForUser` so `reassignLeaverOwnedRecords` omits `hrChecklist` without `employee:view_core` and filters person rows to viewable employment records.
- **`R1149` (Per-matter concurrent claim lock):** Changed `claimNextDueLifecycleJob` to read up to 25 unlocked candidate IDs, acquire `pg_try_advisory_xact_lock` per `(tenant, matter)`, re-check for active non-stale running siblings, and lock/claim only the single winning row so busy matters never block other matters.
- **`R1150` (Folder-scoped superseded check):** Scoped `hasNewerSucceededLifecycleJobForMatter` by `COALESCE(payload->>'locationId', '')` and strict `created_at > $6::timestamptz`, passing `job.payload.locationId` from `documentStoreServices.ts`.
