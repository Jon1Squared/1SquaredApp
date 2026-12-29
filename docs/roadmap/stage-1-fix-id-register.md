# Stage 1 fix-ID register (`R659`–`R1019`)

Maintained for the Stage 1 exit review ([stage-1-plan.md](stage-1-plan.md), [stage-1-exit-report.md](stage-1-exit-report.md)): *"Every R-ID raised during Stage 1 (`R659`–`R1019`) is closed with evidence or carried forward by name."*

Compiled on 28 December 2026 from the working papers held outside the repository (`PlanReviews`: `Stage1-evidence-pack.md` Part 10, `Stage1-exit-session3.md` step 5 correcting Part 10, and the Stage 1 exit review files) and merged commits on `develop` (`fb22eff`, including PR #94 `e2794dd` and PR #95 `fb22eff`).

**Definitions of status used here**
- **Closed (verified):** a later review file or exit fix-round review records the fix as complete and checked on `develop` (includes `R900` finished by `R974`, `R945` finished by `R967`, and `R984` and `R1019`, which close with this pull request).
- **Closed (covered by passing tests):** merged in PR #94 (`e2794dd`), covered by passing automated tests, not re-read line by line (`R996`–`R1006`).
- **Closed (merged, no separate re-check on file):** the fix commit or PR is on `develop`, with no separate re-check note on file (`R811`, `R882`, `R883`, `R903`, `R943`, `R944`, `R946`–`R951`).
- **Carried forward (exception):** deferred or carried follow-up recorded by name in [feature-list.md](feature-list.md) and/or [stage-1-plan.md](stage-1-plan.md) (`0` unrecorded items).
- **Superseded:** replaced by a later finding (`R935`, superseded by `R937`, Decision 13 kept).

## Totals

| Measure | Count |
|---|---|
| R-IDs in `R659`–`R1019` | 361 |
| Numbering gaps | 0 |
| Severity of the 361 (counted per ID from source files) | Blocking 44 · Should fix 268 · Suggestion 28 · planning items 21 (`R740`–`R752` "Fix before building", `R753`–`R760` "Tidy") |
| Closed, fix checked in review | 326 (includes `R900` finished by `R974`, `R945` finished by `R967`, and `R984` and `R1019`, closing with this PR) |
| Closed, covered by passing tests | 11 (`R996`–`R1006`) |
| Closed, merged, no separate re-check on file | 12 (`R811`, `R882`, `R883`, `R903`, `R943`, `R944`, `R946`–`R951`) |
| Carried forward (exceptions) | 11 (`R671`, `R677`, `R744`, `R758`, `R760`, `R788`, `R954`, `R957`, `R987`, `R1008`, `R1016`) |
| Superseded | 1 (`R935`, by `R937`) |
| … recorded in `feature-list.md` / `stage-1-plan.md` | 11 of 11 carried forward |
| Unrecorded (`NOT RECORDED`) | 0 |

> **Note on severity count vs exit report header:** Counting each ID directly from its source heading gives **Blocking 44 · Should fix 268 · Suggestion 28 · planning items 21**, whereas the exit report section 6 summary lists **44 · 271 · 25 · 21** (a 3-item difference between Should fix and Suggestion). In the WP3 review files, `R846`, `R854`, `R876` and `R881` sit under `## Suggestions (do these; small)` headings and are counted here as Suggestions. Outcome counts (`326 / 11 / 12 / 11 / 1 = 361`) match the exit report exactly. Session 3 previously counted `R945` twice; this register counts it once (closed via `R967`).

## Summary by round

| Round (source) | R-ID range | Count | B / S / Sg / plan | How closed (approval + merge) | Exceptions |
|---|---|---|---|---|---|
| Stage1-WP1-fixes.md | `R659`–`R671` | 13 | 2 / 10 / 1 / 0 | Merged on `develop` (WP1 PRs); see `Stage1-WP1-merge-report.md`. | `R671` |
| Stage1-WP1-fixes-round2.md | `R672`–`R686` | 15 | 0 / 12 / 3 / 0 | Merged on `develop` (WP1 PRs). | `R677` |
| Stage1-WP1-fixes-round3.md | `R687`–`R694` | 8 | 0 / 6 / 2 / 0 | Merged on `develop` (WP1 PRs). | — |
| Stage1-WP1-fixes-round4-tidy.md | `R695` | 1 | 0 / 1 / 0 / 0 | Merged on `develop` (WP1 PRs). | — |
| Stage1-WP1b-fixes.md | `R696`–`R716` | 21 | 7 / 10 / 4 / 0 | Merged on `develop` (WP1b / S1-02b). `R702` corrected: B15 closed later in exit PR (D6). | — |
| Stage1-WP1b-fixes2.md | `R717`–`R729` | 13 | 2 / 11 / 0 / 0 | Merged on `develop` (WP1b / S1-02b). | — |
| Stage1-WP1b-fixes3.md | `R730`–`R739` | 10 | 3 / 7 / 0 / 0 | Merged on `develop` (WP1b / S1-02b). | — |
| Stage1-WP2-plan-fixes.md | `R740`–`R760` | 21 | 0 / 0 / 0 / 21 | Plan items resolved in WP2 (`R751`, `R753` real fixes: `f2ee5c6`, `78fad11`, `f5259cb`). | `R744`, `R758`, `R760` |
| Stage1-WP2-fixes.md | `R761`–`R790` | 30 | 7 / 23 / 0 / 0 | Merged on `develop` (WP2 PRs). `R775` corrected: `B32` does not name `R775`. | `R788` |
| Stage1-WP2-fixes2.md | `R791`–`R803` | 13 | 2 / 11 / 0 / 0 | Merged on `develop` (WP2 PRs). | — |
| Stage1-WP2-followups-prompt.md | `R804`–`R810` | 7 | 0 / 6 / 1 / 0 | Merged on `develop` (WP2 follow-ups). | — |
| Stage1-WP2-followups-review.md | `R811` | 1 | 0 / 1 / 0 / 0 | Merged on `develop`; no separate re-check note on file. | — |
| Stage1-WP2-followups-fixes.md | `R812`–`R815` | 4 | 1 / 3 / 0 / 0 | Merged on `develop` (WP2 follow-ups). | — |
| Stage1-WP2-followups-fixes-review.md | `R816` | 1 | 0 / 1 / 0 / 0 | Merged on `develop` (WP2 follow-ups). | — |
| Stage1-WP3-plan-review.md | `R817`–`R825` | 9 | 1 / 8 / 0 / 0 | Plan/ADR review closed before WP3 build. | — |
| Stage1-WP3-plan-revisions-review.md | `R826` | 1 | 0 / 1 / 0 / 0 | Closed at `outboxRepository.ts:360` (corrected from `7fb9eb8`). | — |
| Stage1-WP3-partA-review.md | `R827`–`R846` | 20 | 1 / 18 / 1 / 0 | Merged on `develop` (WP3 Part A). | — |
| Stage1-WP3-partA-fixes-review.md | `R847`–`R854` | 8 | 0 / 7 / 1 / 0 | Merged on `develop` (WP3 Part A). | — |
| Stage1-WP3-partB-review.md | `R855`–`R876` | 22 | 2 / 19 / 1 / 0 | Merged on `develop` (WP3 Part B). | — |
| Stage1-WP3-partB-fixes-review.md | `R877`–`R881` | 5 | 0 / 4 / 1 / 0 | Merged on `develop` (WP3 Part B). | — |
| Stage1-WP3-merge-recovery4-prompt.md | `R882`–`R883` | 2 | 0 / 2 / 0 / 0 | PR #87 bot review tests merged; no separate re-check on file. | — |
| Stage1-WP4-plan-review.md | `R884`–`R897` | 14 | 3 / 8 / 3 / 0 | Plan-fold commit `c56e17a` (rebased from `989455f`). | — |
| Stage1-WP4-plan-revisions-review.md | `R898`–`R903` | 6 | 1 / 3 / 2 / 0 | `R900` finished by `R974` (PR #94); `R903` no separate re-check on file. | — |
| Stage1-WP4-s1-14-build-review.md | `R904` | 1 | 0 / 1 / 0 / 0 | Merged on `develop` (S1-14). | — |
| Stage1-WP4-s1-09a-build-review.md | `R905`–`R913` | 9 | 1 / 8 / 0 / 0 | Merged on `develop` (S1-09a). | — |
| Stage1-WP4-s1-09b-build-review.md | `R914`–`R924` | 11 | 2 / 9 / 0 / 0 | Merged on `develop` (S1-09b). | — |
| Stage1-WP4-s1-09b-fix-review.md | `R925`–`R934` | 10 | 2 / 8 / 0 / 0 | Merged on `develop` (S1-09b). | — |
| Stage1-WP4-s1-09b-fix2-review.md | `R935`–`R936` | 2 | 0 / 2 / 0 / 0 | `R935` superseded by `R937` (Decision 13 kept). | `R935` |
| Stage1-WP4-s1-09b-fix3-review.md | `R937`–`R940` | 4 | 0 / 4 / 0 / 0 | Merged on `develop` (S1-09b). | — |
| Stage1-WP4-s1-09b-fix4-review.md | `R941` | 1 | 0 / 1 / 0 / 0 | Merged on `develop` (S1-09b). | — |
| Stage1-B37-ci-stall-review.md | `R942`–`R951` | 10 | 0 / 10 / 0 / 0 | `R945` finished by `R967` (PR #94); `R943`, `R944`, `R946`–`R951` no separate re-check on file. | — |
| Stage1-WP5-s1-11-build-review.md | `R952`–`R954` | 3 | 1 / 1 / 1 / 0 | Merged on `develop` (S1-11). | `R954` |
| Stage1-WP5-b39-review.md | `R955`–`R958` | 4 | 0 / 2 / 2 / 0 | Merged in PR #93 (`B39`). | `R957` |
| Exit Session 1 | `R959`–`R969` | 11 | 2 / 9 / 0 / 0 | PR #94 (`e2794dd`). | — |
| Exit Session 2 | `R970`–`R987` | 18 | 2 / 16 / 0 / 0 | PR #94 (`e2794dd`); `R984` closes with this PR. | `R987` |
| Exit Session 3 | `R988`–`R990` | 3 | 0 / 2 / 1 / 0 | PR #94 (`e2794dd`). | — |
| Exit Fixes Round 1 review | `R991`–`R1006` | 16 | 1 / 12 / 3 / 0 | PR #94 (`e2794dd`); `R996`–`R1006` covered by passing tests. | — |
| Exit Fixes Round 2 review | `R1007`–`R1008` | 2 | 1 / 0 / 1 / 0 | PR #94 (`e2794dd`). | `R1008` |
| Owner live checklist (Session 4) | `R1009`–`R1014` | 6 | 0 / 6 / 0 / 0 | PR #95 (`fb22eff`). | — |
| Exit Fixes Round 4 review | `R1015`–`R1017` | 3 | 0 / 3 / 0 / 0 | PR #95 (`fb22eff`). | `R1016` |
| Exit Fixes Round 5 review | `R1018` | 1 | 0 / 1 / 0 / 0 | PR #95 (`fb22eff`). | — |
| PR #95 review | `R1019` | 1 | 0 / 1 / 0 / 0 | Closes with this PR (T8, schema description). | — |

## Corrections to `Stage1-evidence-pack.md` Part 10 (from Session 3 step 5)

- `R702`: Part 10 stated `"B15 closed"`, whereas `B15` remained Partly built until exit decision D6 closed it with a guarded allow-list in this PR.
- `R751` and `R753`: Part 10 cited tangential commits `7ea63e6` and `a4eb701`; the real fixes are in `f2ee5c6`, `78fad11` and `f5259cb`.
- `R775`: Part 10 cited `B32`, which does not name `R775`.
- `R826`: Part 10 cited `7fb9eb8`; the `R826` code is at `outboxRepository.ts:360`.
- WP4 plan-fold SHA: review files cite `989455f`, which a rebase rewrote; the merged commit on `develop` is `c56e17a`.
- `R900` and `R945`: found incomplete during the exit review and finished by `R974` and `R967` respectively (PR #94 `e2794dd`).
- `R935`: superseded by `R937` (Decision 13 kept).

## Exceptions (`11` carried forward, `1` superseded)

Every R-ID carried forward is recorded by name in [feature-list.md](feature-list.md) or [stage-1-plan.md](stage-1-plan.md) (`0` unrecorded items).

| R-ID | Source file | Severity | Status | Where recorded |
|---|---|---|---|---|
| `R671` | `Stage1-WP1-fixes.md:128` | Suggestion | Carried forward | `feature-list.md` `B23`, `B24` |
| `R677` | `Stage1-WP1-fixes-round2.md:98` | Should fix | Carried forward | `feature-list.md` `B22` |
| `R744` | `Stage1-WP2-plan-fixes.md:75` | Planning (Fix before building) | Carried forward | `feature-list.md` `B29` |
| `R758` | `Stage1-WP2-plan-fixes.md:186` | Planning (Tidy) | Carried forward | `feature-list.md` `B27` |
| `R760` | `Stage1-WP2-plan-fixes.md:194` | Planning (Tidy) | Carried forward | `feature-list.md` `B28`, `B30`, `B31` |
| `R788` | `Stage1-WP2-fixes.md:291` | Should fix | Accepted rule 8 exception (`0025` rollback, [ADR 0039](../decisions/0039-registers-engine-extensions-cdd-high-risk.md) §8) | `stage-1-plan.md` §9 |
| `R954` | `Stage1-WP5-s1-11-build-review.md:61` | Suggestion | Carried forward | `feature-list.md` `B38` |
| `R957` | `Stage1-WP5-b39-review.md:108` | Suggestion | Carried forward | `feature-list.md` `B38` |
| `R987` | `Stage1-exit-session2.md:98` | Should fix | Carried forward (D7 parked) | `feature-list.md` `B25` |
| `R1008` | `Stage1-exit-fixes2-review.md:49` | Suggestion | Carried forward (D8) | `feature-list.md` `B42` |
| `R1016` | `Stage1-exit-fixes4-review.md:19` | Should fix | Carried forward (must investigate before Stage 2 building) | `feature-list.md` `B38` |
| `R935` | `Stage1-WP4-s1-09b-fix2-review.md:40` | Should fix | Superseded by `R937` (Decision 13 kept) | Closed (superseded) |

### Closed (covered by passing tests) — `11` IDs

Merged in PR #94 (`e2794dd`). Covered by passing automated tests; not re-read line by line in Round 2 review:

| R-IDs | Severity mix | Evidence on `develop` |
|---|---|---|
| `R996`–`R1006` | 8 Should fix / 3 Suggestion | PR #94 (`e2794dd`); `Stage1-exit-fixes-review.md:60-79` |

### Closed (merged, no separate re-check on file) — `12` IDs

| R-IDs | Severity mix | Evidence on `develop` |
|---|---|---|
| `R811` | 1 Should fix | WP2 follow-ups merge (`Stage1-WP2-followups-review.md`) |
| `R882`, `R883` | 2 Should fix | PR #87 bot review tests (`Stage1-WP3-merge-recovery4-prompt.md`) |
| `R903` | 1 Suggestion | WP4 plan revisions (`Stage1-WP4-plan-revisions-review.md:100`) |
| `R943`, `R944`, `R946`–`R951` | 8 Should fix | B37 CI stall round (`Stage1-B37-ci-stall-review.md`, `Stage1-B37-pr-merge-prompt.md`) |

## Gaps in numbering

None. Every ID from `R659` to `R1019` (`361` IDs) is defined.

## Appendix: per-ID index (`R659`–`R1019`)

| R-ID | Severity | Defined in | Summary | Status |
|---|---|---|---|---|
| `R659` | Blocking | `Stage1-WP1-fixes.md:40` | Conflict search loaded a capped party subset and missed transitive matches | Closed (verified; `a09952a` (S1-02a full graph + 8-scenario parity harness)) |
| `R660` | Blocking | `Stage1-WP1-fixes.md:62` | Migration `0024` backfill keys did not match runtime lookup keys or org `otherNames` | Closed (verified; `a4592db`) |
| `R661` | Should fix | `Stage1-WP1-fixes.md:77` | Client Care Letter printed `£0.00` when payment on account was missing (see `R673`) | Closed (verified; `99c6ec2`, `7375256`) |
| `R662` | Should fix | `Stage1-WP1-fixes.md:82` | Conflict candidate lookup did not traverse party merge-history chains | Closed (verified; `075171c`) |
| `R663` | Should fix | `Stage1-WP1-fixes.md:86` | Expired quotes were computed dynamically without saving expired status (see `R675`) | Closed (verified; `79778b6`, `a6f0c36`) |
| `R664` | Should fix | `Stage1-WP1-fixes.md:91` | `listEnquiriesByIds` applied no restricted visibility filter | Closed (verified; `2f188da`) |
| `R665` | Should fix | `Stage1-WP1-fixes.md:96` | SQL duplicate check dropped reverse name containment and non-UK/partial postcodes | Closed (verified; `6ba3c87`) |
| `R666` | Should fix | `Stage1-WP1-fixes.md:103` | Emails mixing outbox and document-storage attachments dropped storage attachments (see `R674`) | Closed (verified; `6da5952`, `82c1e00`) |
| `R667` | Should fix | `Stage1-WP1-fixes.md:108` | Missing Rule 9 forged-tenant-claim tests in S1-03 intake checks (see `R672`) | Closed (verified; `4426253`, `82c1e00`) |
| `R668` | Should fix | `Stage1-WP1-fixes.md:111` | Intake check outcomes lacked runtime enum and SQL `CHECK` validation | Closed (verified; `0d2bc20`) |
| `R669` | Should fix | `Stage1-WP1-fixes.md:116` | Transaction rollback after pre-write could drain email outbox rows without PDFs | Closed (verified; `4426253`) |
| `R670` | Should fix | `Stage1-WP1-fixes.md:120` | LibreOffice PDF converter lacked concurrency caps, process-tree timeout kill and size cap | Closed (verified; `dc2bcba`) |
| `R671` | Suggestion | `Stage1-WP1-fixes.md:128` | AST guard hardening, single-record PMS/hidden-ID queries, stop-words and `0023`/`0024` `dependsOn` | Carried forward → `B23`, `B24` |
| `R672` | Should fix | `Stage1-WP1-fixes-round2.md:51` | Storage container prefix check could be bypassed by shared-prefix tenant IDs | Closed (verified; `82c1e00`) |
| `R673` | Should fix | `Stage1-WP1-fixes-round2.md:68` | Zero or not-required payment on account still printed `£0.00` (see `R687`) | Closed (verified; `7375256`, `b6a15d8`) |
| `R674` | Should fix | `Stage1-WP1-fixes-round2.md:60` | Positional fallback on missing attachment metadata could attach the wrong file (see `R690`) | Closed (verified; `82c1e00`, `36e14ae`) |
| `R675` | Should fix | `Stage1-WP1-fixes-round2.md:76` | Quote-expiry job could overwrite concurrent user edits without row locking | Closed (verified; `a6f0c36`) |
| `R676` | Should fix | `Stage1-WP1-fixes-round2.md:84` | Parity harness did not compare against prior JS visibility rules or redaction | Closed (verified; `8840db6`) |
| `R677` | Should fix | `Stage1-WP1-fixes-round2.md:98` | AST whole-tenant guard could be bypassed via `loadFullConflictSearchGraph` | Carried forward → `B22` |
| `R678` | Should fix | `Stage1-WP1-fixes-round2.md:107` | S1-02a docs and backlog were out of date after Round 1 fixes | Closed (verified; `80a6522`) |
| `R679` | Should fix | `Stage1-WP1-fixes-round2.md:119` | Busy converter returned unclear errors or fell back quietly (see `R688`) | Closed (verified; `c9f4ee8`, `06109a4`) |
| `R680` | Should fix | `Stage1-WP1-fixes-round2.md:130` | LibreOffice timeouts left zombie child processes in container (see `R689`) | Closed (verified; `fab26b7`, `06109a4`) |
| `R681` | Should fix | `Stage1-WP1-fixes-round2.md:136` | Aborted converter HTTP requests leaked concurrency slots | Closed (verified; `fab26b7`) |
| `R682` | Should fix | `Stage1-WP1-fixes-round2.md:142` | PDF converter test timeouts could flake on Windows | Closed (verified; `fab26b7`) |
| `R683` | Should fix | `Stage1-WP1-fixes-round2.md:152` | S1-10 backlog row and deferred converter items (`B23`, `B24`) were unrecorded | Closed (verified; `d83419e` (`B23`, `B24`)) |
| `R684` | Suggestion | `Stage1-WP1-fixes-round2.md:161` | Unused client status action (`S1-01`) and shared S1-03 outcome tuples | Closed (verified; `7375256`, `82c1e00`) |
| `R685` | Suggestion | `Stage1-WP1-fixes-round2.md:165` | Stop-words, CTE merge walk, paginated `0024` backfill, relative test clock and docs (`S1-02a`) | Closed (verified; `80a6522`, `0e40880`, `3915c11`) |
| `R686` | Suggestion | `Stage1-WP1-fixes-round2.md:172` | Converter readiness, prod-env hardening and test polling improvements (`S1-10`) | Closed (verified; `fab26b7`) |
| `R687` | Should fix | `Stage1-WP1-fixes-round3.md:48` | Client Care Letter read `matterCosts` from a snapshot key nothing populated | Closed (verified; `b6a15d8`) |
| `R688` | Should fix | `Stage1-WP1-fixes-round3.md:103` | "Converter busy" typed failure was swallowed before reaching the UI modal | Closed (verified; `06109a4`) |
| `R689` | Should fix | `Stage1-WP1-fixes-round3.md:118` | CI `/proc` zombie check in converter smoke script could pass vacuously | Closed (verified; `06109a4`) |
| `R690` | Should fix | `Stage1-WP1-fixes-round3.md:68` | Exported S1-03 outcome tuple arrays were mutable at runtime | Closed (verified; `36e14ae`) |
| `R691` | Should fix | `Stage1-WP1-fixes-round3.md:76` | Docs claimed `S1-D12` barrier exclusion was already enforced ahead of `S1-09` | Closed (verified; `3788e08`) |
| `R692` | Should fix | `Stage1-WP1-fixes-round3.md:88` | Task visibility change through new SQL predicates lacked explicit Rule 9 test | Closed (verified; `3788e08`) |
| `R693` | Suggestion | `Stage1-WP1-fixes-round3.md:131` | Mark permanent attachment integrity errors `failed_permanent` (`S1-03`) and CCL rewording (`S1-01`) | Closed (verified; `36e14ae`, `b6a15d8`) |
| `R694` | Suggestion | `Stage1-WP1-fixes-round3.md:138` | Preserve non-empty `putMatter` allow-list (`S1-02a`) and classify `ECONNRESET` as `499` (`S1-10`) | Closed (verified; `3788e08`, `06109a4`) |
| `R695` | Should fix | `Stage1-WP1-fixes-round4-tidy.md:30` | Client Care Letter left a bare POA amount after a full stop | Closed (verified; `1a3fc40`) |
| `R696` | Blocking | `Stage1-WP1b-fixes.md:40` | Merged-matter JSONB filter checked the wrong column | Closed (verified; `e81fadf`) |
| `R697` | Blocking | `Stage1-WP1b-fixes.md:51` | Home finance panels were empty for admin, support and custom permission-driven roles | Closed (verified; `706ad18`) |
| `R698` | Blocking | `Stage1-WP1b-fixes.md:63` | Matter forms failed to detect client's prior matters for CDD pre-fill | Closed (verified; `706ad18`) |
| `R699` | Blocking | `Stage1-WP1b-fixes.md:75` | Searchable "Instructing contact" picker failed for person clients | Closed (verified; `2167147`, `e4c74ea`) |
| `R700` | Blocking | `Stage1-WP1b-fixes.md:82` | Admin tabs and PMS links broke when landing directly on a specific Admin tab | Closed (verified; `2525d6a`) |
| `R701` | Blocking | `Stage1-WP1b-fixes.md:97` | Matter `+ Add party` stopped suggesting existing person/organisation records | Closed (verified; `2167147`) |
| `R702` | Blocking | `Stage1-WP1b-fixes.md:103` | Lists silently truncated at `500` rows; `B15` backlog status incomplete | Closed (verified; `6881dd5`, `b2ba1b5` (`B15` closed); B15 was still Partly built at 7 Dec (now Completed in exit PR via D6)) |
| `R703` | Should fix | `Stage1-WP1b-fixes.md:131` | Leavers lost their employment record on person detail and edit loaders | Closed (verified; `e81fadf`) |
| `R704` | Should fix | `Stage1-WP1b-fixes.md:137` | Missing server validation and limits on new picker/conflict preview actions | Closed (verified; `706ad18`) |
| `R705` | Should fix | `Stage1-WP1b-fixes.md:154` | Conflict preview action lacked permission restriction | Closed (verified; `706ad18`) |
| `R706` | Should fix | `Stage1-WP1b-fixes.md:166` | Help docs layout needed actor/session resolution before rendering | Closed (verified; `2827b74`) |
| `R707` | Should fix | `Stage1-WP1b-fixes.md:172` | Isolation and RBAC tests needed retargeting to the real scoped page loaders | Closed (verified; `2827b74`) |
| `R708` | Should fix | `Stage1-WP1b-fixes.md:190` | Strengthen `page-loaders-s102b.test.ts` loader assertions | Closed (verified; `2827b74`) |
| `R709` | Should fix | `Stage1-WP1b-fixes.md:201` | Help text touched in `S1-02b` retained code identifiers (`Rule 6`) | Closed (verified; `b2ba1b5`) |
| `R710` | Should fix | `Stage1-WP1b-fixes.md:209` | Pickers sent full party/matter records to the browser instead of slim projections | Closed (verified; `706ad18`) |
| `R711` | Should fix | `Stage1-WP1b-fixes.md:214` | Person profile lacked owned corporate relationships and organisation matters | Closed (verified; `e81fadf`) |
| `R712` | Should fix | `Stage1-WP1b-fixes.md:222` | Leaver handover list missed owned client people | Closed (verified; `e81fadf`) |
| `R713` | Suggestion | `Stage1-WP1b-fixes.md:226` | Task form assignee suggestions ignored matters selected via server search | Closed (verified; `2167147`) |
| `R714` | Suggestion | `Stage1-WP1b-fixes.md:230` | Preview/conflict UI showed "nothing found" before any check ran (see `R723`) | Closed (verified; `2167147`, `12ab410`) |
| `R715` | Suggestion | `Stage1-WP1b-fixes.md:244` | "Include related entities" corporate relation check mislabelled capacities | Closed (verified; `706ad18`) |
| `R716` | Suggestion | `Stage1-WP1b-fixes.md:251` | Expired session rendered blank screen instead of redirecting to `/login` | Closed (verified; `2827b74`) |
| `R717` | Blocking | `Stage1-WP1b-fixes2.md:37` | Edit-record hydration leaked restricted matter refs via `conflictCheckOnHire` | Closed (verified; `1406fa8`) |
| `R718` | Blocking | `Stage1-WP1b-fixes2.md:44` | Raw staff objects (DOB, permission overrides, Entra ID) reached the browser | Closed (verified; `1406fa8`, `cc80029`) |
| `R719` | Should fix | `Stage1-WP1b-fixes2.md:66` | Server list search differed from client search hints across lists | Closed (verified; `d52f5aa`) |
| `R720` | Should fix | `Stage1-WP1b-fixes2.md:83` | `/enquiries` "all" view paged incorrectly across enquiries and quotes | Closed (verified; `d52f5aa`) |
| `R721` | Should fix | `Stage1-WP1b-fixes2.md:92` | Search input was overwritten while typing across all five list views | Closed (verified; `d52f5aa`) |
| `R722` | Should fix | `Stage1-WP1b-fixes2.md:99` | Column sorting sorted only the current page instead of server-side ordering | Closed (verified; `d52f5aa`) |
| `R723` | Should fix | `Stage1-WP1b-fixes2.md:105` | Complete error-state UI across every intake preview form (`R714` follow-up) | Closed (verified; `12ab410`) |
| `R724` | Should fix | `Stage1-WP1b-fixes2.md:112` | Conflict-preview rate limit tripped under normal blur/typing cadence | Closed (verified; `12ab410`, `4a459e2`) |
| `R725` | Should fix | `Stage1-WP1b-fixes2.md:125` | Help coverage for new `S1-02b` behaviour and relocation of technical notes (`Rule 11`) | Closed (verified; `4a459e2`) |
| `R726` | Should fix | `Stage1-WP1b-fixes2.md:143` | Close `S1-02b` Rule 9 test, AST guard and auth `returnTo` gaps | Closed (verified; `e4c74ea`) |
| `R727` | Should fix | `Stage1-WP1b-fixes2.md:157` | Server filtering used display labels instead of stable `systemKey` values | Closed (verified; `d52f5aa`) |
| `R728` | Should fix | `Stage1-WP1b-fixes2.md:162` | Non-HR users could overwrite an employee's date of birth (see `R733`) | Closed (verified; `1406fa8`, `cc80029`, `dc9edfb`) |
| `R729` | Should fix | `Stage1-WP1b-fixes2.md:168` | Huge `page` or `q` query values caused HTTP `500` errors | Closed (verified; `d52f5aa`) |
| `R730` | Blocking | `Stage1-WP1b-fixes3.md:36` | `/login?returnTo=` allowed open redirect via dot segments | Closed (verified; `b225d7c`) |
| `R731` | Blocking | `Stage1-WP1b-fixes3.md:50` | Sorting Matters by Age (`opened_on`) crashed the page | Closed (verified; `b225d7c`) |
| `R732` | Blocking | `Stage1-WP1b-fixes3.md:63` | Organisations "Clients" tab included every Active organisation | Closed (verified; `b225d7c`) |
| `R733` | Should fix | `Stage1-WP1b-fixes3.md:74` | `R728` still allowed team leads / line managers to overwrite employee DOB | Closed (verified; `dc9edfb`) |
| `R734` | Should fix | `Stage1-WP1b-fixes3.md:86` | Rule 9 isolation tests needed for new search joins and combined enquiries query | Closed (verified; `a686910`) |
| `R735` | Should fix | `Stage1-WP1b-fixes3.md:93` | People "All" tab ignored Role and Owner filters for sample enquiry rows | Closed (verified; `dc9edfb`) |
| `R736` | Should fix | `Stage1-WP1b-fixes3.md:99` | Default `/enquiries` ordering stopped interleaving standard enquiries with quotes | Closed (verified; `dc9edfb`) |
| `R737` | Should fix | `Stage1-WP1b-fixes3.md:105` | Tasks overdue check used server clock instead of tenant timezone | Closed (verified; `dc9edfb`) |
| `R738` | Should fix | `Stage1-WP1b-fixes3.md:111` | Help article pointed firm admins to a repository file path | Closed (verified; `9f7fc6d`) |
| `R739` | Should fix | `Stage1-WP1b-fixes3.md:116` | Strengthen weak `S1-02b` test assertions and Round 3 suggestions | Closed (verified; `a686910`) |
| `R740` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:32` | Opening-gate conflict rule used non-existent statuses instead of `'Cleared'`/`'Referred'`/`'Declined'` | Closed (verified; `32ec2c2`, `8e6122a`, `ca519a7`, `f2ee5c6`) |
| `R741` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:42` | Define "opening" strictly as first transition out of `prospective`/draft (`matterHasOpened === false`) | Closed (verified; `8e6122a`, `f2ee5c6`, `15c49a9`) |
| `R742` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:52` | Enumerate all 8 matter creation/opening paths for transactional gate enforcement | Closed (verified; `8e6122a`, `f2ee5c6`) |
| `R743` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:62` | Migration `0025` `systemKey` backfill targeted a non-existent column (`jsonb_set` fix) | Closed (verified; `32ec2c2`, `8e6122a`, `0485f6c`, `6ec2c5c`) |
| `R744` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:75` | Migration `0026` unique matter-number index collided on duplicate seed number and caller-supplied numbers | Carried forward → `B29` |
| `R745` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:88` | Rename numbering scope `'client'` to `'client_ref_prefix'` and test edge-case parity | Closed (verified; `8e6122a`, `b7a170d`) |
| `R746` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:97` | `S1-04` evidence design misdescribed S1-03 `IntakeEvidenceArtifactRef` / upload contract | Closed (verified; `8e6122a`, `e3c0d48`) |
| `R747` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:103` | Employee-client CDD must hide the entire CDD record, not only attached evidence (hardened further in `R770`/`R785`/`R792`/`R812`) | Closed (verified; `8e6122a`, `e3c0d48`, `f2ee5c6`) |
| `R748` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:113` | Tighten CDD permissions (`cdd:view`, `cdd:record`) across services and actions | Closed (verified; `8e6122a`, `e3c0d48`) |
| `R749` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:123` | Define how client CDD risk tier is derived firm-wide and preserved across upgrades | Closed (verified; `32ec2c2`, `8e6122a`, `e3c0d48`, `de00217`) |
| `R750` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:135` | Clarify read-only legacy matter-level CDD fields alongside client CDD (later redacted in `R812` / `B33`) | Closed (verified; `8e6122a`, `ca519a7`, `e3c0d48`, `de00217`) |
| `R751` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:140` | Define `openProspectiveMatterAction` retry path for gate-blocked matters | Closed (verified; `8e6122a`, `f2ee5c6`, `78fad11`, `f5259cb`, `7ea63e6`; Real fixes in `f2ee5c6`, `78fad11`, `f5259cb` (Part 10 cited tangential `7ea63e6`)) |
| `R752` | Planning (Fix before building) | `Stage1-WP2-plan-fixes.md:150` | Automatically set stale `high_risk_opening` approvals to `'withdrawn'` when risk lowers or matter closes | Closed (verified; `32ec2c2`, `8e6122a`, `f2ee5c6`) |
| `R753` | Planning (Tidy) | `Stage1-WP2-plan-fixes.md:162` | Close engagement-signed gate self-certification ahead of `S1-06` via server-stamped action | Closed (verified; `8e6122a`, `f2ee5c6`, `a4eb701`; Real fixes in `f2ee5c6`, `78fad11`, `f5259cb` (Part 10 cited tangential `a4eb701`)) |
| `R754` | Planning (Tidy) | `Stage1-WP2-plan-fixes.md:170` | Repoint `intake_check_records` and `evidence_artifacts` during party merge in `executeMergeInTransaction` | Closed (verified; `8e6122a`, `0485f6c`, `e3c0d48`) |
| `R755` | Planning (Tidy) | `Stage1-WP2-plan-fixes.md:174` | Consolidate register SQL visibility predicate convergence into `S1-04` (`REGISTER_RECORD_VISIBLE_SQL_PREDICATE`) | Closed (verified; `8e6122a`, `1b58e4c`) |
| `R756` | Planning (Tidy) | `Stage1-WP2-plan-fixes.md:178` | Clarify error codes and `'admin'` bypass prohibition on HRO / registers | Closed (verified; `32ec2c2`, `8e6122a`, `53dc277`, `f2ee5c6`) |
| `R757` | Planning (Tidy) | `Stage1-WP2-plan-fixes.md:182` | Align Home `sign_off` / write-off approvals without widening who can approve write-offs | Closed (verified; `8e6122a`, `ca519a7`, `f2ee5c6`, `15c49a9`) |
| `R758` | Planning (Tidy) | `Stage1-WP2-plan-fixes.md:186` | State explicit non-deletion of CDD evidence on enquiry anonymisation; log 5-year CDD disposal job | Carried forward → `B27` |
| `R759` | Planning (Tidy) | `Stage1-WP2-plan-fixes.md:190` | Set unambiguous post-`S1-05` backlog Row `4` status to `Partly built` | Closed (verified; `8e6122a`, `15c49a9`) |
| `R760` | Planning (Tidy) | `Stage1-WP2-plan-fixes.md:194` | Honest WP2 re-estimate and three reversible trim levers (`1`–`3`) | Carried forward → `B28`, `B30`, `B31` |
| `R761` | Blocking | `Stage1-WP2-fixes.md:44` | Opening and cost sign-off bypassed unconditional conflict gate / `DRAFT` check (conflict override policy in `R794`) | Closed (verified; `ca6cfed`, `15c0eb0`) |
| `R762` | Blocking | `Stage1-WP2-fixes.md:62` | Conflict approval and cost sign-off checked opening gate against stale matter row | Closed (verified; `ca6cfed`) |
| `R763` | Blocking | `Stage1-WP2-fixes.md:74` | Opening-gate CDD check verified only primary client with wrong High-risk tier rule | Closed (verified; `ca6cfed`, `15c0eb0`) |
| `R764` | Blocking | `Stage1-WP2-fixes.md:86` | High-risk opening register could be created manually to bypass self-approval exclusion (`systemCreatedOnly`) | Closed (verified; `ca6cfed`, `f5259cb`, `d0829ef`) |
| `R765` | Blocking | `Stage1-WP2-fixes.md:101` | Generic register actions bypassed CDD workflow rules | Closed (verified; `e025a88`, `c4a79b3`) |
| `R766` | Blocking | `Stage1-WP2-fixes.md:114` | Linked CDD evidence leaked metadata across subjects (see `R801`) | Closed (verified; `e025a88`, `c4a79b3`) |
| `R767` | Blocking | `Stage1-WP2-fixes.md:123` | WP2 Help text violated plain-English Rule 6 and misstated CDD access (see `R802`) | Closed (verified; `c4a79b3`, `f5259cb`) |
| `R768` | Should fix | `Stage1-WP2-fixes.md:143` | Work-type opening-gate flags had boolean defaults blocking per-setting inheritance | Closed (verified; `ca6cfed`) |
| `R769` | Should fix | `Stage1-WP2-fixes.md:152` | Matter-numbering config skipped cross-field scope and pattern validation | Closed (verified; `ca6cfed`) |
| `R770` | Should fix | `Stage1-WP2-fixes.md:162` | Employee-client CDD refusals distinguished missing vs hidden records (`R747`, see `R800`) | Closed (verified; `e025a88`, `546b1ab`) |
| `R771` | Should fix | `Stage1-WP2-fixes.md:170` | SQL and TypeScript disagreed on matter participant columns | Closed (verified; `e025a88`) |
| `R772` | Should fix | `Stage1-WP2-fixes.md:177` | CDD checklist writes lacked `FOR UPDATE` / in-progress status guard | Closed (verified; `e025a88`) |
| `R773` | Should fix | `Stage1-WP2-fixes.md:187` | High-risk client CDD could be completed against Standard requirements | Closed (verified; `e025a88`) |
| `R774` | Should fix | `Stage1-WP2-fixes.md:193` | CDD completion and opening-gate audit entries ran outside the database transaction | Closed (verified; `e025a88`, `ca6cfed`) |
| `R775` | Should fix | `Stage1-WP2-fixes.md:198` | Evidence upload hardening (`Content-Length` integer and size cap validation; cloud malware backlog `B32`) | Closed (verified; `e025a88`, `19a1d3a` (`B32`); Part 10 cited `B32`, which does not name `R775`) |
| `R776` | Should fix | `Stage1-WP2-fixes.md:205` | Home CDD queue omitted due re-checks due to missing SQL `statuses`/`dueAtOrBefore` filter | Closed (verified; `e025a88`, `c4a79b3`) |
| `R777` | Should fix | `Stage1-WP2-fixes.md:212` | Rule 9 two-tenant and tampered-ID test gaps in `S1-04` and `S1-05` | Closed (verified; `e025a88`, `ca6cfed`) |
| `R778` | Should fix | `Stage1-WP2-fixes.md:229` | Opening-gate override could be revoked after a matter had already left pending/prospective | Closed (verified; `ca6cfed`) |
| `R779` | Should fix | `Stage1-WP2-fixes.md:237` | New `S1-05` status lookups fell back to display labels instead of `systemKey` | Closed (verified; `ca6cfed`) |
| `R780` | Should fix | `Stage1-WP2-fixes.md:242` | `docs/rbac-reference.md` lacked `cdd:view`, `cdd:record` and `matter:opening_gate:override` | Closed (verified; `c4a79b3`, `f5259cb`) |
| `R781` | Should fix | `Stage1-WP2-fixes.md:247` | High-risk opening distinct-approver boundary did not reset across withdrawal/re-submission cycles | Closed (verified; `ca6cfed`) |
| `R782` | Should fix | `Stage1-WP2-fixes.md:252` | Extension host queries were not restricted from reading `cdd` and `high_risk_opening` registers | Closed (verified; `e025a88`, `ca6cfed`) |
| `R783` | Should fix | `Stage1-WP2-fixes.md:258` | `tenant-config.schema.json` `cdd` object requirements disagreed with Zod schema | Closed (verified; `e025a88`) |
| `R784` | Should fix | `Stage1-WP2-fixes.md:264` | High-risk opening approval buttons lacked role gating and top-level server error surfacing | Closed (verified; `ca6cfed`, `f5259cb`) |
| `R785` | Should fix | `Stage1-WP2-fixes.md:272` | Opening gate exposed employee-client CDD satisfied status to viewers without access (see `R796`) | Closed (verified; `ca6cfed`) |
| `R786` | Should fix | `Stage1-WP2-fixes.md:278` | Playwright `S1-04` and `S1-05` role journeys failed or selected excluded actors | Closed (verified; `c4a79b3`, `f5259cb`, `d0829ef`) |
| `R787` | Should fix | `Stage1-WP2-fixes.md:285` | New opening-gate override, revoke and CDD forms lacked explicit `htmlFor`/`id` bindings | Closed (verified; `c4a79b3`, `f5259cb`) |
| `R788` | Should fix | `Stage1-WP2-fixes.md:291` | Migration `0025` rollback drops evidence links (`Option B` documented, later `ADR 0039` exception `R809`) | Carried forward → `stage-1-plan.md` §9 (accepted rule 8 exception, `0025` rollback, ADR 0039 §8) |
| `R789` | Should fix | `Stage1-WP2-fixes.md:296` | Matter profile loader sent the whole `high_risk_opening` `RegisterRecord` to the browser | Closed (verified; `ca6cfed`, `f5259cb`) |
| `R790` | Should fix | `Stage1-WP2-fixes.md:303` | Code identifiers and developer wording leaked into WP2 UI banners/badges (see `R797`) | Closed (verified; `c4a79b3`, `f5259cb`) |
| `R791` | Blocking | `Stage1-WP2-fixes2.md:59` | High-risk opening system-created marker could be forged via generic field updates | Closed (verified; `15c0eb0`) |
| `R792` | Blocking | `Stage1-WP2-fixes2.md:80` | Opening gate leaked unmasked employee-client names (`R747`/`R763` regression) | Closed (verified; `15c0eb0`) |
| `R793` | Should fix | `Stage1-WP2-fixes2.md:101` | Lead fee earner or responsible partner could perform Stage 2 Risk & Compliance HRO approval | Closed (verified; `15c0eb0`) |
| `R794` | Should fix | `Stage1-WP2-fixes2.md:108` | Missing per-work-type `allowConflictOverride` policy and strict `"Cleared"` conflict gate | Closed (verified; `15c0eb0`, `756bef2`) |
| `R795` | Should fix | `Stage1-WP2-fixes2.md:120` | `Open matter` checked pre-lock matter state against a stale read | Closed (verified; `15c0eb0`) |
| `R796` | Should fix | `Stage1-WP2-fixes2.md:129` | Masked CDD row in opening gate still displayed Met/Blocked instead of neutral pill (`R785` follow-up) | Closed (verified; `15c0eb0`) |
| `R797` | Should fix | `Stage1-WP2-fixes2.md:138` | Server HRO approver lookups fell back to raw person IDs (`R790` follow-up) | Closed (verified; `15c0eb0`) |
| `R798` | Should fix | `Stage1-WP2-fixes2.md:143` | WorkTypes admin UI lacked individual "Use inherited" toggle per opening-gate setting (`R768` follow-up) | Closed (verified; `15c0eb0`) |
| `R799` | Should fix | `Stage1-WP2-fixes2.md:149` | UI CDD card computed client risk tier from caller-visible matters instead of firm-wide server tier | Closed (verified; `546b1ab`) |
| `R800` | Should fix | `Stage1-WP2-fixes2.md:164` | Callers without `cdd:record` could distinguish CDD register IDs (`R770` follow-up) | Closed (verified; `546b1ab`) |
| `R801` | Should fix | `Stage1-WP2-fixes2.md:174` | Checklist items leaked stored evidence filenames from other subjects (`R766` follow-up) | Closed (verified; `546b1ab`) |
| `R802` | Should fix | `Stage1-WP2-fixes2.md:182` | CDD Help article inaccurately described item actions and demo reset behaviour | Closed (verified; `546b1ab`) |
| `R803` | Should fix | `Stage1-WP2-fixes2.md:192` | Loose `S1-04` and `S1-05` test assertions failed to prove Rule 9 isolation | Closed (verified; `546b1ab`, `15c0eb0`) |
| `R804` | Should fix | `Stage1-WP2-followups-prompt.md:37` | System-driven High-risk opening withdrawal used acting user's permissions (`SYSTEM_HRO_WITHDRAWAL_PERMISSIONS`) | Closed (verified; `b2c5835`) |
| `R805` | Should fix | `Stage1-WP2-followups-prompt.md:54` | Evidence upload error messages exposed technical MIME/byte/scan wording | Closed (verified; `62d8c6b`) |
| `R806` | Should fix | `Stage1-WP2-followups-prompt.md:74` | CDD Help presented configurable defaults as fixed and overstated pre-storage file check | Closed (verified; `ad95fca`) |
| `R807` | Should fix | `Stage1-WP2-followups-prompt.md:92` | Uploaded evidence blob remained in storage if post-scan or DB insert failed | Closed (verified; `db6aa1b`, `6ab3826`, `ce7e79d`) |
| `R808` | Should fix | `Stage1-WP2-followups-prompt.md:110` | Evidence API routes returned HTTP `400`/`403` on internal server faults instead of `500` + telemetry | Closed (verified; `1c6c5ca`) |
| `R809` | Suggestion | `Stage1-WP2-followups-prompt.md:130` | Record migration `0025` rollback (`R788` Option B) as accepted Rule 8 exception in ADR `0039` | Closed (verified; `3dadd49`) |
| `R810` | Should fix | `Stage1-WP2-followups-prompt.md:145` | Matters opened via new opening gate entered `cmi_incomplete` rather than `active` ("Open") | Closed (verified; `5cb90f1`, `4912fc6`) |
| `R811` | Should fix | `Stage1-WP2-followups-review.md:23` | ADR `0040` and `S1-05` slice plan not yet updated for `R810` `active` opening destination; logged `B33` | Closed (merged, no separate re-check on file; `33b1abe` (`B33`)) |
| `R812` | Blocking | `Stage1-WP2-followups-fixes.md:32` | Redact legacy matter-level CDD fields at shared browser boundary (`withPageShell` / `guardedAction`) | Closed (verified; `64dd030`, `f7847a6` (`B33` closed)) |
| `R813` | Should fix | `Stage1-WP2-followups-fixes.md:60` | `resolveOpeningGateCddOutcome` returned `"Verified"` on inconsistent unsatisfied CDD state | Closed (verified; `47c116f`) |
| `R814` | Should fix | `Stage1-WP2-followups-fixes.md:68` | Hard-coded `matter_status.*` seed ID fallback in core `matterRepository` | Closed (verified; `b0db517`) |
| `R815` | Should fix | `Stage1-WP2-followups-fixes.md:80` | Missing explanatory comment on fixed `SYSTEM_HRO_WITHDRAWAL_PERMISSIONS` set scope | Closed (verified; `7ea8f85`) |
| `R816` | Should fix | `Stage1-WP2-followups-fixes-review.md:26` | Legacy Active + CDD Pending status pill broke for Finance after `R812` redaction (carried into WP3 `S1-12`) | Closed (verified; `111c9a7`) |
| `R817` | Blocking | `Stage1-WP3-plan-review.md:16` | Evidence downloads must authorise against stored artifact `purpose`, not request param (`S1-06`) | Closed (verified; `9f6d32b`, `e65d9c6`, `16fbf2c`) |
| `R818` | Should fix | `Stage1-WP3-plan-review.md:24` | Chase email idempotency keys collided on re-sent engagement letters/quotes | Closed (verified; `9f6d32b`, `e65d9c6`, `16fbf2c`) |
| `R819` | Should fix | `Stage1-WP3-plan-review.md:31` | Proposed `R816` fix reintroduced a hard-coded seed status ID (`S1-12` §3.1) | Closed (verified; `e65d9c6`, `111c9a7`) |
| `R820` | Should fix | `Stage1-WP3-plan-review.md:37` | Migration `0027` PMS pence conversion validation needed independent checks | Closed (verified; `9f6d32b`, `e65d9c6`, `a67904f`) |
| `R821` | Should fix | `Stage1-WP3-plan-review.md:45` | Rolling back only app code leaves `0027` pence columns stale (runbook rule) | Closed (verified; `9f6d32b`, `e65d9c6`, `e621013`) |
| `R822` | Should fix | `Stage1-WP3-plan-review.md:52` | Reconcile ADR `0043` & `S1-08` rule for when funds on account satisfy the opening gate | Closed (verified; `9f6d32b`, `e65d9c6`, `7ea63e6`) |
| `R823` | Should fix | `Stage1-WP3-plan-review.md:60` | Admin outbox viewer must respect restricted matters and audit views/downloads | Closed (verified; `9f6d32b`, `e65d9c6`, `16fbf2c`) |
| `R824` | Should fix | `Stage1-WP3-plan-review.md:68` | Client account bank details edits (`saveMoneyOnAccountConfig`) must require MFA and audit changes | Closed (verified; `9f6d32b`, `e65d9c6`, `7ea63e6`, `7732a90`) |
| `R825` | Should fix | `Stage1-WP3-plan-review.md:75` | WP3 ADRs, slice plans and `feature-list.md` (`B34`–`B36`) document tidy-ups | Closed (verified; `9f6d32b`, `e65d9c6`, `be86b8b` (`B34`–`B36`)) |
| `R826` | Should fix | `Stage1-WP3-plan-revisions-review.md:24` | Outbox viewer must exclude rows with no linked matter/quote/enquiry and return opaque `404` | Closed (verified; `16fbf2c`, `1a46304`, `7fb9eb8`; Code is at `outboxRepository.ts:360` (Part 10 cited `7fb9eb8`)) |
| `R827` | Blocking | `Stage1-WP3-partA-review.md:51` | Core API version exact assertions broke after minor version bump (`2.2.0`) | Closed (verified; `26a680e`) |
| `R828` | Should fix | `Stage1-WP3-partA-review.md:57` | Guarded migrate-down CLI mode, runbook order and Bicep/ADR `0041` alignment for `0027` rollback | Closed (verified; `48b1a16`) |
| `R829` | Should fix | `Stage1-WP3-partA-review.md:65` | Missing `*Pence` / `*_pence` fields on PMS types and `Matter.retainerMoniesOnAccountPence` (`ADR 0041`) | Closed (verified; `53056b0`) |
| `R830` | Should fix | `Stage1-WP3-partA-review.md:72` | Missing server validation on `retainerMoniesOnAccountPence` in `saveMatterRecord` | Closed (verified; `5c22537`) |
| `R831` | Should fix | `Stage1-WP3-partA-review.md:75` | Corrupt workbook money strings silently became `£0` in `parseMoneyPence` | Closed (verified; `34d8808`) |
| `R832` | Should fix | `Stage1-WP3-partA-review.md:78` | Rule 9 tampered-ID & forged-claim test gaps on `S1-12` pence/retainer reads | Closed (verified; `90e6419`) |
| `R833` | Should fix | `Stage1-WP3-partA-review.md:84` | One failing chase blocked subsequent chases in the tenant's batch run (see `R847`) | Closed (verified; `abc39f0`, `bb36d5d`) |
| `R834` | Should fix | `Stage1-WP3-partA-review.md:87` | `sendNonEngagementLetterRecord` skipped closed-status & close-reason checks on server | Closed (verified; `ff32ced`) |
| `R835` | Should fix | `Stage1-WP3-partA-review.md:92` | Dispatch retries lacked pre-TX & locked in-TX idempotency beyond outbox (`see R848`) | Closed (verified; `45e89bb`, `adb893c`) |
| `R836` | Should fix | `Stage1-WP3-partA-review.md:98` | `stopCommunicationChaseAction` let callers supply arbitrary stop reasons | Closed (verified; `c7150b5`) |
| `R837` | Should fix | `Stage1-WP3-partA-review.md:103` | Chase escalation vanished silently if all partner/earner candidates were ineligible | Closed (verified; `abc39f0`) |
| `R838` | Should fix | `Stage1-WP3-partA-review.md:106` | Closing/archiving/signing/deleting a matter did not stop active chases in the same TX | Closed (verified; `df6765f`) |
| `R839` | Should fix | `Stage1-WP3-partA-review.md:110` | `engagement-letters.ts` Help article misstated default chasing toggle state | Closed (verified; `a4eb701`) |
| `R840` | Should fix | `Stage1-WP3-partA-review.md:112` | Missing Rule 9 forged-tenant-claim and restricted engagement download tests in `S1-06` | Closed (verified; `92d13b5`) |
| `R841` | Should fix | `Stage1-WP3-partA-review.md:115` | Chase steps did not emit zero-PII per-step `communication_chase` audit entries | Closed (verified; `abc39f0`) |
| `R842` | Should fix | `Stage1-WP3-partA-review.md:116` | Generic chasing engine was only partly decoupled into runner + adapter contract | Closed (verified; `40e7a10`) |
| `R843` | Should fix | `Stage1-WP3-partA-review.md:124` | `moa_receipt` evidence purpose was live in `S1-06` ahead of `S1-08` permissions | Closed (verified; `5692eea` (enabled in `S1-08` via `07856d9`)) |
| `R844` | Should fix | `Stage1-WP3-partA-review.md:127` | Bad or cross-tenant evidence download tokens produced distinguishable refusal errors | Closed (verified; `5692eea`) |
| `R845` | Should fix | `Stage1-WP3-partA-review.md:129` | `docs/rbac-reference.md` and `feature-list.md` Row `4` out of date after `S1-06` | Closed (verified; `a4eb701`) |
| `R846` | Suggestion | `Stage1-WP3-partA-review.md:135` | Outbox cleanup, exact Postgres error allow-list, shared status rank, chasing config helper & typo | Closed (verified; `7fb9eb8`) |
| `R847` | Should fix | `Stage1-WP3-partA-fixes-review.md:43` | Third-strike failure escalation lacked its own savepoint and could still block chasing | Closed (verified; `bb36d5d`) |
| `R848` | Should fix | `Stage1-WP3-partA-fixes-review.md:46` | Client screens did not generate/send idempotency keys or double-click guard (`R835`) | Closed (verified; `adb893c`) |
| `R849` | Should fix | `Stage1-WP3-partA-fixes-review.md:49` | Lost idempotency race or early return left orphan uploaded PDF blob behind | Closed (verified; `adb893c`) |
| `R850` | Should fix | `Stage1-WP3-partA-fixes-review.md:51` | `needs_owner` banner copy and missing retry action for `needs_owner`/`failed` chases | Closed (verified; `ca38c00`, `22bddc4`) |
| `R851` | Should fix | `Stage1-WP3-partA-fixes-review.md:54` | Signed-engagement status stop stopped every chase on the matter instead of `engagement_letter` | Closed (verified; `11b9694`) |
| `R852` | Should fix | `Stage1-WP3-partA-fixes-review.md:57` | Failing chase retried on every 2-hour drain instead of next local day | Closed (verified; `bb36d5d`) |
| `R853` | Should fix | `Stage1-WP3-partA-fixes-review.md:60` | `demo-deployment.md` rollback runbook omitted newest-first `0028`->`0027` undo order | Closed (verified; `22bddc4`) |
| `R854` | Suggestion | `Stage1-WP3-partA-fixes-review.md:66` | Delete-matter stop audits and real `previous_status` recording in `communicationChaseServices` | Closed (verified; `11b9694`) |
| `R855` | Blocking | `Stage1-WP3-partB-review.md:63` | Quote save-and-send & revise skipped terminal-status and `convertedMatterId` guards (see `R877`) | Closed (verified; `cbc8ed2`, `2a4f441`) |
| `R856` | Blocking | `Stage1-WP3-partB-review.md:71` | Quote chase escalation could target users without quote visibility/permission | Closed (verified; `cbc8ed2`) |
| `R857` | Should fix | `Stage1-WP3-partB-review.md:96` | Rule 9 cross-tenant, tampered-ID & forged-claim test gaps in `S1-08` `money-on-account-s108.test.ts` | Closed (verified; `007c233`) |
| `R858` | Should fix | `Stage1-WP3-partB-review.md:78` | `sendQuoteEmailRecord` rendered PDF from pre-lock read that could diverge from stored quote | Closed (verified; `cbc8ed2`) |
| `R859` | Should fix | `Stage1-WP3-partB-review.md:79` | Some quote `Expired` transitions and offline saves failed to stop active chases in-TX | Closed (verified; `cbc8ed2`) |
| `R860` | Should fix | `Stage1-WP3-partB-review.md:82` | `upsertQuoteInTx` let stale `paymentOnAccountGbp` overwrite `paymentOnAccountPence` | Closed (verified; `cbc8ed2`) |
| `R861` | Should fix | `Stage1-WP3-partB-review.md:83` | `recordQuoteOutcomeRecord` lacked row locking and consistent `tenantCtx` forwarding | Closed (verified; `cbc8ed2`) |
| `R862` | Should fix | `Stage1-WP3-partB-review.md:87` | `validateAndNormalizeQuotePoa` exponent validation and dead `markQuoteSent*` cleanup | Closed (verified; `cbc8ed2`) |
| `R863` | Should fix | `Stage1-WP3-partB-review.md:90` | `S1-07` Help technical wording (`quotes-and-pricing`) and UI minor-unit POA formatting | Closed (verified; `cbc8ed2`) |
| `R864` | Should fix | `Stage1-WP3-partB-review.md:104` | Full firm bank details reached browser props for users without MoA access (see `R878`) | Closed (verified; `007c233`, `eeaced8`) |
| `R865` | Should fix | `Stage1-WP3-partB-review.md:107` | `matter:edit` fallback allowed Risk & Compliance to stop/retry MoA chases | Closed (verified; `007c233`) |
| `R866` | Should fix | `Stage1-WP3-partB-review.md:110` | MoA payment reference truncation could collide and retries skipped sequence numbers | Closed (verified; `007c233`) |
| `R867` | Should fix | `Stage1-WP3-partB-review.md:114` | MoA config save skipped schema validation (messages refined in `R881`) | Closed (verified; `007c233`, `eeaced8`) |
| `R868` | Should fix | `Stage1-WP3-partB-review.md:115` | Evidence download refusal on wrong purpose wasn't uniform `NOT_FOUND` | Closed (verified; `007c233`) |
| `R869` | Should fix | `Stage1-WP3-partB-review.md:116` | `S1-08` Test 7 claimed staff-matter restriction without setting `isStaffMatter` | Closed (verified; `007c233`) |
| `R870` | Should fix | `Stage1-WP3-partB-review.md:117` | Opening-gate funds and race tests had conditional assertions (tightened in `R881`) | Closed (verified; `007c233`, `eeaced8`) |
| `R871` | Should fix | `Stage1-WP3-partB-review.md:126` | Cancelled initial MoA request permanently locked agreed opening-gate funds amount (`R879`) | Closed (verified; `007c233`, `eeaced8`) |
| `R872` | Should fix | `Stage1-WP3-partB-review.md:129` | Deleting a matter with MoA receipts failed with raw FK error (`RESTRICT` + guard) | Closed (verified; `007c233`) |
| `R873` | Should fix | `Stage1-WP3-partB-review.md:130` | Five-character minimum reversal reason was enforced in UI only, not server/SQL | Closed (verified; `007c233`) |
| `R874` | Should fix | `Stage1-WP3-partB-review.md:131` | Duplicate MoA receipt recording lacked `(tenant, request, key)` idempotency (`R880`) | Closed (verified; `007c233`, `eeaced8`) |
| `R875` | Should fix | `Stage1-WP3-partB-review.md:134` | Code identifiers and backticks in `quotes-and-pricing` and `finance-data-and-permissions` Help | Closed (verified; `021a13d`, `007c233`) |
| `R876` | Suggestion | `Stage1-WP3-partB-review.md:138` | Remove dead MoA idempotency branches and minor `S1-08` tidy-ups | Closed (verified; `007c233`) |
| `R877` | Should fix | `Stage1-WP3-partB-fixes-review.md:28` | `R855` over-blocked revising Declined and Expired quotes | Closed (verified; `2a4f441`) |
| `R878` | Should fix | `Stage1-WP3-partB-fixes-review.md:38` | MoA server action responses still returned unmasked bank details (`R864` follow-up) | Closed (verified; `eeaced8`) |
| `R879` | Should fix | `Stage1-WP3-partB-fixes-review.md:42` | `docs/release-notes.md` still described removed requested-amount fallback (`R871`) | Closed (verified; `eeaced8`) |
| `R880` | Should fix | `Stage1-WP3-partB-fixes-review.md:43` | Thin receipt idempotency tests & transaction-scoped proof reference deletion (`R874`) | Closed (verified; `eeaced8`) |
| `R881` | Suggestion | `Stage1-WP3-partB-fixes-review.md:51` | MoA config plain field labels (`R867`), unconditional block code (`R870`) & tidy-ups | Closed (verified; `eeaced8`) |
| `R882` | Should fix | `Stage1-WP3-merge-recovery4-prompt.md:72` | Add explicit Rule 9 test for restricted staff-matter MoA download refusal (`404` vs `200`) | Closed (merged, no separate re-check on file; `d9e171c`) |
| `R883` | Should fix | `Stage1-WP3-merge-recovery4-prompt.md:72` | Add explicit test for non-MoA stored purpose download refusal (`404`) and rollback note | Closed (merged, no separate re-check on file; `d9e171c`) |
| `R884` | Blocking | `Stage1-WP4-plan-review.md:30` | Make `ViewerBarrierContext` required in all visibility helpers so callers cannot omit barriers | Closed (verified; `ee1b0da`, `fd8b8c9` (`R901`, `R912`)) |
| `R885` | Blocking | `Stage1-WP4-plan-review.md:47` | Make barrier tables sole source of truth instead of dual-reading/writing legacy columns | Closed (verified; `ee1b0da`, `ef28d08`, `e490825`) |
| `R886` | Blocking | `Stage1-WP4-plan-review.md:64` | Complete the information-barrier surface checklist (`#24`–`#35`) including outbound surfaces | Closed (verified; `ee1b0da`, `fd8b8c9`, `72871ce`, `e715d27`) |
| `R887` | Should fix | `Stage1-WP4-plan-review.md:95` | Do not record invented approver/timestamp during migration `0031` backfill (`NULL`able) | Closed (verified; `ee1b0da`, `1bb2701`) |
| `R888` | Should fix | `Stage1-WP4-plan-review.md:103` | Unify migration `0031` handling of legacy empty allow-lists (`Rule A`) | Closed (verified; `ee1b0da`, `1bb2701`) |
| `R889` | Should fix | `Stage1-WP4-plan-review.md:114` | Replace whole-tenant barrier snapshot load with target/viewer-scoped hydration | Closed (verified; `ee1b0da`, `1bb2701`) |
| `R890` | Should fix | `Stage1-WP4-plan-review.md:119` | Extend SQL-vs-TypeScript parity testing across matters, enquiries, quotes, tasks & docs | Closed (verified; `ee1b0da`, `e715d27`, `996cc90`) |
| `R891` | Should fix | `Stage1-WP4-plan-review.md:123` | Fix `searchRepository` ORed-participant bug leaking restricted key dates / matters | Closed (verified; `ee1b0da`, `ef28d08`) |
| `R892` | Should fix | `Stage1-WP4-plan-review.md:131` | Remove drafting notes and open parentheses from ADR `0044` specification | Closed (verified; `ee1b0da`) |
| `R893` | Should fix | `Stage1-WP4-plan-review.md:135` | Remove ineffective WP4 trim levers and re-estimate `S1-09a` / `S1-09b` honestly | Closed (verified; `ee1b0da`, `8f4538a`) |
| `R894` | Should fix | `Stage1-WP4-plan-review.md:146` | Enforce unified recipient barrier checks across every `JOB_PERMISSIONS` job and outbox drain | Closed (verified; `ee1b0da`, `ef28d08`, `fd8b8c9`, `f52dac5`) |
| `R895` | Suggestion | `Stage1-WP4-plan-review.md:154` | Cite ADR `0019` (not `0029`) for SharePoint permissions and fix Row `33` ADR references | Closed (verified; `ee1b0da`, `8f4538a`, `1bb2701`, `7be81af`) |
| `R896` | Suggestion | `Stage1-WP4-plan-review.md:157` | Cover generated docs without hiding parent matter; state SharePoint upload limit in Help/`33` | Closed (verified; `3b0c08c`, `ab36792`, `f52dac5`) |
| `R897` | Suggestion | `Stage1-WP4-plan-review.md:161` | Client barrier cascade preview count and eligible matter-team pre-fill on create UI | Closed (verified; `3b0c08c`, `ab36792`, `18bcac6`) |
| `R898` | Should fix | `Stage1-WP4-plan-revisions-review.md:61` | Clear migrated legacy allow-list when lifting the last barrier (order fixed in `R907`) | Closed (verified; `c56e17a`, `63d224d`) |
| `R899` | Should fix | `Stage1-WP4-plan-revisions-review.md:75` | Align single named-participant definition across TypeScript, SQL and migration `0031` | Closed (verified; `c56e17a`, `1bb2701`, `ef28d08`) |
| `R900` | Blocking | `Stage1-WP4-plan-revisions-review.md:40` | Never hide records from conflict/duplicate checks under barriers (redact + require MFA/`barrier:manage`) | Closed (verified; finished by `R974`, PR #94 `e2794dd`) |
| `R901` | Should fix | `Stage1-WP4-plan-revisions-review.md:88` | Order `S1-09a` commits so each commit passes `tsc` when `ViewerBarrierContext` becomes required | Closed (verified; `c56e17a`, `1bb2701`, `fd8b8c9`) |
| `R902` | Suggestion | `Stage1-WP4-plan-revisions-review.md:98` | Map `'dropped_barrier'` outbox status to `'dropped_allowlist'` on `0031` rollback | Closed (verified; `c56e17a`, `1bb2701`) |
| `R903` | Suggestion | `Stage1-WP4-plan-revisions-review.md:100` | Administration PMS Links page displays masked count for records linked to barriered matters (`#37`) | Closed (merged, no separate re-check on file; `c56e17a`, `fd8b8c9`, `72871ce`) |
| `R904` | Should fix | `Stage1-WP4-s1-14-build-review.md:33` | MoA form hook moved during `S1-14` split reset draft inputs across matter tab switches | Closed (verified; `63efef9`) |
| `R905` | Blocking | `Stage1-WP4-s1-09a-build-review.md:45` | Conflict-decision barrier creation/updates bypassed `barrier:manage` and MFA | Closed (verified; `3a68945`) |
| `R906` | Should fix | `Stage1-WP4-s1-09a-build-review.md:73` | Migration `0031` checksum depended on live TypeScript query-builder functions | Closed (verified; `e4ea796`) |
| `R907` | Should fix | `Stage1-WP4-s1-09a-build-review.md:78` | `R898` legacy allow-list cleanup depended on lift order and read the wrong column | Closed (verified; `63d224d`) |
| `R908` | Should fix | `Stage1-WP4-s1-09a-build-review.md:88` | Callers could spoof barrier `sourceKind` and source IDs on creation | Closed (verified; `efcdc14`) |
| `R909` | Should fix | `Stage1-WP4-s1-09a-build-review.md:96` | Internal outbox drains sent with unknown recipient and Teams checked only one matter | Closed (verified; `e4ea796`, `35697ad`) |
| `R910` | Should fix | `Stage1-WP4-s1-09a-build-review.md:116` | Migration `0031` actor/empty-barrier hygiene and employee-only barrier principals + Help update | Closed (verified; `e4ea796`, `d176ea7`) |
| `R911` | Should fix | `Stage1-WP4-s1-09a-build-review.md:131` | Ordinary matter saves overwrote derived `has_ethical_wall` flag | Closed (verified; `1f75743`) |
| `R912` | Should fix | `Stage1-WP4-s1-09a-build-review.md:140` | `R884` guard could be bypassed by constructing a "no barriers" context directly | Closed (verified; `09ef373`) |
| `R913` | Should fix | `Stage1-WP4-s1-09a-build-review.md:148` | Telemetry write failure could abort migration `0031` or barrier-checked reads | Closed (verified; `39833b7`) |
| `R914` | Blocking | `Stage1-WP4-s1-09b-build-review.md:26` | Re-syncing conflict decisions deleted existing client and document targets/principals | Closed (verified; `f064ad4`) |
| `R915` | Blocking | `Stage1-WP4-s1-09b-build-review.md:49` | TypeScript visibility helper allowed client/document targets when barrier keys weren't passed | Closed (verified; `dbed48c`) |
| `R916` | Should fix | `Stage1-WP4-s1-09b-build-review.md:84` | Unknown staff email templates sent without barrier checks (`NotificationKind` exhaustiveness) | Closed (verified; `1d8b532`) |
| `R917` | Should fix | `Stage1-WP4-s1-09b-build-review.md:99` | Redacted conflict tokens could be reversed to recover hidden record IDs (see `R930`) | Closed (verified; `9c2b133`, `34b3717`) |
| `R918` | Should fix | `Stage1-WP4-s1-09b-build-review.md:110` | Conflict search expanded graph through barriered client private signals (see `R928`) | Closed (verified; `e49a85f`, `766ff4d`) |
| `R919` | Should fix | `Stage1-WP4-s1-09b-build-review.md:121` | Saving a matter could auto-link a party to a barriered person/organisation (see `R927`) | Closed (verified; `6ee27ab`, `9cf0eac`) |
| `R920` | Should fix | `Stage1-WP4-s1-09b-build-review.md:132` | `dismissDuplicateMatch` acted as an existence oracle for barriered party IDs | Closed (verified; `749a507`) |
| `R921` | Should fix | `Stage1-WP4-s1-09b-build-review.md:143` | Strengthen `S1-09b` two-tenant isolation, parity and E2E assertions (`R931`) | Closed (verified; `ce12aa5`, `883f8d9`) |
| `R922` | Should fix | `Stage1-WP4-s1-09b-build-review.md:159` | No AST guard restricting `includeRestricted: true` repository call sites (see `R932`) | Closed (verified; `8f775fc`, `247faab`) |
| `R923` | Should fix | `Stage1-WP4-s1-09b-build-review.md:164` | Former employees were only detected via HR rows when validating barrier person targets | Closed (verified; `2c0c75c`) |
| `R924` | Should fix | `Stage1-WP4-s1-09b-build-review.md:173` | Document snapshot and download issued per-enquiry queries over the whole tenant | Closed (verified; `53a99df`) |
| `R925` | Blocking | `Stage1-WP4-s1-09b-fix-review.md:47` | Saving a matter via hidden `ENQ-` ID promoted a barriered client into an unbarriered person | Closed (verified; `e3bbce1`) |
| `R926` | Blocking | `Stage1-WP4-s1-09b-fix-review.md:72` | TypeScript task visibility check ignored key dates linked to hidden enquiries | Closed (verified; `3c6819b`) |
| `R927` | Should fix | `Stage1-WP4-s1-09b-fix-review.md:93` | `R919` party-save refusal distinguished missing vs barriered parties (oracle) | Closed (verified; `9cf0eac`) |
| `R928` | Should fix | `Stage1-WP4-s1-09b-fix-review.md:109` | `R918` conflict graph test didn't execute production `runMatterConflictSearchRecord` | Closed (verified; `766ff4d`) |
| `R929` | Should fix | `Stage1-WP4-s1-09b-fix-review.md:117` | Finance name-matching over-hid linked PMS clients and Admin snapshot disagreed | Closed (verified; `b7e48a8`) |
| `R930` | Should fix | `Stage1-WP4-s1-09b-fix-review.md:134` | Legacy restricted conflict-hit collapse used "last wins" instead of most restrictive (see `R936`) | Closed (verified; `34b3717`, `27c474c`) |
| `R931` | Should fix | `Stage1-WP4-s1-09b-fix-review.md:144` | `R921` refusal tests lacked matching allowed-user positive control checks | Closed (verified; `883f8d9`) |
| `R932` | Should fix | `Stage1-WP4-s1-09b-fix-review.md:155` | `R922` `includeRestricted` AST guard missed computed forms and didn't pin exact caps | Closed (verified; `247faab`) |
| `R933` | Should fix | `Stage1-WP4-s1-09b-fix-review.md:175` | `S1-09b` Help articles, release notes and `feature-list.md` Row `33` accuracy updates | Closed (verified; `fa5f690`) |
| `R934` | Should fix | `Stage1-WP4-s1-09b-fix-review.md:186` | Task assignee barrier checks inspected only matters, missing client/doc/enquiry links | Closed (verified; `d2d2463`) |
| `R935` | Should fix | `Stage1-WP4-s1-09b-fix2-review.md:40` | Leaver handover and system task assignments didn't enforce client and document barriers | Superseded by `R937` (Decision 13 kept) |
| `R936` | Should fix | `Stage1-WP4-s1-09b-fix2-review.md:59` | Conflict-hit reconciliation looked up wrong reviewer ID / reviewer precedence (`R930`) | Closed (verified; `27c474c`) |
| `R937` | Should fix | `Stage1-WP4-s1-09b-fix3-review.md:36` | Reconcile leaver handover with ADR `0044` Decision `13` across matter, client and document barriers | Closed (verified; `8354c56`) |
| `R938` | Should fix | `Stage1-WP4-s1-09b-fix3-review.md:80` | System task barrier check for key dates ran outside the write transaction | Closed (verified; `a3d4688`) |
| `R939` | Should fix | `Stage1-WP4-s1-09b-fix3-review.md:93` | Per-task DB round trips in system task batch barrier assignment checks | Closed (verified; `3a8116a`) |
| `R940` | Should fix | `Stage1-WP4-s1-09b-fix3-review.md:105` | `informationBarrierServices.ts` growth exceeded line-ceiling boundary (extracted helper module) | Closed (verified; `b98cb5a`) |
| `R941` | Should fix | `Stage1-WP4-s1-09b-fix4-review.md:28` | Leaver barrier-review task idempotency key omitted leaver ID on later handovers | Closed (verified; `1065221`) |
| `R942` | Should fix | `Stage1-B37-ci-stall-review.md:40` | Materialised visibility CTEs failed open on `NULL` viewer parameter | Closed (verified; `6ad1d2d`) |
| `R943` | Should fix | `Stage1-B37-ci-stall-review.md:47` | Missing table-driven CTE-vs-inline parity and Rule 9 isolation tests across rewired methods | Closed (merged, no separate re-check on file; `b3189cc`) |
| `R944` | Should fix | `Stage1-B37-ci-stall-review.md:62` | Document `B37` pre-transaction matter-number allocation change in ADR `0040` / `S1-05` plan | Closed (merged, no separate re-check on file; `ffd6da7`) |
| `R945` | Should fix | `Stage1-B37-ci-stall-review.md:72` | Child repository instantiation froze parent `poolManager` reference across tests | Closed (verified; finished by `R967`, PR #94 `e2794dd`) |
| `R946` | Should fix | `Stage1-B37-ci-stall-review.md:79` | `B37` SQL stall diagnostics were not gated to test environments (`NODE_ENV === 'test'` / `VITEST`) | Closed (merged, no separate re-check on file; `42bd60f`) |
| `R947` | Should fix | `Stage1-B37-ci-stall-review.md:86` | Hard-coded `'postgres'` default password fallback in `core/src/tenancy/diagnostics.ts` | Closed (merged, no separate re-check on file; `42bd60f`) |
| `R948` | Should fix | `Stage1-B37-ci-stall-review.md:91` | `fingerprintSql` missed `$tag$` / exponent scrubbing and had weak tests | Closed (merged, no separate re-check on file; `42bd60f`) |
| `R949` | Should fix | `Stage1-B37-ci-stall-review.md:103` | Search key-dates query lost unlinked-matter visibility branch in CTE rewrite | Closed (merged, no separate re-check on file; `6ad1d2d`) |
| `R950` | Should fix | `Stage1-B37-ci-stall-review.md:109` | `development-process.ts` Help article overclaimed `B37` test-diagnostics behaviour | Closed (merged, no separate re-check on file; `ffd6da7`) |
| `R951` | Should fix | `Stage1-B37-ci-stall-review.md:114` | Split `money-on-account-s108.test.ts` Test `6` into per-case `it` blocks to remove custom timeout | Closed (merged, no separate re-check on file; `fecec4d`) |
| `R952` | Should fix | `Stage1-WP5-s1-11-build-review.md:54` | `global-search.ts` Help sentence included permission code identifier | Closed (verified; `0de1c8b`) |
| `R953` | Blocking | `Stage1-WP5-s1-11-build-review.md:42` | Required key dates couldn't be added on draft/prospective matters, blocking work types on open | Closed (verified; `aa25551`, `bea91b9`, `7bffc0a`, `01e110c`, `1d5e5e5`, `aa61964` (`B39`)) |
| `R954` | Suggestion | `Stage1-WP5-s1-11-build-review.md:61` | Split large `b37-visibility-cte-parity.test.ts` `it` blocks (`6a`, `3`, `8`) for slow CI runners | Carried forward → `B38` |
| `R955` | Should fix | `Stage1-WP5-b39-review.md:87` | Missing `B39` tests for key dates enforced on High-risk compliance approval and costs sign-off | Closed (verified; `1abb6a8`, `fdeb8ec`) |
| `R956` | Should fix | `Stage1-WP5-b39-review.md:94` | `e2e/stage1-journey.spec.ts` didn't record a required key date on the draft page | Closed (verified; `ddb17b8`, `fdeb8ec`) |
| `R957` | Suggestion | `Stage1-WP5-b39-review.md:108` | Opening gate evaluates required key dates using acting user's view instead of tenant-scoped system read | Carried forward → `B38` |
| `R958` | Suggestion | `Stage1-WP5-b39-review.md:112` | `KeyDatesPanel` Not-applicable heading and confirmation showed raw key-date type ID instead of label | Closed (verified; `647bf79`) |
| `R959` | Blocking | `Stage1-exit-session1.md:75` | Payroll audit read/write entries missing or incomplete across payroll paths | Closed (verified; PR #94 `e2794dd`) |
| `R960` | Blocking | `Stage1-exit-session1.md:76` | Firm audit log and per-record audit showed register rows, including titles and transition comments, when the linked register record was hidden from the viewer | Closed (verified; PR #94 `e2794dd`) |
| `R961` | Should fix | `Stage1-exit-session1.md:77` | Re-run automatic PMS matching exposed PMS figures for barriered matters | Closed (verified; PR #94 `e2794dd`) |
| `R962` | Should fix | `Stage1-exit-session1.md:78` | `createVerifiedTenantContext` did not check that the claims matched the configured tenant; session-less fallbacks in document generation and document stores were too broad | Closed (verified; PR #94 `e2794dd`) |
| `R963` | Should fix | `Stage1-exit-session1.md:79` | `VITEST` alone switched production code to the hard-coded test download-signing keys in the repository (now `NODE_ENV=test` only) | Closed (verified; PR #94 `e2794dd`) |
| `R964` | Should fix | `Stage1-exit-session1.md:80` | Test hook `onBeforeExpireQuote` present in production quote-expiry job | Closed (verified; PR #94 `e2794dd`) |
| `R965` | Should fix | `Stage1-exit-session1.md:81` | `emitTenantTelemetryException` risked emitting raw error message content (sibling `R1003`) | Closed (verified; PR #94 `e2794dd`) |
| `R966` | Should fix | `Stage1-exit-session1.md:82` | Missing `correlationId` in `pmsRepository` log entries | Closed (verified; PR #94 `e2794dd`) |
| `R967` | Should fix | `Stage1-exit-session1.md:83` | Two audit-repository sites outside transaction (finished `R945`) | Closed (verified; PR #94 `e2794dd`) |
| `R968` | Should fix | `Stage1-exit-session1.md:84` | Generated document's file was deleted before its soft-delete row and audit entry were committed, so a failure could leave a live row with no file | Closed (verified; PR #94 `e2794dd`) |
| `R969` | Should fix | `Stage1-exit-session1.md:85` | Template approval workflow locking and audit transaction gaps (follow-ups `R998`, `R999`) | Closed (verified; PR #94 `e2794dd`) |
| `R970` | Should fix | `Stage1-exit-session2.md:83` | Queued chase emails not cancelled when a chase stops; drain-time barrier check (follow-ups `R1000`–`R1002`) | Closed (verified; PR #94 `e2794dd`) |
| `R971` | Blocking | `Stage1-exit-session2.md:81` | Conflict search returned a barriered or staff matter in full when its ID was passed as `currentMatterId` | Closed (verified; PR #94 `e2794dd`) |
| `R972` | Blocking | `Stage1-exit-session2.md:82` | Redacted conflict hits used an unkeyed hash of the record ID, so hidden IDs could be recovered, and hits were not collapsed (finished by `R991`) | Closed (verified; PR #94 `e2794dd`) |
| `R973` | Should fix | `Stage1-exit-session2.md:84` | Only `barrier:manage` with MFA may change barrier permissions in RBAC config (D5; siblings `R992`, `R993`, `R1007`) | Closed (verified; PR #94 `e2794dd`) |
| `R974` | Should fix | `Stage1-exit-session2.md:85` | Conflict checks dropped barriered enquiries instead of redacting (D8; finished `R900`) | Closed (verified; PR #94 `e2794dd`) |
| `R975` | Should fix | `Stage1-exit-session2.md:86` | Inline staff-matter predicate in `visibilitySql.ts` did not COALESCE `v` | Closed (verified; PR #94 `e2794dd`) |
| `R976` | Should fix | `Stage1-exit-session2.md:87` | Fail-closed gaps in `canViewEnquiry`, `canViewQuote` and `canViewTask` | Closed (verified; PR #94 `e2794dd`) |
| `R977` | Should fix | `Stage1-exit-session2.md:88` | Leaver review check counted completed review tasks and read outside the write transaction, so a second handover could move hidden items with no new review | Closed (verified; PR #94 `e2794dd`) |
| `R978` | Should fix | `Stage1-exit-session2.md:89` | Server-owned enquiry fields accepted from client (sibling `R995`, `R996`) | Closed (verified; PR #94 `e2794dd`) |
| `R979` | Should fix | `Stage1-exit-session2.md:90` | Validate `engagementLetterStatus` server-side in opening gate (edge `R997`) | Closed (verified; PR #94 `e2794dd`) |
| `R980` | Should fix | `Stage1-exit-session2.md:91` | Closed-matter write access depended on a substring match rather than stable keys | Closed (verified; PR #94 `e2794dd`; Completed remains editable per sign-off §10) |
| `R981` | Should fix | `Stage1-exit-session2.md:92` | Attention domain comparisons used float pounds instead of integer `*_pence` fields | Closed (verified; PR #94 `e2794dd`) |
| `R982` | Should fix | `Stage1-exit-session2.md:93` | PDF converter Container App ran with web app managed identity instead of pull-only identity (`B41`) | Closed (verified; PR #94 `e2794dd`; deployed 8 Dec 2026) |
| `R983` | Should fix | `Stage1-exit-session2.md:94` | ADR 0014 needed Stage 1 amendment header and text | Closed (verified; PR #94 `e2794dd`) |
| `R984` | Should fix | `Stage1-exit-session2.md:95` | Backlog and stage-plan alignment for `B15`/`B22` (D6) and AST test guard | Closed (verified; test part in PR #94 `e2794dd`; backlog/plan part closes with this PR) |
| `R985` | Should fix | `Stage1-exit-session2.md:96` | `noWholeTenantLoadInRequestPaths.test.ts` AST guard missed `.call` forms | Closed (verified; PR #94 `e2794dd`) |
| `R986` | Should fix | `Stage1-exit-session2.md:97` | `money-on-account.ts` Help article needed to state bank details come from firm config | Closed (verified; PR #94 `e2794dd` & `R1002`) |
| `R987` | Should fix | `Stage1-exit-session2.md:98` | Technical wording in five Help articles (D7 parked) | Carried forward → `B25` (D7 parked) |
| `R988` | Should fix | `Stage1-exit-session3.md:98` | `sign-off-queue.ts` and `registers-engine.ts` Help misstated admin break-glass approval and panel titles | Closed (verified; PR #94 `e2794dd`) |
| `R989` | Should fix | `Stage1-exit-session3.md:99` | `engagement-letters.ts` and `quotes-and-pricing.ts` Help understated who can view the outbox | Closed (verified; PR #94 `e2794dd`) |
| `R990` | Suggestion | `Stage1-exit-session3.md:100` | Align Help wording with on-screen labels across CDD, quotes, barriers and duplicate checks | Closed (verified; PR #94 `e2794dd` & `R1002`) |
| `R991` | Blocking | `Stage1-exit-fixes-review.md:37` | Stored conflict snapshots reached the browser without re-redaction (finished `R972`) | Closed (verified; PR #94 `e2794dd`) |
| `R992` | Should fix | `Stage1-exit-fixes-review.md:56` | Role assignment path could change barrier permission holders (D5 sibling of `R973`) | Closed (verified; PR #94 `e2794dd`) |
| `R993` | Should fix | `Stage1-exit-fixes-review.md:57` | `barrierHolders.ts` omitted `authorityMode` when no barrier role was mapped | Closed (verified; PR #94 `e2794dd`) |
| `R994` | Should fix | `Stage1-exit-fixes-review.md:58` | Snapshot sanitiser called without hidden client IDs at three `intakeQuoteRepository` sites | Closed (verified; PR #94 `e2794dd`) |
| `R995` | Should fix | `Stage1-exit-fixes-review.md:59` | `saveEnquiryRecord` accepted close/referral fields from client (sibling of `R978`) | Closed (verified; PR #94 `e2794dd`) |
| `R996` | Should fix | `Stage1-exit-fixes-review.md:60` | Enquiry received-date check lacked clock-skew allowance (`R978`) | Closed (covered by passing tests; PR #94 `e2794dd`) |
| `R997` | Should fix | `Stage1-exit-fixes-review.md:61` | Matter with stored status outside allow-list could not be saved (`R979`) | Closed (covered by passing tests; PR #94 `e2794dd`) |
| `R998` | Should fix | `Stage1-exit-fixes-review.md:62` | Advisory lock order inversion in template approval workflow (`R969`) | Closed (covered by passing tests; PR #94 `e2794dd`) |
| `R999` | Should fix | `Stage1-exit-fixes-review.md:63` | `importTemplatePackageService` wrote audit outside inner transaction (`R969`) | Closed (covered by passing tests; PR #94 `e2794dd`) |
| `R1000` | Should fix | `Stage1-exit-fixes-review.md:64` | `EmailOutboxStatus` gained a value without bumping `CORE_API_VERSION` to `2.8.0` and CHANGELOG entry | Closed (covered by passing tests; PR #94 `e2794dd`) |
| `R1001` | Should fix | `Stage1-exit-fixes-review.md:65` | ADR 0042 needed amendment for cancel-on-stop and drain-time check | Closed (covered by passing tests; PR #94 `e2794dd`) |
| `R1002` | Should fix | `Stage1-exit-fixes-review.md:66` | Remaining Help wording inconsistencies across `money-on-account` and related articles | Closed (covered by passing tests; PR #94 `e2794dd`) |
| `R1003` | Should fix | `Stage1-exit-fixes-review.md:73` | `telemetryBridge.ts` fallback stdout serialiser still emitted `Error.message` (sibling of `R965`) | Closed (covered by passing tests; PR #94 `e2794dd`) |
| `R1004` | Suggestion | `Stage1-exit-fixes-review.md:77` | Validate telemetry `error.code` format and remove unused `errorMessage?` field | Closed (covered by passing tests; PR #94 `e2794dd`) |
| `R1005` | Suggestion | `Stage1-exit-fixes-review.md:78` | Extend AST guard to detect `Reflect.apply(repo.listX, repo, [ctx])` | Closed (covered by passing tests; PR #94 `e2794dd`) |
| `R1006` | Suggestion | `Stage1-exit-fixes-review.md:79` | Add `dropped_barrier` option to Email Outbox filter dropdown | Closed (covered by passing tests; PR #94 `e2794dd`) |
| `R1007` | Blocking | `Stage1-exit-fixes2-review.md:28` | HR employee records path could still grant barrier permissions (D5) | Closed (verified; PR #94 `e2794dd`) |
| `R1008` | Suggestion | `Stage1-exit-fixes2-review.md:49` | Redacted saved conflict hits are dropped rather than shown as one redacted entry (D8) | Carried forward → `B42` |
| `R1009` | Should fix | `Stage1-exit-owner-checklist-review.md:41` | Demo system administrators held barrier permissions via extra seeded roles (ADR 0044 Decision 7) | Closed (verified; PR #95 `fb22eff`; passed live re-check) |
| `R1010` | Should fix | `Stage1-exit-owner-checklist-review.md:42` | Quote form preselected the first practice area | Closed (verified; PR #95 `fb22eff`) |
| `R1011` | Should fix | `Stage1-exit-owner-checklist-review.md:43` | Quote form did not show that email is required to send by email | Closed (verified; PR #95 `fb22eff`) |
| `R1012` | Should fix | `Stage1-exit-owner-checklist-review.md:44` | Lead or responsible partner was not told why they could not approve a High-risk opening | Closed (verified; PR #95 `fb22eff`) |
| `R1013` | Should fix | `Stage1-exit-owner-checklist-review.md:45` | Client barriers were hard to find on the barrier form | Closed (verified; PR #95 `fb22eff`) |
| `R1014` | Should fix | `Stage1-exit-owner-checklist-review.md:46` | Every sign-in must require MFA (ADR 0045) | Closed (verified; PR #95 `fb22eff`; active on demo) |
| `R1015` | Should fix | `Stage1-exit-fixes4-review.md:15` | MFA rollout instructions would lock users out without enabling MFA first | Closed (verified; PR #95 `fb22eff`) |
| `R1016` | Should fix | `Stage1-exit-fixes4-review.md:19` | Database visibility tests (`b37-pool-of-1-guard`, `b37-visibility-cte-parity`) stall intermittently in CI | Carried forward → `B38` (must investigate before Stage 2 building) |
| `R1017` | Should fix | `Stage1-exit-fixes4-review.md:27` | Browser/test gaps for Round 4 UI fixes | Closed (verified; PR #95 `fb22eff`) |
| `R1018` | Should fix | `Stage1-exit-fixes5-review.md:7` | High-risk matters panel showed `risk-hro-approve-` button to ineligible lead/responsible partner | Closed (verified; PR #95 `fb22eff`) |
| `R1019` | Should fix | `PR #95 review` | `tenant-config.schema.json` `environment` description did not note MFA rule treats omitted environment as `live` | Closed (verified; closes with this PR, T8) |
