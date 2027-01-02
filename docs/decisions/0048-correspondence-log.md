# ADR 0048: Permanent Correspondence Log and Costs Update Record (`S2-09a`, `S2-09b`, `S2-10`)

- **Date:** 2027-01-01
- **Status:** Accepted (1 January 2027; incorporates `R1155`–`R1159`, `R1162`, `R1164`, `R1166`–`R1171`, and `R1193`–`R1213` for `S2-09b`)
- **Roadmap:** Stage 2 Work Package 3, slices `S2-09a` ([docs/roadmap/slices/s2-09a-correspondence-log.md](../roadmap/slices/s2-09a-correspondence-log.md)), `S2-09b` ([docs/roadmap/slices/s2-09b-manual-correspondence.md](../roadmap/slices/s2-09b-manual-correspondence.md)), and `S2-10` ([docs/roadmap/slices/s2-10-costs-updates.md](../roadmap/slices/s2-10-costs-updates.md)); Stage 2 decisions `S2-D3`, `S2-D4`, `S2-D5`, and `S2-D11`; backlog items `10` (*Document and correspondence management*) and `14` (*Costs updates*)
- **Builds on:** [ADR 0008](./0008-document-storage-provider-abstraction.md) (amended for `'correspondence'` category), [ADR 0027](./0027-email-sender-interface.md) (transactional email outbox), [ADR 0028](./0028-tenant-database-and-repositories.md) (tenant databases and repositories), [ADR 0030](./0030-tenant-aware-scheduler.md) (tenant-aware scheduler), [ADR 0041](./0041-pms-money-as-integer-pence.md) (integer pence), [ADR 0044](./0044-information-barriers.md) (information barriers), [ADR 0047](./0047-estimate-history-and-phase-budgets.md) (estimate history)

---

## 1. Context

Verified against `develop` (`0e062f9`), outbound client communication cannot serve as a permanent record today:

1. **Outbox retention scrubs content and attachments:** `scrubExpiredOutboxContent` (`core/src/tenancy/outboxRepository.ts:1407-1485`, default 30 days) clears content and deletes `public.email_outbox_attachments` bytes on terminal rows.
2. **Six client-facing email routes write independently:** Enquiry (`src/server/services.ts:15519`), quote (`services.ts:20296`, 4 callers), client care (`services.ts:39094`), chases (`services.ts:39758`), non-engagement (`src/server/engagementServices.ts:598`), and money on account (`src/server/moneyOnAccountServices.ts:835`). Internal notification routes (`notificationDeliveryServices.ts:658`, `services.ts:35050`) are excluded.
3. **Missing enquiry linkage:** `sendEnquiryEmailRecord` (`services.ts:15519-15528`) omits `enquiryId`.
4. **Queued is not sent:** Domain tables mark emails sent inside the enqueue transaction before `outboxDrain.ts` runs. Outcomes may still be `dropped_allowlist`, `dropped_barrier`, `dropped_chase_stopped`, or `failed_permanent`.
5. **Fail-closed template allow-list:** Unregistered client template keys are blocked as `UNRECOGNISED_OUTBOX_TEMPLATE` (`outboxRepository.ts:279-291, 2828-2845`).
6. **Saved role override trap:** `mergeRbacConfigOverlay` (`src/domain/rbac.ts:83-102`) replaces a role's permissions wholesale when a tenant has a saved `rbac_config_overrides` row.
7. **Storage and container boundaries (`R1155`):** `DocumentStorageProvider` has no listing method. On the demo (`local-fs`), scheduled job containers do not share the web app's disk volume, and `deleteObject` silently succeeds when a file is absent.
8. **Locked decisions:** `S2-D3` (auto-log outbound + manual entries only), `S2-D4` (no Azure Blob in Stage 2), `S2-D11` (never auto-send costs updates), plus WP3 split `R1164` (`S2-09a` and `S2-09b`).

---

## 2. Decision

### Part A — Permanent Correspondence Log (`S2-09a` and `S2-09b`)

#### 2.1 Delivery split (`R1164`)

- **`S2-09a` (migration `0036`, `@platform/core-api` `2.12.0`):** `R1151` and `R1152`, all three `0036` tables, triggers on entries and attachments, non-live reset function, shared client email writer across all 6 routes, real delivery-status sync, existing PDF `document_ref` links, per-category visibility, conversion, merge, anonymisation, and read-only list with safe download of auto-logged attachments.
- **`S2-09b` (migration `0037_correspondence_manual_and_search_expand`, no API bump):** manual entry form (including closed matters, `R1197`–`R1201`, `R1207`, `R1213`), scanned uploads and downloads, misfiled and refiled entries (`R1193`, `R1194`, `R1202`, `R1203`, `R1210`, `R1211`), idempotent `request_key` (`R1196`), and indexed global search (`R1195`, `R1204`–`R1206`, `R1208`, `R1209`). Manual, misfiled, and refile server actions return only `{ ok, entryId, created }` or error (`R1207`).

#### 2.2 Tables (`0036_correspondence_log_expand`)

Sequence `'COR'` allocates IDs formatted `COR-000001`.

1. **`public.correspondence_entries`:** `tenant_id`, `id`, `entry_source` (`'auto_outbox' | 'manual'`), `channel` (`'email' | 'letter' | 'phone' | 'meeting' | 'portal' | 'other'`), `direction` (`'outbound' | 'inbound' | 'internal_note'`), `category` (`'general' | 'enquiry' | 'quote' | 'quote_chase' | 'client_care' | 'non_engagement' | 'money_on_account' | 'money_on_account_chase' | 'chase' | 'costs_update' | 'third_party'`), `matter_id`, `enquiry_id`, `quote_id` (composite tenant FKs, at least one non-null), `subject`, `summary`, plain-text `body_text` (**never raw HTML**), `sender_display`, `recipients_json`, `linked_person_ids_json`, `linked_organisation_ids_json`, `occurred_at`, `logged_by_id`, `logged_at`, `outbox_id` (partial unique index where not null), `outbox_template_key`, `delivery_status` (`'logged' | 'queued' | 'sending' | 'sent' | 'dropped_allowlist' | 'dropped_barrier' | 'dropped_chase_stopped' | 'failed_permanent'`), `delivery_updated_at`, `delivery_failure_code`, `is_misfiled`, `misfiled_reason`, `misfiled_by_id`, `misfiled_at`, `refiled_to_entry_id`, `anonymised_at`. *(No `is_financial_sensitive` boolean — visibility is driven directly by `category`, `R1157`.)*
2. **`public.correspondence_attachments`:** `tenant_id`, `id`, `entry_id` (FK `ON DELETE RESTRICT`), `storage_mode` (`'document_ref' | 'correspondence_blob'`), `document_id`, `storage_provider`, `storage_key`, `file_name`, `mime_type`, `size_bytes`, `sha256`, `scan_status` (`CHECK (scan_status = 'clean')`), `created_at`, `anonymised_at`.
3. **`public.correspondence_pending_blob_deletions` (`R1155`):** `tenant_id`, `id`, `entry_id`, `attachment_id`, `storage_provider`, `storage_key`, `reason` (`'enquiry_anonymisation'`), `status` (`'pending' | 'deleted' | 'unavailable_local_fs'`), `attempts`, `last_error_code`, `created_at`, `deleted_at`.

#### 2.3 Server-enforced permanence on both tables (`R1156`, `R1162`)

- `trg_correspondence_entries_permanent` rejects deletes and historical edits, allowing only: (1) outbox delivery-status sync, (2) one-time `matter_id` backfill on conversion, (3) party-merge ID repointing, (4) one-time misfiled flag (`is_misfiled = TRUE`, trimmed `misfiled_reason >= 5` chars, `misfiled_by_id`, `misfiled_at`, optional `refiled_to_entry_id`, not anonymised, never self-refile — `R1193`), (4b) one-time `refiled_to_entry_id` `NULL → value` on an already-flagged non-anonymised entry (`R1193`), and (5) enquiry retention anonymisation scrub (only on non-matter entries where `OLD.matter_id IS NULL` and the new values are exactly the fixed scrubbed strings and empty summary/body/recipient/linked-party fields, setting `misfiled_reason = 'Anonymised'` when flagged — `R1185`, `R1194`). `0037` replaces `fn_correspondence_entries_permanent()` to add `4b`, the stricter misfiled check, `'Anonymised'` reason scrubbing, and immutable `request_key` (`R1196`); `0036` is untouched.
- **`trg_correspondence_attachments_permanent` (`R1156`, `R1185`):** rejects all deletes and edits on `public.correspondence_attachments`, allowing only enquiry retention anonymisation (`file_name = 'anonymised-attachment'` and `anonymised_at`, only once the parent entry has `anonymised_at IS NOT NULL`).
- **Non-live reset (`R1162`, `R1177`):** Following `reset_non_live_audit_log` in `0008`, `0036` creates `SECURITY DEFINER` `public.reset_non_live_correspondence_log(TEXT)` only in non-live databases (no public access, fixed `search_path`, raising `42501` in `_live`). No session variable bypass.

#### 2.4 Shared transactional writer, real delivery status & attachments (`R1155`)

- All six client-facing email routes (plus `S2-10` and `S2-11`) call `enqueueClientEmailWithCorrespondenceInTx` inside `withTenantTransaction` (fixing `enquiry.email` missing `enquiryId`, deduplicating idempotent replays via `created === false` + unique `outbox_id`, writing `delivery_status = 'queued'`). `clientEmailCorrespondenceGuard.test.ts` fails CI on direct `enqueueEmail*` calls from non-internal callers. Automated chases show the firm name as sender and record the system actor (`logged_by_id` has no FK to `people`), populating `linked_person_ids_json` and `linked_organisation_ids_json` from the parent record (`R1178`).
- **One database trigger for delivery status (`R1172`):** `0036` adds one `AFTER UPDATE OF status` trigger on `public.email_outbox` updating the linked `correspondence_entries` row in the same transaction (doing nothing if unlinked). Maps `pending` → `queued` (including retry returns), copies `last_error_code` only (never content), and clears `delivery_failure_code` when `sent`. Outbox scrubbing never changes the log.
- **Attachments (`R1155`, `R1173`):** Client care and non-engagement PDFs use `storage_mode = 'document_ref'` (zero duplication). Quote (all 4 callers of `enqueueQuoteOutboxAndChaseInTx`) and MOA PDFs write via `DocumentStorageProvider` category `'correspondence'` **before** the transaction starts (never while matters or quotes are locked), deleting on TX failure or deduplicated/early-return replay; if storage fails, the email is not sent. There is **no** orphan file sweep (no listing method on `DocumentStorageProvider`). Manual uploads use the `evidenceUploadStore.ts` delete-on-DB-failure pattern (noting plainly that a crash between write and DB commit can leave an orphan). Allowed MIME types: 11 `ALLOWED_EVIDENCE_MIMES` plus `.txt`, `.eml`, `.msg` (10 MiB default / 25 MiB max / 10 per entry; magic-byte + malware scan pre-write; `.eml`/`.msg` opaque download-only with `Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`; zero HTML rendering).

#### 2.5 Per-category visibility (`R1157`, Decision 5)

Zero new user permissions (`mergeRbacConfigOverlay` safety). `buildCorrespondenceVisibleSql` (`core/src/tenancy/visibilitySql.ts`) enforces:
- Parent visibility on matter, enquiry, or quote (including barriers and staff matters) plus direct `person`/`organisation` barrier checks on `linked_person_ids_json` and `linked_organisation_ids_json`.
- **Category-specific permission (`R1157`):**
  - `quote`, `quote_chase` → `quote:view` (legal secretaries and enquiries staff see quotes they send).
  - `money_on_account`, `money_on_account_chase` → `money_on_account:view`.
  - `costs_update` → `finance:view_matter`.
  - All other categories (`general`, `enquiry`, `client_care`, `non_engagement`, `chase`, `third_party`) → parent visibility only.
  - Manual entries follow the exact same permission rule for their chosen category.
- `document_ref` attachments also check per-document barriers; downloads require `document:download` or `document:view` (uniform `404 NOT_FOUND`). Downloading a correspondence attachment is intentionally **not** audited, matching generated document downloads. Download tokens are bound to the requesting user (`STORAGE_TOKEN_ACTOR_MISMATCH`).
- **Bank details masking (`R1191`):** In `money_on_account` and `money_on_account_chase` correspondence entries, `body_text` masks sort code, account number, and IBAN using `maskBankDetailForAudit` (last two characters visible) and keeps BIC as `[redacted]`. Outbound emails and attached PDFs retain full details for users allowed to see money on account.

#### 2.6 Exact enquiry anonymisation scope (`R1158`, `R1155`)

When `runEnquiryRetentionAnonymisationForTenant` (`services.ts:16657-16845`) anonymises an **unconverted** enquiry (converted matters are never touched):
- **Enquiry emails & manual enquiry entries:** scrubbed (`subject`, `summary`, `body_text`, `sender_display`, `recipients_json`, `linked_*_ids_json`, `anonymised_at`).
- **Unconverted quotes & quote chases linked to that enquiry:** scrubbed the same way if the quote is unconverted; converted quotes keep their record under the matter.
- **Non-engagement letters (`storage_mode = 'document_ref'`, `R1174`):** the correspondence entry and attachment `file_name` are scrubbed, while the `public.documents` row, its file, and `engagement_dispatches` are left untouched because a firm may need proof that it declined to act (retention policy tracked as backlog `B50`).
- **Blob deletion tracking (`R1155`, `R1175`):** each `'correspondence'` blob needing removal inserts a row in `correspondence_pending_blob_deletions` inside the transaction only when no non-anonymised attachment still uses it (`R1179`). Files are deleted **after** the transaction commits, retrying `pending` and `unavailable_local_fs` rows at the start of every anonymisation run (from job or web button). On `local-fs`, check `objectExists` before `deleteObject`; record `'unavailable_local_fs'` (never `'deleted'`) when the file is absent. One failure must not stop the rest, and failures are reported without personal data. On the web-app button, local disk files really are deleted.
- Pre-deployment scrubbed `email_outbox` rows are **not** imported (Decision 6); the UI says so plainly. Closed matters still accept manual entries.

---

### Part B — Permanent Record of Costs Updates (`S2-10`, `S2-D5`, `S2-D11`)

#### 2.7 Zero triple storage & non-live reset (`0040_costs_updates_expand`, `R1162`)

1. `matter_estimate_revisions` (`S2-07`) holds versioned estimates.
2. `public.matter_costs_update_prompts` (`CUP-000001`) and `public.matter_costs_updates` (`CU-000001`) hold prompt state, draft review state, and frozen numeric snapshot (`estimate_ex_vat_pence`, `spend_ex_vat_pence`, `fees_billed_pence`, `unbilled_wip_pence`, `used_pct_bps`, `pms_as_at_date`). `0040` defines non-live `SECURITY DEFINER` `public.reset_non_live_costs_updates(TEXT)` (`0008` pattern) so sent rows are protected in live.
3. `correspondence_entries` (`S2-09a`/`S2-09b`, `category = 'costs_update'`) holds the sole permanent record, PDF attachment, and live delivery status.

#### 2.8 Prompts, daily job, delivery lifecycle & recipients (Decisions 7–10, `R1166`–`R1171`)

- **One daily job only (Decision 7):** `costs-update-prompts` (`caj-costs-upd-${environment}`, `costs_update:run_prompts` `jobOnly` permission, ADR 0030, `08:00` local time). No second trigger after a PMS import.
- **Thresholds (Decision 8):** `matterCosts.costsUpdates.thresholdPercentages` defaults to `[75, 90, 100]` (optional per-matter override); fixed-fee and retainer matters are skipped unless enabled.
- **One prompt for the highest crossed threshold (`R1166`):** When spend jumps across multiple thresholds (e.g. 50% → 95%), raise **one** `'open'` prompt for the highest (`90%`) and record lower crossed thresholds as `'covered_by_higher'`.
- **Falling below and rising again (`R1169`, `R1184`):** Partial unique index covers active/sent/covered rows while **excluding `'resolved_below_threshold'`**. When spend drops below threshold before any update is sent, release **both** the open prompt and all lower `'covered_by_higher'` rows so re-crossing raises a new prompt.
- **Estimate revision without client notification (`R1167`, `R1183`):** Raise `revision_not_notified` **only for `source_kind = 'revision'`** (never `'migrated'` or `'initial'` `v1`) with its own partial unique index on `(tenant_id, matter_id, estimate_revision_id) WHERE prompt_kind = 'revision_not_notified'`. Sending a costs update stamps `client_communicated_at` and `client_acceptance_status = 'pending'` on that revision.
- **Delivery-linked prompt completion (`R1168`):** Queueing moves the prompt to `'awaiting_delivery'`. It completes **only** when the email reaches `'sent'` (or an offline update is recorded). If it hits `dropped_allowlist`, `dropped_barrier`, `dropped_chase_stopped`, or `failed_permanent`, reopen the prompt and its task with the failure reason.
- **Default recipients & joint clients (Decision 9, `R1170`):** Defaults to `instructingContactId`, then `clientId` (**never** `billingContactId`, which may be a third party). On joint-client matters, select `clientId` and all `additionalClientIds` by default and let the sender untick any. Keep barrier checks and off-client warnings.
- **Template registration & send safety:** Register `'costs_update.send'` in `CLIENT_FACING_OUTBOX_TEMPLATE_KEYS`; re-verify figures in-TX (`COSTS_UPDATE_FIGURES_CHANGED`); build with neutral placeholder wording pending owner approval before the Stage 2 demo check (Decision 10); exclude internal narratives, unagreed rates, write-offs, and other matters. Prompts use standard `public.tasks` rows (`'task_assigned'`, no ADR 0035 change), moving automatically in handovers.

---

## 3. Both Hosting Models (Rule 6)

Identical in `single_tenant` and `multi_tenant` modes. `S2-10` adds one Bicep Container Apps Job (`caj-costs-upd-${environment}`), automatically matched by `alrt-jobs-${resourceSuffix}`. On `local-fs` demo, `correspondence_pending_blob_deletions` handles container separation honestly (`R1155`).

---

## 4. Migration and Rollback (Rule 8)

- **`0036_correspondence_log_expand` (`S2-09a`):** Additive tables, triggers (entries, attachments, and `email_outbox` status sync), sequence `'COR'`, and non-live `public.reset_non_live_correspondence_log(TEXT)` (`R1177`: non-live only, `REVOKE ALL FROM PUBLIC`, fixed `search_path`). `downSql` refuses rollback if any row exists in `public.correspondence_entries` (matching `0034`); older app versions work with `0036` in place.
- **`0037_correspondence_manual_and_search_expand` (`S2-09b`, `R1193`–`R1196`):** Replaces `fn_correspondence_entries_permanent()` (leaving `0036` untouched), adds nullable immutable `request_key` + unique partial index on `(tenant_id, request_key) WHERE request_key IS NOT NULL AND request_key <> ''`, and adds trigram/FTS GIN indexes (`simple` FTS capped at `left(COALESCE(body_text, ''), 20000)`). Because the migration runs inside a transaction, the three `CREATE INDEX` statements briefly block writes to the correspondence log (acceptable while the tables are new and not live). `downSql` restores the exact looser `0036` trigger function, then drops the new indexes and `request_key` (discarding stored idempotency keys; safe with entries present).
- **Pre-merge review hardening (`S2-09b`, `R1214`–`R1217`):**
  - `R1214`: `lockAndCheckParentForWriteInTx` accepts an explicit required `{ lock: boolean }` option; `precheckManualCorrespondenceAccess` runs inside its read-only transaction with `{ lock: false }` so enquiry and quote file uploads no longer fail with PostgreSQL `25006`, while logging and refiling keep `{ lock: true }` in the existing lock order (`R1200`).
  - `R1215`: Same-actor `request_key` replays compare the chosen record (ignoring any `matter_id` added later on enquiry/quote conversion), category, channel, direction, date, trimmed subject, bank-masked summary and body, sender, recipients, order-independent `(fileName, sha256)` multiset, and any extra picked parties present in the stored lists. Exact matches return `{ ok: true, entry, created: false }` and delete duplicate uploaded files; mismatches return `CONFLICT` with `"This entry may already have been saved. Copy any changes you need, then close this form and check the log."`, keep the form open with its contents, refresh the log behind it, and delete the repeat's stored files. Different-actor conflicts keep the neutral message. Refile replays also return the neutral `CONFLICT` if asked for a different target record.
  - `R1216`: Server-side `requestKey` validation (for logging precheck, logging service, and refiling) accepts empty keys or up to `128` characters from `[A-Za-z0-9_-]`, returning `VALIDATION_ERROR` before any file is stored.
  - `R1217` (upload size): `POST /api/correspondence/upload` refuses requests with a missing or invalid `Content-Length` (`411`) or a declared length over the limit (`413`) before reading the request body, and Node's HTTP server reads no more body bytes than the declared `Content-Length`. No additional streaming wrapper is required.
- **`0040_costs_updates_expand` (`S2-10`):** Additive tables, sequences `'CUP'`/`'CU'`, nullable `matters.costs_update_thresholds_json`, and non-live `public.reset_non_live_costs_updates(TEXT)`. `downSql` drops function, tables, sequences, and column.
- **Demo reset order (`storePostgresImport.ts`, `R1177`):** Calls `reset_non_live_costs_updates(tenantId)` and `reset_non_live_correspondence_log(tenantId)` **before** clearing `documents`, `quotes`, `enquiries`, and `matters`.

---

## 5. Alternatives Considered

- **Disable 30-day outbox scrubbing:** Rejected; outbox is a transient delivery queue.
- **Add `correspondence:view` / `correspondence:log`:** Rejected; `mergeRbacConfigOverlay` replaces saved roles wholesale.
- **Add `listObjects` to `DocumentStorageProvider` for orphan sweeps:** Rejected (`R1155`); unnecessary scope for Stage 2.

---

## 6. Consequences

- Zero new user permissions (`S2-09a`, `S2-09b`, `S2-10`); one new `jobOnly` permission (`costs_update:run_prompts` in `S2-10`).
- `@platform/core-api`: `2.11.0 → 2.12.0` (`S2-09a`), unchanged in `S2-09b`, `2.14.0 → 2.15.0` (`S2-10`).
- `ADR 0008` amended and Accepted. `ADR 0027`, `ADR 0035`, `ADR 0042`, `ADR 0044`, and `ADR 0046` require no amendment.
