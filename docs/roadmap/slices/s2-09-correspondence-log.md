# S2-09: Correspondence log (`10`)

| | |
|---|---|
| Backlog | `10` (*Document and correspondence management*; stays **Partly built** until `S2-13` and `S2-16b`) |
| Decision | Proposed [ADR 0048](../../decisions/0048-correspondence-log.md) and Proposed [ADR 0008 amendment](../../decisions/0008-document-storage-provider-abstraction.md); locked Stage 2 decisions `S2-D3` and `S2-D4` |
| Stage plan | WP3, recommended **first** slice built (carries WP2 follow-ups `R1151` and `R1152` as Commit 1; [stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-09-correspondence-log`, from `develop` |
| Change class | Bug fixes (`R1151`, `R1152`), core storage/repository/SQL visibility, migration `0036`, additive `@platform/core-api` bump, extracted host service, API routes, UI, Help |
| Layer | `core/src/api/`, `core/src/config-engine/`, `core/schemas/`, `core/src/tenancy/`, `src/server/correspondenceServices.ts`, `src/server/services.ts`, `src/server/leaverHandoverServices.ts`, `src/server/informationBarrierServices.ts`, `src/app/api/correspondence/`, `src/components/`, `src/docs/articles/` |
| Size | **M–L** (4–5 days including Commit 1 `R1151` and `R1152`; no split needed) |
| Depends on | None (no dependency on `S2-07` or `S2-08`; unlocks `S2-10` and `S2-11`) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (at `0e062f9`)

- **Six client-facing `email_outbox` writers (complete inventory across `src/` and `core/src/`):** Enquiry (`src/server/services.ts:15519`), quote (`services.ts:20296`, called from 4 paths), client care (`services.ts:39094`), communication chases (`services.ts:39758`), non-engagement (`src/server/engagementServices.ts:598`), and money on account (`src/server/moneyOnAccountServices.ts:835`). Internal notification routes (`src/server/notificationDeliveryServices.ts:658` and `services.ts:35050`) are separate.
- **Missing `enquiryId`:** `sendEnquiryEmailRecord` (`services.ts:15519-15528`) omits `enquiryId`, unlike the other five client routes.
- **Queued is not sent:** Quotes (`services.ts:20319-20336`), client care (`services.ts:39128-39150`), non-engagement (`engagementServices.ts:618-650`), MOA (`moneyOnAccountServices.ts:869-888`), and chases (`services.ts:39772-39792`) record "sent" at queue time. `outboxDrain.ts` later transitions rows to `'sent'`, `'dropped_allowlist'`, `'dropped_barrier'`, `'dropped_chase_stopped'`, or `'failed_permanent'` (`core/src/api/index.ts:2195-2203`) with no projection back to domain tables.
- **Outbox scrubbing and storage categories:** `scrubExpiredOutboxContent` (`core/src/tenancy/outboxRepository.ts:1407-1485`, default 30 days) clears content and deletes `email_outbox_attachments` bytes on terminal rows. `DocumentStorageProvider.putObject` (`core/src/api/index.ts:626`, `core/src/tenancy/blobStorage.ts:190-208`) permits only `'templates' | 'documents' | 'evidence'`. Client care (`services.ts:39066`) and non-engagement (`engagementServices.ts:575-596`) PDFs already exist in `public.documents`; quote and MOA PDFs exist only as inline outbox attachments.
- **File validation and scanning:** `ALLOWED_EVIDENCE_MIMES` (`src/server/services.ts:32721-32741`) allows 11 types (no `.eml`, `.msg`, or `.txt`). `scanBytesForMalwareAndMacros` (`blobStorage.ts:99-116`) and `verifyEvidenceMagicBytes` run before upload. `cdd.maxEvidenceFileSizeBytes` defaults to 10 MiB (max 25 MiB).
- **Lifecycle gaps:** `runEnquiryRetentionAnonymisationForTenant` (`services.ts:16657-16845`) scrubs `public.enquiries` only. `executeMergeInTransaction` (`core/src/tenancy/partyRepository.ts:2905-4040`) repoints 20+ tables but has no correspondence table yet. `finalizeEnquiryConversionToMatter` (`services.ts:16398-16530`) and `finalizeQuoteConversionToMatter` (`services.ts:24020-24115`) do not re-link outbox rows.
- **Saved-role override trap:** `mergeRbacConfigOverlay` (`src/domain/rbac.ts:83-102`) replaces `mergedRoles[roleKey].permissions` wholesale when a tenant has a saved `rbac_config_overrides` row, rather than unioning newly added core permissions.
- **WP2 follow-up bugs reproduced at `0e062f9`:**
  - **`R1151`:** `saveTaskRecord` (`src/server/services.ts:13726-13760`) rebuilds `task` without `existing?.excludedPersonIds` (or `existing?.checklist`), wiping the exclusion list on any ordinary edit. `mapRowToTask` (`core/src/tenancy/taskWorkflowRepository.ts:401-434`) spreads `excludedPersonIds` onto returned `Task` objects sent to browsers across 10 `pageLoaders.ts` loaders and `saveTaskAction`/`takeTaskAction`/`addTaskCommentAction` (`src/app/actions.ts:762-781`). `partyRepository.ts:3551-3585` does not remap `excludedPersonIds` on person merge.
  - **`R1152`:** `loadLeaverHandoverPreviewForViewer` (`src/server/leaverHandoverServices.ts:2108-2240`) counts all open leaver-owned items in `counts` without excluding `visibleFlaggedIds`, double-counting records flagged `flagged_manual` in a previous handover (contradicting `LeaverHandoverPanel.tsx:176`). `flaggedRes` also fails to intersect with still-open leaver-owned records.
- **Limits:** `services.ts` line cap `40977` and `EXACT_TOTAL_INCLUDE_RESTRICTED = 203` remain unchanged. All new correspondence logic lives in `src/server/correspondenceServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`).

### 2. Design — smallest change that works

#### A. Commit 1 (before correspondence work): `R1151` and `R1152`

- **`R1151` (test-first):**
  1. Write a failing test in `core/tests/r1151-r1152-followup.test.ts` editing a `staff_matter_leaver_reassignment` task description, asserting that assigning the excluded person is still refused AND asserting that page-loader and action payloads omit `excludedPersonIds`.
  2. Preserve `existing?.excludedPersonIds` and `existing?.checklist` in `saveTaskRecord` (`services.ts:13726-13760`), remap `excludedPersonIds` during person merge (`partyRepository.ts:3551-3585`), and confirm all other task writers (`addTaskCommentRecord`, `takeTaskRecord`, `batchUpdateTasksForHandoverInTx`) keep it.
  3. Add shared `stripServerOnlyTaskFields` applied in all 10 `pageLoaders.ts` task loaders (`:926, 1010, 1709, 2055, 2400, 2792, 3222, 4050, 4165, 4634, 4731, 4813`) and `saveTaskAction`/`takeTaskAction`/`addTaskCommentAction` (`src/app/actions.ts:762-781`).
- **`R1152` (test-first):**
  1. Write a failing test in `core/tests/r1151-r1152-followup.test.ts` with two due diligence (`cdd`) records flagged `flagged_manual`, asserting `counts.registerRecords === 0` and `flaggedManualCount === 2`, plus asserting a manually reassigned flagged record drops out of `flaggedManualCount`.
  2. In `loadLeaverHandoverPreviewForViewer` (`leaverHandoverServices.ts:2108-2240`), intersect `visibleFlaggedIds` with currently open leaver-owned visible items, exclude them from `visibleItems` before calling `tallyItemsByRecordType` and computing `hasVisibleOpenUndertakings`, and return a viewer-filtered list of flagged records so `LeaverHandoverPanel.tsx` displays them clearly for reassignment to another eligible colleague.

#### B. Permanent correspondence tables (`0036_correspondence_log_expand`)

Sequence `'COR'` allocates `COR-000001`. Tables match Proposed ADR 0048 §2.1:
- **`public.correspondence_entries`:** stores `entry_source` (`'auto_outbox' | 'manual'`), `channel`, `direction`, `category`, parent links (`matter_id`, `enquiry_id`, `quote_id`), `subject`, `summary`, plain-text `body_text` (**never raw HTML**), `sender_display`, `recipients_json`, `linked_person_ids_json`, `linked_organisation_ids_json`, `occurred_at`, `logged_by_id`, `outbox_id` (unique where not null), `outbox_template_key`, live `delivery_status` (`'logged' | 'queued' | 'sending' | 'sent' | 'dropped_allowlist' | 'dropped_barrier' | 'dropped_chase_stopped' | 'failed_permanent'`), `delivery_failure_code`, `is_financial_sensitive`, misfiled fields (`is_misfiled`, `misfiled_reason`, `misfiled_by_id`, `misfiled_at`, `refiled_to_entry_id`), and `anonymised_at`.
- **`public.correspondence_attachments`:** links `entry_id` to either `storage_mode = 'document_ref'` (`document_id`) or `storage_mode = 'correspondence_blob'` (`storage_provider`, `storage_key`), with `file_name`, `mime_type`, `size_bytes`, `sha256`, `scan_status = 'clean'`, and `anonymised_at`.
- **Server-enforced permanence and mistakes:** `BEFORE UPDATE OR DELETE` trigger `trg_correspondence_entries_permanent` rejects deletes (except `app.allow_tenant_reset = 'on'`) and rejects edits to historical columns, allowing only: (1) outbox delivery-status sync, (2) one-time `matter_id` backfill on conversion, (3) party-merge ID repointing, (4) one-time `is_misfiled` flagging + optional `refiled_to_entry_id`, and (5) enquiry retention anonymisation. Mistakes are corrected by flagging the entry misfiled and creating a replacement entry linked via `refiled_to_entry_id`.

#### C. Single writer for all six client email routes and real delivery status

- **`enqueueClientEmailWithCorrespondenceInTx`:** Shared helper in `core/src/tenancy/correspondenceRepository.ts` called inside `withTenantTransaction` by all six client-facing routes (fixing `sendEnquiryEmailRecord` to pass `enquiryId: enq.id`). Deduplicates idempotent replays (`created === false` + unique `outbox_id`). Writes `delivery_status = 'queued'`, never `'sent'`.
- **Regression guard:** `src/server/__tests__/clientEmailCorrespondenceGuard.test.ts` fails CI if any non-test caller invokes `enqueueEmail*` directly (allow-listing only the two internal notification routes).
- **Live status sync:** Every transition in `outboxRepository.ts` (`claimDueOutboxBatch`, `markOutboxSent`, `markOutboxDroppedAllowlist`, `markOutboxDroppedBarrier`, `markOutboxDroppedChaseStopped`, `markOutboxAttemptFailed`), `informationBarrierRepository.ts:2659-2680`, and `chasingRepository.ts:135-183` updates `correspondence_entries.delivery_status` in the same transaction. A blocked, dropped, or failed email never looks sent.

#### D. Attachments, scanning, orphan cleanup and XSS safety

- **Zero duplication:** Client care and non-engagement PDFs already stored in `public.documents` use `storage_mode = 'document_ref'`.
- **New `'correspondence'` blob category (`ADR 0008` amendment):** Manual uploads and inline-only Quote/MOA PDFs store bytes under category `'correspondence'` via `DocumentStorageProvider`. Per `S2-D4`, the demo runs `local-fs` on one replica (caveat: files may not survive redeployment until Azure Blob storage arrives before the first hosted live client).
- **Failure recovery and orphan sweep:** Uploads run scan → `putObject` → DB transaction. Any DB failure deletes the blob inside a `catch` block. A daily 24-hour orphan sweep inside the existing `usage-retention-purge` job removes any unreferenced `'correspondence'` blobs.
- **Upload limits and email files:** Accepts the 11 `ALLOWED_EVIDENCE_MIMES` types plus `.txt`, `.eml`, and `.msg`. Refuses macros, HTML, SVG, scripts, and executables. Limits: 10 MiB default (`correspondence.maxAttachmentSizeBytes`, max 25 MiB) and 10 attachments per entry. `scanBytesForMalwareAndMacros` and magic-byte validation run before storage. `.eml` and `.msg` are opaque downloadable files served via `GET /api/correspondence/download` with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`. Outside HTML is never rendered in the page.

#### E. Visibility, lifecycle, historical rows, permissions and related stores

- **One SQL predicate (`buildCorrespondenceVisibleSql` in `core/src/tenancy/visibilitySql.ts`):** Checks parent matter/enquiry/quote visibility (incl. staff matters), direct `person` and `organisation` barriers across `linked_person_ids_json` and `linked_organisation_ids_json`, `finance:view_matter` when `is_financial_sensitive = TRUE` (`quote`, `money_on_account`, `costs_update`, quote/MOA chases), and per-document barriers for `document_ref` attachments. Applied identically to lists, counts, global search (`'correspondence'`), downloads (uniform `404 NOT_FOUND`), and audit filtering (`src/server/informationBarrierServices.ts`).
- **Conversion, merge and retention:** `finalizeEnquiryConversionToMatter` and `finalizeQuoteConversionToMatter` backfill `matter_id`. `executeMergeInTransaction` (`partyRepository.ts:4030`) repoints person/organisation IDs. `runEnquiryRetentionAnonymisationForTenant` (`services.ts:16657-16845`) scrubs PII fields and file names on enquiry-only entries (never converted matters) and deletes their `'correspondence'` blobs post-commit.
- **Pre-deployment emails:** Scrubbed historical `email_outbox` rows are not backfilled; the UI notes that automatic logging begins from deployment onwards.
- **Permissions (zero new user permissions):** Avoids breaking saved `rbac_config_overrides` rows (`mergeRbacConfigOverlay`). Viewing follows parent visibility (+ `finance:view_matter` for financial entries, `document:download`/`document:view` for attachments). Manual logging requires `matter:edit` / `enquiry:edit` / `quote:edit` on the parent record. Closed matters still accept manual entries (e.g. post-closure calls or letters).
- **Correspondence log vs Documents list vs SharePoint folder:** The **Correspondence log** is the permanent timeline of client communications and real email delivery outcomes; the **Documents list** holds generated 1Squared documents; the **SharePoint correspondence folder** holds collaborative matter files in Microsoft 365.
- **Handover impact:** Zero edits to `src/server/matterHandoverServices.ts` or `src/server/leaverHandoverServices.ts`; lock order unchanged.

### 3. Migration, rollback, hosting models, API, Help & backlog

- **Migration `0036_correspondence_log_expand`:** Purely additive tables, trigger, and sequence `'COR'`. `downSql` drops trigger, both tables, and sequence row (destructive for logged correspondence). Existing rows are unaffected.
- **Hosting models:** Identical in `single_tenant` and `multi_tenant`; zero Bicep or env var changes.
- **API & config schema:** `@platform/core-api` bumps additively `2.11.0 → 2.12.0` (`'correspondence'` storage category and types). Adds optional `correspondence.maxAttachmentSizeBytes` (default `10485760`, max `26214400`), consumed in runtime code (`tenant-config-usage.test.ts:518` green). Updates `actionPermissionGuard.test.ts:716-717` counts for new correspondence actions and two API routes (`POST /api/correspondence/upload`, `GET /api/correspondence/download`).
- **Help:** New article `src/docs/articles/correspondence-log.ts` (registered in `src/docs/registry.ts`); update `src/docs/articles/engagement-letters.ts`, `src/docs/articles/document-generation.ts`, and `src/docs/articles/data-administration-and-retention.ts`.
- **Backlog (`docs/roadmap/feature-list.md` row `10` stays `Partly built`):** Add *"Permanent correspondence log (`S2-09`, `S2-D3`, `S2-D4`, ADR 0048) automatically logging all 6 client-facing email routes in the same transaction with real delivery statuses, zero-duplication `document_ref` links and `'correspondence'` attachments, safe `.eml`/`.msg` downloads, manual entries, misfiled/refile workflow, barrier/staff-matter/finance gating, conversion carryover, party merge, and enquiry retention anonymisation; fixes `enquiry.email` missing `enquiryId`, `R1151`, and `R1152`."* What's missing: *"Generated-document version history (`S2-13`) and live SharePoint Graph connection (`S2-16a`/`S2-16b`)."*

### 4. Tests

- **`core/tests/r1151-r1152-followup.test.ts`:** Failing-first regression tests for `R1151` (`excludedPersonIds` kept on edit/merge, stripped from all loaders & actions) and `R1152` (no double-counting, stale flagged record dropped).
- **`src/server/__tests__/clientEmailCorrespondenceGuard.test.ts`:** Fails if any route calls `enqueueEmail*` directly instead of the shared helper.
- **`core/tests/correspondence-log-s209.test.ts`** (two-tenant PG16): tampered IDs, forged claims, matter/person/org/document barriers, staff matters, non-finance hiding of quote/MOA entries, all 6 client routes, `enquiryId` populated, live status sync (blocked/dropped/failed never look sent), idempotent replay dedupe, DB permanence trigger, misfiled/refile, attachment scan/magic-bytes/`.eml`/`.msg`/orphan cleanup, conversion backfill, party merge, enquiry retention anonymisation, closed-matter manual logging.
- **`e2e/s2-09-correspondence-log.spec.ts`**: send a client email, verify `'queued'` entry appears without looking sent, log a manual phone call with attachment, download safely, flag an entry misfiled and refile it.

### 5. Out of scope

- Mailbox reading or Outlook add-in (`S2-D3`), Azure Blob storage (`S2-D4`).
- Costs updates (`S2-10`), third-party instructions (`S2-11`), document versions (`S2-13`), live SharePoint (`S2-16a`/`S2-16b`).

### 6. Commits in order

1. **`R1151` and `R1152` fixes** with test-first failing tests (`core/tests/r1151-r1152-followup.test.ts`).
2. Migration `0036`, `'correspondence'` storage category (`@platform/core-api` `2.12.0`), `correspondenceRepository.ts`, `buildCorrespondenceVisibleSql`, config schema.
3. Shared `enqueueClientEmailWithCorrespondenceInTx` across all 6 routes (fixing `enquiryId`), delivery-status sync, orphan sweep, AST guard test.
4. `correspondenceServices.ts`, upload/download API routes, conversion/merge/anonymisation/search/audit hooks, `actionPermissionGuard` counts.
5. UI (Correspondence tab on Matters/Enquiries/Quotes, manual log & misfiled/refile dialogs), tests, E2E, Help articles, `feature-list.md` row `10`, release notes.

### 7. Risks

| Risk | Mitigation |
|---|---|
| Future client email route skips logging | `clientEmailCorrespondenceGuard.test.ts` fails CI on direct `enqueueEmail*` calls |
| Permanent log retains anonymised enquiry PII | `runEnquiryRetentionAnonymisationForTenant` scrubs enquiry-only entries and deletes blobs |
| Uploaded HTML or `.eml` executes scripts | Plain text only in DB, zero HTML rendering, opaque `attachment` + `nosniff` downloads |
| Demo redeployment loses `local-fs` blobs | Accepted under `S2-D4`; documented in ADR 0008 and Help |

### 8. Owner spot check (after Stage 2 demo update)

Send an enquiry email and a client care letter, check the Correspondence tab shows real delivery status (not "Sent" while queued/blocked), log a manual phone note with an attachment, download it, flag an entry as misfiled and refile it, and confirm a legal secretary cannot see quote or money on account emails.
