import type { DocArticle } from '../registry';

export const keyDatesManagingArticle: DocArticle = {
  slug: 'key-dates-managing',
  title: 'Adding, editing, superseding & recording "not applicable" key dates',
  section: 'key-dates-limitation',
  summary:
    'How to record manual or calculated key dates on matters and enquiries, supersede confirmed dates with a reason, resolve dates, and satisfy matter opening and closure gates.',
  updated: '2026-12-03',
  body: `
Key dates can be captured on **Enquiries** (in the right-hand sidebar of an enquiry) and on **Matters** — both directly on a saved draft matter page and under the **Tasks & Dates** tab once the matter is awaiting opening or open. When an enquiry converts into a matter, all active key dates are automatically carried across.

## Adding a key date

1. Open the **Key dates & limitation** panel on the matter or enquiry.
2. Select **+ Add key date** and choose **Manual date entry** or **Limitation calculator** (see [Using the limitation calculator](/docs/key-dates-limitation-calculator)).
3. Choose the **Key date type**, **Title**, **Due date**, **Team diary** (defaults to the matter's owning team), and **Responsible people** (defaults to the employees listed on the matter).
4. Submit the date:
   - If the matter type (or an unreviewed limitation rule set) requires [two-step verification](/docs/key-dates-verification), the date enters \`awaiting_verification\`.
   - Otherwise, the date enters \`confirmed\` and creates its single linked reminder task.
   - You can also save an early estimate as \`provisional\` while awaiting medical records, contracts, or incident particulars.

## Why key dates are never deleted — superseding a confirmed date

For regulatory and professional indemnity compliance, key dates are **immutable once confirmed** and can never be deleted.

If a confirmed due date changes (for example, following a court order, a standstill agreement, or newly discovered facts):
1. Select **Edit / Supersede** on the confirmed key date.
2. Enter the **New due date** and a mandatory **Reason for superseding**.
3. If the confirmed date is a **calculated** key date:
   - Any calculation payload is re-evaluated on the server against the active tenant configuration; unknown or mismatched \`ruleSetId\` / \`ruleId\` pairs are rejected with \`KEY_DATE_VALIDATION_ERROR\`.
   - Superseding a calculated date to a due date that differs from the calculated date (or superseding a calculated date whose rule set has been removed from configuration) requires the \`keydate:override_calculation\` permission and a mandatory override reason, and writes a \`keydate-override-calculation\` audit entry.
4. The original record is marked \`superseded\` (with \`supersededByKeyDateId\` pointing to the new record), and the new record links back via \`supersedesKeyDateId\`.
5. The existing reminder task is transferred to the new key date — a duplicate task is never created.

## Resolving a key date (Met, Missed, Waived)

When a deadline is satisfied or otherwise concluded:
- **Met**: Completed on or before the deadline (for example, claim form issued and served).
- **Missed**: Passed without completion. Recording a date as \`missed\` requires a mandatory explanation and is logged in the immutable audit trail.
- **Waived**: Waived by agreement or court order. Requires a mandatory reason.

Resolving a key date automatically closes its linked reminder task and updates or removes its synced Outlook calendar event.

## Matter opening gate and recording "Not applicable"

A matter type or practice area can require specific key dates before a matter opens (for example, requiring a primary limitation date before a Dispute Resolution or Employment matter can move to **Open**).

Required key dates can be added, or explicitly marked **Not applicable** with a mandatory reason, directly from the matter page while the matter is a draft or awaiting opening in **Prospective**. They are enforced when the matter moves to **Open** — submitting a matter that will remain in **Prospective** while other opening checks are completed is never blocked by missing key dates, and the opening checklist lists any missing key-date types before you click **Open matter**.

## Matter closure gate

When \`blockClosureWithOpenDates\` is enabled for a matter type, the matter cannot be closed or archived while any key date remains \`provisional\`, \`awaiting_verification\`, or \`confirmed\`. Every date must first be resolved as \`met\`, \`missed\`, or \`waived\`.
`,
};
