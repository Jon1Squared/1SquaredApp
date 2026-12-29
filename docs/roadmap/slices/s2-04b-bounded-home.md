# S2-04b: Bounded page loads: Home (`B40`)

| | |
|---|---|
| Backlog | `B40` (*Remaining unbounded visible-list loaders*, final 1 of 5 entries — closes `B40`) |
| Decision | No ADR needed. Preserves every existing KPI figure, badge count, visibility rule and `R544` demo-persona behaviour |
| Stage plan | WP1, fifth slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-04b-bounded-home`, from `S2-04a` (or split into `s2-04b-1-home-tasks-enquiries-signoffs` and `s2-04b-2-home-matters`, recommended below) |
| Change class | Core repository aggregates + host service + page loader + Home UI |
| Layer | `core/src/tenancy/`, `src/server/` (new `homeQueryServices.ts`), `src/server/pageLoaders.ts`, `src/domain/homeConfig.ts`, `src/components/HomeClient.tsx`, `src/docs/articles/home-and-profile-screens.ts` |
| Size | **L** (**5.5–6.5 days** — split proposed in §5) |
| Depends on | `S2-04a` |
| Blocking manual tasks | None |

### 1. What exists today (`develop` at `c3bd5a4`)

**Module headroom:** `src/server/services.ts` is at 40,962 lines (ceiling `40,977`). All new Home query orchestration goes in a new extracted module `src/server/homeQueryServices.ts` registered in `EXTRACTED_SERVICE_MODULES`.

**Unbounded calls in `loadHomePageData` (`src/server/pageLoaders.ts:1080-1240`):**

| Call (`pageLoaders.ts` lines) | Repository method | Current status |
|---|---|---|
| `matterRepo.listVisibleMatters` (`:1134-1139`) | `core/src/tenancy/matterRepository.ts:2191` | **Unbounded** (`B15_TAIL_ALLOW_LIST`) |
| `intakeRepo.listVisibleEnquiries` (`:1140-1142`) | `core/src/tenancy/intakeQuoteRepository.ts:1976` | **Unbounded** (`B15_TAIL_ALLOW_LIST`) |
| `taskRepo.listVisibleTasks` (`:1143-1145`) | `core/src/tenancy/taskWorkflowRepository.ts:1250` | **Unbounded** (`B15_TAIL_ALLOW_LIST`) |
| `taskRepo.listVisibleSignOffs` (`:1146-1148`) | `core/src/tenancy/taskWorkflowRepository.ts:2051` | **Unbounded** (`B15_TAIL_ALLOW_LIST`; no `limit` param yet) |
| Registers (`:1149-1161`), CDD queue (`:1162-1176`) | `TenantRegisterRepository.listVisibleRegisterRecords` | Already bounded (`limit: 200`, `limit: 100`) |
| PMS finance (`:1177-1181`) | `financeServices.ts` | Gated by `roleDataNeeds` & permissions |
| Referenced parties (`:1186-1201`) | `collectReferencedParties` | Hydrates IDs from the 4 lists above (shrinks automatically once bounded) |

**Exact panel and KPI counts:** The code defines **43 panels** (`PANEL_DEFINITIONS` in `src/domain/homeConfig.ts:31-329`) and **35 headline KPI cards** (`HEADLINE_CARD_DEFINITIONS` at `:331-372`) across **8 default role configs** (`fee_earner`, `partner`, `legal_secretary`, `enquiries_coordinator`, `finance`, `risk_compliance`, `managing_partner`, `admin`). `supervisor` and `intake` fall back to `fee_earner`, and Administrators can place **any** panel or KPI card on **any** built-in or custom role (`HomeClient.tsx:5651-5659`). Therefore data loading must remain driven dynamically by `resolveHomeRoleDataNeeds(homePagesConfig, activeRoleKey)` (`homeConfig.ts:980-997`), never hard-coded by role key.

**`showsWorkOfId` (`R544`) separation (`pageLoaders.ts:787-798`, `financeServices.ts:396-399`):** Active only when `isNonLiveDemoEnvironment() && rawUser.demo && rawUser.showsWorkOfId`. **Security rule:** every SQL visibility CTE binds `viewerId = currentUserId` and `currentUser`'s permissions/barriers — never `effectiveWorkPerson.id`. Personal work-scope filters bind `effectiveWorkPerson.id` (and `currentUser.id` where `HomeClient` matches both: tasks, enquiries, `waiting_on_client`, `to_do`).

**Unused props spotted:** `pmsSummaryByMatterId`, `pmsSummaryByClientId` and `pmsClientAccountByMatterCode` are passed into `HomeClient` (`src/app/(app)/page.tsx:41-55`) but unused inside `HomeClient.tsx`.

### 2. Complete table of every Home panel (43) and KPI card (35)

#### Headline KPI cards (35)

| Card ID | Default role(s) | Today's input | Replacement SQL count / aggregate |
|---|---|---|---|
| `fe_tasks_due` | `fee_earner` | `tasks`, `teams` | 3-tier candidate SQL `COUNT`: own → team → all open (`overdue`, `dueToday`, `totalOpen` in `Europe/London`) |
| `fe_enquiries_contact` | `fee_earner` | `enquiries` | SQL `COUNT` open enquiries assigned to `effectiveWorkPerson \|\| currentUser` |
| `fe_active_matters` | `fee_earner` | `matters` | SQL `COUNT` non-closed matters where `lead_fee_earner_id`, `responsible_partner_id` or `teamMemberIds` contains `effectiveWorkPerson.id` |
| `fe_hours_month`, `fe_unbilled_wip` | `fee_earner` | PMS only | Unchanged (PMS) |
| `pt_supervised_matters` | `partner` | `matters` | SQL `COUNT`: open supervised/responsible matters + total closed visible matters |
| `pt_team_wip`, `pt_overdue_debt` | `partner` | PMS only | Unchanged (PMS) |
| `pt_sign_offs` | `partner` | `signOffs` | SQL `COUNT` `register_records` (`sign_off`, `pending_approval`) |
| `pt_enquiries_month` | `partner` | `enquiries`, `teams` | SQL `GROUP BY` London-month counts filtered by partner `practice_area_id` / `assigned_team_id` |
| `ls_tasks_queue` | `legal_secretary` | `tasks`, `teams` | SQL `COUNT` open tasks (`person`, `supportedIds`, `teamIds`): total, overdue, own |
| `ls_letters_docs` | `legal_secretary` | *(none)* | Static empty state (0 queries) |
| `ls_matter_openings` | `legal_secretary` | `matters`, `values` | SQL `COUNT` matters with `status_id = ANY($openingStatusIds)` |
| `ls_completions_7d` | `legal_secretary` | `matters`, `values` | Narrow SQL projection of open matters' date fields only → `extractCriticalDates` in `[today, +7d]` |
| `ls_unbilled_disb` | `legal_secretary` | PMS only | Unchanged (PMS) |
| `ec_callbacks_due` | `enquiries_coordinator` | `enquiries` | SQL `COUNT` London-today due, overdue uncontacted, and all open visible enquiries |
| `ec_unassigned` | `enquiries_coordinator` | `enquiries` | SQL `COUNT` open enquiries with `assigned_to_id IS NULL` |
| `ec_awaiting_fe` | `enquiries_coordinator` | `enquiries` | SQL `COUNT` open enquiries with `assigned_to_id IS NOT NULL AND status = 'Assigned'` |
| `ec_converted_month` | `enquiries_coordinator` | `enquiries` | SQL London-month counts (`received`, `converted`, `open`) |
| `ec_no_response` | `enquiries_coordinator` | `enquiries` | SQL `COUNT` all visible enquiries with `jsonb_array_length(COALESCE(contact_log_json, '[]')) >= 3` |
| `fin_total_debt`, `fin_overdue_debt`, `fin_unbilled_wip`, `fin_unbilled_disb`, `fin_client_account` | `finance` | PMS only | Unchanged (PMS) |
| `rc_aml_pending`, `rc_sra_breaches` | `risk_compliance` | *(none)* | Static empty state (0 queries) |
| `rc_conflicts_pending` | `risk_compliance` | `matters` | SQL `COUNT` using exact `isMatterConflictCheckAwaitingDecision` predicate |
| `rc_high_risk_matters` | `risk_compliance` | `matters`, `values` | SQL `COUNT` open matters with `risk_rating_id = ANY($highRiskRatingIds)` |
| `rc_overdue_tasks` | `risk_compliance` | `tasks` | SQL `COUNT` all open visible tasks with `due_at::date < today` (keeps exact current definition) |
| `mp_fees_ytd`, `mp_cash_month`, `mp_firm_wip`, `mp_total_debt` | `managing_partner`, `admin` | PMS only | Unchanged (PMS) |
| `mp_open_matters` | `managing_partner`, `admin` | `matters`, `enquiries` | SQL `COUNT` open visible matters + subtitle `converted / total` across all visible enquiries |

#### Panels (43)

| Panel ID | Default role(s) | Today's input | Replacement SQL aggregate or bounded query |
|---|---|---|---|
| `to_do` | `fee_earner` (P); 5 others (S) | `tasks`, `matters`, `enquiries`, `teams` | 3 bounded queries (`<= tomorrow`): candidate tasks `LIMIT 50` + count; personal (or fallback) open matters date projection `LIMIT 50`; personal (or fallback) open enquiries with `keyDate` `LIMIT 50` |
| `my_tasks_today` | Customisable | `tasks` + link lookups | Own open tasks ordered `due_at ASC` `LIMIT 6` + exact total & overdue counts |
| `my_enquiries_awaiting_contact` | `fee_earner` (P); `partner` (S) | `enquiries` | Own open enquiries ordered `COALESCE(first_contact_due_at, received_at) ASC` `LIMIT 25` + exact count |
| `my_active_matters` | `fee_earner` (P) | `matters`, PMS | Own active matters `LIMIT 25` + exact count (`pmsLinks` for hrefs) |
| `my_time_and_wip` | `fee_earner` (S) | PMS only | Unchanged |
| `key_dates_and_deadlines` | Customisable | `matters` | Own active matters date-field projection in `[today, +14d]` `LIMIT 25` + exact count |
| `waiting_on_client` | `fee_earner`, `legal_secretary` (S) | `tasks` | `status = 'Waiting'` for `effectiveWorkPerson \|\| currentUser` `LIMIT 25` + exact count |
| `team_enquiries_and_unassigned_tasks` | `fee_earner` (P); `enquiries_coordinator` (S) | `enquiries`, `tasks`, `teams` | Unassigned open enquiries `LIMIT 25` + count; unassigned open tasks `LIMIT 25` + count (scoped to `myTeamIds`) |
| `quick_enquiry_capture` | `enquiries_coordinator` (P) | Server action | Unchanged (0 Home list queries) |
| `callback_sla_queue` | `enquiries_coordinator` (P) | `enquiries` | Open enquiries ordered `COALESCE(first_contact_due_at, received_at) ASC` `LIMIT 6` + exact total count |
| `unassigned_enquiries` | `enquiries_coordinator` (P) | `enquiries` | Open unassigned `LIMIT 25` + exact count |
| `awaiting_fee_earner_response` | `enquiries_coordinator` (P) | `enquiries` | Open `status = 'Assigned'` with assignee `LIMIT 25` + exact count |
| `todays_outcomes_and_conversion` | `enquiries_coordinator` (S) | `enquiries` | London-month SQL aggregate (counts & conversion %) |
| `referral_sources_this_month` | `enquiries_coordinator` (S) | `enquiries` | SQL `GROUP BY channel_id` for London current month |
| `team_tasks_for_supported_fee_earners` | `legal_secretary` (P) | `tasks`, `teams` | Open tasks for self/supported/teams `LIMIT 6` + exact total & overdue counts |
| `documents_and_correspondence_queue` | `legal_secretary` (P) | *(none)* | Static empty state (0 queries) |
| `matter_openings_in_progress` | `legal_secretary` (P); `risk_compliance` (S) | `matters` | `status_id = ANY($openingStatusIds)` `LIMIT 25` + exact count |
| `upcoming_completions_and_filings` | `legal_secretary` (S) | `matters` | Supported-FE open matters date-field projection `[today, +7d]` `LIMIT 25` + exact count |
| `disbursements_and_invoices_to_log` | `legal_secretary` (S) | PMS, `matters` | Unchanged PMS; `pmsLinks` + `listMattersByIds` for hrefs |
| `matters_needing_partner_attention` | `partner` (P) | PMS, `matters` | PMS rows + supervised High/Critical matters missing verified CDD `LIMIT 6` + exact total count |
| `sign_offs_and_approvals` | `partner` (P); `managing_partner`, `admin` (S) | `signOffs`, `registerRecords`, `matters` | `listVisibleSignOffs` (`status = 'Pending'`, `LIMIT 50` + exact count) + HRO pending (already bounded) + `listMattersByIds` for linked matters only |
| `team_workload_and_utilisation` | `partner` (P) | PMS, `people`, `matters`, `tasks` | SQL `GROUP BY` open matter counts (`lead_fee_earner_id` / `teamMemberIds`) & open/overdue task counts (`assigned_person_id`) per person |
| `wip_ready_to_bill_and_aged_debt` | `partner` (P) | PMS, `matters` | Unchanged PMS (`LIMIT 8`); `pmsLinks` + `listMattersByIds` for hrefs |
| `enquiries_and_conversion_by_practice_area` | `partner` (S) | `enquiries`, `teams` | Partner-scoped London-month SQL aggregate |
| `key_client_and_referrer_touchpoints` | `partner` (S) | *(none)* | Static empty state (0 queries) |
| `aged_debt_by_age_band`, `cash_collection_vs_target` | `finance` | PMS only | Unchanged |
| `overdue_invoices_worklist`, `wip_ready_to_bill`, `disbursements_awaiting_billing`, `client_account_reconciliation_and_exceptions` | `finance` | PMS, `matters` | Unchanged PMS; `pmsLinks` + `listMattersByIds` for hrefs (no full `matters` load) |
| `aml_and_cdd_queue` | `risk_compliance` (P) | `cddQueueRecords` | Already bounded (`limit: 100`) |
| `conflict_checks_awaiting_decision` | `risk_compliance` (P) | `matters` | Exact conflict-referred SQL filter `LIMIT 25` + exact count |
| `high_risk_matters_and_pep_register` | `risk_compliance` (P) | `matters`, `registerRecords` | Open `risk_rating_id = ANY($highRiskRatingIds)` `LIMIT 25` + exact count + pending HRO |
| `undertakings_and_file_reviews`, `complaints_incidents_and_breaches` | `risk_compliance` (S) | `registerRecords`, `matters` | Already `limit: 200` (`display slice(0, 8)`); `listMattersByIds` for linked matters only |
| `overdue_compliance_tasks_by_team` | `risk_compliance` (S) | `teams`, `tasks` | SQL `GROUP BY assigned_team_id` where `task_type_id = ANY($complianceTaskTypeIds)` (`overdue`, `dueThisWeek`) |
| `firm_financial_pulse`, `performance_by_department`, `utilisation_and_realisation_by_grade` | `managing_partner`, `admin` | PMS only | Unchanged |
| `enquiries_conversion_and_pipeline` | `managing_partner`, `admin` (S) | `enquiries` | SQL London-month aggregate + SLA-met % (`earliest contact_log_json->>'at' <= first_contact_due_at`) |
| `top_clients_and_concentration` | `managing_partner`, `admin` (S) | PMS, `people`, `organisations` | Top 6 PMS clients; `pmsLinks` + `listPeopleByIds`/`listOrganisationsByIds` for hrefs only |
| `firm_risk_and_exceptions_register` | `managing_partner`, `admin` (S) | *(none)* | Static empty state (0 queries) |

*(P = Primary, S = Summary.)*

### 3. Do any numbers on Home change?

**No KPI value, percentage or panel total badge changes.** Every number is computed by exact SQL aggregation over the full visible record set (including exact current rules for `rc_overdue_tasks`, `ec_no_response`, `slaMetPct` in `Europe/London` DST-aware SQL, and `to_do` / `selectHomeCandidateTasks` 3-tier fallbacks). Only unbounded panel **row lists** are capped (`6`, `25` or `50` rows) with the exact SQL total badge and a `"Showing top N of M — View all →"` link to the paged list page. Any other numeric difference is a defect.

### 4. Proving old and new results match (every role, restricted & barriered)

Build differential parity suite **`core/tests/home-bounded-parity-s204b.test.ts`** on two PostgreSQL 16 tenant databases containing:
- Staff matters (`is_staff_matter = true`, allow-listed and excluded viewers);
- Active matter barriers (allow, deny, `deny > allow` overriding `matter:restricted:access`);
- Active client barriers (person and organisation cascades into matters and enquiries);
- Personal `Draft` enquiries (owner vs non-owner), London GMT/BST boundary timestamps, legacy `conflict_check_status` strings;
- Multi-assignee, team and compliance tasks; pending and decided sign-offs; HRO records; dynamic `extractCriticalDates` JSONB fields.

For **all 8 built-in role configs + 1 custom role + `showsWorkOfId` demo persona (`R544`, both `demo` and `live` modes)**, compare the bounded Home payload against the legacy reference calculation in test code and assert **exact equality** on:
- every KPI primary figure and subtitle count;
- every panel badge total;
- every ordered top-N row ID list;
- zero restricted/barriered/cross-tenant leakage (including tampered `?previewRole=` and forged `TenantContext`).

Also ratchet `B15_TAIL_ALLOW_LIST` (`src/server/__tests__/noWholeTenantLoadInRequestPaths.test.ts`) to **`[]`** (`MAX_B15_TAIL_ALLOW_LIST_COUNT: 1 → 0`), closing `B40`.

### 5. Split proposal (total estimate 5.5–6.5 days > 5 days)

Because rewriting all 4 unbounded loaders, 27 panels and 19 KPI cards safely exceeds a 5-day slice, **propose splitting into two sequential PRs**:

1. **`S2-04b-1` (3 days): Home tasks, enquiries and sign-offs.** Replaces `listVisibleTasks`, `listVisibleEnquiries` and `listVisibleSignOffs` with SQL aggregates and bounded queries (including `Europe/London` DST-aware enquiry/SLA/referral aggregates, `overdue_compliance_tasks_by_team` `GROUP BY`, `selectHomeCandidateTasks` 3-tier fallback, `listVisibleSignOffs` limit, and differential parity tests).
2. **`S2-04b-2` (3 days): Home matters & close `B40`.** Replaces `listVisibleMatters` with SQL matter KPIs/openings/conflicts/high-risk/workload `GROUP BY`, narrow critical-date JSONB projections, `pmsLinks` href resolution for PMS panels, full 8-role + custom + `R544` parity suite, empties `B15_TAIL_ALLOW_LIST` (`MAX_B15_TAIL_ALLOW_LIST_COUNT = 0`), updates Help and closes `B40`.

### 6. Permissions, isolation, migrations and hosting models

- No new permissions, routes or database migrations.
- Every new SQL query uses `buildVisibilityCtePrefix` with `viewerId = currentUserId` and `hasRestrictedMatterAccess` inside one `withTenantReadTransaction` (single-tenant and multi-tenant identical).
- `resolveHomeRoleDataNeeds` drives which queries execute, so a user never pays for panels their active role does not display.

### 7. Help and backlog changes

- **`src/docs/articles/home-and-profile-screens.ts`**: Document in plain British English that Home panels display the most urgent items (with exact total counts and **View all** links to the full lists).
- **Backlog:** Mark `B40` **Completed** once `B15_TAIL_ALLOW_LIST` is empty.

### 8. Out of scope

- Adding new undertaking panels for fee earners/partners (`S2-05`, `S2-D19`).
- Changing `Home` visual layout or existing KPI definitions (e.g. `rc_overdue_tasks` stays all overdue visible tasks).
- Removing unused `pmsSummaryByMatterId` props unless trivial during `S2-04b-2`.

### 9. Risks

| Risk | Mitigation |
|---|---|
| `Europe/London` DST boundary shift in SQL vs JS `Intl.DateTimeFormat` | Use `AT TIME ZONE 'Europe/London'` for timestamps and cast date-only `YYYY-MM-DD` strings directly; test BST/GMT boundary dates in parity suite |
| `conflictCheckRecordJson IS NULL` legacy conflict pill mismatch | Mirror `conflictStatusPillFromLegacy` mapping exactly in SQL and verify in parity suite |
| `extractCriticalDates` JSONB shapes vary (`string` vs `{ primary, secondary, date }`) | Narrow SQL projection returns only matching open matters' `milestones_json`/`destruction_date`/`fields_json` date keys for the existing TS extractor |
| Scope creep in a 6-day slice | Split into `S2-04b-1` and `S2-04b-2` (awaiting owner confirmation) |

### 10. Owner spot check (after WP1 deploy)

Switch Home across **Fee earner**, **Partner**, **Legal secretary**, **Enquiries coordinator**, **Finance**, **Risk & Compliance** and **Managing partner** views: confirm KPI numbers and panel counts match before deployment, truncated panels show **View all** links, and Home loads noticeably faster on large data sets.
