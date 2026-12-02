# Stage 1 plan: Intake to open matter

| | |
|---|---|
| Status | **Approved v3.1** (product owner, 22 November 2026) |
| Baseline | `develop` at `7c2ba3e` (repository, including the Stage 0 exit docs). The code baseline is `b3bcce1`, which is deployed to the Azure demo. Stage 0 is complete ([stage-0-exit-report.md](stage-0-exit-report.md)). |
| Backlog | [docs/roadmap/feature-list.md](feature-list.md) (IDs in this plan refer to it) |
| Standard | [Platform Architecture Standard](../architecture-standard.md). Especially §6 (extensions and integrations), §8 (isolation), §10 (data protection) and §14 (definition of done) |
| Quality bar | Unchanged from Stage 0. **Completed** means: works end to end, server-side permission checks, tests including two-tenant tests where data is touched, and a help article describing current behaviour. Speed comes from the process (section 6), not from a lower bar. |

## 1. Goal

Take a firm from first contact to a **funded, engaged, open matter** without leaving the system:
1. the enquiry;
2. the quote;
3. the conflict check;
4. client due diligence (recorded by staff);
5. the risk decision;
6. the engagement letter, sent and signed;
7. money on account requested and received;
8. the matter opened behind the right information barriers.

Every Stage 1 item must meet the Completed bar.

**Stage 1 has no third-party integrations** (owner decision, 22 November 2026). ID verification, sanctions and PEP screening, e-signature, payment links and live Companies House are deferred to named backlog items. Every journey works through recorded **manual** steps behind small core interfaces.

## 2. Exit criteria

Stage 1 is done when every statement below is true, confirmed by a Stage 1 exit review that follows the Stage 0 method (independent re-runs, sweeps and an owner live checklist).

**Intake and quoting**
- Items 1, 1a and 2 stay Completed. Their tests still pass, and the enquiry close no longer claims a task it didn't raise.
- **Item 3, quotes:**
  - a quote can be **sent** by email (through the outbox, with the quote as a PDF);
  - unaccepted quotes are **chased automatically** on a configurable schedule;
  - firms can configure **price transparency** text per work type;
  - payment on account can be set on a quote.

**Client and matter inception**
- **Item 4, client due diligence (CDD):**
  - each **client** has a CDD record, reused across their matters while valid;
  - the record has an evidence checklist driven by configuration (client type × risk);
  - staff record each check by hand, with evidence stored through the tenant's document storage (`local-fs` on the one-replica demo; see R3);
  - a re-check schedule raises reminders;
  - profiles show the real recorded status, never "screened".
- **Item 4, risk and opening:**
  - a **High** risk rating needs approval from a partner **and a different** COLP/MLRO (`high_risk_opening` register type) before the matter opens;
  - the opening gate enforces each work type's configured pre-conditions, and re-checks them inside the matter transaction;
  - the matter number format is configurable.

**Engagement and money**
- **Item 5, engagement:**
  - B2 is fixed, with the status set on the server and never moved backwards;
  - a client care letter can be generated, then sent from the system by email, then marked signed when staff upload the signed copy;
  - unsigned letters are chased;
  - a non-engagement letter is generated and its task raised when work is declined.
- **Item 6, money on account:**
  - the client can be sent a request by email, with the client account bank details and a reference;
  - unpaid requests are chased;
  - receipts are recorded by hand, or matched from the PMS client ledger, **in integer pence** (B21);
  - the opening gate can require funds received, if the work type is configured that way.

**Barriers, storage and integrations**
- **Item 33, information barriers:**
  - barriers are first-class records (core barrier tables), with a management screen, the approver recorded, and subjects that can be matters, people, organisations or documents;
  - **a barrier applies to everyone not on its allow-list, including holders of `matter:restricted:access`.** Explicit deny entries override everything (S1-D12);
  - every list, search, export and notification respects barriers, with two-tenant tests.
- **Email attachments:**
  - quote and engagement-letter PDFs are **held in the tenant's outbox,** so every drain, including the background job, sends them without a shared disk (S1-D11);
  - attachments are size-capped and scrubbed by the outbox content retention.
  - Document storage is unchanged from Stage 0: decision D4 still applies (local disk, demo only, `live` refused), and `azure-blob` stays on the "Before the first hosted client" list.
- **Item 34:** **Partly built at exit, by decision.**
  - Address lookup uses POST, with the first-premise and in-memory copy faults fixed.
  - The manual intake-check interfaces exist ([ADR 0038](../decisions/0038-intake-check-interfaces-and-manual-adapters.md)).
  - All provider integrations are deferred to named backlog items.
- **Item 46, PDF converter:**
  - the self-built converter container is built and smoke-tested in CI and deployable by Bicep (internal ingress only, with probes);
  - it can be selected per tenant, with the built-in converter as the fallback.

**Platform**
- **B2, B15 and B21 are fixed.** B15: no request path loads the whole tenant except the documented allow-list, and a guard test enforces that.
- P10 and P11 have no Stage 1 gaps left.
- End-to-end journeys cover enquiry → quote → CDD → engagement → money on account → open matter.
- The Stage 0 checks the owner deferred that fall in Stage 1's area are re-run live (3.3, 7.1–7.3).

## 3. Scope

**In scope:**
- items 3, 4, 5, 6, 33 and 46;
- item 34: R371 and the manual interfaces only;
- bugs B2, B15 and B21;
- outbox-held email attachments (S1-D11);
- keeping items 1, 1a and 2 Completed.

**Deferred** (named backlog items): ID verification, sanctions and PEP, e-signature, payment links, live Companies House.

**Corrections found while planning** (S1-01 fixes these in the backlog and inventory):
- **Item 6:** payment on account isn't on quotes.
- **Item 34:** there's no `lookupPostcode`, but `PersonFormClient` **does** pick the first premise and copies addresses from in-memory records (AG review SF-1).
- **Item 5:** B2 is wider than recorded (the Documents tab, an unawaited call, status regression). The "tested" claim is only partly true.
- **Item 33:** reviewers are stamped, but there's no barrier record with its own approver.
- **B15:** about 44 whole-tenant call sites, plus the layout loading data twice and browser-side scans in five forms.
- **B4 (from AG's review):** `canAccessMatter` lets `matter:restricted:access` through ethical walls. Fixed in S1-09a under S1-D12.

**Out of scope:**
- Stage 2 onwards.
- Native billing and accounts: after the MVP.
- The "Before the first hosted client" list, unchanged. It still includes `azure-blob`.

## 4. Decisions

| No. | Decision | Outcome | Status | Needed before |
|---|---|---|---|---|
| S1-D1 | Intake check design | Four small interfaces in `@platform/core-api` (identity verification, sanctions/PEP, e-signature, payment request), each with a **manual** evidence-backed implementation. Selected per tenant (`manual` is the only value). No sandbox or simulated adapters. This is an additive change, so `CORE_API_VERSION` goes to **2.1.0**. [ADR 0038](../decisions/0038-intake-check-interfaces-and-manual-adapters.md). | Decided; ADR 0038 to be Accepted | S1-03 |
| S1-D2 | ID verification and sanctions/PEP provider | Deferred | Decided | – |
| S1-D3 | E-signature provider | Deferred. Signed letters are recorded by upload. | Decided | – |
| S1-D4 | Money on account collection | An email request with bank details and a reference. Receipts are recorded by hand or matched from the PMS ledger. Payment links are deferred. | Decided | S1-08 |
| S1-D5 | CDD data model | Held on the client; a `cdd` register type, with checklist and evidence field support added to the engine, plus client indexes and filters (AG review SF-6). | Decided | S1-04 |
| S1-D6 | Opening gate policy | Every pre-condition is set per work type. The firm defaults are "not required". A partner can override a configured pre-condition with a recorded reason. Whether a work type's CDD requirement can be overridden is set per work type. The gate's database-backed checks are re-run inside the matter transaction. | Decided | S1-05 |
| S1-D7 | High risk handling | A dedicated `high_risk_opening` register type (`pending_partner` → `pending_compliance` → `approved`), using new generic engine rules: allowed roles per transition, and "must differ from the previous approver". The admin role can't bypass it. | Decided | S1-05 |
| S1-D8 | Matter number format | A configurable token pattern, rendered separately from the sequence key. Existing numbers never change, and B6 monotonicity is kept. | Decided | S1-05 |
| S1-D9 | Information barrier model | **Core barrier tables:** `information_barriers`, `information_barrier_targets` and `information_barrier_principals` (AG's recommendation), with indexed `EXISTS` / `NOT EXISTS` helpers used by every visibility predicate and by `canAccessMatter`. [ADR 0044](../decisions/0044-information-barriers.md). | Decided; ADR 0044 **Accepted** (`29 Nov 2026`) | S1-09a |
| S1-D10 | Compliance content | Firm configuration with invented demo defaults. The owner or COLP confirms it (section 8). | Decided | S1-04 to S1-08 |
| S1-D11 | Storage for email attachments | **Store the attachment bytes in the tenant's outbox,** in a tenant-database table or column added by an expand migration, so the background drain sends PDFs without a shared disk.<br>• Size-capped at about 3 MB per message (the Graph inline limit).<br>• Scrubbed by `outboxContentRetentionDays`.<br>• Never logged.<br>• Two-tenant tests.<br>**Azure Blob isn't built in Stage 1.** The Stage 0 D4 exception stays (local disk, demo only, one replica, `live` refused), and `azure-blob` stays on the "Before the first hosted client" list. | **Decided** (owner, 22 Nov 2026; revised the same day to remove Azure Blob) | S1-03 |
| S1-D12 | Who a barrier excludes | **Everyone not on the allow-list,** including `matter:restricted:access` holders. Explicit deny entries override everything. Senior staff and the COLP see a walled matter only if they're named on its allow-list, which is recorded and audited. HR staff matters keep their [ADR 0014](../decisions/0014-staff-matter-access-by-permission.md) oversight access. [ADR 0044](../decisions/0044-information-barriers.md). | **Decided** (owner, 22 Nov 2026); ADR 0044 **Accepted** (`29 Nov 2026`) | S1-09a |

## 5. Slices

Each slice is one PR, on branch `s1-NN-short-name`, targeting `develop`. Slice plans are in [`docs/roadmap/slices/`](slices/). Sizes: **S** is up to a day, **M** a few days, **L** a week or more.

| ID | Slice | Items | Size | Depends on |
|---|---|---|---|---|
| [S1-01](slices/s1-01-quick-fixes.md) | **Quick fixes, truth and backlog.**<br>• B2: status set on the server, with no regression, `Drafted` and `Signed & returned` added, the full test set.<br>• The non-engagement letter task, raised after the person clean-up, skipping drafts and reasons that don't need a letter, with no duplicates, covering both UI callers.<br>• The conflict close reason matched by `systemKey`.<br>• R371: POST, the `PersonFormClient` first-premise and in-memory copy faults, the enquiry modal picker.<br>• Stale row text; R636's stable de-duplication key; the configured sender enforced over `message.from` (R598); the `?? 285` and `?? 1500` fallbacks removed.<br>• Backlog and inventory corrections, and the deferred integrations recorded. | 1, 5, 34, B2 | S–M | – |
| [S1-02a](slices/s1-02a-scoped-queries-server.md) | **B15, server side.**<br>• SQL-scoped repository methods; conflict and duplicate candidate SQL across all six conflict paths.<br>• The write paths, finance and document services converted.<br>• The `ENQUIRY_VISIBLE_SQL_PREDICATE` Draft fix; the `putQuote` write-on-read removed.<br>• Migration `0023` if indexes are needed.<br>• A **request-path guard test with a baseline list that can only shrink.** | B15, 1–4 | L | S1-01 |
| [S1-02b](slices/s1-02b-page-loaders.md) | **B15, page side.**<br>• `pageLoaders.ts`: the layout and per-route loaders, with no double-loading.<br>• The five browser `useMemo` scans moved to debounced server previews.<br>• The guard baseline shrunk to the documented allow-list. | B15 | M | S1-02a |
| [S1-03](slices/s1-03-intake-check-interfaces.md) | **Intake check interfaces and email attachments.**<br>• ADR 0038: four interfaces and manual implementations, an `evidence` storage category, config deep-merge, wiring for the config-usage test, core API 2.1.0.<br>• **Outbox-held attachments** (S1-D11): an expand migration adds attachment bytes to the tenant outbox; enqueue stores the PDF there, size-capped; every drain (the four in-app call sites and the scheduled sweep) reads it from the outbox; retention scrubs it. | 34 | M | S1-01 |
| [S1-04](slices/s1-04-cdd-workflow.md) | **CDD workflow.**<br>• The `cdd` register type on the client, with engine checklist and evidence fields, client indexes and filters, and a client-mode registers UI.<br>• Re-check schedule and reminders.<br>• Real recorded status on profiles.<br>• Help. | 4 | L | S1-02a, S1-03 |
| [S1-05](slices/s1-05-high-risk-opening-gate-numbering.md) | **High-risk sign-off, opening gate and numbering.**<br>• The `high_risk_opening` type, with the generic engine role and distinct-approver rules.<br>• Opening rules per work type with audited overrides, re-checked inside the transaction.<br>• The token-based matter number format, with the sequence key kept separate.<br>• Aligning the `signoff:approve` and `register:approve` entry points. | 4 | L | S1-04 |
| [S1-12](slices/s1-12-pms-money-pence.md) | **B21: PMS money as integer pence.**<br>• An expand-then-contract migration of the 20 PMS money columns (with the 2 hours columns kept as they are) and `retainerMoniesOnAccountGbp` to `BIGINT` pence.<br>• Repository conversion at the boundary; no float sums anywhere.<br>• Tests. | B21, 6 | M | S1-02a |
| [S1-06](slices/s1-06-engagement.md) | **Engagement.**<br>• Generate, then send through the outbox with the PDF attached.<br>• Then signed, by uploading the signed copy.<br>• Shared chasing engine (`communication-chases`) & Admin Email Outbox viewer (`admin:access` + MFA, restricted-matter safe).<br>• The non-engagement letter.<br>• Help. | 5 | L | S1-03, S1-05 |
| [S1-07](slices/s1-07-quotes.md) | **Quotes.**<br>• A quote PDF (new).<br>• Send through the outbox.<br>• Plugs into S1-06's shared chase job.<br>• Price transparency text per work type, with an admin screen.<br>• Payment on account on quotes (migration). | 3, 6 | M–L | S1-02a, S1-03, S1-06 |
| [S1-08](slices/s1-08-money-on-account.md) | **Money on account.**<br>• Request email.<br>• Chasing.<br>• Receipts recorded by hand and matched from the PMS ledger (in pence).<br>• The work-type gate option.<br>• Help. | 6 | M | S1-03, S1-05, S1-06, S1-07, S1-12 |
| [S1-14](slices/s1-14-split-wp3-services.md) | **Split the WP3 services.** Money on account, chasing, engagement and the outbox viewer move into their own `src/server/` modules, re-exported from `services.ts`. The money on account panel moves out of `MatterProfileClient.tsx`. A one-way dependency rule and a line-count guard that only shrinks. No behaviour change. | P14 | M | WP3 |
| [S1-09a](slices/s1-09a-barrier-core-and-matter-barriers.md) | **Information barriers: core and matter barriers** (S1-D9, S1-D12, decisions 7–15, 17, `R898`–`R903`, [ADR 0044](../decisions/0044-information-barriers.md) Accepted).<br>• Migration `0031` (core barrier tables + `#24` outbox attribution columns; rollback maps `'dropped_barrier'` to `'dropped_allowlist'` per `R902`) and signature-first `ViewerBarrierContext` + `NO_BARRIERS_SYSTEM_CONTEXT` AST guard (`R884`, `R901`).<br>• Converge the four restriction rules (A, B, C, D) and one shared named-participant set (excluding `relationshipPartnerId`, `R899`) onto one rule in SQL (`visibilitySql.ts`) and TypeScript (`canAccessMatter`) without `hasRestrictedMatterAccess` barrier bypasses, fixing `R891` search OR leak, `#26` download `matters: []` bug, `#37` masked PMS link count (`R903`), and `#31` Admin doc-store response filter.<br>• Derived `has_ethical_wall` (`R885`); migrate existing walls with `NULL` approvers (`R887`) and Rule A backfill (`R888`); sole `R898` write exception clearing `restricted_access_user_ids_json` on non-staff `migrated_ethical_wall` lifts.<br>• Matter-only enforcement (non-matter targets refused), SharePoint folders omitting oversight groups (decision 10 / `ADR 0019 §5`), `JOB_PERMISSIONS` recipient checks & `#24` outbox drain (`R894`), `#35` calendar sync, `#25`/`#36` audit logs, `#34` child lists, and decisions 13/15 leaver Risk & Compliance task (moving tasks/enquiries hidden, count only).<br>• Conflict-decision barrier creation, `/barriers` UI (matter targets), Admin masked active count (decision 7), two-tenant + role-separated Cartesian parity tests, and Help. | 33 | L | S1-05, S1-14 |
| [S1-09b](slices/s1-09b-client-and-document-barriers.md) | **Information barriers: client and document barriers** (decisions 5, 6, 16, `R890`, `R896`, `R897`, `R900`).<br>• Lift `S1-09a` non-matter target gate; enforce `person`, `organisation` and generated `document` targets (`public.documents` only, `R896`; per-file SharePoint boundary recorded on row `33` only per decision 16).<br>• Decision 5 client cascades (`client_id` & `additional_client_ids_json`) across matters, enquiries, quotes, CDD/registers, client PMS figures, client rate overrides (`#33`), party notes/links/merge (`#28`, `#40`–`#41`), pickers (`#29`), prior matters (`#42`), extraction, search and jobs.<br>• Conflict searches and duplicate detection always match barriered records with redacted Risk & Compliance referral (`R900`).<br>• Decision 6 employee-person refusal (`BARRIER_EMPLOYEE_TARGET_FORBIDDEN`).<br>• Full `/barriers` UI with pre-filled matter team allow-lists and cascade counts (`R897`), extended SQL/TS parity (`R890`), two-tenant tests, Help and row `33` completion. | 33 | M | S1-09a |
| [S1-10](slices/s1-10-pdf-converter.md) | **PDF converter container.**<br>• Option A: self-built `node:24-bookworm-slim` plus `libreoffice-writer-nogui`.<br>• CI build and readiness check.<br>• Bicep with internal ingress, probes and a configurable `minReplicas`.<br>• `DOC_CONVERTER_URL` on the web app and jobs.<br>• An adapter selected per tenant, with fallback and logging.<br>• Optional `tenantId` and `correlationId` on the converter interface. | 46 | M | – |
| [S1-11](slices/s1-11-journeys-and-docs.md) | **Stage 1 journeys and documentation.**<br>• The end-to-end journey.<br>• Remaining P10/P11 gaps closed.<br>• Backlog rows updated. | all | M | all |

## 5a. Work packages and timescales

Antigravity builds each package's slices in order. Claude Code reviews the package **once**. Only Blocking findings trigger a fix round; Should-fix findings are fixed in the same round where they're quick, and otherwise go to the backlog by name.

| Package | Slices, in order | Blocked by | Estimate* |
|---|---|---|---|
| WP1 Foundations | S1-01, S1-03, S1-02a, S1-10 | Plan v3.1 approved; ADR 0038 Accepted | 5–7 days |
| WP1b Page loaders | S1-02b | WP1 | 2–3 days |
| WP2 Client inception | S1-04, S1-05 | WP1; S1-D10 content | 6–8 days |
| WP3 Engagement, quotes and money | S1-12, S1-06, S1-07, S1-08 | WP2; S1-D10 | 7–9 days |
| WP4 Barriers | S1-14, S1-09a, S1-09b | WP3 merged (`cd64a46`) | 8–9 days |
| WP5 Close-out | S1-11, then the Stage 1 exit review | All | 3–4 days |

\* **Basis:** Stage 0's actual pace. **Estimate: about 6–7 weeks to the Stage 1 exit sign-off.** The first estimate was 3–3½ weeks. It rose because of:
- B21 (S1-12) coming into scope, and outbox-held attachments added to S1-03;
- S1-05 and S1-07 being larger than first sized;
- B15 being split for safety;
- WP4 now running after WP2;
- S1-14 (splitting the WP3 services out of `services.ts`, `1.5–2` days) added as the first slice of WP4 before barriers, and splitting `S1-09` into `S1-09a` (`3.5–4` days) and `S1-09b` (`2.5–3` days) for safer review and full `R884–R897` scope coverage, raising WP4 from `5½–7` days to `8–9` days and shifting Stage 1 exit by about `2` days.

**What could extend it:** waiting for the compliance content (section 8), and more than one fix round per package.

## 6. How to run each package

1. **Plan.** AG writes slice plans. Claude Code reviews the plans for the L-sized slices before coding.
2. **Build.** One branch per slice, stacked in package order. Don't push.
3. **Test, per branch:** `npx tsc --noEmit`, `npm run lint`, the changed test files and `npx vitest run isolation`. Run the **full `npm run ci` once, on the top branch,** at the end of the package. Only one test suite at a time against the local PostgreSQL cluster.
4. **Review.** Claude Code reviews the package once. Blocking findings mean a fix round. Should-fix findings are fixed in the same round if quick, or recorded in the backlog. Suggestions never cause another round.
5. **Merge.** Merge commits, with green PR CI, including the container readiness checks. Redeploy the demo (owner-authorised prompt) after each package that changes journeys or infrastructure.
6. **Help is written for firm users.** From WP1b on, new or changed Help text is plain British English: what the user sees, the steps, and what messages mean. Code identifiers, error codes, migration numbers and infrastructure detail go in `docs/` instead, not in `src/docs/articles/`.

## 7. Risks

| # | Risk | Mitigation |
|---|---|---|
| R1 | Manual CDD is mistaken for provider screening | Profiles show "Recorded manually by `<person>` on `<date>`", never "screened". Help explains this. |
| R2 | Compliance content is wrong | Firm configuration with invented demo defaults, confirmed by the owner or COLP (section 8). |
| R3 | CDD evidence and signed letters are client documents, but storage stays `local-fs` (demo only, one replica, `live` refused; Stage 0 D4) | Fine for the demo's invented data. **No live tenant can hold real CDD evidence until `azure-blob` is built** (on the "Before the first hosted client" list). Email attachments don't depend on shared storage, because they're held in the outbox (S1-D11). |
| R4 | The B15 refactor breaks screens | Split into server (S1-02a) and page (S1-02b) slices; the guard baseline only shrinks; the journeys catch regressions; restricted filtering stays in SQL. |
| R5 | Barrier changes leak data, or lock out people who need access | Central helpers; tampered-ID and two-tenant tests on every surface; existing walls migrated with their current allow-lists; senior staff added by name where the firm wants it; the Stage 0 sweep 6 re-run at exit. |
| R6 | Work types with no pre-conditions open matters without CDD | Intended (S1-D6). The admin screen makes it visible. A "matters open without CDD" report is on the Stage 3 backlog. |
| R7 | The B21 migration alters finance figures | Expand-then-contract, with automated conversion verification against existing float values (round half away from zero) logged by the migrate job and verified in tests. The demo's existing data is converted in place; re-seeding is only a fallback if the conversion check fails, and only with the owner's approval at deploy time. |
| R8 | Scope grows from tester feedback | Feedback goes to the backlog. Only Blocking issues change a package in flight. |

## 8. Manual setup tasks (not for Claude Code or Antigravity)

| Task | For | Notes |
|---|---|---|
| **COLP/MLRO or owner confirms the compliance defaults:**<br>• the CDD checklist by client type and risk, and the re-check interval;<br>• the High-risk approvers;<br>• the opening pre-conditions per work type;<br>• the price transparency wording;<br>• the engagement and non-engagement terms;<br>• the money on account wording and bank details. | S1-D6, S1-D10 | Needed before WP2 and WP3 exit. The demo uses invented values. |
| Provision a demo sending mailbox and switch `integrations.email.provider` back on (from `"disabled"`) in `client-not-a-law-firm/config/environments/demo.json`. | S1-06, S1-07, S1-08 | In `S1-06`, demo sets email provider to `"disabled"` so queued emails stay `'pending'` and readable in Administration → Email Outbox until live sending is enabled. |
| Ideal Postcodes key rotation (Stage 0 P5 exception, with standing conditions) | Ongoing | Unchanged. |
| Redeploy the demo after each package (owner-authorised AG prompt, then the owner's spot check). | Each package | |

## 9. Decisions log

| Date | Decision |
|---|---|
| 22 Nov 2026 | Draft v1 written after the Stage 0 sign-off. The owner confirmed: Stages 1–5 in order, the strict Completed bar, correctness over the demo, and speed through the test cadence and fewer fix rounds. |
| 22 Nov 2026 | Draft v2. Owner decisions:<br>• no third-party integrations in Stage 1 (providers deferred, manual implementations only);<br>• CDD held on the client;<br>• every opening pre-condition set per work type;<br>• S1-D7 to S1-D10 accepted. |
| 22 Nov 2026 | Draft v3, after Antigravity's review (4 Blocking, 9 Should-fix) and Claude Code's review:<br>• B21 added (S1-12);<br>• High-risk approval as a two-approver register type;<br>• the opening gate re-checked inside the transaction;<br>• outbox attachments wired;<br>• B15 split into S1-02a and S1-02b;<br>• S1-05 is L; WP4 runs after WP2;<br>• core barrier tables (S1-D9).<br>Owner decisions:<br>• **S1-D12:** barriers exclude everyone not on the allow-list, including `matter:restricted:access` holders. |
| 22 Nov 2026 | Draft v3.1. **S1-D11 revised:** Azure Blob storage is taken out of Stage 1 (S1-13 removed). Email attachment bytes are held in the tenant's outbox instead (S1-03). The Stage 0 D4 exception stays, and `azure-blob` stays on the "Before the first hosted client" list. |
| 23 Nov 2026 | WP1 signed off by the owner. B25 added (Help readability) and the Help writing rule (section 6). D8 (address lookup) skipped: the Ideal Postcodes key isn't enabled on the demo (`enableIdealPostcodesSecret = false`, a section 8 task tied to the P5 exception). D10 deferred: the demo has no overdue Sent quotes. |
| 24 Nov 2026 | **WP2 planning owner decisions (`S1-D5`–`S1-D8`, `S1-D10`):**<br>1. Compliance content: owner decides demo defaults in `client-not-a-law-firm` schema-validated configuration (no separate COLP sign-off), editable in Administration.<br>2. CDD checklist and intervals: standard checklist (`Individual`: Photo ID, Proof of address; `Company or LLP`: Companies House, beneficial owners >25%, 1 director ID; `Trust, charity or partnership`: Founding document, controllers' ID) and High-risk additions (`Source of funds` / `Source of wealth` / `Ownership structure chart`), with 3-year standard and 1-year high re-check intervals.<br>3. High-risk approvers: Partner approves first, then a **different** person holding Risk & Compliance (`high_risk_opening`); Admin cannot bypass.<br>4. Opening rules per work type: core firm-wide default stays "not required"; demo work-type defaults require conflict cleared + CDD complete across all work types, engagement signed on litigation/private-client work types (pre-S1-06 via B2 `Signed & returned`/`Signed`), funds-on-account key defined but off everywhere until S1-08, and CDD non-overridable on conveyancing & high ML risk work types.<br>5. Matter number format: configurable token pattern whose default renders byte-for-byte today's format, keeping sequence key separate (`B6`) and leaving existing numbers unchanged.<br>6. Timing: WP2 plans and ADRs (`0039`, `0040`) drafted now; building starts after owner signs off WP1b. |
| 24 Nov 2026 | **WP2 plan-review revisions (`R740`–`R760`, owner answers `1`–`8` & review decisions):**<br>1. Roles & CDD visibility (`R747`, `R748`, answers `1`, `4`): `legal_secretary` holds `cdd:record` and `cdd:view`; `admin` receives neither `cdd:record` nor evidence download access; `finance` is excluded from `cdd:view`. Employee-client CDD is hidden end-to-end across `/registers?type=cdd`, client profile CDD cards, status text, evidence downloads, and overdue/re-check reminders except for users holding `'cdd:view'` alongside `risk:view`, `matter:restricted:access`, or active matter participation.<br>2. CDD completion, tiers, merge & retention (`R746`, `R749`, `R754`, `R758`, answers `2`, `3`): CDD completes immediately as `recorded` (no second CDD approver); Standard to High upgrades happen in place via `upgrade_to_high_risk`; `Low` -> Standard (`3` years) and `Sensitive` -> High (`1` year, without triggering `high_risk_opening`); all 13 organisation-type `systemKey` values map explicitly; malware pre-scan runs before `putObject`; party merge repoints `intake_check_records` and `evidence_artifacts`; CDD/intake/evidence artefacts are exempt from general retention scrub (`5`-year post-relationship retention logged in `S1-04` §11).<br>3. High-risk rules & write-offs (`R752`, `R756`, `R757`, answer `8`): `high_risk_opening` rules locked in core including automatic `withdraw_opening` when risk drops below High/Critical before opening; `Home` write-off approvals aligned with `/registers` approvers (with release note).<br>4. Opening gate, numbering & schedule trim (`R740`–`R745`, `R751`, `R753`, `R760`, answers `5`–`7`): conflict gate requires `Cleared` or `Approved` (`Referred` and `Declined` non-overridable); opening uses explicit **Open matter** (`openProspectiveMatterAction`); pre-`S1-06` engagement signed uses server-stamped `recordEngagementLetterSignedAction`; Pro Bono follows selected work-type rules uniformly (`23` work types lock CDD non-overridable; `Fintech` overridable); permanent matter numbers allocate post-validation on first non-draft submission (`Referred`/high-risk matters keep allocated numbers; caller `matterNumber`/`matterStatusId` ignored on normal saves; PMS import exempt with audit note; seed `M-000010` duplicate fixed in seed JSON and non-draft unique index logged in `S1-05` §11); `R760` Levers `1`–`3` proposed (`7`–`8` days combined vs `8`–`10` days un-trimmed, pending owner confirmation). |
| 24 Nov 2026 | **WP2 build sign-off (owner, 24 Nov 2026):**<br>• **ADRs `0039` and `0040` Accepted** (`Status: Accepted`).<br>• **Levers `1`–`3` pulled (`R760`):** `S1-04` + `S1-05` (`7`–`8` days within the `6`–`8` days §5a budget); deferred items logged after `fix/sign-out`'s `B26` as `B27` (5-year CDD retention), `B28` (interactive Admin CDD checklist editor), `B29` (non-draft `matter_number` unique constraint), `B30` (interactive Admin numbering preview widget), and `B31` (`{WORK_TYPE}` & `{ENTITY}` tokens).<br>• **`'Referred'` conflicts non-overridable (`R740`):** Must go through conflict review alongside `'Declined'`.<br>• **Engagement self-certification closed now (`R753`):** `recordEngagementLetterSignedAction` server stamp added in `S1-05`. |
| 26 Nov 2026 | **WP3 planning owner decisions (`S1-12`, `S1-06`, `S1-07`, `S1-08`):**<br>1. **Compliance content (`S1-D10`):** Draft invented demo defaults in schema-validated `client-not-a-law-firm` configuration (price transparency text per work type, Client Care engagement terms, non-engagement wording, money on account wording, and obviously invented client bank details `00-00-00` / `00000000`). The owner reviews wording alongside the WP3 plans; confirming real compliance content before live use remains a section 8 manual task.<br>2. **Chasing:** Automatic chase emails at 7 days and 14 days after sending, followed by a task assigned to the fee earner if there is still no response; schedules (days and whether emails are sent) configurable per firm with safe core defaults (`enabled: false`, `sendEmails: false`); chasing stops immediately when a quote is accepted, declined or expired, an engagement letter is signed, requested money is received, or an item is withdrawn/cancelled; implemented through one generic chasing mechanism ([ADR 0042](../decisions/0042-generic-communication-chasing-mechanism.md)).<br>3. **B21 demo upgrade (amends Risk `R7`):** Convert the demo tenant's existing PMS and retainer figures **in place** via migration `0027` rather than re-seeding the demo; re-seeding is only a fallback if the automated conversion check fails, and only with the owner's approval at deploy time ([ADR 0041](../decisions/0041-pms-money-as-integer-pence.md)).<br>4. **No sending mailbox on demo:** Outbound emails remain queued in the tenant outbox (`public.email_outbox` + `public.email_outbox_attachments`) without live delivery; provisioning a sending mailbox stays a section 8 manual task (blocker for live sending, not work). WP3 owner spot checks verify queued message, recipient, and PDF attachment (Admin outbox inspection UI raised as Open Question 1). |
| 26 Nov 2026 | **WP3 plan-review revisions (`R817`–`R825`) & owner answers (`Q1`–`Q9`):**<br>1. **Outbox viewer & demo provider (`Q1`, `Q9`, `R823`):** Build the **Administration → Email Outbox** viewer in `S1-06` behind `admin:access` + MFA (`listOutboxMessagesForAdminAction`, `getOutboxMessageForAdminAction`, `GET /api/admin/outbox/[id]/attachments/[ordinal]`); add nullable `matter_id`, `quote_id`, and `enquiry_id` onto `public.email_outbox` in `0028` so SQL queries filter directly with `buildMatterHiddenFromViewerSql` (Admin not exempt), audit every message open (`view`) and attachment download (`download`), and expose zero CDD values (`R812`). Set `client-not-a-law-firm/config/environments/demo.json` `integrations.email.provider` to `"disabled"` in the **`S1-06` build** so queued emails stay `'pending'` and readable in the viewer; re-enabling live sending is a section 8 task.<br>2. **Levers 1 & 2 (`Q2`, `R825`):** Confirmed; deferred items logged as `B34` (Release N+1 contract migration dropping the 20 deprecated float PMS columns), `B35` (interactive Admin editors for engagement wording, chasing schedules, and money-on-account settings), and `B36` (enquiry merge fields for non-engagement templates), with `WorkTypesAdminPanel` Price Transparency using plain multi-line textareas. Revised WP3 estimate: **`7.75–9.0` days** (inside §5a's `7–9` day budget).<br>3. **Chasing, receipts, work types, offline quotes & wording (`Q3`–`Q7`, `R818`):** Chase schedule fixed at **7, 14 and 21 days** uniformly for engagement letters, quotes, and money on account, with chase email idempotency keys changed to `chase:<chaseId>:step:<n>`; receipt recording (`money_on_account:record_receipt`) restricted to Finance, Partner, and Managing Partner; `requireFundsOnAccount: true` enabled on the 9 demo work types (8 Dispute Resolution + Residential Conveyancing); `"Record as sent offline"` retained as secondary quote button; draft demo wording approved with one sentence added to the Client Care complaints term pointing to the Legal Ombudsman.<br>4. **Evidence downloads & bank audit (`R817`, `R824`):** Evidence downloads ignore any request `purpose` and branch strictly on stored `evidence_artifacts.purpose` with uniform opaque refusal; every CDD evidence path requires stored `purpose = 'cdd'`. `saveMoneyOnAccountConfigAction` enforces MFA and logs masked old/new sort code & account number (last 2 digits only).<br>5. **Funds-on-account gate rule (`Q8`, `R822`):** Gate passes only when at least one non-cancelled, non-draft request exists, every such request is `received`, and (where an agreed payment-on-account amount is set on the matter's costs or converted source quote) total unreversed receipts across non-cancelled, non-draft requests are at least that agreed amount; reversing a receipt after opening does not reopen the gate.<br>6. **B21 `0027` hardening (`R819`–`R821`, `payload_json` suggestion):** `R816` resolves active status IDs via `systemKey` in repository read options with zero `matter_status.*` literals and computes `isLegacyCmiIncomplete` for every row regardless of viewer permissions; `payload_json` monetary fields are read as SQL text via `poundsToMinorUnits` (not converted in `0027`); `0027` `afterUpSql` runs independent round-trip (`< 0.005`), per-column total (`<= 1p/row` tolerance, count/difference-only logging), and row/non-null count checks; rollback adopts **option (b)** (rolling the app back after `0027` runs `0027` down, and re-running `0027` up re-does the backfill). |
| 26 Nov 2026 | WP3 ADRs 0041–0043 accepted; build in two parts with a review checkpoint after S1-12 and S1-06. |
| 28 Nov 2026 | **WP4 planning owner decisions (1–4):** WP3 merged (`develop` `cd64a46`, PRs `#84`–`#87`). `P14` added. (1) New slice **S1-14** ("Split the WP3 services out of `services.ts`", behaviour-preserving refactor) added as the first slice of WP4, before `S1-09`, following the PR bot's findings on `#85` and `#87`. (2) `S1-14` includes moving the money on account panel out of `MatterProfileClient.tsx` into `MatterMoneyOnAccountPanel.tsx`. (3) `S1-14` adds a line-count guard on `src/server/services.ts` with a baseline that can only shrink. (4) WP4 becomes `S1-14`, then `S1-09`, with an updated estimate of **5½–7 days** (was `4–5`). |
| 29 Nov 2026 | **WP4 plan-review owner decisions (5–13, `R884`–`R897`, [ADR 0044](../decisions/0044-information-barriers.md)):**<br>5. **Client barriers cascade:** A barrier on a client `person` or `organisation` hides that client's matters, enquiries, quotes, CDD and register records, client documents, and PMS client figures via both `client_id` and `additional_client_ids_json`.<br>6. **Firm employees can't be `person` targets:** Active and former employees are refused as `person` targets with a named error (`BARRIER_EMPLOYEE_TARGET_FORBIDDEN`); staff confidentiality uses HR staff matters (`ADR 0014`) with an optional barrier on the matter.<br>7. **Strict barrier roles:** Only `risk_compliance` and `managing_partner` hold `barrier:view` and MFA-gated `barrier:manage`. `admin` holds **neither**; Administration may show a masked active-barrier count only.<br>8. **Governance vs self-denial:** A non-denied `barrier:manage` manager not on a barrier's allow-list may administer its governance metadata while protected target titles stay masked; anyone on a barrier's `deny` list cannot view, change, or lift that barrier regardless of permissions (`SELF_DENIAL_OVERRIDE_FORBIDDEN`).<br>9. **Single compliance approver:** The user recording a barrier may also be its approver, while the form also allows naming another eligible approver.<br>10. **SharePoint folders on barriered matters:** Omit `policy.restrictedMatter.groups` and unallowed team members (`ADR 0019 §5`); pure HR staff matters keep their `ADR 0014` / `ADR 0019` oversight groups.<br>11. **Trim levers 1 and 2 rejected (`R893`):** Removed without cutting scope (no `B37` or `B38`).<br>12. **Split `S1-09` into two slices (`S1-09a`, `S1-09b`):** **`S1-09a`** (barrier core, required `ViewerBarrierContext`, 4-rules-to-1 convergence, matter barriers, `~3.5–4` days) and **`S1-09b`** (`person`/`organisation`/`document` targets, client cascades, `R897` preview UI, `~2.5–3` days); both stay in Stage 1. WP4 becomes `S1-14, S1-09a, S1-09b` (**`8–9` days**), shifting Stage 1 exit by about `2` days (`~6–7` weeks total).<br>13. **Leaver reassignment (`services.ts:2962–2969`):** Never adds the new owner to any barrier allow-list; raises a Risk & Compliance task when a moved barriered matter transfers to an unallowed owner (keeping the new owner blocked until resolved), while existing staff-matter `restrictedAccessUserIds` behaviour without a barrier stays unchanged. |
| 29 Nov 2026 | **WP4 plan-fold owner decisions (14–17, `R898`–`R903`, [ADR 0044](../decisions/0044-information-barriers.md)):**<br>14. **[ADR 0044](../decisions/0044-information-barriers.md) Accepted (`29 Nov 2026`):** `ADR 0044` status changed to **Accepted** with review findings `R898`–`R903` folded in (`R898`: lifting the last active `'migrated_ethical_wall'` barrier on a non-staff matter clears `restricted_access_user_ids_json` in the same TX and audits previous IDs as the sole exception to barrier code never writing that column, while staff matters retain their list; `R899`: single participant definition across TS, SQL, migration, and SharePoint; `R900`: conflict search and duplicate detection always match barriered records with redacted restricted matches and Risk & Compliance referral; `R901`: `S1-09a` Commit 1 adds `ViewerBarrierContext`, `NO_BARRIERS_SYSTEM_CONTEXT`, repo and migration without changing signatures, and Commit 3 switches all `102` call sites and adds the guard in one commit; `R902`: `0031` rollback maps `'dropped_barrier'` outbox rows to `'dropped_allowlist'` rather than deleting them; `R903`: Administration PMS Links shows masked `"N records linked to matters you can't see"`).<br>15. **Leaver reassignment tasks & enquiries (`S1-09a §3.4`, `ADR 0044 §3.3`):** Open tasks and enquiries on a barriered matter move to the new owner along with the matter, remain hidden from the new owner until Risk & Compliance decides (with `R894` blocking reminders), and the Risk & Compliance task states how many tasks and enquiries moved **as a count only**.<br>16. **Per-file SharePoint barriers (`R896`):** Recorded solely as a known limit on row `33` (`docs/roadmap/feature-list.md`); no new backlog item.<br>17. **Named participants (`R899`):** Responsible partner, supervising partner, lead fee earner, and team members (one TypeScript list + one generated SQL fragment used across SQL, `canAccessMatter`, migration backfill, and SharePoint compiler). **The relationship partner (`relationshipPartnerId`) is not a named participant**; losing their access through the document path is an intended change listed in the `S1-09a` PR notes. |
| 1 Dec 2026 | **WP5 / S1-11 owner decisions (Jon, 1 Dec 2026):**<br>1. **`B25` (rewriting Help articles in plain English) is taken out of `S1-11`:** Move `B25` in `feature-list.md` from `1, in S1-11` to `Later stage (after Stage 1)` with status `Not started`, and remove the `B25` bullet from the `S1-11` row in §5. This does not relax the strict Completed bar: every Completed Stage 1 item still requires a Help article accurately describing current behaviour, and new or changed Help text follows §6.<br>2. **Single post-`S1-11` demo redeploy:** Redeploy the Azure demo once after `S1-11` merges (covering WP3, WP4 and WP5) under a separate owner-authorised prompt prior to the Stage 1 exit review; do not deploy during `S1-11`. |
