import type { DocArticle } from '../registry';

export const leaversAndReassignmentArticle: DocArticle = {
  slug: 'leavers-and-reassignment',
  title: 'Leavers and record reassignment',
  section: 'people-organisations',
  summary:
    'How to record an employee as a leaver, review the open records you can see, hand over active work in one step to a colleague, confirm receipt, and update the remaining HR checklist.',
  updated: '2027-01-01',
  body: `
When a colleague leaves the firm, mark their employment status as **Leaver** on their profile and use the **Leaver handover** panel on the **Works at the firm** tab to move their open work to an active colleague in one step.

For a full comparison of single-matter handovers and leaver handovers, see [Handing over matters and responsibilities](/docs/matter-handover).

## Who can run a leaver handover

Running a leaver handover requires permission to edit core employee details and permission to reassign matter ownership. Both the person leaving and the chosen replacement are rechecked when the handover runs:

- The source colleague must already be saved as a **Leaver**.
- The replacement colleague (and any separate undertakings recipient) must be an active employee.
- If the leaver owns open undertakings that can move, the recipient chosen for undertakings must hold permission to manage undertakings.

Only one handover for the same leaver can run at a time. If another handover is already running, wait for it to finish and try again.

## What moves automatically

- **Open and completed matters:** Responsible partner, supervising partner, lead fee earner, team membership, relationship partner, and record owner roles move to the replacement colleague.
- **Open tasks, enquiries, quotes, and key dates:** Open items assigned to the leaver move to the replacement, even if they sit on someone else's matter, have no matter, or sit on a closed matter.
- **Client and contact ownership:** Ownership and reviewer roles on non-merged people and organisations move to the replacement.
- **Registers:** Non-approval registers (such as complaints and due diligence) move only when the replacement holds permission for that register type; otherwise they are left unchanged and flagged for manual reassignment, and Risk & Compliance receives a count-only review task (visible only to its assigned reviewers). Approval registers keep their owner so approval history remains intact, so only a pending approver assignment counts as transferable in the preview. Any records previously flagged for manual follow-up appear separately from transferable open counts.
- **Pending internal messages:** Pending internal emails (including digests) and Teams messages addressed to the leaver are cancelled so they are never sent after departure. Client-facing messages and messages already being sent are left alone.

## What stays unchanged

- **Closed, archived, and aborted matters:** Their own ownership fields remain untouched so historical records stay accurate. Any still-open tasks, key dates, or undertakings on those matters still move so nobody is left responsible for orphaned work.
- **HR reporting lines and team memberships:** Line manager, supervising partner, timesheet approver, holiday approver, onboarding buddy, and team membership records are never moved automatically. Colleagues allowed to view employment records see a **Remaining HR checklist** both before and after the handover.

## Protecting confidential and staff matters

- **Information barriers:** Reassigning a leaver's work never adds the replacement colleague to an information barrier's allow-list. Protected items move and stay hidden from the replacement until Risk & Compliance reviews a count-only review task. See [Information barriers & ethical walls](/docs/information-barriers).
- **Staff matters about the replacement:** A staff matter about the chosen replacement (or about the separate undertakings recipient) is never handed over to them automatically — including single open tasks or undertakings on a staff matter owned by someone else. Risk & Compliance receives a count-only review task so an eligible colleague can arrange a separate handover.
- **Non-disclosing counts:** The preview, result, confirmation task, and audit summary only ever show counts of records the viewer is allowed to see, and always display the notice *"Records you can't view may also have moved"*.

## After the handover

- **Confirmation task:** The replacement colleague receives one open protected confirmation task for each leaver and replacement pair, showing live counts of the records they can see across every unconfirmed handover between those two people. Repeated runs reuse that open task. Opening it and selecting **Confirm handover** records receipt for all of them. If that replacement later leaves, the confirmation task is closed rather than moved.
- **Separate undertakings recipient:** When open undertakings move to a separate colleague, that colleague receives a non-confidential notification with no matter or client details.
- **SharePoint folder updates:** Provisioned matter folders are queued for background permission updates (up to four at a time). If SharePoint is temporarily unavailable, updates retry automatically in the background without undoing the handover. Administrators can inspect updates that run out of attempts under **Administration → Document stores → Access review** and select **Try again** once resolved.
`,
};
