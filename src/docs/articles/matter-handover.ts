import type { DocArticle } from '../registry';

export const matterHandoverArticle: DocArticle = {
  slug: 'matter-handover',
  title: 'Handing over matters and responsibilities',
  section: 'people-organisations',
  summary:
    'How to choose between an interactive single-matter handover and a unified leaver handover, including permissions, linked records, confidentiality rules, confirmation tasks, and SharePoint updates.',
  updated: '2027-01-01',
  body: `
1Squared provides two structured handover workflows so ownership changes are always audited, permission-checked, and safe around confidential matters.

## Choosing the right handover

| Situation | Use | What happens |
| --- | --- | --- |
| Reallocating one active matter between colleagues | **Interactive matter handover** (from the matter header) | A colleague proposes the handover, and the named incoming colleague reviews and selects **Accept handover** or **Decline handover**. |
| A colleague is leaving the firm | **Unified leaver handover** (from the leaver's **Works at the firm** tab) | Moves all qualifying open work in one step after a preview and confirmation step, creates a confirmation task for the replacement, and lists remaining HR updates. |

## Interactive matter handovers

1. An authorised colleague opens an active matter and proposes a handover, selecting the role or roles to transfer and an eligible incoming colleague.
2. The incoming colleague must already hold access to the matter and every moving linked record. Interactive handovers never widen information barriers or restricted access lists.
3. The named incoming colleague receives a protected acceptance task. Only that person can select **Accept handover** or **Decline handover**, and ordinary task edit routes cannot alter or claim the task.
4. Accepting moves the chosen matter roles along with qualifying open tasks, quotes, key dates, and register records (keeping approval register owners unchanged and flagging registers the recipient cannot open).
5. If a barrier, restriction, closure, or departure makes an open proposal invalid before acceptance, the proposal is cancelled automatically and its acceptance task is closed.

## Unified leaver handovers

1. Mark the departing colleague as a **Leaver** and open the **Works at the firm** tab on their profile.
2. Review the exact viewer-filtered counts across matters, tasks, enquiries, quotes, key dates, registers, people, and organisations.
3. Select an active **Replacement colleague**, and optionally a **Separate undertakings recipient** if someone else should receive open undertakings.
4. Select **Review and confirm**, then **Confirm and run handover**.
5. Closed, archived, and aborted matters keep their historical ownership fields, while open tasks, key dates, and undertakings on them still move.
6. The replacement receives one open protected confirmation task per leaver and replacement pair, showing live counts of records they can see across any unconfirmed runs together, and selects **Confirm handover** to acknowledge receipt.
7. HR updates reporting lines, approval roles, and team memberships using the **Remaining HR checklist** (returned and shown only to colleagues permitted to read employment details).
8. Any records previously flagged for manual follow-up appear separately from transferable open record counts in the preview.

## Confidentiality and restricted records

- Active information barriers are never widened by either handover workflow.
- On a leaver handover, staff matters about the replacement (or separate undertakings recipient) are held back for Risk & Compliance to arrange a separate interactive handover.
- Both workflows always show the notice *"Records you can't view may also have moved"* and never expose hidden record counts, titles, or client names in replies, tasks, or summaries.

## Background SharePoint updates

Provisioned SharePoint folders affected by a handover are updated using the matter's latest state. On a leaver handover, updates run in the background through a persistent retry queue so temporary SharePoint outages never undo the handover. If an update runs out of attempts, administrators can inspect the error code (with inaccessible matters masked as **Restricted matter**) and select **Try again** from **Administration → Document stores → Access review**.

## Related guides

- [Leavers and record reassignment](/docs/leavers-and-reassignment)
- [Information barriers & ethical walls](/docs/information-barriers)
- [SharePoint document storage & folder permissions](/docs/sharepoint-document-store)
`,
};
