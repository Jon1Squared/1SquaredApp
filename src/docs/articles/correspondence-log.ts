import type { DocArticle } from '../registry';

export const correspondenceLogArticle: DocArticle = {
  slug: 'correspondence-log',
  title: 'Correspondence log (automatic and manual logging)',
  section: 'documents-dms',
  summary:
    'How client emails are logged automatically, how to record older emails, letters, calls, and meetings by hand with attachments, how misfiled entries and refiling work, and how global search covers the log.',
  updated: '2027-01-02',
  body: `
Every client-facing email sent from 1Squared is recorded automatically in the **Correspondence** tab on the relevant **Matter**, **Enquiry**, or **Quote**. You can also add older emails, letters, phone calls, meetings, portal messages, and other communications by hand — including on closed matters.

## 1. Automatic and manual logging

Whenever someone sends a client-facing email from 1Squared, the correspondence entry is written in the **same database transaction** as the outbound email across all six client routes:

- **Enquiry emails** sent from an enquiry record (linked directly to the enquiry)
- **Fee quotes** (sent from an existing quote, saved and sent, or revised and sent)
- **Client Care & engagement letters**
- **Non-engagement letters**
- **Money on account requests**
- **Automated follow-up emails** (chases for quotes, client care letters, and money on account requests), recorded with the **firm name as sender** and the system chase actor rather than blaming the last editor

> **When automatic logging begins:** Automatic correspondence logging starts from deployment onwards. Emails sent before this feature was switched on are not imported automatically, though you can record them by hand using **Log correspondence**.

**Manual entries:** On any Matter, Enquiry, or Quote you are allowed to edit (including closed, completed, archived, or aborted matters), click **Log correspondence** on the **Correspondence** tab. You can record:

- Channel (Email, Letter, Phone, Meeting, Portal, or Other), direction (Inbound, Outbound, or Internal note), and category (filtered to categories you are allowed to see)
- Date and time in **UK time** (cannot be in the future)
- Subject (required, up to 300 characters), optional summary (up to 2,000 characters), and optional plain-text message body (up to 20,000 characters — outside HTML is never rendered)
- Sender (up to 300 characters) and up to 100 recipients (each up to 320 characters)
- Up to **10 attachments** per entry

Manual entries cannot be added to an enquiry that has been anonymised, or to a quote belonging to an anonymised enquiry, and the **Log correspondence**, **Flag as misfiled**, and **Refile** buttons are hidden on those records (and **Flag as misfiled** / **Refile** are hidden on any anonymised entry). Entries logged on a converted enquiry or quote also appear on the linked matter automatically.

If a save reply is lost and you change the details or files before clicking save again with the same open form, 1Squared stops it from silently skipping your change: it keeps the form open with everything you typed, shows a message asking you to copy any changes and check the log, and refreshes the log behind the form.

## 2. Plain delivery statuses

The **Correspondence** tab shows the real delivery outcome kept automatically up to date whenever the outbound Email Outbox changes state:

| Status shown | What it means |
|---|---|
| **Waiting to be sent** | Queued in the Email Outbox (including emails waiting for a retry) |
| **Sending** | Currently being handed to the email provider |
| **Sent** | Confirmed delivered to the email provider (any earlier retry error code is cleared) |
| **Not sent: blocked by the email allow-list** | Stopped because the recipient address is not on this environment's allow-list |
| **Not sent: information barrier** | Stopped by an active information barrier before sending |
| **Not sent: chase stopped** | Cancelled because the underlying chase was stopped before sending |
| **Failed** | Permanent delivery failure after retries ended |
| **Logged** | Recorded entry with no outbound email delivery step (including manual entries and refiled copies) |

When outbound email is turned off in an environment (for example on a demonstration system), the **Correspondence** tab displays a clear notice and queued items stay marked **Waiting to be sent**. They are never shown as **Sent**.

## 3. Attachments, upload limits, and safe downloads

- **Allowed file types for manual uploads:** PDF, JPEG, PNG, HEIC/HEIF, Word (\`.doc\`, \`.docx\`), Excel (\`.xls\`, \`.xlsx\`), PowerPoint (\`.ppt\`, \`.pptx\`), plain text (\`.txt\` — UTF-8, UTF-16 with a byte order mark, or older Windows-1252 text containing characters such as \`£\` or curly quotes; binary files are refused), and email files (\`.eml\`, \`.msg\`; email headers work with or without a space after the colon). Macro-enabled Office files, HTML, SVG, scripts, and executables are refused. When a browser sends an empty or generic file type for \`.eml\` or \`.msg\`, 1Squared works it out from the extension and still checks that the extension, type, and file contents agree.
- **Size and count limits:** Up to **10 files** per entry, up to the firm's configured per-file limit (**10 MB** by default, adjustable up to 25 MB), and **25 MB combined** per request.
- **Basic safety check:** Uploaded files receive a **basic safety check** covering the first 256 KB only. **This is not antivirus**, and it cannot inspect attachments tucked inside an \`.eml\` or \`.msg\` file. Always take care with files received from outside the firm.
- **Opaque safe downloads:** Authorised users with document view or download permission can download attachments via short-lived scoped links enforcing \`Content-Disposition: attachment\`, \`X-Content-Type-Options: nosniff\`, and \`Cache-Control: no-store\`. Email files (\`.eml\` and \`.msg\`) are strictly download-only and are never displayed inside the page. Each link is tied to the signed-in user who requested it.
- **Client Care and non-engagement PDFs** link directly to the existing stored document in **Documents** without duplicating file bytes.
- **Upload failure note:** When saving a manual entry with files fails, 1Squared deletes every file stored for that request. However, if the server process crashes between writing a file and committing the database entry, an unused file can occasionally be left behind in storage.
- **Money on account bank details:** Message text and summaries in the correspondence log mask sort code, account number, and IBAN so only the last two characters are visible, and show BIC as \`[redacted]\`. Attached PDFs keep full bank details for authorised viewers.
- **Entry limit:** Each **Correspondence** tab displays the 100 most recent visible entries. When more than 100 entries are visible to you, the tab shows *"Showing the 100 most recent entries."* Opening an older entry from global search pins it at the top of the tab marked **From search**.
- **Demonstration storage note:** On a demonstration site using local file storage (\`local-fs\`), stored correspondence files live on the application replica's disk and may not survive a redeployment. Live deployments use per-tenant cloud storage.

## 4. Misfiled entries and refiling

- **Entries cannot be edited or deleted.** Once saved, an entry's text, date, sender, recipients, and attachments stay permanently in the record.
- **Flagging as misfiled:** If an entry was filed on the wrong record, click **Flag as misfiled** and enter a reason (at least 5 characters). **Everyone who can see the entry can read this reason.** The misfiled entry — including its text and files — stays permanently visible on the original record, dimmed with a **Misfiled** badge and the reason.
- **Refiling to the right record:** Click **Refile** to place a new copy on the correct matter, enquiry, or quote (either immediately or after flagging). For matters, you can enter either the **matter number** (ignoring spaces and letter case) or the matter ID; if more than one visible matter shares that number, 1Squared asks for the matter ID. You must have edit permission and access to **both** records, plus permission for the entry's category. A refiled copy is always saved as a manual **Logged** entry labelled **Refiled copy** (never shown as **Sent**), with linked parties taken from the **new** record.
- **Privacy on refiled links:** The original entry shows a link to the refiled copy **only** to users who are allowed to see the new copy. Everyone else sees **Misfiled** and the reason with no hint that it was refiled elsewhere. If someone who cannot see the copy tries to refile the entry again (or tries on an anonymised entry), 1Squared shows only *"This entry can't be refiled."*
- **Generated document attachments on refiled copies:** A refiled copy shares the same stored file without duplicating bytes. Generated documents (\`document_ref\`) keep their own access rules, so people who can open the new record may not be able to open an attached generated document. If you cannot see an attachment when refiling, it is omitted silently.

## 5. Searching the correspondence log

Global search indexes correspondence entry IDs, subjects, summaries, attachment file names, and the **first 20,000 characters** of each message body (using full-text search on message text). Text beyond 20,000 characters is not searchable. To keep live search responsive, results are **ranked** by entry ID, subject, and summary; entries matching only inside the message body still appear below matches in the subject or summary. Results show the subject, category, UK date, and any **Misfiled** badge — never message body text. Selecting a result opens the linked record directly at the **Correspondence** tab with that entry highlighted at the top, even if you are already viewing another tab on that record.

## 6. Permissions, barriers, and privacy

No new user permission was added for the correspondence log. Visibility uses the same rules as the underlying records:

- You must be allowed to see the linked **Matter**, **Enquiry**, or **Quote** (including staff-matter restrictions and information barriers).
- Linked clients and organisations are recorded on each entry so a later information barrier on a client hides the entry straight away.
- Category permissions apply automatically:
  - **Quote** and **Quote follow-up** entries require \`quote:view\`.
  - **Money on account** and **Money on account follow-up** entries require \`money_on_account:view\`.
  - **Costs update** entries require \`finance:view_matter\` (holding \`finance:view\` alone is not enough).
  - All other categories follow the parent record's visibility.
- **No hints about hidden entries:** If you cannot see an entry or attachment, there is no count, gap, or message suggesting that it exists.

## 7. Enquiry retention anonymisation

When an **unconverted** enquiry is anonymised (by the daily scheduled job or from the web app button):

- Enquiry emails, manual enquiry entries, and any linked **unconverted** quotes and quote follow-ups have their subject, summary, body, sender, recipients, linked party IDs, attachment file names, and any misfiled reason scrubbed (flagged entries record \`Anonymised\` as the reason). Converted matters and converted quotes are never touched.
- For **non-engagement letters**, the correspondence entry and attachment file name are scrubbed, while the stored document row, its PDF file, and the dispatch record are left alone because a firm may need proof that it declined to act (retention policy tracked as backlog item \`B50\`).
- Shared uploaded files are deleted **only** once no remaining non-anonymised attachment still uses them. Missing local files on \`local-fs\` are recorded honestly as unavailable on local disk and retried at the start of every anonymisation run.
`,
};
