# S1-09b: Client (`Person`, `Organisation`) and Document Information Barriers (`33`, Part 2)

| | |
|---|---|
| Backlog | Row `33` (Information barriers — **moves from `Partly built` to `Completed`** under the strict bar once `S1-09b` passes, with `R896` SharePoint direct-upload scope recorded as a known limit) |
| Decision | Stage 1 decisions `S1-D9`, `S1-D12`, WP4 plan decisions `5–17` (`29 Nov 2026`); Accepted (29 Nov 2026) [ADR 0044](../../decisions/0044-information-barriers.md); builds on [S1-09a](./s1-09a-barrier-core-and-matter-barriers.md), [ADR 0014](../../decisions/0014-staff-matter-access-by-permission.md), [ADR 0019](../../decisions/0019-inheritance-based-document-permission-model.md), [ADR 0028](../../decisions/0028-tenant-database-and-repositories.md), [ADR 0029](../../decisions/0029-finance-data-delivery.md), [ADR 0032](../../decisions/0032-configurable-registers-engine.md), and [ADR 0039](../../decisions/0039-client-due-diligence-cdd-workflow.md) |
| Stage plan | [docs/roadmap/stage-1-plan.md](../stage-1-plan.md), WP4 (`S1-09b`, third and final slice of WP4 after `S1-14` and `S1-09a`) |
| Branch | `s1-09b-client-and-document-barriers`, from merged `develop` (post-`S1-09a`), targeting `develop` |
| Change class | Core tenancy visibility extensions (`buildPersonVisibleSql`, `buildOrganisationVisibleSql`, `buildDocumentVisibleSql`, client cascades, party merge repointing, zero schema migration needed); Core doc-gen & search barriers (`target_type` `'person' | 'organisation' | 'document'`); Host service extensions (`informationBarrierServices.ts` lifts `S1-09a` target-type gate, Decision 5 cascades, Decision 6 employee-person refusal `BARRIER_EMPLOYEE_TARGET_FORBIDDEN`, `R897` `previewClientBarrierImpactAction`, client rate overrides `#33`, party notes/links/merge & `R900` redacted conflict/duplicate detection `#3`/`#28`/`#40`/`#41`, pickers `#29`, `JOB_PERMISSIONS` client/doc recipient checks); `/barriers` full multi-target UI (`R897`); Plain-English Help (`R896`); extended SQL/TS parity (`R890`) & `12`-surface × 4-case tests |
| Layer | Core RBAC & Document-generation domains (`core/src/domain/`), Core tenancy (`core/src/tenancy/`), Host server & actions (`src/server/`, `src/app/`), Host UI (`src/components/`), Docs (`src/docs/`, `docs/`) |
| Size | **M** (`2.5–3.0` days — matches the `2.5–3` day target) |
| Depends on | `S1-09a` merged on `develop` (`0031` schema + `ViewerBarrierContext` + `visibilitySql.ts` + `informationBarrierServices.ts` foundation); Accepted [ADR 0044](../../decisions/0044-information-barriers.md) |
| Blocking manual tasks | None in dev/test; no Stage 1 §8 manual task required |
| Baseline | Merged `S1-09a` atop `develop` (`cd64a46` baseline line citations below verified against `cd64a46`) |

> **Reference to shared audit in `S1-09a`:** The shared codebase audit at `cd64a46` (existing restriction checks in `S1-09a §2.1`, four-rules-to-one convergence in `§2.1a`, visibility helper inventory in `§2.2`, and all `102` `R884` call sites in `§2.2b`) lives in [S1-09a](./s1-09a-barrier-core-and-matter-barriers.md) and is not duplicated here. This plan covers exclusively **`person`**, **`organisation`**, and **`document`** barriers, **Decision 5** client cascades, **Decision 6** employee-person guard, **`R897`** `/barriers` preview UI, and **`R896`** generated-document scope across the **`12`** client/document surfaces below.

---

## 1. Change Class and Layer Breakdown

| Part | Change class | Layer |
|---|---|---|
| Schema migration | **None required** (`0031` in `S1-09a` already ships the 4-value `target_type` CHECK and `email_outbox`/`teams_activity_outbox` `target_person_id`/`target_organisation_id` columns) | — |
| Target-scoped barrier hydration extended to `person`, `organisation`, `document`, and matter `client_id` / `additional_client_ids_json` cascades (`R889`) | Core tenancy data layer | `core/src/tenancy/informationBarrierRepository.ts` (`listBarrierContextForTargets`, employee-person check `BARRIER_EMPLOYEE_TARGET_FORBIDDEN`), `visibilitySql.ts` |
| Party, Document, Matter, Intake/Quote, Task, Register, Search, Rate-override & Outbox client/document enforcement; merge repointing (`executeMergeInTransaction`) | Core tenancy repositories & doc-gen | `partyRepository.ts`, `documentRepository.ts`, `matterRepository.ts`, `intakeQuoteRepository.ts`, `taskWorkflowRepository.ts`, `registerRepository.ts`, `searchRepository.ts`, `core/src/domain/document-generation/{permissions,generationService}.ts`, `core/src/integrations/*/outboxDrain.ts` |
| Lift `BARRIER_TARGET_TYPE_NOT_ENABLED_YET`; Decision 5 client cascades (`getClientPmsViewBundle`, PMS links client tabs, prior matters `#42`, `/api/matters/extract` CRM candidates, client CDD `#43`, client rate overrides `#33`, notes/links/merge `#40`–`#41`, delete generated doc `#44`, `JOB_PERMISSIONS` recipient checks `R894` & calendar sync `#35`); add `previewClientBarrierImpactAction` (`R897`, `160 -> 161` guarded actions) | Host server services, routes & actions | `src/server/informationBarrierServices.ts`, `documentGenerationServices.ts`, `pageLoaders.ts`, `services.ts`, `actionPermissions.ts`, `src/app/actions.ts`, `src/app/api/{documents/download,evidence/download,matters/extract}/route.ts` |
| Full `/barriers` UI enabling `person`, `organisation`, and generated `document` targets, `R897` pre-filled team allow-list + live cascade counts (`matters`, `enquiries`, `quotes`), employee-target feedback, conflict-review extension | Host UI | `src/components/BarriersClient.tsx`, `MatterProfileClient.tsx` |
| Plain-English Help extension (`R896` generated-doc-only note), `R890` extended parity tests, `12`-surface × 4-case PG16 tests, row `33` -> `Completed` | Help, docs & tests | `src/docs/articles/information-barriers.ts`, related Help articles, `docs/release-notes.md`, `docs/roadmap/feature-list.md`, `core/tests/information-barriers-s109b.test.ts` + surface suites |

---

## 2. Current State (`cd64a46`) — Client (`Person`, `Organisation`) & Document Surfaces (`12` Surfaces)

*Status values: `Yes` = uses central helper (`0`); `Partly` = uses matter barriers from `S1-09a`, missing direct `person`/`organisation`/`document` or Decision 5 cascade (`2`); `No` = zero client or document barrier enforcement (`10`). Every surface below is disjoint from `S1-09a`'s `34` surfaces.*

| # | Surface | Verified File(s) & Lines (`cd64a46`) | Already Central Helper? | Gap & Required `S1-09b` Change |
|---|---|---|---|---|
| 2 | **People lists, detail & edit** (`/people`, `/people/[id]`, `/people/[id]/edit`, attention queues) | `partyRepository.ts:1485, 1592, 3814, 4758, 4955–5093, 5463–5503`, `pageLoaders.ts:1237–1800` | **No** | Apply `buildPersonVisibleSql(alias, viewerParam)` (`NOT buildTargetBarrierHiddenSql('person', ...)`) across `getPersonById`, `listPeoplePageWithCount`, `searchPeople`, `listPeopleOwnedByPerson`, `listPeopleRequiringAttention`, and people loaders; return `null`/omitted cleanly when blocked. |
| 3 | **Organisations lists, detail, edit, corporate groups & conflict matching (`R900`)** | `partyRepository.ts:1961, 1977, 3838, 3952, 4784, 5302–5544`, `pageLoaders.ts:1850–2300` | **No** | Apply `buildOrganisationVisibleSql(alias, viewerParam)` across organisation list/detail/edit readers, `listOrganisationsRequiringAttention`, and `expandCorporateGroupOrganisationIds` (omitting barriered subsidiaries/parents from corporate-group navigation). **Conflict-search rule (`R900`):** conflict searches always match barriered client and corporate-group records across `people`, `organisations`, and `matters` — never filter barriered targets out of conflict traversal. For a viewer outside the barrier, each barriered match shows only as a redacted restricted match (no name, no matter, no ID), is counted, and sends the conflict check to Risk & Compliance as restricted matches do today. |
| **28** | **Person & organisation notes, links and merge history** | `pageLoaders.ts:1504–1506, 2095–2099`, `partyRepository.ts` (`listLinksForEntities`, `listNotesForRecord`, `listMergeHistoryForEntity`) | **No** | When the profile subject (`person` or `organisation`) is barriered, page loader returns `null` before loading notes, links, or merges. Additionally, filter `listLinksForEntities` and `listMergeHistoryForEntity` against `buildPersonVisibleSql` / `buildOrganisationVisibleSql` so an unbarriered counterparty profile omits links/merge history naming a barriered counterpart. |
| **29** | **Entity picker & autocomplete** (person, organisation & client hits) | `services.ts:37429–37650` (`searchEntityPickerRecord`), `src/app/actions.ts:2136` | **No** | Apply `buildPersonVisibleSql` and `buildOrganisationVisibleSql` across SQL picker queries and `corporateGroupOfOrgId` expansion (`services.ts:37483–37509`); add dedicated 4-case autocomplete test (`#29`). |
| **30b** | **Party-related existence counts** (`getMatterPartyUsageSummary`) | `matterRepository.ts:3127`, `pageLoaders.ts:4587` | **No** | **Case decision — Accept:** `getMatterPartyUsageSummary` on Administration returns aggregate taxonomy totals by relationship/capacity/work-type (`{ byRelationshipCode, byCapacityCode, byWorkTypeSubcategoryId }`) with zero client or matter IDs/names, consistent with Decision 7 masked admin totals. Ensure `countVisibleActiveMattersByOrgIds` (`matterRepository.ts:3051`, converged in `S1-09a`) reflects Decision 5 client cascades (`buildMatterHiddenFromViewerSql`). |
| **33** | **Client rate overrides & parent corporate-group chain** | `services.ts:30302–30580` (`listClientRateOverridesRecord`, `saveClientRateOverrideRecord`, `deleteClientRateOverrideRecord`, `:30383–30395`) | **No** | Enforce `ViewerBarrierContext` (`canPersonAccessBarrierTarget(clientType, clientId)`) across list, save, and delete — and filter parent corporate-group nodes (`:30383–30395`) so neither `parentOrganisationId` nor inherited parent rate overrides leak a barriered parent client (`NOT_FOUND` on denied). |
| **40** | **Duplicate candidate scans, `possibleMatchIds`, dismissal & party merge (`R900`)** *(found in revision)* | `services.ts:11864` (`dismissDuplicateMatch`), `:12035` (`executeMerge`), `:12540` (`findCandidateDuplicatesForRecord`), `pageLoaders.ts:1531–1534, 2123–2126`, `partyRepository.ts:2485` | **No** | **Duplicate detection always matches barriered records (`R900`):** never strip barriered people or organisations out of duplicate candidate generation (`findCandidateDuplicatesForRecord` / `findSqlDuplicateCandidates` / `possibleMatchIds`). For a viewer outside the barrier, any matched barriered party is returned solely as a redacted `"possible duplicate: restricted record, refer to Risk & Compliance"` candidate (zero name, address, email, or record ID); dismissing or merging such a restricted candidate stays refused (`NOT_FOUND` / `FORBIDDEN`), and `executeMergeInTransaction` (`partyRepository.ts:2485`) repoints `information_barrier_targets` onto the surviving master when allowed. |
| **41** | **Person–organisation link & party note writes** *(found in revision)* | `services.ts:4820` (`saveLink`), `:4951` (`deleteLink`), `:5005–5097` (`addNoteToRecord` for `'person'` / `'organisation'`) | **No** | Check `ViewerBarrierContext` on both `personId` and `organisationId` in `saveLink`/`deleteLink` (which otherwise write counterpart names into `audit_entries`) and on `recordType` `'person'`/`'organisation'` in `addNoteToRecord`. |
| **42** | **Client prior matters & CDD summary lookup** *(found in revision)* | `services.ts:38096–38260` (`listClientPriorMattersRecord`), `actions.ts:2157`, `pageLoaders.ts:3209` | **No** | Check `ViewerBarrierContext` for each requested client ID before loading prior matters or returning `cddSummaries`, returning empty/masked status without exposing whether an excluded client is barriered or clean. |
| **43** | **Client CDD registers, client-mode registers & client evidence** *(client target split of #13 & #22)* | `registerRepository.ts:89–133, 643–830`, `services.ts:31278` (`assertActorCanAccessClientCddSubject`), `:34535–35100` (`assertActorCanAccessEvidenceSubject`), `api/evidence/{upload,download}/route.ts` | **Partly** | Extend `buildRegisterEmployeeClientVisibleSqlPredicate` (`registerRepository.ts:89–133`) with `NOT buildTargetBarrierHiddenSql('person'|'organisation', ...)` and enforce client `ViewerBarrierContext` in `assertActorCanAccessClientCddSubject`, `assertActorCanAccessEvidenceSubject`, and `executeRegisterRemindersForTenant` for client-only CDD rows (`matter_id IS NULL`). |
| **44** | **Direct per-`document` barriers & document delete/download/search** *(document split of #6, #19, #26)* | `documentRepository.ts:713–880`, `core/src/domain/document-generation/{permissions,generationService}.ts` (`:697, :740`), `documentGenerationServices.ts:1069, 1851, 1874` (`deleteGeneratedDocumentService`), `api/documents/download/route.ts`, `searchRepository.ts:287` | **No** | Enable `'document'` targets across `buildDocumentVisibleSql` (`TenantDocumentRepository`), `searchRepository` (`document_hits`), `canActorAccessGeneratedDocument` (downloads & doc snapshot), and `deleteGeneratedDocumentService` (`:1874`) without hiding parent matters or SharePoint folders (`R896`). |
| **45** | **Client cascades across matters, enquiries, quotes, client PMS bundles, Admin PMS client tabs, extraction, audit, search, notifications & jobs** *(Decision 5)* | `visibilitySql.ts` (`client_id` & `additional_client_ids_json`), `intakeQuoteRepository.ts` (`linked_person_id`, `linked_organisation_id`), `searchRepository.ts` (`person_hits`, `organisation_hits`), `services.ts:18570` (`getClientPmsViewBundle`), `:38401–38520` (`buildPmsLinksAdminDataFromSnapshot`), `:18782, 18852` (`linkPmsRecord`/`unlinkPmsRecord`), `:2106` (`listAuditEntriesForRecord` party/doc), `task_linked_records` (`person`/`organisation`), `/api/matters/extract` CRM extraction candidates, `JOB_PERMISSIONS` (`R894`) & `#24` outbox drain | **Partly** | Activate Decision 5 client cascades through BOTH `client_id` and `additional_client_ids_json` (matters, enquiries, quotes, PDFs, tasks, registers, key dates, calendar sync, chases, MOA, notifications, digests, outbox drain `target_person_id`/`target_organisation_id`, Firm/Per-record Audit Log, AI extract CRM candidates, PMS client roll-ups, and Admin PMS links client tabs). |

**`S1-09b` Surface Totals:** **`12`** surfaces — **`0`** `Yes`, **`2`** `Partly` (`#43`, `#45`), and **`10`** `No` (`#2, #3, #28, #29, #30b, #33, #40, #41, #42, #44`) — all **`12`** require `S1-09b` implementation. *(Combined Stage 1 barrier scope across `S1-09a` (`34`) and `S1-09b` (`12`) = **`46`** distinct surfaces, zero overlap.)*

---

## 3. Design & Functional Specification (`S1-09b` Settled Rules)

1. **Lifting the `S1-09a` Target Gate (`person`, `organisation`, `document`):**
   - Removes the `BARRIER_TARGET_TYPE_NOT_ENABLED_YET` restriction in `informationBarrierServices.ts`, `/barriers`, and conflict review so barriers can target `'matter'`, `'person'`, `'organisation'`, and `'document'` (generated documents in `public.documents`), separately or combined on one barrier (`BAR-...`).
   - **Decision 6 Employee-Person Refusal:** Creating or editing a `'person'` target checks `people.is_employee` and employment history inside `withTenantTransaction` (`FOR SHARE`); active and former employees fail with named error `BARRIER_EMPLOYEE_TARGET_FORBIDDEN` (`400 VALIDATION_ERROR`: `"Firm employees (current or former) cannot be set as person barrier targets. Restrict the employee's staff matter instead."`).
   - **Decision 5 Client Cascade:** `visibilitySql.ts` and `ViewerBarrierContext` cascade every active barrier targeting `('person', P)` or `('organisation', O)` onto:
     - All matters where `client_id IN (P, O)` OR `additional_client_ids_json ? targetId`;
     - All enquiries linked via `linked_person_id` / `linked_organisation_id` or converted/sourced from those matters;
     - All quotes linked via `client_id`, source enquiry, or converted matter;
     - All tasks (`task_linked_records` direct `person`/`organisation` OR cascading matter/enquiry/quote/key-date links);
     - All registers/CDD records, evidence artefacts, key dates, Outlook calendar syncs, chases, MOA requests, notifications, PMS client figures & group summaries, and generated documents linked to that client or cascading matters.
     - Additionally, when a barrier targets a client `person` or `organisation`, `recalculateMatterPermissionsJob` (`ADR 0019 §5`) and `runPostCommitKeyDateCalendarSync` (`#35`) run post-commit across all cascading matters, and pending internal outbox rows linked to the client or cascading matters are marked `'dropped_barrier'` in-TX (`#24`).
2. **Pre-filled Allow-list & Cascade Impact Preview on `/barriers` (`R897`):**
   - When the barrier manager selects one or more `'person'` or `'organisation'` targets in the `/barriers` Create/Edit drawer (or conflict review modal), the UI calls `previewClientBarrierImpactAction({ targetType, targetIds })`:
     - Computes exact counts across non-merged tenant records: **`{ matterCount, enquiryCount, quoteCount, suggestAllowPersonIds }`** where `suggestAllowPersonIds` collects the union of active non-employee-refused team members (`responsiblePartnerId`, `supervisingPartnerId`, `leadFeeEarnerId`, `teamMemberIds`) across the affected client's active/open matters.
     - **Anti-leakage guarantee (`S1-D12`):** The preview returns integer counts (`matterCount`, `enquiryCount`, `quoteCount`) and eligible staff person IDs **only** (never matter/enquiry/quote titles that the manager is excluded from via another barrier!).
     - Before saving, the form **displays the exact cascade summary banner** (*"Placing this client barrier will cascade to N matter(s), N enquiry/enquiries, and N quote(s). Existing matter team members have been pre-selected on the allow-list below — review and remove anyone who should be excluded."*) and **pre-fills the allow-list checkboxes** with `suggestAllowPersonIds` minus any explicitly denied principals.
3. **Direct Document Barriers & SharePoint Upload Boundary (`R896`):**
   - Barriers targeting `('document', D)` apply to generated documents in `public.documents` (`listVisibleDocuments*`, `getDocumentGenerationSnapshotForUser`, `GET /api/documents/download`, `deleteGeneratedDocumentService`, `searchRepository` `document_hits`, `listAuditEntriesForRecord('document', ...)`).
   - They do **not** hide the parent matter or alter per-file permissions inside SharePoint document libraries (files uploaded directly into SharePoint remain governed by their matter folder's permissions under `ADR 0019`). UI copy in the `/barriers` target selector states explicitly: *"Document barriers protect generated documents in 1Squared. To restrict a single file uploaded to SharePoint, place a barrier on the matter."*

---

## 4. Permissions & `ACTION_PERMISSIONS` (`Decision 7` & `R897`)

- **Role Matrix:** Identical to `S1-09a §4.2` (`barrier:view` and MFA-gated `barrier:manage` held strictly by `risk_compliance` and `managing_partner`; `admin` holds **neither**).
- **New Guarded Server Action (`160 -> 161` actions, `MAX_KNOWN_GAPS = 0`):**

| Server Action | `ACTION_PERMISSIONS` Policy | Service Enforcement (`informationBarrierServices.ts`) |
|---|---|---|
| `previewClientBarrierImpactAction` | `{ kind: 'permission', key: 'barrier:manage', enforcedBy: 'action' }` | Refuses `admin` & non-holders (`FORBIDDEN`); computes cascade counts (`matterCount`, `enquiryCount`, `quoteCount`) & `suggestAllowPersonIds` without leaking restricted matter titles (`R897`). |

---

## 5. Isolation Tests (Rule 9) & Per-Surface 4-Case Matrix (`12` Surfaces)

### 5.1 Core Guarantees, Extended Parity (`R890`) & `S1-09b` Named Tests (`core/tests/information-barriers-s109b.test.ts`)
1. **Two-tenant PG16 isolation & tampered IDs:** Cross-tenant `person`/`organisation`/`document` target creation (`FOR SHARE`), tampered IDs on `previewClientBarrierImpactAction` / `listClientPriorMattersRecord` / `listClientRateOverridesRecord`, and forged `TenantContext` claims fail closed.
2. **Decision 6 Employee-Person refusal:** Active employee AND former leaver refused as `'person'` targets with `BARRIER_EMPLOYEE_TARGET_FORBIDDEN` while external clients succeed.
3. **`R890` Extended SQL-vs-TS Cartesian Parity Proof:** Asserts `100%` equality between SQL predicates (`visibilitySql.ts`) and TypeScript (`canAccessMatter`, `canAccessTarget`, `canActorAccessGeneratedDocument`, `buildRecordVisibility`) across:
   - Direct `'person'`, `'organisation'`, and `'document'` barriers (`allow` / `deny` / unlisted / `matter:restricted:access` / `managing_partner`);
   - Decision 5 client cascades via **`matters.client_id`** AND **`matters.additional_client_ids_json`** (joint client);
   - **Enquiries** and **quotes** linked directly to a barriered `'person'` or `'organisation'` (`linked_person_id`, `linked_organisation_id`, pre-conversion & post-conversion).
4. **Party merge repointing:** Merging two client records (`executeMergeInTransaction`) atomically repoints `information_barrier_targets` from merged source to survivor without dropping protection or duplicating PK rows, and refuses merging when actor lacks barrier access (`#40`).
5. **`R897` pre-fill & cascade count preview:** Verifies `previewClientBarrierImpactAction` returns accurate matter/enquiry/quote counts and pre-fills matter team IDs without leaking titles of matters blocked by pre-existing barriers, and refuses `admin`.
6. **`R900` conflict-check redaction (`conflict_check_flags_barriered_client_as_restricted_match`):** A user outside the barrier runs a conflict check on a barriered client's name; asserts they get `1` restricted match, the check is referred to Risk & Compliance as today, and zero client name, matter, or ID is returned.
7. **`R900` duplicate-check redaction (`duplicate_check_flags_barriered_party_without_details`):** A user outside the barrier triggers duplicate detection against a barriered party; asserts the redacted `"possible duplicate: restricted record, refer to Risk & Compliance"` warning appears with zero identifying details, and dismiss/merge remains refused.

### 5.2 All `12` `S1-09b` Surfaces Mapped Across the 4 Mandatory Test Cases

Every `S1-09b` surface (with Case D also verifying pure HR staff matters remain unaffected by non-barriered client/doc rules while staff matters belonging to a barriered client inherit Step 1 exclusion) has PG16 automated tests across Cases **A** (`unlisted user`), **B** (`matter:restricted:access` unlisted — `admin` & unallowed oversight), **C** (`deny` beats `allow`), and **D** (`ADR 0014` non-barriered staff matter preserved):

| `S1-09b` Surface #(s) | Cases A–D Verified In |
|---|---|
| Core multi-target barriers (`person`, `organisation`, `document`), Decision 5 cascade (`client_id` & `additional_client_ids_json`), Decision 6 employee-person refusal, `R890` extended parity matrix, `R897` preview counts & team pre-fill, `/barriers` full E2E | **`core/tests/information-barriers-s109b.test.ts` (NEW)** + `src/server/__tests__/actionPermissionGuard.test.ts` (`161` actions) + `e2e/role-journeys.spec.ts` *(grown)* |
| `#2, #3, #28, #40, #41` People/Organisations lists/detail/corporate groups, Notes/Links/Merge history, Duplicate scans/dismissal/merge target repointing, Link & Note writes | `core/tests/parties-matters-postgres.test.ts` *(grown)* + `core/tests/clients-contacts-parties-s021.test.ts` *(grown)* |
| `#29, #30b, #42` Entity picker / autocomplete client hits, `countVisibleActiveMattersByOrgIds` cascade + `getMatterPartyUsageSummary`, `listClientPriorMattersRecord` & `cddSummaries` | `core/tests/page-loaders-s102b.test.ts` *(grown)* |
| `#33` Client rate overrides & corporate-group parent chain (`listClientRateOverridesRecord`, `saveClientRateOverrideRecord`, `deleteClientRateOverrideRecord`) | `core/tests/negotiated-rates-s028a.test.ts` *(grown)* |
| `#43` Client CDD registers (`matter_id IS NULL`), client-mode `/registers`, client CDD reminders, client evidence uploads/downloads | `core/tests/cdd-workflow-s104.test.ts` *(grown)* + `core/tests/registers-engine-s024.test.ts` *(grown)* |
| `#44` Direct `'document'` barriers: generated docs list, `/api/documents/download`, `deleteGeneratedDocumentService`, search `document_hits` | `core/tests/document-generation.test.ts` *(grown)* + `core/tests/server-search-s025.test.ts` *(grown)* |
| `#45` Client-cascaded enquiries, quotes & quote PDFs, Search `person_hits`/`organisation_hits`, AI Extract CRM candidates, Client PMS bundles & Admin PMS client tabs, Task `person`/`org` links, Client/Doc Per-Record Audit, Notifications, Digests, `JOB_PERMISSIONS` & `#24` outbox drain (`target_person_id`/`target_organisation_id`) | `core/tests/intake-quotes-tasks-postgres.test.ts` *(grown)* + `pms-postgres.test.ts` *(grown)* + `server-search-s025.test.ts` *(grown)* + `src/server/__tests__/matterExtractRoute.test.ts` *(grown)* + `audit-log-postgres.test.ts` *(grown)* + `email-notifications-s026.test.ts` *(grown)* + `teams-digests-s029.test.ts` *(grown)* |

---

## 6. Help & Documentation (`Rule 11` & `R896`)

- **Extend [`src/docs/articles/information-barriers.ts`](../../../src/docs/articles/information-barriers.ts) (plain British English — zero code/SQL identifiers):**
  - Explain client barriers (individuals and organisations) cascading automatically to the client's matters, enquiries, quotes, CDD records, client documents, and Finance figures, and why firm employees are protected via HR staff matters rather than person barriers (Decision 6).
  - Explain the cascade preview counts and pre-selected matter team list (`R897`).
  - **Document barriers boundary (`R896`, Decision 16 — mandatory plain-English text):** State clearly that document barriers protect generated documents created in 1Squared only, not files uploaded directly to SharePoint — including the explicit guidance: **"To restrict a single uploaded file, put a barrier on the matter."** *(Per Decision 16, this per-file SharePoint boundary is recorded as a known limit on row `33` only, with no new backlog item.)*
- **Update related Help articles & docs:** `clients-and-contacts.ts`, `duplicate-checks.ts`, `quotes-and-pricing.ts`, `document-generation.ts` (quoting `R896` guidance), `finance-data-and-permissions.ts`, `docs/release-notes.md`.

---

## 7. Module Placement & `S1-14` / `B15` Guard Compliance

- All new host logic (`previewClientBarrierImpactRecord`, employee-person refusal, extended client/doc context hydration, merge access checks) lives in **`src/server/informationBarrierServices.ts`** (zero `./services` imports; zero cycles; `serviceModuleBoundaries.test.ts` stays strictly under `MAX_SERVICES_TS_LINE_COUNT`).
- `noWholeTenantLoadInRequestPaths.test.ts` and `noBarriersSystemContextGuard.test.ts` remain green with **zero** new allow-list entries (`R884`, `R889`).

---

## 8. Expected `docs/roadmap/feature-list.md` Updates

When `S1-09b` merges and meets the strict bar:
- **Row `33` (Information barriers):** Move status from `Partly built` -> **`Completed`** (`S1-09a` + `S1-09b`, PR `#...`), recording full support across all 4 target types (`matter`, `person`, `organisation`, `document`), Decision 5 client cascades, Decision 6 employee-person guard, `R897` cascade preview & team pre-fill, `R900` redacted conflict & duplicate checks, `R890` extended parity proofs, and all `46` verified surfaces (`S1-09a` `34` + `S1-09b` `12`); and **record the `R896` / Decision 16 known limit in "What's missing" ONLY (do not create a separate backlog item)**: *"Known limit (`R896`, Decision 16): document barriers apply to generated documents (`public.documents`) only, not individual files uploaded straight into SharePoint folders (to restrict an uploaded file, place a barrier on its matter)."*
- **No `B37`, `B38`, or new SharePoint per-file `F`-series backlog rows** are added (`R893`, Decision 16).

---

## 9. Ordered Testable Commits & Test Cadence

| Commit | Scope | Passes on its own |
|---|---|---|
| **1. Core Target-Scoped Client/Doc Barriers & Repository Enforcement** | Extend `listBarrierContextForTargets` (`R889`) to `person`/`organisation`/`document` + client columns; add `BARRIER_EMPLOYEE_TARGET_FORBIDDEN`; add `buildPersonVisibleSql`, `buildOrganisationVisibleSql`, `buildDocumentVisibleSql`; enable Decision 5 client cascades across `matter`, `intakeQuote`, `taskWorkflow`, `register`, `search`, `party` (incl. `executeMergeInTransaction` target repointing), `document`, `outboxDrain`, `document-generation` | `tsc`, lint, `parties-matters-postgres`, `intake-quotes-tasks-postgres`, `document-generation`, `server-search-s025`, `isolation` |
| **2. Host Services, Party/Rate/Extraction/PMS Enforcement & `R897` Preview Action** | Lift `BARRIER_TARGET_TYPE_NOT_ENABLED_YET` in `informationBarrierServices.ts`; wire `previewClientBarrierImpactAction` (`161`); enforce `#28, #29, #33, #40, #41, #42, #43, #44, #45` + client PMS/audit/extraction/job recipient checks (`R894`) & client-cascade SP/calendar triggers | `tsc`, lint, `negotiated-rates-s028a`, `pms-postgres`, `cdd-workflow-s104`, `actionPermissionGuard`, `serviceModuleBoundaries`, `noBarriersSystemContextGuard`, `isolation` |
| **3. Management UI (`BarriersClient.tsx` Full Targets + `R897` Preview/Pre-fill)** | Enable `person`, `organisation`, and generated `document` target selectors in `/barriers` and conflict modal; render `R897` cascade counts & pre-filled team allow-list; employee refusal & `R896` uploaded-file help text | `tsc`, lint, `page-loaders-s102b.test.ts`, `information-barriers-s109b.test.ts`, `isolation` |
| **4. Extended `R890` Parity Matrix, `12`-Surface × 4-Case Tests & E2E** | `information-barriers-s109b.test.ts` (extended `R890`, Decision 6, merge repointing, `R897`) + grown surface suites (`#2, #3, #28, #29, #30b, #33, #40–#45`) + E2E + PG16 `EXPLAIN` scale verification on client cascades | `tsc`, lint, changed suites, `isolation`, PG16 `EXPLAIN`, Playwright E2E |
| **5. Help (`R896`), Release Notes & Backlog Row `33` -> `Completed`** | Extended `information-barriers.ts` (`R896` uploaded-file sentence) + 5 Help articles, `release-notes.md`, `feature-list.md` row `33` (`Completed` + `R896` limit) | Full `npm run ci` on `s1-09b-client-and-document-barriers` tip |

- **Cadence:** Per commit (1–4): `tsc`, `lint`, targeted Vitest, `isolation`. Branch tip (after Commit 5): **one** full `npm run ci` + `npx playwright test --reporter=line --global-timeout=900000`.

---

## 10. Honest Day-by-Day Estimate vs `2.5–3` Days Target (`R893`)

| Day(s) | Workstream (`S1-09b`) | Effort |
|---|---|---|
| **Day 1** | Core `listBarrierContextForTargets` client/doc/employee checks, `buildPersonVisibleSql`/`buildOrganisationVisibleSql`/`buildDocumentVisibleSql`, SQL cascades across `party`, `matter`, `intakeQuote`, `taskWorkflow`, `register`, `search`, `document`, `outboxDrain`, `executeMergeInTransaction` repointing | `1.0` day |
| **Day 2** | Host enforcement (`#28, #29, #33, #40–#45`: client rate overrides, notes/links/merge, picker, prior matters, AI extract, client PMS & Admin PMS links, `deleteGeneratedDocumentService`, client CDD/evidence, job recipient checks) + `previewClientBarrierImpactAction` (`R897`) + full `/barriers` UI | `1.0–1.25` days |
| **Day 3 (half–0.75 day)** | `information-barriers-s109b.test.ts` (`R890` extended parity, Decision 6, `R897`), `12`-surface × 4-case tests, E2E, PG16 `EXPLAIN`, `R896` Help & row `33` -> `Completed`, full CI | `0.5–0.75` day |
| **Total `S1-09b`** | | **`2.5–3.0` days** |

- **Comparison against `2.5–3` days target:** Matches **`2.5–3.0` days** directly.

---

## 11. Owner Spot Checks After `S1-09b` Deployment

1. **Client barrier cascade & `R897` preview:** Select a demo client organisation on `/barriers`; confirm the cascade banner displays exact affected matter, enquiry, and quote counts and pre-fills the matter team allow-list before saving. Save excluding one partner -> confirm the client profile, notes, rate overrides, CDD, PMS bundle, enquiries, quotes, and matters vanish for that partner.
2. **Employee-person guard (Decision 6):** Attempt to target an active or former employee as a `'person'` barrier subject -> confirm clear error directing staff confidentiality to the employee's HR staff matter.
3. **Direct generated-document barrier & `R896` boundary:** Place a barrier targeting one generated document (`BAR-...`) excluding one fee earner -> confirm that document is hidden in document lists, search, and downloads while its parent matter and SharePoint folder remain accessible to the team.

## 12. Risks

| # | Risk | Mitigation |
|---|---|---|
| **R5 / T1** | Client cascades accidentally lock out matter teams or break party merges | `R897` pre-fills matter team members & shows exact cascade counts before saving; `executeMergeInTransaction` atomically repoints `information_barrier_targets`; `46` combined surfaces covered by 4-case PG16 tests. |
| **T2** | Client cascade predicates across `client_id` + `additional_client_ids_json` degrade search or paginated matter lists | Partial/lookup index `idx_info_barrier_targets_lookup` + PG16 `EXPLAIN (ANALYZE, BUFFERS)` verification (`ADR 0044 §8.3`) before PR. |

## 13. Numbered Open Questions for the Product Owner

None remaining. *(All prior questions, including `R896` SharePoint per-file barrier tracking, are settled as WP4 decisions `5–17`.)*
