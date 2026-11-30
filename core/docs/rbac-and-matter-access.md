# Core RBAC and Matter Access (`@platform/core`)

## Matter-Level Access Control (`canAccessMatter`)

`canAccessMatter` (`core/src/domain/rbac/resolver.ts`) takes a resolved actor (`ResolvedPermissionSet` or `ResolvePermissionsInput`), a `MatterAccessRecord`, and a **required** branded `ViewerBarrierContext` (`core/src/domain/rbac/barriers.ts`, `R884`; `NO_BARRIERS_SYSTEM_CONTEXT` is restricted by static AST guard to explicit system-only contexts):

1. **Active information barriers (`S1-D12`, highest precedence):** `evaluateMatterBarrierAccess(barrierContext, matter.id, resolved.actorUserId)` evaluates all active `information_barriers` covering the matter (`status = 'active'`):
   - Any explicit `'deny'` entry across any overlapping active barrier blocks the actor unconditionally (including `risk_compliance`, `managing_partner`, `admin`, and holders of `matter:restricted:access`; self-denial by the mutating actor is rejected by service validation under Decision 8).
   - Every active barrier targeting the matter must explicitly include the actor via an `'allow'` principal (intersected across overlapping barriers), with **zero** `matter:restricted:access` or admin bypass.
2. **HR staff matters & explicit allow-lists (`ADR 0014`, `R885`, `R886`):** Only when no active barrier blocks the actor:
   - If neither `Boolean(matter.isStaffMatter)` nor a non-empty `matter.restrictedAccessUserIds` array is present, the matter is unrestricted (`true`). (Runtime `canAccessMatter` never falls back on `hasEthicalWall` alone; historical ethical walls are migrated into `information_barriers` by migration `0031` per `R885`/`R888`.)
   - Otherwise (employee staff matter or explicit `restrictedAccessUserIds`):
     - Holders of `matter:restricted:access` retain senior oversight access for HR staff matters without an active barrier (`ADR 0014`).
     - If `matter.restrictedAccessUserIds` is non-empty, it is decisive for non-oversight users (`Rule A`).
     - If `matter.restrictedAccessUserIds` is empty on an HR staff matter, access falls back strictly to the **single canonical named-participant rule** (`extractMatterNamedParticipantIds` / `MATTER_NAMED_PARTICIPANT_FIELDS`, `R899`, Decision 17).

## Single Canonical Named-Participant Rule (`R899`, Decision 17)

Defined once in `core/src/domain/rbac/barriers.ts` (`MATTER_NAMED_PARTICIPANT_FIELDS`, mirrored by `MATTER_NAMED_PARTICIPANT_SQL_COLUMNS` / `MATTER_NAMED_PARTICIPANT_TEAM_JSON_PATH` in SQL predicates via `core/src/tenancy/visibilitySql.ts` and migration `0031`):

- `responsiblePartnerId` (`responsible_partner_id`)
- `supervisingPartnerId` (`supervisor_id`)
- `leadFeeEarnerId` (`responsible_fee_earner_id`)
- `teamMemberIds` (`opening_record_json->'teamMemberIds'`)

`relationshipPartnerId` (and legacy `originatingSolicitorId` / `responsibleSolicitorId` fields) are **never** treated as named matter participants across `canAccessMatter`, PostgreSQL visibility predicates, SharePoint folder compilation, document generation, or ethical-wall backfill (`R899`, Decision 17).
