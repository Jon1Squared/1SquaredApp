# S2-02: Backlog corrections and the firm's own stages (items `7`, `12`)

| | |
|---|---|
| Backlog | Items `7` (*Matter planning and budget*) and `12` (*Undertakings*), plus factual corrections to rows `8`–`11`, `13` and `14` |
| Decision | No ADR needed. Uses the existing `matter_stage_group` and `matter_stage` taxonomy and `work_type` `meta.matterStageId` mapping |
| Stage plan | WP1, second slice ([stage-2-plan.md](../stage-2-plan.md)) |
| Branch | `s2-02-backlog-and-stage-lists`, from `develop` (`c3bd5a4`), targeting `develop` |
| Change class | Host application + domain logic + documentation |
| Layer | `src/domain/`, `src/components/`, `src/server/` (new `matterStageHelpers.ts`; keep `services.ts` under ceiling), `src/app/globals.css`, `src/docs/articles/`, `docs/roadmap/feature-list.md` |
| Size | **M** (2–3 days) |
| Depends on | – |
| Blocking manual tasks | None |

### 1. What exists today (`develop` at `c3bd5a4`)

**Nine seeded stage groups (68 stages total):** `src/seed/lists.ts:561-571, 615-725, 741-800` and `src/seed/data/taxonomy.json:1604-1873` seed:

| Group ID (`choice_values.id`) | Label | Stages | Notes |
|---|---|---:|---|
| `matter_stage_group.default_group` | Default Group (`systemKey: 'default_group'`) | 7 | Only group with milestones (45) and `"Stage N — ..."` labels |
| `matter_stage_group.civil_litigation_multi_track` | Civil litigation (multi-track) | 11 | Custom labels (`Pre-action` … `Appeal`) |
| `matter_stage_group.employment_tribunal_claim` | Employment tribunal claim | 8 | Custom labels |
| `matter_stage_group.family_financial_remedies` | Family – financial remedies | 11 | Custom labels |
| `matter_stage_group.residential_conveyancing_purchase` | Residential conveyancing – purchase | 8 | Custom labels |
| `matter_stage_group.probate_and_estate_administration` | Probate and estate administration | 9 | Custom labels |
| `matter_stage_group.corporate_manda_share_purchase_buy_side` | Corporate M&A – share purchase (buy-side) | 7 | Custom labels |
| `matter_stage_group.debt_recovery` | Debt recovery | 4 | Custom labels |
| `matter_stage_group.advisory_non_contentious_advice` | Advisory / non-contentious advice | 3 | Custom labels |

Stages (`listKey: 'matter_stage'`, `parentId: null`) link to their group via `meta.stageGroupId`. Milestones have `parentId: <stage.id>`.

**Work-type mapping:** Administration already saves a work type's stage group in `choice_values.metadata_json.meta.matterStageId` (`src/components/AdminClient.tsx:410, 676-677, 1104-1135`). The dropdown allows selecting a `matter_stage_group` ID or an individual `matter_stage` stage/milestone ID, defaulting visually to `matter_stage_group.default_group`. **Currently zero seeded `work_type` values set `meta.matterStageId`** (`src/seed/lists.ts:518-541`, `data/seed-not-a-law-firm.json`). `workTypes` tenant config (`core/schemas/tenant-config.schema.json`) has no stage-group mapping field.

**Existing matters and database columns:**
- `public.matters` already has `stage_group_id TEXT NULL` and `current_stage_id TEXT NOT NULL DEFAULT ''` (`core/src/tenancy/migrations/index.ts:975-976`).
- `TenantMatterRepository` (`core/src/tenancy/matterRepository.ts:792`) hard-codes `stageGroupId: null` on every write and ignores `row.stage_group_id` on read.
- `Matter` (`src/domain/types.ts:1029-1031`) has `stageId: string` and `milestoneId: string | null`, with no `stageGroupId`.
- All **16** seeded matters in `data/seed-not-a-law-firm.json` store canonical `matter_stage.*` choice value IDs from `Default Group` (including `stage_7_file_closure`, currently clamped down to 6). None store raw labels or numeric strings.

**Every place a stage number or label is compared, clamped or hard-coded:**

| File & line(s) | Current behaviour | Defect |
|---|---|---|
| `src/components/MatterProfileClient.tsx:744, 765-853, 877, 930, 958, 2882-2955` | Parses `/Stage\s+(\d+)/i`, clamps `1..6` (default `3`), hard-codes 6 labels, saves via `startsWith('stage ' + (n+1))`, displays `"Stage X of 6"` | Silently fails to save renamed/custom stages while still showing a success toast; clamps Stage 7 to 6 |
| `src/components/MatterFormClient.tsx:2152-2171, 5136-5142, 5315-5322, 5624, 5729, 9317-9395` | Same regex clamp `1..6`, same 6 labels, matches `startsWith('Stage 1')` on submit (`:5316-5322`), sends `stageId: ''` on draft (`:5624`) | Ignores work type's stage group; breaks on custom or renamed stages |
| `src/components/OrganisationProfileClient.tsx:111-112, 379-382, 403-404, 427-428, 782-798, 1566-1580` | Falls back to `'Stage 4 — Drafting & Negotiation'`, regex clamps `1..6`, hard-codes `[1..6]` bars (`pm.status === 'Closed' ? 6 : 3` for unlinked PMS) | Fabricates Stage 4 of 6 on custom or empty stages |
| `src/components/PersonProfileClient.tsx:474-478, 503-504, 1044-1058, 1597-1610` | Same fallback `'Stage 4 — Drafting & negotiation'`, regex clamp `1..6`, hard-coded `[1..6]` bars | Fabricates Stage 4 of 6 on custom or empty stages |
| `src/app/globals.css:4602-4607, 4815-4819, 4957-4959` | `.client-stage-bars` (`repeat(6, 1fr)`) and `.matter-stage-grid` (`repeat(6, minmax(0, 1fr))`) | Fixed 6-column layout (note: `MatterFormClient.tsx:12896-12915` reuses `.client-stage-bars` for its unrelated 6-step intake checklist) |
| `src/server/services.ts:7813` | `input.stageId ?? existing?.stageId ?? vid('matter_stage', 'Stage 1 — Inception & Onboarding')` | Hard-coded Default Group Stage 1 label ID; skips group/active validation; `??` lets `''` persist |
| `src/domain/matters.ts:233-260, 353-369` | `stageNumberFrom` parses `/Stage\s*(\d+)/i` or `/^(\d+)\./`; `isFieldRequiredAtStage` checks `>= 7` (unit test only); `CORE-060` returns all groups' stages | Cross-group stage dropdown clutter and regex parsing |
| `src/domain/lists.ts:144-155` | `reorder()` groups siblings by `(listKey, parentId)` only, ignoring `meta.stageGroupId` | Reordering stages swaps across different stage groups |

(`MattersListClient.tsx:445-475` and `PersonProfileClient.tsx:2390` already render `resolveLabel(values, m.stageId)` safely. `HomeClient.tsx`, `pageLoaders.ts`, document merge fields and extensions do not touch `matter.stageId`.)

### 2. Design (smallest change that works)

**1. Shared resolver (`src/domain/matterStages.ts`).** One pure module used by server, forms and profile pages—matching strictly by stable `ChoiceValue.id` and `sortOrder`, never by label text or `/Stage (\d+)/`:
- `resolveMatterStageGroup(values, workTypeSubcategoryId, practiceAreaId)`:
  1. Look up the selected `work_type` subcategory (`workTypeSubcategoryId`) → `meta.matterStageId`.
  2. If unset, fall back to the parent practice area (`practiceAreaId`) → `meta.matterStageId`.
  3. If `meta.matterStageId` points to a `matter_stage` stage or milestone ID rather than a `matter_stage_group` ID, resolve to that stage's `meta.stageGroupId`.
  4. If still unset, missing or inactive, fall back to the active `matter_stage_group` with `systemKey === 'default_group'` (falling back to the first active group only if `default_group` is missing).
- `resolveMatterStageList(values, matter)`: returns `{ groupId, groupLabel, stages, currentStage, currentIndex, isCrossGroup, isInactive, isUnset, isMissing, progressPct }`.
  - `stages`: active top-level `matter_stage` values belonging to `groupId`, ordered by `(sortOrder ASC, id ASC)`.
  - `currentIndex`: exact index by `v.id === matter.stageId` (never regex).
  - `progressPct`: when `currentIndex >= 0`, `Math.round(((currentIndex + 1) / stages.length) * 100)`; when unset/unknown/cross-group, `null` (rendered neutrally without inventing a percentage).

**Edge cases handled explicitly:**
- **Unmapped work type:** Resolves cleanly to `default_group` (7 stages). Demo `work_type` entries stay **unmapped** in seed data (Decision 6); the product owner maps one in Administration during the live check.
- **Edited / renamed stage:** Matched by `id`, so renaming `"Stage 1 — Inception & Onboarding"` or custom labels never breaks positioning, selection or saving.
- **Inactive stage:** Excluded from selectable new stages, but if a matter's saved `stageId` points to an inactive value, it is **kept visible** as `"<Label> (archived stage)"` without losing data or jumping to another stage.
- **Stage from another list** (e.g. work type changed after stage was set): The saved `stageId` is **kept intact**. The bar shows the matter's current work-type stage list plus a clear notice: `"Current saved stage is '<Label>' (from <Other Group>). Select a stage below to move it."` No automatic overwrite happens.
- **Matter with no stage (`stageId === ''`):** Shows `"No stage set"` with 0 highlighted bars (`currentIndex = -1`), never fabricating Stage 4 of 6.
- **Legacy unknown ID:** Shows `"Unknown stage"` neutrally until a user chooses a valid stage.

**2. Update every UI caller and CSS.**
- `MatterProfileClient.tsx`: bind dynamic `stageList.stages` by `id`, persist via `saveMatterAction` with the exact stage `id`, and **stop showing a success toast when no save occurred**. Remove `"Stage X of 6"` copy; show `"Stage X of N"` (or `"No stage set"`).
- `MatterFormClient.tsx`: bind dynamic `stageList.stages` by `id`; on new matter submit, default to the resolved group's first active stage `id` (`stageList.stages[0]?.id ?? ''`).
- `OrganisationProfileClient.tsx` and `PersonProfileClient.tsx`: replace hard-coded `[1..6]` bars and `"Stage 4"` fallbacks with dynamic `stageList` bars (`--stage-count` CSS variable). For unlinked PMS matters, display status pill (`Open` / `Closed`) instead of a fake `3 of 6` / `6 of 6` bar.
- `src/app/globals.css`: keep `.client-stage-bars` unchanged for `MatterFormClient`'s 6-step intake checklist, and add `.matter-stage-bars { grid-template-columns: repeat(var(--stage-count, 7), minmax(0, 1fr)); }` and update `.matter-stage-grid` to use `var(--stage-count, 7)`.
- `src/domain/matters.ts`: scope `CORE-060` options to the matter's resolved stage group (keeping any saved inactive/cross-group value selectable as current). Keep `stageNumberFrom` only as a backwards-compatible helper returning `1`-based index from `resolveMatterStageList` when `values` are supplied (no regex when ID matches).
- `src/domain/lists.ts:144-155`: scope `reorder()` siblings for `matter_stage` by `meta.stageGroupId` as well as `(listKey, parentId)`.

**3. Server validation (no `stage_group_id` write, zero migration).**
- Create `src/server/matterStageHelpers.ts` (keeping `services.ts` under its 40,977-line ceiling).
- In `saveMatterRecord` (`services.ts:7813`): when creating a non-draft matter with no `stageId`, default to the resolved group's first active stage ID (instead of Default Group Stage 1). When `input.stageId` changes, validate it is an active `matter_stage` belonging to the resolved group (returning a validation error otherwise); keep unchanged existing `stageId`s untouched even if archived or cross-group.
- Do **not** write `public.matters.stage_group_id` in `S2-02` (`R1026`). The stage group is always resolved live from the work type, so it can never go stale when an administrator edits a mapping. If `S2-08` needs persisted group snapshots, `S2-08` can add them.

**4. Existing matters after deployment.**
No existing matter loses or changes its saved `stageId`. All 16 seeded matters hold valid `matter_stage.*` IDs from `Default Group` and immediately render their true 7-stage list (e.g. `Stage 7 — File Closure` renders as 7 of 7 instead of clamping to 6 of 6).

### 3. Exact post-`S2-01` + `S2-02` edits for `docs/roadmap/feature-list.md` rows 7–14

Applied **after `S2-01` and `S2-02` are merged**. Every still-true fact (PR numbers, test files, permissions, Help slugs) is preserved.

**Full replacement cells (rows 7, 11, 12, 13, 14):**

| No. | Status | Exact "What exists" | Exact "What’s missing" |
|---|---|---|---|
| 7 | Partly built | Work-type-linked matter stage lists and milestones across all 9 seeded `matter_stage_group`s (7-stage default plus 8 work-type groups of 3–11 stages), matched by stable ID (`S2-02`, `src/domain/__tests__/matterStages.test.ts`, `core/tests/matter-stages-s202.test.ts`). Fee estimate and cap, rate cards, disbursement presets, minor-unit VAT/disbursement breakdown and matter costs snapshots (`vatRatePercent`, rates, totals and `capturedAt`, tested in `core/tests/rates-charging-s023.test.ts` and documented in `finance-data-and-permissions`, S0-23; note editing `matterCosts` overwrites the stored snapshot in place rather than keeping history). Partner cost sign-off with the client extension using the live per-tenant `partnerSignOffThresholdGbp`. | Phase or task plan and budget by phase (`S2-08`); immutable estimate and costs snapshot revision history (`S2-07`). |
| 11 | Built differently | Counsel, experts and agents exist as matter party capacities (`CAP_BARRISTER_COUNSEL`, `CAP_AGENT_SOLICITOR`, `CAP_EXPERT_WITNESS`, `CAP_AGENT_BROKER`; tested), with counsel and expert disbursement presets (`src/domain/matterCosts.ts`). | Instruction workflow: letter of instruction, fee terms, cost approval above firm limit and tracked deliverables (`S2-11`). |
| 12 | **Partly built** *(was Not started)* | Central `undertaking` register type (`UND-` prefix, `core/src/domain/registers/index.ts:189-303`, `S0-24`, `core/tests/registers-engine-s024.test.ts`, `src/domain/__tests__/matterUndertakingDiscoverability.test.ts`, `registers-engine` Help) with `undertaking:manage` permission, matter header/card/tab UI (`MatterProfileClient.tsx`), configured `register-reminders` schedule, and live Risk & Compliance Home panel (`undertakings_and_file_reviews`). | Matter closure/abort check blocking on open undertakings (`S2-05`, `S2-D7`, `S2-D15`), required uploaded discharge evidence, automatic `overdue` status transition, owner transfer (`givenByPersonId` kept immutable), catch-up reminders including lead fee earner, and fee earner/supervisor/partner Home panel (`S2-D19`). |
| 13 | Partly built | Fee earner, partner, team and department changes (permission-checked, synced to the document store). Safe bulk leaver reassignment (`reassignLeaverOwnedRecords` requires both `employee:edit_core` and `matter:reassign_ownership`, verifies `isLeaverPerson`, updates `restrictedAccessUserIds` and `syncMatterLifecycleOnSaveSync` on restricted matters, respects active information barriers by raising count-only Risk & Compliance review tasks without widening barriers (`S1-09a`), updates `assignedPersonIds` on open tasks, reassigns open enquiries only, and writes per-record audit entries in the same PostgreSQL transaction across `matters`, `tasks`, `enquiries` and `audit_entries` in S0-16/S0-17a; unit, forged-claim/tampered-ID and two-tenant PostgreSQL tested with `leavers-and-reassignment` Help in S0-05). | Formal handover workflow with acceptance, audit and `S2-D10`/`S2-D14` permission checks on opened matters (`S2-06`); moving register records (including undertakings), key date responsibility, team membership and quotes; leaving closed matters alone; blocking party/client collisions on restricted/walled matters; re-permissioning SharePoint folders for ordinary moved matters. |
| 14 | Partly built | Finance tab and overview Financials panel show estimate used %, alert threshold, read-only PMS estimate history and WIP from per-tenant PostgreSQL PMS tables (`TenantPmsRepository`, `getTenantPmsSource`, `0013_pms_per_tenant_expand`, S0-18), gated on `finance:view_matter` and matter access (`getMatterPmsViewBundle`, `getMatterFinanceRows`, S0-10). Over-estimate alerts gated on `finance:view_matter` (`attentionList`, tested). Estimates can be edited in-app (`MatterFormClient`), but editing overwrites the old figure with no revision history or specific revision audit. | Kept estimate revision history in pence with who/when/why and PMS comparison (`S2-07`); threshold prompts and permanent record of costs updates sent to the client (`S2-10`, `S2-D11`). |

**Exact sentence-level edits (rows 8, 9, 10):**

- **Row 8 (*What exists* — append sentence):** `S2-01 (B44, ADR 0035 amendment S2-D20): key date reminders and escalations emit dedicated key_date_approaching and key_date_escalation notifications to all permitted responsible and escalated recipients, queue immediate email and Teams outbox rows inside the transaction with matterId and enquiryId barrier attribution, drain post-commit, and enforce mandatory in-app and escalation emails on the server.`
- **Row 8 (*What’s missing* — remove sentence):** `Reserved notification category \`key_date_approaching\` remains hidden in the UI until approaching-stage alerts are wired directly to it (\`R646\`).`
- **Row 8 (*What’s missing* — replace sentence):** `Live Azure deployment awaits a manual task (stage plan section 8).` → `Live Microsoft Graph calendar sync awaits tenant licences and consent (stage plan section 9) and S2-15; work-type-level key dates are tracked under B45 (S2-D16).`
- **Row 9 (*What exists* — append sentence):** `S2-01 (B44): scheduled hourly task-reminders job (task:run_reminders, caj-task-rem-<env>) dispatches due-soon (task_due_soon) and overdue (task_overdue) reminders for eligible assignees and team leads with a per-tenant rollout start date, barrier and staff-matter filtering, and transactional email/Teams outbox delivery.`
- **Row 9 (*What’s missing* — replace entire cell):** `Appointments, personal and team diary, and supervisor task view (S2-12).`
- **Row 10 (*What exists*):** unchanged.
- **Row 10 (*What’s missing* — replace entire cell):** `Live SharePoint Graph connection (confirming the three ADR 0023 §3 Microsoft 365 Sites.Selected items on a live dev tenant, moving the per-(tenantId, storeId) SharePoint store health cache out of MockSharePointGraphBackend per R206, and replacing the stubbed delegated user bearer token in core/src/domain/documents/index.ts:68 with server-side encrypted per-user tokens; S2-16a/S2-16b). Generated-document version history (only templates are versioned today; S2-13). Email filing and permanent correspondence log (S2-09).`

### 4. Permissions, tenant isolation and barriers

- No new permissions or routes. Existing `matter:edit` / `matter:create` checks and `canPersonAccessMatter` / barrier rules stay intact.
- Stage resolution reads only the authenticated tenant's `choice_values` (`TenantCatalogueRepository`). Cross-tenant tampered `stageId` values are rejected on change validation.

### 5. Migrations, rollback and existing data

- **No database migration** and no `stage_group_id` writes (`R1026`).
- **Rollback:** Reverting the code leaves existing `current_stage_id` values untouched.

### 6. Hosting models

Identical in single-tenant and multi-tenant modes; stage lists are per-tenant configuration stored in each tenant's database.

### 7. Help and backlog changes

- **`src/docs/articles/matters-enquiries-tasks-and-navigation.ts`**: Explain in plain British English how a matter's stage list follows its work type (with the firm's default list as fallback), and what happens if a stage is renamed, archived or belongs to a previous list.
- **`src/docs/articles/data-administration-and-retention.ts`**: Explain how administrators map a work type to a stage group.
- **Backlog:** Apply the approved row 7–14 text above.

### 8. Tests

- **New `src/domain/__tests__/matterStages.test.ts`**: All 9 groups (3 to 11 stages), subcategory → practice area → stage/milestone parent → `default_group` fallback, renamed stage, inactive stage, cross-group stage, empty `stageId`, unknown legacy ID, progress % calculation, and `lists.ts` `reorder()` staying within `meta.stageGroupId`.
- **New `core/tests/matter-stages-s202.test.ts`** (two-tenant PostgreSQL 16):
  - Tenant A maps a work type to an 11-stage group; Tenant B leaves it unmapped (gets 7-stage default) — zero cross-tenant bleed.
  - Cross-tenant tampered `stageId` rejected.
  - Saving a matter with an archived or cross-group stage preserves the existing `stageId` when unchanged and rejects invalid new values.
  - Active barrier / staff-matter visibility unaffected when rendering stage bars.
- **Update:** `src/domain/domain.test.ts:214-218, 1133-1147` (variable-length stage lists), `src/domain/__tests__/matterUndertakingDiscoverability.test.ts` (verify `MatterProfileClient` renders 7 stages cleanly and never shows Stage 4 of 6 for custom/empty stages).

### 9. Out of scope

- Building phase plans/budgets (`S2-08`), immutable estimate history (`S2-07`), or closing undertakings/handover gaps (`S2-05`, `S2-06`).
- Mapping demo `work_type` seed entries to stage groups (Decision 6: left unmapped; product owner maps one in Administration during the live check).
- Wiring `isFieldRequiredAtStage` closure field rules (Stage 4 item `21`).

### 10. Commits in order

1. `src/domain/matterStages.ts` + `src/domain/lists.ts` `reorder()` fix + `src/domain/matters.ts` `CORE-060` scoping + unit tests.
2. `src/server/matterStageHelpers.ts` + `saveMatterRecord` default/validation (no `stage_group_id` persistence).
3. Update `MatterProfileClient`, `MatterFormClient`, `OrganisationProfileClient`, `PersonProfileClient` and `globals.css`.
4. `core/tests/matter-stages-s202.test.ts` + Help articles + approved `feature-list.md` rows 7–14 + release notes.

### 11. Risks

| Risk | Mitigation |
|---|---|
| 11-stage bar overflows narrower panels | Use CSS grid with `var(--stage-count)` + compact wrapping/tooltip on small screens |
| Unmapped work types all show 7-stage default | Intended fallback; documented in Help and flagged for optional demo seed mapping |
| Changing a matter's work type silently clears its stage | Saved `stageId` is preserved with a clear notice until a user moves it |

### 12. Owner spot check (after WP1 deploy)

1. Open a seeded matter at Stage 7 (*File Closure*): confirm it displays **Stage 7 of 7**, not Stage 6 of 6.
2. Map one demo work type in Administration to **Debt recovery** (4 stages) or **Civil litigation** (11 stages), create a new matter of that type, and confirm the form and profile show the exact 4 or 11 stages.
3. Confirm an older matter on that work type keeps its saved stage with a clear notice instead of changing silently.
