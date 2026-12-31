import type { DocArticle } from '../registry';

export const registersEngineArticle: DocArticle = {
  slug: 'registers-engine',
  title: 'Configurable registers and undertakings',
  section: 'getting-started',
  summary:
    'How the Configurable Registers Engine manages undertakings, complaints, SRA breaches, periodic file reviews, partner sign-offs, tenant custom registers, extension hooks, and automated due/review reminders.',
  updated: '2026-12-31',
  body: `
The **Registers** workspace (\`/registers\`) provides a single, configurable per-tenant engine for regulatory and practice registers, persisted per tenant (\`0017_registers_engine_expand\`, \`TenantRegisterRepository\`) with full state-transition history across both \`/registers\` and the Home partner sign-off queue (\`approveSignOff\`, \`discussSignOff\`, and \`flagMatterWriteOff\`), single-allocator \`SO-\` reference numbering, reminder deduplication, and same-transaction audit logging.

## 1. Built-in register types and direct undertaking creation

1Squared ships six built-in register types (alongside any custom registers configured for your practice, such as periodic file reviews):

| Key | Label | Initial Status | Creation & Governance |
| --- | --- | --- | --- |
| Sign-Off | Sign-Off | Pending approval | Supports write-off sign-offs raised through **Flag write-off**; moves through **Pending approval** → **Discussing** → **Approved** or **Rejected** with concurrent-edit protection, no self-approval, approver notifications, and aligned approvals across **Sign-offs & approvals waiting on you** (on the Partner, Managing Partner, and Administrator Home screens) and **Registers** (where Risk & Compliance officers and Supervisors act). Partners, Managing Partners, Risk & Compliance officers and Supervisors approve write-offs; a System Administrator can approve one only in an emergency where no specific partner has been assigned, and this is recorded |
| High-Risk Opening | High-Risk Opening | Pending Partner approval | Created automatically when a prospective matter rated **High** or **Critical** is submitted (not created manually in **Registers**); enforces sequential approval by an independent **Partner** or **Managing Partner** (not the matter’s lead fee earner or responsible partner) followed by a different **Risk & Compliance** officer with no administrator bypass, moving to **Rejected** if declined or **Withdrawn** automatically if downgraded below High or abandoned |
| \`undertaking\` | Undertaking | \`open\` | **Direct creation without two-person approval** (\`approvalRules: null\`): any permitted fee earner (\`undertaking:manage\`) records an undertaking directly as \`open\` and can record variations (\`varied\`), mark overdue (\`overdue\`), reopen (\`open\`), discharge (\`discharged\`), or cancel (\`cancelled\`) |
| \`complaint\` | Client Complaint | \`open\` | Stages from \`open\` → \`investigating\` → \`resolved\` / \`closed\`; supports optional assigned reviewer (\`register_review_assigned\`) |
| \`breach\` | Compliance Breach | \`logged\` | Stages from \`logged\` → \`remediation\` → \`closed\` (requiring \`register:approve\` with no self-approval) |
| Client Due Diligence | Client Due Diligence | In progress | Linked directly to a client Person or Organisation record (managed from client profiles rather than created standalone in Registers); moves through **In progress** → **Recorded** → **Archived** / **Superseded**, tracking verification checklists and security-scanned evidence uploads (see [Client Due Diligence](/docs/client-due-diligence)) |

Undertakings live exclusively in the **Registers** engine rather than the partner sign-off queue (\`SignOffKind\` covers \`write_off\` and \`matter_opening\` only, and historical undertaking records are consolidated into the unified register engine during migration \`0017\`).

## 2. How to record and discharge an undertaking (step by step)

Practising fee earners holding \`undertaking:manage\` can record an undertaking directly from either a **Matter profile** or the firm-wide **Registers** workspace without waiting for partner approval:

### From a Matter profile
1. Open the matter (\`/matters/<id>\`).
2. Click **New undertaking** in the top-right page header, or click **+ New undertaking** on the **Undertakings & registers** card in the **Overview** right sidebar, or open the **Compliance** tab, scroll to **Matter registers & undertakings**, and click **+ New undertaking**.
3. The **New Undertaking** creation form opens pre-linked to that matter. Enter the **Title**, due/compliance deadline (and optional periodic review date), **Recipient / counterparty**, **Terms of undertaking**, and **Given by fee earner** (pre-filled with your own name by default).
4. Click **Create Undertaking**. The undertaking is assigned a \`UND-\` reference and opens immediately in \`open\` status.

### From the Registers workspace
1. Open **Registers** (\`/registers\`) from the left navigation rail. The workspace displays **50 entries per page** (up to 100), with server-side type tabs showing exact counts only for register types and records you are permitted to view (tab counts ignore status and search filters, while the **Entries** total reflects your active filters), server-side status filtering, and server-side search across reference, title, and visible linked matter number or title.
2. Direct links such as \`/registers?record=<id>\` (from Home, search, notifications, and tasks) open the linked record even if it is not on page 1. Hidden records behave identically to missing records. Creating, editing, or changing the status of a record keeps that record selected on screen, even if a \`?record=\` link points elsewhere or the updated record no longer matches the current filter. On the **Undertakings** tab (\`/registers?type=undertaking\`), tick **Open undertakings on matters** to filter across all pages via the web address (\`openMatters=1\`), returning an exact total and applying the same visibility rules as the main register list.
3. Click **+ Record undertaking** in the top-right header.
4. Search for and choose the **Linked matter** using the live matter search picker (or leave firm-wide if appropriate), complete the **Title**, due date, **Recipient / counterparty**, **Terms of undertaking**, and **Given by fee earner**, then click **Create Undertaking**.
5. On an individual **Matter profile** (\`/matters/<id>\`), the **Compliance** tab continues to show **all** visible register entries and undertakings for that matter without paging so open undertaking totals are always complete.

### Varying, monitoring, transferring, or discharging an undertaking
1. Open an undertaking from **Registers** (\`/registers\`) or from the matter's **Compliance** tab (**Matter registers & undertakings**).
2. Use the workflow action buttons on the record detail pane to **Record variation** (requires a comment), **Mark overdue**, **Reopen undertaking**, **Discharge undertaking** (moves to terminal \`discharged\` status), or **Cancel / withdraw** (requires a comment). Every transition is audited with optimistic concurrency protection.
3. **Discharge evidence required:** Discharging an undertaking requires at least one uploaded, virus-scanned discharge evidence file (such as a PDF or Word \`.docx\` document) belonging to that undertaking. Undertakings discharged before this requirement was introduced remain valid.
4. **Immutable giver & owner transfer:** Once an undertaking is created, **Given by fee earner** cannot be changed. To hand responsibility to a colleague, use **Transfer owner** (requires \`undertaking:manage\`; the incoming owner must be active, hold \`undertaking:manage\`, and have access to any linked matter).
5. **Closed, archived, or aborted matters:** You cannot create a new undertaking on, re-link an undertaking onto, or reopen an undertaking on a closed, archived, or aborted matter. Existing undertakings on those matters can still be discharged, cancelled, transferred, or have their due date moved forward.
6. **Automatic overdue status:** When \`register-reminders\` runs each day, any \`open\` or \`varied\` undertaking whose due date has passed (in the firm's time zone) automatically moves to \`overdue\`—even on closed matters. Editing an \`overdue\` undertaking's due date forward to today or later returns it to \`varied\` (if it entered \`overdue\` from \`varied\`) or \`open\`.

## 3. Permissions and role separation (\`undertaking:manage\`)

Access to registers and undertakings is governed by six user permissions and one background job permission:

- \`register:view\`: View register records in \`/registers\`, on Home panels, and on linked matter profiles.
- \`register:create\`: Create new non-undertaking register records (for example complaints, SRA breaches, and file reviews).
- \`register:edit\`: Update metadata and execute non-approval workflow transitions on accessible register records.
- \`register:approve\`: Execute formal approval/decision transitions on register types configured with approval rules (never permitting self-approval). Home-queue approvals via \`signoff:approve\` also enforce these same engine rules through \`transitionRegisterRecordService\`.
- \`register:configure\` (**requires MFA**): Configure firm register overrides, reminder schedules, and custom register types in **Administration → Registers**.
- \`undertaking:manage\`: Create, edit, vary, and discharge undertakings. **Restricted to fee-earning roles (\`fee_earner\`, \`supervisor\`, \`partner\`, and \`managing_partner\`)**—excluded from \`admin\` by default and protected by override escalation guards so non-fee-earning administrators cannot exercise undertaking authority on their own behalf without explicit, authorised role/override governance.
- \`register:run_reminders\` (\`jobOnly: true\`): Reserved exclusively for the unattended \`register-reminders\` background job; never grantable to interactive users or roles.

## 4. Custom firm registers & configuration

Administrators with \`register:configure\` (and verified MFA) can open **Administration → Registers** (\`saveRegistersConfigAction\`) to:

- Enable or disable specific core register types, adjust default reminder lead days (\`defaultDueDaysBefore\`, \`defaultReviewDaysBefore\`, and \`defaultReminderHourLocal\`), or override labels, navigation visibility, reminder schedules, and \`additionalFields\` on built-in types.
- **Core-locked undertaking settings:** The \`undertaking\` register cannot be disabled, its reminders cannot be turned off, and its recipient mode stays locked so undertakings remain tracked. Weakened settings are refused when saving; if an older saved override contains a weakened value, 1Squared ignores it, applies the core default, and logs a warning without breaking reads.
- Add client-specific **custom register types** (custom \`key\`, \`referencePrefix\`, fields, states, transitions, and optional approval rules) validated against \`core/schemas/registers.config.schema.json\` with zero client code in platform core.

## 5. Matter visibility, approvals & notifications

When a register record links to a matter (\`matterId\`), both repository visibility queries and server services enforce \`canAccessMatter\`. Records linked to a restricted staff matter (\`isStaffMatter\`) or ethical-wall matter (\`hasEthicalWall\`) are omitted from lists, detail lookups, Home workspace panels, matter tabs, notifications, and reminder dispatches for any user without matter access.

- **Approval requests (\`approval_requested\`):** Sent via \`pushNotification\` when an approval-governed record (\`sign_off\` or \`breach\`) is created or reassigned to a designated approver.
- **Approval decisions (\`approval_decided\`):** Sent to the record owner when an approver approves, rejects, or requests discussion on a sign-off or approval-governed register record.
- **Review assignments (\`register_review_assigned\`):** Sent when a non-approval register record is assigned to a reviewer or given a scheduled periodic review.

## 6. Extension hooks (executed outside write transactions)

Client extensions declaring \`register:read\` or \`register:write\` in their manifest may subscribe to three extension points:

1. \`register.beforeCreate\`: Runs **before** opening the PostgreSQL write transaction (\`!hasActiveTenantTransaction(ctx)\`), with a \`2000ms\` timeout. Throwing or returning \`allowProceed: false\` blocks creation fail-closed; returned \`enrichedFieldValues\` / metadata are validated and persisted inside the subsequent transaction.
2. \`register.beforeTransition\`: Runs **before** opening the transition transaction; throwing or returning \`allowProceed: false\` aborts the transition before any database write.
3. \`register.afterTransition\`: Runs **after** the PostgreSQL transaction commits; hook errors or timeouts are logged and isolated so committed transitions are never rolled back.

## 7. Automated due & review reminders (\`register-reminders\`)

An unattended scheduled Container Apps Job (\`caj-reg-rem-<env>\`, CLI job \`register-reminders\`) runs hourly (\`0 * * * *\`) under synthetic actor \`system:register-reminders\` with permission \`register:run_reminders\`:

- Inspects open, non-terminal register records (excluding terminal records in SQL) whose \`dueAt\` or \`reviewAt\` matches a configured \`dueDaysBefore\` / \`reviewDaysBefore\` threshold (including overdue day \`0\`), continuing to run on all matters regardless of matter status.
- **Undertaking catch-up and rollout:** For \`undertaking\` records only, if an earlier reminder day was missed, 1Squared catches up to the most urgent stage reached (showing the actual days remaining or overdue) without re-sending an older stage once the urgent stage has already gone. Pre-existing undertakings that were both created and due before the firm's undertaking reminder rollout date skip initial due-date reminder emails (moving the due date forward re-arms reminders automatically; review-date reminders, \`overdue\` status, Home panels, and closure blocks are unaffected). Moving a due date so the same stage comes round again updates the reminder tracking row cleanly without interrupting other register types.
- Filters candidate recipients by \`recipientMode\` (\`owner_and_approver\`, \`owner_only\`, or \`matter_team_and_owner\`), \`register:view\` / \`undertaking:manage\` permission, and restricted-matter access. For undertakings using \`matter_team_and_owner\`, the matter's lead fee earner and the active permitted giver are included.
- Records deduplicated keys in the register reminder state store in the same transaction as in-app notifications (\`kind: 'register_reminder'\`) and the firm audit log, and enqueues immediate outbound email (\`emailFrequency === 'immediate'\`) and opt-in Microsoft Teams activity alerts (\`teamsEnabled === true\`) atomically in that transaction followed by a post-commit outbox drain, guaranteeing idempotency across retries and scheduled sweeps.
`,
};
