import type { DocArticle } from '../registry';

export const engagementLettersArticle: DocArticle = {
  slug: 'engagement-letters',
  title: 'Engagement letters, follow-ups & Email Outbox',
  section: 'documents-dms',
  summary:
    'How to send Client Care letters with PDFs attached, review queued emails and attachments in Administration, manage automatic reminders, upload signed copies to unlock the opening gate, and send Non-Engagement letters.',
  updated: '2026-12-07',
  body: `
This guide explains how **Client Care & engagement letters**, automated follow-up reminders, signed-copy uploads, **Non-Engagement letters**, and **Administration → Email Outbox** work across matters and enquiries.

## 1. Sending a Client Care letter from a matter

On any **Prospective** or **Active** matter (**Overview** tab), the **Client Care & engagement letter** panel lets an authorised user generate and queue a Client Care letter email with its PDF attached:

1. Check or update the **Recipient email** and **Recipient name** (pre-filled automatically from the instructing contact, client record, or originating enquiry).
2. Add an optional **Covering note** if you wish to include extra context for the client.
3. Click **Send Client Care letter**.
4. 1Squared generates a Client Care PDF using your firm’s configured standard terms, scope of work, fee information, and complaints procedure (including escalation to the Legal Ombudsman), attaches the PDF to an outbound email, records the dispatch history on the matter, and moves the matter’s engagement letter status to **Sent** with a server-stamped sent date.

- **Attachment size limit:** Outbound PDF attachments are capped at **3 MB** total per email so client mail servers accept them reliably.
- **Permanent record & real delivery status:** Every sent Client Care and Non-Engagement letter is also recorded automatically in the **Correspondence** tab (linking directly to the stored PDF in **Documents** without duplicating it) with live delivery statuses that never show **Sent** while queued or turned off. See [Correspondence log (automatic email logging)](/docs/correspondence-log).
- **No backwards movement:** Engagement letter status only moves forwards (from **Drafting** to **Drafted**, **Sent**, and **Signed & returned**). Once a letter is **Sent** or **Signed & returned**, editing the matter cannot move the status backwards.

## 2. Reviewing queued and sent emails in Email Outbox

Anyone with access to **Administration** — by default **System Administrators, Managing Partners and Partners** — once they have verified multi-factor authentication can open **Administration → Email Outbox** to inspect queued, sent, and blocked outbound emails across the firm:

- **Safe demonstration mode:** When outbound email delivery is paused on an environment (such as a demonstration deployment without an active sending mailbox), sent letters are still generated cleanly as PDFs and remain visible here in **Pending** status so reviewers can confirm recipient addresses, wording, and attached files without sending external email.
- **Strict matter and enquiry visibility:** Users opening Email Outbox only see emails linked to matters, quotes, and enquiries they are permitted to access. Restricted or ethically walled matters hidden from that user never appear in Email Outbox lists, message inspections, or attachment downloads.
- **Audit trail:** Opening a message with **Inspect** and downloading an attached PDF each write an entry to the firm’s audit log without changing the message’s delivery state.
- **Status filter & stopped reminders:** Use the status filter to list **Pending**, **Sent**, **Dropped (allow-list)**, **Dropped (information barrier)**, **Dropped (chase stopped)**, or **Failed permanent** emails. Reminder emails cancelled because chasing stopped are listed as **Dropped (chase stopped)**, and messages stopped by an active information barrier are listed as **Dropped (information barrier)**.
- **Configuration summary:** Below the Email Outbox table, a read-only **Engagement & automated chasing settings** summary shows your firm’s active reminder timing and whether standard Client Care and Non-Engagement wording is configured.

## 3. Automated follow-ups and stopping reminders

If your firm has turned on engagement reminders, sending a Client Care letter starts an automated follow-up schedule:

1. **First reminder (7 days after sending by default):** Queues a polite reminder email to the recipient asking them to return a signed copy.
2. **Second reminder (14 days after sending by default):** Queues a second reminder email if the letter is still unsigned.
3. **Fee-earner escalation task (21 days after sending by default):** Creates an open follow-up task assigned to the matter’s active fee earner (or supervisor, partner, or team lead permitted to access the matter) so the team can contact the client directly. If no authorised owner is available — for example, on a restricted matter where permitted staff are unavailable — the panel displays **Follow-up needs an owner** and records an audit entry instead of disclosing the matter to an unauthorised person.

- **When follow-up needs an owner:** If no fee earner or partner permitted to access the matter is available to receive the escalation task, the panel displays **Follow-up needs an owner**. Add an authorised fee earner or partner to the matter and choose **Retry follow-up** to create the escalation task, or choose **Stop chasing** if reminders are no longer required.
- **When follow-up stops after repeated errors:** If automated sending or task creation fails repeatedly across separate days, reminders pause and the panel displays **Follow-up stopped after repeated errors**. Once the underlying issue is fixed, choose **Retry follow-up** to clear the error count and resume the schedule, or send a fresh Client Care letter.
- **Automatic stop:** Uploading and recording a signed engagement copy, or closing, archiving, or deleting the matter, stops active reminders immediately and cancels any follow-up reminder email already queued for sending.
- **Manual stop:** While reminders remain active or awaiting an owner, authorised users can click **Stop chasing** on the **Client Care & engagement letter** panel to halt further reminders immediately and cancel any queued follow-up email.
- **Re-sending starts a fresh schedule:** Sending a fresh Client Care letter later starts a clean reminder cycle for the new dispatch without colliding with earlier stopped reminders.

## 4. Uploading a signed copy to unlock the opening gate

Marking an engagement letter as signed requires attaching proof of the client’s acceptance:

1. On the **Client Care & engagement letter** panel, go to **Record signed Client Care letter**.
2. Choose a clean **PDF, JPEG, or PNG** copy of the client’s signed letter (or photograph of the signed page), add an optional **Verification note**, and click **Upload signed copy & mark signed**.
3. The uploaded file goes through a basic security screen (which does not replace your firm’s antivirus tools), locks the signed status to **Signed & returned**, stamps the signed date, stops any active reminders, and satisfies the **Signed engagement letter** check on the **Matter opening checklist & gate**.
4. Once recorded, a **Download signed copy** link appears in the panel header for users permitted to view matter documents (including Finance staff for accessible matters, whilst Client Due Diligence identity documents remain strictly restricted to Client Due Diligence viewers).

## 5. Sending a Non-Engagement letter from an enquiry

When an active enquiry is closed as **Declined** (for any reason other than *Client went elsewhere*) or **Referred out**, 1Squared raises a **Send non-engagement letter** follow-up task automatically:

1. Open the closed enquiry and scroll to the **Non-Engagement letter** card.
2. Confirm or enter the enquirer’s **Recipient email** and **Recipient name**, then click **Send Non-Engagement letter**.
3. 1Squared selects wording tailored to the close reason (conflict of interest, outside our expertise, not viable, referred out, or general close), explicitly confirms that no solicitor–client relationship has been formed and warns about statutory time limits without revealing confidential conflict details when declined for conflict, generates a PDF attachment in Email Outbox, and closes any open **Send non-engagement letter** task as **Done** automatically.
`.trim(),
};
