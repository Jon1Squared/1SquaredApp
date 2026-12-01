import type { DocArticle } from '../registry';

export const leaversAndReassignmentArticle: DocArticle = {
  slug: 'leavers-and-reassignment',
  title: 'Leavers and record reassignment',
  section: 'people-organisations',
  summary:
    'How employee leaver status is recorded and how open matters, enquiries, tasks, people, and organisations owned by a leaver are safely reassigned with full audit trails and restricted-matter access updates.',
  updated: '2026-12-01',
  body: `
When an employee leaves the firm, their employment status is moved to **Leaver** and any open records they own or supervise can be transferred to an active replacement employee via \`reassignLeaverOwnedRecords\` (\`reassignLeaverOwnedRecordsAction\`).

## Required permissions and validation

- **Dual permission check**: Reassigning records owned by a leaver touches both HR employment state and matter/client ownership. The acting user must hold **both** \`employee:edit_core\` and \`matter:reassign_ownership\` (for example \`managing_partner\` or \`admin\`, or an HR/partner user granted both permissions).
- **Source leaver check**: The source person (\`fromLeaverId\`) must exist in the current tenant and be an actual leaver (\`isLeaverPerson(fromLeaver) === true\`). Attempts to run bulk leaver reassignment against a current active employee or a non-existent ID are rejected with \`FORBIDDEN\`.
- **Replacement employee check**: The target person (\`toEmployeeId\`) must be an active employee selectable in firm ownership dropdowns (\`isSelectableInEmployeeDropdown\`).

## What is reassigned

1. **People (\`TenantPartyRepository\`, \`S0-16\`)**: Non-merged person records where the leaver held \`relationshipOwnerId\`, \`recordOwnerId\`, or \`verificationReviewerId\` are updated to \`toEmployeeId\`.
2. **Organisations (\`TenantPartyRepository\`, \`S0-16\`)**: Non-merged organisation records where the leaver held \`relationshipPartnerId\`, \`recordOwnerId\`, or \`reviewerId\` are updated to \`toEmployeeId\`.
   - **People and organisations protected by an active information barrier**: Reassigning a leaver's barriered client person or organisation **never** adds the new owner to the barrier's allow-list. When the replacement colleague is excluded by that barrier, 1Squared creates a count-only Risk & Compliance review task (with zero confidential names) and includes any blocked items in the unassigned barrier review alert.
3. **Matters (\`TenantMatterRepository\`, \`S0-16\`)**: Matters where the leaver held \`responsiblePartnerId\`, \`supervisingPartnerId\`, or \`leadFeeEarnerId\` are updated to \`toEmployeeId\` with optimistic concurrency (\`R409\`, \`R448\`).
   - **Staff and restricted matters without an active information barrier**: When a reassigned matter is restricted without an active information barrier (\`isStaffMatter\` or non-empty \`restrictedAccessUserIds\`), \`reassignLeaverOwnedRecords\` removes \`fromLeaverId\` from \`restrictedAccessUserIds\`, adds \`toEmployeeId\` without widening access to anyone else, and invokes \`syncMatterLifecycleOnSaveSync\` (\`repermission_in_place\`) so SharePoint/document-store permissions stay aligned.
   - **Matters protected by an active information barrier**: Reassigning a leaver's barriered matter **never** adds the new owner to the barrier's allow-list. Open enquiries on that barriered matter still transfer so enquiry work is accounted for (remaining hidden unless the new owner holds barrier access), while open tasks the new owner cannot see stay unassigned (see step 4), and 1Squared creates a Risk & Compliance review task stating **only the counts** of affected open tasks and enquiries (with no confidential titles or names) so access can be checked deliberately. See [Information barriers & ethical walls](/docs/information-barriers).
4. **Open tasks (\`TenantTaskWorkflowRepository\`, \`S0-17a\`)**: Open tasks assigned to the leaver are checked against any active information barrier or restricted access rule covering linked matters, clients, enquiries, quotes, key dates, and generated documents. Where the replacement colleague has access, the assignment transfers to them cleanly; where they are blocked, the leaver is removed and the task stays unassigned and is counted in the unassigned barrier review alert so it cannot become stranded out of sight.
5. **Open enquiries (\`TenantIntakeQuoteRepository\`, \`S0-17a\`)**: Only open enquiries (\`isEnquiryOpen(e)\`) assigned to the leaver are reassigned to \`toEmployeeId\`, matching \`findRecordsOwnedByLeavers\`. Closed or converted enquiries keep their historical assignee.
6. **Employee employment and sensitive HR retention (\`TenantHrAndRbacRepository\`, \`S0-17b\`)**: Employment contracts, payroll details, and special-category HR records are protected against cascading hard deletion (\`R413\`) so statutory HR retention records cannot be deleted prematurely, updates to \`firmWorkEmail\` synchronise active contact addresses (\`R410\`) in the same transaction, and payroll/sensitive sections remain omitted from bulk snapshots until revealed on demand via \`revealEmployeePayrollAction\` / \`revealEmployeeSensitiveRecordAction\` (see [Employee records, payroll & sensitive HR](/docs/employee-records)).

## Per-record audit trail

- \`reassignLeaverOwnedRecords\` writes **one audit entry on each moved record** (\`person\`, \`organisation\`, \`matter\`, \`task\`, and \`enquiry\`) recording the reassigned role(s), the previous owner (\`fromLeaverId\`), and the new owner (\`toEmployeeId\`), in addition to the summary audit entry on the leaver's person record, committing all PostgreSQL \`people\`, \`organisations\`, \`matters\`, \`tasks\`, \`enquiries\`, and \`audit_entries\` updates in a single tenant transaction (\`S0-16\`, \`S0-17a\`, \`S0-17b\`).
`,
};
