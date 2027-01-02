import type {
  EstimateRevisionApprovalStatus,
  EstimateRevisionClientAcceptanceStatus,
  EstimateRevisionSourceKind,
  EstimateRevisionStatus,
  TenantContext,
} from '../api/index';
import type { MatterEstimateWorkBasis } from '../domain/costs/estimateBudget';
import { assertValidPostgresTenantContext } from './postgresPoolManager';
import {
  getActiveTenantTransactionState,
  TenantScopedRepository,
  type TenantSqlClient,
} from './tenantScopedRepository';

function assertTxTenantMatches(ctx: TenantContext): void {
  assertValidPostgresTenantContext(ctx);
  const activeTx = getActiveTenantTransactionState();
  if (
    activeTx &&
    (activeTx.tenantId !== ctx.tenantId ||
      activeTx.databaseName !== ctx.postgresDatabaseName)
  ) {
    throw new Error(
      'TENANCY_ISOLATION_ERROR: Active transaction tenant does not match TenantContext.',
    );
  }
}

export interface MatterEstimateRevisionRecord {
  readonly tenantId: string;
  readonly id: string;
  readonly matterId: string;
  readonly versionNumber: number;
  readonly status: EstimateRevisionStatus;
  readonly sourceKind: EstimateRevisionSourceKind;
  readonly workBasis: MatterEstimateWorkBasis | null;
  readonly feeEstimateExVatPence: bigint | null;
  readonly agreedCapExVatPence: bigint | null;
  readonly disbursementsExVatPence: bigint | null;
  readonly vatRateBps: number | null;
  readonly feeVatPence: bigint | null;
  readonly disbursementsVatPence: bigint | null;
  readonly totalIncVatPence: bigint | null;
  readonly disbursementsSnapshot: readonly Record<string, unknown>[];
  readonly reason: string | null;
  readonly reasonCategory: string | null;
  readonly migrationNote: string | null;
  readonly recordedById: string | null;
  readonly recordedAt: string;
  readonly approvalStatus: EstimateRevisionApprovalStatus;
  readonly approvedById: string | null;
  readonly approvedAt: string | null;
  readonly approvalNote: string | null;
  readonly supersededByRevisionId: string | null;
  readonly clientAcceptanceStatus: EstimateRevisionClientAcceptanceStatus;
  readonly clientCommunicatedAt: string | null;
  readonly clientRespondedAt: string | null;
  readonly clientResponseNote: string | null;
}

export interface InsertMatterEstimateRevisionInput {
  readonly id?: string;
  readonly matterId: string;
  readonly versionNumber: number;
  readonly status: EstimateRevisionStatus;
  readonly sourceKind: EstimateRevisionSourceKind;
  readonly workBasis: MatterEstimateWorkBasis | null;
  readonly feeEstimateExVatPence: bigint | null;
  readonly agreedCapExVatPence: bigint | null;
  readonly disbursementsExVatPence: bigint | null;
  readonly vatRateBps: number | null;
  readonly feeVatPence: bigint | null;
  readonly disbursementsVatPence: bigint | null;
  readonly totalIncVatPence: bigint | null;
  readonly disbursementsSnapshot?: readonly Record<string, unknown>[];
  readonly reason?: string | null;
  readonly reasonCategory?: string | null;
  readonly migrationNote?: string | null;
  readonly recordedById?: string | null;
  readonly recordedAt?: string;
  readonly approvalStatus: EstimateRevisionApprovalStatus;
  readonly approvedById?: string | null;
  readonly approvedAt?: string | null;
  readonly approvalNote?: string | null;
  readonly clientAcceptanceStatus?: EstimateRevisionClientAcceptanceStatus;
  readonly clientCommunicatedAt?: string | null;
  readonly clientRespondedAt?: string | null;
  readonly clientResponseNote?: string | null;
}

interface DbMatterEstimateRevisionRow {
  tenant_id: string;
  id: string;
  matter_id: string;
  version_number: number | string;
  status: string;
  source_kind: string;
  work_basis: string | null;
  fee_estimate_ex_vat_pence: string | number | null;
  agreed_cap_ex_vat_pence: string | number | null;
  disbursements_ex_vat_pence: string | number | null;
  vat_rate_bps: number | string | null;
  fee_vat_pence: string | number | null;
  disbursements_vat_pence: string | number | null;
  total_inc_vat_pence: string | number | null;
  disbursements_snapshot_json: unknown;
  reason: string | null;
  reason_category: string | null;
  migration_note: string | null;
  recorded_by_id: string | null;
  recorded_at: Date | string;
  approval_status: string;
  approved_by_id: string | null;
  approved_at: Date | string | null;
  approval_note: string | null;
  superseded_by_revision_id: string | null;
  client_acceptance_status: string;
  client_communicated_at: Date | string | null;
  client_responded_at: Date | string | null;
  client_response_note: string | null;
}

function toBigIntOrNull(value: string | number | null | undefined): bigint | null {
  if (value === null || value === undefined || value === '') return null;
  return BigInt(value);
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapRevisionRow(
  row: DbMatterEstimateRevisionRow,
): MatterEstimateRevisionRecord {
  const snapshot = Array.isArray(row.disbursements_snapshot_json)
    ? (row.disbursements_snapshot_json as Record<string, unknown>[])
    : [];
  return {
    tenantId: row.tenant_id,
    id: row.id,
    matterId: row.matter_id,
    versionNumber: Number(row.version_number),
    status: row.status as EstimateRevisionStatus,
    sourceKind: row.source_kind as EstimateRevisionSourceKind,
    workBasis: (row.work_basis as MatterEstimateWorkBasis | null) ?? null,
    feeEstimateExVatPence: toBigIntOrNull(row.fee_estimate_ex_vat_pence),
    agreedCapExVatPence: toBigIntOrNull(row.agreed_cap_ex_vat_pence),
    disbursementsExVatPence: toBigIntOrNull(row.disbursements_ex_vat_pence),
    vatRateBps:
      row.vat_rate_bps === null || row.vat_rate_bps === undefined
        ? null
        : Number(row.vat_rate_bps),
    feeVatPence: toBigIntOrNull(row.fee_vat_pence),
    disbursementsVatPence: toBigIntOrNull(row.disbursements_vat_pence),
    totalIncVatPence: toBigIntOrNull(row.total_inc_vat_pence),
    disbursementsSnapshot: snapshot,
    reason: row.reason ?? null,
    reasonCategory: row.reason_category ?? null,
    migrationNote: row.migration_note ?? null,
    recordedById: row.recorded_by_id ?? null,
    recordedAt: toIsoOrNull(row.recorded_at) ?? new Date(0).toISOString(),
    approvalStatus: row.approval_status as EstimateRevisionApprovalStatus,
    approvedById: row.approved_by_id ?? null,
    approvedAt: toIsoOrNull(row.approved_at),
    approvalNote: row.approval_note ?? null,
    supersededByRevisionId: row.superseded_by_revision_id ?? null,
    clientAcceptanceStatus:
      row.client_acceptance_status as EstimateRevisionClientAcceptanceStatus,
    clientCommunicatedAt: toIsoOrNull(row.client_communicated_at),
    clientRespondedAt: toIsoOrNull(row.client_responded_at),
    clientResponseNote: row.client_response_note ?? null,
  };
}

/**
 * Tenant-scoped repository for immutable matter estimate revisions (`S2-07`, ADR 0047).
 * Callers must lock `public.matters FOR UPDATE` before locking or mutating revisions (`R1227`).
 */
export class TenantEstimateRevisionRepository extends TenantScopedRepository {
  private checkRow<T extends { tenant_id: string }>(
    ctx: TenantContext,
    row: T,
    entityName: string,
  ): T {
    this.assertRowTenant(ctx, row.tenant_id, entityName);
    return row;
  }

  public async allocateRevisionIdInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
  ): Promise<string> {
    assertTxTenantMatches(ctx);
    const seqRes = await tx.query<{ last_value: string | number }>(
      `INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
       VALUES ($1, 'EST', 1)
       ON CONFLICT (tenant_id, counter_key)
       DO UPDATE SET last_value = public.tenant_record_sequences.last_value + 1
       RETURNING last_value`,
      [ctx.tenantId],
    );
    const next = Number(seqRes.rows[0]?.last_value ?? 1);
    return `EST-${String(next).padStart(6, '0')}`;
  }

  public async nextVersionNumberInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    matterId: string,
  ): Promise<number> {
    assertTxTenantMatches(ctx);
    const res = await tx.query<{ next_ver: string | number }>(
      `SELECT COALESCE(MAX(version_number), 0) + 1 AS next_ver
         FROM public.matter_estimate_revisions
        WHERE tenant_id = $1 AND matter_id = $2`,
      [ctx.tenantId, matterId],
    );
    return Number(res.rows[0]?.next_ver ?? 1);
  }

  public async listRevisionsForMatterInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    matterId: string,
  ): Promise<MatterEstimateRevisionRecord[]> {
    assertTxTenantMatches(ctx);
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `SELECT *
         FROM public.matter_estimate_revisions
        WHERE tenant_id = $1 AND matter_id = $2
        ORDER BY version_number DESC, id DESC`,
      [ctx.tenantId, matterId],
    );
    return res.rows.map((r) =>
      mapRevisionRow(this.checkRow(ctx, r, 'estimateRevision.list')),
    );
  }

  public async listRevisionsForMatter(
    ctx: TenantContext,
    matterId: string,
  ): Promise<MatterEstimateRevisionRecord[]> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.listRevisionsForMatterInTx(ctx, tx, matterId),
    );
  }

  public async getRevisionByIdInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    revisionId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<MatterEstimateRevisionRecord | null> {
    assertTxTenantMatches(ctx);
    const lock = options?.forUpdate ? 'FOR UPDATE' : '';
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `SELECT *
         FROM public.matter_estimate_revisions
        WHERE tenant_id = $1 AND id = $2
        LIMIT 1
        ${lock}`,
      [ctx.tenantId, revisionId],
    );
    const row = res.rows[0];
    if (!row) return null;
    return mapRevisionRow(this.checkRow(ctx, row, 'estimateRevision.get'));
  }

  public async getActiveRevisionsForMatterIdsInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    matterIds: readonly string[],
  ): Promise<Map<string, MatterEstimateRevisionRecord>> {
    assertTxTenantMatches(ctx);
    const map = new Map<string, MatterEstimateRevisionRecord>();
    const ids = [...new Set(matterIds.filter(Boolean))];
    if (ids.length === 0) return map;
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `SELECT *
         FROM public.matter_estimate_revisions
        WHERE tenant_id = $1
          AND matter_id = ANY($2::text[])
          AND status = 'active'`,
      [ctx.tenantId, ids],
    );
    for (const raw of res.rows) {
      const rec = mapRevisionRow(
        this.checkRow(ctx, raw, 'estimateRevision.getActiveBatch'),
      );
      map.set(rec.matterId, rec);
    }
    return map;
  }

  public async getActiveRevisionsForMatterIds(
    ctx: TenantContext,
    matterIds: readonly string[],
  ): Promise<Map<string, MatterEstimateRevisionRecord>> {
    const ids = [...new Set(matterIds.filter(Boolean))];
    if (ids.length === 0) return new Map();
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.getActiveRevisionsForMatterIdsInTx(ctx, tx, ids),
    );
  }

  public async insertRevisionInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: InsertMatterEstimateRevisionInput,
  ): Promise<MatterEstimateRevisionRecord> {
    assertTxTenantMatches(ctx);
    const id = input.id ?? (await this.allocateRevisionIdInTx(ctx, tx));
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `INSERT INTO public.matter_estimate_revisions (
         tenant_id, id, matter_id, version_number, status, source_kind,
         work_basis,
         fee_estimate_ex_vat_pence, agreed_cap_ex_vat_pence, disbursements_ex_vat_pence,
         vat_rate_bps, fee_vat_pence, disbursements_vat_pence, total_inc_vat_pence,
         disbursements_snapshot_json,
         reason, reason_category, migration_note, recorded_by_id, recorded_at,
         approval_status, approved_by_id, approved_at, approval_note,
         client_acceptance_status, client_communicated_at, client_responded_at, client_response_note
       ) VALUES (
         $1, $2, $3, $4::int, $5, $6,
         $7,
         $8::bigint, $9::bigint, $10::bigint,
         $11::int, $12::bigint, $13::bigint, $14::bigint,
         $15::jsonb,
         $16, $17, $18, $19, COALESCE($20::timestamptz, NOW()),
         $21, $22, $23::timestamptz, $24,
         $25, $26::timestamptz, $27::timestamptz, $28
       )
       RETURNING *`,
      [
        ctx.tenantId,
        id,
        input.matterId,
        input.versionNumber,
        input.status,
        input.sourceKind,
        input.workBasis,
        input.feeEstimateExVatPence !== null
          ? input.feeEstimateExVatPence.toString()
          : null,
        input.agreedCapExVatPence !== null
          ? input.agreedCapExVatPence.toString()
          : null,
        input.disbursementsExVatPence !== null
          ? input.disbursementsExVatPence.toString()
          : null,
        input.vatRateBps,
        input.feeVatPence !== null ? input.feeVatPence.toString() : null,
        input.disbursementsVatPence !== null
          ? input.disbursementsVatPence.toString()
          : null,
        input.totalIncVatPence !== null
          ? input.totalIncVatPence.toString()
          : null,
        JSON.stringify(input.disbursementsSnapshot ?? []),
        input.reason ?? null,
        input.reasonCategory ?? null,
        input.migrationNote ?? null,
        input.recordedById ?? null,
        input.recordedAt ?? null,
        input.approvalStatus,
        input.approvedById ?? null,
        input.approvedAt ?? null,
        input.approvalNote ?? null,
        input.clientAcceptanceStatus ?? 'not_sent',
        input.clientCommunicatedAt ?? null,
        input.clientRespondedAt ?? null,
        input.clientResponseNote ?? null,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error('ESTIMATE_REVISION_INSERT_FAILED');
    }
    return mapRevisionRow(this.checkRow(ctx, row, 'estimateRevision.insert'));
  }

  public async fillMigratedMetadataInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: {
      readonly revisionId: string;
      readonly workBasis: MatterEstimateWorkBasis | null;
      readonly vatRateBps: number | null;
      readonly feeVatPence: bigint | null;
      readonly disbursementsVatPence: bigint | null;
      readonly totalIncVatPence: bigint | null;
    },
  ): Promise<MatterEstimateRevisionRecord> {
    assertTxTenantMatches(ctx);
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `UPDATE public.matter_estimate_revisions
          SET work_basis = COALESCE(work_basis, $3),
              vat_rate_bps = COALESCE(vat_rate_bps, $4::int),
              fee_vat_pence = COALESCE(fee_vat_pence, $5::bigint),
              disbursements_vat_pence = COALESCE(disbursements_vat_pence, $6::bigint),
              total_inc_vat_pence = COALESCE(total_inc_vat_pence, $7::bigint)
        WHERE tenant_id = $1 AND id = $2
        RETURNING *`,
      [
        ctx.tenantId,
        input.revisionId,
        input.workBasis,
        input.vatRateBps,
        input.feeVatPence !== null ? input.feeVatPence.toString() : null,
        input.disbursementsVatPence !== null
          ? input.disbursementsVatPence.toString()
          : null,
        input.totalIncVatPence !== null
          ? input.totalIncVatPence.toString()
          : null,
      ],
    );
    const row = res.rows[0];
    if (!row) throw new Error('ESTIMATE_REVISION_NOT_FOUND');
    return mapRevisionRow(
      this.checkRow(ctx, row, 'estimateRevision.fillMigratedMetadata'),
    );
  }

  public async supersedeActiveRevisionInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: {
      readonly revisionId: string;
      readonly supersededByRevisionId: string;
    },
  ): Promise<MatterEstimateRevisionRecord> {
    assertTxTenantMatches(ctx);
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `UPDATE public.matter_estimate_revisions
          SET status = 'superseded',
              superseded_by_revision_id = $3
        WHERE tenant_id = $1 AND id = $2 AND status = 'active'
        RETURNING *`,
      [ctx.tenantId, input.revisionId, input.supersededByRevisionId],
    );
    const row = res.rows[0];
    if (!row) throw new Error('ESTIMATE_REVISION_SUPERSEDE_FAILED');
    return mapRevisionRow(
      this.checkRow(ctx, row, 'estimateRevision.supersede'),
    );
  }

  public async withdrawWaitingRevisionInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    revisionId: string,
  ): Promise<MatterEstimateRevisionRecord> {
    assertTxTenantMatches(ctx);
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `UPDATE public.matter_estimate_revisions
          SET status = 'withdrawn'
        WHERE tenant_id = $1
          AND id = $2
          AND status IN ('pending_approval', 'pending_client_agreement')
        RETURNING *`,
      [ctx.tenantId, revisionId],
    );
    const row = res.rows[0];
    if (!row) throw new Error('ESTIMATE_REVISION_WITHDRAW_FAILED');
    return mapRevisionRow(this.checkRow(ctx, row, 'estimateRevision.withdraw'));
  }

  public async approvePendingRevisionInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: {
      readonly revisionId: string;
      readonly nextStatus: 'active' | 'pending_client_agreement';
      readonly approvedById: string;
      readonly approvedAtIso: string;
      readonly approvalNote: string | null;
      readonly clientAcceptanceStatus?: EstimateRevisionClientAcceptanceStatus;
    },
  ): Promise<MatterEstimateRevisionRecord> {
    assertTxTenantMatches(ctx);
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `UPDATE public.matter_estimate_revisions
          SET status = $3,
              approval_status = 'approved',
              approved_by_id = $4,
              approved_at = $5::timestamptz,
              approval_note = $6,
              client_acceptance_status = COALESCE($7, client_acceptance_status)
        WHERE tenant_id = $1 AND id = $2 AND status = 'pending_approval'
        RETURNING *`,
      [
        ctx.tenantId,
        input.revisionId,
        input.nextStatus,
        input.approvedById,
        input.approvedAtIso,
        input.approvalNote,
        input.clientAcceptanceStatus ?? null,
      ],
    );
    const row = res.rows[0];
    if (!row) throw new Error('ESTIMATE_REVISION_APPROVE_FAILED');
    return mapRevisionRow(this.checkRow(ctx, row, 'estimateRevision.approve'));
  }

  public async rejectPendingRevisionInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: {
      readonly revisionId: string;
      readonly approvedById: string;
      readonly approvedAtIso: string;
      readonly approvalNote: string;
    },
  ): Promise<MatterEstimateRevisionRecord> {
    assertTxTenantMatches(ctx);
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `UPDATE public.matter_estimate_revisions
          SET status = 'rejected',
              approval_status = 'rejected',
              approved_by_id = $3,
              approved_at = $4::timestamptz,
              approval_note = $5
        WHERE tenant_id = $1 AND id = $2 AND status = 'pending_approval'
        RETURNING *`,
      [
        ctx.tenantId,
        input.revisionId,
        input.approvedById,
        input.approvedAtIso,
        input.approvalNote,
      ],
    );
    const row = res.rows[0];
    if (!row) throw new Error('ESTIMATE_REVISION_REJECT_FAILED');
    return mapRevisionRow(this.checkRow(ctx, row, 'estimateRevision.reject'));
  }

  public async approveActiveRevisionOnceInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: {
      readonly revisionId: string;
      readonly approvedById: string;
      readonly approvedAtIso: string;
      readonly approvalNote: string | null;
    },
  ): Promise<MatterEstimateRevisionRecord> {
    assertTxTenantMatches(ctx);
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `UPDATE public.matter_estimate_revisions
          SET approval_status = 'approved',
              approved_by_id = $3,
              approved_at = $4::timestamptz,
              approval_note = $5
        WHERE tenant_id = $1
          AND id = $2
          AND status = 'active'
          AND approval_status IN ('not_required', 'pending')
        RETURNING *`,
      [
        ctx.tenantId,
        input.revisionId,
        input.approvedById,
        input.approvedAtIso,
        input.approvalNote,
      ],
    );
    const row = res.rows[0];
    if (!row) throw new Error('ESTIMATE_REVISION_ACTIVE_APPROVE_FAILED');
    return mapRevisionRow(
      this.checkRow(ctx, row, 'estimateRevision.approveActiveOnce'),
    );
  }

  public async recordClientDecisionOnPendingInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: {
      readonly revisionId: string;
      readonly accepted: boolean;
      readonly respondedAtIso: string;
      readonly note: string | null;
    },
  ): Promise<MatterEstimateRevisionRecord> {
    assertTxTenantMatches(ctx);
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `UPDATE public.matter_estimate_revisions
          SET status = $3,
              client_acceptance_status = $4,
              client_responded_at = $5::timestamptz,
              client_response_note = $6
        WHERE tenant_id = $1
          AND id = $2
          AND status = 'pending_client_agreement'
        RETURNING *`,
      [
        ctx.tenantId,
        input.revisionId,
        input.accepted ? 'active' : 'rejected',
        input.accepted ? 'accepted' : 'declined',
        input.respondedAtIso,
        input.note,
      ],
    );
    const row = res.rows[0];
    if (!row) throw new Error('ESTIMATE_REVISION_CLIENT_DECISION_FAILED');
    return mapRevisionRow(
      this.checkRow(ctx, row, 'estimateRevision.clientDecision'),
    );
  }

  public async recordClientResponseOnActiveInTx(
    ctx: TenantContext,
    tx: TenantSqlClient,
    input: {
      readonly revisionId: string;
      readonly status: EstimateRevisionClientAcceptanceStatus;
      readonly respondedAtIso: string;
      readonly note: string | null;
    },
  ): Promise<MatterEstimateRevisionRecord> {
    assertTxTenantMatches(ctx);
    const res = await tx.query<DbMatterEstimateRevisionRow>(
      `UPDATE public.matter_estimate_revisions
          SET client_acceptance_status = $3,
              client_responded_at = $4::timestamptz,
              client_response_note = $5
        WHERE tenant_id = $1 AND id = $2 AND status = 'active'
        RETURNING *`,
      [
        ctx.tenantId,
        input.revisionId,
        input.status,
        input.respondedAtIso,
        input.note,
      ],
    );
    const row = res.rows[0];
    if (!row) throw new Error('ESTIMATE_REVISION_CLIENT_RESPONSE_FAILED');
    return mapRevisionRow(
      this.checkRow(ctx, row, 'estimateRevision.clientResponse'),
    );
  }

  /**
   * Calls the non-live-only `SECURITY DEFINER` reset function (`0038`) to clear
   * `matter_estimate_revisions` before deleting `matters` in demo resets / test teardown.
   */
  public async resetNonLiveEstimateRevisions(ctx: TenantContext): Promise<void> {
    await this.withTenantTransaction(ctx, async (tx) => {
      const regRes = await tx.query<{ reg: string | null }>(
        "SELECT to_regprocedure('public.reset_non_live_estimate_revisions(text)')::text AS reg",
      );
      if (!regRes.rows[0]?.reg) {
        return;
      }
      await tx.query(
        'SELECT public.reset_non_live_estimate_revisions($1)',
        [ctx.tenantId],
      );
    });
  }
}
