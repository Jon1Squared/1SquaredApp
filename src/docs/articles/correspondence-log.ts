import type { DocArticle } from '../registry';

export const correspondenceLogArticle: DocArticle = {
  slug: 'correspondence-log',
  title: 'Correspondence log (automatic email logging)',
  section: 'documents-dms',
  summary:
    'How outbound client emails and attachments are logged permanently against matters, enquiries, and quotes with live delivery statuses, privacy controls, and safe PDF downloads.',
  updated: '2027-01-01',
  body: `
Every client-facing email sent from 1Squared is now recorded automatically in the **Correspondence** tab on the relevant **Matter**, **Enquiry**, or **Quote**. The record stays permanent even after the temporary Email Outbox clears old message content.

## 1. What is logged automatically

Whenever someone sends a client-facing email from 1Squared, the correspondence entry is written in the **same database transaction** as the outbound email across all six client routes:

- **Enquiry emails** sent from an enquiry record (now linked directly to the enquiry)
- **Fee quotes** (sent from an existing quote, saved and sent, or revised and sent)
- **Client Care & engagement letters**
- **Non-engagement letters**
- **Money on account requests**
- **Automated follow-up emails** (chases for quotes, client care letters, and money on account requests), recorded with the **firm name as sender** and the system chase actor rather than blaming the last editor

> **When logging begins:** Automatic correspondence logging starts from deployment onwards. Emails sent before this feature was switched on are not imported into the log.

## 2. Plain delivery statuses

The **Correspondence** tab shows the real delivery outcome kept automatically up to date by the database whenever the outbound Email Outbox changes state:

| Status shown | What it means |
|---|---|
| **Waiting to be sent** | Queued in the Email Outbox (including emails waiting for a retry) |
| **Sending** | Currently being handed to the email provider |
| **Sent** | Confirmed delivered to the email provider (any earlier retry error code is cleared) |
| **Not sent: blocked by the email allow-list** | Stopped because the recipient address is not on this environment's allow-list |
| **Not sent: information barrier** | Stopped by an active information barrier before sending |
| **Not sent: chase stopped** | Cancelled because the underlying chase was stopped before sending |
| **Failed** | Permanent delivery failure after retries ended |
| **Logged** | Recorded entry with no outbound email delivery step |

When outbound email is turned off in an environment (for example on a demonstration system), the **Correspondence** tab displays a clear notice and queued items stay marked **Waiting to be sent**. They are never shown as **Sent**.

## 3. Attachments and safe downloads

- **Client Care and non-engagement PDFs** link directly to the existing stored document in **Documents** without making a duplicate copy.
- **Quote and money on account PDFs** are stored safely in the tenant's correspondence storage area **before** the database transaction begins. If the transaction fails or the send is a repeat of one already queued, the temporary file is deleted automatically. If storing the PDF fails, the email is not sent.
- **Downloads:** Authorised users with document view or download permission can download attached PDFs using short-lived scoped links that enforce safe download headers (\`Content-Disposition: attachment\`, \`X-Content-Type-Options: nosniff\`, \`Cache-Control: no-store\`). Each link is tied to the signed-in user who requested it. Any missing, hidden, expired, or cross-tenant link returns the same plain "not found" answer.
- **Money on account bank details:** To keep sensitive details out of page payloads, the message text stored in the correspondence log masks sort code, account number, and IBAN so only the last two characters are shown, and shows the BIC as \`[redacted]\`. The attached PDF keeps the full bank details for users who are allowed to view money on account.
- **Entry limit:** Each **Correspondence** tab displays up to 100 entries. When more than 100 entries are visible to you, the tab shows the message *"Showing the 100 most recent entries."* This check only counts entries you are allowed to see.
- **Demonstration storage note:** On a demonstration site using local file storage (\`local-fs\`), stored correspondence PDFs live on the application replica's disk and may not survive a redeployment. Live deployments use per-tenant cloud storage.

## 4. Permissions, barriers, and privacy

No new user permission was added for the correspondence log. Visibility uses the same rules as the underlying records:

- You must be allowed to see the linked **Matter**, **Enquiry**, or **Quote** (including staff-matter restrictions and information barriers).
- Linked clients and organisations are recorded on each entry so a later information barrier on a client hides the entry straight away.
- Category permissions apply automatically:
  - **Quote** and **Quote follow-up** entries require \`quote:view\` (so legal secretaries and enquiries staff can see quotes they handle).
  - **Money on account** and **Money on account follow-up** entries require \`money_on_account:view\`.
  - **Costs update** entries require \`finance:view_matter\`.
  - All other categories follow the parent record's visibility.
- **No hints about hidden entries:** If you cannot see an entry, there is no count, gap, or message suggesting that it exists.
- **Permanent records:** Correspondence entries and attachment rows cannot be edited or deleted directly through the application role. Matters with logged correspondence cannot be deleted.

## 5. How this compares with Documents and SharePoint

| Store | Purpose |
|---|---|
| **Correspondence log** | Permanent chronological timeline of client communications and real delivery outcomes |
| **Documents list** | Generated 1Squared documents such as Client Care letters and non-engagement letters |
| **SharePoint correspondence folder** | Collaborative Microsoft 365 working files |

## 6. Enquiry retention anonymisation

When an **unconverted** enquiry is anonymised (either by the daily scheduled job or from the web app button):

- Enquiry emails and any linked **unconverted** quotes and quote follow-ups have their subject, summary, body, sender, recipients, linked party IDs, and attachment file names scrubbed. Converted matters and converted quotes are never touched.
- For **non-engagement letters**, the correspondence entry and attachment file name are scrubbed, while the stored document row, its PDF file, and the dispatch record are left alone because a firm may need proof that it declined to act. Retention policy for those stored letters and unconverted quotes is tracked as backlog item \`B50\`.
- Quote and money on account PDF files are queued for deletion after the transaction commits. If a local file is not reachable from the running container, it is recorded honestly as unavailable on local disk (never falsely marked deleted) and retried automatically at the start of every anonymisation run.
`,
};
