# S2-06: Matter handover (`13`)

| | |
|---|---|
| Backlog | `13` (*Matter transfer*) |
| Decision | Proposed [ADR 0046](../../decisions/0046-matter-handover.md) and Proposed [ADR 0044 amendment](../../decisions/0044-information-barriers.md); `S2-D9`, `S2-D10`, `S2-D14` |
| Stage plan | WP2, second slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-06-matter-handover`, from `S2-05` |
| Change class | Core schema/repository + extracted host service + UI + Help |
| Layer | `core/src/api/`, `core/src/tenancy/`, `src/server/` (new `matterHandoverServices.ts`), `src/components/`, `src/docs/articles/` |
| Size | **L** (5–6 days; optional split proposed below: `S2-06a` 3d + `S2-06b` 2–3d) |
| Depends on | `S2-05` (undertaking owner transfer, immutable `givenByPersonId`, closed-like statuses) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (`develop` at `a6d165b`)

**Module headroom & guards:** `src/server/services.ts` is `39,957` lines (ceiling `40,977`); `src/server/informationBarrierServices.ts` is `6,190` lines (ceiling `6,274`). New logic lives in `src/server/matterHandoverServices.ts` registered in `EXTRACTED_SERVICE_MODULES` (`src/server/__tests__/serviceModuleBoundaries.test.ts:19-37`). `src/server/__tests__/includeRestrictedGuard.test.ts:22-45` caps bypasses at `203`; do **not** raise any cap.

**Verified gaps at `a6d165b`:**
- **`saveMatterRecord` (`src/server/services.ts:6759-6779`):** Checks `matter:reassign_ownership` only for `deptChanged || teamChanged` (not `leadFeeEarnerId`, `responsiblePartnerId`, `supervisingPartnerId`, or `teamMemberIds`), **omits `config: { rbac: matterRbacConfig }`** (`:6764-6767`), and checks `if (existing)` (blocking drafts/prospective too; `existingHasOpened` is computed at `:7496-7498`).
- **`MatterFormClient.tsx`:** Leaves partner/FE/supervisor/team inputs editable when `!isReadOnlyFeeEarner` (`:7328, :7348, :12407`). On `practiceAreaId` change (`:7144-7213`), it **unconditionally clears/resets `responsiblePartnerId` (`:7188-7198`) and `leadFeeEarnerId` (`:7200-7210`)** even on opened matters when `!canReassignOwnership`. AI extraction (`POST /api/matters/extract`, `:2476-2535`) only fills form state; `createRecordFromPms` (`services.ts:17948-18007`) creates new matters only.
- **`reassignLeaverOwnedRecords` (`src/server/services.ts:1634-2047`):** Moves closed/archived/aborted matters too (`matterRepository.ts:2456-2462, 2725-2767`). Updates partner/FE/supervisor, open tasks (`informationBarrierServices.ts:5223-5277`), open enquiries (`:1892-1911`), people (`:1748-1784`), and organisations (`:1786-1823`). Skips `teamMemberIds`, `relationshipPartnerId`, `recordOwnerId`, `register_records` (incl. undertakings), `key_dates`, `quotes`, `teams` (`savePersonRecord:3317-3325` strips leavers), and ordinary-matter SharePoint sync (`:2000-2029` syncs restricted matters only).
- **Staff-matter self-handover bug:** On unbarriered staff matters, `reassignLeaverOwnedRecords` (`:1853-1864`) unconditionally adds `toEmployeeId` to `restrictedAccessUserIds` without checking whether `toEmployeeId` is the subject. `computeStaffMatterStatus` (`src/domain/employment.ts:838-868`) checks `clientId` and `additionalClientIds` only, missing `matter_parties`.
- **`LEAVER_HANDOVER_LIMIT = 500`** (`src/server/pageLoaders.ts:306, 1987, 1994`) bounds the Person profile **UI preview only**; `reassignLeaverOwnedRecords` itself has no 500-row cap.
- **`keyDates.ts` visibility throw (`src/domain/keyDates.ts:1085-1087, 1792-1794`):** `reassignKeyDateTeamAndOwners` throws `KEY_DATE_VALIDATION_ERROR` if any responsible person cannot access the matter, and solo-`admin` lacks `keydate:edit` (`:273-280`).
- **Pending outbox:** `outboxRepository.ts:2713-2758` re-checks barriers at drain time, but does not cancel pending emails/Teams alerts queued for a departing owner.

**Optional split proposal (because estimate is 5–6 days):**
- **`S2-06a` (3 days):** Migration `0035`, `S2-D10`/`S2-D14` guards + `practiceAreaId` fix, interactive handover workflow (`propose`/`accept`/`decline`/`withdraw`), non-leaking barrier/party checks, handover note, SharePoint & calendar sync.
- **`S2-06b` (2–3 days):** Unified leaver handover (open matters only, moving key dates/registers/quotes/team membership), ADR 0044 staff-matter guard & extended barrier review tasks, outbox cancellation, `S2-D9` confirmation task, preview exact totals.

### 2. Design — who, when and lifecycle

- **Roles covered:** `leadFeeEarnerId`, `responsiblePartnerId`, and `supervisingPartnerId`. One handover may transfer 1, 2, or all 3 roles held by `fromPersonId`, plus optional `teamMemberIds` swap.
- **Edit form vs handover (recommended for owner decision):** Route **all** fee earner and partner changes on opened matters through handover (`matter:reassign_ownership` required on both propose and edit guards). Keep department/team-only edits open to `matter:reassign_ownership` holders when ownership people stay unchanged. Fix `MatterFormClient.tsx:7188-7210` so changing `practiceAreaId` on an opened matter never clears `responsiblePartnerId` or `leadFeeEarnerId`.
- **`S2-D10` / `S2-D14` on every route:**
  - `saveMatterRecord`: when `matterHasOpened(existing)`, any change to `leadFeeEarnerId`, `responsiblePartnerId`, `supervisingPartnerId`, `teamMemberIds`, `owningDepartmentId`, or `owningTeamId` checks `matter:reassign_ownership` **with `config: { rbac: matterRbacConfig }`**. Drafts and Prospective matters remain editable by any `matter:edit` holder.
  - AI extraction and `MatterFormClient` respect the same server check; `createRecordFromPms` sets initial owners on new matters only.
- **Interactive handover lifecycle (`public.matter_handovers`):**
  - `proposed` → `accepted` (transfers atomically), `declined` (by recipient), `withdrawn` (by proposer or any `matter:reassign_ownership` holder), or `cancelled` (if the matter closes/aborts/archives, its ownership/row version drifts, or either person becomes a leaver before accept).
  - **No response:** stays `'proposed'` indefinitely with no automatic transfer.
  - **Permissions (zero new permissions):** Propose/withdraw requires `matter:reassign_ownership` + `canPersonAccessMatter` (with live `ViewerBarrierContext`); accept/decline is restricted to the named active `to_person_id`.
- **Leaver handover (`S2-D9`):** Requires `employee:edit_core` + `matter:reassign_ownership` (same as today). Moves eligible records **immediately** and creates a confirmation task (`autoTrigger: 'handover_confirm'`) for `to_person_id` showing non-confidential counts of accessible moved items only. Confirming stamps `confirmed_at`/`confirmed_by_id`; leaving it unconfirmed does not revert ownership.

### 3. Complete responsible-person inventory (`0001..0033`)

| Table / field (`migrations/index.ts`) | Interactive handover (1 matter) | Leaver handover | Why |
|---|---|---|---|
| `matters.responsible_fee_earner_id` / `responsible_partner_id` / `supervisor_id` | **Moves** selected roles (open/`completed` only) | **Moves** all held roles (open/`completed` only) | Core matter ownership; `closed`/`archived`/`aborted` untouched |
| `matters.opening_record_json.teamMemberIds` | **Optional swap** | **Moves** (`from` → `to`, deduped) on open/`completed` | Keeps matter team valid without widening barriers |
| `matters.opening_record_json.relationshipPartnerId` / `recordOwnerId` | Stays | **Moves** on open/`completed` | Avoids orphaned relationship/record owner |
| `matters.restricted_access_user_ids_json` | Never auto-widened | Swaps on unbarriered staff matter **unless `to` is subject/party** (flagged!) | ADR 0044 + Proposed staff-matter amendment |
| `matters.department_id` / `team_id` | Stays (separate edit) | Stays | Organisational unit unchanged by person handover |
| `tasks.assigned_person_id` / `assigned_person_ids_json` (open only) | **Moves** only when owner matches moved role (`fromPersonId`) | **Moves** all open tasks assigned to leaver | Closed tasks (`Done`/`Cancelled`), `created_by_id`, comments stay history |
| `enquiries.assigned_to_id` (open only) | Stays (enquiry links matter only post-convert) | **Moves** open enquiries | `taken_by_id`, `created_by_id`, closed enquiries stay history |
| `quotes.prepared_by_id` (`feeEarnerId`, open only) | **Moves** linked open quotes owned by `fromPersonId` | **Moves** all open quotes | `sent_by_person_id`, terminal quotes stay history |
| `key_dates.responsible_person_ids` (non-terminal only) | **Moves** `from` → `to` on matter's open key dates | **Moves** all open key dates (dedicated leaver path) | Resolved/waived/N/A stay history |
| `register_records.owner_id` (open/non-terminal) | **Moves** on matter (incl. undertakings) | **Moves** all open records (incl. undertakings) | Decided/closed records stay history |
| `register_records.assigned_approver_id` (open/pending) | **Moves** if eligible role + not self-approval; else **flagged** | **Moves** if eligible; else clears & **flags** for R&C/team | Preserves `mustDifferFromPreviousApprover` and `allowedApproverRoles` |
| `register_records.field_values_json.givenByPersonId` | **Stays immutable** | **Stays immutable** | Fact of who gave the undertaking (`ADR 0032`) |
| `people` (`supervisor_id`, `relationshipOwnerId`, `recordOwnerId`, `verificationReviewerId`) & `organisations` (`relationship_partner_id`, `recordOwnerId`, `reviewerId`) | Stays | **Moves** (existing + `supervisor_id`) | Non-matter HR/CRM ownership |
| `teams.member_ids_json` / `lead_ids_json` | Stays | **Flagged** (existing `savePersonRecord` strips leaver; warn if team left with 0 leads) | Avoids silent team-lead privilege grant |
| `communication_chases` | Dynamic on next sweep | Dynamic (`needs_owner` re-checked) | No stored owner column |
| `email_outbox` / `teams_activity_outbox` (`pending` internal for old owner) | **Cancelled** (`'cancelled_handover'`) | **Cancelled** (`'cancelled_handover'`) | Prevents stale reminders to old owner |
| Historical actors (`created_by_id`, `decided_by_id`, `verifiedById`, docs, MOA, audit, `matter_parties`, `information_barrier_principals`) | **Stays immutable** | **Stays immutable** | Immutable history / ADR 0044 Decision 13 |

**Closed-like matters:** `closed`, `archived`, and `aborted` (`aborted_lost`) are left untouched. **`completed`** matters remain eligible (`S2-D15`).

**Undertakings when runner lacks `undertaking:manage`:** Dedicated `src/server/matterHandoverServices.ts` moves `owner_id` (never `givenByPersonId`) under handover authority (`employee:edit_core` + `matter:reassign_ownership` for leavers, or accepted interactive handover) without granting `admin` interactive `undertaking:manage` or `keydate:edit`.

**Pending notifications, reminders & Outlook:** Pending internal `email_outbox` and `teams_activity_outbox` rows linked to moved matters/records for `from_person_id` are marked `'cancelled_handover'` in-TX. Existing `task_reminder_states` / `key_date_reminder_states` key by recipient/state so new owners receive future reminders cleanly. Post-TX, `syncKeyDateCalendarsForMatterIds` (`src/server/keyDateCalendarSyncService.ts:534`) removes `from_person_id`'s Outlook events and syncs eligible `to_person_id` events (never creating events for barrier-blocked recipients).

**SharePoint on ordinary matters:** Call `syncMatterLifecycleOnSaveSync` (`src/server/documentStoreServices.ts:1207-1369`) post-TX for **all** moved matters (both ordinary and restricted), so outsider individual grants add/remove and `inherit: true` restores cleanly.

**Extension seam for `S2-11` / `S2-12`:** A static typed array `HANDOVER_RECORD_PARTICIPANTS` in `src/server/matterHandoverServices.ts` (each entry provides `recordType`, `previewInTx`, `transferInTx`, `barrierCheckKey`) lets third-party instructions and appointments join with one small entry — no general framework.

### 4. Barriers and staff matters

- **Interactive non-leaking refusal:** Check (a) active employee, (b) primary/additional client or `matter_parties` (`entity_type = 'person'`, `acting_solicitor_person_id`), and (c) `canPersonAccessMatter` (with live `ViewerBarrierContext`). Evaluate in constant order and return one uniform code **`HANDOVER_RECIPIENT_INELIGIBLE`** (*"This person cannot take over this matter. Choose another colleague or contact Risk & Compliance."*). Repeat identically under `FOR UPDATE` on accept. Zero timing hints, zero counts, zero notification to `to_person_id`, zero-PII audit.
- **Leaver handover + barriers (ADR 0044 Decisions 13 & 15 extended):** Never modify `information_barrier_principals`. Move blocked open matters and their open tasks, enquiries, quotes, key dates (via dedicated leaver repository method, bypassing `keyDates.ts`'s interactive throw), and register records so nothing is orphaned while staying hidden from `toEmployeeId`. Extend `createAllLeaverBarrierReviewTasksInTx` (`informationBarrierServices.ts:5283-5476`) to include key-date, register-record, and quote counts in the count-only `barrier_leaver_reassignment` R&C task.
- **Leaver staff matter where `toEmployeeId` is the subject:** Check `client_id`, `additional_client_ids_json`, and `matter_parties`. Hold that matter and its open child records back (never modifying `restricted_access_user_ids_json`), and raise an urgent idempotent count-only review task (`autoTrigger: 'staff_matter_leaver_reassignment'`, zero titles/client names) assigned to active non-conflicted `matter:restricted:access` / `barrier:manage` holders (falling back to count-only admin alert).

### 5. Safety, concurrency, audit and `handover_note`

- **Single TX & lock order:** Interactive accept acquires `pg_try_advisory_xact_lock`, locks `matters FOR UPDATE`, then `matter_handovers FOR UPDATE` (`expected_matter_row_version` checked, returning `HANDOVER_CONCURRENCY_CONFLICT` if stale), then child records. Leaver handover acquires a per-leaver advisory lock and locks affected `matters` in ascending `id` order before children, supporting safe batching when >250 matters move.
- **`LEAVER_HANDOVER_LIMIT = 500`:** Update the Person profile preview loader (`src/server/pageLoaders.ts:306`) to show exact SQL totals alongside the 500-row UI preview so nothing looks truncated or missed.
- **Audit & `handover_note`:** `handover_note` is stored on `public.matter_handovers` and readable only by viewers passing `canPersonAccessMatter` (with live `ViewerBarrierContext`) on `matter_id`. `audit_entries` logs IDs, roles, outcome, and aggregate counts only — never `handover_note`, client names, matter titles, or barrier names.

### 6. Migration (`0035`), rollback, hosting models & API

- **Migration `0035_matter_handovers_expand`:** Creates `public.matter_handovers`, `public.matter_handover_items`, `'HO'` sequence counter, partial unique overlap index, and widens `email_outbox` / `teams_activity_outbox` `status CHECK` with `'cancelled_handover'`. Purely additive; existing data untouched.
- **Rollback (`downSql`):** Maps `'cancelled_handover'` outbox rows to `'dropped_allowlist'` before restoring prior `CHECK`s, drops both handover tables, and removes `'HO'` counter. Already-transferred ownership stays in place.
- **Hosting models:** Identical across `single_tenant` and `multi_tenant` (`SET LOCAL ROLE`, zero new env vars/Bicep).
- **Permissions & API:** Zero new permissions. `@platform/core-api` bumps additively `2.10.0 -> 2.11.0`.

### 7. Help and backlog changes

- **Help articles:** Update `src/docs/articles/leavers-and-reassignment.ts` (closed matters untouched, extended record coverage, staff-matter hold-back, confirmation task, exact preview totals), `src/docs/articles/matters-enquiries-tasks-and-navigation.ts` (propose/accept/decline/withdraw handover, `S2-D10`/`S2-D14`), and `src/docs/articles/information-barriers.ts` (non-leaking refusal, extended count-only tasks).
- **Exact backlog row update (`docs/roadmap/feature-list.md`):**
  - **Row `13` (*Matter transfer*) → `Completed`:** What exists: formal interactive handover workflow (`proposed`/`accepted`/`declined`/`withdrawn`/`cancelled`) with note, acceptance, audit and `S2-D10`/`S2-D14` checks (`config: { rbac }`) on opened matters; unified leaver handover moving open matters (`closed`/`archived`/`aborted` untouched), tasks, enquiries, quotes, key dates, register records (incl. undertakings with immutable `givenByPersonId`), team membership, SharePoint sync on ordinary matters, Outlook cleanup, and outbox cancellation; non-leaking barrier/party refusals; ADR 0044 staff-matter subject guard and extended count-only R&C tasks; `S2-D9` confirmation task. What's missing: `–`.

### 8. Tests

- **`core/tests/matter-handover-s206.test.ts`** (two-tenant PG16): `S2-D10`/`S2-D14` across opened vs draft/prospective (with tenant RBAC override & `practiceAreaId` guard); interactive propose/accept/decline/withdraw/cancel; concurrent accept/close race; non-leaking `HANDOVER_RECIPIENT_INELIGIBLE` (party, client, barrier, staff matter); `handover_note` barrier gating; pending outbox cancellation; ordinary-matter SharePoint sync; tampered ID & forged tenant claim.
- **`core/tests/leaver-handover-s206.test.ts`** (two-tenant PG16): closed/archived/aborted untouched & `completed` moved; moves quotes, key dates (no `keyDates.ts` throw under barrier), undertakings (by `admin` without `undertaking:manage`, `givenByPersonId` immutable), tasks, enquiries, team membership; staff-matter subject hold-back (`client_id`, `additional_client_ids`, `matter_parties`); extended count-only R&C review task; `S2-D9` confirmation task; >500 preview exact totals; two-tenant isolation.
- **`e2e/s2-06-matter-handover.spec.ts`**: propose handover with note, recipient accepts, old owner sees updated matter, `legal_secretary` blocked on opened matter but allowed on draft.

### 9. Out of scope

- `S2-11` third-party instructions and `S2-12` appointments (they plug into `HANDOVER_RECORD_PARTICIPANTS`).
- Automatic expiry/escalation of unanswered interactive handovers.
- Changing historical attribution columns or immutable `givenByPersonId`.
- Automatic reassignment of `teams.lead_ids_json`.

### 10. Commits in order

1. Migration `0035`, `@platform/core-api` `2.11.0`, `TenantMatterHandoverRepository`.
2. `S2-D10`/`S2-D14` RBAC fixes in `saveMatterRecord` and `MatterFormClient` `practiceAreaId` guard.
3. `src/server/matterHandoverServices.ts`: interactive workflow, non-leaking checks, outbox cancellation, SharePoint/calendar sync, `HANDOVER_RECORD_PARTICIPANTS`.
4. Unified leaver handover, ADR 0044 staff-matter guard, extended count-only R&C tasks, confirmation task, exact preview totals.
5. UI (handover drawer/inbox, confirmation task), tests, E2E, Help articles, `feature-list.md` row `13`, and release notes.

### 11. Risks

| Risk | Mitigation |
|---|---|
| Error message/timing leaks barrier existence | Uniform `HANDOVER_RECIPIENT_INELIGIBLE`, constant-step check, zero recipient alert |
| `admin` blocked from moving undertakings/key dates on leaver | Dedicated handover repository update under handover authority, zero interactive grant |
| Long leaver transaction locks >250 matters | Per-leaver advisory lock, ascending `matters.id` lock order, batched processing |
| Unassigned staff matter after subject collision | Urgent count-only `staff_matter_leaver_reassignment` task + admin fallback alert |

### 12. Owner spot check (after Stage 2 demo update)

Try changing a fee earner on an opened matter as a legal secretary (blocked) vs a draft (allowed); propose an interactive handover with a note and accept it as the new owner; run a leaver handover on a colleague with open undertakings, key dates, and a closed matter (closed matter untouched, undertakings moved with giver unchanged, confirmation task created).
