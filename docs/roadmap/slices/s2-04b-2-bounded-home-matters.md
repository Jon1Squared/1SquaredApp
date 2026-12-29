# S2-04b-2: Bounded page loads: Home — matters and closing `B40` (`B40`)

| | |
|---|---|
| Backlog | `B40` (*Remaining unbounded visible-list loaders*, removes the final entry and closes `B40`) |
| Decision | No ADR needed. Split from `S2-04b` by product owner decision 5 (29 December 2026) |
| Stage plan | WP1, sixth slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-04b-2-bounded-home-matters`, from `S2-04b-1`, targeting `develop` |
| Change class | Core repository aggregates + host service + page loader + Home UI |
| Layer | `core/src/tenancy/`, `src/server/homeQueryServices.ts`, `src/server/pageLoaders.ts`, `src/components/HomeClient.tsx`, `src/docs/articles/home-and-profile-screens.ts`, `docs/roadmap/feature-list.md` |
| Size | **M** (3 days) |
| Depends on | `S2-04b-1` |
| Blocking manual tasks | None |

### 1. What exists today (after `S2-04b-1`)

**Module headroom:** `src/server/services.ts` stays untouched (40,962 lines, ceiling `40,977`). All Home matter orchestration lives in `src/server/homeQueryServices.ts`.

**Only remaining unbounded call on `B15_TAIL_ALLOW_LIST`:**
- `matterRepo.listVisibleMatters` (`src/server/pageLoaders.ts:1134-1139`, repo `core/src/tenancy/matterRepository.ts:2191`) — feeds matter KPIs, matter panels, critical-date projections, `team_workload_and_utilisation` counts, and `matterHrefForCode` lookups inside PMS finance panels.
- `MAX_B15_TAIL_ALLOW_LIST_COUNT` is `1` (`loadHomePageData` → `['listVisibleMatters']`). Removing it brings the allow-list to **`0`** and closes **`B40`**.

**`showsWorkOfId` (`R544`) rule:** SQL visibility always binds `viewerId = currentUserId` and `currentUser`'s permissions/barriers (never `effectiveWorkPerson.id`). Personal matter filters (`myActiveMatters`, `supervisedMatters`) bind `effectiveWorkPerson.id`.

### 2. Design: matters KPI cards, panels and PMS href resolution

#### Headline KPI cards in scope

| Card ID | Default role(s) | Replacement SQL count / projection |
|---|---|---|
| `fe_active_matters` | `fee_earner` | SQL `COUNT` non-closed matters where `lead_fee_earner_id`, `responsible_partner_id` or `teamMemberIds` matches `effectiveWorkPerson.id` |
| `pt_supervised_matters` | `partner` | SQL `COUNT` open supervised/responsible matters + total closed visible matters |
| `ls_matter_openings` | `legal_secretary` | SQL `COUNT` matters with `status_id = ANY($openingStatusIds)` |
| `ls_completions_7d` | `legal_secretary` | Narrow SQL projection of open matters' date fields only (`milestones_json`, `destruction_date`, `fields_json` date keys) → `extractCriticalDates` in `[today, +7d]` using bound `$timeZone` |
| `rc_conflicts_pending` | `risk_compliance` | SQL `COUNT` using exact `isMatterConflictCheckAwaitingDecision` predicate (including `conflict_check_record_json IS NULL` legacy fallback) |
| `rc_high_risk_matters` | `risk_compliance` | SQL `COUNT` open matters with `risk_rating_id = ANY($highRiskRatingIds)` |
| `mp_open_matters` *(primary)* | `managing_partner`, `admin` | SQL `COUNT` open visible matters (enquiry subtitle already moved in `S2-04b-1`) |

#### Panels in scope

| Panel ID | Default role(s) | Replacement SQL aggregate or bounded query |
|---|---|---|
| `to_do` *(matter dates)* | `fee_earner` (P); 5 others (S) | Personal (or fallback) open matters narrow date-field projection (`<= tomorrow`, `$timeZone`) `LIMIT 50` + exact count |
| `my_active_matters` | `fee_earner` (P) | Own active matters `LIMIT 25` + exact count (`pmsLinks` for hrefs) |
| `key_dates_and_deadlines` | Customisable | Own active matters narrow date-field projection in `[today, +14d]` (`$timeZone`) `LIMIT 25` + exact count |
| `matter_openings_in_progress` | `legal_secretary` (P); `risk_compliance` (S) | `status_id = ANY($openingStatusIds)` `LIMIT 25` + exact count |
| `upcoming_completions_and_filings` | `legal_secretary` (S) | Supported-FE open matters narrow date-field projection `[today, +7d]` (`$timeZone`) `LIMIT 25` + exact count |
| `matters_needing_partner_attention` | `partner` (P) | PMS rows + supervised High/Critical matters missing verified CDD `LIMIT 6` + exact total count |
| `team_workload_and_utilisation` *(matters)* | `partner` (P) | SQL `GROUP BY` open visible matter counts (`lead_fee_earner_id` / `teamMemberIds`) per fee earner (task counts already moved in `S2-04b-1`) |
| `conflict_checks_awaiting_decision` | `risk_compliance` (P) | Exact conflict-referred SQL filter `LIMIT 25` + exact count |
| `high_risk_matters_and_pep_register` | `risk_compliance` (P) | Open `risk_rating_id = ANY($highRiskRatingIds)` `LIMIT 25` + exact count + pending HRO |
| `disbursements_and_invoices_to_log`, `wip_ready_to_bill_and_aged_debt`, `overdue_invoices_worklist`, `wip_ready_to_bill`, `disbursements_awaiting_billing`, `client_account_reconciliation_and_exceptions`, `top_clients_and_concentration`, `sign_offs_and_approvals`, `undertakings_and_file_reviews`, `complaints_incidents_and_breaches` | Various | **Targeted href/label lookups only:** use `pmsLinks` (already visibility-filtered) + `listMattersByIds` / `listPeopleByIds` / `listOrganisationsByIds` for displayed rows only (zero full `matters` load) |

**No KPI value, percentage or panel badge total changes.** Only unbounded row lists are capped (`6`, `25` or `50`) with exact SQL totals and **View all →** links to `/matters`. Referenced parties (`collectReferencedParties`) automatically shrink to only the IDs present in bounded results.

### 3. Time zone parameter, single connection and performance gate (`R1029`)

1. **Time zone passed as a SQL parameter:** Every date comparison (`today`, `+7d`, `+14d`, `tomorrow`) uses a bound `$timeZone` parameter (Home passes `'Europe/London'` today to keep exact parity; core SQL never hard-codes a time zone).
2. **Same single read transaction, one database connection:** Matter KPIs (`FILTER (WHERE ...)`), `GROUP BY` workload counts, narrow date projections and `listMattersByIds` href lookups run inside the **same `withTenantReadTransaction`** established by `homeQueryServices.ts` in `S2-04b-1` (**1 database connection total** for all Home SQL data, `0` nested connections), computing `_vis_denied_targets` and `_vis_hidden_matters` once per consolidated statement.
3. **Mandatory 8-role before/after benchmark:** On the `S2-04a` large invented dataset (5,000 matters, 5,000 enquiries, 10,000 tasks/register records, 50 active barriers), measure **all 8 built-in roles** comparing **before `S2-04b-1`** (`S2-04a`) against **after `S2-04b-2`** (complete bounded Home):
   - **SQL query count**
   - **Total DB time (ms)**
   - **Serialised page-data size (KB)**
   - **Acceptance rule:** **No role may get slower** or return more page-data bytes. Record the complete 8-role before/after table in the PR description.

### 4. Permissions, isolation, barriers and allow-list

- No new permissions, routes or migrations.
- All queries use `buildVisibilityCtePrefix` with `viewerId = currentUserId` and `hasRestrictedMatterAccess` before any `COUNT(*)`, `GROUP BY` or `LIMIT`.
- Single-tenant and multi-tenant modes behave identically.
- Empty `B15_TAIL_ALLOW_LIST` (`src/server/__tests__/noWholeTenantLoadInRequestPaths.test.ts`: `MAX_B15_TAIL_ALLOW_LIST_COUNT: 1 → 0`), closing **`B40`**.

### 5. Help and backlog changes

- **`src/docs/articles/home-and-profile-screens.ts`**: Document in plain British English that Home panels show the most urgent items with exact totals and **View all** links to the full paged lists.
- **`docs/roadmap/feature-list.md`**: Mark `B40` **Completed** (0 entries left on `B15_TAIL_ALLOW_LIST`) and note `S2-04a`/`S2-04b-1`/`S2-04b-2`.

### 6. Tests

- **New `core/tests/home-bounded-parity-s204b2.test.ts`** (two-tenant PostgreSQL 16 + PgBouncer):
  - Fixtures covering staff matters, active matter barriers (allow + deny, `deny > allow` overriding `matter:restricted:access`), active client barriers (person + org cascades), legacy `conflict_check_status` strings (when `conflict_check_record_json IS NULL`), `extractCriticalDates` JSONB shapes (`string` and `{ primary, secondary, date }`), `team_workload_and_utilisation` matching, and `R544` `showsWorkOfId` (demo vs live).
  - Asserts exact equality on every KPI, badge total and ordered top-N row ID across all 8 built-in roles + 1 custom role + `showsWorkOfId`, plus zero cross-tenant/barrier leakage and `1` DB connection / `0` nested connections.
- **Benchmark script/test:** produces the full 8-role before/after table required by §3.
- **Update:** `noWholeTenantLoadInRequestPaths.test.ts` (`B15_TAIL_ALLOW_LIST = []`, `MAX_B15_TAIL_ALLOW_LIST_COUNT = 0`).

### 7. Out of scope

- Adding new undertaking panels for fee earners/partners (`S2-05`, `S2-D19`).
- Removing unused `pmsSummaryByMatterId` / `pmsSummaryByClientId` / `pmsClientAccountByMatterCode` props unless trivial.
- `B22` conflict-search full-graph exception.

### 8. Commits in order

1. Core repo matter KPIs, conflict/opening/high-risk bounded lists, workload `GROUP BY` and narrow critical-date projections (`TenantMatterRepository`, bound `$timeZone`).
2. `homeQueryServices.ts` consolidated single-TX orchestration + `loadHomePageData` wiring + `pmsLinks`/`listMattersByIds` href resolution + `HomeClient` **View all** links.
3. `home-bounded-parity-s204b2.test.ts`, 8-role benchmark result in PR notes, empty `B15_TAIL_ALLOW_LIST` (`0`), Help article, `feature-list.md` (`B40` → `Completed`) and release notes.

### 9. Risks

| Risk | Mitigation |
|---|---|
| Legacy `conflictCheckRecordJson IS NULL` pill mismatch | Mirror `conflictStatusPillFromLegacy` mapping exactly in SQL; assert in parity suite |
| `extractCriticalDates` JSONB shapes vary | Narrow SQL projection fetches only date keys for the existing TS extractor |
| One role gets slower from extra round-trips | Consolidate KPIs into one read TX with `FILTER (WHERE ...)`; enforce 8-role "no role slower" gate |

### 10. Owner spot check (after WP1 deploy)

Switch Home across **Fee earner**, **Partner**, **Legal secretary**, **Enquiries coordinator**, **Finance**, **Risk & Compliance** and **Managing partner**: confirm all KPI numbers and panel counts match before deployment, capped lists show **View all** links, and Home feels noticeably quicker.
