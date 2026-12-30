import type { DocArticle } from '../registry';

export const keyDatesTeamDiaryArticle: DocArticle = {
  slug: 'key-dates-team-diary',
  title: 'The team diary and multi-team compliance oversight',
  section: 'key-dates-limitation',
  summary:
    'Why every key date belongs to a team diary as its backup owner, how to use the Month, Week, and List views, and how compliance users filter across teams.',
  updated: '2026-12-30',
  body: `
A recurring cause of missed deadlines in legal practice is reliance on an individual fee earner's personal inbox or calendar when that person is on leave, unwell, or leaves the firm.

In 1Squared, **every key date belongs to a team diary (\`teamId\`, required)**. The team diary is the institutional backup owner. There is no individual backup owner field because the entire team and its leads share visibility and escalation responsibility.

## Navigating to the Team Diary

Select **Key dates** in the left-hand navigation rail (\`/key-dates\`). This link is visible to every user with the \`keydate:view\` permission.

## Calendar and list views

The Team Diary provides three views backed directly by the server and saved in the page address (URL) so filtered views can be shared or bookmarked:
- **List view**: Displays up to 100 key dates per page (200 maximum) ordered by due date, then critical flag, then ID, with status badges, critical indicators, responsible fee earners, reminder stage status, page controls, and inline **Verify / Reject** buttons for verifiers.
- **Month calendar view**: A 6-week (42-day) monthly grid showing every matching key date in that window (up to 500 dates). If more than 500 key dates fall in the month view, a notice shows the exact total with a direct link to the paged List view for the same date range and filters.
- **Week calendar view**: A 7-day rolling schedule showing every matching key date for that week (up to 500 dates), with the same notice and List link if more than 500 fall in the week.

## Filtering the diary

All filters run on the server before paging and counts, and changing any filter returns you to page 1:
- **Team diaries**: Defaults to the teams you belong to. Clearing every selected team shows all teams you are permitted to see (\`teams=all\` in the page address), with no team button highlighted so the highlighted filters always match the results. Users without \`keydate:view_any_team\` cannot see another team's rows or counts, even by clearing teams or changing the URL. If a saved link names only teams you are not permitted to see (for example, after moving teams), the diary falls back to your default teams with those buttons highlighted; if a link mixes permitted and unpermitted teams, only the permitted ones are queried and highlighted.
- **Date range & quick windows**: Defaults to **All dates** so long-range limitation dates are never hidden. You can choose **Next 30 days**, **Next 90 days**, **Next 365 days**, or enter custom \`Due from\` / \`Due to\` dates. When a window is active, the screen shows how many visible key dates fall earlier or later outside it, with a **Show all dates** button to clear the window. Invalid dates in a bookmarked link (such as \`2026-02-30\` or \`2026-13\`) are safely ignored or fall back to the current month or week.
- **View overdue**: Displays the exact count of open key dates (\`provisional\`, \`awaiting_verification\`, or \`confirmed\`) whose due date is before today, with a direct **View overdue** filter button.
- **Category**: \`limitation\`, \`court_deadline\`, \`contractual\`, \`undertaking\`, \`compliance\`, or \`internal_milestone\`.
- **Status**: Defaults to active open statuses (\`provisional\`, \`awaiting_verification\`, \`confirmed\`), with toggles for \`met\`, \`missed\`, \`waived\`, and \`superseded\`. Clearing every selected status shows all statuses except **Superseded** (\`statuses=all\` in the page address). Superseded dates stay hidden unless you explicitly include **Superseded**.
- **Critical only**: Shows only dates marked \`isCritical\`.
- **Awaiting verification queue**: Isolates dates waiting for second-person verification and displays the exact matching count.

## Multi-team selector for Risk, Compliance & Managing Partners

Users holding the \`keydate:view_any_team\` permission (granted by default to \`risk_compliance\`, \`managing_partner\`, and \`admin\`) see an **All-team compliance selector** at the top of the diary. They can select any combination of teams simultaneously, switch to **Select all teams**, or narrow back to **My teams only**.

## Restricted (staff) matters

Where a matter is marked as a restricted staff matter (\`matter.restrictedAccessUserIds\` is non-empty) or protected by an active information barrier, its key dates are filtered on the server before any rows or counts are calculated:
- Permitted viewers see the key date as normal.
- All other users — even those with \`keydate:view_any_team\` — receive **no entry, no count, and no placeholder** in the Team Diary, Reminders, or Exceptions report.
`,
};
