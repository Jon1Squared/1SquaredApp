import type { DocArticle } from '../registry';

export const homeAndProfileScreensArticle: DocArticle = {
  slug: 'home-and-profile-screens',
  title: 'Home panels, profile compliance statuses and empty states',
  section: 'getting-started',
  summary:
    'How role-based Home panels, matter intake and compliance cards, and person and organisation compliance displays derive their values from stored records and show honest empty states when a module or screening integration is not yet connected.',
  updated: '2026-12-31',
  body: `
1Squared displays only stored, tenant-scoped records and practice management system (PMS) figures on every workspace screen. Product screens never fall back to invented client names, hard-coded figures, or fabricated compliance statuses.

## 1. Role-based Home panels and empty states

Each role’s Home page renders a configurable set of panels (\`data-panel-id\` from \`src/domain/homeConfig.ts\`). Every panel follows one of two patterns:

1. **Data-driven panels** compute their rows and summary metrics from the signed-in user’s accessible matters, enquiries, quotes, tasks, key dates, sign-offs, and (where permitted by \`finance:view_matter\` or \`finance:view\`) PMS financial records. Examples include:
   - **\`todays_outcomes_and_conversion\`**, **\`enquiries_and_conversion_by_practice_area\`**, and **\`referral_sources_this_month\`**: count visible enquiries received in the current \`Europe/London\` calendar month (\`receivedAt\`, \`formatLondonDateIso\`, \`computeEnquiryDashboardMetrics\`) by status (\`Converted\`, \`In contact\`, \`Declined\`, \`Referred out\`, \`No response\`, and open/unassigned) and calculate conversion and channel totals from those current-month enquiries, with **\`enquiries_and_conversion_by_practice_area\`** and **\`pt_enquiries_month\`** filtered to the partner’s team practice areas and teams (\`filterEnquiriesForPracticeAreasAndTeams\`, where the user’s teams include active teams they belong to via \`memberIds\` or lead via \`leadIds\`; showing \`No practice area set\` / \`—\` when the user has neither).
   - **\`key_dates_and_deadlines\`** and **\`upcoming_completions_and_filings\`**: list upcoming key dates and milestones on accessible matters ordered by due date.
   - **\`conflict_checks_awaiting_decision\`** (and the **\`rc_conflicts_pending\`** headline card): use \`isMatterConflictCheckAwaitingDecision\` to count and list accessible matters whose \`conflictCheckRecord.status\` is \`Referred\` (or, when \`conflictCheckRecord\` is absent, whose legacy \`conflictCheckStatus\` maps to \`Referred\` via \`conflictStatusPillFromLegacy\` and \`conflictDecision\` is \`null\`).
   - **\`matter_openings_in_progress\`** (and **\`ls_matter_openings\`**) and **\`overdue_compliance_tasks_by_team\`**: resolve in-progress matter statuses (\`prospective\`, \`cmi_incomplete\`) and compliance/onboarding task types (\`conflict_check\`, \`complete_matter_opening\`) strictly by \`systemKey\` via \`valueBySystemKey\` (\`isMatterOpeningInProgress\` and \`computeMatterOpeningChecklistProgress\` in \`src/domain/matterOpeningRecord.ts\`, and \`isComplianceOrOnboardingTask\` in \`src/domain/tasks.ts\`).
   - **\`matters_needing_partner_attention\`**, **\`high_risk_matters_and_pep_register\`**, and the **\`rc_high_risk_matters\`** headline card: flag or list open matters whose stored \`riskRatingId\` is **High** or **Critical** (\`isHighOrCriticalRiskRating\` / \`HIGH_RISK_RATING_IDS\`, matching \`risk_rating.high\` and \`risk_rating.critical\` or \`systemKey\` \`'high'\` / \`'critical'\`), while noting on \`high_risk_matters_and_pep_register\` that PEP and sanctions watch screening is not yet available.
   - **\`enquiries_conversion_and_pipeline\`** and **\`ec_callbacks_due\`**: \`computeEnquiryDashboardMetrics\` calculates the first-contact SLA-met percentage over enquiries that have been contacted (comparing the earliest \`contactLog[].at\` timestamp against \`firstContactDueAt\`) or are already overdue (comparing \`firstContactDueAt\` against the real \`nowIso\` instant), so uncontacted enquiries that are not yet due do not inflate the SLA percentage and later follow-up calls do not mask an on-time first contact, and shows \`—\` when no enquiries have been evaluated yet. \`ec_callbacks_due\` (\`callbacksDueTodayCount\`) counts open uncontacted enquiries (\`contactLog.length === 0\`) due today in \`Europe/London\`.
   - **\`callback_sla_queue\`**: lists all open enquiries ordered by \`firstContactDueAt ?? receivedAt\` and marks an open enquiry \`SLA overdue\` only when \`contactLog.length === 0\` and its due timestamp is in the past (\`isDueTimestampOverdue(e.firstContactDueAt, nowIso, todayIso)\`), matching \`overdueSlaCount\`.
   - **\`wip_ready_to_bill\`**, **\`disbursements_and_invoices_to_log\`**, and **\`disbursements_awaiting_billing\`**: list unbilled WIP and disbursements from the PMS across accessible matters (gated on \`finance:view_matter\` or \`finance:view\`), showing a neutral \`No estimate\` label on \`wip_ready_to_bill\` when a matter has no fee estimate.
   - **PMS period labels**: all PMS financial panels and headline cards (\`fe_hours_month\`, \`my_time_and_wip\`, \`mp_fees_ytd\`, \`mp_cash_month\`, \`cash_collection_vs_target\`, \`firm_financial_pulse\`, \`performance_by_department\`, \`team_workload_and_utilisation\`, and \`utilisation_and_realisation_by_grade\`) derive their month and year labels from the PMS extract \`asAtDate\` (or show \`—\` / \`PMS as-at date unavailable\` when missing or invalid) and display \`PMS as at <date>\` (\`formatPmsAsAtLabel\`).

   - **\`undertakings_and_file_reviews\`** and **\`complaints_incidents_and_breaches\`**: list active undertakings, scheduled periodic file reviews, open complaints, and SRA breaches from visible register records in \`TenantRegisterRepository\` (respecting restricted-matter access and linking straight to \`/registers?record=...\`), falling back to neutral empty states when no open records exist.
   - **AML & CDD queue**: displays active client-level **Client Due Diligence** records that are in progress or due for review (including overdue checks) across clients the signed-in user is permitted to inspect (excluding hidden employee-client records for non-permitted viewers).
   - **Shortened Home lists, exact totals and “View all” links**: Home task, enquiry, sign-off, and pending high-risk opening panels load the most urgent or oldest items first so important work is never pushed out:
     - **Tasks** (team tasks for supported fee earners, waiting on client, unassigned team tasks) are ordered earliest due first.
     - **Enquiries** (unassigned, awaiting fee earner, team queue, callback SLA queue) are ordered earliest callback deadline (or received date) first.
     - **Sign-offs and pending high-risk matter openings** are ordered oldest first. Pending high-risk matter openings are now loaded directly across the whole register, so older approvals always appear and are counted accurately.
     - **To Do** shows up to 50 tasks and 50 enquiry deadlines for each group (**Overdue**, **Due today**, and **Due tomorrow**), ordered by date, priority, and title, while the badge and overdue count show the exact totals across all matching items.
     - Every headline card, badge, and panel count shows the **exact total** across all items you are permitted to see. Whenever a panel shows fewer items than the total, it displays **“Showing X of Y”** alongside a **View all** link to the matching tab: team/unassigned tasks open \`/tasks?tab=team\` (or \`/tasks?tab=all\` if you have no team); your enquiries open \`/enquiries?tab=mine\`; firm-wide enquiry queues open \`/enquiries?tab=open\`; team enquiry queues open \`/enquiries?tab=team\`; sign-offs open \`/registers?type=sign_off\`; and high-risk openings open \`/registers?type=high_risk_opening\`. If you do not have access to open a register, Home omits the link and shows all of your pending items instead.
     - **Draft enquiries on Home vs Enquiries tabs**: Home’s open enquiry totals include your own **Draft** enquiries (other people’s drafts are always hidden). The **Enquiries** list tabs (\`open\`, \`mine\`, \`team\`) leave drafts out, so a total on Home may be slightly higher than the list tab if you have drafts in progress.

2. **Empty-state panels for upcoming modules**: Where a register or workflow is scheduled for a later roadmap stage — the Risk & Compliance AML pending summary card, the Documents & Correspondence panels (including Legal Secretary letters & documents), the Risk & Compliance SRA breaches card, and the firm risk and exceptions register — the panel remains in the layout and renders a neutral empty state (*"Not yet available"*) with no positive status badge rather than invented rows or a fake *"0 pending"* / *"0 items"* badge.

Action buttons on Home and profile screens only appear when they perform a real server action or navigation (such as opening a record, recording a task, or downloading a CSV export). Prototype toast-only buttons are not shown.

## 2. Matter Intake & compliance card

On a matter profile (**Overview** tab), the **Intake & compliance** card is derived from the matter’s stored fields via \`resolveMatterIntakeComplianceRows\`:

| Row | Source fields on the matter | Shown when populated | Shown when not yet recorded |
| --- | --- | --- | --- |
| **Conflict check** | \`conflictDecision.outcome\`, \`conflictDecision.decidedAt\`, \`conflictCheckDate\` | \`Conflict check cleared\` (or the recorded outcome) with the decision date | \`Conflict check not recorded\` (\`—\`) |
| **Client due diligence** | Client due diligence completion status and recorded date | Verified with completion date | Current status label, or Not recorded |
| **Engagement letter** | \`engagementLetterSignedAt\`, \`engagementLetterStatus\` | \`Engagement letter signed\` with the signed date (or status \`Signed & returned\`) | \`Engagement letter\` with the stored status (such as \`Drafted\`, \`Sent\`, or \`Signed & returned\`), or \`Not recorded\` |
| **Matter risk assessment** | Server-scored risk assessment (\`overallRisk\`, \`completedQuestions\`, \`totalQuestions\`) | \`Matter risk assessment (<Low/Medium/High> risk)\` with \`<completed>/<total> answered\` | \`Matter risk assessment (Not started)\` with \`0/<total> answered\` |

## 3. Person and organisation compliance displays ("Sanctions & PEP: Not checked" and conflict checks)

On person and organisation profiles, the **Compliance** card is derived from the record’s stored verification and conflict-check fields (\`resolvePersonComplianceDisplay\` and \`resolveOrganisationComplianceDisplay\`):

- **Able to act**: Displays **\`Yes\`** only once both identity/company verification and conflict screening are cleared (with no pending or declined conflict checks); shows **\`Checks pending\`** in a neutral badge when verification or conflict checks have not yet been completed or when a person’s linked matter conflict check is referred and awaiting review (\`Referred\` / \`Potential conflict — escalated\`); and shows **\`Review required\`** when a record is archived or deceased, verification is expired, a person’s linked matter conflict check is declined (\`Declined\`), or an organisation’s stored conflict status is \`Potential conflict\` or \`Conflict – declined\`.
- **Conflict check**: Displays the stored conflict outcome on organisations (or **\`Not checked\`** in a neutral badge when no conflict search has run).
- **ID / Company verification**: reflects the stored verification status (\`Verified <date>\`, \`In progress\`, \`Expired\`, or \`Not verified\`).
- **Sanctions & PEP**: Displays **\`Not checked\`** in a neutral badge on this profile summary until an external sanctions and politically exposed person (PEP) screening provider is connected (tracked under roadmap item 34); authorised staff can record manual watchlist checks on the client’s **Client Due Diligence** panel, which always display as recorded manually, never as screened.
- **Re-check due**: shows the stored \`reviewDate\` on an organisation, or \`Not set\` when no review date has been scheduled.

## 4. Canonical contact personas and matter roles (\`person_role.*\`)

A single canonical **Person** record represents an individual across every context in which the firm deals with them—avoiding duplicate profiles when a commercial contact later instructs the firm personally:

- **Stable persona badges:** Person role badges are stored and matched by immutable \`person_role.*\` keys (\`person_role.client_contact\`, \`person_role.private_client\`, \`person_role.referrer\`, \`person_role.opposing_party\`, etc.) backed by explicit \`systemKey\` metadata across both demo and clean deployments.
- **Automatic role union on instruction:** Linking an existing Client contact as a direct client on a matter save (\`saveMatterRecord\`), enquiry conversion (\`prepareEnquiryConversion\`), or quote conversion (\`prepareQuoteConversionRecord\`) automatically adds \`person_role.private_client\` in the same PostgreSQL transaction whilst keeping \`person_role.client_contact\` and any organisation links intact.
- **Per-matter capacities without bleed:** The same Person can act as direct client (\`CL\`) on one matter, opposing party (\`OP\`) on another, and third-party expert witness (\`TP\`) or neutral mediator (\`NO\`) elsewhere; editing their capacity on one matter leaves all other matters untouched.

## 5. External lookups (Companies House and UK postcodes)

- **UK address lookup**: sends \`POST /api/address-lookup\` JSON requests (never passing postcodes or lookup IDs in URL query strings; \`GET\` returns \`405 Method Not Allowed\`) using the tenant’s server-side Ideal Postcodes key, and presents all matching premises in an explicit picker inside the form or address modal rather than auto-selecting the first premise or copying addresses from other CRM records. When address lookup is not configured or returns no match, the form displays a clear message prompting the user to enter the address manually, and never fills a fabricated street address.
- **Companies House lookup**: until the live Companies House API integration is enabled, searching from the organisation form reports *"Companies House lookup isn't set up"* rather than returning demo company records.

## 6. Self-service notification preferences (Notifications tab)

Every employee can manage how they receive notifications on their own profile (**View my employee profile → Notifications**, or via **Preferences** in the notification bell popover and **Notification preferences** in the account menu, \`/people/<personId>?tab=notifications\`), gated on \`notification:view_own\` and \`notification:manage_own_preferences\` and restricted strictly to their own record:

- **Default delivery across the 13 notification categories:** Urgent categories (**Task assigned to you**, **Task overdue**, **Key date approaching**, **Key date escalation**, **Enquiry assigned to you**, **Approval or sign-off requested**, **Approval request decided**, and **Register review assigned**) send an **Immediate email** by default, whilst routine categories (**Task due soon**, **New task in team queue**, **New comment on a task**, **Register compliance reminder**, and **General notifications**) default to a **Daily digest** sent once on working weekdays (Monday–Friday at 08:00 in your firm’s time zone). All active categories appear in the app by default and keep **Microsoft Teams** alerts optional (off until you turn them on). One future category (**Credit control escalation**) stays hidden until its sender is switched on.
- **Important deadline rules you cannot turn off:** To help make sure critical deadlines are not missed, in-app alerts stay on for **Key date approaching** and **Key date escalation**, and email alerts for **Key date escalation** always send immediately. Those controls appear locked on your preferences page.
- **Choosing your own channels:** For every other channel across the 13 categories, you can turn **In-app** alerts on or off, pick **Immediate email**, **Daily digest (08:00 Mon–Fri)**, **Weekly digest** (on your chosen weekday), or **Off (none)** for email, and opt in to **Microsoft Teams** alerts (which send brief redacted notices with a link back to 1Squared and never include confidential client or matter details).
- **Respecting confidentiality and barriers:** Reminders and alerts are only sent to people allowed to view the related matter, enquiry, quote, key date, or register item. If access changes or an information barrier is added before an alert is sent, that alert is withheld. When a staff member leaves and affected records sit behind an information barrier, Risk & Compliance reviewers receive a simple count-only notice with no record details so they can follow up safely.
`,
};
