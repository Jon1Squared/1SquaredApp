# ADR 0048: Permanent Correspondence Log and Costs Update Record (`S2-09`, `S2-10`)

- **Date:** 2027-01-01
- **Status:** Proposed
- **Roadmap:** Stage 2 Work Package 3, slices `S2-09` ([docs/roadmap/slices/s2-09-correspondence-log.md](../roadmap/slices/s2-09-correspondence-log.md)) and `S2-10` ([docs/roadmap/slices/s2-10-costs-updates.md](../roadmap/slices/s2-10-costs-updates.md)); Stage 2 decisions `S2-D3`, `S2-D4`, `S2-D5`, and `S2-D11`; backlog items `10` (*Document and correspondence management*) and `14` (*Costs updates*)
- **Builds on:** [ADR 0008](./0008-document-storage-provider-abstraction.md) (document storage providers; amended for `'correspondence'` category), [ADR 0027](./0027-email-sender-interface.md) (transactional email outbox), [ADR 0028](./0028-tenant-database-and-repositories.md) (tenant databases and repositories), [ADR 0030](./0030-tenant-aware-scheduler.md) (tenant-aware scheduler), [ADR 0041](./0041-pms-money-as-integer-pence.md) (integer pence), [ADR 0044](./0044-information-barriers.md) (information barriers), [ADR 0047](./0047-estimate-history-and-phase-budgets.md) (estimate history)

---

## 1. Context

Verified against `develop` (`0e062f9`), outbound client communication cannot serve as a permanent record today:

1. **Outbox retention scrubs content and attachments:** `scrubExpiredOutboxContent` (`core/src/tenancy/outboxRepository.ts:1407-1485`, default `30` days) clears `recipients_json`, `subject`, `html_body`, `text_body`, and `attachments_json`, and deletes all rows from `public.email_outbox_attachments` on terminal rows.
2. **Six client-facing email routes write independently:** Enquiry (`src/server/services.ts:15519`), quote (`services.ts:20296`, called from 4 paths), client care (`services.ts:39094`), communication chases (`services.ts:39758`), non-engagement (`src/server/engagementServices.ts:598`), and money on account (`src/server/moneyOnAccountServices.ts:835`). Internal notification routes (`notificationDeliveryServices.ts:658`, `services.ts:35050`) are excluded.
3. **Missing enquiry linkage:** `sendEnquiryEmailRecord` (`services.ts:15519-15528`) omits `enquiryId`, unlike the other five client routes.
4. **Queued is not sent:** Domain tables mark quotes, engagement dispatches, money on account requests, and chases as sent inside the enqueue transaction before `drainEmailOutboxForTenant` runs. Later outcomes can still be `dropped_allowlist`, `dropped_barrier`, `dropped_chase_stopped`, or `failed_permanent` (`core/src/api/index.ts:2195-2203`).
5. **Fail-closed template allow-list:** `CLIENT_FACING_OUTBOX_TEMPLATE_KEYS` (`outboxRepository.ts:279-291`) governs client emails. Unregistered client template keys are dropped as `UNRECOGNISED_OUTBOX_TEMPLATE` (`outboxRepository.ts:2828-2845`).
6. **Saved role override trap:** `mergeRbacConfigOverlay` (`src/domain/rbac.ts:83-102`) replaces a role's permissions wholesale when a tenant has a saved `rbac_config_overrides` row, rather than unioning newly added core permissions.
7. **Locked Stage 2 decisions:** `S2-D3` limits Stage 2 to outbound auto-logging plus manual entries (no mailbox reading or Outlook add-in). `S2-D4` defers Azure Blob storage until after Stage 2. `S2-D11` prohibits automatic costs-update emails; a human always reviews and sends.

---

## 2. Decision

### Part A — Permanent Correspondence Log (`S2-09`, `S2-D3`, `S2-D4`)

#### 2.1 Tables (`0036_correspondence_log_expand`)

Sequence `'COR'` allocates IDs formatted `COR-000001`.

1. **`public.correspondence_entries`:** `tenant_id`, `id` (`PRIMARY KEY (tenant_id, id)`), `entry_source` (`'auto_outbox' | 'manual'`), `channel` (`'email' | 'letter' | 'phone' | 'meeting' | 'portal' | 'other'`), `direction` (`'outbound' | 'inbound' | 'internal_note'`), `category` (`'general' | 'enquiry' | 'quote' | 'client_care' | 'non_engagement' | 'money_on_account' | 'chase' | 'costs_update' | 'third_party'`), `matter_id`, `enquiry_id`, `quote_id` (composite tenant FKs, nullable, at least one non-null), `subject TEXT NOT NULL`, `summary TEXT NULL`, `body_text TEXT NULL` (plain text only — **never raw HTML**), `sender_display TEXT NOT NULL`, `recipients_json JSONB NOT NULL DEFAULT '[]'::jsonb`, `linked_person_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb`, `linked_organisation_ids_json JSONB NOT NULL DEFAULT '[]'::jsonb`, `occurred_at TIMESTAMPTZ NOT NULL`, `logged_by_id TEXT NOT NULL`, `logged_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`, `outbox_id TEXT NULL` (partial unique index where `outbox_id IS NOT NULL`), `outbox_template_key TEXT NULL`, `delivery_status TEXT NOT NULL CHECK (delivery_status IN ('logged', 'queued', 'sending', 'sent', 'dropped_allowlist', 'dropped_barrier', 'dropped_chase_stopped', 'failed_permanent'))`, `delivery_updated_at TIMESTAMPTZ NULL`, `delivery_failure_code TEXT NULL`, `is_financial_sensitive BOOLEAN NOT NULL DEFAULT FALSE`, `is_misfiled BOOLEAN NOT NULL DEFAULT FALSE`, `misfiled_reason TEXT NULL`, `misfiled_by_id TEXT NULL`, `misfiled_at TIMESTAMPTZ NULL`, `refiled_to_entry_id TEXT NULL`, `anonymised_at TIMESTAMPTZ NULL`.
2. **`public.correspondence_attachments`:** `tenant_id`, `id` (`PRIMARY KEY`), `entry_id` (FK `ON DELETE RESTRICT`), `storage_mode` (`'document_ref' | 'correspondence_blob'`), `document_id TEXT NULL` (FK to `public.documents`), `storage_provider TEXT NULL`, `storage_key TEXT NULL`, `file_name TEXT NOT NULL`, `mime_type TEXT NOT NULL`, `size_bytes BIGINT NOT NULL`, `sha256 TEXT NOT NULL`, `scan_status TEXT NOT NULL CHECK (scan_status = 'clean')`, `created_at TIMESTAMPTZ NOT NULL`, `anonymised_at TIMESTAMPTZ NULL`.

#### 2.2 Server-enforced permanence

A `BEFORE UPDATE OR DELETE` trigger `trg_correspondence_entries_permanent` rejects all `DELETE` statements (unless `app.allow_tenant_reset = 'on'`) and rejects edits to historical content columns. Only five narrow updates are permitted:
1. Outbox delivery-status sync (`delivery_status`, `delivery_updated_at`, `delivery_failure_code`).
2. One-time `matter_id` backfill when an enquiry or quote converts to a matter.
3. Party-merge ID repointing on `linked_person_ids_json` and `linked_organisation_ids_json`.
4. One-time misfiled flag (`is_misfiled`, `misfiled_reason`, `misfiled_by_id`, `misfiled_at`, optional `refiled_to_entry_id`).
5. Enquiry retention anonymisation scrub (setting `anonymised_at` and scrubbing personal data).

Mistakes such as filing on the wrong matter are corrected by flagging the original entry misfiled and creating a new entry linked via `refiled_to_entry_id`, preserving history.

#### 2.3 Shared transactional writer and AST guard

All six existing client-facing email routes (and `S2-10` / `S2-11` later) call one shared helper, **`enqueueClientEmailWithCorrespondenceInTx`**, inside their existing `withTenantTransaction`:
- Fixes `sendEnquiryEmailRecord` (`services.ts:15519`) to pass `enquiryId: enq.id`.
- Checks whether `enqueueEmailInTx` returned `created === false` (idempotent replay) and relies on the partial unique index on `outbox_id` so replays never double-log.
- Inserts the correspondence entry with `delivery_status = 'queued'` (never `'sent'`).
- Enforced by **`src/server/__tests__/clientEmailCorrespondenceGuard.test.ts`**, which fails CI if any non-test caller invokes `enqueueEmail*` directly without going through the shared helper (except the two registered internal notification routes).

#### 2.4 Real delivery status sync

Every status update in `core/src/tenancy/outboxRepository.ts`, `informationBarrierRepository.ts:2659-2680`, and `chasingRepository.ts:135-183` updates the linked `correspondence_entries` row in the same transaction (`queued` → `sending` → `sent` | `dropped_allowlist` | `dropped_barrier` | `dropped_chase_stopped` | `failed_permanent`). A blocked, dropped, or failed email never displays as sent.

#### 2.5 Attachment storage, scanning and safe downloads

- **Zero duplicate bytes for existing documents:** Client care (`services.ts:39066`) and non-engagement (`engagementServices.ts:575-596`) PDFs already exist in `public.documents`; their correspondence attachments use `storage_mode = 'document_ref'`.
- **`'correspondence'` storage category (`ADR 0008` amendment):** Manual uploads and inline-only Quote/MOA/Costs-Update PDFs store bytes via `DocumentStorageProvider` under category `'correspondence'`. Under `S2-D4`, the demo continues using `local-fs` on a single replica (noting files may not survive redeployment until `azure-blob` arrives before the first hosted live client).
- **Orphan cleanup:** Uploads follow scan → `putObject` → DB transaction; any DB failure deletes the written blob in a `catch` block. A daily 24-hour orphan sweep runs inside the existing `usage-retention-purge` job to remove any unreferenced `'correspondence'` blobs left by crashes.
- **File rules and XSS safety:** Allowed types are the 11 evidence MIME types (`src/server/services.ts:32721-32741`) plus `.txt`, `.eml`, and `.msg`. Macro-enabled files, HTML, SVG, scripts, and executables are refused. Default cap is 10 MiB (`correspondence.maxAttachmentSizeBytes`, max 25 MiB) and max 10 attachments per entry. `scanBytesForMalwareAndMacros` and magic-byte checks run before storage. `.eml` and `.msg` are treated strictly as opaque downloadable files (`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: no-store`). Outside HTML is never rendered in the page.

#### 2.6 Visibility, lifecycle, permissions and boundaries

- **Unified SQL predicate (`buildCorrespondenceVisibleSql` in `core/src/tenancy/visibilitySql.ts`):** Requires visibility on the parent matter, enquiry, or quote; applies direct `person` and `organisation` information barrier checks to `linked_person_ids_json` and `linked_organisation_ids_json`; requires `finance:view_matter` when `is_financial_sensitive = TRUE` (`quote`, `money_on_account`, `costs_update`, and quote/MOA chases); and checks per-document barriers for `document_ref` attachments. Enforced identically across lists, counts, global search (`'correspondence'`), attachment downloads (uniform `404 NOT_FOUND`), and audit filtering (`src/server/informationBarrierServices.ts`).
- **Conversion, merge and retention:** `finalizeEnquiryConversionToMatter` and `finalizeQuoteConversionToMatter` backfill `matter_id` onto linked entries. `executeMergeInTransaction` (`core/src/tenancy/partyRepository.ts:4030`) repoints person and organisation IDs. `runEnquiryRetentionAnonymisationForTenant` (`services.ts:16657-16845`) scrubs subject/summary/body/recipients/sender/file names on enquiry-only entries (never converted matters) and deletes their `'correspondence'` blobs post-commit.
- **Historical rows:** Partially scrubbed pre-deployment `email_outbox` rows are not backfilled; the UI shows an honest note stating the log records correspondence from deployment onwards.
- **Permissions:** Zero new user permissions. Reuses parent record visibility plus `matter:edit` / `enquiry:edit` / `quote:edit` for manual logging, `finance:view_matter` for financial entries, and `document:download` / `document:view` for attachments. This avoids locking out tenants with saved `rbac_config_overrides` rows (`mergeRbacConfigOverlay` trap).
- **Closed matters:** Manual entries (such as post-closure calls or letters) remain allowed on closed matters; automatic emails remain governed by their sending workflow.
- **Clear separation from existing stores:** The **Correspondence log** holds the permanent timeline of client communications and delivery outcomes; the **Documents list** holds generated 1Squared documents; the **SharePoint correspondence folder** holds collaborative matter files in Microsoft 365.

---

### Part B — Permanent Record of Costs Updates (`S2-10`, `S2-D5`, `S2-D11`)

#### 2.7 Zero triple storage

Each record keeps one distinct job:
1. **`matter_estimate_revisions` (`S2-07`):** Stores versioned 1Squared estimates.
2. **`matter_costs_update_prompts` (`CUP-000001`) and `matter_costs_updates` (`CU-000001`, `0039_costs_updates_expand`):** Store threshold prompt deduplication (`UNIQUE (tenant_id, matter_id, estimate_revision_id, threshold_pct)`), draft review state, and a frozen numeric figure snapshot (`estimate_ex_vat_pence`, `spend_ex_vat_pence`, `fees_billed_pence`, `unbilled_wip_pence`, `used_pct_bps`, `pms_as_at_date`).
3. **`correspondence_entries` (`S2-09`, `category = 'costs_update'`, `is_financial_sensitive = TRUE`):** Holds the sole permanent record of the sent email/letter/phone call, PDF attachment (`storage_mode = 'correspondence_blob'`), and live email delivery status.

#### 2.8 Prompts, review and never auto-sent (`S2-D11`)

- A dedicated scheduled job **`costs-update-prompts`** (`caj-costs-upd-${environment}`, `costs_update:run_prompts` `jobOnly` permission, ADR 0030, `08:00` local time) plus a post-PMS-import sweep evaluate 1Squared ex-VAT fee estimates against `fees_billed_pence + unbilled_wip_pence`.
- Firm thresholds live in `matterCosts.costsUpdates.thresholdPercentages` (default `[75, 90, 100]`, optional per-matter override), unifying the previous `75%`/`80%`/`85%` defaults and relegating PMS `estimate_alert_pct` to read-only reference.
- Prompts create a non-financial `costs_update_prompt` task and `'task_assigned'` notification (no ADR 0035 change) for the first active, barrier-permitted `finance:view_matter` holder in order: `leadFeeEarnerId` → `responsiblePartnerId` → `supervisingPartnerId`. Because it uses a standard `public.tasks` record, handovers move it automatically through the existing `task` participant in `HANDOVER_RECORD_PARTICIPANTS`.
- **Template registration:** `'costs_update.send'` is added to `CLIENT_FACING_OUTBOX_TEMPLATE_KEYS` (`outboxRepository.ts:279-291`) so `outbox-drain` never blocks it as `UNRECOGNISED_OUTBOX_TEMPLATE`.
- **Send-time safety:** Re-checks figures inside the send transaction and rejects stale drafts with `COSTS_UPDATE_FIGURES_CHANGED` if the estimate, spend, or `pms_as_at_date` changed since drafting. Drafts exclude internal time narratives, unagreed rates, write-offs, and other matters.
- **Recipients and offline updates:** Resolves `billingContactId` → `instructingContactId` → `clientId`, supports selectable `additionalClientIds`, warns on third-party payer consent, enforces barriers, flags off-client addresses in audit, and allows logging phone/letter/meeting updates without sending email.
- **Fee bases and closure:** `promptOnFixedFeeMatters` defaults to `false`; capped matters compare against `agreed_cap_ex_vat_pence`; retainer matters skip auto-prompts unless custom thresholds are set; CFA/DBA matters track against the active estimate if set. Closing a matter closes open prompts, drafts, and prompt tasks non-blockingly.

---

## 3. Both Hosting Models (Rule 6)

Identical in `single_tenant` and `multi_tenant` modes. Tables, triggers, sequences, and outbox sync run in the tenant's PostgreSQL database under `SET LOCAL ROLE`. `S2-10` adds one Bicep Container Apps Job (`caj-costs-upd-${environment}`), automatically matched by the existing `alrt-jobs-${resourceSuffix}` KQL rule.

---

## 4. Migration and Rollback (Rule 8)

- **`0036_correspondence_log_expand` (`S2-09`):** Purely additive tables, trigger, and sequence `'COR'`. No backfill of scrubbed outbox rows. `downSql` drops the trigger, tables, and sequence row (destructive for logged correspondence).
- **`0039_costs_updates_expand` (`S2-10`):** Purely additive prompt/update tables and sequences `'CUP'`/`'CU'`. `downSql` drops both tables and sequence rows; correspondence entries already logged remain intact.

---

## 5. Alternatives Considered

- **Disable 30-day outbox scrubbing:** Rejected; outbox is a transient delivery queue carrying raw HTML and inline bytes, not a permanent record.
- **Add `correspondence:view` and `correspondence:log` permissions:** Rejected; `mergeRbacConfigOverlay` replaces saved role permissions wholesale, risking lockouts on existing tenants.
- **Add a new `NotificationKind` for costs prompts:** Rejected; reusing `'task_assigned'` avoids amending ADR 0035 and keeps user preferences consistent.

---

## 6. Consequences

- Zero new user permissions (`S2-09` and `S2-10`); one new `jobOnly` permission (`costs_update:run_prompts` in `S2-10`).
- `@platform/core-api` bumps additively: `2.11.0 → 2.12.0` (`S2-09`) and `2.14.0 → 2.15.0` (`S2-10`, after `S2-07`/`S2-08`).
- `ADR 0008` receives a short amendment for `'correspondence'` (and `'evidence'`). `ADR 0027`, `ADR 0035`, `ADR 0042`, `ADR 0044`, and `ADR 0046` require no amendment.
