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

## As-built notes

Implemented on branch `s2-04b-2-bounded-home-matters` (from `develop` at `bd2a289`) with no database migrations and no new indexes.

### Mandatory corrections applied

1. **Shared conflict status constant:** Extracted `NON_REFERRED_LEGACY_CONFLICT_STATUSES` in `core/src/domain/conflictStatus.ts` and reused it in `src/domain/matterOpeningRecord.ts` and SQL predicates in `core/src/tenancy/matterRepository.ts`.
2. **Dynamic critical-date field discovery:** Exported `getAllCriticalDateFields()` in `src/domain/matters.ts` and replaced fixed key probes with `jsonb_each` joined to `_crit_fields` inside `buildMatterCriticalDatesLateralSql`.
3. **Zero `matter_status.*` literals in `core/src` (`R819`):** Added `buildMatterClosedSql` and `resolveClosedStatusIdsInTx` querying `public.choice_values` (`systemKey = 'closed'`), passing bound `closedStatusIds` into `getHomeMattersBundle`, `listHomeMatterFinanceMatches`, `listHomePartnerAttentionCddMatters`, and `listVisibleMattersPageWithCount`.
4. **Single-CTE Read 1 (`getHomeMattersBundle`):** Shares one `_vis_denied_targets` / `_vis_hidden_matters` computation across all matter KPIs, workload counts, and bounded lists, gates per-row JSONB predicates on role data-needs booleans, and fetches full records for the bounded IDs in one PK query.
5. **Materialised Read 2 lookups:** `listHomeMatterFinanceMatches` (including closed matters and `cardinality($5::text[]) >= 0` guard for empty `supportedFeIds`) and `listHomePartnerAttentionCddMatters` run via `_candidates AS MATERIALIZED` followed by point-lookup `NOT buildMatterHiddenFromViewerSql`.
6. **Register-linked matter hydration:** `loadHomePostFinanceMatterLookup` accepts `registerTypes` and hydrates `registerLinkedMatters` for active/pending records across the three Home register panels so Approve actions keep linked matter details without loading the whole matters table.
7. **Sequential connection discipline:** Read 1 runs on 1 connection; Read 2 (when needed by finance/partner/register panels) runs on ≤1 sequential connection; `enquiries_coordinator` and empty custom roles execute 0 matter queries; 0 nested connections.
8. **`homeConfig.ts` data needs:** Added `wip_ready_to_bill_and_aged_debt` to `needsMatterSummary`; removed `sign_offs_and_approvals` from `HOME_FINANCE_MATTER_LOOKUP_PANEL_IDS`.
9. **Removed `listVisibleMatters` from `loadHomePageData`:** Zero calls remain; `B15_TAIL_ALLOW_LIST = []` and `MAX_B15_TAIL_ALLOW_LIST_COUNT = 0`, closing `B40`.
10. **Server-only `HomeClient.tsx`:** Removed browser `matters.filter(...)`, `extractCriticalDates`, `isMatterOpeningInProgress`, `isMatterConflictCheckAwaitingDecision`, and `isHighOrCriticalRiskRating` fallbacks; merged `matterById` across `matters`, `bHro.linkedMatters`, and `bPostFin.registerLinkedMatters`; rendered `"Showing X of Y"` and **View all** links.
11. **`/matters?focus=` filter:** Added `focus=openings|conflicts|high-risk|dates` to `listVisibleMattersPageWithCount`, `src/app/(app)/matters/page.tsx`, `src/server/pageLoaders.ts`, and `src/components/MattersListClient.tsx` (removable **Focus** chip persisting across search, sort, and paging).
12. **CDD redaction verified:** `withPageShell` recursively redacts all `Matter` records in `homeBoundedData.matters`, `homeBoundedData.matterPostFinance`, and `homeBoundedData.pendingHro.linkedMatters`.
13. **`team_workload_and_utilisation` verified safe:** `collectReferencedParties` always includes `shell.filteredStaffPeople`.
14. **Backlog `B48` logged:** `verifyFinanceActorAndPermission` (`src/server/financeServices.ts:249`) loads every PMS-linked matter on each call (3× firm-finance, 2× matter-finance, 0× otherwise per `loadHomePageData`).
15. **Tests & E2E:** Added `core/tests/home-bounded-matters-repo-s204b2.test.ts`, `core/tests/matters-focus-filter-s204b2.test.ts`, `core/tests/home-bounded-parity-s204b2.test.ts`, and `e2e/s2-04b2-bounded-home-matters.spec.ts` (using `TenantMatterRepository` rather than raw `pg` `Pool`).
16. **Updated existing tests for bounded Home:** `matter-cdd-redaction-r812.test.ts`, `opening-gate-numbering-s105.test.ts`, `isolation-matters-and-conflicts.test.ts`, and `page-loaders-s102b.test.ts` (all kept strict; using `previewRole` or team membership where tests previously relied on unbounded firm-wide matter loads).
17. **Documentation:** Updated `home-and-profile-screens` and `matters-enquiries-tasks-and-navigation` Help articles, `feature-list.md` (`B40` → Completed, added `B48`), `CLAUDE.md`/`AGENTS.md` (`B1–B48`), and `release-notes.md`.

### Existing oddities preserved for parity

1. `ls_completions_7d` counts all visible open matters whereas `upcoming_completions_and_filings` filters to supported fee earners when present.
2. `pt_supervised_matters` closed count counts all visible closed matters.
3. Home totals count visible merged matters whereas `/matters` omits merged matters.

### Benchmark summary (5,000 matters, 5,000 enquiries, 10,000 tasks, 10,000 register records, 50 active barriers)

All values are medians of 3 runs after warmup (`VACUUM ANALYZE` on `after-final`).

| Role | `S2-04b-1 before` (`f84d661`) | `before-bd2a289` | `after-final` | Matters | Payload vs `f84d661` | Payload vs `bd2a289` |
|---|---|---|---|---|---|---|
| `fee_earner` | 377.68 ms / 1217.02 db / 230 q / 20163.6 KB | 218.83 ms / 459.24 db / 221 q / 10329.2 KB | 321.00 ms / 611.87 db / 223 q / 1376.5 KB | 4714 → 25 | -93.2% | -86.7% |
| `partner` | 423.11 ms / 1338.36 db / 321 q / 21904.1 KB | 231.44 ms / 511.09 db / 311 q / 11397.6 KB | 315.05 ms / 555.66 db / 313 q / 1702.1 KB | 5016 → 2 | -92.2% | -85.1% |
| `legal_secretary` | 289.64 ms / 631.59 db / 100 q / 20137.9 KB | 178.63 ms / 261.23 db / 91 q / 10381.2 KB | 202.74 ms / 237.93 db / 92 q / 1296.1 KB | 4714 → 1 | -93.6% | -87.5% |
| `enquiries_coordinator` | 359.48 ms / 798.28 db / 100 q / 20197.4 KB | 171.12 ms / 251.02 db / 89 q / 10302.0 KB | 198.84 ms / 231.12 db / 84 q / 1103.8 KB | 4714 → 0 | -94.5% | -89.3% |
| `finance` | 399.66 ms / 1255.25 db / 289 q / 20536.9 KB | 184.60 ms / 424.69 db / 280 q / 10634.1 KB | 230.96 ms / 449.11 db / 280 q / 1448.9 KB | 4714 → 0 | -92.9% | -86.4% |
| `risk_compliance` | 345.33 ms / 1179.13 db / 277 q / 20405.2 KB | 175.21 ms / 425.36 db / 268 q / 10447.2 KB | 237.79 ms / 500.41 db / 271 q / 1603.3 KB | 4714 → 62 | -92.1% | -84.7% |
| `managing_partner` | 337.13 ms / 1123.54 db / 320 q / 20550.1 KB | 193.43 ms / 412.38 db / 306 q / 10320.5 KB | 261.01 ms / 419.36 db / 301 q / 1224.3 KB | 4714 → 1 | -94.0% | -88.1% |
| `admin` | 326.32 ms / 1176.00 db / 299 q / 20583.5 KB | 198.09 ms / 433.24 db / 285 q / 10325.8 KB | 243.05 ms / 474.59 db / 280 q / 1229.5 KB | 4714 → 1 | -94.0% | -88.1% |

Compared to `S2-04b-1 before` (`f84d661`), every role is faster (total -15.0% to -44.7%, DB -49.7% to -71.0%), executes fewer SQL queries (-6 to -19), and sends 92.1%–94.5% fewer bytes. Compared to `before-bd2a289`, payloads are 84.7%–89.3% smaller while total time is +24–102 ms higher because visibility CTEs and critical-date/JSONB scans run in SQL rather than one bulk read filtered in JS. An earlier capture (`after`) on identical queries experienced an ~2× Windows host variance spike (`legal_secretary` 415.37 ms vs 202.74 ms).

`/matters?focus=` (`P-000003`, `risk_compliance`, `pageSize: 50`, `after-final` medians):

| Focus | Total ms | DB ms | Queries | Payload KB | Matters |
|---|---|---|---|---|---|
| `openings` | 195.13 | 317.66 | 153 | 923.5 | 1 / 1 |
| `conflicts` | 166.54 | 283.82 | 83 | 910.1 | 0 / 0 |
| `high-risk` | 180.14 | 308.17 | 139 | 927.0 | 2 / 2 |
| `dates` | 184.80 | 305.52 | 139 | 994.1 | 11 / 11 |
