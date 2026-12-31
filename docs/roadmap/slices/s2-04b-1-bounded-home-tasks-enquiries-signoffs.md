# S2-04b-1: Bounded page loads: Home — tasks, enquiries and sign-offs (`B40`)

| | |
|---|---|
| Backlog | `B40` (*Remaining unbounded visible-list loaders*, shrinks `loadHomePageData` from 4 callees to 1) |
| Decision | No ADR needed. Split from `S2-04b` by product owner decision 5 (29 December 2026) |
| Stage plan | WP1, fifth slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-04b-1-bounded-home-tasks-enquiries-signoffs`, from `S2-04a`, targeting `develop` |
| Change class | Core repository aggregates + host service + page loader + Home UI |
| Layer | `core/src/tenancy/`, `src/server/` (new `homeQueryServices.ts`), `src/server/pageLoaders.ts`, `src/domain/homeConfig.ts`, `src/components/HomeClient.tsx` |
| Size | **M** (3 days) |
| Depends on | `S2-04a` |
| Blocking manual tasks | None |

## As-built status & corrections (`f84d661` → branch tip)

This slice was built against `develop` at `f84d661` with the following 15 approved corrections taking priority over the original draft plan below:

1. **Exact legacy rules govern every figure** (`HomeClient.tsx`, `homeTasks.ts`, `enquiries.ts`, `tasks.ts`), including `ls_tasks_queue` matching `effectiveWorkPerson` while support staff `to_do` matches both `effectiveWorkPerson` and `currentUser`. All orchestration lives in `src/server/homeQueryServices.ts` (zero imports from `services.ts`).
2. **Task & enquiry To Do choice before date filtering:** own open tasks if any; otherwise team's open tasks even when 0 (no fallthrough to all); otherwise all visible open tasks when user has no team. Enquiry key dates check personal (relevant people or user's teams) before falling back to all visible open enquiries with a key date.
3. **Enquiry rules:** open excludes only the 4 closed statuses (includes `Draft`); `ec_callbacks_due` and overdue callbacks include `nextActionDate` (overdue counts even with contact logged); `enquiries_conversion_and_pipeline` month-scopes received/converted only while SLA % and overdue span all visible enquiries; `referral_sources_this_month` groups by channel ID in SQL and merges matching labels in legacy traversal order on ties.
4. **Column vs `profile_json` precedence helpers:** `keyDate`/`nextActionDate` from `profile_json` only; `receivedAt`/`firstContactDueAt` from `profile_json` first then column (with native `TIMESTAMPTZ` fast-paths); task `dueAt` and enquiry `contactLog` from column first then `profile_json`, guarded by `jsonb_typeof(...) = 'array'`.
5. **Task dates compared as text (`COLLATE "C"`):** no `due_at::date` cast; blank `dueAt` counts as overdue (existing oddity kept and noted in report); `overdue_compliance_tasks_by_team` compares full text so a timestamp on day 7 is excluded.
6. **Single server clock:** `serverNowIso` and `serverTodayIso` computed once on the server, passed to every query and to `HomeClient`.
7. **Sign-offs:** `HOME_SIGN_OFF_EFFECTIVE_STATUS_SQL` checks non-empty `legacySignOffStatus` first, matching `mapRowToSignOff`, across both `listVisibleSignOffs` and `listHomePendingSignOffsWithCount`.
8. **R1054 pending high-risk openings:** `listVisiblePendingHroWithCount` queries `high_risk_opening` (`pending_partner` / `pending_compliance`) across the whole tenant with barriers, role status filtering, exact count, and `listMattersByIds` for `isUserBlockedFromHroApproval`. The remaining three 200-record Home register panels are logged as **`B47`**.
9. **Urgent / oldest-first ordering on cut lists** (tie-broken by ID): tasks earliest due first; enquiries earliest `firstContactDueAt ?? receivedAt` first; sign-offs and HROs oldest first.
10. **To Do per-bucket limit:** up to 50 tasks and 50 enquiry key dates **per bucket** (Overdue, Due today, Due tomorrow) ordered by date, high/urgent, title, ID, with exact totals.
11. **Complete records kept:** full mapped tasks and enquiries returned so completing a task from a cut list preserves `description` and `linkedRecords`; `sanitizeEnquiryConflictSnapshotForViewer` retained.
12. **Labels & links preserved:** task-linked enquiries loaded via `extraTaskLinkedEnquiryIds` inside the enquiry bundle (barriers applied); finance `clientHrefForCode` targets hydrated via `PmsLink.entityType`.
13. **Tab-specific "View all" links & "Showing X of Y":** `/tasks?tab=team` (or `all` when no team) for team/unassigned tasks; `/tasks?tab=all` for support staff `team_tasks_for_supported_fee_earners` and `legal_secretary` To Do (`R1057`); `/enquiries?tab=open` for To Do enquiry deadlines (`R1057`) and firm-wide enquiry queues; `/enquiries?tab=mine` for personal enquiries; `/enquiries?tab=team` for the team queue; `/registers?type=sign_off` / `high_risk_opening` (with no dead link and batched full loading when register access is absent). Loading all pending sign-offs and high-risk openings in batches of 200 when a viewer cannot open the register is deliberate so no dead "View all" link is shown. Drafts remain counted on Home and excluded on `/enquiries` tabs (explained in Help).
14. **Role-driven loading:** `resolveHomeRoleDataNeeds` uses first 5 cards and all panels, splitting `needsEnquiryDashboardMetrics` and `needsEnquiryPersonalQueues`. Roles showing none run 0 Home bounded queries (including custom roles and `?previewRole=`).
15. **Single transaction & 8-role performance gate:** `getHomeTasksBundle` and `getHomeEnquiriesBundle` execute inside one `withTenantReadTransaction` (1 DB connection, 0 nested connections) with `COUNT(*) OVER()` on `offset === 0` sign-off/HRO queries. No built-in role is slower in wall-clock time (the `fee_earner` and `legal_secretary` warm runs overlap before and after), and all 8 built-in roles are lower in DB time, fewer in query count, and ~48–50% smaller in payload size than `f84d661`.

Backlog updates: **`B40`** stays **Partly built** (pending `S2-04b-2`), **`B46`** added (`getDocumentGenerationSnapshotForUser` unbounded `listDocuments`), **`B47`** added (3 remaining 200-record Home register panels; note `S2-05` also changes undertakings).

---

### 1. What exists today (`develop` at `c3bd5a4`)

**Module headroom:** `src/server/services.ts` is at 40,962 lines (ceiling `40,977`). All new Home query orchestration goes in `src/server/homeQueryServices.ts` registered in `EXTRACTED_SERVICE_MODULES`.

**In scope in `loadHomePageData` (`src/server/pageLoaders.ts:1140-1148`):**
- `intakeRepo.listVisibleEnquiries` (`core/src/tenancy/intakeQuoteRepository.ts:1976`) — unbounded.
- `taskRepo.listVisibleTasks` (`core/src/tenancy/taskWorkflowRepository.ts:1250`) — unbounded.
- `taskRepo.listVisibleSignOffs` (`core/src/tenancy/taskWorkflowRepository.ts:2051`) — unbounded (no `limit` parameter today).

`matterRepo.listVisibleMatters` (`:1134-1139`) stays until **`S2-04b-2`**. Registers (`limit: 200`), CDD queue (`limit: 100`) and PMS finance panels are already bounded or gated by `roleDataNeeds`.

**Dynamic role configs & `showsWorkOfId` (`R544`):** The code defines 43 panels and 35 KPI cards (`src/domain/homeConfig.ts:31-372`) across 8 built-in role configs (`fee_earner`, `partner`, `legal_secretary`, `enquiries_coordinator`, `finance`, `risk_compliance`, `managing_partner`, `admin`), with `supervisor`/`intake` falling back to `fee_earner`. Admins can assign any panel or KPI to any role (`HomeClient.tsx:5651-5659`), so queries remain driven by `resolveHomeRoleDataNeeds(homePagesConfig, activeRoleKey)`. When `showsWorkOfId` is active (non-live demo only, `pageLoaders.ts:787-798`), SQL visibility **always** binds `viewerId = currentUserId` and `currentUser`'s permissions/barriers; personal work-scope filters bind `effectiveWorkPerson.id` (and `currentUser.id` where `HomeClient` matches both).

### 2. Design: tasks, enquiries and sign-offs KPI cards and panels

#### Headline KPI cards in scope

| Card ID | Default role(s) | Replacement SQL count / aggregate |
|---|---|---|
| `fe_tasks_due` | `fee_earner` | 3-tier candidate SQL `COUNT`: own → team → all open (`overdue`, `dueToday`, `totalOpen` using bound `$timeZone`) |
| `fe_enquiries_contact` | `fee_earner` | SQL `COUNT` open enquiries assigned to `effectiveWorkPerson \|\| currentUser` |
| `pt_sign_offs` | `partner` | SQL `COUNT` `register_records` (`sign_off`, `pending_approval`) |
| `pt_enquiries_month` | `partner` | SQL `GROUP BY` month counts filtered by partner `practice_area_id` / `assigned_team_id` (`AT TIME ZONE $timeZone`) |
| `ls_tasks_queue` | `legal_secretary` | SQL `COUNT` open tasks (`self`, `supportedIds`, `teamIds`): total, overdue, own |
| `ec_callbacks_due` | `enquiries_coordinator` | SQL `COUNT` today-due (`$timeZone`), overdue uncontacted, and all open visible enquiries |
| `ec_unassigned` | `enquiries_coordinator` | SQL `COUNT` open enquiries with `assigned_to_id IS NULL` |
| `ec_awaiting_fe` | `enquiries_coordinator` | SQL `COUNT` open enquiries with `assigned_to_id IS NOT NULL AND status = 'Assigned'` |
| `ec_converted_month` | `enquiries_coordinator` | SQL month counts (`received`, `converted`, `open`) using `$timeZone` |
| `ec_no_response` | `enquiries_coordinator` | SQL `COUNT` all visible enquiries with `jsonb_array_length(COALESCE(contact_log_json, '[]')) >= 3` |
| `rc_overdue_tasks` | `risk_compliance` | SQL `COUNT` all open visible tasks with `due_at::date < today` (keeps exact current definition) |
| `mp_open_matters` *(subtitle only)* | `managing_partner`, `admin` | SQL `COUNT` converted / total across all visible enquiries (open matters count moves in `S2-04b-2`) |

#### Panels in scope

| Panel ID | Default role(s) | Replacement SQL aggregate or bounded query |
|---|---|---|
| `to_do` *(tasks & enquiries)* | `fee_earner` (P); 5 others (S) | Candidate tasks `<= tomorrow` `LIMIT 50` + exact count; personal (or fallback) open enquiries with `keyDate <= tomorrow` `LIMIT 50` + exact count (matter dates move in `S2-04b-2`) |
| `my_tasks_today` | Customisable | Own open tasks ordered `due_at ASC` `LIMIT 6` + exact total & overdue counts |
| `my_enquiries_awaiting_contact` | `fee_earner` (P); `partner` (S) | Own open enquiries ordered `COALESCE(first_contact_due_at, received_at) ASC` `LIMIT 25` + exact count |
| `waiting_on_client` | `fee_earner`, `legal_secretary` (S) | `status = 'Waiting'` for `effectiveWorkPerson \|\| currentUser` `LIMIT 25` + exact count |
| `team_enquiries_and_unassigned_tasks` | `fee_earner` (P); `enquiries_coordinator` (S) | Unassigned open enquiries `LIMIT 25` + count; unassigned open tasks `LIMIT 25` + count (scoped to `myTeamIds`) |
| `callback_sla_queue` | `enquiries_coordinator` (P) | Open enquiries ordered `COALESCE(first_contact_due_at, received_at) ASC` `LIMIT 6` + exact total count |
| `unassigned_enquiries` | `enquiries_coordinator` (P) | Open unassigned `LIMIT 25` + exact count |
| `awaiting_fee_earner_response` | `enquiries_coordinator` (P) | Open `status = 'Assigned'` with assignee `LIMIT 25` + exact count |
| `todays_outcomes_and_conversion` | `enquiries_coordinator` (S) | Month counts & conversion % using `$timeZone` |
| `referral_sources_this_month` | `enquiries_coordinator` (S) | SQL `GROUP BY channel_id` for current month (`$timeZone`) |
| `team_tasks_for_supported_fee_earners` | `legal_secretary` (P) | Open tasks for self/supported/teams `LIMIT 6` + exact total & overdue counts |
| `sign_offs_and_approvals` *(sign-offs)* | `partner` (P); `managing_partner`, `admin` (S) | `listVisibleSignOffs` (`status = 'Pending'`, `LIMIT 50` + exact count) + HRO pending (already bounded) |
| `team_workload_and_utilisation` *(tasks)* | `partner` (P) | SQL `GROUP BY assigned_person_id` open & overdue visible task counts (matter counts move in `S2-04b-2`) |
| `enquiries_and_conversion_by_practice_area` | `partner` (S) | Partner-scoped month SQL aggregate (`$timeZone`) |
| `overdue_compliance_tasks_by_team` | `risk_compliance` (S) | SQL `GROUP BY assigned_team_id` where `task_type_id = ANY($complianceTaskTypeIds)` (`overdue`, `dueThisWeek`) |
| `enquiries_conversion_and_pipeline` | `managing_partner`, `admin` (S) | Month SQL aggregate + SLA-met % (`earliest contact_log_json->>'at' <= first_contact_due_at`, `$timeZone`) |

**No KPI value, percentage or panel badge total changes.** Only previously unbounded panel row lists are capped (`6`, `25` or `50`) with the exact SQL total badge and a **View all →** link to `/tasks`, `/enquiries` or `/registers`.

### 3. Time zone parameter, single connection and performance gate (`R1029`)

1. **Time zone passed as a SQL parameter:** Core repositories **never** hard-code `'Europe/London'` in SQL. `homeQueryServices.ts` passes `timeZone` as a bound parameter (`AT TIME ZONE $N`). Home currently passes `'Europe/London'` (matching `formatLondonDateIso` so results stay identical); switching to `tenantConfig.timeZone` later is a single caller change.
2. **One transaction, one database connection:** `homeQueryServices.ts` runs all required task, enquiry and sign-off queries for a page load inside **one `withTenantReadTransaction`** (**1 database connection**, `0` nested connections). Combine scalar KPI counts into single `FILTER (WHERE ...)` aggregate statements sharing one materialised visibility CTE (`buildVisibilityCtePrefix`) per entity scope rather than opening a transaction or recomputing visibility per panel.
3. **Mandatory 8-role before/after benchmark:** On the `S2-04a` large invented dataset (5,000 matters, 5,000 enquiries, 10,000 tasks/register records, 50 active barriers), measure **all 8 built-in roles** before (`S2-04a`) and after (`S2-04b-1`) for:
   - **SQL query count**
   - **Total DB time (ms)**
   - **Serialised page-data size (KB)**
   - **Acceptance rule:** **No role may get slower** or return more page-data bytes. Record the full 8-role table in the PR description.

### 4. Permissions, isolation, barriers and allow-list

- No new permissions, routes or migrations.
- Every query enforces `buildVisibilityCtePrefix` with `viewerId = currentUserId` and `hasRestrictedMatterAccess` before any `COUNT(*)`, `GROUP BY` or `LIMIT`.
- Single-tenant and multi-tenant hosting modes behave identically.
- Update `B15_TAIL_ALLOW_LIST` (`src/server/__tests__/noWholeTenantLoadInRequestPaths.test.ts`): `loadHomePageData` shrinks from `['listVisibleMatters', 'listVisibleEnquiries', 'listVisibleTasks', 'listVisibleSignOffs']` to **`['listVisibleMatters']`** only (`MAX_B15_TAIL_ALLOW_LIST_COUNT` remains `1` until `S2-04b-2` clears it).

### 5. Help and backlog changes

- `B40` stays **Partly built** until `S2-04b-2` removes `listVisibleMatters` from `loadHomePageData` (`B15_TAIL_ALLOW_LIST`).
- Added **`B46`** (*Not started* — `getDocumentGenerationSnapshotForUser` unbounded `listDocuments`) and **`B47`** (*Not started* — 3 Home register panels on 200-record slice; `S2-05` also changes undertakings). Updated backlog range to `B1–B47` in `feature-list.md`, `CLAUDE.md`, and `AGENTS.md`.
- Updated `src/docs/articles/home-and-profile-screens.ts` in plain British English (urgent/oldest-first ordering, exact totals, **“Showing X of Y”**, **View all** tab links and register-access fallback, Drafts counted on Home vs `/enquiries` tabs, and direct loading of pending high-risk openings).

### 6. Tests

- **New `core/tests/home-bounded-parity-s204b1.test.ts`** (two-tenant PostgreSQL 16 + PgBouncer):
  - Fixtures covering staff matters, active matter barriers (allow + deny), active client barriers (person + org cascades into enquiries/tasks), personal `Draft` enquiries, London GMT/BST boundary timestamps, multi-assignee/team/compliance tasks, pending and decided sign-offs, and `R544` `showsWorkOfId` (demo vs live).
  - Asserts exact equality on every task, enquiry and sign-off KPI, badge total and ordered top-N row ID across all 8 built-in roles + 1 custom role + `showsWorkOfId`, plus zero cross-tenant/barrier leakage and `1` DB connection / `0` nested connections.
- **Benchmark script/test:** produces the 8-role before/after table required by §3.
- **Update:** `noWholeTenantLoadInRequestPaths.test.ts` (shrink `loadHomePageData` callees to `['listVisibleMatters']`).

### 7. Out of scope

- `listVisibleMatters` on Home (`S2-04b-2`).
- Changing any KPI definition (e.g. `rc_overdue_tasks` stays all overdue visible tasks).
- New undertaking Home panels (`S2-05`, `S2-D19`).

### 8. Commits in order

1. Core repo aggregates & bounded readers (`TenantTaskWorkflowRepository`, `TenantIntakeQuoteRepository` with bound `$timeZone`, `listVisibleSignOffs` `limit`).
2. `src/server/homeQueryServices.ts` (single read TX, shared visibility) + `loadHomePageData` wiring + `HomeClient` **View all** links on capped panels.
3. `home-bounded-parity-s204b1.test.ts`, 8-role benchmark result in PR notes, allow-list update and Help note.

### 9. Risks

| Risk | Mitigation |
|---|---|
| `AT TIME ZONE $N` shift vs JS `Intl.DateTimeFormat` | Test GMT/BST boundary timestamps; cast date-only `YYYY-MM-DD` strings without shifting time zone |
| Many small queries hurt latency on smaller roles | Combine KPIs with `FILTER (WHERE ...)` inside one read TX; enforce 8-role "no role slower" gate |
| `showsWorkOfId` leaks barred records | Security CTE always binds `currentUserId`; work filters bind `effectiveWorkPerson.id` |

### 10. Owner spot check (after WP1 deploy)

Switch Home across **Fee earner**, **Partner**, **Legal secretary**, **Enquiries coordinator**, **Risk & Compliance** and **Managing partner**: confirm task, enquiry and sign-off counts match previous totals and capped lists show **View all** links.
