# ADR-0014: Restricted Staff-Matter Access by Permission and Dynamic Matter Participation

- **Date:** 2026-11-01
- **Status:** Accepted (2026-11-20)
- **Supersedes:** Staff-matter access aspects of [ADR-0004](./0004-document-permissions-and-finance-view.md)
- **Amended:** Amended by [ADR 0044](./0044-information-barriers.md) (ethical walls)

> **Implementation notes (2026-11-20):** When `matter.restrictedAccessUserIds` is non-empty, it is decisive for non-oversight users across both TypeScript `canAccessMatter` and PostgreSQL repository visibility predicates (`TASK_VISIBLE_SQL_PREDICATE`, `SIGN_OFF_VISIBLE_SQL_PREDICATE`, `ENQUIRY_VISIBLE_SQL_PREDICATE`, `QUOTE_VISIBLE_SQL_PREDICATE`, `REGISTER_RECORD_VISIBLE_SQL_PREDICATE`, `TenantMatterRepository`, `TenantKeyDateRepository`, `TenantSearchRepository`, `R546`/`R570`); empty-allow-list staff/ethical-wall matters fall back to named participants only (`B12`).

## Context

When a client on a matter is also a current employee (`person.isEmployee === true`), `computeStaffMatterStatus` (`src/domain/employment.ts` lines 779–826) marks `matter.isStaffMatter = true` and populates `matter.restrictedAccessUserIds` with:
1. Named matter participants (`responsiblePartnerId`, `supervisingPartnerId`, `leadFeeEarnerId`, `originatingSolicitorId`, `teamMemberIds`).
2. Every person in the firm who currently holds `admin` or `risk_compliance` (`roles.includes('admin') || roles.includes('risk_compliance') || appRole === 'admin'`).

Furthermore, when a person is newly marked as an employee in `savePersonRecord` (`src/server/services.ts` lines 1093–1132), the code hardcodes person IDs `'P-000003'` and `'P-000004'` into `restrictedAccessUserIds`!

This design has four serious flaws:
1. **Stale Stored Role Holders:** When someone joins or leaves the `admin`, `managing_partner`, or `risk_compliance` role, existing staff matters retain outdated user IDs in `restrictedAccessUserIds`, leaving former role holders with access and denying new role holders access.
2. **Hardcoded Person IDs in Server Code:** `'P-000003'` and `'P-000004'` in `src/server/services.ts` violate Rule 1 and Rule 4 of the Platform Architecture Standard.
3. **Missing Server-Side Enforcement Outside Document Generation:** While Document Generation checks `canActorAccessMatterRecord`, `getAppSnapshot` (`src/server/services.ts`) returns **all** matters (including `isStaffMatter: true`), notes, tasks, and time entries to every user without filtering by `canUserAccessMatter`!
4. **Inconsistency Between `canUserAccessMatter` and `canActorAccessMatterRecord`:** `canUserAccessMatter` (`src/domain/employment.ts`) grants dynamic access to `admin`, `managing_partner`, and `risk_compliance`, whereas `computeStaffMatterStatus` only baked `admin` and `risk_compliance` into `restrictedAccessUserIds`, and `toMatterAccessSubject` (`src/domain/documentGeneration.ts`) did not pass `teamMemberIds` separately.

## Decision

### 1. Dynamic Permission Check (`matter:restricted:access`) and Decisive Allow-List Precedence (`R546`, `R570`)

Access to a restricted matter (`matter.isStaffMatter === true`, `matter.hasEthicalWall === true`, or a non-empty `matter.restrictedAccessUserIds` allow-list) is evaluated dynamically across the entire platform by a single core helper `canAccessMatter(resolvedPermissions, actorUserId, matter)`:

A user may access a restricted matter if and only if **at least one** of the following holds:
1. **Oversight Permission:** `hasPermission(resolvedPermissions, 'matter:restricted:access')` is `true` (granted by default to `admin`, `managing_partner`, and `risk_compliance`, and configurable per tenant via `rbac.roles`).
2. **Explicit Allow-List (`restrictedAccessUserIds`, decisive when non-empty):** When `matter.restrictedAccessUserIds` is populated (non-empty), that allow-list is **decisive** for all non-oversight users (matching the SQL repository predicates across matters, tasks, enquiries, quotes, key dates, registers, search, and finance); omitted named participant fields or `teamMemberIds` do not grant access (`R546`, `R570`).
3. **Empty-Allow-List Fallback (`B12`):** Only when `matter.restrictedAccessUserIds` is empty on a staff or ethical-wall matter, access falls back to active named participants on the matter record:
   - `matter.responsiblePartnerId` / `matter.responsibleSolicitorId`
   - `matter.supervisingPartnerId`
   - `matter.leadFeeEarnerId`
   - `matter.originatingSolicitorId`
   - `matter.teamMemberIds` (an explicit member of the matter's team array).

> **Amendment ([ADR 0044](./0044-information-barriers.md), ethical walls / information barriers):** Neither the `matter:restricted:access` oversight bypass (item 1) nor the empty-allow-list named-participant fallback (item 3) applies to active information barriers (ethical walls). For any target protected by an active barrier, access is governed strictly by the active barrier's allow-list and explicit deny always wins.

*(Note: `computeStaffMatterStatus` seeds `restrictedAccessUserIds` with named matter participants plus `teamMemberIds` when marking a staff matter, and ethical-wall configuration sets the matter's explicit participant allow-list; oversight role holders are never stored in `restrictedAccessUserIds`.)*

### 2. Clean Up `restrictedAccessUserIds` and Recompute on Matter / Employment Changes

- `computeStaffMatterStatus` in `src/domain/employment.ts` is updated so `restrictedAccessUserIds` contains **only** the named matter participants (`responsiblePartnerId`, `supervisingPartnerId`, `leadFeeEarnerId`, `originatingSolicitorId`, `teamMemberIds`) plus any explicitly added individual user exceptions—never role holders (`admin`, `risk_compliance`, `managing_partner`) and never hardcoded person IDs (`P-000003`, `P-000004`).
- The hardcoded `'P-000003'` and `'P-000004'` in `savePersonRecord` (`src/server/services.ts` lines 1128–1129) are removed.
- Whenever a matter's team (`responsiblePartnerId`, `supervisingPartnerId`, `leadFeeEarnerId`, `originatingSolicitorId`, `teamMemberIds`) or a linked client's `isEmployee` status changes, `computeStaffMatterStatus` recomputes `isStaffMatter` and the participant list.
- A data migration strips role-holder IDs that are not named matter participants from `restrictedAccessUserIds` on existing staff matters.

### 3. Comprehensive Server-Side Enforcement Across All Surfaces

`canAccessMatter` is enforced on the server across:
1. **Matter reads, lists, and snapshots (`getAppSnapshot`, `/matters`, `/matters/[id]`):** Restricted staff matters (and their linked notes, tasks, communications, time entries, financial summaries, and sign-offs) are filtered out of `getAppSnapshot` and rejected on direct `/matters/[id]` or mutation calls for unauthorised users.
2. **Client / Person profile matter lists (`/people/[id]`, `/organisations/[id]`):** Restricted staff matters are hidden from a client's linked matters tab, financial WIP rollups, and attention alerts for unauthorised users.
3. **Document Generation, Previews, Saved Documents, and Downloads:**
   - Generating, previewing (including Template Builder test preview), listing saved documents (`listDocumentsForEntityService`), issuing download tokens (`getDocumentDownloadTokenService`), and deleting documents linked to a restricted staff matter require `canAccessMatter(...) === true`.
   - If a document is linked to both a Client (`person` or `organisation`) and a restricted Staff Matter (`matter`), viewing the Client profile does **not** expose the staff-matter document unless the viewer passes `canAccessMatter` on that matter.
4. **Search and Exports:** Global search results and CSV/report exports exclude restricted staff matters and their documents for unauthorised users. (Aggregate template usage counts in `template_usage_daily_summaries` store no matter IDs, client names, or field values per [ADR-0006](./0006-template-usage-tracking-and-reporting.md)).

## Consequences

- Role changes take effect immediately for all restricted staff matters without stale user IDs lingering in `restrictedAccessUserIds`.
- Hardcoded person IDs (`P-000003`, `P-000004`) are eliminated from server code.
- Staff-matter confidentiality is enforced consistently on the server across matters, client profiles, tasks, notes, financials, and generated documents.
