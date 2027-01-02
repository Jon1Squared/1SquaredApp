# S2-09b: Correspondence log — manual entries, uploads and search (`10`)

| | |
|---|---|
| Backlog | `10` (*Document and correspondence management*, part 2 of 2; stays **Partly built** until `S2-13` and `S2-16b`) |
| Decision | Accepted [ADR 0048](../../decisions/0048-correspondence-log.md) and Accepted [ADR 0008 amendment](../../decisions/0008-document-storage-provider-abstraction.md); locked Stage 2 decisions `S2-D3` and `S2-D4` |
| Stage plan | WP3, **second** slice built (split from `S2-09` per `R1164`; [stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-09b-manual-correspondence`, from `S2-09a` |
| Change class | Core repository, migration `0037`, config schema extension, extracted host service, upload API route, global search integration, UI, Help |
| Layer | `core/src/tenancy/migrations/`, `core/src/config-engine/`, `core/schemas/`, `core/src/tenancy/searchRepository.ts`, `core/src/tenancy/correspondenceRepository.ts`, `src/server/correspondenceServices.ts`, `src/app/api/correspondence/upload/`, `src/components/`, `src/docs/articles/` |
| Size | **M** (2–3 days) |
| Depends on | `S2-09a` (reuses `0036` tables, permanence triggers, `buildCorrespondenceVisibleSql`, and `/api/correspondence/download`) |
| Blocking manual tasks | None (demo site update deferred until Stage 2 completes) |

### 1. What exists today (after `S2-09a`)

- **Core correspondence log (`S2-09a`):** `public.correspondence_entries`, `public.correspondence_attachments`, and `public.correspondence_pending_blob_deletions` exist from `0036`, with permanence triggers on both entries and attachments (`R1156`), non-live `public.reset_non_live_correspondence_log(TEXT)` (`R1162`), read-only Correspondence tab, `GET /api/correspondence/download`, and `buildCorrespondenceVisibleSql` enforcing per-category permissions (`R1157`). Misfiled columns (`is_misfiled`, `misfiled_reason`, `misfiled_by_id`, `misfiled_at`, `refiled_to_entry_id`) are already present in `0036`.
- **Upload pattern & scanning:** `src/server/evidenceUploadStore.ts:62-101` implements `putObject` → post-storage `scanStatus === 'clean'` check → DB insert inside `try/catch` calling `bestEffortDeleteEvidenceBlob` on failure (with warning telemetry). `ALLOWED_EVIDENCE_MIMES` (`src/server/services.ts:32721-32741`) allows 11 types (no `.txt`, `.eml`, or `.msg`). `scanBytesForMalwareAndMacros` (`core/src/tenancy/blobStorage.ts:99-116`) and `verifyEvidenceMagicBytes` run before storage. `DocumentStorageProvider` has **no listing method** (`R1155`).
- **Global search:** `GLOBAL_SEARCH_ENTITY_TYPES` (`core/src/tenancy/searchRepository.ts:32-52`) currently lists 9 entity types (`person`, `organisation`, `matter`, `enquiry`, `task`, `document`, `quote`, `key_date`, `register_record`) — no `'correspondence'`.
- **Migration `0037_correspondence_manual_and_search_expand` (`R1193`–`R1196`):** Replaces `fn_correspondence_entries_permanent()` to allow one-time `refiled_to_entry_id` assignment after flagging with stricter misfiled checks (`R1193`) and fixed `'Anonymised'` reason scrubbing on anonymisation (`R1194`), adds search indexes covering entry ID/subject/summary, `simple` full-text over the first 20,000 characters of `body_text`, and attachment `file_name` (`R1195`), and adds immutable nullable `request_key` for idempotent manual logging and refiling (`R1196`). `0036` is unchanged. `@platform/core-api` stays **`2.12.0`**.
- **Limits:** `services.ts` line cap `40977` and `EXACT_TOTAL_INCLUDE_RESTRICTED = 203` remain unchanged. New logic stays in `src/server/correspondenceServices.ts`.

### 2. Design — smallest change that works

#### A. Manual correspondence entries (including closed matters)

- **Form and action:** **Log correspondence** button on Matter, Enquiry, and Quote Correspondence tabs (`logManualCorrespondenceAction` for entries without files; `POST /api/correspondence/upload` receiving form and files together when files are attached, both calling one shared service function in `src/server/correspondenceServices.ts`, `R1197`; reusing `matter:edit` / `enquiry:edit` / `quote:edit` plus parent visibility; **zero new user permissions**). Each form open generates one `request_key` kept across retries (`R1196`).
- **Fields captured:** `channel` (`'email' | 'letter' | 'phone' | 'meeting' | 'portal' | 'other'`), `direction` (`'outbound' | 'inbound' | 'internal_note'`), `category`, non-future `occurred_at` (entered and shown in UK time), required plain-text `subject` (`<= 300` chars), plain-text `summary` (`<= 2,000` chars), optional plain-text `body_text` (`<= 20,000` chars, **never raw HTML**), `sender_display`, optional `recipients_json`, optional `linked_person_ids_json` / `linked_organisation_ids_json` (seeded from the parent record plus any visible parties picked by the user; invisible picks refused), and optional uploaded attachments. Stores `entry_source = 'manual'` and `delivery_status = 'logged'`. Bank details in `money_on_account` and `money_on_account_chase` bodies are masked via the existing `R1191` helper.
- **Converted & anonymised parents (`R1199`, `R1200`):** Reuses the `R1188` converted-matter linkage code so manual/refiled entries on converted enquiries or quotes also appear on the matter. Refuses logging on or refiling to an anonymised enquiry or a quote belonging to one (locking the enquiry/quote row before checking, following existing lock order). Before commit, re-checks visibility with `buildCorrespondenceVisibleSql`; otherwise saves nothing and returns uniform `404 NOT_FOUND`.
- **Category permission rule (`R1157`, Decision 5):** The category picker offers only categories the actor may view — `quote`/`quote_chase` requires `quote:view`; `money_on_account`/`money_on_account_chase` requires `money_on_account:view`; `costs_update` requires `finance:view_matter`; other categories require parent edit permission only. Server re-checks identically on submit.
- **Closed matters & panel display:** Manual entries remain permitted on closed, completed, archived, or aborted matters (e.g. post-closure phone calls, letters, or follow-up emails), while still enforcing `canPersonAccessMatter` and barriers. The panel displays who logged the entry, the summary, and the "Misfiled" badge with its reason (keeping `R1189`: no storage, tenant, outbox, or linked-party fields in the browser), and updates the top note to reflect manual logging.

#### B. Safe scanned uploads & crash-orphan honesty (`R1155`)

- **Route (`R1197`):** `POST /api/correspondence/upload` (guarded by `guardedRoute`, registered in `actionPermissions.ts`), mirroring `POST /api/evidence/upload` (`Content-Length` + `64 KiB` multipart overhead check). Receives both the form fields and all files in one request, checking permission and parent access **before** reading or storing any file.
- **Allowed file types (`R1198`):** The 11 `ALLOWED_EVIDENCE_MIMES` types (`application/pdf`, `image/jpeg`, `image/png`, `image/heic`, `image/heif`, `.doc`, `.docx`, `.xls`, `.xlsx`, `.ppt`, `.pptx`) plus `text/plain` (`.txt`), `message/rfc822` (`.eml`), and `application/vnd.ms-outlook` (`.msg`). Macro-enabled Office files (`.docm`, `.xlsm`, `.pptm`), HTML, SVG, scripts, and executables are refused. When a browser sends an empty type or `application/octet-stream`, infer the MIME type from the extension; always require extension, type, and content to agree (`.msg` uses OLE2 signature, `.eml` starts with recognisable email headers, `.txt` is valid text without binary content). Evidence upload rules stay unchanged (11 types; move `verifyEvidenceMagicBytes` to a shared helper if reused).
- **Size, count & storage ID limits (`R1197`, `R1201`):** Default `10 MiB` per file (`correspondence.maxAttachmentSizeBytes` in `tenant-config.schema.json`, min `1024`, max `26214400`), max `10` attachments per entry, and **`25 MiB` total per request**. Check total request size before parsing and display the limits on the form. Generate a new random object ID for **every** file so duplicate file names in one entry cannot overwrite each other.
- **Pre-storage checks:** Run `scanBytesForMalwareAndMacros` (a basic safety check over the first 256 KB — not antivirus; Help states this plainly) and magic-byte validation before calling `storage.putObject`. Do not change the scanner in this slice.
- **Email files and XSS rule:** `.eml` and `.msg` files are treated strictly as opaque downloadable files via `GET /api/correspondence/download` (`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`). Outside HTML from emails or uploads is **never** rendered in the page.
- **Delete-on-failure (no sweep, `R1155`):** Reuse the `src/server/evidenceUploadStore.ts` pattern: write blob → verify `stored.scanStatus === 'clean'` → insert DB rows inside `try/catch` → on failure, call best-effort `storage.deleteObject` and emit warning telemetry. **No orphan file sweep is built** because `DocumentStorageProvider` has no listing method. State plainly in Help and ADR 0008 that a process crash between writing the file and committing the database row can leave an orphan file on disk/storage.

#### C. Misfiled and refiled entries

- **Flagging a mistake (`markCorrespondenceMisfiledAction`, `R1193`, `R1194`, `R1202`):** Users with edit permission on the parent record (and matching `R1157` category permission) can flag a non-anonymised entry as misfiled with a mandatory trimmed reason (`>= 5` characters). `0037` replaces `fn_correspondence_entries_permanent()` to enforce trimmed reason length, actor, timestamp, non-anonymised state, and no self-refile, and to allow one-time `refiled_to_entry_id` assignment after flagging. Misfiled entries remain permanently in place, visually dimmed with a **"Misfiled"** badge and reason. Next to the reason box, state that everyone who can see the entry can read the reason. On anonymisation of a flagged entry, `misfiled_reason` becomes the fixed text `'Anonymised'` (`R1194`).
- **Refiling to the right record (`refileCorrespondenceEntryAction`, `R1193`, `R1200`, `R1202`, `R1203`):** Creates a new manual entry (`entry_source = 'manual'`, `delivery_status = 'logged'`; `"Refiled copy"` / `"Logged"` for auto emails, never shown as sent) with the original's date, channel, direction, category, subject, text, sender, and recipients, and linked parties from the **new** record. Uses a `request_key` for idempotency (`R1196`). Requires edit + barrier access on **both** source and target records plus category permission (uniform `404 NOT_FOUND` otherwise). Locks the original first and refuses anonymised or already-refiled entries, and refuses anonymised target enquiries/quotes (locked first). Copies only visible `correspondence_attachments` metadata pointing to the **same** `storage_key` / `document_id` (zero duplicate file bytes); `document_ref` keeps its own access rules. Show the link to the refiled entry **only** to someone who can see that entry (`R1202`); the original's audit row must never name the new record. **Anonymisation rule (`R1179`):** a `'correspondence'` file is queued for deletion **only** when no non-anonymised attachment still references it (tested in both orders).

#### D. Global search integration (`R1195`, `R1204`–`R1206`)

- Add **`'correspondence'`** to `GLOBAL_SEARCH_ENTITY_TYPES` (`core/src/tenancy/searchRepository.ts:32-52`).
- **Separate permission flags (`R1204`):** Pass separate flags for quotes (`quote:view`), money on account (`money_on_account:view`), and costs updates (`finance:view_matter` only — not `finance:view`), matching `resolveViewerCorrespondenceVisibility`. Apply visibility before counting and ranking; an attachment file name matches only if the viewer can see that attachment.
- **Indexed matching & performance (`R1195`, `R1205`):** Match the exact `0037` index expressions: trigram/fuzzy matching on entry ID, subject, summary, and attachment `file_name` only; `simple` full-text matching on entry ID, subject, summary, and `left(COALESCE(body_text, ''), 20000)`. Never run fuzzy matching (`buildHybridMatchSql`/`buildHybridRankSql`) over `body_text`. Find matching IDs first, then check visibility (using shared visibility CTEs if needed for performance, with parity in `b37-visibility-cte-parity.test.ts`).
- **Result display & deep linking (`R1205`, `R1206`):** Results show subject, category, date, and `"Misfiled"` label — never body text. Link to `?tab=correspondence&entry=COR-...` (priority: matter → enquiry → quote). The target page loads that entry after the same visibility check and pins it at the top marked as the one from search (silent normal page if hidden).

#### E. Handover & privacy impact

- **Handover impact:** Zero edits to `src/server/matterHandoverServices.ts` or `src/server/leaverHandoverServices.ts`; lock order unchanged.
- **Audit entries:** Logging, uploading, downloading, flagging misfiled, and refiling write zero-PII `audit_entries` (`record_type = 'correspondence'`, IDs and action only — never subjects, bodies, or file names), filtered by `informationBarrierServices.ts` using `buildCorrespondenceVisibleSql`.

### 3. Migration, rollback, hosting models, API, Help & backlog

- **Migration:** **`0037_correspondence_manual_and_search_expand`** (`R1193`–`R1196`). Replaces `fn_correspondence_entries_permanent()` (leaving `0036` untouched), adds nullable immutable `request_key` + unique partial index, and adds trigram/FTS GIN indexes (body capped at 20,000 chars). `downSql` restores the exact `0036` trigger function, then drops the new indexes and `request_key` (safe with entries present). Older builds continue to send, log, anonymise, and convert with `0037` in place.
- **Hosting models:** Identical in `single_tenant` and `multi_tenant`; zero Bicep or env var changes.
- **API & config schema:** `@platform/core-api` stays **`2.12.0`**. Adds optional `correspondence.maxAttachmentSizeBytes` (default `10485760`, min `1024`, max `26214400`) to `core/schemas/tenant-config.schema.json` and `core/src/config-engine/index.ts`, read in runtime code (`tenant-config-usage.test.ts:518` green). Updates `actionPermissionGuard.test.ts:716-717` counts for `logManualCorrespondenceAction`, `markCorrespondenceMisfiledAction`, `refileCorrespondenceEntryAction`, and `POST /api/correspondence/upload`.
- **Help:** Update `src/docs/articles/correspondence-log.ts` (manual entries, closed matters, allowed file types & `.eml`/`.msg`, crash-orphan note, misfiled/refile workflow, global search) and `src/docs/articles/global-search.ts`.
- **Backlog (`docs/roadmap/feature-list.md` row `10` stays `Partly built`):** Append *"Manual correspondence entries (including closed matters), scanned multi-file uploads up to 10 MiB default with safe `.eml`/`.msg` attachment downloads (`evidenceUploadStore.ts` delete-on-failure pattern), misfiled/refile workflow without duplicating file bytes, and barrier/category-scoped global search (`S2-09b`)."* What's missing: *"Generated-document version history (`S2-13`) and live SharePoint Graph connection (`S2-16a`/`S2-16b`)."*

### 4. Tests

- **`core/tests/correspondence-manual-s209b.test.ts`** (two-tenant PG16): tampered IDs, forged claims, active matter/person/org/document barriers, staff matters, manual logging on closed matters, `R1157` category enforcement (legal secretary can log/view `quote` and `money_on_account`, blocked from `costs_update`), upload MIME allow-list (accepts `.txt`/`.eml`/`.msg`, rejects `.docm`/HTML/SVG/oversize/11th file), malware & magic-byte checks, `evidenceUploadStore.ts` delete-on-DB-failure cleanup, `.eml`/`.msg` `attachment` + `nosniff` download headers, misfiled/refile workflow (both source and target barrier/edit checks, single-copy bytes, no double-flag), global search visibility & zero-leak counts/snippets (incl. `R1157`, barriers, staff matters, and anonymised entries), zero-PII audit filtering.
- **`e2e/s2-09b-manual-correspondence.spec.ts`**: log a manual phone note on a matter with a PDF and `.eml` attachment, download safely, search by subject in global search, flag an entry misfiled with reason, refile to another matter, and confirm legal secretary cannot log or find a `costs_update` entry.

### 5. Out of scope

- Mailbox reading or Outlook add-in (`S2-D3`).
- Azure Blob storage or `DocumentStorageProvider` listing / orphan sweeps (`S2-D4`, `R1155`).
- Costs updates (`S2-10`), third-party instructions (`S2-11`), document versions (`S2-13`), live SharePoint (`S2-16a`/`S2-16b`).

### 6. Commits in order

1. Plan corrections (`R1193`–`R1206`, migration `0037`, later slices shifted +1).
2. Migration `0037_correspondence_manual_and_search_expand` and repository changes (`request_key`, anonymisation reason scrub, misfiled/refile updates, `getVisibleEntryById`) with tests.
3. `correspondence.maxAttachmentSizeBytes` config schema, `POST /api/correspondence/upload` (`evidenceUploadStore.ts` pattern, `.txt`/`.eml`/`.msg` magic-byte & basic safety check, per-file random ID, 25 MiB total limit).
4. `logManualCorrespondenceAction`, `markCorrespondenceMisfiledAction`, `refileCorrespondenceEntryAction`, `actionPermissionGuard` counts, zero-PII audit wiring.
5. Global search `'correspondence'` entity in `searchRepository.ts` using exact `0037` index expressions and separate category permission flags.
6. UI (Log correspondence modal, attachment upload, Misfiled/Refile dialogs, `?tab=correspondence&entry=` deep-link highlight), tests, E2E, Help updates, `feature-list.md` row `10`, release notes.

### 7. Risks

| Risk | Mitigation |
|---|---|
| Uploaded HTML or `.eml` executes script | Reject HTML/SVG; plain text only in DB; opaque `attachment` + `nosniff` downloads |
| Crash during upload leaves orphan file | Delete-on-DB-failure handles errors; crash limitation stated plainly in ADR 0008 and Help (`R1155`) |
| Refiling leaks target matter existence | Require edit and barrier access on both source and target; return uniform `404 NOT_FOUND` |
| Search leaks barriered or restricted category entries | Reuse `buildCorrespondenceVisibleSql` inside SQL `WHERE` before ranking and counting |

### 8. Owner spot check (after Stage 2 demo update)

Log a manual phone call and an email with a `.eml` or PDF attachment on a matter, download the attachment, find the entry through global search, flag an entry as misfiled with a reason and refile it to another matter, and check that a legal secretary can log and find a quote note but cannot see or log a `costs_update` entry.
