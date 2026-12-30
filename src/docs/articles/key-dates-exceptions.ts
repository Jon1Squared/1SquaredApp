import type { DocArticle } from '../registry';

export const keyDatesExceptionsArticle: DocArticle = {
  slug: 'key-dates-exceptions',
  title: 'Exceptions report (compliance)',
  section: 'key-dates-limitation',
  summary:
    'How risk, compliance, and managing partners monitor all 10 key date exception kinds (9 matter/diary compliance kinds plus the admin data-integrity orphan check) across teams and export audited reports.',
  updated: '2026-12-30',
  body: `
The **Compliance exceptions** tab in the [Key Dates & Limitation Diary](/key-dates) gives Risk & Compliance officers, Managing Partners, and Administrators (\`keydate:view_any_team\`) a real-time view of every key date governance exception across the firm.

## The nine compliance exception kinds (plus admin data-integrity check)

The exceptions engine continuously evaluates open and closed matters against tenant configuration and surfaces every \`KeyDateExceptionKind\` category:

| Exception kind | When it triggers |
| --- | --- |
| \`matter_missing_required_date\` | An open matter is missing one or more \`requiredKeyDateTypeIds\` configured for its matter type (and no \`KeyDateNotApplicable\` record exists). |
| \`verification_overdue\` | A proposed key date has remained in \`awaiting_verification\` for the configured number of calendar days (\`exceptions.verificationOverdueDays\`, default 3) or more. |
| \`critical_date_no_recent_activity\` | A confirmed critical key date is due within 90 days on a matter with no recorded activity in the last 30 days. |
| \`closed_matter_open_dates\` | A closed or archived matter still has key dates in \`provisional\`, \`awaiting_verification\`, or \`confirmed\` status. |
| \`calculated_from_unreviewed_rules\` | An active key date was calculated from a limitation rule set whose \`reviewStatus\` is \`'unreviewed'\`. |
| \`reminder_escalated_unacknowledged\` | A key date reminder stage has escalated (\`escalationLevel > 0\`, without \`lastSkippedReason\`) and remains unacknowledged. |
| \`restricted_matter_no_permitted_assignee\` | A confirmed key date on a restricted/staff matter has no responsible person permitted to access the matter (\`lastSkippedReason: 'no_permitted_assignees'\`); reminder task creation was skipped to prevent disclosure. |
| \`orphan_key_date_missing_matter\` | Admin-only (\`keydate:configure\`) data-integrity exception when a key date references a missing matter record (\`kd.matterId && !matter\`), reporting only the \`keyDateId\`. A matter that exists in the database but is hidden from you is never reported as missing. |
| \`calendar_sync_failed\` | One-way synchronisation to Microsoft Outlook failed (\`lastSyncStatus: 'failed'\`). |
| \`past_due_unresolved\` | A confirmed key date has passed its \`dueDate\` without being resolved as \`met\`, \`missed\`, or \`waived\`. |

## On-screen preview limits, filtering, and audited exports

- **Server-side team and exception-kind filters**: Narrow the report to specific practice teams or specific exception types. Selections are saved in the page URL so counts and views stay consistent across reloads.
- **On-screen display limits**: The tab scans every matching candidate record in batches so late exceptions are never missed, counts all matching exceptions accurately, and shows up to **250** missing-required-date exceptions, **250** closed-matter-with-open-dates exceptions, and **500** other exceptions on screen. When more exist, a banner states the exact total and invites you to narrow filters or export the full report.
- **Restricted (staff) matters**: Exceptions belonging to restricted staff matters or active information barriers are omitted on the server before counting or display unless the viewer is permitted to see the matter.
- **Full audited CSV and JSON exports**: Selecting **Export CSV (Audited)** or **Export JSON (Audited)** exports **every** matching visible exception (never truncated by the on-screen preview limits), applies **both** the active team filter and the active exception-kind filter so the file matches the screen, and writes an immutable \`keydate-export\` entry to the audit log with the full exported count.
`,
};
