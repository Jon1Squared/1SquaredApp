import type { DocArticle } from '../registry';

export const documentGenerationArticle: DocArticle = {
  slug: 'document-generation',
  title: 'Document generation, precedent templates & approval workflow',
  section: 'documents-dms',
  summary:
    'How to author .docx precedent templates, map Field Catalogue placeholders, approve template versions with separation of duties, generate merged documents, restrict generated documents with barriers, and review template usage.',
  updated: '2026-12-01',
  body: `
1Squared includes a built-in **Document Generation & Precedent Management** engine that merges live client, matter, party, fee earner, and financial data into Word (\`.docx\`) templates while enforcing role-based field permissions, restricted-matter controls, and two-person template approval.

## 1. Generating a document from a Matter or Client record

Users with permission to generate documents can create letters, attendance notes, and precedent documents directly from any accessible Matter, Organisation, or Person record:

1. Open the **Documents** section on the record and select **Generate Document**.
2. **Choose an Active Template**: The template picker automatically filters templates by context (matter versus client), practice area, work type, client type, and your assigned roles. Templates that reference financial merge fields require permission to view finance figures.
3. **Select Recipient & Counterparty**: Choose which linked party populates the recipient and counterparty placeholders.
4. **Complete Prompted Fields**: Fill in any template-specific prompted inputs (text, dates, currency amounts, yes/no toggles, or choice lists).
5. **Preview & Generate**: Inspect the live field-resolution preview (including any missing-field warnings), choose the output format, and generate the merged document.

## 2. PDF rendering options & fallback behaviour

When generating or previewing a document in PDF format, 1Squared selects the configured converter:

- **PDF converter choice (built-in by default, or dedicated container)**:
  - **Built-in converter (default)**: Renders Word (\`.docx\`) content in process with zero external dependencies. Suitable for standard text, headings, simple tables, and initial deployments without extra compute.
  - **Dedicated container**: Sends merged Word files over internal networking to a dedicated headless LibreOffice Writer container service. Produces high-fidelity layout, typography, complex tables, and page numbering matching desktop LibreOffice Writer, with a **25 MiB** input cap, a **50 MiB** PDF response cap, per-instance concurrency limiting (automatic short retries before returning *"The PDF converter is busy. Please try again in a moment."*), clean cancellation on client upload aborts, timeout cleanup with process termination inside a 60-second request budget, and zero client content in logs.
- **Fallback behaviour (built-in fallback by default, or fail closed)**:
  - When set to fall back to the built-in converter, if the dedicated container is unconfigured, busy, times out, or unreachable, 1Squared falls back cleanly and records a non-content diagnostic warning (never logging document titles, filenames, or content).
  - When configured to fail closed, 1Squared returns a clear status message without crashing the page or leaving partial document, link, or usage records behind.

## 3. Scoped download tokens & access control

Generated documents are stored in your firm’s isolated document storage container and linked to the originating Matter or Client record, while all template, version, generated document, link, usage, and configuration records live exclusively in the firm’s isolated database. In non-live demo environments a local file-system container may be used, whereas live deployments require per-tenant cloud blob storage and refuse to start otherwise.

- Viewing generated document metadata requires permission to view generated documents (**Document view**) and access to the underlying Matter or Client record (including restricted-matter access or allow-list membership on restricted staff matters, and subject to any active information barriers on the matter, client, or generated document itself). Roles with Document view access but without template view permission can still see generated documents linked to accessible matters on the Matter or Client Documents tab (template definitions and Field Catalogue metadata remain omitted unless template view permission is also held). Generating new documents requires both document generation permission and template view permission.
- **Direct barriers on generated documents vs uploaded files:** An information barrier targeting a specific generated document hides that generated document across document lists, search results, and downloads for excluded colleagues without hiding its parent matter or SharePoint folder. Individual files uploaded straight into a matter's SharePoint folder follow that folder's matter-level permissions rather than per-document barriers. To restrict a single uploaded file, put a barrier on the matter.
- **Attachment size limit:** Outbound PDF attachments are capped at **3 MB** total per email. See [Quotes, Price Transparency & automated follow-ups](/docs/quotes-and-pricing) for quote PDF downloads, emailing quote PDFs, and frozen Price Transparency snapshots, and [Correspondence log (automatic email logging)](/docs/correspondence-log) for how outbound emails and PDFs are logged permanently.
- **Client Care Letters & engagement status:** When a Client Care Letter is generated from a Matter (either from the Overview modal or the Documents tab), 1Squared automatically advances the matter's engagement letter status to **Drafted** (and records an audit entry without needing a manual status update) whenever the user has permission to edit the matter and the letter has not already progressed to **Drafted**, **Sent**, **Sent to client**, **Signed**, or **Signed & returned**. Financial merge fields resolve from the matter's validated costs snapshot (retaining legacy stored snapshots as read-only fallbacks for older matters). Missing fee-earner charge-out rates, estimates, balances, or zero/not-required payment-on-account amounts stay unset rather than defaulting to zero or fabricated figures, so required placeholders fail closed and optional placeholders render blank without printed \`£0.00\` amounts or dangling payment wording. See [Engagement letters, follow-ups & Email Outbox](/docs/engagement-letters) for sending generated Client Care and Non-Engagement PDFs, automatic reminders, uploading signed copies, and inspecting queued emails in **Administration → Email Outbox**.
- Downloading a generated file requires download permission. 1Squared issues a short-lived, signed download token bound to your firm, user account, document, and storage location, and verifies both the token signature and your live permissions before streaming the file.
- Deleting a generated document requires delete permission and is recorded in the audit log.

## 4. Authoring templates & the Field Catalogue

Template authors with template view and template build permissions can create and update templates under **Administration → Document Templates**:

- **Canonical Field Catalogue**: Placeholders use \`{{ group.field | filter }}\` syntax (for example \`{{ client.name }}\`, \`{{ matter.reference }}\`, \`{{ feeEarner.fullName }}\`, \`{{ financial.feeEstimate | currency }}\`, or \`{{ date.today | date:"d MMMM yyyy" }}\`).
- **Firm Contact Details:** Document headers and footers can reference the firm’s email address and website (\`{{ firm.contactEmail }}\` and \`{{ firm.website }}\`) populated from your firm settings (with older branding fields kept as fallbacks when firm contact details are unset, or blank strings if neither is configured).
- **Automatic Placeholder Extraction**: Uploading a \`.docx\` file extracts all placeholders across the document body, headers, and footers, automatically maps known Field Catalogue keys, and highlights any unmapped placeholders before submission.
- **Portable Template Packages**: Templates and their placeholder mappings can be exported and imported across environments (**dev**, **test**, **training**, **live**) as schema-validated template packages.

## 5. Approval workflow & separation of duties

To prevent unreviewed precedent changes from reaching fee earners, template versions follow a strict lifecycle (**Draft** → **Pending approval** → **Active** → **Superseded** / **Retired**):

1. A template builder submits a draft version for approval (requiring all placeholders to be mapped).
2. A reviewer with template approval permission and a multi-factor authenticated sign-in session reviews the version in the **Approval Queue**.
3. When strict separation of duties is enabled, the approver must be a different person from the author who created or submitted the draft version.
4. Approving a version promotes it to **Active** and supersedes the previous active version. Reviewers with approval permission can also roll back to a prior approved version or retire a template.

## 6. Template usage reporting

- Users with template usage viewing permission can inspect aggregate 30-day and 90-day generation counts, output format breakdowns, low-use retirement candidates, and blocked-field diagnostics.
- Viewing per-user generation breakdowns requires both per-user usage permission and the firm-level user-detail reporting setting to be enabled.
- Updating ordinary document generation settings requires template-build or role-configuration management permission, whilst changing document permission defaults or approval workflow safeguards requires role-configuration management or system administration permission; every settings change requires multi-factor authentication and validates all configured document permission keys against the firm schema.

## Audit trail

Template uploads, submissions, approvals, rejections, retirements, rollbacks, imports, generated documents, deletions and settings changes each write a firm audit entry in the same database transaction as the change. If the audit entry cannot be saved, the change is not saved either. Audit entries are append-only.
`,
};
