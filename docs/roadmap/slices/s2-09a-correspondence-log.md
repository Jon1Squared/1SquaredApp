# S2-09a: Correspondence log — core and automatic logging (`10`)

| | |
|---|---|
| Backlog | `10` (*Document and correspondence management*, part 1 of 2; stays **Partly built** until `S2-09b`, `S2-13`, and `S2-16b`) |
| Decision | Accepted [ADR 0048](../../decisions/0048-correspondence-log.md) and Accepted [ADR 0008 amendment](../../decisions/0008-document-storage-provider-abstraction.md); locked Stage 2 decisions `S2-D3` and `S2-D4` |
| Stage plan | WP3, **first** slice built (split from `S2-09` per `R1164`; carries WP2 follow-ups `R1151` and `R1152` as Commit 1; [stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-09a-correspondence-log`, from `develop` |
| Change class | Bug fixes (`R1151`, `R1152`), core storage/repository/SQL visibility, migration `0036`, additive `@platform/core-api` bump, extracted host service, download route, read-only UI, Help |
| Layer | `core/src/api/`, `core/src/tenancy/`, `src/server/correspondenceServices.ts`, `src/server/services.ts`, `src/server/leaverHandoverServices.ts`, `src/server/informationBarrierServices.ts`, `src/app/api/correspondence/download/`, `src/components/`, `src/docs/articles/` |
| Size | **M** (2–3 days including Commit 1 `R1151` and `R1152`) |
| Depends on | None (unlocks `S2-09b`) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (at `0e062f9`)

- **Six client-facing `email_outbox` writers:** Enquiry (`src/server/services.ts:15519`), quote (`services.ts:20296`, 4 callers), client care (`services.ts:39094`), communication chases (`services.ts:39758`), non-engagement (`src/server/engagementServices.ts:598`), and money on account (`src/server/moneyOnAccountServices.ts:835`). Internal notification routes (`src/server/notificationDeliveryServices.ts:658`, `services.ts:35050`) are separate.
- **Missing `enquiryId`:** `sendEnquiryEmailRecord` (`services.ts:15519-15528`) omits `enquiryId`, unlike the other five client routes.
- **Queued is not sent:** Domain tables mark quotes, client care, non-engagement, MOA, and chases as sent at queue time. `outboxDrain.ts` later moves rows to `'sent'`, `'dropped_allowlist'`, `'dropped_barrier'`, `'dropped_chase_stopped'`, or `'failed_permanent'` (`core/src/api/index.ts:2195-2203`) with no projection back.
- **Outbox scrubbing & storage limits (`R1155`):** `scrubExpiredOutboxContent` (`core/src/tenancy/outboxRepository.ts:1407-1485`, default 30 days) clears content and deletes `email_outbox_attachments` bytes on terminal rows. `DocumentStorageProvider.putObject` (`core/src/api/index.ts:626`, `core/src/tenancy/blobStorage.ts:190-208`) permits `'templates' | 'documents' | 'evidence'` and has **no listing method**. On the demo (`local-fs`), scheduled jobs run in separate containers with no shared volume, and `deleteObject` silently does nothing when a file is absent. Client care (`services.ts:39066`) and non-engagement (`engagementServices.ts:575-596`) PDFs already live in `public.documents`; quote and MOA PDFs exist only inline in outbox rows.
- **Lifecycle gaps:** `runEnquiryRetentionAnonymisationForTenant` (`services.ts:16657-16845`) scrubs `public.enquiries` only. `executeMergeInTransaction` (`core/src/tenancy/partyRepository.ts:2905-4040`) has no correspondence table. `finalizeEnquiryConversionToMatter` (`services.ts:16398-16530`) and `finalizeQuoteConversionToMatter` (`services.ts:24020-24115`) do not re-link outbox rows.
- **Saved-role override trap:** `mergeRbacConfigOverlay` (`src/domain/rbac.ts:83-102`) replaces a role's permissions wholesale when a tenant has a saved `rbac_config_overrides` row.
- **WP2 follow-ups reproduced at `0e062f9`:**
  - **`R1151`:** `saveTaskRecord` (`src/server/services.ts:13726-13760`) drops `existing?.excludedPersonIds` (and `existing?.checklist`) on edit. `mapRowToTask` (`core/src/tenancy/taskWorkflowRepository.ts:401-434`) sends `excludedPersonIds` to browsers via 10 `pageLoaders.ts` loaders and `src/app/actions.ts:762-781`. `partyRepository.ts:3551-3585` does not remap `excludedPersonIds` on merge.
  - **`R1152`:** `loadLeaverHandoverPreviewForViewer` (`src/server/leaverHandoverServices.ts:2108-2240`) counts flagged records in both `counts` and `flaggedManualCount`, and does not intersect `flaggedRes` with still-open leaver-owned records.
- **Limits:** `services.ts` line cap `40977` and `EXACT_TOTAL_INCLUDE_RESTRICTED = 203` stay unchanged. New correspondence logic lives in `src/server/correspondenceServices.ts` (registered in `EXTRACTED_SERVICE_MODULES`).

### 2. Design — smallest change that works

#### A. Commit 1 (before correspondence work): `R1151` and `R1152`

- **`R1151` (test-first) & `R1176` (single-point stripping):** Add failing test in `core/tests/r1151-r1152-followup.test.ts` editing a `staff_matter_leaver_reassignment` task description, asserting assigning the excluded person stays refused and payloads omit `excludedPersonIds` for admin and partner across task page, task list, Home, and saved task. Preserve `existing?.excludedPersonIds` and `existing?.checklist` in `saveTaskRecord` (`services.ts:13726-13760`), remap `excludedPersonIds` on merge (`partyRepository.ts:3551-3585`), and strip `excludedPersonIds` **unconditionally** as a separate step (never skipped when `canViewCdd` is true) at the shared browser boundary (`authorize.ts` both calls, and `withPageShell` in `pageLoaders.ts`).
- **`R1152` (test-first):** Add failing test with two `cdd` records flagged `flagged_manual`, asserting `counts.registerRecords === 0` and `flaggedManualCount === 2`, and that manually reassigning a flagged record removes it from `flaggedManualCount`. Update `loadLeaverHandoverPreviewForViewer` (`leaverHandoverServices.ts:2108-2240`) to intersect `visibleFlaggedIds` with still-open leaver-owned visible items, exclude them before tallying `counts` and `hasVisibleOpenUndertakings`, and list them cleanly in `LeaverHandoverPanel.tsx`. *(Per `R1159`: this edits `leaverHandoverServices.ts` preview counting only; handover rules and lock order stay unchanged.)*

#### B. Tables, triggers & non-live reset (`0036_correspondence_log_expand`)

Sequence `'COR'` allocates `COR-000001`. Matches Accepted ADR 0048 §2.2:
- **`public.correspondence_entries`:** `entry_source` (`'auto_outbox' | 'manual'`), `channel`, `direction`, `category` (`'general' | 'enquiry' | 'quote' | 'quote_chase' | 'client_care' | 'non_engagement' | 'money_on_account' | 'money_on_account_chase' | 'chase' | 'costs_update' | 'third_party'`), parent links (`matter_id`, `enquiry_id`, `quote_id`), `subject`, `summary`, plain-text `body_text` (**never raw HTML**), `sender_display`, `recipients_json`, `linked_person_ids_json`, `linked_organisation_ids_json`, `occurred_at`, `logged_by_id`, `outbox_id` (unique where not null), `outbox_template_key`, live `delivery_status`, `delivery_updated_at`, `delivery_failure_code`, misfiled columns (used by `S2-09b`), and `anonymised_at`. *(No `is_financial_sensitive` boolean — visibility is driven directly by `category`, `R1157`.)*
- **`public.correspondence_attachments`:** `entry_id`, `storage_mode` (`'document_ref' | 'correspondence_blob'`), `document_id`, `storage_provider`, `storage_key`, `file_name`, `mime_type`, `size_bytes`, `sha256`, `scan_status = 'clean'`, `created_at`, `anonymised_at`.
- **`public.correspondence_pending_blob_deletions` (`R1155`):** `entry_id`, `attachment_id`, `storage_provider`, `storage_key`, `reason` (`'enquiry_anonymisation'`), `status` (`'pending' | 'deleted' | 'unavailable_local_fs'`), `attempts`, `last_error_code`, `created_at`, `deleted_at`.
- **Permanence triggers on both tables (`R1156`):** `trg_correspondence_entries_permanent` allows only delivery-status sync, one-time `matter_id` backfill, party-merge ID repointing, misfiled flag (`S2-09b`), and anonymisation scrub. `trg_correspondence_attachments_permanent` rejects all deletes and edits, allowing only anonymisation (`file_name` scrub and `anonymised_at`).
- **Non-live reset (`R1162`, `R1177`):** Creates `SECURITY DEFINER` `public.reset_non_live_correspondence_log(TEXT)` in non-live databases only (matching `reset_non_live_audit_log` in `0008`; no public access, fixed `search_path`, raises `42501` in `_live`). No session variable bypass. `storePostgresImport.ts` calls it **before** clearing `documents`, `quotes`, `enquiries`, and `matters` (since attachments reference `public.documents`).
- **Rollback guard (`R1177`):** `0036` `downSql` refuses to roll back if any row exists in `public.correspondence_entries` (matching `0034`). The older application version keeps working with `0036` in place, so rolling back the app does not require reversing `0036`.
- **PR #109 review fixes (`R1185`–`R1192`):** Trigger anonymisation rules enforce `OLD.matter_id IS NULL` and exact scrubbed values (`R1185`); pending deletions drain `pending` rows before `unavailable_local_fs` and least-attempted first (`R1186`); drain lists rows before opening storage and logs clean-up errors by code without failing completed anonymisation (`R1187`); post-conversion enquiry and linked-quote emails attach to the converted matter and inherit its linked parties without changing outbox `matter_id` (`R1188`); all three pages send a slim `CorrespondencePanelEntry` DTO (`R1189`) with a `"Showing the 100 most recent entries."` notice when more than 100 visible entries exist (`R1190`); MOA bank details show last 2 characters / `BIC: [redacted]` in the log body while the PDF retains full details (`R1191`); unused audit batch helpers removed and route/caller/`_live`/Playwright PDF download tests added (`R1192`).

#### C. Single writer, real delivery status & existing PDFs

- **`enqueueClientEmailWithCorrespondenceInTx`:** Shared helper in `core/src/tenancy/correspondenceRepository.ts` called inside `withTenantTransaction` by all six client email routes (fixing `sendEnquiryEmailRecord` to pass `enquiryId: enq.id`). Deduplicates idempotent replays (`created === false` + unique `outbox_id`). Writes `delivery_status = 'queued'`, never `'sent'`.
- **Regression guard:** `src/server/__tests__/clientEmailCorrespondenceGuard.test.ts` fails CI if any non-test, non-internal caller invokes `enqueueEmail*` directly.
- **Trigger-driven delivery-status sync (`R1172`):** One `AFTER UPDATE OF status` trigger on `public.email_outbox` updates the linked `correspondence_entries` row in the same transaction (does nothing if unlinked). Maps `pending` → `queued` (including retry returns), copies `last_error_code` only (never content), and clears `delivery_failure_code` when `sent`. Outbox content scrubbing does not alter the log.
- **PDF storage (`R1173`, `R1174`):** Client care and non-engagement PDFs use `storage_mode = 'document_ref'` (zero duplication). Inline-only quote (all 4 callers of `enqueueQuoteOutboxAndChaseInTx`) and MOA PDFs write via `DocumentStorageProvider` category `'correspondence'` **before** the transaction starts (never while matters or quotes are locked), deleting the file on TX failure or deduplicated/early-return replay; if storage fails, the email is not sent and a plain error is returned (per `S2-D4`, `local-fs` on one demo replica; files may not survive redeployment). Downloads use `GET /api/correspondence/download` (`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`, uniform `404 NOT_FOUND`).

#### D. Per-category visibility (`R1157`, Decision 5), anonymisation (`R1155`, `R1158`) & boundaries

- **Zero new user permissions:** `buildCorrespondenceVisibleSql` (`core/src/tenancy/visibilitySql.ts`) enforces parent visibility (incl. barriers and staff matters), direct `person`/`organisation` barriers on `linked_*_ids_json`, per-document barriers for `document_ref`, and category permission:
  - `quote`, `quote_chase` → `quote:view` (legal secretaries and enquiries staff see quotes they send).
  - `money_on_account`, `money_on_account_chase` → `money_on_account:view`.
  - `costs_update` → `finance:view_matter`.
  - All other categories → parent visibility only.
  - Attachments also require `document:download` or `document:view`. Applied across lists, counts, downloads, and audit filtering (`informationBarrierServices.ts`).
- **Conversion & merge:** `finalizeEnquiryConversionToMatter` and `finalizeQuoteConversionToMatter` backfill `matter_id`. `executeMergeInTransaction` (`partyRepository.ts:4030`) repoints person/organisation IDs.
- **Exact enquiry anonymisation (`R1158`, `R1155`):** In `runEnquiryRetentionAnonymisationForTenant` (`services.ts:16657-16845`), **unconverted** enquiries only (converted matters untouched):
  - Enquiry emails & manual enquiry entries: scrub subject, summary, body, sender, recipients, linked IDs, and set `anonymised_at`.
  - Unconverted linked quotes & quote chases: scrub the same way (converted quotes keep records under the matter).
  - Enquiry-only non-engagement letters (`document_ref`): scrub correspondence entry + attachment `file_name` ONLY — leave the `public.documents` row, its file, and `engagement_dispatches` untouched, because the firm may need proof it declined to act (`R1174`; retention policy tracked as backlog `B50`).
  - Blob deletion tracking (`R1155`, `R1175`): record each `'correspondence'` blob in `correspondence_pending_blob_deletions` inside the transaction when no non-anonymised attachment still uses it. **No file sweep.** Delete files **after** the transaction commits, retrying `pending` and `unavailable_local_fs` rows at the start of every anonymisation run (from job or web button). On `local-fs`, check `objectExists` before `deleteObject`; record `'unavailable_local_fs'` (never `'deleted'`) when the file is absent. One failure never stops the rest, and failures are reported without personal data. On the web-app button, local disk files really are deleted.
- **`R1178` — Sender, plain labels, hidden counts & linked parties:** Automated chases display the firm name as sender and record the system actor (`logged_by_id` has no FK to `people`). Statuses use plain labels: `"Waiting to be sent"`, `"Sending"`, `"Sent"`, `"Not sent: blocked by the email allow-list"`, `"Not sent: information barrier"`, `"Not sent: chase stopped"`, and `"Failed"` (plus disabled-email notice — never `"Sent"` when email is turned off). Zero counts, gaps, or messages suggest hidden entries exist. Populate `linked_person_ids_json` and `linked_organisation_ids_json` from the parent record so a later client barrier hides the entry.
- **Pre-deployment emails (Decision 6):** Not imported; the read-only tab states automatic logging begins from deployment onwards.
- **Comparison with existing stores:** The **Correspondence log** holds the permanent communication timeline and delivery status; the **Documents list** holds generated 1Squared documents; the **SharePoint correspondence folder** holds collaborative Microsoft 365 files.
- **Handover impact:** `R1152` edits `loadLeaverHandoverPreviewForViewer` in `src/server/leaverHandoverServices.ts` to stop double-counting flagged records; handover rules and lock order stay unchanged (`matterHandoverServices.ts` untouched).

### 3. Migration, rollback, hosting models, API, Help & backlog

- **Migration `0036_correspondence_log_expand`:** Additive tables, both triggers, sequence `'COR'`, and non-live `public.reset_non_live_correspondence_log(TEXT)`. `downSql` drops function, triggers, tables, and sequence row. Existing rows untouched.
- **Hosting models:** Identical in `single_tenant` and `multi_tenant`; zero Bicep or env var changes.
- **API:** `@platform/core-api` bumps `2.11.0 → 2.12.0` (`'correspondence'` category and types). Updates `actionPermissionGuard.test.ts:716-717` for `GET /api/correspondence/download`.
- **Help:** New article `src/docs/articles/correspondence-log.ts` (registered in `src/docs/registry.ts`); update `engagement-letters.ts`, `document-generation.ts`, and `data-administration-and-retention.ts`.
- **Backlog (`docs/roadmap/feature-list.md` row `10` stays `Partly built`):** Add *"Permanent correspondence log core (`S2-09a`, `S2-D3`, `S2-D4`, ADR 0048): automatic logging of all 6 client email routes in the same transaction with real delivery status, permanence triggers on entries and attachments, zero-duplication `document_ref` links and `'correspondence'` PDFs, per-category visibility (`quote:view`, `money_on_account:view`, `finance:view_matter`), conversion backfill, party merge, enquiry anonymisation with tracked blob deletions, read-only tab, `enquiryId` fix, `R1151`, and `R1152`."* What's missing: *"Manual correspondence entries, scanned uploads, misfiled/refile workflow, and search (`S2-09b`); document versions (`S2-13`); live SharePoint (`S2-16a`/`S2-16b`)."*

### 4. Tests

- **`core/tests/r1151-r1152-followup.test.ts`:** Failing-first tests for `R1151` and `R1152`.
- **`src/server/__tests__/clientEmailCorrespondenceGuard.test.ts`:** Fails if any new route calls `enqueueEmail*` directly.
- **`core/tests/correspondence-log-s209a.test.ts`** (two-tenant PG16): tampered IDs, forged claims, matter/person/org/document barriers, staff matters, `R1157` category visibility (legal secretary sees quote and MOA emails, cannot see `costs_update`), all 6 email routes, `enquiryId` populated, delivery-status sync (blocked/dropped/failed never look sent), idempotent replay, both permanence triggers (`R1156`), non-live reset function (`R1162`), conversion backfill, party merge, `R1158`/`R1155` anonymisation across enquiry/quote/non-engagement doc + `correspondence_pending_blob_deletions` states.
- **`e2e/s2-09a-correspondence-log.spec.ts`**: send enquiry email, quote, and client care letter; verify read-only Correspondence tab shows real delivery status and safe PDF download; confirm legal secretary sees quote and MOA emails.

### 5. Out of scope

- Manual entries, uploads, misfiled/refile workflow, global search (`S2-09b`).
- Mailbox reading or Outlook add-in (`S2-D3`), Azure Blob storage or listing API (`S2-D4`, `R1155`).
- Costs updates (`S2-10`), third-party instructions (`S2-11`), document versions (`S2-13`), live SharePoint (`S2-16a`/`S2-16b`).

### 6. Commits in order

1. **`R1151` and `R1152` fixes** with test-first failing tests.
2. Migration `0036` (all 3 tables, both triggers, non-live reset), `'correspondence'` category (`@platform/core-api` `2.12.0`), `correspondenceRepository.ts`, `buildCorrespondenceVisibleSql`.
3. Shared `enqueueClientEmailWithCorrespondenceInTx` across all 6 routes (fixing `enquiryId`), delivery-status sync, AST guard test.
4. `correspondenceServices.ts`, download route, conversion/merge/anonymisation/audit hooks, read-only UI tab, tests, E2E, Help, `feature-list.md` row `10`, release notes.

### 7. Risks

| Risk | Mitigation |
|---|---|
| Future client email route skips logging | `clientEmailCorrespondenceGuard.test.ts` fails CI on direct `enqueueEmail*` calls |
| Anonymised file reported deleted while still on disk | `correspondence_pending_blob_deletions` records `'deleted'` only when deletion succeeded |
| Attachment row altered or deleted directly | `trg_correspondence_attachments_permanent` blocks everything except anonymisation |
| Demo redeployment loses `local-fs` blobs | Accepted under `S2-D4`; documented in ADR 0008 and Help |

### 8. Owner spot check (after Stage 2 demo update)

Send an enquiry email, a quote, and a client care letter; confirm the Correspondence tab shows real status (never "Sent" while queued/blocked) and states automatic logging starts from deployment; download a PDF; sign in as a legal secretary and confirm quote and money on account emails are visible.
