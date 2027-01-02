import type { DocArticle } from '../registry';

export const globalSearchArticle: DocArticle = {
  slug: 'global-search',
  title: 'Global server-side search and visibility',
  section: 'getting-started',
  summary:
    'How global search queries PostgreSQL full-text and trigram indexes across ten record types whilst enforcing permissions and restricted-matter rules before ranking or counting.',
  updated: '2027-01-02',
  body: `
The global search bar on **Home** and in the top navigation bar runs live searches directly on the server as you type. The full searchable directory is never loaded into the browser when you open a page.

## 1. Record types indexed

Migration \`0018_tenant_search_indexes_expand\` (extended for correspondence by \`0037_correspondence_manual_and_search_expand\`) enables full-text and trigram search indexing across ten record types in each tenant store:

| Type | Searchable fields | Destination |
| --- | --- | --- |
| **People** | Name, preferred/other names, job title, primary email, active contact emails, ID (excluding merged tombstones) | \`/people/[id]\` |
| **Organisations** | Legal name, trading name, company number, VAT number, client reference, general email, main phone, website, ID (excluding merged tombstones) | \`/organisations/[id]\` |
| **Matters** | Matter number, title, practice area, work type, status, stage, ID (excluding \`O-KEYDATE-STUB\`) | \`/matters/[id]\` |
| **Enquiries** | Reference, name, email, phone, postcode, calling-on-behalf-of, organisation name, practice area, matter summary, ID | \`/enquiries/[id]\` |
| **Quotes** | Quote reference, prospect name, status, fee basis, practice area, ID | \`/quotes/[id]\` |
| **Tasks** | Task reference, title, description, status, ID | \`/tasks/[id]\` |
| **Documents** | Title, file name, document type, output format, template name, generator name, ID (excluding soft-deleted documents) | Linked matter, client, enquiry or quote |
| **Key dates** | Title, category, key date type, status, notes, ID | Linked matter/enquiry or \`/key-dates\` |
| **Registers** | Reference, title, register type, status, ID | \`/registers?record=[id]\` |
| **Correspondence** | Entry ID, subject, summary, attachment file name (trigram/full-text), and first **20,000 characters** of message text (full-text only; ranked on ID, subject and summary for speed). Message text is never shown in results. | Linked matter, enquiry or quote with \`?tab=correspondence&entry=COR-…\` (switches tab even if already on that record, pinned at the top) |

## 2. Matching, ranking and pagination

- **Hybrid matching**: Each search combines exact reference/ID boosts, prefix and natural-language full-text matching, case-insensitive substring matching, and trigram similarity so minor spelling mistakes still surface relevant records.
- **Type facets & pagination**: Users can filter by any of the ten record types using the facet pills inside the search dropdown (displaying per-type counts across permitted matches) and load subsequent pages with **Load more results**.

## 3. Permissions, ethical walls and privacy

All access control executes on the server **before** ranking, counting or pagination—so restricted or unpermitted records never contribute to either search hits or facet totals (and two-tenant isolation tests verify that exact cross-tenant record ID and reference queries return zero hits across tenants, \`R587\`):

- **Staff matters & information barriers**: Staff matters without an active information barrier are visible to people with permission to see restricted matters, named matter partners/supervisors/fee earners/team members, and listed allow-list members. Records protected by an active **information barrier** (whether covering a matter, person, organisation, or generated document) are visible strictly to people on that barrier’s allow-list who are not on its deny-list, even if they have permission to see restricted matters; client barriers cascade to hide that client’s matters, enquiries, quotes, client due diligence records, and linked documents from excluded users.
- **Role permissions**:
  - \`document:view\` is required for documents.
  - \`quote:view\` is required for quotes (and quote amounts in subtitles are hidden unless the user also holds \`finance:view\` or \`finance:view_matter\`).
  - \`keyDatesConfig.enabled\` and \`keydate:view\` (scoped by \`keydate:view_any_team\` vs own active teams via \`resolvePermittedDiaryTeamIds\`) are required for key dates.
  - \`register:view\` or \`undertaking:manage\` is required for register records (users holding only \`undertaking:manage\` see undertakings only).
  - **Correspondence** entries enforce parent record visibility (matter, enquiry or quote), direct person/organisation barriers on linked parties, and category permissions (\`quote:view\` for quotes and quote follow-ups, \`money_on_account:view\` for money on account and follow-ups, and \`finance:view_matter\` — not \`finance:view\` alone — for costs updates). Attachment file names match only when you are allowed to see that attachment.
  - Personal \`Draft\` enquiries remain visible only to their creator or the user who took the enquiry.
- **Privacy-first telemetry**: Global search emits only aggregate timing and result-count telemetry (\`search.global.executed\`) stamped with \`tenantId\` and \`correlationId\`—search query text and record contents are never logged.
`,
};
