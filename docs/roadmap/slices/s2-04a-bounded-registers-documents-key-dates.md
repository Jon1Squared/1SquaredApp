# S2-04a: Bounded page loads: registers, documents and key dates (`B40`, `B42 #6`)

| | |
|---|---|
| Backlog | `B40` (*Remaining unbounded visible-list loaders*, 4 of 5 entries + team diary `listAllVisibleKeyDates`), `B42 #6` (delete unused `keyDateRepository.isMatterRestricted`) |
| Decision | No ADR needed. Extends the existing `S1-02b` SQL paging and `B37` materialised CTE pattern |
| Stage plan | WP1, fourth slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-04a-bounded-registers-documents-key-dates`, from `develop` (or `S2-03`), targeting `develop` |
| Change class | Core repository + host service + page loader + UI |
| Layer | `core/src/tenancy/`, `src/server/` (new extracted modules), `src/app/`, `src/components/`, `src/docs/articles/` |
| Size | **M** (2–3 days) |
| Depends on | `S2-03` |
| Blocking manual tasks | None |

### 1. What exists today (`develop` at `c3bd5a4`)

**Module headroom:** `src/server/services.ts` is at 40,962 lines against `MAX_SERVICES_TS_LINE_COUNT = 40977` (15 lines left). New orchestration lives in extracted modules (`src/server/registerWorkspaceServices.ts` and `src/server/keyDateQueryServices.ts`), registered in `EXTRACTED_SERVICE_MODULES`.

**Allow-list entries in scope (`src/server/__tests__/noWholeTenantLoadInRequestPaths.test.ts`):**
- `B15_TAIL_ALLOW_LIST` (`:281-327`, `MAX_B15_TAIL_ALLOW_LIST_COUNT = 5`):
  1. `src/server/services.ts`: `resolveKeyDatesActorAndData` (`listVisibleMatters`) — **S2-04a**
  2. `src/server/services.ts`: `queryKeyDatesTeamDiaryRecord` (`listVisibleEnquiries`) — **S2-04a**
  3. `src/server/services.ts`: `listRegistersWorkspaceDataRecord` (`listVisibleMatters`) — **S2-04a**
  4. `src/server/documentGenerationServices.ts`: `getInitializedDocGenContext` (`listVisibleMatters`) — **S2-04a**
  5. `src/server/pageLoaders.ts`: `loadHomePageData` — left for **`S2-04b-1`** and **`S2-04b-2`**
- `PERMANENT_ALLOW_LIST` (`:176-181`, `MAX_PERMANENT_ALLOW_LIST_COUNT = 12`):
  - `src/server/services.ts`: `queryKeyDatesTeamDiaryRecord` (`listAllVisibleKeyDates`) — **S2-04a**

**Note on `key_dates.due_date`:** In `core/src/tenancy/migrations/index.ts:423`, `due_date` is `DATE NOT NULL`. **No undated (`NULL`) key dates can exist** in PostgreSQL (`due_time` is optional). Every row has an ISO `YYYY-MM-DD` due date.

**Note on `TenantKeyDateRepository` visibility:** Unlike `TenantRegisterRepository` (which already uses `buildVisibilityCtePrefix` at `core/src/tenancy/registerRepository.ts:668, 722, 834`), `TenantKeyDateRepository` still uses inline predicates (`core/src/tenancy/keyDateRepository.ts:387-1955`). `visibilitySql.ts` already defines `scope: 'key_date'` (`:703, 847-860`), though watch the `R949` parity rule: `_vis_hidden_key_dates` alone does not exclude missing-matter orphans, so new diary queries must keep `(kd.matter_id IS NULL OR m.id IS NOT NULL)`.

**Unused dead helper (`B42 #6`):** `TenantKeyDateRepository.isMatterRestricted` (`core/src/tenancy/keyDateRepository.ts:473-496`) has zero callers anywhere in `src/` or `core/` and still references retired `has_ethical_wall`.

### 2. Design for each of the four loaders

| Loader (`file:line`) | All callers | What callers actually need | Replacement query & limit | What the user sees when more exist |
|---|---|---|---|---|
| **1. `listRegistersWorkspaceDataRecord`** (`src/server/services.ts:30405-30541`) | `loadRegistersPageData` (`pageLoaders.ts:4661`), `loadMatterDetailPageData` (`pageLoaders.ts:2978`, ignores returned `matters` and passes `[matter]`), `listRegistersWorkspaceAction` (`actions.ts:1972`, no UI caller) | Paged register rows, `transitionsByRecordId` for displayed rows (**fixes N+1 loop at `:30464-30477`**!), linked matter number/title for displayed rows, staff display names, and matter search on the create form | `listVisibleRegisterRecordsPageWithCount` (default `50`, max `100`) + `countsByType` SQL `GROUP BY` + batched `listTransitionsForRecordIds` (`WHERE register_record_id = ANY($2::text[])`) + `listMattersByIds` for current page only + existing `EntitySearchSelect`/`useEntityPicker` for the create form | URL-synced `<DataListPagination />` showing `"Showing 1–50 of N records"`, tab counts matching visible totals only, server-side search & status filter |
| **2. `getInitializedDocGenContext`** (`src/server/documentGenerationServices.ts:832-950`, call `:873-886`) | 17 callers total; **sole caller** passing `loadVisibleMatters: true` is `previewTemplateService` (`:1633-1641`) — *note: the allow-list comment mistakenly names `generateDocumentService`, which already passes explicit `matterIds`* | Exactly **one** sample matter (preferring `!isStaffMatter`) when previewing a template without a `matterId` (`:1686-1688`) | `listVisibleMatters` with `limit: 10`, ordered `is_staff_matter ASC, id ASC`, hydrating only the selected sample matter's client and parties (`:897-915`) | Transparent to the user; Admin preview picks a real accessible sample matter without loading the entire firm |
| **3. `resolveKeyDatesActorAndData`** (`src/server/services.ts:25413-25505`, call `:25484-25496`) | 14 callers; **only 2** pass `includeVisibleMatters: true`: `queryKeyDatesTeamDiaryRecord` (`:28535`) and `getKeyDateExceptionsReportRecord` (`:28590`, also called by `exportKeyDateExceptionsReportRecord` `:28690` and `loadKeyDatesPageData` `:4595`) | Diary needs only matters linked to returned key dates. Exceptions needs: (a) open matters missing required key dates, (b) closed matters with open key dates, and (c) exception key dates | Remove `includeVisibleMatters` from `resolveKeyDatesActorAndData`. Diary uses `listMattersByIds` for returned rows. **On-screen** exceptions use 3 bounded SQL candidate queries (`LIMIT 250`, `LIMIT 250`, `LIMIT 500`, each with exact `totalCount` and exact `keyDateDiary.ts` status sets — see below). **`exportKeyDateExceptionsReportRecord` reads all visible rows in server-side batches of `500` inside read transactions** (never truncated!) and audits the full count (`R1023`) | Exceptions screen shows `"Showing first N of M matching exceptions — narrow filters or export CSV for the full report."` CSV export contains **every** visible exception |
| **4. `queryKeyDatesTeamDiaryRecord`** (`src/server/services.ts:28528-28581`) + **`listAllVisibleKeyDates`** (`core/src/tenancy/keyDateRepository.ts:1402-1434`) | `loadKeyDatesPageData` (`pageLoaders.ts:4588`), `queryKeyDatesTeamDiaryAction` (`actions.ts:1813`) | Filtered, sorted, paged key dates + linked matter/enquiry labels and references for returned rows only (enquiry call at `:28557` only populated `reference` and `summary` in `keyDateDiary.ts:276-288`) | New `queryVisibleKeyDatesDiaryPageWithCount` using CTE visibility + `R949` orphan check + `listMattersByIds` + `listEnquiriesByIds` for current page only (removing unbounded `listVisibleEnquiries` AND `listAllVisibleKeyDates`) | URL-synced `<DataListPagination />`, window controls, and explicit summary header (see §3) |

*(Bonus check: `getDocumentGenerationSnapshotForUser` at `documentGenerationServices.ts:1012` calls `repo.listDocuments(ctx)` when called without `entityScope`; leave out of scope unless quick to reuse `listVisibleDocumentsPage`.)*

### 3. Team diary default window, outside-window counts and overdue list (`R1022`)

- **Default filter is `All dates`:** Both `from` and `to` inputs start empty, matching today's diary (`KeyDatesDiaryWorkspace.tsx`), so long limitation dates are never hidden. Paging bounds the load (`pageSize = 100`, max `200`, ordered `due_date ASC, is_critical DESC, id ASC` — fixing SQL's missing `is_critical DESC` tie-breaker).
- **Optional date windows:** Users may choose **Next 30 / 90 / 365 days** or custom `from`/`to`, synced to URL `searchParams`. When a date window is active, a companion barrier-filtered SQL `COUNT(*)` returns how many visible key dates fall **outside** it (e.g., `"12 more after 29 March 2027"` / `"3 earlier before 1 January 2027"`), with a one-click link to clear the window and show them.
- **Overdue key dates (no false "always on page 1" claim):** Because there can be more than `pageSize` (100) overdue items, page 1 cannot guarantee showing all of them. Instead, the diary header always computes and displays the exact barrier-filtered **`overdueCount`** (e.g., `"142 overdue key dates"`) with a direct **"View overdue"** link (`?overdueOnly=true&page=1`, paged cleanly with the same SQL visibility CTE).
- **No undated key dates:** `key_dates.due_date` is `DATE NOT NULL`, so undated rows cannot exist.

**Exact status sets for Exceptions queries (`R1023`):** All three SQL candidate queries pass resolved `choice_values` status ID arrays matching `src/domain/keyDateDiary.ts:39-95` exactly so no exception type changes meaning:
- Open/active matters (`isMatterInActiveStatus`): `closed_on IS NULL` AND status/`systemKey` in `active`, `open`, `on_hold`, `ms-active`, `ms-open`.
- Closed matters (`isMatterInClosedStatus`): `closed_on IS NOT NULL` OR status/`systemKey` in `closed`, `archived`, `completed`, `aborted`, `ms-closed`, `ms-archived`.
- Open key dates (`isKeyDateOpen`): `provisional`, `awaiting_verification`, `confirmed`.

### 4. Permissions, barrier checks and non-leakage

- **Pre-`LIMIT` and pre-`COUNT(*)` filtering:** Every new paged query runs `COUNT(*)` and `SELECT ... LIMIT $N OFFSET $M` inside a single `withTenantReadTransaction`, both sharing the exact same `WITH ... AS MATERIALIZED` visibility CTE (`buildVisibilityCtePrefix` with `viewerId` and `hasRestrictedMatterAccess`).
- **Counts never reveal hidden records:** `totalCount`, `countsByType` (Registers), `overdueCount` (Diary) and exception category counts exclude staff matters for unpermitted users, active matter barriers, active client/organisation cascades (including enquiry-linked key dates), personal `Draft` enquiries, and missing-matter orphans (`R949`).
- **Same-tenant isolation:** All IDs come from the authenticated `TenantContext`. Cross-tenant `matterId` / `recordId` filters return empty sets.

### 5. Query plans and timings on a large invented dataset (before vs after)

Measured on local Windows PostgreSQL 16 (`pg_tenant_not_a_law_firm_test`) inside a single rolled-back transaction (`BEGIN ... ANALYZE ... EXPLAIN (ANALYZE, BUFFERS) ... ROLLBACK`) on an invented dataset of:
- **5,000 matters** (100 client-barred, 100 staff-matter restricted, 25 directly matter-barred)
- **5,000 enquiries** (100 client-barred, 250 `Draft`)
- **10,000 register records** and **25,000 register transitions**
- **10,000 key dates** (9,000 matter-linked, 1,000 enquiry-linked)
- **50 active information barriers** with allow and deny principals

| Query | Before / After | Rows returned | Plan root | Planning (ms) | Execution (ms) | Shared hit / read |
|---|---|---:|---|---:|---:|---:|
| Registers: `listVisibleRegisterRecords` | Before (unbounded) | 9,557 | `Sort` | 13.54 | 4.54 | 473 / 0 |
| Registers: `listVisibleMatters` | Before (unbounded) | 4,791 | `Sort` | 0.47 | 5.78 | 393 / 0 |
| Registers: transitions N+1 (50 sampled rows) | Before (**50 queries**) | 150 | 50× loop | — | **14.96** | — |
| Registers: `COUNT(*)` + page 50 | After (2 queries) | 1 / 50 | `Aggregate` / `Limit` | 0.40 / 0.31 | 2.81 / 3.21 | 473 / 0 |
| Registers: batched `transitions` for 50 rows | After (**1 query**) | 150 | `Sort` | 0.14 | **0.12** | 300 / 0 |
| DocGen preview: `listVisibleMatters LIMIT 10` | After | 10 | `Limit` | 0.30 | 4.59 | 393 / 0 |
| Key Dates diary: `listAllVisibleKeyDates` | Before (unbounded) | 9,455 | `Sort` | 9.86 | **11.57** | 975 / 0 |
| Key Dates diary: `listVisibleEnquiries` | Before (unbounded) | 4,912 | `Sort` | 0.48 | 4.65 | 263 / 0 |
| Key Dates diary: page 100 (no new index) | After | 100 | `Limit` | 0.65 | 7.15 | 975 / 0 |
| Key Dates diary: page 100 (+ `idx_key_dates_tenant_status_due`) | After (with index) | 100 | `Limit` | 0.79 | **5.90** | 817 / 10 |
| Exceptions: closed matters with open key dates | After (`LIMIT 250`) | 0 | `Limit` | 0.45 | 1.95 | 507 / 0 |

**Interpretation & caveat:**
- Replacing the Registers N+1 transitions loop cuts 50 queries (`14.96 ms`, and in production 50 separate `withTenantReadTransaction` + visibility CTE runs) to **1 query (`0.12 ms`, 125× faster)**. Eliminating unbounded `listVisibleRegisterRecords` (9,557 rows), `listVisibleMatters` (4,791 rows), `listAllVisibleKeyDates` (9,455 rows) and `listVisibleEnquiries` (4,912 rows) removes tens of megabytes of Node object mapping and RSC serialisation per page load.
- Adding `idx_key_dates_tenant_status_due (tenant_id, status, due_date)` reduces buffer hits from 975 to 817 (`7.15 ms → 5.90 ms`). By **Decision 4**, **no new key date index is added in `S2-04a`** (zero migrations).
- *Benchmark caveat:* Local Windows PostgreSQL 16 with warm cache (`sharedRead = 0`) and direct connection (no PgBouncer network round-trips). Real-world latency gains from eliminating N+1 round-trips and RSC payloads are substantially larger than the raw DB times above.

### 6. Allow-list entries removed

- **`B15_TAIL_ALLOW_LIST` (`5 → 1`):** Remove `resolveKeyDatesActorAndData`, `queryKeyDatesTeamDiaryRecord`, `listRegistersWorkspaceDataRecord`, `getInitializedDocGenContext`. Only `loadHomePageData` remains (for `S2-04b-1` / `S2-04b-2`).
- **`PERMANENT_ALLOW_LIST` (`12 → 11`):** Remove `queryKeyDatesTeamDiaryRecord` (`listAllVisibleKeyDates`).
- **Dead code (`B42 #6`):** Delete unused `TenantKeyDateRepository.isMatterRestricted` (`keyDateRepository.ts:473-496`).

### 7. Migrations, rollback and hosting models

- **No database migration** (Decision 4: no new key date index in `S2-04a`).
- Single-tenant and multi-tenant behaviour identical (every query scoped to the tenant's own database).

### 8. Help and backlog changes

- **`src/docs/articles/key-dates-team-diary.ts`**: Explain `All dates` default, optional date windows with outside-window counts, **View overdue** link and count, list paging (100/200), and Month/Week calendar views (500-row cap with truncation banner).
- **`src/docs/articles/key-dates-exceptions.ts`**: Explain server-side team/kind filtering, on-screen 250/250/500 preview caps with truncation banner, and full un-capped CSV export (preserving active `kinds` filter, `R1043`).
- **`src/docs/articles/registers-engine.ts`**: Explain paging, type tab counts, server-side search, `?record=` deep links, and matter search on the Create form.
- **`src/docs/articles/development-process.ts`**: Record that Playwright `e2e` is now required by the fail-closed `verify` gate (`R1042`).
- **Backlog:** Update `B40` (**Partly built**: 4 of 5 removed, `listAllVisibleKeyDates` removed, `loadHomePageData` remains for `S2-04b-1`/`S2-04b-2`) and `B42 #6` (**Partly built**: `isMatterRestricted` deleted).

### 8a. As-built notes: 13 plan corrections, `R1042`, `R1043`, CTE optimisation and end-to-end timings

**Corrections and additions implemented:**
1. Team diary preserves `All dates` default with Next 30/90/365 presets, outside-window counts and clear link.
2. Team diary enforces team privacy and all filters in SQL before `COUNT(*)` and `LIMIT`/`OFFSET`, with `overdueCount` and `?overdueOnly=true`.
3. Team diary Month (42-day) and Week (7-day) calendar views query SQL directly with a 500-row cap and truncation banner.
4. Exceptions screen uses three keyset-batched candidate queries (`250`/`250`/`500` caps, exact `totalCount` and truncation banner) matching `keyDateDiary.ts` status keys.
5. Exceptions CSV export scans all visible rows via keyset batches of `500` inside read transactions, never truncates, and audits the full count.
6. Hidden existing matters are never reported as `orphan_key_date_missing_matter` (only genuine missing-matter rows when permitted).
7. Registers `matterId` mode stays unpaged for the embedded Matter tab (`MatterProfileClient`).
8. Registers supports `?record=` deep links treating hidden records identically to unknown IDs.
9. Registers type permissions (`registerTypeKeys` / `excludeRegisterTypeKeys`) are applied in SQL before counts and paging, including unknown types for `register:view`.
10. `RegisterStaffOption` omits `employment` (verified by `hr-teams-rbac-postgres.test.ts:1871`).
11. `RegistersWorkspaceClient` and `KeyDatesDiaryWorkspace` sync props during render without `useEffect` `setState` resets.
12. Domain access helpers (`canPersonAccessMatter`, `queryTeamDiaryEntries`, `computeKeyDateExceptions`) remain as a second defence-in-depth check after the SQL CTE.
13. `getInitializedDocGenContext` uses `listVisibleMatters({ preferNonStaffFirst: true, limit: 10 })` and hydrates client/parties only for the single chosen sample matter.
- **`R1042`:** `e2e` (`Role Journey Smoke Tests (Playwright)`) is now in `verify.needs` and `DEFAULT_REQUIRED_JOBS`.
- **`R1043`:** `handleExportExceptions` now forwards active `kinds` filter to `exportKeyDateExceptionsReportRecord`.
- **Visibility CTE `UNION` optimisation (`core/src/tenancy/visibilitySql.ts`):** Rewrote `_vis_hidden_enquiries`, `_vis_hidden_quotes`, `_vis_hidden_key_dates`, and `_vis_hidden_register_records` from correlated `OR EXISTS` subplans to `UNION` join branches. Eliminated the O(N²) `matters` scan for viewers without `matter:restricted:access` (`EXPLAIN (ANALYZE, BUFFERS)`: **3,202 ms → 12.38 ms**, **1,466,261 → 2,167** buffer hits; zero migrations, zero new indexes).

**Measured end-to-end page-loader timings on 5k matters / 5k enquiries / 10k register records / 10k key dates (median of 3 warm runs, local Windows PostgreSQL 16):**

| Loader / action | Before (ms) | After unoptimised CTE (ms) | After `UNION` CTE (ms) | Change vs before |
|---|---:|---:|---:|---|
| `loadRegistersPageData(partner P-000001)` | 62,305.97 (10,007 rows) | 332.55 (50 rows) | **297.41** (50 rows) | **209.5× faster** |
| `loadRegistersPageData(finance P-000009)` | 195.42 (3 rows) | 160.70 (3 rows) | **167.82** (3 rows) | **1.16× faster** |
| `getInitializedDocGenContext(loadVisibleMatters: true, partner)` | 104.00 (5,016 matters) | 78.46 (1 matter) | **80.63** (1 matter) | **1.29× faster** |
| `loadKeyDatesPageData(fee_earner P-000002)` (no own-team bench rows) | 175.77 (1 row) | 187.34 (1 row) | **179.72** (1 row) | +3.95 ms (noise; ranges overlap) |
| `loadKeyDatesPageData(partner P-000001, view_any_team + exceptions)` | 1,621.29 (9,715 rows) | 243.78 (100 rows) | **273.85** (100 rows) | **5.9× faster** |
| `exportKeyDateExceptionsReportRecord(partner P-000001)` (denied) | 3.63 (`ok: false`) | 4.74 (`ok: false`) | **6.03** (`ok: false`) | fast-path permission denial |
| `loadKeyDatesPageData(fee_earner P-000002, real own team)` | 9,531.61 (9,589 rows) | 16,237.99 (100 rows) | **197.34** (100 rows) | **48.3× faster** |
| `loadKeyDatesPageData(risk_compliance P-000003, view_any_team + exceptions)` | 2,865.29 (2,951 exc.) | 605.56 (1,000 shown) | **533.43** (1,000 shown) | **5.4× faster** |
| `exportKeyDateExceptionsReportRecord(risk_compliance P-000003)` | 2,327.67 (2,951 / 670,696 B) | 498.88 (2,951 / 670,696 B) | **462.83** (2,951 / 670,696 B) | **5.0× faster** |

**Review fixes (`R1044`–`R1051`):**
- **`R1044`:** Pure `resolveNextRegistersSelection` (`src/domain/registersSelectionState.ts`) keeps the user's selected/pinned record across `router.refresh()` when `?record=` has not changed.
- **`R1045`:** `RegistersWorkspaceClient` switched to `useServerListNavigation` (`R721`) with synchronous `searchQueryRef` so debounced searches never drop characters/spaces and tab/status/page transitions cancel pending searches.
- **`R1046`:** Pure `parseKeyDateMultiParam` / `serializeKeyDateMultiParam` (`src/domain/keyDateUrlParams.ts`) encode explicitly cleared filters as `teams=all` / `statuses=all` across URL, `loadKeyDatesPageData`, `KeyDatesDiaryWorkspace`, and Month/Week full-list links while enforcing team privacy.
- **`R1047`:** Pure `isValidIsoDate`, `parseValidIsoDate`, `parseValidYearMonth`, and `parseValidWeekStart` reject impossible dates before `::date` casts.
- **`R1048`:** `runKeyDateExceptionsCandidateScan` and `exportKeyDateExceptionsReportRecord` share one real `new Date().toISOString()` timestamp across the entire scan and audit entry.
- **`R1049`:** `TenantMatterRepository.listExistingMatterIds` distinguishes missing-matter register records (kept visible with no matter details, matching SQL counts & `R949`) from existing hidden matters (excluded from both list and deep link).
- **`R1050` & `R1051`:** Strengthened forged-claim, two-tenant, 8-role diary parity (staff matter, orphan, `totalCount` check), and real-role register type-permission tests; Registers type tab counts ignore status and search; restored `listVisibleMatters` JSDoc; fixed indentation; removed unused imports; added Playwright specs in `e2e/s2-04a-bounded-workspaces.spec.ts`.
- **`R1052`:** `loadKeyDatesPageData` computes `effectiveStatuses` from the URL only (default, chosen, or `allStatuses`) regardless of `awaitingVerificationOnly`, keeping `queryStatuses` undefined while the queue is on.
- **`R1053`:** `loadKeyDatesPageData` falls back to default teams for both query and highlighted buttons when no requested team is permitted, and narrows mixed requests to permitted teams only (without changing `resolvePermittedDiaryTeamIds` or query services).

### 9. Tests

- **New `core/tests/bounded-loaders-s204a.test.ts`** (two-tenant PostgreSQL 16 + PgBouncer):
  - Registers paging (`effectivePage` clamping, `countsByType`, batched transitions parity, matter-tab embed skips global matters load, zero N+1 query count check).
  - DocGen preview selects an accessible non-staff sample matter via `limit: 10` (and handles zero accessible matters cleanly).
  - **Key Dates diary (`R1022`):** default `All dates` includes dates >90 days out; active window returns exact barrier-filtered `outsideWindowBeforeCount` / `outsideWindowAfterCount` with clear-window link; >100 overdue dates show exact `overdueCount` and work with `overdueOnly=true` paging; `is_critical DESC` tie-breaker; `R949` missing-matter orphan excluded.
  - **Exceptions screen & CSV export (`R1023`):** seed `> 250` missing-required-date matters, `> 250` closed-with-open-date matters, and `> 500` exception key dates (including barred and restricted rows). Assert the **screen** caps at `250`/`250`/`500` with accurate barrier-filtered `totalCount` and `truncated: true`, while **`exportKeyDateExceptionsReportRecord`** returns **every** visible row in server-side batches (zero hidden/barred rows) and audits the full count.
  - Rule 9: two-tenant isolation, forged tenant claims, tampered record/matter IDs.
- **Update:** `core/tests/b37-visibility-cte-parity.test.ts` (add parity cases for the new Key Dates CTE diary query), `src/server/__tests__/noWholeTenantLoadInRequestPaths.test.ts` (ratchet `MAX_B15_TAIL_ALLOW_LIST_COUNT: 5 → 1`, `MAX_PERMANENT_ALLOW_LIST_COUNT: 12 → 11`, fix comment naming `previewTemplateService`).

### 10. Out of scope

- `loadHomePageData` (`S2-04b-1` and `S2-04b-2`).
- Changing Key Dates or Registers visual design beyond paging/window controls and `EntitySearchSelect`.
- `getDocumentGenerationSnapshotForUser` unfiltered `listDocuments(ctx)`.
- `B22` conflict-search full-graph exception.

### 11. Commits in order

1. `TenantRegisterRepository`: add `listVisibleRegisterRecordsPageWithCount`, `countVisibleRegisterRecordsByType`, `listTransitionsForRecordIds` + `src/server/registerWorkspaceServices.ts` + `RegistersWorkspaceClient` paging & `EntitySearchSelect`.
2. `getInitializedDocGenContext` / `previewTemplateService`: bounded `limit: 10` non-staff-first sample matter query.
3. `TenantKeyDateRepository`: delete `isMatterRestricted` (`B42 #6`), add CTE-backed `queryVisibleKeyDatesDiaryPageWithCount` (`R949` orphan check) and bounded exceptions queries + `src/server/keyDateQueryServices.ts` + remove `includeVisibleMatters` from `resolveKeyDatesActorAndData` + diary paging/window UI.
4. Tests (`bounded-loaders-s204a.test.ts`, `b37-visibility-cte-parity.test.ts`, ratcheted `noWholeTenantLoadInRequestPaths.test.ts`), Help articles, release notes and `feature-list.md`.

### 12. Risks

| Risk | Mitigation |
|---|---|
| `R949` orphan leak when switching Key Dates to `_vis_hidden_key_dates` CTE | Explicitly keep `(kd.matter_id IS NULL OR m.id IS NOT NULL)` and assert in `b37-visibility-cte-parity.test.ts` |
| Date window hides long limitation dates | Default is `All dates`; active windows show exact barrier-filtered outside-window counts and a clear link |
| Overdue items beyond page 1 overlooked | Header shows exact `overdueCount` and direct **View overdue** (`?overdueOnly=true`) link |
| Compliance CSV export loses rows | `exportKeyDateExceptionsReportRecord` reads in server-side batches of 500 with no cap and audits full count |
| Registers Create form cannot find an unpaged matter | Uses existing `EntitySearchSelect` / `searchEntityPickerAction` server search |

### 13. Owner spot check (after WP1 deploy)

1. Open **Registers**: confirm tabs show accurate counts, paging works, switching records loads transition history immediately, and **New record → Matter** searches matters dynamically.
2. Open **Key dates → Team diary**: confirm overdue items appear with total count shown, and changing date windows updates results and page links cleanly.
3. Open **Administration → Document templates → Preview**: confirm preview still renders using an accessible sample matter.
