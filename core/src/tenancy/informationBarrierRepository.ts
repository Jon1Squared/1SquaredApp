/**
 * Tenant-Scoped Information Barriers Repository (`core/src/tenancy/informationBarrierRepository.ts`).
 *
 * Implements ADR 0044 (§§2–5, `S1-D12`, `R884`, `R885`, `R887`, `R889`, `R898`, Decisions 7–10, `#24`):
 * - Queries and mutates `public.information_barriers`, `public.information_barrier_targets`,
 *   and `public.information_barrier_principals` strictly inside per-tenant PostgreSQL transactions
 *   under `SET LOCAL ROLE`.
 * - Hydrates `ViewerBarrierContext` strictly scoped to the requested target IDs
 *   (`listBarrierContextForTargets`, never loading the whole tenant's barriers, `R889`).
 * - Maintains derived `public.matters.has_ethical_wall` inside barrier write transactions and
 *   leaves `public.matters.restricted_access_user_ids_json` untouched EXCEPT for the sole
 *   `R898` case (lifting the last active `'migrated_ethical_wall'` barrier on a non-staff matter).
 */

import type {
  FirmAuditEntryInput,
  InformationBarrierPrincipalEffect,
  InformationBarrierPrincipalRecord,
  InformationBarrierRecord,
  InformationBarrierSourceKind,
  InformationBarrierStatus,
  InformationBarrierTargetRecord,
  InformationBarrierTargetRef,
  InformationBarrierTargetType,
  TenantContext,
} from '../api/index';
import {
  createViewerBarrierContextInternal,
  evaluateBarriersListForViewer,
  evaluateMatterBarrierAccess,
  evaluateTargetBarrierAccess,
  extractEffectiveBarrierAllowedUserIds,
  toBarrierTargetKey,
  type ViewerBarrierContext,
  type ViewerTargetBarrierEvaluation,
} from '../domain/rbac/barriers';
import { TenantAuditRepository } from './auditRepository';
import { emitTenancyTelemetryEvent } from './telemetryBridge';
import type { TenantPostgresPoolManager } from './postgresPoolManager';
import {
  TenantScopedRepository,
  toIsoString,
  toNullableIsoString,
  type TenantSqlClient,
} from './tenantScopedRepository';
import {
  buildMatterExplicitAllowJsonSql,
  buildPersonHasStaffOrLeaverMarkerSqlPredicate,
} from './visibilitySql';

export const BARRIER_CONCURRENCY_CONFLICT_CODE =
  'BARRIER_CONCURRENCY_CONFLICT' as const;
export const BARRIER_ALREADY_LIFTED_CODE = 'BARRIER_ALREADY_LIFTED' as const;
export const BARRIER_NOT_FOUND_CODE = 'BARRIER_NOT_FOUND' as const;
export const BARRIER_TARGET_INVALID_CODE = 'BARRIER_TARGET_INVALID' as const;
export const BARRIER_PRINCIPAL_INVALID_CODE =
  'BARRIER_PRINCIPAL_INVALID' as const;
export const BARRIER_APPROVER_INVALID_CODE =
  'BARRIER_APPROVER_INVALID' as const;
export const BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE =
  'BARRIER_EMPLOYEE_TARGET_FORBIDDEN' as const;
export const BARRIER_EMPLOYEE_TARGET_FORBIDDEN_MESSAGE =
  "Firm employees (current or former) cannot be set as person barrier targets. Restrict the employee's staff matter instead." as const;

interface DbBarrierRow {
  tenant_id: string;
  id: string;
  name: string;
  reason: string;
  status: string;
  source_kind: string;
  source_matter_id: string | null;
  source_conflict_match_id: string | null;
  approved_by_person_id: string | null;
  approved_at: Date | string | null;
  created_by_person_id: string | null;
  created_at: Date | string;
  updated_by_person_id: string | null;
  updated_at: Date | string;
  lifted_by_person_id: string | null;
  lifted_at: Date | string | null;
  lift_reason: string | null;
  row_version: number;
}

interface DbBarrierTargetRow {
  tenant_id: string;
  barrier_id: string;
  target_type: string;
  target_id: string;
  added_by_person_id: string | null;
  added_at: Date | string;
}

interface DbBarrierPrincipalRow {
  tenant_id: string;
  barrier_id: string;
  person_id: string;
  effect: string;
  added_by_person_id: string | null;
  added_at: Date | string;
  note: string | null;
}

export interface BarrierTargetLookupInput {
  readonly matterIds?: readonly string[];
  readonly personIds?: readonly string[];
  readonly organisationIds?: readonly string[];
  readonly documentIds?: readonly string[];
}

export interface CreateInformationBarrierTxInput {
  readonly name: string;
  readonly reason: string;
  readonly sourceKind: InformationBarrierSourceKind;
  readonly sourceMatterId?: string | null;
  readonly sourceConflictMatchId?: string | null;
  readonly approvedByPersonId: string | null;
  readonly approvedAtIso?: string | null;
  readonly createdByPersonId: string;
  readonly targets: readonly InformationBarrierTargetRef[];
  readonly principals: ReadonlyArray<{
    readonly personId: string;
    readonly effect: InformationBarrierPrincipalEffect;
    readonly note?: string | null;
  }>;
  readonly auditEntries?: readonly FirmAuditEntryInput[];
}

export interface UpdateInformationBarrierTxInput {
  readonly barrierId: string;
  readonly expectedRowVersion: number;
  readonly name: string;
  readonly reason: string;
  readonly approvedByPersonId?: string | null;
  readonly approvedAtIso?: string | null;
  readonly updatedByPersonId: string;
  readonly targets: readonly InformationBarrierTargetRef[];
  readonly principals: ReadonlyArray<{
    readonly personId: string;
    readonly effect: InformationBarrierPrincipalEffect;
    readonly note?: string | null;
  }>;
  readonly auditEntries?: readonly FirmAuditEntryInput[];
}

export interface LiftInformationBarrierTxInput {
  readonly barrierId: string;
  readonly expectedRowVersion: number;
  readonly liftedByPersonId: string;
  readonly liftReason: string;
  readonly liftedAtIso?: string;
}

export interface LiftInformationBarrierTxResult {
  readonly barrier: InformationBarrierRecord;
  readonly affectedMatterIds: readonly string[];
  readonly affectedPersonIds: readonly string[];
  readonly affectedOrganisationIds: readonly string[];
  readonly clearedLegacyAllowListMatters: ReadonlyArray<{
    readonly matterId: string;
    readonly previousRestrictedAccessUserIds: readonly string[];
  }>;
}

function makeCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(`${code}: ${message}`) as Error & { code: string };
  err.code = code;
  return err;
}

function normalizeDistinctIds(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function deduplicateTargets(
  targets: readonly InformationBarrierTargetRef[],
): InformationBarrierTargetRef[] {
  const seen = new Set<string>();
  const out: InformationBarrierTargetRef[] = [];
  for (const t of targets) {
    const cleanId = typeof t.targetId === 'string' ? t.targetId.trim() : '';
    if (!cleanId) continue;
    const key = toBarrierTargetKey(t.targetType, cleanId);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ targetType: t.targetType, targetId: cleanId });
  }
  return out;
}

function deduplicatePrincipals(
  principals: ReadonlyArray<{
    readonly personId: string;
    readonly effect: InformationBarrierPrincipalEffect;
    readonly note?: string | null;
  }>,
): Array<{
  readonly personId: string;
  readonly effect: InformationBarrierPrincipalEffect;
  readonly note: string | null;
}> {
  const seen = new Set<string>();
  const out: Array<{
    readonly personId: string;
    readonly effect: InformationBarrierPrincipalEffect;
    readonly note: string | null;
  }> = [];
  for (const p of principals) {
    const cleanId = typeof p.personId === 'string' ? p.personId.trim() : '';
    if (!cleanId) continue;
    const key = `${cleanId}:${p.effect}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      personId: cleanId,
      effect: p.effect,
      note: p.note?.trim() ? p.note.trim() : null,
    });
  }
  return out;
}

function mapBarrierRow(
  row: DbBarrierRow,
  targets: readonly InformationBarrierTargetRecord[],
  principals: readonly InformationBarrierPrincipalRecord[],
): InformationBarrierRecord {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    name: row.name,
    reason: row.reason,
    status: row.status as InformationBarrierStatus,
    sourceKind: row.source_kind as InformationBarrierSourceKind,
    sourceMatterId: row.source_matter_id,
    sourceConflictMatchId: row.source_conflict_match_id,
    approvedByPersonId: row.approved_by_person_id,
    approvedAt: toNullableIsoString(row.approved_at),
    createdByPersonId: row.created_by_person_id,
    createdAt: toIsoString(row.created_at),
    updatedByPersonId: row.updated_by_person_id,
    updatedAt: toIsoString(row.updated_at),
    liftedByPersonId: row.lifted_by_person_id,
    liftedAt: toNullableIsoString(row.lifted_at),
    liftReason: row.lift_reason,
    rowVersion: Number(row.row_version),
    targets,
    principals,
  };
}

export class TenantInformationBarrierRepository extends TenantScopedRepository {
  private readonly auditRepo: TenantAuditRepository;

  public constructor(
    options: {
      poolManager?: TenantPostgresPoolManager;
      auditRepo?: TenantAuditRepository;
    } = {},
  ) {
    super({ poolManager: options.poolManager });
    this.auditRepo =
      options.auditRepo ??
      new TenantAuditRepository({ poolManager: this.explicitPoolManager });
  }

  public async allocateNextBarrierIdInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
  ): Promise<string> {
    const maxRes = await tx.query<{ max_num: string | number }>(
      `SELECT GREATEST(
         COALESCE(
           (SELECT MAX(CASE WHEN id ~ '^BAR-[0-9]+$' THEN SUBSTRING(id FROM 5)::bigint ELSE 0 END)
            FROM public.information_barriers
            WHERE tenant_id = $1),
           0
         ),
         COALESCE(
           (SELECT last_value FROM public.tenant_record_sequences WHERE tenant_id = $1 AND counter_key = 'BAR'),
           0
         )
       ) AS max_num`,
      [ctx.tenantId],
    );
    let currentHigh = Number(maxRes.rows[0]?.max_num ?? 0);
    let seqVal = 0;
    do {
      const nextRes = await tx.query<{ val: string | number }>(
        "SELECT nextval('public.tenant_information_barrier_id_seq')::bigint AS val",
      );
      seqVal = Number(nextRes.rows[0]?.val ?? 1);
    } while (seqVal <= currentHigh);
    currentHigh = seqVal;

    await tx.query(
      `INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
       VALUES ($1, 'BAR', $2::bigint)
       ON CONFLICT (tenant_id, counter_key) DO UPDATE SET
         last_value = GREATEST(public.tenant_record_sequences.last_value, EXCLUDED.last_value)`,
      [ctx.tenantId, currentHigh],
    );

    return `BAR-${String(currentHigh).padStart(6, '0')}`;
  }

  /**
   * Hydrates a strict `ViewerBarrierContext` scoped ONLY to the provided target IDs (`R889`).
   * Never loads the whole tenant's barriers.
   */
  public async listMatterClientIdsForBarrierTargets(
    ctx: TenantContext,
    matterIds: readonly string[],
  ): Promise<string[]> {
    const cleanIds = normalizeDistinctIds(matterIds);
    if (cleanIds.length === 0) return [];
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.loadMatterClientIdsInTx(tx, ctx, cleanIds),
    );
  }

  private async loadMatterClientIdsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterIds: readonly string[],
  ): Promise<string[]> {
    if (matterIds.length === 0) return [];
    const matterClientRes = await tx.query<{
      tenant_id: string;
      client_id: string | null;
      additional_client_ids_json: unknown;
    }>(
      `SELECT tenant_id, client_id, additional_client_ids_json
         FROM public.matters
        WHERE tenant_id = $1
          AND id = ANY($2::text[])`,
      [ctx.tenantId, matterIds],
    );
    const out = new Set<string>();
    for (const mcRow of matterClientRes.rows) {
      this.assertRowTenant(ctx, mcRow.tenant_id, 'Matter');
      const cleanClientId = mcRow.client_id?.trim() ?? '';
      if (cleanClientId) out.add(cleanClientId);
      if (Array.isArray(mcRow.additional_client_ids_json)) {
        for (const rawAddId of mcRow.additional_client_ids_json) {
          const cleanAddId =
            typeof rawAddId === 'string' ? rawAddId.trim() : '';
          if (cleanAddId) out.add(cleanAddId);
        }
      }
    }
    return Array.from(out);
  }

  public async listBarrierContextForTargets(
    ctx: TenantContext,
    viewerId: string,
    targets: BarrierTargetLookupInput,
  ): Promise<ViewerBarrierContext> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.listBarrierContextForTargetsInTx(tx, ctx, viewerId, targets),
    );
  }

  public async listBarrierContextForTargetsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    viewerId: string,
    targets: BarrierTargetLookupInput,
  ): Promise<ViewerBarrierContext> {
    const cleanViewerId = viewerId.trim();
    const matterIds = normalizeDistinctIds(targets.matterIds);
    const expandedPersonIds = new Set<string>(
      normalizeDistinctIds(targets.personIds),
    );
    const expandedOrganisationIds = new Set<string>(
      normalizeDistinctIds(targets.organisationIds),
    );
    const documentIds = normalizeDistinctIds(targets.documentIds);

    for (const cleanClientId of await this.loadMatterClientIdsInTx(
      tx,
      ctx,
      matterIds,
    )) {
      expandedPersonIds.add(cleanClientId);
      expandedOrganisationIds.add(cleanClientId);
    }

    const personIds = Array.from(expandedPersonIds);
    const organisationIds = Array.from(expandedOrganisationIds);

    const coveredTargetKeys = new Set<string>();
    for (const id of matterIds) {
      coveredTargetKeys.add(toBarrierTargetKey('matter', id));
    }
    for (const id of personIds) {
      coveredTargetKeys.add(toBarrierTargetKey('person', id));
    }
    for (const id of organisationIds) {
      coveredTargetKeys.add(toBarrierTargetKey('organisation', id));
    }
    for (const id of documentIds) {
      coveredTargetKeys.add(toBarrierTargetKey('document', id));
    }

    if (coveredTargetKeys.size === 0) {
      return createViewerBarrierContextInternal({
        tenantId: ctx.tenantId,
        viewerId: cleanViewerId,
        coveredTargetKeys,
        evaluations: [],
      });
    }

    const res = await tx.query<{
      tenant_id: string;
      barrier_id: string;
      source_kind: string;
      target_type: string;
      target_id: string;
      viewer_denied: boolean;
      viewer_allowed: boolean;
    }>(
      `SELECT ibt.tenant_id,
              ib.id AS barrier_id,
              ib.source_kind,
              ibt.target_type,
              ibt.target_id,
              COALESCE(BOOL_OR(ibp.effect = 'deny'), FALSE) AS viewer_denied,
              COALESCE(BOOL_OR(ibp.effect = 'allow'), FALSE) AS viewer_allowed
         FROM public.information_barrier_targets ibt
         JOIN public.information_barriers ib
           ON ib.tenant_id = ibt.tenant_id
          AND ib.id = ibt.barrier_id
         LEFT JOIN public.information_barrier_principals ibp
           ON ibp.tenant_id = ib.tenant_id
          AND ibp.barrier_id = ib.id
          AND ibp.person_id = $2::text
        WHERE ibt.tenant_id = $1
          AND ib.status = 'active'
          AND (
            (ibt.target_type = 'matter' AND ibt.target_id = ANY($3::text[]))
            OR (ibt.target_type = 'person' AND ibt.target_id = ANY($4::text[]))
            OR (ibt.target_type = 'organisation' AND ibt.target_id = ANY($5::text[]))
            OR (ibt.target_type = 'document' AND ibt.target_id = ANY($6::text[]))
          )
        GROUP BY ibt.tenant_id, ib.id, ib.source_kind, ibt.target_type, ibt.target_id
        ORDER BY ib.id ASC`,
      [
        ctx.tenantId,
        cleanViewerId,
        matterIds,
        personIds,
        organisationIds,
        documentIds,
      ],
    );

    const grouped = new Map<
      string,
      {
        targetType: InformationBarrierTargetType;
        targetId: string;
        barrierResults: Map<
          string,
          {
            barrierId: string;
            sourceKind: InformationBarrierSourceKind;
            denied: boolean;
            allowed: boolean;
          }
        >;
      }
    >();

    const recordBarrierEvalRow = (
      targetType: InformationBarrierTargetType,
      targetId: string,
      row: {
        barrier_id: string;
        source_kind: string;
        viewer_denied: boolean;
        viewer_allowed: boolean;
      },
    ) => {
      const key = toBarrierTargetKey(targetType, targetId);
      let acc = grouped.get(key);
      if (!acc) {
        acc = {
          targetType,
          targetId,
          barrierResults: new Map(),
        };
        grouped.set(key, acc);
      }
      const prev = acc.barrierResults.get(row.barrier_id);
      if (!prev) {
        acc.barrierResults.set(row.barrier_id, {
          barrierId: row.barrier_id,
          sourceKind: row.source_kind as InformationBarrierSourceKind,
          denied: Boolean(row.viewer_denied),
          allowed: Boolean(row.viewer_allowed),
        });
      } else {
        acc.barrierResults.set(row.barrier_id, {
          barrierId: row.barrier_id,
          sourceKind: prev.sourceKind,
          denied: prev.denied || Boolean(row.viewer_denied),
          allowed: prev.allowed && Boolean(row.viewer_allowed),
        });
      }
    };

    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'InformationBarrier');
      recordBarrierEvalRow(
        row.target_type as InformationBarrierTargetType,
        row.target_id,
        row,
      );
    }

    if (matterIds.length > 0) {
      const cascadeRes = await tx.query<{
        tenant_id: string;
        barrier_id: string;
        source_kind: string;
        matter_id: string;
        viewer_denied: boolean;
        viewer_allowed: boolean;
      }>(
        `SELECT m.tenant_id,
                ib.id AS barrier_id,
                ib.source_kind,
                m.id AS matter_id,
                COALESCE(BOOL_OR(ibp.effect = 'deny'), FALSE) AS viewer_denied,
                COALESCE(BOOL_OR(ibp.effect = 'allow'), FALSE) AS viewer_allowed
           FROM public.matters m
           JOIN public.information_barrier_targets ibt
             ON ibt.tenant_id = m.tenant_id
            AND (
              (
                ibt.target_type = CASE WHEN m.client_type = 'organisation' THEN 'organisation' ELSE 'person' END
                AND ibt.target_id = m.client_id
              )
              OR (
                ibt.target_type IN ('person', 'organisation')
                AND jsonb_typeof(m.additional_client_ids_json) = 'array'
                AND m.additional_client_ids_json ? ibt.target_id
              )
            )
           JOIN public.information_barriers ib
             ON ib.tenant_id = ibt.tenant_id
            AND ib.id = ibt.barrier_id
           LEFT JOIN public.information_barrier_principals ibp
             ON ibp.tenant_id = ib.tenant_id
            AND ibp.barrier_id = ib.id
            AND ibp.person_id = $2::text
          WHERE m.tenant_id = $1
            AND m.id = ANY($3::text[])
            AND ib.status = 'active'
          GROUP BY m.tenant_id, ib.id, ib.source_kind, m.id
          ORDER BY ib.id ASC`,
        [ctx.tenantId, cleanViewerId, matterIds],
      );
      for (const row of cascadeRes.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'Matter');
        recordBarrierEvalRow('matter', row.matter_id, row);
      }
    }

    const evaluations: ViewerTargetBarrierEvaluation[] = [];
    for (const acc of grouped.values()) {
      let explicitlyDenied = false;
      const blockingBarrierIds: string[] = [];
      const sourceKinds = new Set<InformationBarrierSourceKind>();
      const sortedEntries = Array.from(acc.barrierResults.values()).sort((a, b) =>
        a.barrierId.localeCompare(b.barrierId),
      );
      for (const entry of sortedEntries) {
        sourceKinds.add(entry.sourceKind);
        if (entry.denied) {
          explicitlyDenied = true;
          blockingBarrierIds.push(entry.barrierId);
        } else if (!cleanViewerId || !entry.allowed) {
          blockingBarrierIds.push(entry.barrierId);
        }
      }
      evaluations.push({
        targetType: acc.targetType,
        targetId: acc.targetId,
        hasActiveBarrier: true,
        allowed: !explicitlyDenied && blockingBarrierIds.length === 0,
        explicitlyDenied,
        blockingBarrierIds: Object.freeze(blockingBarrierIds),
        sourceKinds: Object.freeze(Array.from(sourceKinds)),
      });
    }

    if (matterIds.length > 0) {
      const mismatchRes = await tx.query<{ tenant_id: string; id: string }>(
        `SELECT m.tenant_id, m.id
           FROM public.matters m
          WHERE m.tenant_id = $1
            AND m.id = ANY($2::text[])
            AND m.has_ethical_wall = TRUE
            AND NOT EXISTS (
              SELECT 1
                FROM public.information_barrier_targets ibt
                JOIN public.information_barriers ib
                  ON ib.tenant_id = ibt.tenant_id
                 AND ib.id = ibt.barrier_id
               WHERE ibt.tenant_id = m.tenant_id
                 AND ibt.target_type = 'matter'
                 AND ibt.target_id = m.id
                 AND ib.status = 'active'
            )`,
        [ctx.tenantId, matterIds],
      );
      for (const mRow of mismatchRes.rows) {
        this.assertRowTenant(ctx, mRow.tenant_id, 'Matter');
        try {
          emitTenancyTelemetryEvent({
            eventName: 'barrier.integrity_mismatch',
            severity: 'error',
            tenantId: ctx.tenantId,
            correlationId: ctx.correlationId,
            properties: {
              matterId: mRow.id,
            },
          });
        } catch {
          // R913: telemetry errors must never fail barrier-checked reads.
        }
      }
    }

    return createViewerBarrierContextInternal({
      tenantId: ctx.tenantId,
      viewerId: cleanViewerId,
      coveredTargetKeys,
      evaluations,
    });
  }

  public async listActiveBarriersForMatterIds(
    ctx: TenantContext,
    matterIds: readonly string[],
  ): Promise<Map<string, InformationBarrierRecord[]>> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.listActiveBarriersForMatterIdsInTx(tx, ctx, matterIds),
    );
  }

  public async listActiveBarriersForMatterIdsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterIds: readonly string[],
  ): Promise<Map<string, InformationBarrierRecord[]>> {
    const cleanIds = normalizeDistinctIds(matterIds);
    const out = new Map<string, InformationBarrierRecord[]>();
    if (cleanIds.length === 0) return out;
    const cleanSet = new Set(cleanIds);

    const directRes = await tx.query<DbBarrierRow>(
      `SELECT DISTINCT ib.*
         FROM public.information_barriers ib
         JOIN public.information_barrier_targets ibt
           ON ibt.tenant_id = ib.tenant_id
          AND ibt.barrier_id = ib.id
        WHERE ib.tenant_id = $1
          AND ib.status = 'active'
          AND ibt.target_type = 'matter'
          AND ibt.target_id = ANY($2::text[])
        ORDER BY ib.created_at ASC, ib.id ASC`,
      [ctx.tenantId, cleanIds],
    );
    const cascadeLinksRes = await tx.query<{
      tenant_id: string;
      matter_id: string;
      barrier_id: string;
    }>(
      `SELECT DISTINCT m.tenant_id, m.id AS matter_id, ib.id AS barrier_id
         FROM public.matters m
         JOIN public.information_barrier_targets ibt
           ON ibt.tenant_id = m.tenant_id
          AND (
            (
              ibt.target_type = CASE WHEN m.client_type = 'organisation' THEN 'organisation' ELSE 'person' END
              AND ibt.target_id = m.client_id
            )
            OR (
              ibt.target_type IN ('person', 'organisation')
              AND jsonb_typeof(m.additional_client_ids_json) = 'array'
              AND m.additional_client_ids_json ? ibt.target_id
            )
          )
         JOIN public.information_barriers ib
           ON ib.tenant_id = ibt.tenant_id
          AND ib.id = ibt.barrier_id
        WHERE m.tenant_id = $1
          AND m.id = ANY($2::text[])
          AND ib.status = 'active'`,
      [ctx.tenantId, cleanIds],
    );

    const cascadedBarrierIds = Array.from(
      new Set(
        cascadeLinksRes.rows.map((r) => {
          this.assertRowTenant(ctx, r.tenant_id, 'Matter');
          return r.barrier_id;
        }),
      ),
    );
    const directIdSet = new Set(directRes.rows.map((r) => r.id));
    const missingCascadeBarrierIds = cascadedBarrierIds.filter(
      (id) => !directIdSet.has(id),
    );
    const extraBarrierRows =
      missingCascadeBarrierIds.length > 0
        ? (
            await tx.query<DbBarrierRow>(
              `SELECT *
                 FROM public.information_barriers
                WHERE tenant_id = $1
                  AND status = 'active'
                  AND id = ANY($2::text[])
                ORDER BY created_at ASC, id ASC`,
              [ctx.tenantId, missingCascadeBarrierIds],
            )
          ).rows
        : [];

    const barriers = await this.hydrateBarrierChildrenInTx(tx, ctx, [
      ...directRes.rows,
      ...extraBarrierRows,
    ]);
    const barrierById = new Map(barriers.map((b) => [b.id, b]));
    const pushForMatter = (matterId: string, barrier: InformationBarrierRecord) => {
      if (!cleanSet.has(matterId)) return;
      const list = out.get(matterId) ?? [];
      if (!list.some((existing) => existing.id === barrier.id)) {
        list.push(barrier);
        out.set(matterId, list);
      }
    };

    for (const barrier of barriers) {
      for (const target of barrier.targets) {
        if (target.targetType === 'matter' && cleanSet.has(target.targetId)) {
          pushForMatter(target.targetId, barrier);
        }
      }
    }
    for (const link of cascadeLinksRes.rows) {
      const barrier = barrierById.get(link.barrier_id);
      if (barrier) {
        pushForMatter(link.matter_id, barrier);
      }
    }
    return out;
  }

  public async listActiveBarriersForTargets(
    ctx: TenantContext,
    targets: BarrierTargetLookupInput,
  ): Promise<InformationBarrierRecord[]> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.listActiveBarriersForTargetsInTx(tx, ctx, targets),
    );
  }

  public async listActiveBarriersForTargetsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    targets: BarrierTargetLookupInput,
  ): Promise<InformationBarrierRecord[]> {
    const matterIds = normalizeDistinctIds(targets.matterIds);
    const personIds = normalizeDistinctIds(targets.personIds);
    const organisationIds = normalizeDistinctIds(targets.organisationIds);
    const documentIds = normalizeDistinctIds(targets.documentIds);
    if (
      matterIds.length === 0 &&
      personIds.length === 0 &&
      organisationIds.length === 0 &&
      documentIds.length === 0
    ) {
      return [];
    }

    const res = await tx.query<DbBarrierRow>(
      `SELECT DISTINCT ib.*
         FROM public.information_barriers ib
         JOIN public.information_barrier_targets ibt
           ON ibt.tenant_id = ib.tenant_id
          AND ibt.barrier_id = ib.id
        WHERE ib.tenant_id = $1
          AND ib.status = 'active'
          AND (
            (ibt.target_type = 'matter' AND ibt.target_id = ANY($2::text[]))
            OR (ibt.target_type = 'person' AND ibt.target_id = ANY($3::text[]))
            OR (ibt.target_type = 'organisation' AND ibt.target_id = ANY($4::text[]))
            OR (ibt.target_type = 'document' AND ibt.target_id = ANY($5::text[]))
          )
        ORDER BY ib.created_at ASC, ib.id ASC`,
      [ctx.tenantId, matterIds, personIds, organisationIds, documentIds],
    );

    const byId = new Map<string, InformationBarrierRecord>();
    for (const b of await this.hydrateBarrierChildrenInTx(tx, ctx, res.rows)) {
      byId.set(b.id, b);
    }
    if (matterIds.length > 0) {
      const matterCascades = await this.listActiveBarriersForMatterIdsInTx(
        tx,
        ctx,
        matterIds,
      );
      for (const list of matterCascades.values()) {
        for (const b of list) {
          if (!byId.has(b.id)) {
            byId.set(b.id, b);
          }
        }
      }
    }
    return Array.from(byId.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  public async resolveCascadedMatterIdsForClientsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    targets: readonly InformationBarrierTargetRef[],
  ): Promise<string[]> {
    const personIds = normalizeDistinctIds(
      targets.filter((t) => t.targetType === 'person').map((t) => t.targetId),
    );
    const orgIds = normalizeDistinctIds(
      targets
        .filter((t) => t.targetType === 'organisation')
        .map((t) => t.targetId),
    );
    const allClientIds = normalizeDistinctIds([...personIds, ...orgIds]);
    if (allClientIds.length === 0) return [];

    const res = await tx.query<{ tenant_id: string; id: string }>(
      `SELECT m.tenant_id, m.id
         FROM public.matters m
        WHERE m.tenant_id = $1
          AND m.client_id <> 'O-KEYDATE-STUB'
          AND (
            (m.client_type = 'organisation' AND m.client_id = ANY($3::text[]))
            OR (m.client_type <> 'organisation' AND m.client_id = ANY($2::text[]))
            OR (
              jsonb_typeof(m.additional_client_ids_json) = 'array'
              AND m.additional_client_ids_json ?| $4::text[]
            )
          )
        ORDER BY m.id ASC`,
      [ctx.tenantId, personIds, orgIds, allClientIds],
    );
    return normalizeDistinctIds(
      res.rows.map((r) => {
        this.assertRowTenant(ctx, r.tenant_id, 'Matter');
        return r.id;
      }),
    );
  }

  public async resolveCascadedEnquiryIdsForClientsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    targets: readonly InformationBarrierTargetRef[],
    additionalMatterIds: readonly string[] = [],
  ): Promise<string[]> {
    const personIds = normalizeDistinctIds(
      targets.filter((t) => t.targetType === 'person').map((t) => t.targetId),
    );
    const orgIds = normalizeDistinctIds(
      targets
        .filter((t) => t.targetType === 'organisation')
        .map((t) => t.targetId),
    );
    const matterIds = normalizeDistinctIds([
      ...targets.filter((t) => t.targetType === 'matter').map((t) => t.targetId),
      ...additionalMatterIds,
    ]);
    if (
      personIds.length === 0 &&
      orgIds.length === 0 &&
      matterIds.length === 0
    ) {
      return [];
    }

    const res = await tx.query<{ tenant_id: string; id: string }>(
      `SELECT DISTINCT e.tenant_id, e.id
         FROM public.enquiries e
         LEFT JOIN public.matters m
           ON m.tenant_id = e.tenant_id
          AND m.source_enquiry_id = e.id
        WHERE e.tenant_id = $1
          AND (
            (COALESCE(e.linked_person_id, '') <> '' AND e.linked_person_id = ANY($2::text[]))
            OR (COALESCE(e.linked_organisation_id, '') <> '' AND e.linked_organisation_id = ANY($3::text[]))
            OR (COALESCE(e.converted_matter_id, '') <> '' AND e.converted_matter_id = ANY($4::text[]))
            OR (m.id IS NOT NULL AND m.id = ANY($4::text[]))
          )
        ORDER BY e.id ASC`,
      [ctx.tenantId, personIds, orgIds, matterIds],
    );
    return normalizeDistinctIds(
      res.rows.map((r) => {
        this.assertRowTenant(ctx, r.tenant_id, 'Enquiry');
        return r.id;
      }),
    );
  }

  public async resolveCascadedMatterIdsForTargets(
    ctx: TenantContext,
    targets: readonly InformationBarrierTargetRef[],
  ): Promise<{
    readonly directMatterIds: readonly string[];
    readonly cascadedMatterIds: readonly string[];
    readonly allAffectedMatterIds: readonly string[];
    readonly affectedEnquiryIds: readonly string[];
  }> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const directMatterIds = normalizeDistinctIds(
        targets
          .filter((t) => t.targetType === 'matter')
          .map((t) => t.targetId),
      );
      const cascadedMatterIds =
        await this.resolveCascadedMatterIdsForClientsInTx(tx, ctx, targets);
      const allAffectedMatterIds = normalizeDistinctIds([
        ...directMatterIds,
        ...cascadedMatterIds,
      ]);
      const affectedEnquiryIds =
        await this.resolveCascadedEnquiryIdsForClientsInTx(
          tx,
          ctx,
          targets,
          allAffectedMatterIds,
        );
      return {
        directMatterIds,
        cascadedMatterIds,
        allAffectedMatterIds,
        affectedEnquiryIds,
      };
    });
  }

  public async previewClientCascadeImpactInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly targetType: 'person' | 'organisation';
      readonly targetIds: readonly string[];
    },
  ): Promise<{
    readonly matterCount: number;
    readonly enquiryCount: number;
    readonly quoteCount: number;
    readonly matterTeamRows: ReadonlyArray<{
      readonly matterId: string;
      readonly isStaffMatter: boolean;
      readonly restrictedAccessUserIds: readonly string[];
      readonly responsiblePartnerId: string | null;
      readonly supervisingPartnerId: string | null;
      readonly leadFeeEarnerId: string | null;
      readonly teamMemberIds: readonly string[];
      readonly isOpen: boolean;
    }>;
  }> {
    const cleanIds = normalizeDistinctIds(params.targetIds);
    if (cleanIds.length === 0) {
      return {
        matterCount: 0,
        enquiryCount: 0,
        quoteCount: 0,
        matterTeamRows: [],
      };
    }

    const refs: InformationBarrierTargetRef[] = cleanIds.map((targetId) => ({
      targetType: params.targetType,
      targetId,
    }));
    const affectedMatterIds = await this.resolveCascadedMatterIdsForClientsInTx(
      tx,
      ctx,
      refs,
    );
    const personIds = params.targetType === 'person' ? cleanIds : [];
    const orgIds = params.targetType === 'organisation' ? cleanIds : [];

    const matterRowsRes =
      affectedMatterIds.length > 0
        ? await tx.query<{
            tenant_id: string;
            id: string;
            is_staff_matter: boolean;
            restricted_access_user_ids_json: unknown;
            responsible_partner_id: string | null;
            supervisor_id: string | null;
            responsible_fee_earner_id: string | null;
            opening_record_json: Record<string, unknown> | null;
            status_id: string;
            closed_on: string | null;
          }>(
            `SELECT m.tenant_id,
                    m.id,
                    m.is_staff_matter,
                    ${buildMatterExplicitAllowJsonSql('m')} AS restricted_access_user_ids_json,
                    m.responsible_partner_id,
                    m.supervisor_id,
                    m.responsible_fee_earner_id,
                    m.opening_record_json,
                    m.status_id,
                    m.closed_on
               FROM public.matters m
              WHERE m.tenant_id = $1
                AND m.id = ANY($2::text[])`,
            [ctx.tenantId, affectedMatterIds],
          )
        : { rows: [] };

    const matterTeamRows = matterRowsRes.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'Matter');
      const allowArr = Array.isArray(row.restricted_access_user_ids_json)
        ? (row.restricted_access_user_ids_json as unknown[]).filter(
            (x): x is string => typeof x === 'string',
          )
        : [];
      const openingTeam = Array.isArray(row.opening_record_json?.teamMemberIds)
        ? (row.opening_record_json!.teamMemberIds as unknown[]).filter(
            (x): x is string => typeof x === 'string',
          )
        : [];
      const lowerStatus = (row.status_id || '').trim().toLowerCase();
      const isClosedOrArchived =
        lowerStatus === 'closed' ||
        lowerStatus === 'archived' ||
        lowerStatus.endsWith('.closed') ||
        lowerStatus.endsWith('.archived') ||
        Boolean(row.closed_on);
      return {
        matterId: row.id,
        isStaffMatter: Boolean(row.is_staff_matter),
        restrictedAccessUserIds: allowArr,
        responsiblePartnerId: row.responsible_partner_id,
        supervisingPartnerId: row.supervisor_id,
        leadFeeEarnerId: row.responsible_fee_earner_id,
        teamMemberIds: openingTeam,
        isOpen: !isClosedOrArchived,
      };
    });

    const enqIds = await this.resolveCascadedEnquiryIdsForClientsInTx(
      tx,
      ctx,
      refs,
      affectedMatterIds,
    );

    const quoteRes = await tx.query<{ tenant_id: string; cnt: number }>(
      `SELECT $1::text AS tenant_id,
              COUNT(DISTINCT q.id)::int AS cnt
         FROM public.quotes q
        WHERE q.tenant_id = $1
          AND (
            (COALESCE(q.client_person_id, '') <> '' AND q.client_person_id = ANY($2::text[]))
            OR (COALESCE(q.client_organisation_id, '') <> '' AND q.client_organisation_id = ANY($3::text[]))
            OR (COALESCE(q.converted_matter_id, '') <> '' AND q.converted_matter_id = ANY($4::text[]))
            OR (COALESCE(q.source_enquiry_id, '') <> '' AND q.source_enquiry_id = ANY($5::text[]))
          )`,
      [ctx.tenantId, personIds, orgIds, affectedMatterIds, enqIds],
    );

    return {
      matterCount: matterTeamRows.length,
      enquiryCount: enqIds.length,
      quoteCount: Number(quoteRes.rows[0]?.cnt ?? 0),
      matterTeamRows,
    };
  }

  public async listDeniedBarrierIdsForViewer(
    ctx: TenantContext,
    viewerId: string,
    barrierIds: readonly string[],
  ): Promise<Set<string>> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.listDeniedBarrierIdsForViewerInTx(tx, ctx, viewerId, barrierIds),
    );
  }

  public async listDeniedBarrierIdsForViewerInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    viewerId: string,
    barrierIds: readonly string[],
  ): Promise<Set<string>> {
    const cleanViewerId = viewerId.trim();
    const cleanBarrierIds = normalizeDistinctIds(barrierIds);
    const denied = new Set<string>();
    if (!cleanViewerId || cleanBarrierIds.length === 0) return denied;
    const res = await tx.query<{ tenant_id: string; barrier_id: string }>(
      `SELECT DISTINCT ibp.tenant_id, ibp.barrier_id
         FROM public.information_barrier_principals ibp
        WHERE ibp.tenant_id = $1
          AND ibp.person_id = $2::text
          AND ibp.effect = 'deny'
          AND ibp.barrier_id = ANY($3::text[])`,
      [ctx.tenantId, cleanViewerId, cleanBarrierIds],
    );
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'InformationBarrierPrincipal');
      denied.add(row.barrier_id);
    }
    return denied;
  }

  public async countActiveBarriers(ctx: TenantContext): Promise<number> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.countActiveBarriersInTx(tx, ctx),
    );
  }

  public async countActiveBarriersInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
  ): Promise<number> {
    const res = await tx.query<{ cnt: number | string }>(
      `SELECT COUNT(*)::int AS cnt
         FROM public.information_barriers
        WHERE tenant_id = $1
          AND status = 'active'`,
      [ctx.tenantId],
    );
    return Number(res.rows[0]?.cnt ?? 0);
  }

  private async hydrateBarrierChildrenInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    rows: readonly DbBarrierRow[],
  ): Promise<InformationBarrierRecord[]> {
    if (rows.length === 0) return [];
    const barrierIds = rows.map((r) => {
      this.assertRowTenant(ctx, r.tenant_id, 'InformationBarrier');
      return r.id;
    });

    const targetsRes = await tx.query<DbBarrierTargetRow>(
      `SELECT tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at
         FROM public.information_barrier_targets
        WHERE tenant_id = $1
          AND barrier_id = ANY($2::text[])
        ORDER BY added_at ASC, target_type ASC, target_id ASC`,
      [ctx.tenantId, barrierIds],
    );
    const principalsRes = await tx.query<DbBarrierPrincipalRow>(
      `SELECT tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at, note
         FROM public.information_barrier_principals
        WHERE tenant_id = $1
          AND barrier_id = ANY($2::text[])
        ORDER BY effect DESC, person_id ASC`,
      [ctx.tenantId, barrierIds],
    );

    const targetsByBarrier = new Map<string, InformationBarrierTargetRecord[]>();
    for (const t of targetsRes.rows) {
      this.assertRowTenant(ctx, t.tenant_id, 'InformationBarrierTarget');
      const list = targetsByBarrier.get(t.barrier_id) ?? [];
      list.push({
        tenantId: t.tenant_id,
        barrierId: t.barrier_id,
        targetType: t.target_type as InformationBarrierTargetType,
        targetId: t.target_id,
        addedByPersonId: t.added_by_person_id,
        addedAt: toIsoString(t.added_at),
      });
      targetsByBarrier.set(t.barrier_id, list);
    }

    const principalsByBarrier = new Map<
      string,
      InformationBarrierPrincipalRecord[]
    >();
    for (const p of principalsRes.rows) {
      this.assertRowTenant(ctx, p.tenant_id, 'InformationBarrierPrincipal');
      const list = principalsByBarrier.get(p.barrier_id) ?? [];
      list.push({
        tenantId: p.tenant_id,
        barrierId: p.barrier_id,
        personId: p.person_id,
        effect: p.effect as InformationBarrierPrincipalEffect,
        addedByPersonId: p.added_by_person_id,
        addedAt: toIsoString(p.added_at),
        note: p.note,
      });
      principalsByBarrier.set(p.barrier_id, list);
    }

    return rows.map((row) =>
      mapBarrierRow(
        row,
        targetsByBarrier.get(row.id) ?? [],
        principalsByBarrier.get(row.id) ?? [],
      ),
    );
  }

  public async listBarriers(
    ctx: TenantContext,
    options?: {
      readonly status?: InformationBarrierStatus | 'all';
      readonly limit?: number;
      readonly offset?: number;
    },
  ): Promise<InformationBarrierRecord[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const status = options?.status ?? 'all';
      const limit =
        typeof options?.limit === 'number' && options.limit > 0
          ? Math.min(500, Math.floor(options.limit))
          : 200;
      const offset =
        typeof options?.offset === 'number' && options.offset >= 0
          ? Math.floor(options.offset)
          : 0;
      const whereStatus =
        status === 'active' || status === 'lifted'
          ? 'AND status = $2::text'
          : '';
      const params: unknown[] =
        status === 'active' || status === 'lifted'
          ? [ctx.tenantId, status, limit, offset]
          : [ctx.tenantId, limit, offset];
      const limitParam = status === 'active' || status === 'lifted' ? '$3' : '$2';
      const offsetParam = status === 'active' || status === 'lifted' ? '$4' : '$3';

      const res = await tx.query<DbBarrierRow>(
        `SELECT *
           FROM public.information_barriers
          WHERE tenant_id = $1
            ${whereStatus}
          ORDER BY updated_at DESC, id ASC
          LIMIT ${limitParam}::int OFFSET ${offsetParam}::int`,
        params,
      );
      return this.hydrateBarrierChildrenInTx(tx, ctx, res.rows);
    });
  }

  public async getBarrierById(
    ctx: TenantContext,
    barrierId: string,
  ): Promise<InformationBarrierRecord | null> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.getBarrierByIdInTx(tx, ctx, barrierId),
    );
  }

  public async getBarrierByIdInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    barrierId: string,
  ): Promise<InformationBarrierRecord | null> {
    const cleanId = barrierId.trim();
    if (!cleanId) return null;
    const res = await tx.query<DbBarrierRow>(
      `SELECT *
         FROM public.information_barriers
        WHERE tenant_id = $1
          AND id = $2
        LIMIT 1`,
      [ctx.tenantId, cleanId],
    );
    const row = res.rows[0];
    if (!row) return null;
    const hydrated = await this.hydrateBarrierChildrenInTx(tx, ctx, [row]);
    return hydrated[0] ?? null;
  }

  public async listActiveBarriersForTargetInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    targetType: InformationBarrierTargetType,
    targetId: string,
  ): Promise<InformationBarrierRecord[]> {
    const cleanTargetId = targetId.trim();
    if (!cleanTargetId) return [];
    const res = await tx.query<DbBarrierRow>(
      `SELECT ib.*
         FROM public.information_barriers ib
         JOIN public.information_barrier_targets ibt
           ON ibt.tenant_id = ib.tenant_id
          AND ibt.barrier_id = ib.id
        WHERE ib.tenant_id = $1
          AND ib.status = 'active'
          AND ibt.target_type = $2
          AND ibt.target_id = $3
        ORDER BY ib.created_at ASC, ib.id ASC`,
      [ctx.tenantId, targetType, cleanTargetId],
    );
    return this.hydrateBarrierChildrenInTx(tx, ctx, res.rows);
  }

  public async listActiveBarriersForMatter(
    ctx: TenantContext,
    matterId: string,
  ): Promise<InformationBarrierRecord[]> {
    const cleanId = matterId.trim();
    if (!cleanId) return [];
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const map = await this.listActiveBarriersForMatterIdsInTx(tx, ctx, [
        cleanId,
      ]);
      return map.get(cleanId) ?? [];
    });
  }

  public async listActiveBarriersForConflictMatchInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
    conflictMatchId: string,
  ): Promise<InformationBarrierRecord[]> {
    const res = await tx.query<DbBarrierRow>(
      `SELECT *
         FROM public.information_barriers
        WHERE tenant_id = $1
          AND status = 'active'
          AND source_matter_id = $2
          AND source_conflict_match_id = $3
        ORDER BY id ASC`,
      [ctx.tenantId, matterId, conflictMatchId],
    );
    return this.hydrateBarrierChildrenInTx(tx, ctx, res.rows);
  }

  /**
   * Resolves effective SharePoint permission state for a matter under ADR 0019 §5 / Decision 10,
   * including active client (`person`/`organisation`) barriers cascading onto the matter (`Decision 5`).
   */
  public async getEffectiveMatterBarrierSharePointStateInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
  ): Promise<{
    readonly hasActiveInformationBarrier: boolean;
    readonly barrierEffectiveAllowedUserIds: readonly string[];
    readonly activeBarrierIds: readonly string[];
  }> {
    const cleanId = matterId.trim();
    if (!cleanId) {
      return {
        hasActiveInformationBarrier: false,
        barrierEffectiveAllowedUserIds: [],
        activeBarrierIds: [],
      };
    }
    const byMatter = await this.listActiveBarriersForMatterIdsInTx(tx, ctx, [
      cleanId,
    ]);
    const active = byMatter.get(cleanId) ?? [];
    if (active.length === 0) {
      return {
        hasActiveInformationBarrier: false,
        barrierEffectiveAllowedUserIds: [],
        activeBarrierIds: [],
      };
    }
    return {
      hasActiveInformationBarrier: true,
      barrierEffectiveAllowedUserIds:
        extractEffectiveBarrierAllowedUserIds(active),
      activeBarrierIds: active.map((b) => b.id),
    };
  }

  public async getEffectiveMatterBarrierSharePointState(
    ctx: TenantContext,
    matterId: string,
  ): Promise<{
    readonly hasActiveInformationBarrier: boolean;
    readonly barrierEffectiveAllowedUserIds: readonly string[];
    readonly activeBarrierIds: readonly string[];
  }> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.getEffectiveMatterBarrierSharePointStateInTx(tx, ctx, matterId),
    );
  }

  /**
   * Returns any person IDs from `personIds` carrying active or former staff markers (`R923`).
   */
  public async listPersonIdsWithStaffOrLeaverMarker(
    ctx: TenantContext,
    personIds: readonly string[],
  ): Promise<readonly string[]> {
    const cleanIds = normalizeDistinctIds(personIds);
    if (cleanIds.length === 0) return [];
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<{ tenant_id: string; id: string }>(
        `SELECT p.tenant_id, p.id
           FROM public.people p
          WHERE p.tenant_id = $1
            AND p.id = ANY($2::text[])
            AND p.merged_into_id IS NULL
            AND ${buildPersonHasStaffOrLeaverMarkerSqlPredicate('p')}`,
        [ctx.tenantId, cleanIds],
      );
      return res.rows.map((r) => {
        this.assertRowTenant(ctx, r.tenant_id, 'Person');
        return r.id;
      });
    });
  }

  /**
   * Evaluates a viewer against active barrier records covering `(targetType, targetId)` in memory.
   */
  public evaluateActiveBarriersForTarget(
    targetType: InformationBarrierTargetType,
    targetId: string,
    viewerId: string,
    barriers: readonly InformationBarrierRecord[],
  ): ViewerTargetBarrierEvaluation {
    return evaluateBarriersListForViewer(targetType, targetId, viewerId, barriers);
  }

  private async lockAndVerifyTargetsAndPrincipalsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    targets: readonly InformationBarrierTargetRef[],
    personIds: readonly string[],
  ): Promise<void> {
    if (targets.length === 0) {
      throw makeCodedError(
        BARRIER_TARGET_INVALID_CODE,
        'At least one valid target is required for an information barrier.',
      );
    }

    const matterIds = targets
      .filter((t) => t.targetType === 'matter')
      .map((t) => t.targetId);
    const targetPersonIds = targets
      .filter((t) => t.targetType === 'person')
      .map((t) => t.targetId);
    const orgIds = targets
      .filter((t) => t.targetType === 'organisation')
      .map((t) => t.targetId);
    const docIds = targets
      .filter((t) => t.targetType === 'document')
      .map((t) => t.targetId);

    // Lock direct AND client-cascaded matters in ascending ID order FIRST so concurrent
    // leaver handovers (matters -> proposals -> people -> organisations) never deadlock (R1143).
    const cascadedMatterIds =
      targetPersonIds.length > 0 || orgIds.length > 0
        ? await this.resolveCascadedMatterIdsForClientsInTx(tx, ctx, targets)
        : [];
    const allLockMatterIds = Array.from(
      new Set([...matterIds, ...cascadedMatterIds]),
    ).sort();
    if (allLockMatterIds.length > 0) {
      const mRes = await tx.query<{
        tenant_id: string;
        id: string;
        client_id: string | null;
      }>(
        `SELECT tenant_id, id, client_id
           FROM public.matters
          WHERE tenant_id = $1
            AND id = ANY($2::text[])
          ORDER BY id ASC
          FOR UPDATE`,
        [ctx.tenantId, allLockMatterIds],
      );
      const validDirectMatterIds = new Set<string>();
      for (const r of mRes.rows) {
        this.assertRowTenant(ctx, r.tenant_id, 'Matter');
        if (r.client_id !== 'O-KEYDATE-STUB') {
          validDirectMatterIds.add(r.id);
        }
      }
      if (matterIds.some((mid) => !validDirectMatterIds.has(mid))) {
        throw makeCodedError(
          BARRIER_TARGET_INVALID_CODE,
          'One or more target matters do not exist in this tenant.',
        );
      }
    }

    if (targetPersonIds.length > 0) {
      const pRes = await tx.query<{
        tenant_id: string;
        id: string;
        has_staff_marker: boolean;
      }>(
        `SELECT p.tenant_id,
                p.id,
                (${buildPersonHasStaffOrLeaverMarkerSqlPredicate('p')}) AS has_staff_marker
           FROM public.people p
          WHERE p.tenant_id = $1
            AND p.id = ANY($2::text[])
            AND p.merged_into_id IS NULL
          FOR SHARE`,
        [ctx.tenantId, targetPersonIds],
      );
      for (const r of pRes.rows) this.assertRowTenant(ctx, r.tenant_id, 'Person');
      if (pRes.rows.length !== targetPersonIds.length) {
        throw makeCodedError(
          BARRIER_TARGET_INVALID_CODE,
          'One or more target people do not exist or were merged in this tenant.',
        );
      }
      const forbiddenEmployee = pRes.rows.find((r) => r.has_staff_marker === true);
      if (forbiddenEmployee) {
        throw makeCodedError(
          BARRIER_EMPLOYEE_TARGET_FORBIDDEN_CODE,
          BARRIER_EMPLOYEE_TARGET_FORBIDDEN_MESSAGE,
        );
      }
    }

    if (orgIds.length > 0) {
      const oRes = await tx.query<{ tenant_id: string; id: string }>(
        `SELECT tenant_id, id
           FROM public.organisations
          WHERE tenant_id = $1
            AND id = ANY($2::text[])
            AND merged_into_id IS NULL
          FOR SHARE`,
        [ctx.tenantId, orgIds],
      );
      for (const r of oRes.rows) {
        this.assertRowTenant(ctx, r.tenant_id, 'Organisation');
      }
      if (oRes.rows.length !== orgIds.length) {
        throw makeCodedError(
          BARRIER_TARGET_INVALID_CODE,
          'One or more target organisations do not exist or were merged in this tenant.',
        );
      }
    }

    if (docIds.length > 0) {
      const dRes = await tx.query<{ tenant_id: string; id: string }>(
        `SELECT tenant_id, id
           FROM public.documents
          WHERE tenant_id = $1
            AND id = ANY($2::text[])
            AND is_deleted = FALSE
            AND deleted_at IS NULL
          FOR SHARE`,
        [ctx.tenantId, docIds],
      );
      for (const r of dRes.rows) {
        this.assertRowTenant(ctx, r.tenant_id, 'Document');
      }
      if (dRes.rows.length !== docIds.length) {
        throw makeCodedError(
          BARRIER_TARGET_INVALID_CODE,
          'One or more target documents do not exist in this tenant.',
        );
      }
    }

    const distinctPeople = normalizeDistinctIds(personIds);
    if (distinctPeople.length > 0) {
      const pplRes = await tx.query<{ tenant_id: string; id: string }>(
        `SELECT tenant_id, id
           FROM public.people
          WHERE tenant_id = $1
            AND id = ANY($2::text[])
            AND is_employee = TRUE
            AND merged_into_id IS NULL
          FOR SHARE`,
        [ctx.tenantId, distinctPeople],
      );
      for (const r of pplRes.rows) {
        this.assertRowTenant(ctx, r.tenant_id, 'Person');
      }
      if (pplRes.rows.length !== distinctPeople.length) {
        throw makeCodedError(
          BARRIER_PRINCIPAL_INVALID_CODE,
          'One or more specified principals or actors are not active firm employees in this tenant.',
        );
      }
    }
  }

  /**
   * Synchronises derived `public.matters.has_ethical_wall` strictly from `information_barriers` /
   * `information_barrier_targets` (`R885`, `R911`). Never modifies `restricted_access_user_ids_json`.
   */
  public async syncMatterDerivedEthicalWallFlagInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterIds: readonly string[],
  ): Promise<Map<string, boolean>> {
    const out = new Map<string, boolean>();
    const cleanIds = normalizeDistinctIds(matterIds);
    if (cleanIds.length === 0) return out;

    const res = await tx.query<{
      tenant_id: string;
      id: string;
      has_ethical_wall: boolean;
    }>(
      `UPDATE public.matters m
          SET has_ethical_wall = EXISTS (
            SELECT 1
              FROM public.information_barrier_targets ibt
              JOIN public.information_barriers ib
                ON ib.tenant_id = ibt.tenant_id
               AND ib.id = ibt.barrier_id
             WHERE ibt.tenant_id = $1
               AND ibt.target_type = 'matter'
               AND ibt.target_id = m.id
               AND ib.status = 'active'
          ),
              opening_record_json = jsonb_set(
                COALESCE(opening_record_json, '{}'::jsonb),
                '{hasEthicalWallFlag}',
                'true'::jsonb,
                true
              )
        WHERE m.tenant_id = $1
          AND m.id = ANY($2::text[])
      RETURNING m.tenant_id, m.id, m.has_ethical_wall`,
      [ctx.tenantId, cleanIds],
    );
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'Matter');
      out.set(row.id, Boolean(row.has_ethical_wall));
    }
    return out;
  }

  public async syncMatterDerivedEthicalWallFlag(
    ctx: TenantContext,
    matterIds: readonly string[],
  ): Promise<Map<string, boolean>> {
    const cleanIds = normalizeDistinctIds(matterIds);
    if (cleanIds.length === 0) return new Map();
    return this.withTenantTransaction(ctx, (tx) =>
      this.syncMatterDerivedEthicalWallFlagInTx(tx, ctx, cleanIds),
    );
  }

  public async createBarrierInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    input: CreateInformationBarrierTxInput,
  ): Promise<InformationBarrierRecord> {
    const cleanName = input.name.trim();
    const cleanReason = input.reason.trim();
    if (!cleanName || !cleanReason) {
      throw makeCodedError(
        'BARRIER_VALIDATION_ERROR',
        'Information barrier name and reason are required.',
      );
    }

    const targets = deduplicateTargets(input.targets);
    const principals = deduplicatePrincipals(input.principals);
    const approverId = input.approvedByPersonId?.trim() || null;
    if (input.sourceKind !== 'migrated_ethical_wall' && !approverId) {
      throw makeCodedError(
        BARRIER_APPROVER_INVALID_CODE,
        'An approver is required for manual and conflict-decision barriers.',
      );
    }

    const peopleToVerify = [
      input.createdByPersonId,
      ...(approverId ? [approverId] : []),
      ...principals.map((p) => p.personId),
    ];
    await this.lockAndVerifyTargetsAndPrincipalsInTx(
      tx,
      ctx,
      targets,
      peopleToVerify,
    );

    const barrierId = await this.allocateNextBarrierIdInTx(tx, ctx);
    const nowIso = new Date().toISOString();
    const approvedAtIso = approverId ? input.approvedAtIso ?? nowIso : null;

    await tx.query(
      `INSERT INTO public.information_barriers (
         tenant_id, id, name, reason, status, source_kind,
         source_matter_id, source_conflict_match_id,
         approved_by_person_id, approved_at,
         created_by_person_id, created_at, updated_by_person_id, updated_at,
         row_version
       ) VALUES (
         $1, $2, $3, $4, 'active', $5,
         $6, $7,
         $8, $9::timestamptz,
         $10, $11::timestamptz, $10, $11::timestamptz,
         1
       )`,
      [
        ctx.tenantId,
        barrierId,
        cleanName,
        cleanReason,
        input.sourceKind,
        input.sourceMatterId?.trim() || null,
        input.sourceConflictMatchId?.trim() || null,
        approverId,
        approvedAtIso,
        input.createdByPersonId,
        nowIso,
      ],
    );

    for (const target of targets) {
      await tx.query(
        `INSERT INTO public.information_barrier_targets (
           tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at
         ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`,
        [
          ctx.tenantId,
          barrierId,
          target.targetType,
          target.targetId,
          input.createdByPersonId,
          nowIso,
        ],
      );
    }

    for (const principal of principals) {
      await tx.query(
        `INSERT INTO public.information_barrier_principals (
           tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at, note
         ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7)`,
        [
          ctx.tenantId,
          barrierId,
          principal.personId,
          principal.effect,
          input.createdByPersonId,
          nowIso,
          principal.note,
        ],
      );
    }

    const matterIds = targets
      .filter((t) => t.targetType === 'matter')
      .map((t) => t.targetId);
    await this.syncMatterDerivedEthicalWallFlagInTx(tx, ctx, matterIds);

    const auditEntries: readonly FirmAuditEntryInput[] =
      input.auditEntries ?? [
        {
          recordType: 'information_barrier',
          recordId: barrierId,
          action: 'barrier-create',
          field: 'status',
          oldValue: null,
          newValue: 'active',
          byId: input.createdByPersonId,
          at: nowIso,
          reason: `Created ${input.sourceKind} information barrier ${barrierId} (targets=${targets.length}, allow=${principals.filter((p) => p.effect === 'allow').length}, deny=${principals.filter((p) => p.effect === 'deny').length}, approver=${approverId ?? 'none'}).`,
        },
      ];
    if (auditEntries.length > 0) {
      await this.auditRepo.appendAuditEntriesInTx(tx, ctx, auditEntries);
    }

    const created = await this.getBarrierByIdInTx(tx, ctx, barrierId);
    if (!created) {
      throw makeCodedError(
        BARRIER_NOT_FOUND_CODE,
        `Barrier ${barrierId} was inserted but could not be reloaded.`,
      );
    }
    return created;
  }

  public async updateBarrierInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    input: UpdateInformationBarrierTxInput,
  ): Promise<{
    readonly barrier: InformationBarrierRecord;
    readonly affectedMatterIds: readonly string[];
    readonly affectedPersonIds: readonly string[];
    readonly affectedOrganisationIds: readonly string[];
  }> {
    const cleanId = input.barrierId.trim();
    const lockRes = await tx.query<DbBarrierRow>(
      `SELECT *
         FROM public.information_barriers
        WHERE tenant_id = $1
          AND id = $2
        FOR UPDATE`,
      [ctx.tenantId, cleanId],
    );
    const existingRow = lockRes.rows[0];
    if (!existingRow) {
      throw makeCodedError(
        BARRIER_NOT_FOUND_CODE,
        `Information barrier "${cleanId}" was not found.`,
      );
    }
    this.assertRowTenant(ctx, existingRow.tenant_id, 'InformationBarrier');
    if (existingRow.status !== 'active') {
      throw makeCodedError(
        BARRIER_ALREADY_LIFTED_CODE,
        `Information barrier "${cleanId}" is already lifted.`,
      );
    }
    if (Number(existingRow.row_version) !== input.expectedRowVersion) {
      throw makeCodedError(
        BARRIER_CONCURRENCY_CONFLICT_CODE,
        `Information barrier "${cleanId}" was modified concurrently. Please reload and try again.`,
      );
    }

    const existingTargetsRes = await tx.query<DbBarrierTargetRow>(
      `SELECT tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at
         FROM public.information_barrier_targets
        WHERE tenant_id = $1
          AND barrier_id = $2`,
      [ctx.tenantId, cleanId],
    );
    const prevTargets: InformationBarrierTargetRef[] = existingTargetsRes.rows.map(
      (t) => ({
        targetType: t.target_type as InformationBarrierTargetType,
        targetId: t.target_id,
      }),
    );
    const prevMatterIds = prevTargets
      .filter((t) => t.targetType === 'matter')
      .map((t) => t.targetId);

    const cleanName = input.name.trim();
    const cleanReason = input.reason.trim();
    if (!cleanName || !cleanReason) {
      throw makeCodedError(
        'BARRIER_VALIDATION_ERROR',
        'Information barrier name and reason are required.',
      );
    }

    const nextApproverId =
      input.approvedByPersonId === undefined
        ? existingRow.approved_by_person_id
        : input.approvedByPersonId?.trim() || null;
    if (
      existingRow.source_kind !== 'migrated_ethical_wall' &&
      !nextApproverId
    ) {
      throw makeCodedError(
        BARRIER_APPROVER_INVALID_CODE,
        'An approver is required for manual and conflict-decision barriers.',
      );
    }
    const nowIso = new Date().toISOString();
    const nextApprovedAtIso = nextApproverId
      ? input.approvedAtIso ??
        (nextApproverId === existingRow.approved_by_person_id
          ? toNullableIsoString(existingRow.approved_at) ?? nowIso
          : nowIso)
      : null;

    const targets = deduplicateTargets(input.targets);
    const principals = deduplicatePrincipals(input.principals);
    await this.lockAndVerifyTargetsAndPrincipalsInTx(tx, ctx, targets, [
      input.updatedByPersonId,
      ...(nextApproverId ? [nextApproverId] : []),
      ...principals.map((p) => p.personId),
    ]);

    const updateRes = await tx.query<{ id: string }>(
      `UPDATE public.information_barriers
          SET name = $3,
              reason = $4,
              approved_by_person_id = $5,
              approved_at = $6::timestamptz,
              updated_by_person_id = $7,
              updated_at = $8::timestamptz,
              row_version = row_version + 1
        WHERE tenant_id = $1
          AND id = $2
          AND row_version = $9::int
        RETURNING id`,
      [
        ctx.tenantId,
        cleanId,
        cleanName,
        cleanReason,
        nextApproverId,
        nextApprovedAtIso,
        input.updatedByPersonId,
        nowIso,
        input.expectedRowVersion,
      ],
    );
    if (updateRes.rowCount === 0) {
      throw makeCodedError(
        BARRIER_CONCURRENCY_CONFLICT_CODE,
        `Information barrier "${cleanId}" was modified concurrently.`,
      );
    }

    const existingTargetsByKey = new Map<string, DbBarrierTargetRow>();
    for (const existingTarget of existingTargetsRes.rows) {
      this.assertRowTenant(ctx, existingTarget.tenant_id, 'InformationBarrierTarget');
      existingTargetsByKey.set(
        `${existingTarget.target_type}:${existingTarget.target_id}`,
        existingTarget,
      );
    }
    const nextTargetsByKey = new Map<string, (typeof targets)[number]>();
    for (const target of targets) {
      nextTargetsByKey.set(`${target.targetType}:${target.targetId}`, target);
    }
    for (const existingTarget of existingTargetsRes.rows) {
      const key = `${existingTarget.target_type}:${existingTarget.target_id}`;
      if (!nextTargetsByKey.has(key)) {
        await tx.query(
          `DELETE FROM public.information_barrier_targets
            WHERE tenant_id = $1
              AND barrier_id = $2
              AND target_type = $3
              AND target_id = $4`,
          [
            ctx.tenantId,
            cleanId,
            existingTarget.target_type,
            existingTarget.target_id,
          ],
        );
      }
    }
    for (const target of targets) {
      const key = `${target.targetType}:${target.targetId}`;
      if (!existingTargetsByKey.has(key)) {
        await tx.query(
          `INSERT INTO public.information_barrier_targets (
             tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at
           ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz)`,
          [
            ctx.tenantId,
            cleanId,
            target.targetType,
            target.targetId,
            input.updatedByPersonId,
            nowIso,
          ],
        );
      }
    }

    const existingPrincipalsRes = await tx.query<DbBarrierPrincipalRow>(
      `SELECT tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at, note
         FROM public.information_barrier_principals
        WHERE tenant_id = $1
          AND barrier_id = $2`,
      [ctx.tenantId, cleanId],
    );
    const existingPrincipalsByKey = new Map<string, DbBarrierPrincipalRow>();
    for (const existingPrincipal of existingPrincipalsRes.rows) {
      this.assertRowTenant(
        ctx,
        existingPrincipal.tenant_id,
        'InformationBarrierPrincipal',
      );
      existingPrincipalsByKey.set(
        `${existingPrincipal.person_id}:${existingPrincipal.effect}`,
        existingPrincipal,
      );
    }
    const nextPrincipalsByKey = new Map<string, (typeof principals)[number]>();
    for (const principal of principals) {
      nextPrincipalsByKey.set(`${principal.personId}:${principal.effect}`, principal);
    }
    for (const existingPrincipal of existingPrincipalsRes.rows) {
      const key = `${existingPrincipal.person_id}:${existingPrincipal.effect}`;
      if (!nextPrincipalsByKey.has(key)) {
        await tx.query(
          `DELETE FROM public.information_barrier_principals
            WHERE tenant_id = $1
              AND barrier_id = $2
              AND person_id = $3
              AND effect = $4`,
          [
            ctx.tenantId,
            cleanId,
            existingPrincipal.person_id,
            existingPrincipal.effect,
          ],
        );
      }
    }
    for (const principal of principals) {
      const key = `${principal.personId}:${principal.effect}`;
      const existingPrincipal = existingPrincipalsByKey.get(key);
      if (!existingPrincipal) {
        await tx.query(
          `INSERT INTO public.information_barrier_principals (
             tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at, note
           ) VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7)`,
          [
            ctx.tenantId,
            cleanId,
            principal.personId,
            principal.effect,
            input.updatedByPersonId,
            nowIso,
            principal.note,
          ],
        );
      } else if ((existingPrincipal.note ?? null) !== (principal.note ?? null)) {
        await tx.query(
          `UPDATE public.information_barrier_principals
              SET note = $5
            WHERE tenant_id = $1
              AND barrier_id = $2
              AND person_id = $3
              AND effect = $4`,
          [
            ctx.tenantId,
            cleanId,
            principal.personId,
            principal.effect,
            principal.note,
          ],
        );
      }
    }

    const nextMatterIds = targets
      .filter((t) => t.targetType === 'matter')
      .map((t) => t.targetId);
    const directMatterIds = normalizeDistinctIds([
      ...prevMatterIds,
      ...nextMatterIds,
    ]);
    await this.syncMatterDerivedEthicalWallFlagInTx(tx, ctx, directMatterIds);
    const clearedLegacyAllowListMatters =
      await this.clearMigratedLegacyAllowListsIfNoActiveBarrierInTx(
        tx,
        ctx,
        directMatterIds,
      );
    const combinedTargets = [...prevTargets, ...targets];
    const cascadedMatterIds =
      await this.resolveCascadedMatterIdsForClientsInTx(
        tx,
        ctx,
        combinedTargets,
      );
    const affectedMatterIds = normalizeDistinctIds([
      ...directMatterIds,
      ...cascadedMatterIds,
    ]);
    const affectedPersonIds = normalizeDistinctIds(
      combinedTargets
        .filter((t) => t.targetType === 'person')
        .map((t) => t.targetId),
    );
    const affectedOrganisationIds = normalizeDistinctIds(
      combinedTargets
        .filter((t) => t.targetType === 'organisation')
        .map((t) => t.targetId),
    );

    const auditEntries: readonly FirmAuditEntryInput[] =
      input.auditEntries ?? [
        {
          recordType: 'information_barrier',
          recordId: cleanId,
          action: 'barrier-update',
          field: 'principals_and_targets',
          oldValue: `targets=${existingTargetsRes.rows.length}`,
          newValue: `targets=${targets.length},allow=${principals.filter((p) => p.effect === 'allow').length},deny=${principals.filter((p) => p.effect === 'deny').length}`,
          byId: input.updatedByPersonId,
          at: nowIso,
          reason: `Updated information barrier ${cleanId} (approver=${nextApproverId ?? 'none'}).`,
          ...(clearedLegacyAllowListMatters.length > 0
            ? {
                snapshot: {
                  clearedLegacyAllowListMatters,
                },
              }
            : {}),
        },
      ];
    if (auditEntries.length > 0) {
      await this.auditRepo.appendAuditEntriesInTx(tx, ctx, auditEntries);
    }

    const updated = await this.getBarrierByIdInTx(tx, ctx, cleanId);
    if (!updated) {
      throw makeCodedError(
        BARRIER_NOT_FOUND_CODE,
        `Barrier ${cleanId} was updated but could not be reloaded.`,
      );
    }
    return {
      barrier: updated,
      affectedMatterIds,
      affectedPersonIds,
      affectedOrganisationIds,
    };
  }

  /**
   * Implements the sole `R898` exception independently of barrier lift order (`R907`):
   * whenever NO active barrier remains covering a non-staff (`is_staff_matter = FALSE`) matter
   * AND at least one barrier (active or lifted) covering that matter had `source_kind = 'migrated_ethical_wall'`,
   * clears both `restricted_access_user_ids_json` and `opening_record_json` fallback keys using
   * the canonical `buildMatterExplicitAllowJsonSql('m')` reader.
   */
  private async clearMigratedLegacyAllowListsIfNoActiveBarrierInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    candidateMatterIds: readonly string[],
  ): Promise<
    Array<{
      readonly matterId: string;
      readonly previousRestrictedAccessUserIds: readonly string[];
    }>
  > {
    const cleanIds = normalizeDistinctIds(candidateMatterIds);
    if (cleanIds.length === 0) {
      return [];
    }

    const mRes = await tx.query<{
      tenant_id: string;
      id: string;
      is_staff_matter: boolean;
      has_ethical_wall: boolean;
      effective_allow_json: unknown;
      had_migrated_wall: boolean;
    }>(
      `SELECT m.tenant_id,
              m.id,
              m.is_staff_matter,
              m.has_ethical_wall,
              ${buildMatterExplicitAllowJsonSql('m')} AS effective_allow_json,
              EXISTS (
                SELECT 1
                  FROM public.information_barriers ib
                  LEFT JOIN public.information_barrier_targets ibt
                    ON ibt.tenant_id = ib.tenant_id
                   AND ibt.barrier_id = ib.id
                   AND ibt.target_type = 'matter'
                 WHERE ib.tenant_id = m.tenant_id
                   AND ib.source_kind = 'migrated_ethical_wall'
                   AND (ib.source_matter_id = m.id OR ibt.target_id = m.id)
              ) AS had_migrated_wall
         FROM public.matters m
        WHERE m.tenant_id = $1
          AND m.id = ANY($2::text[])
        FOR UPDATE`,
      [ctx.tenantId, cleanIds],
    );

    const cleared: Array<{
      readonly matterId: string;
      readonly previousRestrictedAccessUserIds: readonly string[];
    }> = [];

    for (const m of mRes.rows) {
      this.assertRowTenant(ctx, m.tenant_id, 'Matter');
      const prevIds = Array.isArray(m.effective_allow_json)
        ? (m.effective_allow_json as unknown[]).filter(
            (x): x is string => typeof x === 'string',
          )
        : [];
      if (
        m.is_staff_matter === false &&
        m.has_ethical_wall === false &&
        m.had_migrated_wall === true &&
        prevIds.length > 0
      ) {
        await tx.query(
          `UPDATE public.matters
              SET restricted_access_user_ids_json = '[]'::jsonb,
                  opening_record_json = CASE
                    WHEN COALESCE(opening_record_json, '{}'::jsonb) ? 'hasRestrictedAccessUserIds'
                      OR COALESCE(opening_record_json, '{}'::jsonb) ? 'restrictedAccessUserIdsFallback'
                      THEN jsonb_set(
                        jsonb_set(
                          COALESCE(opening_record_json, '{}'::jsonb),
                          '{hasRestrictedAccessUserIds}',
                          'false'::jsonb,
                          true
                        ),
                        '{restrictedAccessUserIdsFallback}',
                        '[]'::jsonb,
                        true
                      )
                    ELSE opening_record_json
                  END
            WHERE tenant_id = $1
              AND id = $2`,
          [ctx.tenantId, m.id],
        );
        cleared.push({
          matterId: m.id,
          previousRestrictedAccessUserIds: prevIds,
        });
      }
    }

    return cleared;
  }

  /**
   * Lifts an active information barrier inside `tx`.
   *
   * Implements `R885` and the lift-order-independent `R898` exception (`R907`): when lifting the last
   * active barrier on a non-staff (`is_staff_matter = FALSE`) matter that ever had a
   * `'migrated_ethical_wall'` barrier, clears `matters.restricted_access_user_ids_json` and
   * `opening_record_json` fallback keys in the same transaction and records the cleared person IDs
   * in the `'barrier-lift'` audit entry (`snapshot`).
   * Staff matters (`is_staff_matter = TRUE`) keep their `restricted_access_user_ids_json`.
   */
  public async liftBarrierInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    input: LiftInformationBarrierTxInput,
  ): Promise<LiftInformationBarrierTxResult> {
    const cleanId = input.barrierId.trim();
    const cleanReason = input.liftReason.trim();
    if (!cleanReason) {
      throw makeCodedError(
        'BARRIER_VALIDATION_ERROR',
        'A recorded compliance reason is required to lift an information barrier.',
      );
    }

    const lockRes = await tx.query<DbBarrierRow>(
      `SELECT *
         FROM public.information_barriers
        WHERE tenant_id = $1
          AND id = $2
        FOR UPDATE`,
      [ctx.tenantId, cleanId],
    );
    const existingRow = lockRes.rows[0];
    if (!existingRow) {
      throw makeCodedError(
        BARRIER_NOT_FOUND_CODE,
        `Information barrier "${cleanId}" was not found.`,
      );
    }
    this.assertRowTenant(ctx, existingRow.tenant_id, 'InformationBarrier');
    if (existingRow.status !== 'active') {
      throw makeCodedError(
        BARRIER_ALREADY_LIFTED_CODE,
        `Information barrier "${cleanId}" is already lifted.`,
      );
    }
    if (Number(existingRow.row_version) !== input.expectedRowVersion) {
      throw makeCodedError(
        BARRIER_CONCURRENCY_CONFLICT_CODE,
        `Information barrier "${cleanId}" was modified concurrently.`,
      );
    }

    const targetsRes = await tx.query<DbBarrierTargetRow>(
      `SELECT tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at
         FROM public.information_barrier_targets
        WHERE tenant_id = $1
          AND barrier_id = $2`,
      [ctx.tenantId, cleanId],
    );
    const targetRefs: InformationBarrierTargetRef[] = targetsRes.rows.map(
      (t) => ({
        targetType: t.target_type as InformationBarrierTargetType,
        targetId: t.target_id,
      }),
    );
    const directMatterIds = normalizeDistinctIds(
      targetRefs
        .filter((t) => t.targetType === 'matter')
        .map((t) => t.targetId),
    );
    const affectedPersonIds = normalizeDistinctIds(
      targetRefs
        .filter((t) => t.targetType === 'person')
        .map((t) => t.targetId),
    );
    const affectedOrganisationIds = normalizeDistinctIds(
      targetRefs
        .filter((t) => t.targetType === 'organisation')
        .map((t) => t.targetId),
    );

    const nowIso = input.liftedAtIso ?? new Date().toISOString();
    const liftRes = await tx.query<{ id: string }>(
      `UPDATE public.information_barriers
          SET status = 'lifted',
              lifted_by_person_id = $3,
              lifted_at = $4::timestamptz,
              lift_reason = $5,
              updated_by_person_id = $3,
              updated_at = $4::timestamptz,
              row_version = row_version + 1
        WHERE tenant_id = $1
          AND id = $2
          AND status = 'active'
          AND row_version = $6::int
        RETURNING id`,
      [
        ctx.tenantId,
        cleanId,
        input.liftedByPersonId,
        nowIso,
        cleanReason,
        input.expectedRowVersion,
      ],
    );
    if (liftRes.rowCount === 0) {
      throw makeCodedError(
        BARRIER_CONCURRENCY_CONFLICT_CODE,
        `Information barrier "${cleanId}" was modified concurrently.`,
      );
    }

    await this.syncMatterDerivedEthicalWallFlagInTx(tx, ctx, directMatterIds);

    const clearedLegacyAllowListMatters =
      await this.clearMigratedLegacyAllowListsIfNoActiveBarrierInTx(
        tx,
        ctx,
        directMatterIds,
      );

    const cascadedMatterIds =
      await this.resolveCascadedMatterIdsForClientsInTx(tx, ctx, targetRefs);
    const affectedMatterIds = normalizeDistinctIds([
      ...directMatterIds,
      ...cascadedMatterIds,
    ]);

    await this.auditRepo.appendAuditEntriesInTx(tx, ctx, [
      {
        recordType: 'information_barrier',
        recordId: cleanId,
        action: 'barrier-lift',
        field: 'status',
        oldValue: 'active',
        newValue: 'lifted',
        byId: input.liftedByPersonId,
        at: nowIso,
        reason: `Lifted information barrier ${cleanId}: ${cleanReason}`,
        ...(clearedLegacyAllowListMatters.length > 0
          ? {
              snapshot: {
                clearedLegacyAllowListMatters,
              },
            }
          : {}),
      },
    ]);

    const lifted = await this.getBarrierByIdInTx(tx, ctx, cleanId);
    if (!lifted) {
      throw makeCodedError(
        BARRIER_NOT_FOUND_CODE,
        `Barrier ${cleanId} was lifted but could not be reloaded.`,
      );
    }

    return {
      barrier: lifted,
      affectedMatterIds,
      affectedPersonIds,
      affectedOrganisationIds,
      clearedLegacyAllowListMatters,
    };
  }

  /**
   * Cancels pending internal `email_outbox` and `teams_activity_outbox` items linked to
   * affected matters or client targets whose recipients fail live barrier checks (`#24`).
   */
  public async dropPendingBlockedInternalOutboxItemsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    affectedTargets: readonly string[] | BarrierTargetLookupInput,
    actorId: string,
  ): Promise<{ readonly droppedEmailCount: number; readonly droppedTeamsCount: number }> {
    const rawMatterIds = Array.isArray(affectedTargets)
      ? affectedTargets
      : (affectedTargets as BarrierTargetLookupInput).matterIds ?? [];
    const rawPersonIds = Array.isArray(affectedTargets)
      ? []
      : (affectedTargets as BarrierTargetLookupInput).personIds ?? [];
    const rawOrgIds = Array.isArray(affectedTargets)
      ? []
      : (affectedTargets as BarrierTargetLookupInput).organisationIds ?? [];
    const cleanPersonIds = normalizeDistinctIds(rawPersonIds);
    const cleanOrgIds = normalizeDistinctIds(rawOrgIds);
    const cascadedMatterIds =
      cleanPersonIds.length > 0 || cleanOrgIds.length > 0
        ? await this.resolveCascadedMatterIdsForClientsInTx(tx, ctx, [
            ...cleanPersonIds.map((targetId) => ({
              targetType: 'person' as const,
              targetId,
            })),
            ...cleanOrgIds.map((targetId) => ({
              targetType: 'organisation' as const,
              targetId,
            })),
          ])
        : [];
    const cleanMatterIds = normalizeDistinctIds([
      ...rawMatterIds,
      ...cascadedMatterIds,
    ]);
    if (
      cleanMatterIds.length === 0 &&
      cleanPersonIds.length === 0 &&
      cleanOrgIds.length === 0
    ) {
      return { droppedEmailCount: 0, droppedTeamsCount: 0 };
    }

    interface OutboxCandidateRow {
      tenant_id: string;
      id: string;
      recipient_person_id: string | null;
      matter_id: string | null;
      target_person_id: string | null;
      target_organisation_id: string | null;
      quote_converted_matter_id: string | null;
      quote_client_person_id: string | null;
      quote_client_organisation_id: string | null;
      enq_converted_matter_id: string | null;
      enq_linked_person_id: string | null;
      enq_linked_organisation_id: string | null;
      quote_enq_linked_person_id: string | null;
      quote_enq_linked_organisation_id: string | null;
      related_matter_ids_json: unknown;
    }

    const emailRows = await tx.query<OutboxCandidateRow>(
      `SELECT eo.tenant_id,
              eo.id,
              eo.recipient_person_id,
              eo.matter_id,
              eo.target_person_id,
              eo.target_organisation_id,
              q.converted_matter_id AS quote_converted_matter_id,
              q.client_person_id AS quote_client_person_id,
              q.client_organisation_id AS quote_client_organisation_id,
              e.converted_matter_id AS enq_converted_matter_id,
              e.linked_person_id AS enq_linked_person_id,
              e.linked_organisation_id AS enq_linked_organisation_id,
              qe.linked_person_id AS quote_enq_linked_person_id,
              qe.linked_organisation_id AS quote_enq_linked_organisation_id,
              eo.related_matter_ids_json
         FROM public.email_outbox eo
         LEFT JOIN public.quotes q
           ON q.tenant_id = eo.tenant_id AND q.id = eo.quote_id
         LEFT JOIN public.enquiries e
           ON e.tenant_id = eo.tenant_id AND e.id = eo.enquiry_id
         LEFT JOIN public.enquiries qe
           ON qe.tenant_id = q.tenant_id AND qe.id = q.source_enquiry_id
        WHERE eo.tenant_id = $1
          AND eo.status = 'pending'
          AND eo.recipient_person_id IS NOT NULL
          AND (
            eo.matter_id = ANY($2::text[])
            OR q.converted_matter_id = ANY($2::text[])
            OR e.converted_matter_id = ANY($2::text[])
            OR (
              jsonb_typeof(eo.related_matter_ids_json) = 'array'
              AND eo.related_matter_ids_json ?| $2::text[]
            )
            OR eo.target_person_id = ANY($3::text[])
            OR q.client_person_id = ANY($3::text[])
            OR e.linked_person_id = ANY($3::text[])
            OR qe.linked_person_id = ANY($3::text[])
            OR eo.target_organisation_id = ANY($4::text[])
            OR q.client_organisation_id = ANY($4::text[])
            OR e.linked_organisation_id = ANY($4::text[])
            OR qe.linked_organisation_id = ANY($4::text[])
          )
        FOR UPDATE OF eo`,
      [ctx.tenantId, cleanMatterIds, cleanPersonIds, cleanOrgIds],
    );

    const teamsRows = await tx.query<OutboxCandidateRow>(
      `SELECT tobox.tenant_id,
              tobox.id,
              tobox.recipient_person_id,
              tobox.matter_id,
              tobox.target_person_id,
              tobox.target_organisation_id,
              q.converted_matter_id AS quote_converted_matter_id,
              q.client_person_id AS quote_client_person_id,
              q.client_organisation_id AS quote_client_organisation_id,
              e.converted_matter_id AS enq_converted_matter_id,
              e.linked_person_id AS enq_linked_person_id,
              e.linked_organisation_id AS enq_linked_organisation_id,
              qe.linked_person_id AS quote_enq_linked_person_id,
              qe.linked_organisation_id AS quote_enq_linked_organisation_id,
              tobox.related_matter_ids_json
         FROM public.teams_activity_outbox tobox
         LEFT JOIN public.quotes q
           ON q.tenant_id = tobox.tenant_id AND q.id = tobox.quote_id
         LEFT JOIN public.enquiries e
           ON e.tenant_id = tobox.tenant_id AND e.id = tobox.enquiry_id
         LEFT JOIN public.enquiries qe
           ON qe.tenant_id = q.tenant_id AND qe.id = q.source_enquiry_id
        WHERE tobox.tenant_id = $1
          AND tobox.status = 'pending'
          AND (
            tobox.matter_id = ANY($2::text[])
            OR q.converted_matter_id = ANY($2::text[])
            OR e.converted_matter_id = ANY($2::text[])
            OR (
              jsonb_typeof(tobox.related_matter_ids_json) = 'array'
              AND tobox.related_matter_ids_json ?| $2::text[]
            )
            OR tobox.target_person_id = ANY($3::text[])
            OR q.client_person_id = ANY($3::text[])
            OR e.linked_person_id = ANY($3::text[])
            OR qe.linked_person_id = ANY($3::text[])
            OR tobox.target_organisation_id = ANY($4::text[])
            OR q.client_organisation_id = ANY($4::text[])
            OR e.linked_organisation_id = ANY($4::text[])
            OR qe.linked_organisation_id = ANY($4::text[])
          )
        FOR UPDATE OF tobox`,
      [ctx.tenantId, cleanMatterIds, cleanPersonIds, cleanOrgIds],
    );

    const affectedMatterSet = new Set(cleanMatterIds);
    const affectedPersonSet = new Set(cleanPersonIds);
    const affectedOrgSet = new Set(cleanOrgIds);
    const contextCache = new Map<string, ViewerBarrierContext>();
    const loadContextForRecipient = async (recipientId: string) => {
      let cached = contextCache.get(recipientId);
      if (!cached) {
        cached = await this.listBarrierContextForTargetsInTx(tx, ctx, recipientId, {
          matterIds: cleanMatterIds,
          personIds: cleanPersonIds,
          organisationIds: cleanOrgIds,
        });
        contextCache.set(recipientId, cached);
      }
      return cached;
    };

    const collectAffectedRowTargets = (row: OutboxCandidateRow) => {
      const related = Array.isArray(row.related_matter_ids_json)
        ? (row.related_matter_ids_json as unknown[]).filter(
            (x): x is string => typeof x === 'string',
          )
        : [];
      const rowMatters = normalizeDistinctIds([
        ...(row.matter_id ? [row.matter_id] : []),
        ...(row.quote_converted_matter_id ? [row.quote_converted_matter_id] : []),
        ...(row.enq_converted_matter_id ? [row.enq_converted_matter_id] : []),
        ...related,
      ]).filter((id) => affectedMatterSet.has(id));
      const rowPeople = normalizeDistinctIds([
        ...(row.target_person_id ? [row.target_person_id] : []),
        ...(row.quote_client_person_id ? [row.quote_client_person_id] : []),
        ...(row.enq_linked_person_id ? [row.enq_linked_person_id] : []),
        ...(row.quote_enq_linked_person_id ? [row.quote_enq_linked_person_id] : []),
      ]).filter((id) => affectedPersonSet.has(id));
      const rowOrgs = normalizeDistinctIds([
        ...(row.target_organisation_id ? [row.target_organisation_id] : []),
        ...(row.quote_client_organisation_id
          ? [row.quote_client_organisation_id]
          : []),
        ...(row.enq_linked_organisation_id
          ? [row.enq_linked_organisation_id]
          : []),
        ...(row.quote_enq_linked_organisation_id
          ? [row.quote_enq_linked_organisation_id]
          : []),
      ]).filter((id) => affectedOrgSet.has(id));
      return { rowMatters, rowPeople, rowOrgs };
    };

    const isRecipientBlockedForRow = (
      bCtx: ViewerBarrierContext,
      recipientId: string,
      targets: ReturnType<typeof collectAffectedRowTargets>,
    ): boolean => {
      return (
        targets.rowMatters.some(
          (mId) => !evaluateMatterBarrierAccess(bCtx, mId, recipientId).allowed,
        ) ||
        targets.rowPeople.some(
          (pId) =>
            !evaluateTargetBarrierAccess(bCtx, 'person', pId, recipientId)
              .allowed,
        ) ||
        targets.rowOrgs.some(
          (oId) =>
            !evaluateTargetBarrierAccess(bCtx, 'organisation', oId, recipientId)
              .allowed,
        )
      );
    };

    const auditEntries: FirmAuditEntryInput[] = [];
    const nowIso = new Date().toISOString();
    let droppedEmailCount = 0;
    let droppedTeamsCount = 0;

    for (const row of emailRows.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'EmailOutbox');
      const recipientId = row.recipient_person_id?.trim() ?? '';
      if (!recipientId) continue;
      const targets = collectAffectedRowTargets(row);
      if (
        targets.rowMatters.length === 0 &&
        targets.rowPeople.length === 0 &&
        targets.rowOrgs.length === 0
      ) {
        continue;
      }

      const bCtx = await loadContextForRecipient(recipientId);
      if (!isRecipientBlockedForRow(bCtx, recipientId, targets)) continue;

      const upd = await tx.query(
        `UPDATE public.email_outbox
            SET status = 'dropped_barrier',
                last_error_code = 'BARRIER_RECIPIENT_BLOCKED',
                updated_at = $3::timestamptz
          WHERE tenant_id = $1
            AND id = $2
            AND status = 'pending'`,
        [ctx.tenantId, row.id, nowIso],
      );
      if (upd.rowCount && upd.rowCount > 0) {
        droppedEmailCount += 1;
        auditEntries.push({
          recordType: 'email_outbox',
          recordId: row.id,
          action: 'email-dropped-barrier',
          field: 'status',
          oldValue: 'pending',
          newValue: 'dropped_barrier',
          byId: actorId,
          at: nowIso,
          reason: `Cancelled pending email outbox item ${row.id} because recipient access is blocked by an active information barrier.`,
        });
      }
    }

    for (const row of teamsRows.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'TeamsActivityOutbox');
      const recipientId = row.recipient_person_id?.trim() ?? '';
      if (!recipientId) continue;
      const targets = collectAffectedRowTargets(row);
      if (
        targets.rowMatters.length === 0 &&
        targets.rowPeople.length === 0 &&
        targets.rowOrgs.length === 0
      ) {
        continue;
      }

      const bCtx = await loadContextForRecipient(recipientId);
      if (!isRecipientBlockedForRow(bCtx, recipientId, targets)) continue;

      const upd = await tx.query(
        `UPDATE public.teams_activity_outbox
            SET status = 'dropped_barrier',
                last_error_code = 'BARRIER_RECIPIENT_BLOCKED',
                updated_at = $3::timestamptz
          WHERE tenant_id = $1
            AND id = $2
            AND status = 'pending'`,
        [ctx.tenantId, row.id, nowIso],
      );
      if (upd.rowCount && upd.rowCount > 0) {
        droppedTeamsCount += 1;
        auditEntries.push({
          recordType: 'teams_activity_outbox',
          recordId: row.id,
          action: 'teams-notification-dropped-barrier',
          field: 'status',
          oldValue: 'pending',
          newValue: 'dropped_barrier',
          byId: actorId,
          at: nowIso,
          reason: `Cancelled pending Teams activity item ${row.id} because recipient access is blocked by an active information barrier.`,
        });
      }
    }

    if (auditEntries.length > 0) {
      await this.auditRepo.appendAuditEntriesInTx(tx, ctx, auditEntries);
    }

    return { droppedEmailCount, droppedTeamsCount };
  }

  public async clearTenantDataInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
  ): Promise<void> {
    const regRes = await tx.query<{ reg: string | null }>(
      "SELECT to_regclass('public.information_barriers')::text AS reg",
    );
    if (!regRes.rows[0]?.reg) return;
    await tx.query(
      'DELETE FROM public.information_barrier_principals WHERE tenant_id = $1',
      [ctx.tenantId],
    );
    await tx.query(
      'DELETE FROM public.information_barrier_targets WHERE tenant_id = $1',
      [ctx.tenantId],
    );
    await tx.query(
      'DELETE FROM public.information_barriers WHERE tenant_id = $1',
      [ctx.tenantId],
    );
    await tx.query(
      "DELETE FROM public.tenant_record_sequences WHERE tenant_id = $1 AND counter_key = 'BAR'",
      [ctx.tenantId],
    );
  }

  public async clearTenantData(ctx: TenantContext): Promise<void> {
    await this.withTenantTransaction(ctx, (tx) =>
      this.clearTenantDataInTx(tx, ctx),
    );
  }
}
