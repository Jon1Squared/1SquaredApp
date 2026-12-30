# S2-03: Faster CI (`B38`)

| | |
|---|---|
| Backlog | `B38` (*CI test-suite headroom follow-ups*) |
| Decision | No ADR needed. Preserves identical test coverage, PgBouncer transaction pooling and Azure parity |
| Stage plan | WP1, third slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-03-faster-ci`, from `develop` (`ed01987`), targeting `develop` |
| Change class | CI workflow + test harness refactor |
| Layer | `.github/workflows/ci.yml`, `vitest.config.ts`, `src/test/`, `scripts/`, `core/tests/`, `src/docs/articles/development-process.ts`, `docs/development-process-and-governance-guide.md` |
| Size | **M** (2–3 days) |
| Depends on | – |
| Blocking manual tasks | Verify/configure GitHub branch protection required status checks on `main` and `develop` (currently **not configured** — API returns HTTP 404 `"Branch not protected"`). Keeping the gate job display name `TypeScript, Isolation Tests & Build` means no rename is needed if protection is enabled later. |

### 1. What exists today (`develop` at `ed01987`, measured from run `52635441747`)

Baseline `Platform CI` run `52635441747` (`develop` push, `ed01987`, green, `0` stalls):
- **120 test files** (119 passed, 1 skipped) and **1,282 tests** (1,281 passed, 1 skipped).
- **`TypeScript, Isolation Tests & Build` (`verify`):** **1,541 s (25.7 m)** (`23:18:48Z`–`23:44:29Z`; Vitest serial `1,046.87 s`).
- **`Role Journey Smoke Tests (Playwright)` (`e2e`):** **296 s (4.9 m)** (`23:19:04Z`–`23:24:00Z`).
- **Total:** **25.7 m wall-clock**, **30.6 machine-minutes**.
- **Slowest two files (from `b37-ci-diagnostics` of run `52635441747`):** `core/tests/isolation.test.ts` (**79.6 s**) and `core/tests/rbac.test.ts` (**70.4 s**).
- **Verified no-database unit files:** empirically probed with no PostgreSQL running, no `globalSetup`/`setupFiles`, and zero `PLATFORM_POSTGRES_*` environment variables: **42 existing files** passed (plus 1 new `core/tests/ci-sharding-and-diagnostics.test.ts` = **43 unit files**). `core/tests/sharepoint-live.integration.test.ts` (skipped) and the 5 files that touched PostgreSQL remain in `postgres`.
- **Nested connection acquisitions in run `52635441747`:** **14 across 8 distinct test-only sites (9 per-file entries), 0 stalls** — matched in `scripts/check-b37-diagnostics.mjs` on `(repositoryClass, repositoryMethod, reason, file)`, never on line numbers.
- **Historical reference (`c3bd5a4`, run `52530573252`, pre-S2-01/S2-02):** 116 files (115 passed, 1 skipped), 1,255 tests, 29.7 m wall-clock, 34.4 machine-minutes.
- **Also updated:** `scripts/verify-ci.mjs` passes `PLATFORM_SKIP_POSTGRES_SETUP=1` into `npm test` after local PostgreSQL provisioning so `npm run ci` still runs every test locally without double-provisioning.
- **Note on `workflow_dispatch`:** GitHub only exposes the manual `workflow_dispatch` trigger in the UI once it is present on the default branch (`main`). It is added to `.github/workflows/ci.yml` here ready for promotion to `main`.

Original `52530573252` breakdown retained for reference:

| Job / step | Duration | Notes |
|---|---:|---|
| **`TypeScript, Isolation Tests & Build` (`verify`)** | **1,781 s (29.7 m)** | Total wall-clock critical path |
| — Initialize containers + checkout + gitleaks + Bicep + Node + `npm ci` + gen ext | 118 s (2.0 m) | `npm ci` = 70 s, Bicep = 22 s |
| — PgBouncer + `setup-test-postgres.mjs` (31 DBs) | 36 s | **Run a second time** inside `vitest.global-setup.ts:293-305` |
| — `tsc --noEmit` + `npm run lint` + fixture/literal/registry guards | 165 s (2.8 m) | ESLint = 130 s, `tsc` = 32 s |
| — **`npm test` (Vitest serial, 116 files)** | **1,201 s (20.0 m)** | 115 passed + 1 skipped = **116 files**; 1,254 passed + 1 skipped = **1,255 tests** |
| — `npm run build` + API key check | 56 s | Next.js production build |
| — Web Docker image + `/api/health/ready` smoke | 150 s (2.5 m) | `onesquared-ci:test` |
| — PDF converter Docker image + smoke | 47 s (0.8 m) | `onesquared-pdf:test` |
| **`Role Journey Smoke Tests (Playwright)` (`e2e`)** | **281 s (4.7 m)** | Parallel to `verify` |
| **Total per CI run** | **29.7 m wall-clock** | **34.4 machine-minutes** |

**Why Vitest takes 20 minutes:**
1. `vitest.config.ts:36` sets `fileParallelism: false` and `src/test/vitest.setup.ts:122-141` unconditionally re-seeds the entire PostgreSQL store (`importFirmStoreModulesToPostgres({ clearFirst: true })`) before **every** test file — including **43 pure/non-DB files** (AST guards, unit math, Bicep contract, config engine).
2. `vitest.global-setup.ts:293-305` spawns `scripts/setup-test-postgres.mjs` a second time even though `ci.yml:120` already provisioned and migrated all 31 tenant databases.
3. From the `b37-ci-diagnostics` artifact (`summary.json` of run `52530573252`): `sum(fileDurationMs)` across 115 files is **1,146.4 s**. The two largest files are `core/tests/isolation.test.ts` (**15,141 lines, 72 tests, 94.0 s**) and `core/tests/rbac.test.ts` (**9,818 lines, 74 tests, 82.7 s**).
4. **All 14 nested connection acquisitions in run `52530573252`** (8 distinct test-only sites, 0 stalls):

| Repository | Method | Reason | Count | File(s) |
|---|---|---|---:|---|
| `TenantIntakeQuoteRepository` | `getQuoteById` | `different_pool_manager` | 4 | `core/tests/scoped-queries-s102a.test.ts` |
| `TenantIntakeQuoteRepository` | `putQuote` | `different_pool_manager` | 3 | `core/tests/scoped-queries-s102a.test.ts` |
| `TenantMatterRepository` | `allocateNextMatterNumberWithConfig` | `autonomous` | 2 | `core/tests/b37-diagnostics.test.ts`, `core/tests/parties-matters-postgres.test.ts` |
| `DiagnosticProbeRepository` | `withTenantReadTransaction` | `different_pool_manager` | 1 | `core/tests/b37-diagnostics.test.ts` |
| `DiagnosticProbeRepository` | `withTenantTransaction` | `write_in_read_only_scope` | 1 | `core/tests/b37-diagnostics.test.ts` |
| `TenantCatalogueRepository` | `withAutonomousTenantTransaction` | `autonomous` | 1 | `core/tests/departments-work-types-s022.test.ts` |
| `TenantJobRunRepository` | `executeControlledTenantJobRun` | `different_pool_manager` | 1 | `core/tests/scoped-queries-s102a.test.ts` |
| `TenantKeyDateRepository` | `withAutonomousTenantTransaction` | `autonomous` | 1 | `core/tests/departments-work-types-s022.test.ts` |

*(No static allow-list file exists yet; CI only uploads `summary.json` and never fails on regressions.)*

**No `concurrency` block** and **no `workflow_dispatch` trigger** exist in `.github/workflows/ci.yml` today (`claude-review.yml` also has no `concurrency`). Every PR push triggers **two** full CI runs (`push` + `pull_request`) within seconds of each other. Note: the `'s2-*'` push branch entry added in Stage 2 planning stays in `ci.yml` until `S2-03` replaces `on.push.branches` with `[main, develop]`.

### 2. Design: 3 PostgreSQL test shards + parallel jobs

Splitting into **6 jobs** (3 DB shards + `checks` + `build-and-containers` + `verify` gate, alongside existing `e2e`) hits the 15-minute exit criterion with comfortable headroom and minimal extra machine time:

| Job | Postgres? | Key work | Est. duration |
|---|---|---|---:|
| `checks` | No | Checkout, gitleaks, Bicep, `npm ci`, `tsc`, ESLint, fixture/literal/registry guards, **43 pure unit/AST tests** (`--project unit`) | ~4.5 m |
| `test-db` (`shard: 1/3..3/3`) | Yes (1 per shard) | Checkout, `npm ci`, PgBouncer + `setup-test-postgres.mjs` (36 s, **skip duplicate in globalSetup**), `--project postgres --shard=i/3` (~345–360 s test time each), upload shard report + diagnostics | ~8.2 m × 3 (24.6 machine-min) |
| `build-and-containers` | Yes (ready smoke) | Checkout, `npm ci`, `npm run build`, key check, web Docker + `/api/health/ready`, PDF converter Docker + smoke | ~6.5 m |
| `verify` (`TypeScript, Isolation Tests & Build`) | No | `if: always()` gate checking all upstream jobs, merging B37 diagnostics, verifying **0 missing / 0 duplicate tests** and nested-tx/stall gates | ~0.5 m |
| `e2e` (`Role Journey Smoke Tests (Playwright)`) | Yes | Unchanged | ~4.7 m |

**Total per run comparison:**

| Configuration | Wall-clock time | Machine-minutes/run | Delta vs today |
|---|---:|---:|---:|
| Today (1 serial `verify` + `e2e`) | 29.7 m | 34.4 min | baseline |
| **Proposed: 3 DB shards** | **~8.7–10.0 m** | **~40.8 min** | **−66% wall-clock, +18.6% machine-min** |
| Alternative: 4 DB shards | ~7.0–7.8 m | ~43.5 min | −74% wall-clock, +26.5% machine-min |

**Why 3 shards (not 4):** 3 shards already brings wall-clock well below the 15-minute Stage 2 exit criterion (~9–10 min including runner queueing) while saving ~2.7 machine-minutes per run and requiring one fewer Postgres container boot + `npm ci`.

### 3. CI triggers, concurrency and monthly billed minutes (Decision 3, `R1028`)

GitHub bills private repositories **per job, rounding each job up to a whole minute**:

| Configuration | Jobs | Billed min/run |
|---|---|---:|
| Today | `verify` (29.68 → **30**) + `e2e` (4.68 → **5**) | **35 min/run** |
| **3 DB shards** | `checks` (4.5 → **5**) + `test-db` × 3 (8.2 → **9 × 3 = 27**) + `build-and-containers` (6.5 → **7**) + `verify` gate (0.5 → **1**) + `e2e` (4.7 → **5**) | **45 min/run** (+28.6%) |
| 4 DB shards | `checks` (**5**) + `test-db` × 4 (6.6 → **7 × 4 = 28**) + `build-and-containers` (**7**) + `verify` (**1**) + `e2e` (**5**) | **46 min/run** |

Measured from real `Platform CI` history (`gh run list`):
- **Last 30 days (29 Nov – 29 Dec 2026, 55 runs):** Today `55 × 35 = 1,925 min/mo`; 3 shards on old triggers `55 × 45 = 2,475 min/mo`; 3 shards with **Decision 3 triggers** (~30–35 runs/mo) = **1,350–1,575 billed min/mo** (less than today).
- **Active Stage 1 pace (22 Nov – 29 Dec 2026, ~101 runs/mo):** Today `101 × 35 = 3,535 min/mo`; 3 shards on old triggers `101 × 45 = 4,545 min/mo`; 3 shards with **Decision 3 triggers** (~53–60 runs/mo) = **2,385–2,700 billed min/mo** (saving ~1,850–2,150 min/mo vs unpruned 3 shards, and ~835–1,150 min/mo less than today).

**Approved trigger and concurrency policy (Decision 3, `R1028`):**
1. **Replace `on.push.branches` with `[main, develop]`** (removing feature-branch push triggers, including `'s2-*'`). Keep `on.pull_request.branches: [main, develop]`.
2. **Add `workflow_dispatch:`** (not present in `ci.yml` today) so CI can be run manually on any branch.
3. **Stacked / dependent branches:** each branch opens a **draft pull request into `develop`** so `on.pull_request` gives it its own CI run.
4. **Concurrency:** give every `main` and `develop` run its own group (including `github.run_id`) so runs on `main` and `develop` are **never cancelled and never replaced while queued**, while PR branches cancel superseded runs:
   ```yaml
   concurrency:
     group: >-
       ${{ (github.ref == 'refs/heads/main' || github.ref == 'refs/heads/develop')
           && format('ci-protected-{0}-{1}', github.ref, github.run_id)
           || format('ci-{0}-{1}', github.workflow, github.event.pull_request.number || github.ref) }}
     cancel-in-progress: ${{ github.ref != 'refs/heads/main' && github.ref != 'refs/heads/develop' }}
   ```

### 4. Final gate job & required status check names

Keep job display names unchanged: `TypeScript, Isolation Tests & Build` (`verify`) and `Role Journey Smoke Tests (Playwright)` (`e2e`). The gate job uses `if: always()` and explicitly fails unless every upstream job succeeded (catching `failure`, `cancelled` and `skipped`):

```yaml
verify:
  name: TypeScript, Isolation Tests & Build
  needs: [checks, test-db, build-and-containers]
  if: always()
  runs-on: ubuntu-latest
  steps:
    - name: Fail if any upstream job did not succeed
      run: |
        for r in "${{ needs.checks.result }}" "${{ needs.test-db.result }}" "${{ needs.build-and-containers.result }}"; do
          if [ "$r" != "success" ]; then
            echo "Upstream job result was '$r' (expected 'success')." >&2
            exit 1
          fi
        done
```

**Manual task for the product owner:** GitHub currently reports no branch protection on `main` or `develop`. Confirm whether branch protection / rulesets should require `TypeScript, Isolation Tests & Build` and `Role Journey Smoke Tests (Playwright)`.

### 5. Proving no test is lost or run twice (`R1027`)

1. Split `vitest.config.ts` into two projects sharing the same `include` universe:
   - **`unit`**: explicit list of the **43** non-DB test files (no `vitest.setup.ts` PG re-seed, no `vitest.global-setup.ts`).
   - **`postgres`**: `src/**/*.test.ts` and `core/tests/**/*.test.ts` minus `exclude: UNIT_TEST_FILES` (uses PG `globalSetup` + `setupFiles`, with `PLATFORM_SKIP_POSTGRES_SETUP=1` respected in CI after step 7 so 31 DBs are provisioned once per shard, not twice).
2. Each job writes Vitest JSON reporter output (`--reporter=json --outputFile=test-results/vitest-<project>-<shard>.json`) and uploads it.
3. The `verify` gate downloads all 4 JSON reports and runs **`scripts/verify-ci-shards.mjs`**, which enforces two permanent checks (no brittle fixed test total that breaks every future PR):
   - every `.test.ts` file on disk matching `vitest.config.ts` appears **exactly once** across `unit` + shards `1..3` (**0 missing, 0 duplicates**);
   - **no project or shard reports `0` tests**.
4. **One-time split proof in the `S2-03` PR:** extract the full list of test titles from Vitest JSON output before and after splitting `isolation.test.ts` and `rbac.test.ts`, and confirm the two sets are identical (`0` dropped, `0` renamed, `0` duplicated).

### 6. Stall and nested-connection diagnostics across shards

- Each `test-db` shard uploads `b37-ci-diagnostics-shard-${{ matrix.shard }}` (`if: always()`).
- The `verify` gate downloads all 3 shard artifacts and runs **`scripts/merge-b37-diagnostics.mjs`**, merging `files/*.json` and `stalls.ndjson` into one combined `b37-ci-diagnostics` artifact (`summary.json` + `summary.md`).
- **New CI gate (`scripts/check-b37-diagnostics.mjs`):** fails `verify` if:
  - `totalStallSnapshots > 0` (any test > 10 s stall snapshot); OR
  - any nested connection acquisition appears outside the explicit 8-site / 14-count test-only allow-list listed in §1 (or exceeds the recorded count for an allowed site).

### 7. Splitting `isolation.test.ts` and `rbac.test.ts` (zero change to tests)

Both files have clean boundaries with zero altered assertions (proven once in the `S2-03` PR by comparing the full list of test titles before and after the split):

- **`core/tests/isolation.test.ts` (15,141 lines, 72 tests, zero inner hooks, only `tenantAToken`/`tenantBToken` shared):**
  Split verbatim into 4 files, **all keeping `isolation` in their filename** so `npx vitest run isolation` continues to run all of them (plus `key-dates-isolation.test.ts`):
  1. `core/tests/isolation-core-and-jobs.test.ts` (L239–1448, 6 tests)
  2. `core/tests/isolation-matters-and-conflicts.test.ts` (L1449–7186, 35 tests)
  3. `core/tests/isolation-actions-and-finance.test.ts` (L7187–10650, 13 tests)
  4. `core/tests/isolation-stage1-and-hardening.test.ts` (L10651–15141, 18 tests)
- **`core/tests/rbac.test.ts` (9,818 lines, 74 tests, 19 nested `describe` blocks, shared `makeBaseTenantConfig`/`makeTestPerson`/`auditSinceTestStart` moved to `core/tests/rbacTestSupport.ts`):**
  Split verbatim into 4 files, **all keeping `rbac` in their filename** so `npx vitest run rbac` picks up all of them:
  1. `core/tests/rbac-core-and-overrides.test.ts` (describes `1.`–`10.`)
  2. `core/tests/rbac-records-and-conflicts.test.ts` (describes `12.`, `S0-04`, `20.`, `21.`)
  3. `core/tests/rbac-merge-and-finance.test.ts` (`S0-09`, `S0-10`, Exit Round 1, `R532`)
  4. `core/tests/rbac-identity-binding.test.ts` (`S0-30`)

### 8. PostgreSQL tuning (optional) and Azure parity

Do **not** change PostgreSQL settings in the first commit. Measure sharded timings first; if checkpoint syncs (`269 s` observed in `52530573252`'s PG stop logs) or `/dev/shm` pressure cause shard slowness, apply **throwaway CI container-only** flags (`--shm-size=512m`, `-c synchronous_commit=off`). **Never** change `jit = off`, `scram-sha-256`, PgBouncer `pool_mode = transaction` (`default_pool_size = 5`), locking timeouts or isolation levels, so the test database cannot diverge from Azure Flexible Server in any way that hides a fault.

### 9. Permissions, isolation, migrations and hosting models

- No application code, permissions, schema, or database migrations change.
- No impact on single-tenant or multi-tenant hosting models.

### 10. Help and documentation

- **`src/docs/articles/development-process.ts:51-60`**: Update CI description (parallel checks, 3 DB shards, shard coverage check, B37 stall/nested gate).
- **`docs/development-process-and-governance-guide.md`**, **`AGENTS.md`** and **`CLAUDE.md`**: Update `npx vitest run isolation` file list and CI description.
- **`docs/roadmap/feature-list.md`**: Update `B38` (`R957` moves to `S2-05`; `includeRestrictedGuard` cap remains on backlog).

### 11. Verification tests

- `verify-ci-shards.mjs` unit test (detects missing file, duplicate file, and zero-test shard).
- `check-b37-diagnostics.mjs` unit test (passes on the 8 allowed sites / 14 count; fails on any new site or stall).
- Full green sharded CI run on the PR branch showing: wall-clock **< 15 min**, **0 missing / 0 duplicate test files**, **no zero-test shard**, **`0` stalls**, **`14` nested acquisitions** matching the allow-list, and the one-time before/after test-title diff recorded in the PR description.

### 12. Out of scope

- `R957` hidden key-date opening gate check (moves to `S2-05`).
- Lowering `includeRestrictedGuard.test.ts` cap (152 uncommented bypasses stay on backlog).
- Explicit Azure Bicep `jit = off` (`B43`, before first hosted client).
- Optional splitting of `b37-visibility-cte-parity.test.ts` `it` blocks (`R954`).

### 13. Commits in order

1. Split `isolation.test.ts` and `rbac.test.ts` verbatim into 4 files each (+ `rbacTestSupport.ts`); record the identical before/after full test-title diff.
2. Add Vitest `unit` / `postgres` projects + `PLATFORM_SKIP_POSTGRES_SETUP=1` support in `vitest.global-setup.ts`.
3. Add `scripts/verify-ci-shards.mjs`, `scripts/merge-b37-diagnostics.mjs`, `scripts/check-b37-diagnostics.mjs` + unit tests.
4. Update `.github/workflows/ci.yml` (`checks`, `test-db` × 3 shards, `build-and-containers`, `verify` gate, `on.push.branches: [main, develop]`, `workflow_dispatch`, and `concurrency` per `R1028`).
5. Update `development-process.ts`, `development-process-and-governance-guide.md`, `AGENTS.md`, `CLAUDE.md`, `feature-list.md` (`B38`) and release notes.

### 14. Risks

| Risk | Mitigation |
|---|---|
| A pure unit file secretly touches Postgres | Verified by running `--project unit` with zero Postgres env/service in CI |
| GitHub Actions concurrent runner cap delays shards | Monitor shard queue times on the first sharded run and adjust shard count if runner limits queue jobs |
| A file moves without matching `verify-ci-shards.mjs` | Gate fails immediately on missing or duplicate file |
| Splitting `isolation`/`rbac` drops a test | One-time identical full test-title list comparison in the `S2-03` PR |

### 15. Owner spot check

None needed in the app. Confirm the CI run on the PR completes in under 15 minutes with `TypeScript, Isolation Tests & Build` green and zero missing/duplicate test files reported in the gate summary.
