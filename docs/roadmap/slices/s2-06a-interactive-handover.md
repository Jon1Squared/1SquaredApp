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

### 1. What exists today (`develop` at `a6d165b`)

**Module headroom & guards:** `src/server/services.ts` is `39,957` lines (ceiling `40,977`); `src/server/informationBarrierServices.ts` is `6,190` lines (ceiling `6,274`). New logic lives in `src/server/matterHandoverServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`). `includeRestrictedGuard.test.ts:22-45` caps bypasses at `203`; do **not** raise any cap.

**Verified gaps for `S2-06a`:**
- **`saveMatterRecord` (`src/server/services.ts:6759-6779`):** Checks `matter:reassign_ownership` only for `deptChanged || teamChanged` (not `leadFeeEarnerId`, `responsiblePartnerId`, or `supervisingPartnerId`), **omits `config: { rbac: matterRbacConfig }`** (`:6764-6767`), and checks `if (existing)` (blocking drafts/prospective too; `existingHasOpened` is at `:7496-7498`).
- **`MatterFormClient.tsx`:** Leaves partner/FE/supervisor inputs editable (`:7328, :7348, :12407`). On `practiceAreaId` change (`:7144-7213`), it unconditionally clears/resets `responsiblePartnerId` (`:7188-7198`) and `leadFeeEarnerId` (`:7200-7210`) even on opened matters when `!canReassignOwnership`. AI extraction (`POST /api/matters/extract`, `:2476-2535`) only fills form state; `createRecordFromPms` (`services.ts:17948-18007`) creates new matters only.
- **No handover workflow exists.** Changing ownership on an opened matter overwrites fields directly with no handover note, acceptance step, or record ledger.
- **Outbox retention (`core/src/tenancy/outboxRepository.ts:1452`):** `scrubExpiredOutboxContent` and both partial retention indexes (`migrations/index.ts:4553-4554, 4903`) list exact finished statuses (`'sent'`, `'dropped_allowlist'`, `'dropped_barrier'`, `'dropped_chase_stopped'`, `'failed_permanent'`).
- **Existing leaver handover stays untouched in `S2-06a`:** `reassignLeaverOwnedRecords` (`services.ts:1634-2047`) continues to work unchanged until `S2-06b`.

### 2. Design — smallest change that works

#### A. Ownership rules on opened matters (`S2-D10`, `S2-D14`, `R1076`, `R1077`, `R1079`)
- **Roles covered:** `leadFeeEarnerId`, `responsiblePartnerId`, and `supervisingPartnerId` (one handover may move 1, 2, or all 3 roles held by `from_person_id`, plus optional `teamMemberIds` swap).
- **`teamMemberIds` stays on `matter:edit` (`R1076`):** Fee earners can still add or remove colleagues in `opening_record_json.teamMemberIds` without `matter:reassign_ownership`.
- **Handover-only on opened matters (owner decision 1, `R1077`, `R1092`):** On opened matters (`matterHasOpened(existing)`), replacing **or clearing** a populated `leadFeeEarnerId`, `responsiblePartnerId`, or `supervisingPartnerId` on `saveMatterRecord` (and on the edit form) is refused and directed to the handover workflow, preventing a clear-then-fill bypass. **One exception:** a `matter:reassign_ownership` holder (evaluated with `config: { rbac: matterRbacConfig }`) may fill an **empty (`null`)** role directly on the edit form, passing the same role-eligibility, party, barrier, and staff-matter checks plus an audit entry. Department and team changes continue to require `matter:reassign_ownership`.
- **Draft & Prospective matters (`S2-D14`):** Remain freely editable by anyone holding `matter:edit`.
- **`practiceAreaId` guard:** Fix `MatterFormClient.tsx:7188-7210` so changing `practiceAreaId` on an opened matter never clears or overwrites `responsiblePartnerId` or `leadFeeEarnerId`.
- **Server role eligibility (`R1079`):** Extract/reuse the exact partner and fee-earner list rules from `MatterFormClient.tsx:770-805` (`filterEmployeesForMatterDepartment` with `includeSupervisingPartners`) on the server during propose, accept, and empty-role fill.

#### B. Interactive handover lifecycle (`src/server/matterHandoverServices.ts`)
- **States:** `proposed` → `accepted`, `declined`, `withdrawn`, or `cancelled`.
- **One open proposal per matter (`R1080`):** Simple partial unique index `uq_matter_handovers_one_open_per_matter` on `(tenant_id, matter_id) WHERE status = 'proposed' AND matter_id IS NOT NULL` (no JSONB role-overlap index).
- **Staleness rule (`R1075`, `R1090`):** Unrelated edits changing `matters.row_version` do **not** cancel an open proposal. On accept, lock `matters FOR UPDATE` then `matter_handovers FOR UPDATE`, and check only that:
  1. the matter is not `closed`, `archived`, or `aborted`;
  2. each selected role still belongs to `from_person_id`;
  3. the **incoming** person (`to_person_id`) is an active employee (`from_person_id` may be a leaver so a staff matter held back during `S2-06b` can still be handed over to a third person — `R1090`); and
  4. `to_person_id` is still eligible (role-fit, `undertaking:manage` if open undertakings move, not a party/client, passes `canPersonAccessMatter`).
  If any check fails (including if `to_person_id` leaves while proposed — **not** if `from_person_id` leaves), transition the proposal to `'cancelled'` cleanly.
- **No response:** Stays `'proposed'` indefinitely (no auto-transfer).
- **Permissions (zero new permissions):** Propose/withdraw requires `matter:reassign_ownership` + `canPersonAccessMatter` (live `ViewerBarrierContext`). Accept/decline is restricted to the named active `to_person_id`.
- **How the recipient finds out (`R1078`):** Proposing creates a linked `'handover_accept'` task plus an in-app notification and email via existing helpers (subject to normal task reminders), containing **no** confidential matter details. If a barrier is added after proposing, the task, `handover_note`, and matter title hide immediately from `to_person_id`, and attempting to accept (or the barrier change itself) cancels the proposal with a generic non-leaking notice.
- **Non-leaking refusal:** Check (a) active employee, (b) role eligibility (`R1079`), (c) `undertaking:manage` if open undertakings will move (`R1084`), (d) not primary/additional client or `matter_parties` person / acting solicitor, and (e) `canPersonAccessMatter` (live `ViewerBarrierContext`). Return one uniform code **`HANDOVER_RECIPIENT_INELIGIBLE`** (*"This person cannot take over this matter. Choose another colleague or contact Risk & Compliance."*), with zero barrier details, counts, or recipient alerts.

#### C. Records that move on accept, register table (`R1067`) & outbox (`R1081`)

| Record / built-in register type | `owner_id` / field on interactive accept | Why |
|---|---|---|
| `matters` (`leadFeeEarnerId`, `responsiblePartnerId`, `supervisingPartnerId`) | **Moves** selected roles (open/`completed` only) | Core handover; `closed`/`archived`/`aborted` untouched |
| `matters.opening_record_json.teamMemberIds` | **Optional swap** | Keeps team tidy without widening barriers |
| `tasks` (open only) | **Moves** only when owner matches moved role (`from_person_id`) | Closed tasks, comments, `created_by_id` stay history |
| `quotes` (open only, `prepared_by_id`) | **Moves** linked open quotes owned by `from_person_id` | Terminal quotes and `sent_by_person_id` stay history |
| `key_dates` (non-terminal only) | **Moves** `from_person_id` → `to_person_id` | Resolved/waived/N/A stay history |
| `undertaking` (`approvalRules: null`) | **`owner_id` moves** (`to_person_id` must hold `undertaking:manage`, `R1084`); **`givenByPersonId` stays** | Direct owner transfer without rewriting who gave it |
| `complaint` (`approvalRules: null`) | **`owner_id` moves** | Non-approval operational register |
| `cdd` (`approvalRules: null`, client-scoped) | **`owner_id` stays** (client-scoped) | Not a matter handover record |
| `sign_off` (`approvalRules !== null`) | **`owner_id` stays**; pending `assigned_approver_id` moves if eligible, else clears & flags | `owner_id` is the requester & self-approval guard (`taskWorkflowRepository.ts:566`, `registers/index.ts:1448`) |
| `high_risk_opening` (`approvalRules !== null`) | **`owner_id` stays**; pending `assigned_approver_id` moves if eligible, else clears & flags | Preserves requester & `mustDifferFromPreviousApprover` |
| `breach` (`approvalRules !== null`) | **`owner_id` stays**; pending `assigned_approver_id` moves if eligible, else clears & flags | Preserves requester & self-approval guard |
| Custom firm register types | **`owner_id` stays** if `approvalRules !== null`; **moves** if `approvalRules === null` | Same invariant for tenant-defined types |
| `enquiries` / `people` / `organisations` / historical actors | **Stays** | Handled in `S2-06b` (leavers) or immutable history |

- **Pending outbox status `'cancelled_handover'` (`R1081`):** On accept, pending internal `email_outbox` and `teams_activity_outbox` rows linked to moved records for `from_person_id` are marked `'cancelled_handover'` in-TX. Wire `'cancelled_handover'` into: `CHECK` constraints, **both** partial retention indexes, `scrubExpiredOutboxContent` and Teams scrubbing (`core/src/tenancy/outboxRepository.ts:1452`), `@platform/core-api` status types, and the Administration Outbox screen and status filter (reusing `'dropped_barrier'`/`'dropped_allowlist'` would mislead compliance reviews).
- **SharePoint & Outlook post-commit:** Call `syncMatterLifecycleOnSaveSync` (`documentStoreServices.ts:1207-1369`) for **all** moved matters (ordinary and restricted), and `syncKeyDateCalendarsForMatterIds` (`keyDateCalendarSyncService.ts:534`) to remove old Outlook events and create eligible new ones.
- **Simple extension seam:** Static typed array `HANDOVER_RECORD_PARTICIPANTS` (`recordType`, `previewInTx`, `transferInTx`, `barrierCheckKey`) in `src/server/matterHandoverServices.ts` for `S2-11` and `S2-12`.
- **`handover_note` & `matter_handover_items` (`R1082`, `R1086`):** `handover_note` is allowed on `'interactive'` handovers only and readable solely by users passing `canPersonAccessMatter` (live `ViewerBarrierContext`). `matter_handover_items` rows are readable only by users who can access each linked record under live `ViewerBarrierContext`. `audit_entries` logs IDs, roles, outcome, and counts only — never `handover_note`, titles, client names, or barrier names.

### 3. Migration (`0035`), rollback, hosting models & API

- **`0035_matter_handovers_expand`:** Creates `public.matter_handovers` (incl. `CHECK (kind = 'interactive' OR handover_note IS NULL)` and `uq_matter_handovers_one_open_per_matter`), `public.matter_handover_items`, `'HO'` sequence counter, and widens `email_outbox` / `teams_activity_outbox` `status CHECK` + partial retention indexes for `'cancelled_handover'`.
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
