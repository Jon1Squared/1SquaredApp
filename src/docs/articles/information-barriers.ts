import type { DocArticle } from '../registry';

export const informationBarriersArticle: DocArticle = {
  slug: 'information-barriers',
  title: 'Information barriers & ethical walls',
  section: 'architecture-security',
  summary:
    'How matter, client (person or organisation), and generated-document information barriers protect confidential work, how client barriers cascade across matters and quotes, who can preview, create, and lift barriers with multi-factor authentication, and what happens to conflict checks, folders, notifications, and leavers.',
  updated: '2027-01-01',
  body: `
Information barriers (also known as ethical walls) restrict access to confidential matters, clients (people and organisations), and generated documents so that only explicitly approved colleagues in the firm can see the protected records and their related tasks, key dates, documents, financial figures, notifications, and audit history.

> **What document barriers cover:** Information barriers can protect **matters**, **individual clients or contacts (people)**, **organisations**, and **generated documents** created in 1Squared. Generated-document barriers restrict the generated document itself without hiding its parent matter, and they apply only to documents generated in 1Squared rather than files uploaded directly into SharePoint document folders. **To restrict a single uploaded file, put a barrier on the matter.**

## 1. Who can view and manage information barriers

- **Risk & Compliance and Managing Partners only:** Only colleagues with Risk & Compliance or Managing Partner responsibilities see **Information barriers** in the left navigation rail and can open that screen.
- **Multi-factor authentication (MFA) required for changes:** Signing in normally lets eligible Risk & Compliance officers and Managing Partners review barriers on their screen, whereas previewing impact, creating, editing, lifting a barrier, or merging duplicate parties subject to barriers requires an MFA-verified sign-in session.
- **System Administrators cannot inspect or edit barriers:** System Administrators do not see **Information barriers** in the navigation rail and are refused access if they navigate there directly. Instead, **Administration** shows only a single summary count (**Active information barriers: N**) so technical administrators know barriers exist without seeing confidential client or matter names, reasons, or participant lists.

## 2. Barrier target types and client cascades

You can place an active barrier on four kinds of target on the **Information barriers** screen (choosing records via live barrier-aware search):

1. **Matters:** Restricts the matter, its tasks, key dates, generated documents, audit history, SharePoint folder access, and financial summaries to the barrier's allow-list.
2. **People (external contacts and individual clients):** Protects the person's directory profile, notes, links, negotiated fee rate schedules, associated enquiries and quotes (both before and after conversion to a matter), and **cascades automatically** to every matter where that person is the primary client or a joint client. Anyone who works or has worked at the firm — for example, someone who has had a login, a role, a work email address, a team membership, or an employment record — **cannot** be targeted with a person barrier; put the barrier on the relevant matter instead.
3. **Organisations:** Protects the organisation's profile, notes, links, corporate-group client rate schedules, associated enquiries and quotes, and **cascades automatically** to every matter where that organisation is the primary client or a joint client.
4. **Generated documents:** Restricts a specific document produced by Document Generation (removing it from lists, search results, and downloads for excluded colleagues) while leaving the parent matter and its SharePoint folder visible to the matter team. To restrict a single uploaded file, put a barrier on the matter.

### Previewing client barrier impact and pre-filling the team

Before saving a **Person** or **Organisation** barrier, Risk & Compliance officers and Managing Partners see an **impact preview** showing:
- how many linked matters (as primary or joint client), linked enquiries, and linked quotes will be protected automatically; and
- a suggested **Allow-list** pre-filled with the eligible firm colleagues currently working on those open matters (excluding anyone already blocked on the deny-list).

The preview never reveals restricted titles, client names, or matters hidden from the reviewer by another barrier.

### How to place a barrier on a client

1. Open **Information barriers** from the left menu and select **New barrier**.
2. Enter a non-confidential barrier name, pick a compliance approver, and record the compliance reason.
3. Under **Protected targets**, choose **Client (person)** or **Client (organisation)** in the **What do you want to protect?** drop-down.
4. Search for the client and select them from the results. A summary shows how many linked matters, enquiries and quotes the barrier will cover, and the allow-list is pre-filled with colleagues currently working on those open matters.
5. Review the allow-list and remove anyone who should not have access. Add anyone who must be blocked across overlapping barriers to the deny-list if needed.
6. Select **Create information barrier** to save. The barrier immediately covers the client profile along with their matters, enquiries and quotes.

## 3. Keeping barrier names and reasons non-confidential

Barrier names, compliance reasons, and lift reasons are visible to authorised reviewers on the **Information barriers** screen and in barrier history. **Never enter client names, opposing party names, or sensitive factual details** in a barrier name or reason — use neutral internal reference descriptions (for example, *Project Harbour conflict screen* or *Corporate conflict separation 2026-11*).

Historical ethical walls migrated from earlier matters appear as active barriers with the approver shown as **Migrated, no approver recorded** until an authorised reviewer records an approver when updating the barrier. If a migrated ethical wall has no resolvable employees on its allow-list, the matter stays hidden from everyone until Risk & Compliance adds authorised colleagues to the barrier.

## 4. How allow-lists, explicit denials, and oversight work

Unlike standard employee or staff matters (where senior oversight staff can still inspect the matter when needed, unless an active barrier applies), **an active information barrier overrides senior oversight and staff-matter allow-lists completely**:

1. **Strict allow-list:** Only active firm employees can be named on an allow-list or deny-list, and anyone who is not on an active barrier's allow-list is excluded from the matter, protected client, or generated document everywhere in 1Squared — including Fee Earners, Partners, Finance staff, System Administrators, and even Risk & Compliance officers or Managing Partners who were left off the allow-list.
2. **Explicit deny always wins:** Adding a colleague to the explicit **Deny-list** blocks them everywhere, overriding any allow entry — even if another overlapping barrier on the same matter, client, or document allows them, and even if they are a Managing Partner or Risk & Compliance officer.
3. **No self-denial:** You cannot add yourself to the explicit deny-list of a barrier you are creating or editing.
4. **Masked targets for unallowed reviewers:** If a Risk & Compliance officer or Managing Partner is not on a barrier's allow-list (and is not explicitly denied), they can still see the barrier record on **Information barriers**, with the protected matter, client, or generated document displayed as **Restricted target — outside your allow-list** and without exposing real target names or identifiers. If they are explicitly denied on that barrier, the barrier itself is hidden from them.

## 5. Creating an information barrier from a conflict decision

When reviewing a matter's conflict check and choosing **Information barrier** as the outcome decision:

1. Select an eligible **Compliance approver** (a Risk & Compliance officer or Managing Partner; an eligible reviewer may approve their own barrier).
2. Add the colleagues who may work on the matter to the **Allow-list**.
3. Optionally add anyone who must be blocked across all overlapping barriers to the **Deny-list**.
4. Provide a non-confidential barrier name and compliance reason.

Saving the conflict decision creates or updates the active matter barrier at the same time and displays an **Information barrier** badge in the matter header. Re-saving a conflict decision on the matter can add colleagues to the allow-list, but it never removes existing explicit denials or protected targets — removing a denial or a target is only possible from **Information barriers**. Client and generated-document barriers are created and managed directly from **Information barriers**.

## 6. Conflict checks, duplicate checks, and merging protected records

- **Redacted matches for excluded staff:** If a colleague who is excluded from a protected person or organisation runs a duplicate check that matches that client, 1Squared displays **"Possible duplicate: restricted record, refer to Risk & Compliance"**; on a conflict check, 1Squared still finds the match and shows it only as **Restricted client: refer to Risk** (or **Restricted matter: refer to Risk** or **Restricted enquiry: refer to Risk**), without revealing names, references, dates, contact details, or record links. Excluded colleagues cannot dismiss the warning or merge the record.
- **Merging protected clients or contacts:** Merging duplicate people or organisations that are subject to an active information barrier (whether as the duplicate or the surviving record) requires barrier-management authority and verified MFA, and transfers active barrier targets cleanly onto the surviving record.

## 7. Lifting an information barrier

When a conflict or separation requirement ends, an MFA-verified Risk & Compliance officer or Managing Partner can lift the barrier either from **Information barriers** (selecting **Lift barrier**) or from **Lift restriction** in a protected matter's header (providing a non-confidential lift reason). Lifting removes the active restriction immediately, synchronises connected SharePoint folders, calendar entries, and notification rules for both direct matter barriers and every matter cascaded from a lifted client barrier, and records the action in the audit trail.

## 8. Document folders, notifications, and leaver handovers

- **SharePoint matter folders and uploaded files:** While an information barrier is active on a matter (either directly or cascaded from an active barrier on its primary or joint client), its SharePoint folder breaks permission inheritance and grants access only to the barrier's allowed users, omitting general firm oversight groups. Generated-document barriers apply only to generated documents created in 1Squared; to restrict a single uploaded file, put a barrier on the matter.
- **Queued emails and alerts:** Automated digests, reminders, and queued outbound notifications re-check active matter, client, and document barriers right before delivery so a colleague placed behind a barrier after an alert was queued never receives restricted details.
- **Leaver reassignments:** Reassigning a leaver's work to a new owner **never** automatically adds that colleague to an active barrier's allow-list. Every open task, open enquiry, open quote, open key date, qualifying register record, open or completed matter, and owned client moves to the replacement colleague (with team assignments left unchanged, and closed, archived, and aborted matter headers left untouched), and any protected records remain hidden from them until Risk & Compliance acts. This applies across active matter, client (person or organisation), and generated-document barriers, including open records on matters owned by someone else. Staff matters about the chosen replacement (or about a separate undertakings recipient) are held back only when something on that staff matter would otherwise move — including records linked through a quote, enquiry, or key date — and Risk & Compliance receives an urgent count-only review task to arrange a separate handover. For each blocking barrier, 1Squared creates one count-only review task for **Risk & Compliance** showing only the counts of affected records (never confidential titles or client names). Barrier, staff-matter, and flagged-register review tasks are visible **only** to their assigned reviewers (never to the person who ran the handover, either recipient, or uninvolved colleagues) and never move to a leaving reviewer's replacement; if no primary reviewer is available for a staff-matter or flagged-register task, it falls back to non-excluded administrators, and unassigned alerts never go to conflicted parties. Ordinary task edit and claim routes cannot alter or take these review tasks. Non-privileged runners and recipients only ever see counts of records they are permitted to view, together with *"Records you can't view may also have moved"*. Staff matters about someone other than the recipient without an active barrier keep the normal direct handover. See [Handing over matters and responsibilities](/docs/matter-handover).
- **Interactive matter handovers:** An interactive handover **never** changes restricted access lists (\`restrictedAccessUserIds\`) or information barrier membership in either direction; the incoming colleague must already have access to the matter and every linked record that will move. If a proposed recipient is ineligible for any reason (including a barrier, staff-matter restriction, party conflict, role mismatch, or missing undertaking permission), 1Squared displays the same general refusal message without revealing whether a barrier or hidden record exists (and records \`matter-handover-refused\` on the matter). If an information barrier or access restriction is added while a handover proposal is open (including on an additional client), the proposal is cancelled automatically and its acceptance task is closed with a generic notice and a single generic cancellation audit entry. Handover notes, acceptance responses, preview counts, and item ledgers are shown only to colleagues permitted to view the matter and each linked item (including linked tasks, quotes, and register records). Accepting, declining, or withdrawing returns the same not-found response for unknown proposals and proposals you are not allowed to act on.

## Related guides

- [Quick conflict checks & conflict decisions](/docs/quick-conflict-check)
- [Clients, contacts & matter parties](/docs/clients-and-contacts)
- [Duplicate checks on People and Organisations](/docs/duplicate-checks)
- [Document generation, precedent templates & approval workflow](/docs/document-generation)
- [Quotes, Price Transparency & automated follow-ups](/docs/quotes-and-pricing)
- [Matters, enquiries, tasks & navigation](/docs/matters-enquiries-tasks-and-navigation)
- [Authentication, roles & multi-factor authentication (MFA)](/docs/authentication-rbac-and-mfa)
- [SharePoint document storage & folder permissions](/docs/sharepoint-document-store)
- [Finance data, permissions & PMS links](/docs/finance-data-and-permissions)
- [Leavers & matter reassignment](/docs/leavers-and-reassignment)
`,
};
