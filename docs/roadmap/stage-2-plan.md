# Stage 2 plan: Running the matter

| | |
|---|---|
| Status | **Approved by the product owner, 29 December 2026** (including decisions S2-D1 to S2-D20). Incorporates Antigravity's plan review, checked against the code. |
| Baseline | `develop` at `c3bd5a4` (includes the CI stall fix, PR #97) |
| Backlog | [docs/roadmap/feature-list.md](feature-list.md), items 7–14, B38, B40 and B44 |
| Quality bar | Unchanged. **Completed** means it works end to end, with server-side permission checks, two-tenant tests where data is touched, and an accurate Help article. |
| Evidence | Code checks by Claude Code and Antigravity on 29 December. Slice plans must re-check anything they rely on before building. |

## 1. Goal

Once a matter is open, a firm can run it in 1Squared:
1. plan the work and budget it by phase;
2. never miss a deadline or a task;
3. give undertakings and prove they were discharged;
4. instruct counsel and experts, and control what they cost;
5. keep the client informed about costs;
6. find every letter and email on the matter;
7. hand the matter to someone else without losing anything.

## 2. What the code check found

**Fault to fix first**

| ID | Fault |
|---|---|
| **B44** (High) | **Key date reminders are never emailed to users on default settings.** This includes limitation dates and escalations. The job saves an in-app notification only. The daily digest then marks it as sent, because the user's setting is "immediate". Help says an immediate email is sent. No live client is affected, and demo email is switched off. |

**Where the backlog is wrong**

| Item | Backlog says | The code says |
|---|---|---|
| 12 Undertakings | Not started | **Mostly built.** The register, permission, matter page, reminders and a Risk & Compliance Home panel exist. Missing: a closure check, required discharge evidence, automatic overdue status, a change of owner, a fee earner and partner Home panel, and reminders to the lead fee earner. A missed reminder day is never caught up. |
| 7 Budget | Costs snapshots are immutable | They're overwritten on save. The matter page and the matter form also show six fixed steps, while the firm's stage lists are a seven-stage default plus eight work-type lists of 3 to 11 stages. |
| 14 Costs updates | Estimates can't be revised in the app | They can, but the old figure is lost and the change isn't specifically audited. |
| 13 Transfer | Lists some follow-ups | Also missing: register records (including undertakings), key date responsibility, team membership and quotes all stay with the leaver. Closed matters move too. |
| 9 Tasks | "Due soon" isn't wired up | Nor is "overdue" for ordinary tasks, although users can choose it in their settings. |
| 10 Documents | Needs a live SharePoint connection | Opening files as a user also needs real sign-in tokens and that user's own Microsoft permission. Background folder jobs use the app's own access. Generated documents have no version history. |
| 11 Third parties | Built differently | Only party types and cost presets exist. |

**Constraints**
- `services.ts` is 15 lines below its limit, so new features go in their own modules.
- The email outbox can't be a permanent record: finished emails lose their content and attachments after 30 days by default. Waiting emails are never cleared, so they'd be sent if email were switched on.
- PMS time entries have a free-text activity and no phase code.

**Other faults found by the review**
- Closing a matter from its profile page doesn't make its SharePoint folder read-only. Closing it from the form does.
- Marking a matter Aborted / Lost skips every closure check.
- Emails sent from an enquiry aren't linked to that enquiry.
- Three other places save an in-app notification without queuing its email: a conflict check on a new starter, the team lead compliance reminder, and leaver barrier reviews.

## 3. Exit criteria

**Planning and money**
- **Item 7:** each matter can have a plan of phases with dates and a budget per phase, starting from a work-type template. Budget against actual is shown by phase, with unmatched time shown as "Unallocated". The matter page uses the firm's own stage list.
- **Item 14:** every estimate revision is kept, with who, when and why. Fee earners are prompted when a threshold is passed. A costs update can be sent to the client, and stays on record.

**Deadlines and work**
- **Item 8:** reminders and escalations reach people by email, following their settings (B44). Confirmed key dates appear in Outlook.
- **Item 9:** due-soon and overdue reminders are sent. Supervisors can see tasks by person. Appointments can be recorded against a matter and seen in a personal and team diary.

**Controls**
- **Item 12:** a matter can't be closed, archived or aborted with an open undertaking. Discharge needs evidence. Overdue status is set automatically. Ownership can be transferred.
- **Item 13:** a handover moves everything the person was responsible for, with a handover note, acceptance and audit. A new owner who is a party to the matter, or is kept out by an information barrier, is blocked. A handover never widens a barrier.
- **Item 11:** counsel, experts and agents can be instructed by letter, with fee terms, cost approval and tracked deliverables.

**Documents**
- **Item 10:** each matter has a permanent correspondence log. Client emails sent from 1Squared are logged automatically, and others are added by hand. Generated documents keep their versions. SharePoint folders work against a real Microsoft 365 tenant.

**Platform**
- B40 is fixed, and its allow-list is empty.
- Every new list, search, reminder and email respects information barriers, with two-tenant tests.
- CI's test job takes 15 minutes or less.
- Checks 7.1–7.2 (real email) pass live.
- An end-to-end journey runs from open matter to handover.

## 4. Decisions

S2-D1 to S2-D13 were **accepted by the product owner on 29 December 2026**. S2-D2 was settled the same day: use the existing 1Squared Microsoft 365 tenant.

| No. | Question | Decision | Needed before |
|---|---|---|---|
| S2-D1 | Do we connect to Microsoft 365 in Stage 2? | **Yes, as the last package.** If the tenant isn't ready by then, Stage 2 can still exit with items 8 and 10 Partly built, by decision. | WP5 |
| S2-D2 | Can you provide a test tenant with SharePoint and Exchange, with admin consent? | **Use the existing 1Squared Microsoft 365 tenant,** which the owner says is used only for this project. It already handles demo sign-in, the sending mailbox and Teams alerts. The owner confirmed on 29 December 2026 that SharePoint is available. Only one user is licensed (the owner's own account), so four demo users need Exchange and SharePoint licences before live testing in WP5. | WP5 |
| S2-D3 | How far does email filing go? | A correspondence log: automatic for emails we send, by hand for the rest. No mailbox reading and no Outlook add-in in Stage 2. | WP3 |
| S2-D4 | Does Azure Blob storage come into Stage 2? | **No.** Keep it on the "Before the first hosted client" list. The demo holds invented data only, but uploaded files may not survive a redeployment. | WP3 |
| S2-D5 | Which estimate is the master? | **1Squared's.** The PMS figure is shown beside it, with a warning if they differ. | WP3 |
| S2-D6 | Where do budget phases come from? | A template per work type, set in configuration, starting from the firm's stage list. A mapping table links PMS activities to phases. | WP3 |
| S2-D7 | Do open undertakings block closure? | **Yes, with no override,** the same as key dates. The undertaking must be discharged with evidence, or cancelled with a reason. | WP2 |
| S2-D8 | Must a second person approve a discharge? | **No.** This keeps the existing decision (ADR 0032). The evidence is required and audited. | WP2 |
| S2-D9 | When does a handover take effect? | On acceptance by the new person. For a leaver, it moves straight away and the new owner gets a task to confirm. | WP2 |
| S2-D10 | Who can change a matter's fee earner or partner? | Holders of the existing "reassign ownership" permission. Today anyone who can edit the matter can do it. Applies to opened matters only (see S2-D14). | WP2 |
| S2-D11 | Are costs updates ever sent automatically? | **No.** The system prompts, and a person reviews and sends. | WP3 |
| S2-D12 | How much of a diary do we build? | Appointments linked to matters, with personal and team views. Not a replacement for Outlook. | WP4 |
| S2-D13 | Who approves third-party costs? | The responsible partner, above a limit the firm sets. | WP4 |

**Added after Antigravity's review, and approved the same day**

| No. | Question | Decision | Needed before |
|---|---|---|---|
| S2-D14 | Who does S2-D10 stop? | Legal secretaries, and fee earners without the permission, on **opened** matters. Drafts and prospective matters stay open to anyone who can edit them, because that's how matters are set up. | WP2 |
| S2-D15 | Do the closure checks apply to Aborted / Lost and Completed? | **Aborted / Lost: yes,** the same as Closed. **Completed: no,** it stays editable as agreed at Stage 1 sign-off, but shows a warning if undertakings or key dates are open. | WP2 |
| S2-D16 | Do we add key dates that vary by detailed work type? | **Not in Stage 2.** Key dates already vary by matter type and practice area. Add it to the backlog as B45. | WP1 |
| S2-D17 | Do appointments go to Outlook as well as key dates? | **No, key dates only** in Stage 2. Appointments can use the same connection later. | WP5 |
| S2-D18 | What happens to emails already waiting on the demo? | Cancel them all, with an audit record, before real email is switched on. | WP5 |
| S2-D19 | Should fee earners, supervisors and partners see open undertakings on Home? | **Yes.** Only Risk & Compliance does today. | WP2 |
| S2-D20 | Can someone turn off their key date reminders? | **Not completely.** Today they share the "Task assigned to you" setting, so turning that off would also hide limitation dates. Give key dates their own setting: people can choose how often they're emailed, but the in-app reminder and escalation emails always stay on. | WP1 |

**Decision records to draft (from ADR 0046):** estimate history and phase budgets; matter handover; correspondence log; third-party instructions; appointments. **To amend:** ADRs 0017, 0018, 0022 (section 7) and 0023 for live Microsoft 365; ADR 0035 for key date notifications (S2-D20); ADR 0044 for the handover rule on staff matters; and ADR 0042 if third-party instructions use chasing.

## 5. Slices

One pull request each, on branch `s2-NN-short-name`. **S** is up to a day, **M** a few days, **L** a week or more. Migrations start at `0033`.

| ID | Slice | Items | Size | Depends on |
|---|---|---|---|---|
| [S2-01](slices/s2-01-reminders-that-arrive.md) | **Reminders that arrive.** Fix B44 and the three other places, using the register reminder job as the pattern. Link escalations to their matter, so a barrier added later still stops them. A separate key date setting (S2-D20). Due-soon and overdue task reminders. A start date per firm, so nothing old is sent in a burst. Two-tenant and barrier tests. Correct Help. | 8, 9, B44 | M | – |
| [S2-02](slices/s2-02-backlog-and-stage-lists.md) | **Backlog corrections and the firm's own stages.** Correct the rows in section 2. The matter page and form use the stage list for the matter's work type, matched by ID rather than label, with the default list as the fallback. | 7, 12 | M | – |
| [S2-03](slices/s2-03-faster-ci.md) | **Faster CI.** Split the test run across 3–4 GitHub machines, each with its own PostgreSQL and PgBouncer. One final check that needs every part to pass. Split the two largest test files. Skip database seeding for tests that don't need it. Fail CI on new nested connections. | B38 | M | – |
| [S2-04a](slices/s2-04a-bounded-registers-documents-key-dates.md) | **Bounded page loads: registers, documents and key dates.** Four of the five loaders. Also limit the team diary itself, which loads every visible key date and isn't on the B40 list. | B40 | M | S2-03 |
| [S2-04b-1](slices/s2-04b-1-bounded-home-tasks-enquiries-signoffs.md) | **Bounded page loads: Home (part 1 — tasks, enquiries and sign-offs).** Replace `listVisibleTasks`, `listVisibleEnquiries` and `listVisibleSignOffs` in `loadHomePageData` with SQL aggregates and bounded queries, passing tenant time zone as a parameter, with full 8-role + barrier parity and performance measurements. | B40 | M | S2-04a |
| [S2-04b-2](slices/s2-04b-2-bounded-home-matters.md) | **Bounded page loads: Home (part 2 — matters and closing B40).** Replace `listVisibleMatters` in `loadHomePageData`, empty `B15_TAIL_ALLOW_LIST` (`0`), close B40, verify all 8 roles are no slower and update Help. | B40 | M | S2-04b-1 |
| [S2-05](slices/s2-05-undertakings-and-closure.md) | **Undertakings and closure.** One closure check, used by both routes and run inside the transaction. Covers key dates and undertakings the user can't see, with a message that doesn't reveal them, plus the opening gate (`R957`). Both routes make SharePoint read-only and stop chases. Discharge evidence as its own upload type, automatic overdue status, owner transfer (who gave the undertaking never changes), undertaking catch-up reminders that include the lead fee earner, and Home panels (S2-D19, plus `R1064`). | 12 | M–L | S2-04a |
| [S2-06a](slices/s2-06a-interactive-handover.md) | **Matter handover — permissions and interactive handover.** `S2-D10`/`S2-D14` checks (`config: { rbac }`, empty-role exception), handover note, acceptance, task and email notification, non-leaking barrier/party/role checks, SharePoint and calendar sync, and pending outbox cancellation. Leaves existing leaver handover working. | 13 | M | S2-05 |
| [S2-06b](slices/s2-06b-leaver-handover.md) | **Matter handover — unified leaver handover.** Moves open matters (`closed`/`archived`/`aborted` untouched), tasks, enquiries, quotes, key dates, non-approval registers (including undertakings with `undertaking:manage` recipient check), team membership, confirmation task (`S2-D9`), HR checklist (line manager / supervising partner never auto-moved), persisted SharePoint jobs, and ADR 0044 staff-matter guard & extended count-only R&C tasks. | 13 | M | S2-06a |
| [S2-07](slices/s2-07-estimate-history.md) | **Estimate history.** Every revision kept in pence, with reason and approval. Existing estimates become version 1. Add the PMS comparison. | 7, 14 | M | S2-02 |
| [S2-08](slices/s2-08-phase-plan-and-budget.md) | **Phase plan and budget.** Work-type templates, phase dates and budgets, activity mapping, budget against actual. | 7 | L | S2-07 |
| [S2-09a](slices/s2-09a-correspondence-log.md) | **Correspondence log — core and automatic logging.** Includes `R1151` and `R1152`, tables, permanence triggers on entries and attachments, all six client email routes with real delivery status, existing PDF links, per-category visibility (`R1157`), conversion, merge, anonymisation with tracked blob deletion (`R1155`, `R1158`), and a read-only list. | 10 | M | – |
| [S2-09b](slices/s2-09b-manual-correspondence.md) | **Correspondence log — manual entries, uploads and search.** Manual entries (including closed matters), scanned uploads and safe downloads, misfiled and refiled entries, and global search. | 10 | M | S2-09a |
| [S2-10](slices/s2-10-costs-updates.md) | **Costs updates.** Threshold prompts, a draft for review, sending, and a permanent record. Register the new email type, or the outbox will block it. | 14 | M | S2-07, S2-09b |
| S2-11 | **Third-party instructions.** Letter, fee terms, cost approval, deliverables and reminders. In their own tables, not as a register type: registers hold money imprecisely, allow one due date, and treat a linked person as the client. Joins the handover. | 11 | L | S2-06b, S2-09b |
| S2-12 | **Appointments, diary and supervisor task view.** Joins the handover. | 9 | L | S2-01, S2-04a, S2-06b |
| S2-13 | **Document versions.** Versions sit under the existing document, so its barriers still apply. Old versions can be downloaded after the same access check. | 10 | M | – |
| S2-14 | **Real email on the demo.** Cancel waiting messages with an audit record (S2-D18), switch on, then run checks 7.1–7.2. | 10 | S | S2-01, mailbox confirmed |
| S2-15 | **Outlook calendar.** Key dates only (S2-D17). Fix the five known gaps (R639), then build the real connection. | 8 | M–L | Tenant |
| S2-16a | **SharePoint connection, built offline.** The real connection, tested against simulated replies. Store user tokens encrypted on the server for each firm, never in a cookie, building on the existing encrypted token cache. Move the health record out of the mock (R206). | 10 | L | – |
| S2-16b | **SharePoint live.** A short trial in the tenant to settle the three open ADR 0023 questions, then switch the demo over. | 10 | M | S2-16a, tenant |
| S2-17 | **Journeys, documentation and exit review.** | All | M | All |

## 6. Work packages

| Package | Slices | Estimate |
|---|---|---|
| WP1 Foundations | S2-01, S2-02, S2-03, S2-04a, S2-04b-1, S2-04b-2 | 6–8 days (Complete: 29–31 December 2026, 3 calendar days, PRs #99–#104) |
| WP2 Controls | S2-05, S2-06a, S2-06b | 4–5 days (Complete: 31 December 2026 – 1 January 2027, 2 calendar days, PRs #105, #107 and #108) |
| WP3 Planning, costs and correspondence | S2-09a, S2-09b, S2-07, S2-08, S2-10 | 6–8 days |
| WP4 Third parties, diary and versions | S2-11, S2-12, S2-13 | 5–7 days |
| WP5 Microsoft 365 | S2-14, S2-15, S2-16a, S2-16b | 6–8 days, once licences and consent are in place |
| WP6 Close-out | S2-17 | 4–5 days |

**About 3 working weeks from the start of WP3, not counting any wait for licences or consent.** This revises the original 6–8 working week estimate after WP1 finished in 3 calendar days (estimate 6–8 days) and WP2 finished in 2 calendar days (estimate 4–5 days). It remains a rough estimate, and real Microsoft 365 testing in WP5 may take longer than code-only packages.

**Change from Stage 1:** the owner runs a short live check after each package, not one long one at the end. Stage 1's exit review found four Blocking problems late, and this should catch them sooner.

Everything else in the Stage 1 process stays: slice plans first, one review per package, targeted tests per branch, one full CI run per package, and Help written for firm users.

## 7. Risks

| Risk | What we'll do |
|---|---|
| Licences or consent in the 1Squared tenant are late | It's the last package, and nothing else depends on it. |
| Switching on email sends old queued messages | Review and clear the queue first. The recipient allow-list stays on. |
| Live SharePoint needs wider access than expected | The short trial comes first, and we stop for a decision if it does. |
| A handover exposes a barriered matter, or widens a barrier | S2-06 keeps the ADR 0044 rules, with tests for both kinds of handover. |
| New lists and emails leak barriered matters | Barrier checks and two-tenant tests on every slice. |
| Existing open undertakings suddenly block closure | List them for the firm before turning the check on. |
| Budget by phase looks more exact than it is | Show "Unallocated" time and the date of the PMS data. |

## 8. Out of scope
- Mailbox reading and Outlook add-ins (F4), estimating matter progress (Q2), step-by-step case management (F10), and time and billing.
- Azure Blob storage and the rest of the "Before the first hosted client" list.
- Extra key date settings (F19), and key dates by detailed work type (B45).
- Appointments in Outlook.
- Stage 3 onwards.

## 9. Manual tasks (not for AG or Claude Code)

| Task | For |
|---|---|
| In the 1Squared tenant (SharePoint confirmed available): license at least four demo users (fee earner, partner, Risk & Compliance, administrator) for Exchange and SharePoint, create a test SharePoint site, and grant admin consent when the slice plans list the exact permissions | S2-15, S2-16 |
| Confirm the demo sending mailbox, certificate and recipient allow-list still work. The runbook says they were set up. | S2-14 |
| Approve the demo wording for costs updates and instruction letters | S2-10, S2-11 |
| Run the short live check after each package | All |

Note: WP5 may need a deployed site to test Microsoft 365; settle this when WP5 is planned.

## 10. Notes for slice plans
- **IDs:** the next free fix ID is R1172 and the next free backlog ID is B50.
- **Reserved settings:** `tenant-config-usage.test.ts:518` only accepts `S0-*` or `backlog` markers. Extend it if a slice reserves a setting.
- **In-app setting:** The plan review's suggestion to check in-app preferences on write isn't needed. The page loader already respects it (`pageLoaders.ts:948`).
- **Permissions:** The plan review's slice sizing table lists the likely new permissions and migrations. Each slice plan confirms its own.
- **Small B42 fixes:** do numbers 6, 7 and 9 when a slice already touches those files.
- **B38 leftovers:** the hidden key date check (R957) moves into S2-05. The uncommented `includeRestricted` bypasses stay on the backlog.

## 11. Decisions log

| Date | Decision |
|---|---|
| 29 Dec 2026 | Stage 2 plan (v3) approved by the product owner, including decisions S2-D1 to S2-D20. |
| 29 Dec 2026 | WP1 plan-review decisions approved by the product owner: (1) ADR 0035 amendment (`S2-D20`) accepted once `R1021` (`key_date_approaching` preference backfill in `0033`) is corrected; (2) key date reminders and escalations notify all permitted responsible/escalated people, not just the first; (3) CI runs on pull requests and pushes to `main` and `develop` only (with `workflow_dispatch` for manual runs); (4) no new key date index in `S2-04a`; (5) `S2-04b` split into `S2-04b-1` (tasks, enquiries and sign-offs) and `S2-04b-2` (matters, closing `B40`); (6) demo work types stay unmapped in seed data, and the product owner maps one in Administration during the live check. |
| 31 Dec 2026 | The demo site is not updated until all of Stage 2 is complete. Each slice plan keeps its short owner check, so the checks can be done together after that update. |
| 31 Dec 2026 | WP2 plan-review decisions approved by the product owner: (1) on opened matters, fee earner, responsible partner and supervising partner change only through a handover, except someone with `matter:reassign_ownership` may fill an empty role on the edit form; (2) `S2-06` is split into `S2-06a` (permissions and interactive handover) and `S2-06b` (leaver handover), with `S2-11` and `S2-12` depending on `S2-06b`; (3) undertakings already overdue at first deployment skip reminder emails only (they still become `overdue`, show on Home and block closure); (4) aborting a never-opened matter is deferred out of `S2-05` to backlog `B49`; (5) the closure check is active from deployment day; (6) ADR 0046 and the ADR 0032 and ADR 0044 amendments are Accepted on 31 December 2026 once the plan-review fixes (`R1065`–`R1087`) are applied; (7) the overall Stage 2 estimate stays unchanged and is reviewed after WP2. |
| 1 Jan 2027 | WP3 plan-review decisions approved by the product owner: (1) build order is `S2-09a`, `S2-09b`, `S2-07`, `S2-08`, `S2-10` (`S2-09` split into two slices, `R1164`); (2) fee terms (estimate, agreed cap, fee basis, disbursement estimate, VAT and retainer/POA) are separate from financial performance (WIP, billed amounts, write-offs, `%` used, balances, PMS figures, phase budgets and costs updates) — anyone who can create or edit matters may see and enter fee terms, while financial performance still requires `finance:view_matter` (`R1153`); (3) a new estimate takes effect inside the firm straight away with an "Awaiting client confirmation" badge, whereas a higher agreed cap or fixed fee takes effect only once the client's agreement is recorded (`R1161`); (4) phase plans are created on demand, with a firm option to turn on automatic creation; (5) the correspondence log adds no new user permissions and follows each record kind's existing permission (`R1157`); (6) emails sent before deployment are not imported, and the screen says so; (7) costs update prompts come from one daily job only (no trigger after a PMS import); (8) default thresholds are 75%, 90% and 100%, with fixed-fee and retainer matters skipped unless the firm turns them on; (9) costs updates default to the instructing contact then the client (all joint clients selected by default, billing contact never the default, `R1170`); (10) costs update wording is built with neutral placeholder text, and the product owner approves the real demo wording before the Stage 2 demo check; (11) ADRs 0047 and 0048 and the amendment to ADR 0008 are Accepted on 1 January 2027 once `R1153`–`R1171` are applied; (12) the estimate for the rest of Stage 2 is revised to about 3 working weeks from the start of WP3, not counting any wait for Microsoft 365 licences or consent. |
