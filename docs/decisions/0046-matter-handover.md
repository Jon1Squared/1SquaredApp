# ADR 0046: Matter Handover Workflow, Ownership Controls and Extended Leaver Transfer (`S2-06`)

- **Date:** 2026-12-31
- **Status:** Proposed
- **Roadmap:** Stage 2 Work Package 2, slice `S2-06` (`docs/roadmap/slices/s2-06-matter-handover.md`); Stage 2 decisions `S2-D9`, `S2-D10` and `S2-D14`; backlog item `13` (*Matter transfer*)
- **Builds on:** [ADR 0014](./0014-staff-matter-access-by-permission.md) (staff matters), [ADR 0025](./0025-permission-enforcement-pattern.md) (permission enforcement), [ADR 0028](./0028-tenant-database-and-repositories.md) (tenant databases and repositories), [ADR 0032](./0032-registers-engine.md) (registers engine and undertaking owner transfer), [ADR 0044](./0044-information-barriers.md) (information barriers, Decisions 13 & 15 and Proposed staff-matter handover amendment)

---

## 1. Context

Today at `develop` (`a6d165b`), matter ownership changes happen in two disconnected ways:

1. **Direct edits on the matter form (`saveMatterRecord`, `src/server/services.ts:6759-6779`):** The `matter:reassign_ownership` check covers only `owningDepartmentId` and `owningTeamId`, omits `config: { rbac: matterRbacConfig }` (so tenant RBAC overrides are ignored), and runs under `if (existing)` (affecting saved drafts and prospective matters too). Fee earner, responsible partner, supervising partner, and team member changes require only `matter:edit`.
2. **Bulk leaver reassignment (`reassignLeaverOwnedRecords`, `src/server/services.ts:1634-2047`):** Moves `responsiblePartnerId`, `supervisingPartnerId`, and `leadFeeEarnerId` on **all** matters (including closed, archived, and aborted matters), moves open tasks and open enquiries, and updates SharePoint permissions for restricted matters only. It skips `opening_record_json.teamMemberIds`, `opening_record_json.relationshipPartnerId`, `opening_record_json.recordOwnerId`, `register_records` (including undertakings), `key_dates`, `quotes`, and SharePoint permission sync on ordinary matters. It also replaces `fromLeaverId` with `toEmployeeId` inside `restrictedAccessUserIds` on unbarriered staff matters without checking whether `toEmployeeId` is the person the staff matter is about.

Stage 2 decisions `S2-D9`, `S2-D10`, and `S2-D14` require a formal, audited handover workflow covering opened matters, acceptance by the incoming person, immediate transfer with confirmation for leavers, strict non-leaking barrier and staff-matter checks, and a simple extension point so later slices (`S2-11` third-party instructions and `S2-12` appointments) can join the handover.

---

## 2. Decision

### 2.1 Roles covered and scope (`S2-D10`, `S2-D14`)

- A matter handover covers the three core ownership roles: **`leadFeeEarnerId`**, **`responsiblePartnerId`**, and **`supervisingPartnerId`**. One handover may transfer one, two, or all three roles held by `fromPersonId`, plus an optional swap of `fromPersonId` to `toPersonId` in `opening_record_json.teamMemberIds`.
- **`S2-D10` and `S2-D14`:** On **opened** matters (where `matterHasOpened(existing)` is true), changing `leadFeeEarnerId`, `responsiblePartnerId`, `supervisingPartnerId`, `teamMemberIds`, `owningDepartmentId`, or `owningTeamId` requires `matter:reassign_ownership`, evaluated with `config: { rbac: matterRbacConfig }`. **Draft** and **Prospective** matters remain editable by anyone holding `matter:edit` so intake and opening teams can set matters up normally.
- **Edit form vs handover (recommended for owner decision):** All post-opening fee earner and partner changes route through the handover workflow (rather than direct edits on the matter edit form). Department and team changes remain permitted to `matter:reassign_ownership` holders when they do not change the fee earner or partner. Changing `practiceAreaId` on an opened matter must not silently clear `responsiblePartnerId` or `leadFeeEarnerId` (`src/components/MatterFormClient.tsx:7188-7210`).
- **Closed-like matters are left untouched:** Matters whose `matter_status` `systemKey` is `'closed'`, `'archived'`, or `'aborted'` (`aborted_lost`) are excluded from both interactive and leaver handovers. `'completed'` matters remain eligible (`S2-D15`).

### 2.2 Data model (`0035_matter_handovers_expand`)

Two new per-tenant tables managed by a dedicated repository (`TenantMatterHandoverRepository`) and host service (`src/server/matterHandoverServices.ts`), plus an additive status on both outbox tables:

1. **`public.matter_handovers`** (ID `HO-000001` via `tenant_record_sequences` counter `'HO'`):
   - `tenant_id TEXT NOT NULL`, `id TEXT NOT NULL` (`PRIMARY KEY (tenant_id, id)`).
   - `kind TEXT NOT NULL CHECK (kind IN ('interactive', 'leaver'))`.
   - `matter_id TEXT NULL` (FK `(tenant_id, matter_id) REFERENCES public.matters (tenant_id, id) ON DELETE RESTRICT`; nullable only when a `'leaver'` handover batch covers multiple matters).
   - `from_person_id TEXT NOT NULL`, `to_person_id TEXT NOT NULL` (FKs to `public.people` `ON DELETE RESTRICT`).
   - `roles_to_transfer_json JSONB NOT NULL` (array subset of `['leadFeeEarner', 'responsiblePartner', 'supervisingPartner']`).
   - `move_team_membership BOOLEAN NOT NULL DEFAULT FALSE`.
   - `handover_note TEXT NULL`.
   - `status TEXT NOT NULL CHECK (status IN ('proposed', 'accepted', 'declined', 'withdrawn', 'completed', 'cancelled'))`.
   - `proposed_by_id TEXT NOT NULL`, `proposed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
   - `decided_by_id TEXT NULL`, `decided_at TIMESTAMPTZ NULL`, `decision_note TEXT NULL`.
   - `confirmation_task_id TEXT NULL`, `confirmed_at TIMESTAMPTZ NULL`, `confirmed_by_id TEXT NULL`.
   - `expected_matter_row_version INTEGER NULL`.
   - `row_version INTEGER NOT NULL DEFAULT 1`, `updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()`.
   - Partial unique index preventing two overlapping `'proposed'` interactive handovers for the same `(tenant_id, matter_id)` when roles overlap.
2. **`public.matter_handover_items`** (immutable zero-PII ledger per handover):
   - `tenant_id`, `id`, `handover_id` (FK `ON DELETE CASCADE`), `record_type` (`'matter' | 'task' | 'enquiry' | 'quote' | 'key_date' | 'register_record' | 'person' | 'organisation' | 'outbox_email' | 'outbox_teams'`), `record_id`, `field_key`, `outcome` (`'moved' | 'skipped_closed' | 'skipped_staff_subject' | 'deferred_barrier' | 'cancelled_outbox' | 'flagged_manual'`), `occurred_at`.
3. **Outbox status widening:**
   - Add `'cancelled_handover'` to the `status CHECK` constraint on `public.email_outbox` and `public.teams_activity_outbox` so pending internal reminders and digests queued for the old owner are cancelled cleanly in the same transaction.

### 2.3 Interactive handover lifecycle and non-leaking refusals

- **States:** `proposed` → `accepted` (transfers ownership atomically), `declined` (by recipient), `withdrawn` (by proposer or another `matter:reassign_ownership` holder), or `cancelled` (system cancellation when the matter closes, changes ownership/version so the proposal is stale, or either person leaves before acceptance).
- **No-response:** Open proposals stay `'proposed'` with no automatic transfer; the proposer may withdraw or propose to a different colleague.
- **Permission checks (zero new permissions):**
  - Propose / withdraw: requires `matter:reassign_ownership` plus `canPersonAccessMatter` (with live `ViewerBarrierContext`) on the target matter.
  - Accept / decline: permitted only to the named `to_person_id` (must be an active employee, not a leaver, and pass eligibility re-checks on accept).
- **Non-leaking eligibility check (propose AND re-checked under `FOR UPDATE` on accept):**
  - Refuses `to_person_id` if they are: (a) not an active employee, (b) the primary/additional client or any `matter_parties` person / acting solicitor on the matter, or (c) excluded or denied by any active information barrier or non-barriered staff-matter allow-list (`canPersonAccessMatter` returning `false`).
  - Returns one uniform error code **`HANDOVER_RECIPIENT_INELIGIBLE`** and one plain-English message: *"This person cannot take over this matter. Choose another colleague or contact Risk & Compliance."*
  - Constant-step checks run before returning; zero barrier details, zero counts, zero recipient notifications, and zero-PII audit entries are emitted.

### 2.4 Leaver handover (`S2-D9`), confirmation and handover authority

- Requires both `employee:edit_core` and `matter:reassign_ownership` (reusing existing `reassignLeaverOwnedRecords` gate).
- Moves eligible open matters and linked open records **immediately** inside one transaction (locking `matters` in ascending `id` order, then child tables) and creates a confirmation task (`autoTrigger: 'handover_confirm'`) for `to_person_id` showing non-confidential counts of moved accessible items only (excluding barriered or held-back staff matters).
- Confirming acknowledges receipt (`confirmed_at`, `confirmed_by_id`) and does not gate ownership. Leaving it unconfirmed keeps the task visible in the recipient's task list without reverting ownership.
- **Undertakings and key dates under handover authority:** Because `admin` is excluded from `undertaking:manage` (`core/src/domain/rbac/registry.ts:953-963`) and solo-`admin` lacks `keydate:edit` (`src/domain/keyDates.ts:273-280`), the dedicated handover service moves open undertakings' `owner_id` (keeping `givenByPersonId` immutable per [ADR 0032](./0032-registers-engine.md)) and open key dates' `responsible_person_ids` through repository methods authorised by the handover check (`employee:edit_core` + `matter:reassign_ownership` for leavers, or verified `accepted` interactive handover), **without** granting `admin` interactive undertaking or key-date editing rights.
- **Barriered and staff matters:** Follow [ADR 0044](./0044-information-barriers.md) (including the Proposed staff-matter handover amendment): barriers are never widened, staff matters are never handed to the person they are about, and count-only review tasks are created in the same transaction.

### 2.5 Simple extension seam for `S2-11` and `S2-12`

`src/server/matterHandoverServices.ts` exposes a static typed array `HANDOVER_RECORD_PARTICIPANTS` where each future slice registers one small handler (`recordType`, `previewInTx`, `transferInTx`, `barrierCheckKey`). No dynamic plugin registry or generic workflow engine is built.

### 2.6 Handover note visibility and audit trail

- `handover_note` is stored on `public.matter_handovers` and returned **only** to users who pass `canPersonAccessMatter` (with live `ViewerBarrierContext`) on `matter_id`.
- `public.audit_entries` records only `handoverId`, `matterId` (or batch ID), `kind`, `fromPersonId`, `toPersonId`, `rolesTransferred`, `outcome`, and aggregate item counts — **never** `handover_note`, client names, matter titles, or barrier names.

---

## 3. Both Hosting Models (Rule 6)

The same build runs in single-tenant and multi-tenant modes. Both tables, the `'HO'` sequence, advisory locks (`pg_try_advisory_xact_lock`), and outbox updates run inside the authenticated tenant's own PostgreSQL database under `SET LOCAL ROLE`. No new environment variables, Bicep resources, or tenancy-mode branches are required.

---

## 4. Migration and Rollback (Rule 8)

- Migration `0035_matter_handovers_expand` is purely additive and reversible.
- `downSql` maps `email_outbox` and `teams_activity_outbox` rows with `status = 'cancelled_handover'` to `'dropped_allowlist'` before restoring the prior `CHECK` constraint (preserving delivery history, matching `0031`), drops `public.matter_handover_items` and `public.matter_handovers`, and removes `counter_key = 'HO'` from `public.tenant_record_sequences`.
- Existing open matters, tasks, enquiries, quotes, key dates, and register records are unaffected on deployment. Rolling back drops pending/historical handover workflow rows and notes but leaves already-transferred record ownership in place.

---

## 5. Alternatives Considered

- **Keep direct editing on opened matters and add a note box only:** Rejected because it does not satisfy `S2-D9` (acceptance for interactive handovers), leaves no lifecycle history, and misses cross-record updates.
- **Grant `admin` `undertaking:manage` and `keydate:edit` to run leaver handovers:** Rejected because it violates least privilege and ADR 0032's deliberate exclusion of `admin` from managing undertakings.
- **Build a generic cross-module workflow/registry framework for `S2-11` and `S2-12`:** Rejected as over-engineering; a typed static array of participant handlers is minimal and easy to test.

---

## 6. Consequences

- No new permissions are added to `PERMISSION_REGISTRY`.
- `@platform/core-api` bumps additively from `2.10.0` to `2.11.0` for handover types and audit action names.
- All interactive and leaver handovers obey one unified permission, barrier, staff-matter, SharePoint, calendar, and outbox rule set inside `src/server/matterHandoverServices.ts`, keeping `src/server/services.ts` within its line ceiling.
