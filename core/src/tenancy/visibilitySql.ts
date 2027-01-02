/**
 * Single Shared Entity Visibility & Barrier SQL Predicate Builders
 * (`core/src/tenancy/visibilitySql.ts`).
 *
 * Implements ADR 0044 (§§3.1, 4.1, `R885`, `R886`, `R890`, `R891`, `R899`, Decision 17):
 * - Enforces ONE SQL rule matching TypeScript `canAccessMatter` / `evaluateTargetBarrierAccess`:
 *   1. Active information barriers (`information_barriers` / `information_barrier_targets` /
 *      `information_barrier_principals`): strict S1-D12 (`deny` beats `allow`; every covering
 *      active barrier requires explicit `allow`; empty viewer fails closed). Zero bypass via
 *      `matter:restricted:access` or admin role.
 *   2. Client cascade (`person` / `organisation` targets covering `client_id` or
 *      `additional_client_ids_json`, enforced whenever such targets exist; refused until S1-09b).
 *   3. HR staff matters (`is_staff_matter = TRUE` or non-empty explicit allow-list): `Rule A`
 *      unified across every SQL repository, search, notifications, and shares with TypeScript
 *      via `buildMatterNamedParticipantSqlCondition`. Zero runtime `has_ethical_wall` fallback (`R885`).
 */

import type { InformationBarrierTargetType } from '../api/index';
import { buildMatterNamedParticipantSqlCondition } from '../domain/rbac/barriers';

/**
 * SQL boolean source passed to `buildMatterHiddenFromViewerSql` and entity predicates:
 * either a PostgreSQL positional boolean parameter index (`$N::boolean`) or literal `'FALSE'` / `'TRUE'`.
 */
export type SqlBooleanExpr = number | 'FALSE' | 'TRUE';

function toSqlBooleanExpr(expr: SqlBooleanExpr): string {
  if (expr === 'FALSE') return 'FALSE';
  if (expr === 'TRUE') return 'TRUE';
  return `$${expr}::boolean`;
}

/**
 * Extracts the explicit `restrictedAccessUserIds` JSONB array configured on a matter row,
 * respecting `opening_record_json.hasRestrictedAccessUserIds` so SQL predicates never mistake
 * pre-expanded participant cache columns for an explicit allow-list (`R676`, `R885`).
 */
export function buildMatterExplicitAllowJsonSql(alias = 'm'): string {
  return `(
    CASE
      WHEN (${alias}.opening_record_json->>'hasRestrictedAccessUserIds') = 'true'
        THEN CASE
          WHEN jsonb_typeof(${alias}.opening_record_json->'restrictedAccessUserIdsFallback') = 'array'
            THEN ${alias}.opening_record_json->'restrictedAccessUserIdsFallback'
          WHEN jsonb_typeof(${alias}.restricted_access_user_ids_json) = 'array'
            THEN ${alias}.restricted_access_user_ids_json
          ELSE '[]'::jsonb
        END
      WHEN (${alias}.opening_record_json->>'hasRestrictedAccessUserIds') = 'false'
        THEN '[]'::jsonb
      WHEN jsonb_typeof(${alias}.restricted_access_user_ids_json) = 'array'
        THEN ${alias}.restricted_access_user_ids_json
      ELSE '[]'::jsonb
    END
  )`;
}

/**
 * Returns a SQL boolean `EXISTS (...)` expression evaluating to `TRUE` when `(targetType, targetIdExpr)`
 * is blocked for viewer `$viewerParamIndex` by one or more active barriers under strict S1-D12 (`ADR 0044 §4.1`).
 */
export function buildTargetBarrierHiddenSql(
  targetType: InformationBarrierTargetType,
  targetIdExpr: string,
  viewerParamIndex = 2,
  tenantIdExpr = '$1',
): string {
  const v = `COALESCE($${viewerParamIndex}::text, '')`;
  return `EXISTS (
    SELECT 1
      FROM public.information_barrier_targets ibt
      JOIN public.information_barriers ib
        ON ib.tenant_id = ibt.tenant_id
       AND ib.id = ibt.barrier_id
     WHERE ibt.tenant_id = ${tenantIdExpr}
       AND ib.status = 'active'
       AND ibt.target_type = '${targetType}'
       AND ibt.target_id = ${targetIdExpr}
       AND (
         ${v} = ''
         OR EXISTS (
           SELECT 1
             FROM public.information_barrier_principals ibp_d
            WHERE ibp_d.tenant_id = ib.tenant_id
              AND ibp_d.barrier_id = ib.id
              AND ibp_d.person_id = ${v}
              AND ibp_d.effect = 'deny'
         )
         OR NOT EXISTS (
           SELECT 1
             FROM public.information_barrier_principals ibp_a
            WHERE ibp_a.tenant_id = ib.tenant_id
              AND ibp_a.barrier_id = ib.id
              AND ibp_a.person_id = ${v}
              AND ibp_a.effect = 'allow'
         )
       )
  )`;
}

/**
 * Returns `TRUE` when matter `alias` is hidden from viewer `$viewerParamIndex` by an active direct
 * matter barrier OR an active cascading client (`person` / `organisation`) barrier (`ADR 0044 §3.1 Steps 1–2`).
 * Never bypassable by `matter:restricted:access` or admin roles.
 */
export function buildMatterBarrierHiddenSql(
  alias = 'm',
  viewerParamIndex = 2,
): string {
  const v = `COALESCE($${viewerParamIndex}::text, '')`;
  return `(
    ${buildTargetBarrierHiddenSql('matter', `${alias}.id`, viewerParamIndex, `${alias}.tenant_id`)}
    OR EXISTS (
      SELECT 1
        FROM public.information_barrier_targets ibt_c
        JOIN public.information_barriers ib_c
          ON ib_c.tenant_id = ibt_c.tenant_id
         AND ib_c.id = ibt_c.barrier_id
       WHERE ibt_c.tenant_id = ${alias}.tenant_id
         AND ib_c.status = 'active'
         AND (
           (
             ibt_c.target_type = CASE WHEN ${alias}.client_type = 'organisation' THEN 'organisation' ELSE 'person' END
             AND ibt_c.target_id = ${alias}.client_id
           )
           OR (
             ibt_c.target_type IN ('person', 'organisation')
             AND jsonb_typeof(${alias}.additional_client_ids_json) = 'array'
             AND ${alias}.additional_client_ids_json ? ibt_c.target_id
           )
         )
         AND (
           ${v} = ''
           OR EXISTS (
             SELECT 1
               FROM public.information_barrier_principals ibp_cd
              WHERE ibp_cd.tenant_id = ib_c.tenant_id
                AND ibp_cd.barrier_id = ib_c.id
                AND ibp_cd.person_id = ${v}
                AND ibp_cd.effect = 'deny'
           )
           OR NOT EXISTS (
             SELECT 1
               FROM public.information_barrier_principals ibp_ca
              WHERE ibp_ca.tenant_id = ib_c.tenant_id
                AND ibp_ca.barrier_id = ib_c.id
                AND ibp_ca.person_id = ${v}
                AND ibp_ca.effect = 'allow'
           )
         )
    )
  )`;
}

/**
 * Unified SQL visibility predicate returning `TRUE` when matter row `alias` is HIDDEN from viewer
 * `$viewerParamIndex` (matching TypeScript `canAccessMatter` 100%, `ADR 0044 §3.1` & `R890`):
 * 1. Active direct or cascading client barrier -> always hidden (no `matter:restricted:access` bypass).
 * 2. HR staff matter (`is_staff_matter = TRUE`) or non-empty explicit allow-list (zero runtime
 *    `has_ethical_wall` fallback, `R885`) -> hidden unless `hasRestrictedAccessExpr` is `TRUE`,
 *    or viewer matches non-empty `allowJson` (or canonical named participants when `allowJson` is empty, `R899`).
 */
export function buildMatterHiddenFromViewerSql(
  alias = 'm',
  viewerParamIndex = 2,
  hasRestrictedAccessExpr: SqlBooleanExpr = 'FALSE',
): string {
  const v = `COALESCE($${viewerParamIndex}::text, '')`;
  const allowJson = buildMatterExplicitAllowJsonSql(alias);
  const hasRestrictedSql = toSqlBooleanExpr(hasRestrictedAccessExpr);
  const namedParticipantSql = buildMatterNamedParticipantSqlCondition(alias, v);

  return `(
    ${buildMatterBarrierHiddenSql(alias, viewerParamIndex)}
    OR (
      NOT (COALESCE(${hasRestrictedSql}, FALSE) = TRUE)
      AND (
        ${alias}.is_staff_matter = TRUE
        OR jsonb_array_length(${allowJson}) > 0
      )
      AND COALESCE(
        CASE
          WHEN jsonb_array_length(${allowJson}) > 0
            THEN NOT (${v} <> '' AND COALESCE(${allowJson} ? ${v}, FALSE))
          ELSE NOT (
            ${v} <> ''
            AND ${namedParticipantSql}
          )
        END,
        TRUE
      )
    )
  )`;
}

export function buildPersonVisibleSql(
  alias = 'p',
  viewerParamIndex = 2,
): string {
  return `(NOT ${buildTargetBarrierHiddenSql('person', `${alias}.id`, viewerParamIndex, `${alias}.tenant_id`)})`;
}

export function buildOrganisationVisibleSql(
  alias = 'o',
  viewerParamIndex = 2,
): string {
  return `(NOT ${buildTargetBarrierHiddenSql('organisation', `${alias}.id`, viewerParamIndex, `${alias}.tenant_id`)})`;
}

function buildUntypedClientBarrierHiddenSql(
  idExpr: string,
  viewerParamIndex: number,
  tenantIdExpr: string,
): string {
  return `(
    COALESCE(${idExpr}, '') <> ''
    AND (
      ${buildTargetBarrierHiddenSql('person', idExpr, viewerParamIndex, tenantIdExpr)}
      OR ${buildTargetBarrierHiddenSql('organisation', idExpr, viewerParamIndex, tenantIdExpr)}
    )
  )`;
}

export function buildEnquiryDraftOnlySqlPredicate(
  viewerParamIndex = 2,
  alias = 'e',
): string {
  const v = `COALESCE($${viewerParamIndex}::text, '')`;
  return `(
    ${alias}.status <> 'Draft'
    OR (
      ${v} <> ''
      AND (
        COALESCE(${alias}.created_by_id = ${v}, FALSE)
        OR COALESCE(${alias}.taken_by_id = ${v}, FALSE)
      )
    )
  )`;
}

export function buildQuoteDraftOnlySqlPredicate(
  viewerParamIndex = 2,
  alias = 'q',
): string {
  return `(
    NOT EXISTS (
      SELECT 1 FROM public.enquiries e_qd
      WHERE e_qd.tenant_id = ${alias}.tenant_id
        AND e_qd.id = ${alias}.source_enquiry_id
        AND NOT ${buildEnquiryDraftOnlySqlPredicate(viewerParamIndex, 'e_qd')}
    )
  )`;
}

export function buildEnquiryVisibleSqlPredicate(
  viewerParamIndex = 2,
  hasRestrictedAccessExpr: SqlBooleanExpr = 'FALSE',
  alias = 'e',
): string {
  return `(
    ${buildEnquiryDraftOnlySqlPredicate(viewerParamIndex, alias)}
    AND (
      COALESCE(${alias}.linked_person_id, '') = ''
      OR NOT ${buildTargetBarrierHiddenSql('person', `${alias}.linked_person_id`, viewerParamIndex, `${alias}.tenant_id`)}
    )
    AND (
      COALESCE(${alias}.linked_organisation_id, '') = ''
      OR NOT ${buildTargetBarrierHiddenSql('organisation', `${alias}.linked_organisation_id`, viewerParamIndex, `${alias}.tenant_id`)}
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.matters m_enq
      WHERE m_enq.tenant_id = ${alias}.tenant_id
        AND (m_enq.id = ${alias}.converted_matter_id OR m_enq.source_enquiry_id = ${alias}.id)
        AND ${buildMatterHiddenFromViewerSql('m_enq', viewerParamIndex, hasRestrictedAccessExpr)}
    )
  )`;
}

export function buildQuoteVisibleSqlPredicate(
  viewerParamIndex = 2,
  hasRestrictedAccessExpr: SqlBooleanExpr = 'FALSE',
  alias = 'q',
): string {
  return `(
    (
      COALESCE(${alias}.client_person_id, '') = ''
      OR NOT ${buildTargetBarrierHiddenSql('person', `${alias}.client_person_id`, viewerParamIndex, `${alias}.tenant_id`)}
    )
    AND (
      COALESCE(${alias}.client_organisation_id, '') = ''
      OR NOT ${buildTargetBarrierHiddenSql('organisation', `${alias}.client_organisation_id`, viewerParamIndex, `${alias}.tenant_id`)}
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.matters m_q
      WHERE m_q.tenant_id = ${alias}.tenant_id
        AND (m_q.id = ${alias}.converted_matter_id OR m_q.source_quote_id = ${alias}.id)
        AND ${buildMatterHiddenFromViewerSql('m_q', viewerParamIndex, hasRestrictedAccessExpr)}
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.enquiries e_q
      WHERE e_q.tenant_id = ${alias}.tenant_id
        AND e_q.id = ${alias}.source_enquiry_id
        AND NOT ${buildEnquiryVisibleSqlPredicate(viewerParamIndex, hasRestrictedAccessExpr, 'e_q')}
    )
  )`;
}

function buildDocumentVisibleSqlInternal(
  alias: string,
  viewerParamIndex: number,
  hasRestrictedAccessExpr: SqlBooleanExpr,
  includeStaffMatterCheck: boolean,
): string {
  const matterHiddenExpr = (mAlias: string) =>
    includeStaffMatterCheck
      ? buildMatterHiddenFromViewerSql(mAlias, viewerParamIndex, hasRestrictedAccessExpr)
      : buildMatterBarrierHiddenSql(mAlias, viewerParamIndex);
  const enqHiddenExpr = (eAlias: string) =>
    includeStaffMatterCheck
      ? `(NOT ${buildEnquiryVisibleSqlPredicate(viewerParamIndex, hasRestrictedAccessExpr, eAlias)})`
      : `(
          (COALESCE(${eAlias}.linked_person_id, '') <> '' AND ${buildTargetBarrierHiddenSql('person', `${eAlias}.linked_person_id`, viewerParamIndex, `${eAlias}.tenant_id`)})
          OR (COALESCE(${eAlias}.linked_organisation_id, '') <> '' AND ${buildTargetBarrierHiddenSql('organisation', `${eAlias}.linked_organisation_id`, viewerParamIndex, `${eAlias}.tenant_id`)})
          OR EXISTS (
            SELECT 1 FROM public.matters m_enq_b
            WHERE m_enq_b.tenant_id = ${eAlias}.tenant_id
              AND (m_enq_b.id = ${eAlias}.converted_matter_id OR m_enq_b.source_enquiry_id = ${eAlias}.id)
              AND ${buildMatterBarrierHiddenSql('m_enq_b', viewerParamIndex)}
          )
        )`;

  return `(
    NOT ${buildTargetBarrierHiddenSql('document', `${alias}.id`, viewerParamIndex, `${alias}.tenant_id`)}
    AND (
      COALESCE(${alias}.primary_matter_id, '') = ''
      OR NOT EXISTS (
        SELECT 1 FROM public.matters dm_p
        WHERE dm_p.tenant_id = ${alias}.tenant_id
          AND dm_p.id = ${alias}.primary_matter_id
          AND ${matterHiddenExpr('dm_p')}
      )
    )
    AND (
      COALESCE(${alias}.primary_enquiry_id, '') = ''
      OR NOT EXISTS (
        SELECT 1 FROM public.enquiries de_p
        WHERE de_p.tenant_id = ${alias}.tenant_id
          AND de_p.id = ${alias}.primary_enquiry_id
          AND ${enqHiddenExpr('de_p')}
      )
    )
    AND NOT ${buildUntypedClientBarrierHiddenSql(`${alias}.primary_client_id`, viewerParamIndex, `${alias}.tenant_id`)}
    AND NOT ${buildUntypedClientBarrierHiddenSql(`${alias}.recipient_party_id`, viewerParamIndex, `${alias}.tenant_id`)}
    AND NOT EXISTS (
      SELECT 1 FROM public.document_links dl_m
      JOIN public.matters dm_l
        ON dm_l.tenant_id = dl_m.tenant_id AND dm_l.id = dl_m.entity_id
      WHERE dl_m.tenant_id = ${alias}.tenant_id
        AND dl_m.document_id = ${alias}.id
        AND dl_m.entity_type = 'matter'
        AND ${matterHiddenExpr('dm_l')}
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.document_links dl_e
      JOIN public.enquiries de_l
        ON de_l.tenant_id = dl_e.tenant_id AND de_l.id = dl_e.entity_id
      WHERE dl_e.tenant_id = ${alias}.tenant_id
        AND dl_e.document_id = ${alias}.id
        AND dl_e.entity_type = 'enquiry'
        AND ${enqHiddenExpr('de_l')}
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.document_links dl_c
      WHERE dl_c.tenant_id = ${alias}.tenant_id
        AND dl_c.document_id = ${alias}.id
        AND (
          (dl_c.entity_type = 'person' AND ${buildTargetBarrierHiddenSql('person', 'dl_c.entity_id', viewerParamIndex, `${alias}.tenant_id`)})
          OR (dl_c.entity_type = 'organisation' AND ${buildTargetBarrierHiddenSql('organisation', 'dl_c.entity_id', viewerParamIndex, `${alias}.tenant_id`)})
        )
    )
  )`;
}

export function buildDocumentBarrierVisibleSql(
  alias = 'd',
  viewerParamIndex = 2,
): string {
  return buildDocumentVisibleSqlInternal(alias, viewerParamIndex, 'FALSE', false);
}

export function buildDocumentVisibleSql(
  alias = 'd',
  viewerParamIndex = 2,
  hasRestrictedAccessExpr: SqlBooleanExpr = 'FALSE',
): string {
  return buildDocumentVisibleSqlInternal(
    alias,
    viewerParamIndex,
    hasRestrictedAccessExpr,
    true,
  );
}

export function buildLinkedKeyDateInaccessibleSql(
  kdAlias: string,
  matterAlias: string,
  enqAlias: string,
  viewerParamIndex = 2,
  hasRestrictedAccessExpr: SqlBooleanExpr = 'FALSE',
): string {
  return `(
    (${kdAlias}.matter_id IS NOT NULL AND ${matterAlias}.id IS NOT NULL AND ${buildMatterHiddenFromViewerSql(matterAlias, viewerParamIndex, hasRestrictedAccessExpr)})
    OR (
      ${enqAlias}.id IS NOT NULL
      AND NOT ${buildEnquiryVisibleSqlPredicate(viewerParamIndex, hasRestrictedAccessExpr, enqAlias)}
    )
  )`;
}

export const ASSIGNEE_ONLY_REVIEW_TASK_TRIGGERS = [
  'barrier_leaver_reassignment',
  'staff_matter_leaver_reassignment',
  'flagged_register_leaver_reassignment',
] as const;

export type AssigneeOnlyReviewTaskTrigger =
  (typeof ASSIGNEE_ONLY_REVIEW_TASK_TRIGGERS)[number];

/**
 * Returns TRUE (hidden) when `alias` is an assignee-only review task
 * (`barrier_leaver_reassignment`, `staff_matter_leaver_reassignment`, or
 * `flagged_register_leaver_reassignment`) and `$viewerParamIndex` is NOT assigned to it (`R1142`).
 * Being the task creator is intentionally NOT sufficient.
 */
export function buildAssigneeOnlyReviewTaskHiddenSql(
  alias = 't',
  viewerParamIndex = 2,
): string {
  const v = `COALESCE($${viewerParamIndex}::text, '')`;
  const triggersSql = ASSIGNEE_ONLY_REVIEW_TASK_TRIGGERS.map((k) => `'${k}'`).join(', ');
  return `(
    COALESCE(${alias}.auto_trigger, ${alias}.profile_json->>'autoTrigger', '') IN (${triggersSql})
    AND NOT (
      ${alias}.assigned_person_id = ${v}
      OR (
        jsonb_typeof(${alias}.assigned_person_ids_json) = 'array'
        AND ${alias}.assigned_person_ids_json ? ${v}
      )
    )
  )`;
}

export function buildTaskVisibleSqlPredicate(
  viewerParamIndex = 2,
  hasRestrictedAccessExpr: SqlBooleanExpr = 'FALSE',
  alias = 't',
): string {
  return `(
    NOT ${buildAssigneeOnlyReviewTaskHiddenSql(alias, viewerParamIndex)}
    AND (
      ${alias}.linked_key_date_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM public.key_dates kd_t
        LEFT JOIN public.matters km_t
          ON km_t.tenant_id = kd_t.tenant_id AND km_t.id = kd_t.matter_id
        LEFT JOIN public.enquiries ke_t
          ON ke_t.tenant_id = kd_t.tenant_id AND ke_t.id = kd_t.enquiry_id
        WHERE kd_t.tenant_id = ${alias}.tenant_id
          AND kd_t.id = ${alias}.linked_key_date_id
          AND ${buildLinkedKeyDateInaccessibleSql('kd_t', 'km_t', 'ke_t', viewerParamIndex, hasRestrictedAccessExpr)}
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.task_linked_records tlr
      JOIN public.key_dates kdl
        ON kdl.tenant_id = tlr.tenant_id
       AND kdl.id = tlr.record_id
      LEFT JOIN public.matters kml
        ON kml.tenant_id = kdl.tenant_id AND kml.id = kdl.matter_id
      LEFT JOIN public.enquiries kel
        ON kel.tenant_id = kdl.tenant_id AND kel.id = kdl.enquiry_id
      WHERE tlr.tenant_id = ${alias}.tenant_id
        AND tlr.task_id = ${alias}.id
        AND tlr.record_type = 'key_date'
        AND ${buildLinkedKeyDateInaccessibleSql('kdl', 'kml', 'kel', viewerParamIndex, hasRestrictedAccessExpr)}
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.task_linked_records tlr
      JOIN public.matters m_tl
        ON m_tl.tenant_id = tlr.tenant_id
       AND m_tl.id = tlr.record_id
      WHERE tlr.tenant_id = ${alias}.tenant_id
        AND tlr.task_id = ${alias}.id
        AND tlr.record_type = 'matter'
        AND ${buildMatterHiddenFromViewerSql('m_tl', viewerParamIndex, hasRestrictedAccessExpr)}
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.task_linked_records tlr
      JOIN public.enquiries e_tl
        ON e_tl.tenant_id = tlr.tenant_id
       AND e_tl.id = tlr.record_id
      WHERE tlr.tenant_id = ${alias}.tenant_id
        AND tlr.task_id = ${alias}.id
        AND tlr.record_type = 'enquiry'
        AND NOT ${buildEnquiryVisibleSqlPredicate(viewerParamIndex, hasRestrictedAccessExpr, 'e_tl')}
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.task_linked_records tlr
      JOIN public.quotes q_tl
        ON q_tl.tenant_id = tlr.tenant_id
       AND q_tl.id = tlr.record_id
      WHERE tlr.tenant_id = ${alias}.tenant_id
        AND tlr.task_id = ${alias}.id
        AND tlr.record_type = 'quote'
        AND NOT ${buildQuoteVisibleSqlPredicate(viewerParamIndex, hasRestrictedAccessExpr, 'q_tl')}
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.task_linked_records tlr
      WHERE tlr.tenant_id = ${alias}.tenant_id
        AND tlr.task_id = ${alias}.id
        AND tlr.record_type = 'person'
        AND ${buildTargetBarrierHiddenSql('person', 'tlr.record_id', viewerParamIndex, `${alias}.tenant_id`)}
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.task_linked_records tlr
      WHERE tlr.tenant_id = ${alias}.tenant_id
        AND tlr.task_id = ${alias}.id
        AND tlr.record_type = 'organisation'
        AND ${buildTargetBarrierHiddenSql('organisation', 'tlr.record_id', viewerParamIndex, `${alias}.tenant_id`)}
    )
    AND NOT EXISTS (
      SELECT 1 FROM public.task_linked_records tlr
      JOIN public.documents d_tl
        ON d_tl.tenant_id = tlr.tenant_id
       AND d_tl.id = tlr.record_id
      WHERE tlr.tenant_id = ${alias}.tenant_id
        AND tlr.task_id = ${alias}.id
        AND tlr.record_type = 'document'
        AND NOT ${buildDocumentVisibleSql('d_tl', viewerParamIndex, hasRestrictedAccessExpr)}
    )
  )`;
}

export function buildSignOffVisibleSqlPredicate(
  viewerParamIndex = 2,
  hasRestrictedAccessExpr: SqlBooleanExpr = 'FALSE',
  alias = 's',
): string {
  return `(
    ${alias}.matter_id IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM public.matters m_so
      WHERE m_so.tenant_id = ${alias}.tenant_id
        AND m_so.id = ${alias}.matter_id
        AND ${buildMatterHiddenFromViewerSql('m_so', viewerParamIndex, hasRestrictedAccessExpr)}
    )
  )`;
}

export function buildRegisterRecordVisibleSqlPredicate(
  viewerParamIndex = 2,
  hasRestrictedAccessExpr: SqlBooleanExpr = 'FALSE',
  alias = 'r',
): string {
  return `(
    (
      ${alias}.matter_id IS NULL
      OR NOT EXISTS (
        SELECT 1 FROM public.matters m_rr
        WHERE m_rr.tenant_id = ${alias}.tenant_id
          AND m_rr.id = ${alias}.matter_id
          AND ${buildMatterHiddenFromViewerSql('m_rr', viewerParamIndex, hasRestrictedAccessExpr)}
      )
    )
    AND (
      COALESCE(${alias}.person_id, '') = ''
      OR NOT ${buildTargetBarrierHiddenSql('person', `${alias}.person_id`, viewerParamIndex, `${alias}.tenant_id`)}
    )
    AND (
      COALESCE(${alias}.organisation_id, '') = ''
      OR NOT ${buildTargetBarrierHiddenSql('organisation', `${alias}.organisation_id`, viewerParamIndex, `${alias}.tenant_id`)}
    )
    AND (
      COALESCE(${alias}.enquiry_id, '') = ''
      OR NOT EXISTS (
        SELECT 1 FROM public.enquiries e_rr
        WHERE e_rr.tenant_id = ${alias}.tenant_id
          AND e_rr.id = ${alias}.enquiry_id
          AND NOT ${buildEnquiryVisibleSqlPredicate(viewerParamIndex, hasRestrictedAccessExpr, 'e_rr')}
      )
    )
  )`;
}

/**
 * Shared SQL predicate evaluating to `TRUE` when a `public.people` row carries ANY active or
 * former staff marker across schema `0031` (`R923`), even when `is_employee = FALSE` and HR rows
 * have been purged.
 */
export function buildPersonHasStaffOrLeaverMarkerSqlPredicate(alias = 'p'): string {
  return `(
    ${alias}.is_employee = TRUE
    OR EXISTS (
      SELECT 1 FROM public.employee_employment_records eer_chk
       WHERE eer_chk.tenant_id = ${alias}.tenant_id AND eer_chk.person_id = ${alias}.id
    )
    OR EXISTS (
      SELECT 1 FROM public.employee_sensitive_records esr_chk
       WHERE esr_chk.tenant_id = ${alias}.tenant_id AND esr_chk.person_id = ${alias}.id
    )
    OR NULLIF(trim(COALESCE(${alias}.entra_object_id, '')), '') IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM public.person_entra_identities pei_chk
       WHERE pei_chk.tenant_id = ${alias}.tenant_id AND pei_chk.person_id = ${alias}.id
    )
    OR NULLIF(trim(COALESCE(${alias}.employee_role_id, '')), '') IS NOT NULL
    OR NULLIF(trim(COALESCE(${alias}.app_role, '')), '') IS NOT NULL
    OR (
      ${alias}.roles_json IS NOT NULL
      AND jsonb_typeof(${alias}.roles_json) = 'array'
      AND jsonb_array_length(${alias}.roles_json) > 0
    )
    OR (
      ${alias}.permission_overrides_json IS NOT NULL
      AND (
        (jsonb_typeof(${alias}.permission_overrides_json) = 'object' AND (
          (jsonb_typeof(${alias}.permission_overrides_json -> 'grant') = 'array' AND jsonb_array_length(${alias}.permission_overrides_json -> 'grant') > 0)
          OR (jsonb_typeof(${alias}.permission_overrides_json -> 'revoke') = 'array' AND jsonb_array_length(${alias}.permission_overrides_json -> 'revoke') > 0)
          OR ((${alias}.permission_overrides_json - 'grant' - 'revoke') <> '{}'::jsonb)
        ))
        OR (jsonb_typeof(${alias}.permission_overrides_json) = 'array' AND jsonb_array_length(${alias}.permission_overrides_json) > 0)
      )
    )
    OR ${alias}.is_fee_earner = TRUE
    OR NULLIF(trim(COALESCE(${alias}.department_id, '')), '') IS NOT NULL
    OR NULLIF(trim(COALESCE(${alias}.office_id, '')), '') IS NOT NULL
    OR NULLIF(trim(COALESCE(${alias}.supervisor_id, '')), '') IS NOT NULL
    OR EXISTS (
      SELECT 1 FROM public.person_emails pe_chk
       WHERE pe_chk.tenant_id = ${alias}.tenant_id
         AND pe_chk.person_id = ${alias}.id
         AND pe_chk.source = 'firm_work_email'
    )
    OR EXISTS (
      SELECT 1 FROM public.teams t_chk
       WHERE t_chk.tenant_id = ${alias}.tenant_id
         AND (t_chk.member_ids_json ? ${alias}.id OR t_chk.lead_ids_json ? ${alias}.id)
    )
  )`;
}

export type VisibilityCteScope =
  | 'denied_targets'
  | 'matter'
  | 'enquiry'
  | 'quote'
  | 'document'
  | 'key_date'
  | 'task'
  | 'register'
  | 'all';

/**
 * Factors recursive visibility and active-barrier predicates into `WITH ... AS MATERIALIZED`
 * CTE definitions so Postgres evaluates active barriers once per query rather than expanding
 * deeply nested correlated SubPlans (`B37`). Returns comma-separated CTE bodies without `WITH`.
 *
 * Note (S1): Table names inside these CTEs are intentionally unqualified (`information_barriers`,
 * `matters`, etc.) rather than `public.`-qualified so PostgreSQL `search_path` resolution preserves
 * `SQLSTATE 42P01` on forged tenant contexts lacking `USAGE` on `public` (tested in
 * `core/tests/isolation-core-and-jobs.test.ts` R439).
 */
export function buildVisibilityCteDefinitions(options: {
  readonly scope: VisibilityCteScope;
  readonly tenantParamIndex?: number;
  readonly viewerParamIndex?: number;
  readonly hasRestrictedAccessExpr?: SqlBooleanExpr;
  readonly includeStaffMatterCheck?: boolean;
}): string {
  const { scope } = options;
  const t = `$${options.tenantParamIndex ?? 1}::text`;
  const viewerIdx = options.viewerParamIndex ?? 2;
  // R942: Coalesce NULL viewers to '' once so every hidden CTE fails closed identically to ''.
  const v = `COALESCE($${viewerIdx}::text, '')`;
  const r = toSqlBooleanExpr(options.hasRestrictedAccessExpr ?? 'FALSE');
  const includeStaff = options.includeStaffMatterCheck !== false;

  const needMatter = scope !== 'denied_targets';
  const needEnquiry =
    scope === 'enquiry' ||
    scope === 'quote' ||
    scope === 'document' ||
    scope === 'key_date' ||
    scope === 'task' ||
    scope === 'register' ||
    scope === 'all';
  const needQuote = scope === 'quote' || scope === 'task' || scope === 'all';
  const needDocument = scope === 'document' || scope === 'task' || scope === 'all';
  const needKeyDate = scope === 'key_date' || scope === 'task' || scope === 'all';
  const needTask = scope === 'task' || scope === 'all';
  const needRegister = scope === 'register' || scope === 'all';

  const ctes: string[] = [];
  ctes.push(`_vis_denied_targets AS MATERIALIZED (
  SELECT DISTINCT ibt.target_type, ibt.target_id
    FROM information_barrier_targets ibt
    JOIN information_barriers ib
      ON ib.tenant_id = ibt.tenant_id
     AND ib.id = ibt.barrier_id
   WHERE ibt.tenant_id = ${t}
     AND ib.status = 'active'
     AND (
       ${v} = ''
       OR EXISTS (
         SELECT 1
           FROM information_barrier_principals ibp_d
          WHERE ibp_d.tenant_id = ib.tenant_id
            AND ibp_d.barrier_id = ib.id
            AND ibp_d.person_id = ${v}
            AND ibp_d.effect = 'deny'
       )
       OR NOT EXISTS (
         SELECT 1
           FROM information_barrier_principals ibp_a
          WHERE ibp_a.tenant_id = ib.tenant_id
            AND ibp_a.barrier_id = ib.id
            AND ibp_a.person_id = ${v}
            AND ibp_a.effect = 'allow'
       )
     )
)`);

  if (needMatter) {
    const allowJson = buildMatterExplicitAllowJsonSql('m');
    const namedParticipantSql = buildMatterNamedParticipantSqlCondition('m', v);
    const staffClause = includeStaff
      ? `OR (
        NOT (COALESCE(${r}, FALSE) = TRUE)
        AND (m.is_staff_matter = TRUE OR jsonb_array_length(${allowJson}) > 0)
        AND COALESCE(
          CASE
            WHEN jsonb_array_length(${allowJson}) > 0
              THEN NOT (${v} <> '' AND COALESCE(${allowJson} ? ${v}, FALSE))
            ELSE NOT (${v} <> '' AND ${namedParticipantSql})
          END,
          TRUE
        )
      )`
      : '';
    ctes.push(`_vis_hidden_matters AS MATERIALIZED (
  SELECT m.id
    FROM matters m
   WHERE m.tenant_id = ${t}
     AND (
       EXISTS (
         SELECT 1 FROM _vis_denied_targets _vdt
          WHERE _vdt.target_type = 'matter' AND _vdt.target_id = m.id
       )
       OR EXISTS (
         SELECT 1 FROM _vis_denied_targets _vdt
          WHERE (
            _vdt.target_type = CASE WHEN m.client_type = 'organisation' THEN 'organisation' ELSE 'person' END
            AND _vdt.target_id = m.client_id
          )
          OR (
            _vdt.target_type IN ('person', 'organisation')
            AND jsonb_typeof(m.additional_client_ids_json) = 'array'
            AND m.additional_client_ids_json ? _vdt.target_id
          )
       )
       ${staffClause}
     )
)`);
  }

  if (needEnquiry) {
    const branches: string[] = [];
    if (includeStaff) {
      branches.push(`  SELECT e.id
    FROM enquiries e
   WHERE e.tenant_id = ${t}
     AND COALESCE(
       NOT (
         e.status <> 'Draft'
         OR (
           ${v} <> ''
           AND (
             COALESCE(e.created_by_id = ${v}, FALSE)
             OR COALESCE(e.taken_by_id = ${v}, FALSE)
           )
         )
       ),
       TRUE
     )`);
    }
    branches.push(
      `  SELECT e.id
    FROM enquiries e
    JOIN _vis_denied_targets _vdt
      ON _vdt.target_type = 'person' AND _vdt.target_id = e.linked_person_id
   WHERE e.tenant_id = ${t}
     AND COALESCE(e.linked_person_id, '') <> ''`,
      `  SELECT e.id
    FROM enquiries e
    JOIN _vis_denied_targets _vdt
      ON _vdt.target_type = 'organisation' AND _vdt.target_id = e.linked_organisation_id
   WHERE e.tenant_id = ${t}
     AND COALESCE(e.linked_organisation_id, '') <> ''`,
      `  SELECT e.id
    FROM enquiries e
    JOIN _vis_hidden_matters _vhm
      ON _vhm.id = e.converted_matter_id
   WHERE e.tenant_id = ${t}
     AND e.converted_matter_id IS NOT NULL`,
      `  SELECT e.id
    FROM enquiries e
    JOIN matters m_enq
      ON m_enq.tenant_id = e.tenant_id
     AND m_enq.source_enquiry_id = e.id
    JOIN _vis_hidden_matters _vhm
      ON _vhm.id = m_enq.id
   WHERE e.tenant_id = ${t}
     AND m_enq.source_enquiry_id IS NOT NULL`,
    );
    ctes.push(`_vis_hidden_enquiries AS MATERIALIZED (\n${branches.join('\n  UNION\n')}\n)`);
  }

  if (needQuote) {
    ctes.push(`_vis_hidden_quotes AS MATERIALIZED (
  SELECT q.id
    FROM quotes q
    JOIN _vis_denied_targets _vdt
      ON _vdt.target_type = 'person' AND _vdt.target_id = q.client_person_id
   WHERE q.tenant_id = ${t}
     AND COALESCE(q.client_person_id, '') <> ''
  UNION
  SELECT q.id
    FROM quotes q
    JOIN _vis_denied_targets _vdt
      ON _vdt.target_type = 'organisation' AND _vdt.target_id = q.client_organisation_id
   WHERE q.tenant_id = ${t}
     AND COALESCE(q.client_organisation_id, '') <> ''
  UNION
  SELECT q.id
    FROM quotes q
    JOIN _vis_hidden_matters _vhm
      ON _vhm.id = q.converted_matter_id
   WHERE q.tenant_id = ${t}
     AND q.converted_matter_id IS NOT NULL
  UNION
  SELECT q.id
    FROM quotes q
    JOIN matters m_q
      ON m_q.tenant_id = q.tenant_id
     AND m_q.source_quote_id = q.id
    JOIN _vis_hidden_matters _vhm
      ON _vhm.id = m_q.id
   WHERE q.tenant_id = ${t}
     AND m_q.source_quote_id IS NOT NULL
  UNION
  SELECT q.id
    FROM quotes q
    JOIN _vis_hidden_enquiries _vhe
      ON _vhe.id = q.source_enquiry_id
   WHERE q.tenant_id = ${t}
     AND COALESCE(q.source_enquiry_id, '') <> ''
)`);
  }

  if (needDocument) {
    ctes.push(`_vis_hidden_documents AS MATERIALIZED (
  SELECT d.id
    FROM documents d
   WHERE d.tenant_id = ${t}
     AND (
       EXISTS (
         SELECT 1 FROM _vis_denied_targets _vdt
          WHERE _vdt.target_type = 'document' AND _vdt.target_id = d.id
       )
       OR (COALESCE(d.primary_matter_id, '') <> '' AND EXISTS (
         SELECT 1 FROM _vis_hidden_matters _vhm WHERE _vhm.id = d.primary_matter_id
       ))
       OR (COALESCE(d.primary_enquiry_id, '') <> '' AND EXISTS (
         SELECT 1 FROM _vis_hidden_enquiries _vhe WHERE _vhe.id = d.primary_enquiry_id
       ))
       OR (COALESCE(d.primary_client_id, '') <> '' AND EXISTS (
         SELECT 1 FROM _vis_denied_targets _vdt
          WHERE _vdt.target_type IN ('person', 'organisation') AND _vdt.target_id = d.primary_client_id
       ))
       OR (COALESCE(d.recipient_party_id, '') <> '' AND EXISTS (
         SELECT 1 FROM _vis_denied_targets _vdt
          WHERE _vdt.target_type IN ('person', 'organisation') AND _vdt.target_id = d.recipient_party_id
       ))
       OR EXISTS (
         SELECT 1 FROM document_links dl
          WHERE dl.tenant_id = d.tenant_id
            AND dl.document_id = d.id
            AND (
              (dl.entity_type = 'matter' AND EXISTS (SELECT 1 FROM _vis_hidden_matters _vhm WHERE _vhm.id = dl.entity_id))
              OR (dl.entity_type = 'enquiry' AND EXISTS (SELECT 1 FROM _vis_hidden_enquiries _vhe WHERE _vhe.id = dl.entity_id))
              OR (dl.entity_type = 'person' AND EXISTS (SELECT 1 FROM _vis_denied_targets _vdt WHERE _vdt.target_type = 'person' AND _vdt.target_id = dl.entity_id))
              OR (dl.entity_type = 'organisation' AND EXISTS (SELECT 1 FROM _vis_denied_targets _vdt WHERE _vdt.target_type = 'organisation' AND _vdt.target_id = dl.entity_id))
            )
       )
     )
)`);
  }

  if (needKeyDate) {
    ctes.push(`_vis_hidden_key_dates AS MATERIALIZED (
  SELECT kd.id
    FROM key_dates kd
    JOIN _vis_hidden_matters _vhm
      ON _vhm.id = kd.matter_id
   WHERE kd.tenant_id = ${t}
     AND kd.matter_id IS NOT NULL
  UNION
  SELECT kd.id
    FROM key_dates kd
    JOIN _vis_hidden_enquiries _vhe
      ON _vhe.id = kd.enquiry_id
   WHERE kd.tenant_id = ${t}
     AND kd.enquiry_id IS NOT NULL
)`);
  }

  if (needTask) {
    ctes.push(`_vis_hidden_tasks AS MATERIALIZED (
  SELECT t.id
    FROM tasks t
   WHERE t.tenant_id = ${t}
     AND (
       ${buildAssigneeOnlyReviewTaskHiddenSql('t', viewerIdx)}
       OR (t.linked_key_date_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM _vis_hidden_key_dates _vhkd WHERE _vhkd.id = t.linked_key_date_id
       ))
       OR EXISTS (
         SELECT 1 FROM task_linked_records tlr
          WHERE tlr.tenant_id = t.tenant_id
            AND tlr.task_id = t.id
            AND (
              (tlr.record_type = 'key_date' AND EXISTS (SELECT 1 FROM _vis_hidden_key_dates _vhkd WHERE _vhkd.id = tlr.record_id))
              OR (tlr.record_type = 'matter' AND EXISTS (SELECT 1 FROM _vis_hidden_matters _vhm WHERE _vhm.id = tlr.record_id))
              OR (tlr.record_type = 'enquiry' AND EXISTS (SELECT 1 FROM _vis_hidden_enquiries _vhe WHERE _vhe.id = tlr.record_id))
              OR (tlr.record_type = 'quote' AND EXISTS (SELECT 1 FROM _vis_hidden_quotes _vhq WHERE _vhq.id = tlr.record_id))
              OR (tlr.record_type = 'person' AND EXISTS (SELECT 1 FROM _vis_denied_targets _vdt WHERE _vdt.target_type = 'person' AND _vdt.target_id = tlr.record_id))
              OR (tlr.record_type = 'organisation' AND EXISTS (SELECT 1 FROM _vis_denied_targets _vdt WHERE _vdt.target_type = 'organisation' AND _vdt.target_id = tlr.record_id))
              OR (tlr.record_type = 'document' AND EXISTS (SELECT 1 FROM _vis_hidden_documents _vhd WHERE _vhd.id = tlr.record_id))
            )
       )
     )
)`);
  }

  if (needRegister) {
    ctes.push(`_vis_hidden_register_records AS MATERIALIZED (
  SELECT r.id
    FROM register_records r
    JOIN _vis_hidden_matters _vhm
      ON _vhm.id = r.matter_id
   WHERE r.tenant_id = ${t}
     AND COALESCE(r.matter_id, '') <> ''
  UNION
  SELECT r.id
    FROM register_records r
    JOIN _vis_denied_targets _vdt
      ON _vdt.target_type = 'person' AND _vdt.target_id = r.person_id
   WHERE r.tenant_id = ${t}
     AND COALESCE(r.person_id, '') <> ''
  UNION
  SELECT r.id
    FROM register_records r
    JOIN _vis_denied_targets _vdt
      ON _vdt.target_type = 'organisation' AND _vdt.target_id = r.organisation_id
   WHERE r.tenant_id = ${t}
     AND COALESCE(r.organisation_id, '') <> ''
  UNION
  SELECT r.id
    FROM register_records r
    JOIN _vis_hidden_enquiries _vhe
      ON _vhe.id = r.enquiry_id
   WHERE r.tenant_id = ${t}
     AND COALESCE(r.enquiry_id, '') <> ''
)`);
  }

  return ctes.join(',\n');
}

export function buildVisibilityCtePrefix(options: {
  readonly scope: VisibilityCteScope;
  readonly tenantParamIndex?: number;
  readonly viewerParamIndex?: number;
  readonly hasRestrictedAccessExpr?: SqlBooleanExpr;
  readonly includeStaffMatterCheck?: boolean;
}): string {
  return `WITH\n${buildVisibilityCteDefinitions(options)}\n`;
}

export function buildCteTargetBarrierHiddenSql(
  targetType: InformationBarrierTargetType,
  targetIdExpr: string,
): string {
  return `EXISTS (SELECT 1 FROM _vis_denied_targets _vdt WHERE _vdt.target_type = '${targetType}' AND _vdt.target_id = ${targetIdExpr})`;
}

export function buildCteMatterHiddenSql(alias = 'm'): string {
  return `EXISTS (SELECT 1 FROM _vis_hidden_matters _vhm WHERE _vhm.id = ${alias}.id)`;
}

export function buildCteMatterVisibleSql(alias = 'm'): string {
  return `(NOT ${buildCteMatterHiddenSql(alias)})`;
}

export function buildCteEnquiryHiddenSql(alias = 'e'): string {
  return `EXISTS (SELECT 1 FROM _vis_hidden_enquiries _vhe WHERE _vhe.id = ${alias}.id)`;
}

export function buildCteEnquiryVisibleSql(alias = 'e'): string {
  return `(NOT ${buildCteEnquiryHiddenSql(alias)})`;
}

export function buildCteQuoteHiddenSql(alias = 'q'): string {
  return `EXISTS (SELECT 1 FROM _vis_hidden_quotes _vhq WHERE _vhq.id = ${alias}.id)`;
}

export function buildCteQuoteVisibleSql(alias = 'q'): string {
  return `(NOT ${buildCteQuoteHiddenSql(alias)})`;
}

export function buildCteDocumentHiddenSql(alias = 'd'): string {
  return `EXISTS (SELECT 1 FROM _vis_hidden_documents _vhd WHERE _vhd.id = ${alias}.id)`;
}

export function buildCteDocumentVisibleSql(alias = 'd'): string {
  return `(NOT ${buildCteDocumentHiddenSql(alias)})`;
}

export function buildCteKeyDateHiddenSql(alias = 'kd'): string {
  return `EXISTS (SELECT 1 FROM _vis_hidden_key_dates _vhkd WHERE _vhkd.id = ${alias}.id)`;
}

export function buildCteTaskHiddenSql(alias = 't'): string {
  return `EXISTS (SELECT 1 FROM _vis_hidden_tasks _vht WHERE _vht.id = ${alias}.id)`;
}

export function buildCteTaskVisibleSql(alias = 't'): string {
  return `(NOT ${buildCteTaskHiddenSql(alias)})`;
}

export function buildCteRegisterRecordHiddenSql(alias = 'r'): string {
  return `EXISTS (SELECT 1 FROM _vis_hidden_register_records _vhr WHERE _vhr.id = ${alias}.id)`;
}

export function buildCteRegisterRecordVisibleSql(alias = 'r'): string {
  return `(NOT ${buildCteRegisterRecordHiddenSql(alias)})`;
}

export interface CorrespondenceCategoryPermissionSqlExprs {
  readonly canViewQuotes?: SqlBooleanExpr;
  readonly canViewMoneyOnAccount?: SqlBooleanExpr;
  readonly canViewFinanceMatter?: SqlBooleanExpr;
}

/**
 * Shared SQL visibility predicate for `public.correspondence_entries` (`ADR 0048 §2.5`, `R1157`, `R1178`).
 * Enforces:
 * 1. Parent visibility across every linked parent (`matter_id`, `enquiry_id`, `quote_id`), including
 *    information barriers and staff-matter allow-lists.
 * 2. Direct `person` / `organisation` barrier checks on `linked_person_ids_json` and
 *    `linked_organisation_ids_json` so a later client barrier hides the entry.
 * 3. Category permission checks without adding any new user permission key (`R1157`):
 *    - `'quote' | 'quote_chase'` -> `quote:view`
 *    - `'money_on_account' | 'money_on_account_chase'` -> `money_on_account:view`
 *    - `'costs_update'` -> `finance:view_matter`
 *    - all other categories -> parent visibility only.
 * Any omitted category permission flag defaults to `'FALSE'` (fail-closed).
 */
export function buildCorrespondenceVisibleSql(
  alias = 'ce',
  viewerParamIndex = 2,
  hasRestrictedAccessExpr: SqlBooleanExpr = 'FALSE',
  categoryPerms: CorrespondenceCategoryPermissionSqlExprs = {},
): string {
  const canViewQuotesSql = toSqlBooleanExpr(categoryPerms.canViewQuotes ?? 'FALSE');
  const canViewMoaSql = toSqlBooleanExpr(categoryPerms.canViewMoneyOnAccount ?? 'FALSE');
  const canViewFinanceSql = toSqlBooleanExpr(categoryPerms.canViewFinanceMatter ?? 'FALSE');

  return `(
    (
      ${alias}.matter_id IS NULL
      OR EXISTS (
        SELECT 1
          FROM public.matters m_ce
         WHERE m_ce.tenant_id = ${alias}.tenant_id
           AND m_ce.id = ${alias}.matter_id
           AND NOT ${buildMatterHiddenFromViewerSql('m_ce', viewerParamIndex, hasRestrictedAccessExpr)}
      )
    )
    AND (
      ${alias}.enquiry_id IS NULL
      OR EXISTS (
        SELECT 1
          FROM public.enquiries e_ce
         WHERE e_ce.tenant_id = ${alias}.tenant_id
           AND e_ce.id = ${alias}.enquiry_id
           AND ${buildEnquiryVisibleSqlPredicate(viewerParamIndex, hasRestrictedAccessExpr, 'e_ce')}
      )
    )
    AND (
      ${alias}.quote_id IS NULL
      OR EXISTS (
        SELECT 1
          FROM public.quotes q_ce
         WHERE q_ce.tenant_id = ${alias}.tenant_id
           AND q_ce.id = ${alias}.quote_id
           AND ${buildQuoteVisibleSqlPredicate(viewerParamIndex, hasRestrictedAccessExpr, 'q_ce')}
      )
    )
    AND NOT EXISTS (
      SELECT 1
        FROM jsonb_array_elements_text(
          CASE
            WHEN jsonb_typeof(${alias}.linked_person_ids_json) = 'array'
              THEN ${alias}.linked_person_ids_json
            ELSE '[]'::jsonb
          END
        ) AS _ce_lp(id)
       WHERE COALESCE(_ce_lp.id, '') <> ''
         AND ${buildTargetBarrierHiddenSql('person', '_ce_lp.id', viewerParamIndex, `${alias}.tenant_id`)}
    )
    AND NOT EXISTS (
      SELECT 1
        FROM jsonb_array_elements_text(
          CASE
            WHEN jsonb_typeof(${alias}.linked_organisation_ids_json) = 'array'
              THEN ${alias}.linked_organisation_ids_json
            ELSE '[]'::jsonb
          END
        ) AS _ce_lo(id)
       WHERE COALESCE(_ce_lo.id, '') <> ''
         AND ${buildTargetBarrierHiddenSql('organisation', '_ce_lo.id', viewerParamIndex, `${alias}.tenant_id`)}
    )
    AND (
      (${alias}.category IN ('quote', 'quote_chase') AND ${canViewQuotesSql})
      OR (${alias}.category IN ('money_on_account', 'money_on_account_chase') AND ${canViewMoaSql})
      OR (${alias}.category = 'costs_update' AND ${canViewFinanceSql})
      OR (${alias}.category NOT IN ('quote', 'quote_chase', 'money_on_account', 'money_on_account_chase', 'costs_update'))
    )
  )`;
}

/**
 * Shared SQL visibility predicate for `public.correspondence_attachments` (`ADR 0048 §2.5`).
 * Enforces visibility of the owning entry plus per-document barrier visibility for `'document_ref'`
 * attachments so a barred document or its file name is never exposed.
 */
export function buildCorrespondenceAttachmentVisibleSql(
  alias = 'ca',
  entryAlias = 'ce',
  viewerParamIndex = 2,
  hasRestrictedAccessExpr: SqlBooleanExpr = 'FALSE',
  categoryPerms: CorrespondenceCategoryPermissionSqlExprs = {},
): string {
  return `(
    ${buildCorrespondenceVisibleSql(entryAlias, viewerParamIndex, hasRestrictedAccessExpr, categoryPerms)}
    AND (
      ${alias}.storage_mode <> 'document_ref'
      OR EXISTS (
        SELECT 1
          FROM public.documents d_ca
         WHERE d_ca.tenant_id = ${alias}.tenant_id
           AND d_ca.id = ${alias}.document_id
           AND ${buildDocumentVisibleSql('d_ca', viewerParamIndex, hasRestrictedAccessExpr)}
      )
    )
  )`;
}

/**
 * CTE-backed equivalent of `buildCorrespondenceVisibleSql` (`S2-09b`, `R1205`).
 * Reuses the materialised `_vis_hidden_*` and `_vis_denied_targets` CTEs emitted by
 * `buildVisibilityCteDefinitions({ scope: 'all', ... })`.
 */
export function buildCteCorrespondenceVisibleSql(
  alias = 'ce',
  categoryPerms: CorrespondenceCategoryPermissionSqlExprs = {},
): string {
  const canViewQuotesSql = toSqlBooleanExpr(categoryPerms.canViewQuotes ?? 'FALSE');
  const canViewMoaSql = toSqlBooleanExpr(categoryPerms.canViewMoneyOnAccount ?? 'FALSE');
  const canViewFinanceSql = toSqlBooleanExpr(categoryPerms.canViewFinanceMatter ?? 'FALSE');

  return `(
    (
      ${alias}.matter_id IS NULL
      OR EXISTS (
        SELECT 1
          FROM public.matters m_ce
         WHERE m_ce.tenant_id = ${alias}.tenant_id
           AND m_ce.id = ${alias}.matter_id
           AND ${buildCteMatterVisibleSql('m_ce')}
      )
    )
    AND (
      ${alias}.enquiry_id IS NULL
      OR EXISTS (
        SELECT 1
          FROM public.enquiries e_ce
         WHERE e_ce.tenant_id = ${alias}.tenant_id
           AND e_ce.id = ${alias}.enquiry_id
           AND ${buildCteEnquiryVisibleSql('e_ce')}
      )
    )
    AND (
      ${alias}.quote_id IS NULL
      OR EXISTS (
        SELECT 1
          FROM public.quotes q_ce
         WHERE q_ce.tenant_id = ${alias}.tenant_id
           AND q_ce.id = ${alias}.quote_id
           AND ${buildCteQuoteVisibleSql('q_ce')}
      )
    )
    AND NOT EXISTS (
      SELECT 1
        FROM jsonb_array_elements_text(
          CASE
            WHEN jsonb_typeof(${alias}.linked_person_ids_json) = 'array'
              THEN ${alias}.linked_person_ids_json
            ELSE '[]'::jsonb
          END
        ) AS _ce_lp(id)
       WHERE COALESCE(_ce_lp.id, '') <> ''
         AND ${buildCteTargetBarrierHiddenSql('person', '_ce_lp.id')}
    )
    AND NOT EXISTS (
      SELECT 1
        FROM jsonb_array_elements_text(
          CASE
            WHEN jsonb_typeof(${alias}.linked_organisation_ids_json) = 'array'
              THEN ${alias}.linked_organisation_ids_json
            ELSE '[]'::jsonb
          END
        ) AS _ce_lo(id)
       WHERE COALESCE(_ce_lo.id, '') <> ''
         AND ${buildCteTargetBarrierHiddenSql('organisation', '_ce_lo.id')}
    )
    AND (
      (${alias}.category IN ('quote', 'quote_chase') AND ${canViewQuotesSql})
      OR (${alias}.category IN ('money_on_account', 'money_on_account_chase') AND ${canViewMoaSql})
      OR (${alias}.category = 'costs_update' AND ${canViewFinanceSql})
      OR (${alias}.category NOT IN ('quote', 'quote_chase', 'money_on_account', 'money_on_account_chase', 'costs_update'))
    )
  )`;
}

/**
 * CTE-backed equivalent of `buildCorrespondenceAttachmentVisibleSql` (`S2-09b`, `R1205`).
 */
export function buildCteCorrespondenceAttachmentVisibleSql(
  alias = 'ca',
  entryAlias = 'ce',
  categoryPerms: CorrespondenceCategoryPermissionSqlExprs = {},
): string {
  return `(
    ${buildCteCorrespondenceVisibleSql(entryAlias, categoryPerms)}
    AND (
      ${alias}.storage_mode <> 'document_ref'
      OR EXISTS (
        SELECT 1
          FROM public.documents d_ca
         WHERE d_ca.tenant_id = ${alias}.tenant_id
           AND d_ca.id = ${alias}.document_id
           AND ${buildCteDocumentVisibleSql('d_ca')}
      )
    )
  )`;
}
