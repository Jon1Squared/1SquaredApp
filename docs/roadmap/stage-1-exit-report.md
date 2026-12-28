# Stage 1 exit report

- **Date:** 28 December 2026
- **Final baseline:** `develop` at `fb22eff` (PR #95), deployed to the Azure demo as `onesquared-web:demo-fb22eff`. Both health checks return 200.
- **Review starting point:** `develop` at `aa61964`, 7 December 2026.
- **Method:** `Stage1-exit-review-plan.md`. Claude Code reviewed read-only, Antigravity (AG) built the fixes, and the product owner made the decisions and ran the live checks.
- **Recommendation: sign off.** Every exit criterion is met, nine of the 14 with a named caveat. No Blocking finding is open. One Should fix item, R1016 (an intermittent test stall), is still unexplained and must be investigated before Stage 2 building starts.

Review working papers are held outside the repository (`PlanReviews`).

## 1. How the review ran

| Step | Scope | Result |
|---|---|---|
| Session 1 (7 Dec) | Full command re-run, intake, inception, engagement and money, sweeps 1–8 | R959–R969, 2 Blocking |
| Session 2 (7 Dec) | Barriers, storage, platform, sweeps 9–18, architecture standard | R970–R987, 2 Blocking |
| Session 3 (7 Dec) | Backlog audit, fix-ID register, Help | R988–R990 |
| Fix rounds 1–3 | R959–R1007 | PR #94, merged 8 Dec as `e2794dd`; demo redeployed |
| Session 4 (28 Dec) | Owner live checklist | R1009–R1014, no Blocking |
| Fix rounds 4–6 | R1009–R1018, and MFA on every sign-in | PR #95, merged 28 Dec as `fb22eff`; demo redeployed |

Six Blocking findings were raised (R959, R960, R971, R972, R991 and R1007). All six are fixed, merged and deployed.

## 2. Verdict for each criterion

See [stage-1-plan.md](stage-1-plan.md) section 2 for the full criteria.

| ID | Criterion | Verdict | Evidence and caveat |
|---|---|---|---|
| I1 | Enquiry, conversion and conflict check stay Completed | **Met** | Tests pass. Closing an enquiry only mentions a task when one was raised. R971, R972, R974 and R978 closed the conflict-check and enquiry gaps. |
| I2 | Quotes | **Met with caveat** | PDF sent through the outbox, automatic chasing, price information and payment on account all work. Caveats: D1 and D2. |
| C1 | Client due diligence | **Met with caveat** | One record per client, reused while valid; configured checklist; evidence upload; re-check reminders; never says "screened". Caveat: D2. |
| C2 | High risk, opening gate and numbering | **Met** | Partner approval, then a different Risk & Compliance approver. Exactly five ways to open a matter, each checked inside its transaction. See section 7 for what was checked live. |
| E1 | Engagement letters | **Met with caveat** | Generate, send, sign by upload, chase, and non-engagement letters. Caveats: D1 and D2. |
| E2 | Money on account | **Met with caveat** | Request, chase, receipts by hand or matched from the PMS, in whole pence. Caveats: D1 and D2. |
| B1 | Information barriers | **Met with caveat** | Not met on 7 December. R960, R971–R974, R991, R992 and R1007 fixed it. Caveat: client barriers and the audit log check have only been proved by automated tests (section 7). |
| B2 | Email attachments held in the outbox | **Met** | Size limit, retention scrub and no logging confirmed. Real delivery is covered by D1. |
| B3 | Intake integrations | **Met** | Partly built by decision. Each deferred provider has its own backlog item (F17, F24–F27) in [feature-list.md](feature-list.md). |
| B4 | PDF converter container | **Met with caveat** | Built and smoke-tested in CI. Now running on the demo with its own least-privilege identity (R982). Caveat: B23 and B24 remain before the first hosted client. |
| P1 | B2, B15 and B21 fixed | **Met with caveat** | Caveat (D6): five visible-list loaders (B40) and the conflict graph (B22) stay on a guarded allow-list that can only shrink. |
| P2 | Tests and Help | **Met with caveat** | Every Stage 1 item has both. Caveat (D7, parked): some technical wording remains in five Help articles (R987, carried to B25). |
| P3 | End-to-end journey | **Met** | `e2e/stage1-journey.spec.ts` drives every step through the screens. |
| P4 | Deferred Stage 0 checks | **Met with caveat (D1)** | 3.3 and 7.3 passed live. 7.1–7.2 (real email delivery) move to Stage 2. |

**The caveats by decision**
- **D1:** the demo has no sending mailbox, so emails are held in the outbox. No email has been delivered for real in Stage 1.
- **D2:** the compliance wording, checklists and bank details are invented. They must be confirmed before the first live client.

Verdicts that changed after 7 December, mainly B1, rest on the fix-round reviews. Claude Code didn't repeat all 18 sweeps after the fixes.

## 3. Test results

| Run | Commit | Result |
|---|---|---|
| Final `develop` CI, run `52382387329`, second attempt | `fb22eff` | 1,253 passed, 1 skipped; Playwright 32 passed; no secrets found; converter smoke test passed |
| PR #95 CI, both runs, first attempt | `06a1d1d` (identical code) | 1,253 passed, 1 skipped; Playwright 32 passed |
| Last full local run by Claude Code (8 Dec) | `d18b440` | 1,246 passed, 1 skipped; Playwright 30 passed |
| Separate isolation run by Claude Code (7 Dec) | `aa61964` | 92 passed |

- The skipped test needs a live SharePoint connection.
- Claude Code didn't repeat the full local run on `fb22eff`. The final result relies on GitHub CI.
- Database schema: `0032`, all migrations reversible. Extension API: `2.8.0`, additive changes only.

### Open: R1016, intermittent test stall
Two database visibility test files (`b37-pool-of-1-guard` and `b37-visibility-cte-parity`) sometimes stall in CI. The first `develop` run on `fb22eff` failed this way. The second passed, but **also logged a stall of over 10 seconds** in the same test. AG's report doesn't mention the second one.

There were no lock waits or connection queues, and the cause is unknown. An effect on the running product can't be ruled out. No slow page was reported in the live checks.

## 4. Sweeps
Of the 18 sweeps, four failed on 7 December: payroll audit (5), restricted and barriered records (6), server-owned values (9) and conflict redaction (15). Their findings are fixed: R959; R960 and R961; R978 and R979; R971, R972 and R974. The other 14 passed, some with notes that were fixed or are carried forward.

## 5. Architecture standard and decision records
- Sections 1, 3, 6, 14, 15 and 16 conform.
- The gaps in sections 2, 4, 5 and 7–13 are all on the "Before the first hosted client" list in [stage-0-plan.md](stage-0-plan.md) section 3. The one new gap, the converter's identity (R982), is fixed.
- ADRs [0038](../decisions/0038-intake-check-interfaces-and-manual-adapters.md), [0039](../decisions/0039-registers-engine-extensions-cdd-high-risk.md), [0040](../decisions/0040-matter-opening-gate-and-numbering.md), [0041](../decisions/0041-pms-money-as-integer-pence.md), [0042](../decisions/0042-generic-communication-chasing-mechanism.md), [0043](../decisions/0043-money-on-account-requests-and-receipts.md), [0044](../decisions/0044-information-barriers.md) and [0045](../decisions/0045-mfa-required-for-sign-in.md) are Accepted. ADRs [0014](../decisions/0014-staff-matter-access-by-permission.md), [0040](../decisions/0040-matter-opening-gate-and-numbering.md) and [0042](../decisions/0042-generic-communication-chasing-mechanism.md) carry their Stage 1 amendments.

## 6. Fix-ID register: R659–R1019

Full per-ID breakdown in [stage-1-fix-id-register.md](stage-1-fix-id-register.md).

| Outcome | Count | IDs |
|---|---|---|
| Closed, fix checked in review | 326 | All others. Includes R984 and R1019, which close when the exit tidy-up merges |
| Closed, covered by passing tests but not re-read line by line | 11 | R996–R1006 |
| Closed, merged, no separate re-check on file | 12 | R811, R882, R883, R903, R943, R944, R946–R951 |
| Carried forward by name | 11 | R671, R677, R744, R758, R760, R788, R954, R957, R987, R1008, R1016 |
| Superseded | 1 | R935 (by R937) |
| **Total** | **361** | Blocking 44 · Should fix 271 · Suggestion 25 · planning items 21 |

R900 and R945 were found incomplete during the exit and were finished by R974 and R967. The session 3 working paper counted R945 twice; the table above corrects that.

## 7. Owner live checklist

| Area | Result |
|---|---|
| Demo reset and sign-in (0.1–0.3) | Pass |
| Enquiry to open matter (1.1–1.8, 1.12–1.17) | Pass. Two form faults found and fixed (R1010, R1011) |
| Partner approval (1.9) | Worked as designed, but the reason wasn't shown. Fixed (R1012, R1018) |
| Conflict referral (Stage 0 check 3.3) and enquiry email (7.3) | Pass |
| Matter barrier hides the matter; allow-list and lifting work (4.1–4.3, 4.7, 4.8) | Pass |
| Administrator refused access to barriers (5.1) | Failed because of demo data. Fixed (R1009) and **passed after redeployment** |
| Search, email outbox, Help, no errors (5.3–5.5, 6, 7) | Pass |
| MFA on sign-in, after redeployment | Pass |

**Not tried by a person,** by owner decision. Each is covered by automated tests that pass:

| Check | What it covers |
|---|---|
| 1.10 | The first approver can't also give the second approval |
| 1.11 | Risk & Compliance approval by Bethan (Huw gave it instead, possible only because of R1009) |
| 2.1–2.4 | Declined enquiry; required key dates; a partner's own High-risk matter |
| 4.4–4.6 | Client barriers; restricted matches in conflict and duplicate checks |
| 5.2 | Audit log hides barriered records |

Section 8 of the checklist asked for a separate re-run after the fixes. The owner's run was already on the fixed version (`e2794dd`), so one run covers both, less the checks above. The changed forms and messages in R1010–R1013 and R1018 have browser tests, but weren't listed for an owner re-check.

## 8. Owner decisions

Recorded in [stage-1-plan.md](stage-1-plan.md) section 9.

| ID | Decision | Date |
|---|---|---|
| D1 | Checks 7.1–7.2 (real email) move to Stage 2 | 7 Dec |
| D2 | Compliance defaults confirmed before the first live client | 7 Dec |
| D3 | Backlog tidy goes in the exit tidy-up | 7 Dec |
| D4 | Live checks use a fee earner, a partner, Risk & Compliance and an administrator | 7 Dec |
| D5 | Only a barrier manager with MFA may change who holds barrier permissions | 7 Dec |
| D6 | B15 closes with a guarded allow-list; the remainder moves to B40 and B22 | 7 Dec |
| D7 | Technical wording in Help (R987): parked | 7 Dec |
| D8 | Conflict checks find barriered enquiries and show them redacted | 7 Dec |
| [ADR 0045](../decisions/0045-mfa-required-for-sign-in.md) | MFA on every sign-in; on in the demo | 28 Dec |
| – | Checks not run live won't be repeated | 28 Dec |

## 9. Carried forward

**Before Stage 2 building starts**
- R1016: find the cause of the test stall (B38).

**Stage 2 or later**
- Checks 7.1–7.2, once the product owner has set up a demo sending mailbox.
- B22 and B40: the remaining whole-tenant loads.
- B25: plain-English Help, including R987.
- B28, B30, B31, B35 and B36: administration editors, extra number tokens and enquiry merge fields.
- B38: faster CI (including R954 and R957).
- B42: smaller suggestions from this review, including R1008.

**Before the first hosted client** (the existing list in [stage-0-plan.md](stage-0-plan.md) section 3, plus these)
- D2: compliance defaults confirmed.
- B26: sign-out that also ends the Microsoft session.
- B23, B24, B27, B29, B32 and B34, as already recorded.
- Document storage: due diligence evidence stays on the demo's local disk until `azure-blob` is built. No live client can hold real evidence before then.

## 10. Points accepted at sign-off
The product owner accepted these points at sign-off.
1. **Completed matters stay editable (R980).** Documents on a matter marked Completed can still be changed. Only Closed and Archived matters are read-only.
2. **Some administrator totals include hidden records.** They show a number only, never a name or reference.
3. **The new stages in section 9** for B22, B26, B28, B30, B31, B35, B36 and B38.

## 11. Sign-off

**Signed off by the product owner on 28 December 2026.** Stage 1 is complete. Stage 2 planning may start. R1016 must be investigated before Stage 2 building starts.
