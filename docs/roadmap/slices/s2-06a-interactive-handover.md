# S2-06a: Matter handover — permissions and interactive handover (`13`)

| | |
|---|---|
| Backlog | `13` (*Matter transfer*, part 1 of 2; stays **Partly built** until `S2-06b`) |
| Decision | Accepted [ADR 0046](../../decisions/0046-matter-handover.md) and Accepted [ADR 0044 amendment](../../decisions/0044-information-barriers.md); `S2-D9`, `S2-D10`, `S2-D14` |
| Stage plan | WP2, second slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-06a-interactive-handover`, from `S2-05` |
| Change class | Core schema/repository + extracted host service + outbox status + UI + Help |
| Layer | `core/src/api/`, `core/src/tenancy/`, `src/server/` (new `matterHandoverServices.ts`), `src/components/`, `src/docs/articles/` |
| Size | **M** (3 days) |
| Depends on | `S2-05` (undertaking owner transfer, immutable `givenByPersonId`, closed-like statuses) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (`develop` at `53923a8`)

**Module headroom & guards:** `src/server/services.ts` is `40,495` lines (ceiling `40,977`); `src/server/informationBarrierServices.ts` is `6,190` lines (ceiling `6,274`). New logic lives in `src/server/matterHandoverServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`). `includeRestrictedGuard.test.ts:22-45` caps bypasses at `203`; do **not** raise any cap. Line numbers move as slices land; find code by function name.

**Verified gaps for `S2-06a`:**
- **`saveMatterRecord`:** Checks `matter:reassign_ownership` only for `deptChanged || teamChanged` (not `leadFeeEarnerId`, `responsiblePartnerId`, or `supervisingPartnerId`), omits `config: { rbac: matterRbacConfig }`, runs under `if (existing)` (blocking drafts/prospective too instead of `existing && existingHasOpened`), and silently falls back to `?? opts.byId` when a role field is omitted on an existing matter (`R1109`).
- **`MatterFormClient.tsx`:** Leaves partner/FE/supervisor inputs editable, limits department/team changes on every existing matter instead of opened matters only (`R1110`, `S2-D14`), and on `practiceAreaId` change clears or resets `responsiblePartnerId` / `leadFeeEarnerId` from `userMatterDefaults` even on opened matters. AI extraction (`POST /api/matters/extract`) only fills form state; `createRecordFromPms` creates new matters via `saveMatterRecord(..., { source: 'pms_import' })`.
- **No handover workflow exists.** Changing ownership on an opened matter overwrites fields directly with no handover note, acceptance step, or record ledger.
- **Outbox retention (`core/src/tenancy/outboxRepository.ts`):** `scrubExpiredOutboxContent` and `scrubExpiredTeamsOutboxContent`, plus their retention indexes, use **different** status lists (`dropped_chase_stopped` is email-only; `dropped_unbound` is Teams-only — `R1115`).
- **Existing leaver handover (`reassignLeaverOwnedRecords`):** Mostly stays untouched until `S2-06b`, with the single `R1106` exception below so open `handover_accept` tasks and stale proposals are never handed to the wrong person.

### 2. Design — smallest change that works

#### A. Ownership rules on opened matters (`S2-D10`, `S2-D14`, `R1076`, `R1077`, `R1079`)
- **Roles covered:** `leadFeeEarnerId`, `responsiblePartnerId`, and `supervisingPartnerId` (one handover may move 1, 2, or all 3 roles held by `from_person_id`, plus optional `teamMemberIds` swap).
- **`teamMemberIds` stays on `matter:edit` (`R1076`):** Fee earners can still add or remove colleagues in `opening_record_json.teamMemberIds` without `matter:reassign_ownership`.
- **Handover-only on opened matters (owner decision 1, `R1077`, `R1092`, `R1109`):** On opened matters (`matterHasOpened(existing)`), replacing **or clearing** a populated `leadFeeEarnerId`, `responsiblePartnerId`, or `supervisingPartnerId` on `saveMatterRecord` (and on the edit form) is refused and directed to the handover workflow, preventing a clear-then-fill bypass. **One exception:** a `matter:reassign_ownership` holder (evaluated with `config: { rbac: matterRbacConfig }`) may fill an **empty (`null`)** role directly on the edit form, passing the same role-eligibility, party, barrier, and staff-matter checks plus an audit entry. Department and team changes continue to require `matter:reassign_ownership`. On an existing matter, an omitted role field (`undefined`) means "no change" — the `?? opts.byId` fallback applies **only** when creating a new matter. Apply these ownership rules to **every** caller of `saveMatterRecord`, including `pms_import`, comparing `null`, `''`, and `undefined` accurately (`R1109`).
- **Draft & Prospective matters (`S2-D14`, `R1110`):** Remain freely editable by anyone holding `matter:edit` on both the server and the form (department and team controls are restricted only on opened matters).
- **`practiceAreaId` guard (`R1110`):** On an opened matter, changing `practiceAreaId` must leave all three roles (`responsiblePartnerId`, `supervisingPartnerId`, `leadFeeEarnerId`) alone — neither clearing incompatible values nor filling them from `userMatterDefaults`.
- **Server role eligibility (`R1079`):** Reuse `filterEmployeesForMatterDepartment` (`src/domain/employment.ts`) on the server during propose, accept, and empty-role fill.

#### B. Interactive handover lifecycle (`src/server/matterHandoverServices.ts`)
- **States:** `proposed` → `accepted`, `declined`, `withdrawn`, or `cancelled`.
- **One open proposal per matter (`R1080`):** Simple partial unique index `uq_matter_handovers_one_open_per_matter` on `(tenant_id, matter_id) WHERE status = 'proposed' AND matter_id IS NOT NULL` (no JSONB role-overlap index).
- **Staleness rule, lock order & closure (`R1075`, `R1090`, `R1106`, `R1108`, `R1111`):** Unrelated edits changing `matters.row_version` do **not** cancel an open proposal. Only matters that have opened and are not `closed`, `archived`, or `aborted` can be proposed (`R1108`). On accept, lock in strict order: **`matters FOR UPDATE` → `matter_handovers FOR UPDATE` → candidate linked records in ascending `id` order**, recheck each linked record's owner and status on the locked row (moving only those that still qualify), and **increment `matters.row_version`** on accept so stale edit forms receive the concurrency conflict error (`R1111`). Recheck only that:
  1. the matter is not `closed`, `archived`, or `aborted`;
  2. each selected role still belongs to `from_person_id`;
  3. the **incoming** person (`to_person_id`) is an active employee (`from_person_id` may be a leaver so a staff matter held back during `S2-06b` can still be handed over to a third person — `R1090`); and
  4. `to_person_id` is still eligible (role-fit, `undertaking:manage` if open undertakings move, not a party/client, passes `canPersonAccessMatter` and has access to every linked record that would move — `R1112`).
  If any check fails (including if `to_person_id` leaves while proposed — **not** if `from_person_id` leaves), transition the proposal to `'cancelled'` cleanly and close its `handover_accept` task.
- **Closure & leaver integration (`R1106`, `R1108`):**
  - Closing, archiving, or aborting a matter cancels any open proposal and closes its `handover_accept` task in the same transaction on **both** matter-status routes (`updateMatterLifecycleStatusRecord` and `saveMatterRecord`). An open proposal does not block closure (`R1108`).
  - In the existing leaver process (`reassignLeaverOwnedRecords` / `reassignLeaverOpenTasksForHandover`), cancel any open proposal where the leaver is `to_person_id` (closing its `handover_accept` task instead of moving it), and cancel any open proposal if the leaver process just moved one of its selected roles (`R1106`).
- **No response:** Stays `'proposed'` indefinitely (no auto-transfer).
- **Permissions (zero new permissions):** Propose/withdraw requires `matter:reassign_ownership` + `canPersonAccessMatter` (live `ViewerBarrierContext`). Accept/decline is restricted to the named active `to_person_id`.
- **How the recipient finds out & task guard (`R1078`, `R1107`):** Proposing creates a linked `'handover_accept'` `autoTrigger` task plus an in-app notification and email via existing helpers (subject to normal task reminders), containing **no** confidential matter details. Only the handover service may complete, cancel, or reassign `'handover_accept'` tasks; every ordinary task route (save, take, reassign, status change) refuses with a plain message pointing to the handover (comments remain allowed). The task closes on accept, decline, withdraw, or cancel, and never moves with the matter's other open tasks (`R1107`). If a barrier is added after proposing, the task, `handover_note`, and matter title hide immediately from `to_person_id`, and attempting to accept (or the barrier change itself) cancels the proposal with a generic non-leaking notice.
- **Non-leaking refusal & hidden linked records (`R1112`):** Check (a) active employee, (b) role eligibility (`R1079`), (c) `undertaking:manage` if open undertakings will move (`R1084`), (d) not primary/additional client or `matter_parties` person / acting solicitor, and (e) `canPersonAccessMatter` (live `ViewerBarrierContext`) plus access to every linked record that would move. Return one uniform code **`HANDOVER_RECIPIENT_INELIGIBLE`** (*"This person cannot take over this matter. Choose another colleague or contact Risk & Compliance."*), with zero barrier details, counts, or recipient alerts — and identical code/message across responses, logs, and audit entries. If the **proposer** lacks access to a linked record, it still moves; preview counts only what the proposer can view, and always shows `"Open items you can't view may also move"`.

#### C. Records that move on accept, register table (`R1067`) & outbox (`R1081`)

| Record / built-in register type | `owner_id` / field on interactive accept | Why |
|---|---|---|
| `matters` (`leadFeeEarnerId`, `responsiblePartnerId`, `supervisingPartnerId`) | **Moves** selected roles (open/`completed` only) | Core handover; `closed`/`archived`/`aborted` untouched |
| `matters.opening_record_json.teamMemberIds` | **Optional swap** | Keeps team tidy without duplicates, keeps `teamMemberRoles` aligned, and never changes `restrictedAccessUserIds` or barrier membership (`R1114`) |
| `tasks` (open only) | **Moves** only when owner matches moved role (`from_person_id`); never moves `'handover_accept'` (`R1107`) | Closed tasks, comments, `created_by_id` stay history |
| `quotes` (open only, `prepared_by_id`) | **Moves** linked open quotes owned by `from_person_id` | Terminal quotes and `sent_by_person_id` stay history |
| `key_dates` (non-terminal only) | **Moves** `from_person_id` → `to_person_id` | Resolved/waived/N/A stay history |
| `undertaking` (`approvalRules: null`) | **`owner_id` moves** via `updateRegisterRecordOwnerInTx` (`to_person_id` must hold `undertaking:manage`, `R1084`); **`givenByPersonId` stays** | Direct owner transfer without rewriting who gave it |
| `complaint` (`approvalRules: null`) | **`owner_id` moves** via `updateRegisterRecordOwnerInTx` if `to_person_id` holds the register type's permission, else stays and records `flagged_manual` (`R1113`) | Non-approval operational register |
| `cdd` (`approvalRules: null`, client-scoped) | **`owner_id` stays** (client-scoped) | Not a matter handover record |
| `sign_off` (`approvalRules !== null`) | **`owner_id` stays**; pending `assigned_approver_id` moves if eligible, else clears & flags | `owner_id` is the requester & self-approval guard (`taskWorkflowRepository.ts:566`, `registers/index.ts:1448`) |
| `high_risk_opening` (`approvalRules !== null`) | **`owner_id` stays**; pending `assigned_approver_id` moves if eligible, else clears & flags | Preserves requester & `mustDifferFromPreviousApprover` |
| `breach` (`approvalRules !== null`) | **`owner_id` stays**; pending `assigned_approver_id` moves if eligible, else clears & flags | Preserves requester & self-approval guard |
| Custom firm register types | **`owner_id` stays** if `approvalRules !== null`; **moves** via `updateRegisterRecordOwnerInTx` if `approvalRules === null` and `to_person_id` holds that type's permission, else stays and records `flagged_manual` (`R1113`) | Same invariant for tenant-defined types |
| `enquiries` / `people` / `organisations` / historical actors | **Stays** | Handled in `S2-06b` (leavers) or immutable history |

- **Pending outbox status `'cancelled_handover'` (`R1081`, `R1115`):** On accept, cancel only `pending` internal `email_outbox` and `teams_activity_outbox` rows addressed to `from_person_id` about a record whose owner just moved (leaving rows already `'sending'`, rows to other recipients, client emails, and matter-level messages if `from_person_id` still holds another role on the matter). Extend the **email** (`dropped_chase_stopped`, email-only) and **Teams** (`dropped_unbound`, Teams-only) `CHECK` constraints separately, update both partial retention indexes, wire `'cancelled_handover'` into both `scrubExpiredOutboxContent` and `scrubExpiredTeamsOutboxContent`, `@platform/core-api` status types, and the Administration Outbox screen and status filter.
- **SharePoint & Outlook post-commit:** Call `syncMatterLifecycleOnSaveSync` (`documentStoreServices.ts:1207-1369`) for **all** moved matters (ordinary and restricted), and `syncKeyDateCalendarsForMatterIds` (`keyDateCalendarSyncService.ts:534`) to remove old Outlook events and create eligible new ones.
- **Simple extension seam:** Static typed array `HANDOVER_RECORD_PARTICIPANTS` (`recordType`, `previewInTx`, `transferInTx`, `barrierCheckKey`) in `src/server/matterHandoverServices.ts` for `S2-11` and `S2-12`.
- **`handover_note` & `matter_handover_items` (`R1082`, `R1086`):** `handover_note` is allowed on `'interactive'` handovers only and readable solely by users passing `canPersonAccessMatter` (live `ViewerBarrierContext`). `matter_handover_items` rows are readable only by users who can access each linked record under live `ViewerBarrierContext`. `audit_entries` logs IDs, roles, outcome, and counts only — never `handover_note`, titles, client names, or barrier names.

### 3. Migration (`0035`), rollback, hosting models & API

- **`0035_matter_handovers_expand`:** Creates `public.matter_handovers` (incl. `CHECK (kind = 'interactive' OR handover_note IS NULL)` and `uq_matter_handovers_one_open_per_matter`), `public.matter_handover_items`, `'HO'` sequence counter, and separately widens `email_outbox` (`dropped_chase_stopped` kept) and `teams_activity_outbox` (`dropped_unbound` kept) `status CHECK` + partial retention indexes for `'cancelled_handover'`.
- **Reset, purge & merge (`R1116`):** Register `matter_handovers` / `matter_handover_items` in `storePostgresImport.ts` purge order before `matters` and `people`, guard single matter/person deletes cleanly against `ON DELETE RESTRICT`, and repoint `from_person_id` / `to_person_id` / actor columns during person merge (`survivor_id` / `merged_id`).
- **Rollback (`downSql`):** Maps `'cancelled_handover'` to `'dropped_allowlist'` before restoring prior `CHECK`s and indexes (preserving history), drops both tables, and removes `'HO'` counter. Already-transferred ownership stays intact.
- **Hosting models & API:** Identical across `single_tenant` and `multi_tenant` (`SET LOCAL ROLE`, zero new Bicep/env vars). Zero new permissions. `@platform/core-api` bumps additively `2.10.0 → 2.11.0`.

### 4. Help and backlog changes

- **Help:** Update `src/docs/articles/matters-enquiries-tasks-and-navigation.ts` (handover-only rule, empty-role exception, propose/accept/decline/withdraw) and `src/docs/articles/information-barriers.ts` (non-leaking refusal, mid-proposal barrier auto-cancel).
- **Backlog (`docs/roadmap/feature-list.md` row `13` → stays `Partly built`):** Add interactive handover workflow, `S2-D10`/`S2-D14` checks (`config: { rbac }`, empty-role exception), `'cancelled_handover'` outbox scrubbing, and ordinary-matter SharePoint sync. Note `S2-06b` remains for unified leaver handover.

### 5. Tests

- **`core/tests/matter-handover-s206a.test.ts`** (two-tenant PG16): `S2-D10`/`S2-D14` (tenant RBAC override, `teamMemberIds` stays on `matter:edit`, empty-role fill exception, **clear-then-fill refusal on opened matters (`R1092`)**, `practiceAreaId` guard); propose/accept/decline/withdraw/cancel; outgoing leaver may still be handed over while incoming leaving cancels the proposal (`R1090`); unrelated `row_version` edit does **not** cancel (`R1075`); task + email notification with zero leaks & mid-proposal barrier auto-cancel (`R1078`); server role eligibility (`R1079`); one-open-proposal unique index (`R1080`); `sign_off`/`high_risk_opening`/`breach`/custom-approval `owner_id` stays (`R1067`); `undertaking:manage` check (`R1084`); `'cancelled_handover'` retention scrub (`R1081`); non-leaking `HANDOVER_RECIPIENT_INELIGIBLE`; `handover_note` & `matter_handover_items` visibility; ordinary-matter SharePoint sync; existing leaver handover still passes; tampered ID & forged tenant claim.
- **`e2e/s2-06a-interactive-handover.spec.ts`**: fee earner edits `teamMemberIds` (allowed) and tries changing partner (blocked); empty role filled by partner; propose handover with note, recipient accepts via task, old owner sees updated matter.

### 6. Out of scope

- Unified leaver handover, ADR 0044 staff-matter hold-back, confirmation task, and persisted leaver SharePoint jobs (`S2-06b`).
- `S2-11` third-party instructions and `S2-12` appointments (plug into `HANDOVER_RECORD_PARTICIPANTS`).

### 7. Commits in order

1. Migration `0035`, `@platform/core-api` `2.11.0`, `'cancelled_handover'` outbox scrubbing & Admin Outbox filter, `TenantMatterHandoverRepository`.
2. `S2-D10`/`S2-D14` fixes in `saveMatterRecord` (`config: { rbac }`, empty-role exception, `teamMemberIds` kept on `matter:edit`) & `MatterFormClient` `practiceAreaId` guard.
3. `src/server/matterHandoverServices.ts`: interactive lifecycle, role-fit & non-leaking checks, notification/task, register `owner_id` rule, SharePoint/calendar sync, `HANDOVER_RECORD_PARTICIPANTS`.
4. Handover UI drawer/task view, tests, E2E, Help, `feature-list.md` row `13`, and release notes.

### 8. Risks

| Risk | Mitigation |
|---|---|
| Error message or email reveals barrier | Uniform `HANDOVER_RECIPIENT_INELIGIBLE`, zero confidential email fields |
| Mid-proposal barrier leaks matter title | Task, note, and title hide via `ViewerBarrierContext`; proposal cancels silently |
| Cancelled handover emails never scrubbed | `'cancelled_handover'` added to CHECK, both indexes, and both scrubbers |

### 9. Owner spot check (after Stage 2 demo update)

As a legal secretary, confirm you can change a partner on a draft but not on an opened matter; as a fee earner, confirm you can still add a team member; as a partner, fill an empty role, then propose a handover with a note and accept it as the incoming colleague via their task.

### 10. PR review fixes applied (`R1117`–`R1127`, carried forward `R1128`)

- **`R1117`–`R1119`:** Accept response, preview counts, and history task/quote/register items all filter by live visibility (barriers, linked records, staff matters, register permissions); accept audit text omits item counts.
- **`R1120`–`R1125`:** Full reloaded matters passed to post-commit SharePoint sync; `hasActorAlreadyApprovedInActiveCycle` shared for `mustDifferFromPreviousApprover`; `handoverBarrierCancellation.ts` locks matters ascending before proposals and covers additional clients; single generic `matter-handover-cancelled` audit in `cancelOpenHandoverProposalAndCloseTaskInTx` plus `matter-handover-refused` on `matter`; five non-handover saves in `services.ts` lock and re-read matters in-TX; `recordOwnerId` restored on draft/prospective role edits and moved on handover only on the outgoing person's last role.
- **`R1126`–`R1127`:** Deterministic both-order race tests, unified person merge tested through `executeMerge`, task page `linkedHandover` visibility guard for barred and staff matters, shared plain-English labels, drawer `supervisingPartnerByEmployeeId`, and uniform `NOT_FOUND` replies on accept/decline/withdraw.
- **`R1128`:** Carried forward to [s2-06b-leaver-handover.md](s2-06b-leaver-handover.md) (leaver lock order and transactional matter re-reading).
