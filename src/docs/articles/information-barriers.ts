import type { DocArticle } from '../registry';

export const informationBarriersArticle: DocArticle = {
  slug: 'information-barriers',
  title: 'Information barriers & ethical walls',
  section: 'architecture-security',
  summary:
    'How matter-level information barriers protect confidential client work, who can create and lift them with multi-factor authentication, how allow-lists and explicit denials interact, and what happens during conflict decisions, document-folder updates, and leaver handovers.',
  updated: '2026-11-30',
  body: `
Information barriers (also known as ethical walls) restrict access to confidential matters so that only explicitly approved people in the firm can see the matter, its tasks, key dates, documents, financial summaries, notifications, and audit history.

> **Scope in this release:** Information barriers apply to **matters** only. Support for separate client (person or organisation) barriers and standalone generated-document barriers will be added in a later release.

## 1. Who can view and manage information barriers

- **Risk & Compliance and Managing Partners only:** Only colleagues with Risk & Compliance or Managing Partner responsibilities see **Information barriers** in the left navigation rail and can open that screen.
- **Multi-factor authentication (MFA) required for changes:** Signing in normally lets eligible Risk & Compliance officers and Managing Partners review barriers on their screen, whereas creating, editing, or lifting an information barrier requires an MFA-verified sign-in session.
- **System Administrators cannot inspect or edit barriers:** System Administrators do not see **Information barriers** in the navigation rail and are refused access if they navigate there directly. Instead, **Administration** shows only a single summary count (**Active information barriers: N**) so technical administrators know barriers exist without seeing confidential matter titles, names, reasons, or participant lists.

## 2. Keeping barrier names and reasons non-confidential

Barrier names, compliance reasons, and lift reasons are visible to authorised reviewers on the **Information barriers** screen and in barrier history. **Never enter client names, opposing party names, or sensitive factual details** in a barrier name or reason — use neutral internal reference descriptions (for example, *Project Harbour conflict screen* or *Corporate conflict separation 2026-11*).

Historical ethical walls migrated from earlier matters appear as active barriers with the approver shown as **Migrated, no approver recorded** until an authorised reviewer records an approver when updating the barrier. If a migrated ethical wall has no resolvable employees on its allow-list, the matter stays hidden from everyone until Risk & Compliance adds authorised colleagues to the barrier.

## 3. How allow-lists, explicit denials, and oversight work

Unlike standard employee or staff matters (where senior oversight staff can still inspect the matter when needed), **an active information barrier overrides senior oversight completely**:

1. **Strict allow-list:** Only active firm employees can be named on an allow-list or deny-list, and anyone who is not on an active barrier's allow-list is excluded from the matter everywhere in 1Squared — including Fee Earners, Partners, Finance staff, System Administrators, and even Risk & Compliance officers or Managing Partners who were left off the allow-list.
2. **Explicit deny always wins:** Adding a colleague to the explicit **Deny-list** blocks them everywhere, overriding any allow entry — even if another overlapping barrier on the same matter allows them, and even if they are a Managing Partner or Risk & Compliance officer.
3. **No self-denial:** You cannot add yourself to the explicit deny-list of a barrier you are creating or editing.
4. **Masked targets for unallowed reviewers:** If a Risk & Compliance officer or Managing Partner is not on a barrier's allow-list (and is not explicitly denied), they can still see the barrier record on **Information barriers**, with the protected matter displayed as **Restricted target — outside your allow-list**. If they are explicitly denied on that barrier, the barrier itself is hidden from them.

## 4. Creating an information barrier from a conflict decision

When reviewing a matter's conflict check and choosing **Information barrier** as the outcome decision:

1. Select an eligible **Compliance approver** (a Risk & Compliance officer or Managing Partner; an eligible reviewer may approve their own barrier).
2. Add the colleagues who may work on the matter to the **Allow-list**.
3. Optionally add anyone who must be blocked across all overlapping barriers to the **Deny-list**.
4. Provide a non-confidential barrier name and compliance reason.

Saving the conflict decision creates the active information barrier at the same time and displays an **Information barrier** badge in the matter header.

## 5. Lifting an information barrier

When a conflict or separation requirement ends, an MFA-verified Risk & Compliance officer or Managing Partner can lift the barrier either from **Information barriers** (selecting **Lift barrier**) or from **Lift restriction** in the matter header (providing a non-confidential lift reason). Lifting removes the active restriction immediately, synchronises connected document-folder permissions, and records the action in the audit trail.

## 6. Document folders, notifications, and leaver handovers

- **SharePoint matter folders:** While an information barrier is active on a matter, its SharePoint folder breaks permission inheritance and grants access only to the barrier's allowed users, omitting general firm oversight groups. (Staff matters without an active barrier continue to include oversight groups as normal.)
- **Queued emails and alerts:** Automated digests, reminders, and queued outbound notifications re-check active barriers right before delivery so a colleague placed behind a barrier after an alert was queued never receives restricted details.
- **Leaver reassignments:** Reassigning a leaver's work to a new owner **never** automatically adds that colleague to an active barrier's allow-list. Open tasks and enquiries on a barriered matter move to the new owner so work is not stranded, stay hidden from them unless they already have barrier access, and 1Squared creates a review task for **Risk & Compliance** showing **only the counts** of moved tasks and enquiries (never confidential titles or client names). Staff matters without an active barrier keep the normal direct handover.

## Related guides

- [Quick conflict checks & conflict decisions](/docs/quick-conflict-check)
- [Matters, enquiries, tasks & navigation](/docs/matters-enquiries-tasks-and-navigation)
- [Authentication, roles & multi-factor authentication (MFA)](/docs/authentication-rbac-and-mfa)
- [SharePoint document storage & folder permissions](/docs/sharepoint-document-store)
- [Finance data, permissions & PMS links](/docs/finance-data-and-permissions)
- [Leavers & matter reassignment](/docs/leavers-and-reassignment)
`,
};
