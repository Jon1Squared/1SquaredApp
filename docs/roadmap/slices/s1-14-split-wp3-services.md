# S1-14: Move the WP3 services out of `services.ts` (`P14`)

| | |
|---|---|
| Backlog | `P14` (new): `src/server/services.ts` is too large to review or change safely |
| Decision | No ADR. This is a behaviour-preserving refactor that follows the existing pattern (`financeServices.ts`, `documentStoreServices.ts`, `documentGenerationServices.ts`). It raises no exception to the standard. |
| Stage plan | WP4, first slice (before S1-09) |
| Owner approval | 28 Nov 2026 (decisions 1–3) |
| Branch | `s1-14-split-wp3-services`, from `develop` (`cd64a46`), targeting `develop` |
| Change class | Host application refactor, with **no behaviour change**: no change to the core, the core API, migrations, configuration, permissions or the UI's behaviour |
| Layer | `src/server/` and `src/components/` only |
| Size | **M** (1.5–2 days) |
| Depends on | WP3 merged (`cd64a46`) |
| Blocking manual tasks | None |

### 1. What exists today (`develop` at `cd64a46`)

- `src/server/services.ts` is **45,670 lines** and has 230 top-level `export` statements (229 direct declarations plus a multi-symbol re-export block at lines 56–75, exporting 247 symbols in total). WP3 added about 8,420 net lines (9,289 insertions, 869 deletions).
- **Money on account** (S1-08) is one block at the end of the file, from `resolveEffectiveMoneyOnAccountConfigRecord` (`L43684`) to `reverseMoneyOnAccountReceiptRecord` (`L45503–45670`), 1,987 lines (about 2,000 lines).
  - It calls only **7** function helpers (plus 1 exported type, `RegisterServiceDenialOrError` `L31087–31095`) defined elsewhere in the file: `nextMonotonicIsoTimestamp`, `loadTenantCatalogueStoreView`, `escapeHtmlTextForEmail`, `resolveRegisterActorAndConfig`, `registerServiceFailure`, `mapRegisterErrorToDenial` and `resolveEffectiveChasingConfig`.
  - Nothing else in the file calls into the block (`0` callers).
- **Engagement, chasing and the outbox viewer** (S1-06) form a block of 4,359 lines (about 4,400 lines), from `recordEngagementLetterSignedRecord` (`L39319`) to `runScheduledCommunicationChasesJobSweep` (`L43594–43677`), plus `markEngagementLetterDrafted` (`L10117–10205`).
  - The `L39319–43677` block calls 14 functions plus 1 constant (`VALID_OPENING_GATE_PRECONDITIONS`, `L38655`) and 2 types (`ScheduledTenantJobSweepSummary` `L29022`, `RegisterServiceDenialOrError` `L31087`) from the rest of the file; including `markEngagementLetterDrafted` (`L10117–10205`) adds 3 more functions (`touchMatter` `L1299`, `resolveDefaultServiceTenantContext` `L1554`, `writeAudit` `L2063`) for 17 functions total. `putMatterWithInTxRestrictions` (`L1899`), `evaluateAndEnforceOpeningGateInTx` (`L6586`) and `pushNotification` (`L13889`) are deep in the matter code, whereas `loadStaffPeople` (`L670–674`) is a 5-line leaf with no references back into `services.ts`.
  - Only `resolveEffectiveChasingConfig` is called from outside the block (by `sendQuoteEmailRecord`, `saveQuoteRecord`, `reviseQuoteRecord`, and `createAndSendMoneyOnAccountRequestRecord`).
- **Quotes** (S1-07) are spread across the file and mixed with older quote code. **Out of scope** (see section 7).
- `src/components/MatterProfileClient.tsx` is 6,831 lines. S1-08 added 1,151 lines (`1,151` insertions, `1` deletion; about 1,150 lines) for the money on account workspace.
- **Guard tests that name files:**
  - `src/server/__tests__/noWholeTenantLoadInRequestPaths.test.ts` keys its allow-list by file (`src/server/services.ts`, among others; none of the S1-06 or S1-08 functions appear in its allow-lists at `cd64a46`) and walks the directory, so new files are scanned automatically.
  - `src/server/__tests__/actionPermissionGuard.test.ts` checks every exported server action in `src/app/actions.ts` (`155` actions), all `18` API route handlers, and all CLI jobs.
- **Callers:** `src/app/actions.ts` (the sole `'use server'` file — there is no `src/app/(app)/**/actions.ts`), 11 API route files (`src/app/api/**/route.ts`; the 12th match under `src/app/api/` was the test file `evidenceRoutes.test.ts`) and 27 `core/tests/` files import via `@/server/services`, with 9 additional `core/tests/` files importing via relative path `../../src/server/services` (36 `core/tests/` files in total), alongside `src/server/authorize.ts`, `src/server/pageLoaders.ts`, 7 pages, 7 client components (`type`-only imports) and 19 `src/` test/support files (15 via `@/server/services`, plus 4 via relative imports). One unit test spies on the `services` module (`src/app/api/evidence/__tests__/evidenceRoutes.test.ts`), but only on `uploadEvidenceArtifactRecord` and `downloadEvidenceArtifactRecord` — neither is in scope.

### 2. Design

**New modules** in `src/server/`, each starting with `import 'server-only';`:

| Module | What moves into it |
|---|---|
| `moneyOnAccountServices.ts` | All of S1-08's service functions and their private helpers, types and constants |
| `communicationChaseServices.ts` | The generic chasing engine: `resolveEffectiveChasingConfig`, `saveChasingConfigRecord`, stop and retry, `executeCommunicationChasesForTenant`, `runScheduledCommunicationChasesJobSweep` and their helpers |
| `engagementServices.ts` | Engagement and non-engagement letters, engagement configuration, `markEngagementLetterDrafted` and `recordEngagementLetterSignedRecord`, if it can move without breaking the dependency rule |
| `outboxAdminServices.ts` | The three Administration outbox viewer functions |
| `serviceSupport.ts` | The small shared helpers listed above, moved here **only if** they are leaves (they don't call back into `services.ts`) |

**Dependency rule.** This is what makes the split real rather than cosmetic:
1. **The new modules never import `./services` or `@/server/services`.** They import only from `serviceSupport.ts`, each other (with no cycles), and the existing lower modules (`rbacRuntime`, `visibility`, `financeServices`, `@platform/core`, `@/domain/*`, `@/platform/*`).
2. **A function stays in `services.ts`** if it needs one of the deep matter helpers (`putMatterWithInTxRestrictions`, `evaluateAndEnforceOpeningGateInTx`, `loadStaffPeople`, `pushNotification`). Don't move those helpers in this slice, and don't wrap them in callbacks. Expect this to keep `recordEngagementLetterSignedRecord`, and perhaps the send functions, in `services.ts`. The slice plan's section 2 lists which functions stay and why.
3. **`services.ts` re-exports** every moved export with `export { … } from './moneyOnAccountServices';` and so on, so every caller and test import stays exactly as it is. Callers move to the new modules in later slices, as they're touched anyway.

**Moving code without changing it:**
- Cut and paste each function verbatim. The only edits allowed are import lines, adding `export` to a helper that another new module now needs, and relocated type declarations.
- **No renames, reformatting, tidying, or dead-code or lint clean-ups** in moved code. Reviewers will check it with `git diff --color-moved`.
- The bot's #87 point about pre-existing lint warnings in `services.ts` stays out of scope.

> **Deviation recorded after the build:** `eslint.config.mjs` gives `src/server/serviceSupport.ts` the same narrow exception that `services.ts` already has. It may import only `@/seed/demo`, `@/seed/lists` and the `FirmStore` type from `@/seed/seedStoreBuilder`. This was needed to move `loadTenantCatalogueStoreView` without changing it. It adds no new exposure. Moving the catalogue loader off seed modules is a P14 follow-up.

**Moving the UI code.** In `src/components/`, move S1-08's money on account workspace out of `MatterProfileClient.tsx` into `MatterMoneyOnAccountPanel.tsx`:
- Pass in the props it needs.
- Keep the markup, text, `data-testid`s, behaviour and state ownership the same.
- If state can't move cleanly, keep it in the parent and pass it down.

### 3. Guards

1. **Re-point the allow-list entries in `noWholeTenantLoadInRequestPaths.test.ts`** to the new files where code moved. The total number of entries must not grow, and none may be loosened.
2. **Add a test, `src/server/__tests__/serviceModuleBoundaries.test.ts`:**
   - It fails if any of the new modules imports `./services` or `@/server/services`.
   - It fails if there's an import cycle among the new modules (a simple import-graph walk is enough).
   - It fails if `services.ts`'s line count rises above a recorded baseline, set to the count at the end of this slice. The baseline can only go down. A later slice that genuinely needs to grow the file must raise it in a visible diff, with a reason in the commit message.
3. **`actionPermissionGuard.test.ts`** and `actionPermissions.ts`: unchanged, because policies are keyed by action name and the actions don't move.

### 4. Permissions, isolation and data

- No new actions, routes, policies, permissions or queries.
- Every moved function keeps its guards, tenant context source, `canPersonAccessMatter` and restricted-matter checks, and audit writes exactly as they are.
- **Rule 9:** this slice changes no data access, so no new isolation tests are needed. The existing two-tenant, tampered-ID and forged-claim tests for S1-06 and S1-08 (including R882 and R883) must pass **unchanged**, and this proves the move preserved behaviour. Changing any assertion in them is a stop-and-report condition.

### 5. Help and documentation (Rule 11)

- **No Help article changes:** nothing a firm user sees changes. The PR description says this explicitly.
- Add a short "Server modules" section to `docs/development-process-and-governance-guide.md`. It lists the service modules, the dependency rule, and that new feature code goes in its own module, not in `services.ts`.
- Release notes: one line under "Internal".

### 6. Tests and cadence

Run these on the branch tip:
- `npx tsc --noEmit` and `npm run lint` (no new warnings);
- `npx vitest run core/tests/money-on-account-s108.test.ts core/tests/engagement-workflow-s106.test.ts core/tests/quotes-outbox-chasing-s107.test.ts src/server/__tests__`;
- `npx vitest run isolation`;
- `npm run e2e` (the Stage 1 journey covers the matter page and the money on account panel).

Then run one full `npm run ci`. Push the branch so CI runs on its tip (see the CI per slice tip rule).

### 7. Out of scope (recorded under P14 for later)

- Quote services (S1-07 and older code, spread across the file).
- The rest of `services.ts`, such as matters, parties, CDD, registers and conflicts. Each should be split when a slice next changes it substantially.
- Moving callers off the `services.ts` re-exports.
- Lint clean-up of pre-existing warnings.

### 8. Commits

1. `serviceSupport.ts` and `moneyOnAccountServices.ts`, with re-exports.
2. `communicationChaseServices.ts` and `outboxAdminServices.ts`.
3. `engagementServices.ts`, with what moved and what stayed.
4. `MatterMoneyOnAccountPanel.tsx`.
5. The boundary guard test, the re-pointed allow-list, the developer doc, release notes and the backlog row.

Commits 1 to 4 must each pass `tsc` and the money on account and engagement tests on their own.

### 9. Risks

| Risk | Mitigation |
|---|---|
| A moved function silently changes behaviour | Code is moved verbatim, reviewed with `--color-moved`, and the existing tests and e2e pass unchanged. |
| Circular imports cause runtime `undefined` | The dependency rule, enforced by the boundary test. |
| Merge conflicts with S1-09 | S1-14 merges first. S1-09 branches from the merged `develop`. |
| Scope creep into a general clean-up | Section 7 sets the limit, and AG stops to ask before moving anything not listed in section 2. |

### 10. Owner spot check

None needed. Nothing a firm user sees changes. The joined Stage 1 journey and the S1-08 owner spot check from WP3 still apply on the next demo redeploy.
