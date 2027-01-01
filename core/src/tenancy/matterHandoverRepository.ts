/**
 * Tenant-scoped matter handover repository (`core/src/tenancy/matterHandoverRepository.ts`).
 *
 * Implements ADR 0046 (`S2-06a` / `S2-06b`):
 * - Interactive and leaver handover headers (`public.matter_handovers`) and ledger items
 *   (`public.matter_handover_items`) inside the authenticated tenant's PostgreSQL database.
 * - Strict `assertRowTenant` forgery verification on every query.
 * - Deterministic lock-order helpers (`matters` -> `matter_handovers` -> linked records
 *   in ascending `id` order) used by `matterHandoverServices.ts` without needing
 *   `includeRestricted: true` bypasses.
 * - Zero-cycle in-TX proposal cancellation helper (`cancelOpenHandoverProposalAndCloseTaskInTx`)
 *   reused by barrier updates, closure hooks, leaver hooks, and person merge.
 */

import { randomUUID } from 'node:crypto';
import type {
  MatterHandoverItemOutcome,
  MatterHandoverItemRecord,
  MatterHandoverItemRecordType,
  MatterHandoverKind,
  MatterHandoverRecord,
  MatterHandoverRoleKey,
  MatterHandoverStatus,
  TenantContext,
} from '../api/index';
import { TenantAuditRepository } from './auditRepository';
import {
  TenantScopedRepository,
  type TenantSqlClient,
} from './tenantScopedRepository';

export const MATTER_HAS_HANDOVER_RECORDS_CODE = 'MATTER_HAS_HANDOVER_RECORDS';
export const PERSON_HAS_HANDOVER_RECORDS_CODE = 'PERSON_HAS_HANDOVER_RECORDS';
export const HANDOVER_CONFLICT_CODE = 'HANDOVER_CONFLICT';

export const OPEN_TASK_STATUSES_FOR_HANDOVER = [
  'To do',
  'In progress',
  'Waiting',
] as const;

export const OPEN_QUOTE_STATUSES_FOR_HANDOVER = [
  'Draft',
  'Sent',
  'Follow-up due',
] as const;

export const OPEN_KEY_DATE_STATUSES_FOR_HANDOVER = [
  'provisional',
  'awaiting_verification',
  'confirmed',
] as const;

interface DbHandoverRow {
  tenant_id: string;
  id: string;
  kind: string;
  matter_id: string | null;
  from_person_id: string;
  to_person_id: string;
  undertakings_to_person_id: string | null;
  roles_to_transfer_json: unknown;
  move_team_membership: boolean;
  handover_note: string | null;
  status: string;
  proposed_by_id: string;
  proposed_at: Date | string;
  decided_by_id: string | null;
  decided_at: Date | string | null;
  decision_note: string | null;
  acceptance_task_id: string | null;
  confirmation_task_id: string | null;
  confirmed_at: Date | string | null;
  confirmed_by_id: string | null;
  row_version: number;
  updated_at: Date | string;
}

interface DbHandoverItemRow {
  tenant_id: string;
  id: string;
  handover_id: string;
  record_type: string;
  record_id: string;
  field_key: string;
  outcome: string;
  occurred_at: Date | string;
}

export interface LockedMatterHandoverRow {
  readonly tenantId: string;
  readonly id: string;
  readonly matterNumber: string;
  readonly title: string;
  readonly clientType: string;
  readonly clientId: string;
  readonly additionalClientIds: readonly string[];
  readonly departmentId: string | null;
  readonly teamId: string | null;
  readonly practiceAreaId: string;
  readonly workTypeSubcategoryId: string;
  readonly statusId: string;
  readonly responsiblePartnerId: string | null;
  readonly supervisingPartnerId: string | null;
  readonly leadFeeEarnerId: string | null;
  readonly isStaffMatter: boolean;
  readonly hasEthicalWall: boolean;
  readonly restrictedAccessUserIds: readonly string[];
  readonly rowVersion: number;
  readonly openingRecordJson: Record<string, unknown>;
  readonly fieldsJson: Record<string, unknown>;
}

export interface LockedTaskForHandoverRow {
  readonly tenantId: string;
  readonly id: string;
  readonly status: string;
  readonly autoTrigger: string | null;
  readonly assignedPersonId: string | null;
  readonly assignedPersonIds: readonly string[];
  readonly linkedRecords: readonly { readonly recordType: string; readonly recordId: string }[];
  readonly profileJson: Record<string, unknown>;
}

export interface LockedQuoteForHandoverRow {
  readonly tenantId: string;
  readonly id: string;
  readonly status: string;
  readonly convertedMatterId: string | null;
  readonly preparedById: string | null;
  readonly clientPersonId: string | null;
  readonly clientOrganisationId: string | null;
  readonly profileJson: Record<string, unknown>;
}

export interface LockedKeyDateForHandoverRow {
  readonly tenantId: string;
  readonly id: string;
  readonly matterId: string | null;
  readonly status: string;
  readonly responsiblePersonIds: readonly string[];
  readonly version: number;
}

export interface LockedRegisterRecordForHandoverRow {
  readonly tenantId: string;
  readonly id: string;
  readonly registerTypeKey: string;
  readonly status: string;
  readonly matterId: string | null;
  readonly personId: string | null;
  readonly organisationId: string | null;
  readonly ownerId: string | null;
  readonly assignedApproverId: string | null;
  readonly rowVersion: number;
}

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function toNullableIsoString(val: Date | string | null | undefined): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

function isObjectRecord(val: unknown): val is Record<string, unknown> {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function parseRolesJson(raw: unknown): MatterHandoverRoleKey[] {
  if (!Array.isArray(raw)) return [];
  const allowed = new Set<MatterHandoverRoleKey>([
    'leadFeeEarner',
    'responsiblePartner',
    'supervisingPartner',
  ]);
  const out: MatterHandoverRoleKey[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && allowed.has(item as MatterHandoverRoleKey)) {
      const key = item as MatterHandoverRoleKey;
      if (!out.includes(key)) out.push(key);
    }
  }
  return out;
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      out.push(item.trim());
    }
  }
  return out;
}

function mapHandoverRow(row: DbHandoverRow): MatterHandoverRecord {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    kind: row.kind as MatterHandoverKind,
    matterId: row.matter_id,
    fromPersonId: row.from_person_id,
    toPersonId: row.to_person_id,
    undertakingsToPersonId: row.undertakings_to_person_id,
    rolesToTransfer: parseRolesJson(row.roles_to_transfer_json),
    moveTeamMembership: Boolean(row.move_team_membership),
    handoverNote: row.handover_note,
    status: row.status as MatterHandoverStatus,
    proposedById: row.proposed_by_id,
    proposedAt: toIsoString(row.proposed_at),
    decidedById: row.decided_by_id,
    decidedAt: toNullableIsoString(row.decided_at),
    decisionNote: row.decision_note,
    acceptanceTaskId: row.acceptance_task_id,
    confirmationTaskId: row.confirmation_task_id,
    confirmedAt: toNullableIsoString(row.confirmed_at),
    confirmedById: row.confirmed_by_id,
    rowVersion: Number(row.row_version),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapHandoverItemRow(row: DbHandoverItemRow): MatterHandoverItemRecord {
  return {
    tenantId: row.tenant_id,
    id: row.id,
    handoverId: row.handover_id,
    recordType: row.record_type as MatterHandoverItemRecordType,
    recordId: row.record_id,
    fieldKey: row.field_key,
    outcome: row.outcome as MatterHandoverItemOutcome,
    occurredAt: toIsoString(row.occurred_at),
  };
}

export class TenantMatterHandoverRepository extends TenantScopedRepository {
  private readonly auditRepo: TenantAuditRepository;

  public constructor() {
    super();
    this.auditRepo = new TenantAuditRepository({ poolManager: this.explicitPoolManager });
  }

  public async allocateNextHandoverIdInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
  ): Promise<string> {
    const seqRes = await tx.query<{ last_value: string }>(
      `INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
       VALUES ($1, 'HO', 1)
       ON CONFLICT (tenant_id, counter_key)
       DO UPDATE SET last_value = public.tenant_record_sequences.last_value + 1
       RETURNING last_value::text AS last_value`,
      [ctx.tenantId],
    );
    const nextNum = Number(seqRes.rows[0]?.last_value ?? '1') || 1;
    return `HO-${String(nextNum).padStart(6, '0')}`;
  }

  public async createHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    input: {
      readonly id?: string;
      readonly kind: MatterHandoverKind;
      readonly matterId: string | null;
      readonly fromPersonId: string;
      readonly toPersonId: string;
      readonly undertakingsToPersonId?: string | null;
      readonly rolesToTransfer: readonly MatterHandoverRoleKey[];
      readonly moveTeamMembership: boolean;
      readonly handoverNote?: string | null;
      readonly status: MatterHandoverStatus;
      readonly proposedById: string;
      readonly proposedAt?: string;
      readonly decidedById?: string | null;
      readonly decidedAt?: string | null;
      readonly decisionNote?: string | null;
      readonly acceptanceTaskId?: string | null;
      readonly confirmationTaskId?: string | null;
    },
  ): Promise<MatterHandoverRecord> {
    const id = input.id?.trim() || (await this.allocateNextHandoverIdInTx(tx, ctx));
    const proposedAt = input.proposedAt ?? new Date().toISOString();
    const res = await tx.query<DbHandoverRow>(
      `INSERT INTO public.matter_handovers (
         tenant_id, id, kind, matter_id, from_person_id, to_person_id,
         undertakings_to_person_id, roles_to_transfer_json, move_team_membership,
         handover_note, status, proposed_by_id, proposed_at,
         decided_by_id, decided_at, decision_note,
         acceptance_task_id, confirmation_task_id, row_version, updated_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8::jsonb, $9,
         $10, $11, $12, $13::timestamptz,
         $14, $15::timestamptz, $16,
         $17, $18, 1, $13::timestamptz
       )
       RETURNING *`,
      [
        ctx.tenantId,
        id,
        input.kind,
        input.matterId,
        input.fromPersonId,
        input.toPersonId,
        input.undertakingsToPersonId ?? null,
        JSON.stringify(Array.from(new Set(input.rolesToTransfer))),
        input.moveTeamMembership,
        input.kind === 'interactive' ? (input.handoverNote ?? null) : null,
        input.status,
        input.proposedById,
        proposedAt,
        input.decidedById ?? null,
        input.decidedAt ?? null,
        input.decisionNote ?? null,
        input.acceptanceTaskId ?? null,
        input.confirmationTaskId ?? null,
      ],
    );
    const row = res.rows[0];
    this.assertRowTenant(ctx, row.tenant_id, 'MatterHandover');
    return mapHandoverRow(row);
  }

  public async getHandoverById(
    ctx: TenantContext,
    handoverId: string,
  ): Promise<MatterHandoverRecord | null> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.getHandoverByIdInTx(tx, ctx, handoverId),
    );
  }

  public async getHandoverByIdInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    handoverId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<MatterHandoverRecord | null> {
    const res = await tx.query<DbHandoverRow>(
      `SELECT *
         FROM public.matter_handovers
        WHERE tenant_id = $1 AND id = $2${options?.forUpdate ? ' FOR UPDATE' : ''}`,
      [ctx.tenantId, handoverId],
    );
    const row = res.rows[0];
    if (!row) return null;
    this.assertRowTenant(ctx, row.tenant_id, 'MatterHandover');
    return mapHandoverRow(row);
  }

  public async getOpenProposalForMatter(
    ctx: TenantContext,
    matterId: string,
  ): Promise<MatterHandoverRecord | null> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.getOpenProposalForMatterInTx(tx, ctx, matterId),
    );
  }

  public async getOpenProposalForMatterInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<MatterHandoverRecord | null> {
    const res = await tx.query<DbHandoverRow>(
      `SELECT *
         FROM public.matter_handovers
        WHERE tenant_id = $1
          AND matter_id = $2
          AND status = 'proposed'
        ORDER BY id ASC
        LIMIT 1${options?.forUpdate ? ' FOR UPDATE' : ''}`,
      [ctx.tenantId, matterId],
    );
    const row = res.rows[0];
    if (!row) return null;
    this.assertRowTenant(ctx, row.tenant_id, 'MatterHandover');
    return mapHandoverRow(row);
  }

  public async listHandoversForMatter(
    ctx: TenantContext,
    matterId: string,
  ): Promise<MatterHandoverRecord[]> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.listHandoversForMatterInTx(tx, ctx, matterId),
    );
  }

  public async listHandoversForMatterInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<MatterHandoverRecord[]> {
    const res = await tx.query<DbHandoverRow>(
      `SELECT *
         FROM public.matter_handovers
        WHERE tenant_id = $1 AND matter_id = $2
        ORDER BY proposed_at DESC, id DESC${options?.forUpdate ? ' FOR UPDATE' : ''}`,
      [ctx.tenantId, matterId],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'MatterHandover');
      return mapHandoverRow(row);
    });
  }

  public async listOpenProposalsForMattersInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterIds: readonly string[],
  ): Promise<MatterHandoverRecord[]> {
    const cleanIds = Array.from(
      new Set(matterIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (cleanIds.length === 0) return [];
    const res = await tx.query<DbHandoverRow>(
      `SELECT *
         FROM public.matter_handovers
        WHERE tenant_id = $1
          AND matter_id = ANY($2::text[])
          AND status = 'proposed'
        ORDER BY matter_id ASC, id ASC
        FOR UPDATE`,
      [ctx.tenantId, cleanIds],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'MatterHandover');
      return mapHandoverRow(row);
    });
  }

  public async listOpenProposalsForPersonInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    personId: string,
  ): Promise<MatterHandoverRecord[]> {
    const res = await tx.query<DbHandoverRow>(
      `SELECT *
         FROM public.matter_handovers
        WHERE tenant_id = $1
          AND status = 'proposed'
          AND (from_person_id = $2 OR to_person_id = $2)
        ORDER BY matter_id ASC NULLS LAST, id ASC
        FOR UPDATE`,
      [ctx.tenantId, personId],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'MatterHandover');
      return mapHandoverRow(row);
    });
  }

  public async getHandoverByAcceptanceTaskId(
    ctx: TenantContext,
    taskId: string,
  ): Promise<MatterHandoverRecord | null> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<DbHandoverRow>(
        `SELECT *
           FROM public.matter_handovers
          WHERE tenant_id = $1
            AND acceptance_task_id = $2
          LIMIT 1`,
        [ctx.tenantId, taskId],
      );
      const row = res.rows[0];
      if (!row) return null;
      this.assertRowTenant(ctx, row.tenant_id, 'MatterHandover');
      return mapHandoverRow(row);
    });
  }

  public async updateHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly handoverId: string;
      readonly expectedRowVersion?: number;
      readonly status?: MatterHandoverStatus;
      readonly decidedById?: string | null;
      readonly decidedAt?: string | null;
      readonly decisionNote?: string | null;
      readonly acceptanceTaskId?: string | null;
      readonly confirmationTaskId?: string | null;
      readonly confirmedAt?: string | null;
      readonly confirmedById?: string | null;
      readonly nowIso?: string;
    },
  ): Promise<MatterHandoverRecord> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const sets: string[] = [
      'row_version = row_version + 1',
      'updated_at = $3::timestamptz',
    ];
    const values: unknown[] = [ctx.tenantId, params.handoverId, nowIso];
    let pIdx = 4;

    if (params.status !== undefined) {
      sets.push(`status = $${pIdx++}`);
      values.push(params.status);
    }
    if (params.decidedById !== undefined) {
      sets.push(`decided_by_id = $${pIdx++}`);
      values.push(params.decidedById);
    }
    if (params.decidedAt !== undefined) {
      sets.push(`decided_at = $${pIdx++}::timestamptz`);
      values.push(params.decidedAt);
    }
    if (params.decisionNote !== undefined) {
      sets.push(`decision_note = $${pIdx++}`);
      values.push(params.decisionNote);
    }
    if (params.acceptanceTaskId !== undefined) {
      sets.push(`acceptance_task_id = $${pIdx++}`);
      values.push(params.acceptanceTaskId);
    }
    if (params.confirmationTaskId !== undefined) {
      sets.push(`confirmation_task_id = $${pIdx++}`);
      values.push(params.confirmationTaskId);
    }
    if (params.confirmedAt !== undefined) {
      sets.push(`confirmed_at = $${pIdx++}::timestamptz`);
      values.push(params.confirmedAt);
    }
    if (params.confirmedById !== undefined) {
      sets.push(`confirmed_by_id = $${pIdx++}`);
      values.push(params.confirmedById);
    }

    let whereExtra = '';
    if (params.expectedRowVersion !== undefined) {
      whereExtra = ` AND row_version = $${pIdx++}`;
      values.push(params.expectedRowVersion);
    }

    const res = await tx.query<DbHandoverRow>(
      `UPDATE public.matter_handovers
          SET ${sets.join(', ')}
        WHERE tenant_id = $1 AND id = $2${whereExtra}
        RETURNING *`,
      values,
    );
    const row = res.rows[0];
    if (!row) {
      const err = new Error(
        'This handover was updated by another request. Please refresh and try again.',
      ) as Error & { code: string };
      err.code = HANDOVER_CONFLICT_CODE;
      throw err;
    }
    this.assertRowTenant(ctx, row.tenant_id, 'MatterHandover');
    return mapHandoverRow(row);
  }

  public async insertHandoverItemsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    handoverId: string,
    items: readonly {
      readonly recordType: MatterHandoverItemRecordType;
      readonly recordId: string;
      readonly fieldKey: string;
      readonly outcome: MatterHandoverItemOutcome;
      readonly occurredAt?: string;
    }[],
  ): Promise<MatterHandoverItemRecord[]> {
    if (items.length === 0) return [];
    const inserted: MatterHandoverItemRecord[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const id = `HOI-${randomUUID()}`;
      const occurredAt = item.occurredAt ?? new Date().toISOString();
      const res = await tx.query<DbHandoverItemRow>(
        `INSERT INTO public.matter_handover_items (
           tenant_id, id, handover_id, record_type, record_id, field_key, outcome, occurred_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8::timestamptz
         )
         ON CONFLICT (tenant_id, id) DO NOTHING
         RETURNING *`,
        [
          ctx.tenantId,
          id,
          handoverId,
          item.recordType,
          item.recordId,
          item.fieldKey,
          item.outcome,
          occurredAt,
        ],
      );
      const row = res.rows[0];
      if (row) {
        this.assertRowTenant(ctx, row.tenant_id, 'MatterHandoverItem');
        inserted.push(mapHandoverItemRow(row));
      }
    }
    return inserted;
  }

  public async listHandoverItems(
    ctx: TenantContext,
    handoverId: string,
  ): Promise<MatterHandoverItemRecord[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<DbHandoverItemRow>(
        `SELECT *
           FROM public.matter_handover_items
          WHERE tenant_id = $1 AND handover_id = $2
          ORDER BY occurred_at ASC, id ASC`,
        [ctx.tenantId, handoverId],
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'MatterHandoverItem');
        return mapHandoverItemRow(row);
      });
    });
  }

  public async listHandoverItemsForHandovers(
    ctx: TenantContext,
    handoverIds: readonly string[],
  ): Promise<Map<string, MatterHandoverItemRecord[]>> {
    const cleanIds = Array.from(
      new Set(handoverIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (cleanIds.length === 0) return new Map();
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.listHandoverItemsForHandoversInTx(tx, ctx, cleanIds),
    );
  }

  public async listHandoverItemsForHandoversInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    handoverIds: readonly string[],
  ): Promise<Map<string, MatterHandoverItemRecord[]>> {
    const map = new Map<string, MatterHandoverItemRecord[]>();
    const cleanIds = Array.from(
      new Set(handoverIds.map((id) => id.trim()).filter(Boolean)),
    );
    if (cleanIds.length === 0) return map;
    const res = await tx.query<DbHandoverItemRow>(
      `SELECT *
         FROM public.matter_handover_items
        WHERE tenant_id = $1 AND handover_id = ANY($2::text[])
        ORDER BY handover_id ASC, occurred_at ASC, id ASC`,
      [ctx.tenantId, cleanIds],
    );
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'MatterHandoverItem');
      const item = mapHandoverItemRow(row);
      const list = map.get(item.handoverId) ?? [];
      list.push(item);
      map.set(item.handoverId, list);
    }
    return map;
  }

  public async hasHandoversForMatterInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
  ): Promise<boolean> {
    const res = await tx.query<{ exists_flag: number }>(
      `SELECT 1 AS exists_flag
         FROM public.matter_handovers
        WHERE tenant_id = $1 AND matter_id = $2
        LIMIT 1`,
      [ctx.tenantId, matterId],
    );
    return res.rows.length > 0;
  }

  public async hasHandoversForPersonInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    personId: string,
  ): Promise<boolean> {
    const res = await tx.query<{ exists_flag: number }>(
      `SELECT 1 AS exists_flag
         FROM public.matter_handovers
        WHERE tenant_id = $1
          AND (
            from_person_id = $2
            OR to_person_id = $2
            OR undertakings_to_person_id = $2
            OR proposed_by_id = $2
            OR decided_by_id = $2
            OR confirmed_by_id = $2
          )
        LIMIT 1`,
      [ctx.tenantId, personId],
    );
    return res.rows.length > 0;
  }

  public async lockMatterRowForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<LockedMatterHandoverRow | null> {
    const lockSql = options?.forUpdate === false ? '' : ' FOR UPDATE';
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      matter_number: string;
      title: string;
      client_type: string;
      client_id: string;
      additional_client_ids_json: unknown;
      department_id: string | null;
      team_id: string | null;
      practice_area_id: string;
      work_type_subcategory_id: string;
      status_id: string;
      responsible_partner_id: string | null;
      supervisor_id: string | null;
      responsible_fee_earner_id: string | null;
      is_staff_matter: boolean;
      has_ethical_wall: boolean;
      restricted_access_user_ids_json: unknown;
      row_version: number;
      opening_record_json: unknown;
      fields_json: unknown;
    }>(
      `SELECT tenant_id, id, matter_number, title, client_type, client_id,
              additional_client_ids_json, department_id, team_id,
              practice_area_id, work_type_subcategory_id, status_id,
              responsible_partner_id, supervisor_id, responsible_fee_earner_id,
              is_staff_matter, has_ethical_wall, restricted_access_user_ids_json,
              row_version, opening_record_json, fields_json
         FROM public.matters
        WHERE tenant_id = $1 AND id = $2${lockSql}`,
      [ctx.tenantId, matterId],
    );
    const row = res.rows[0];
    if (!row) return null;
    this.assertRowTenant(ctx, row.tenant_id, 'Matter');
    return {
      tenantId: row.tenant_id,
      id: row.id,
      matterNumber: row.matter_number ?? '',
      title: row.title ?? '',
      clientType: row.client_type ?? 'organisation',
      clientId: row.client_id ?? '',
      additionalClientIds: parseStringArray(row.additional_client_ids_json),
      departmentId: row.department_id,
      teamId: row.team_id,
      practiceAreaId: row.practice_area_id ?? '',
      workTypeSubcategoryId: row.work_type_subcategory_id ?? '',
      statusId: row.status_id ?? '',
      responsiblePartnerId: row.responsible_partner_id,
      supervisingPartnerId: row.supervisor_id,
      leadFeeEarnerId: row.responsible_fee_earner_id,
      isStaffMatter: Boolean(row.is_staff_matter),
      hasEthicalWall: Boolean(row.has_ethical_wall),
      restrictedAccessUserIds: parseStringArray(row.restricted_access_user_ids_json),
      rowVersion: Number(row.row_version ?? 1),
      openingRecordJson: isObjectRecord(row.opening_record_json)
        ? { ...row.opening_record_json }
        : {},
      fieldsJson: isObjectRecord(row.fields_json) ? { ...row.fields_json } : {},
    };
  }

  public async updateMatterOwnershipAndBumpVersionInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly matterId: string;
      readonly responsiblePartnerId: string | null;
      readonly supervisingPartnerId: string | null;
      readonly leadFeeEarnerId: string | null;
      readonly openingRecordJson: Record<string, unknown>;
      readonly fieldsJson: Record<string, unknown>;
      readonly nowIso: string;
    },
  ): Promise<{ readonly rowVersion: number }> {
    const res = await tx.query<{ tenant_id: string; row_version: number }>(
      `UPDATE public.matters
          SET responsible_partner_id = $3,
              supervisor_id = $4,
              responsible_fee_earner_id = $5,
              opening_record_json = $6::jsonb,
              fields_json = $7::jsonb,
              row_version = row_version + 1,
              updated_at = $8::timestamptz
        WHERE tenant_id = $1 AND id = $2
        RETURNING tenant_id, row_version`,
      [
        ctx.tenantId,
        params.matterId,
        params.responsiblePartnerId,
        params.supervisingPartnerId,
        params.leadFeeEarnerId,
        JSON.stringify(params.openingRecordJson),
        JSON.stringify(params.fieldsJson),
        params.nowIso,
      ],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error(`MATTER_NOT_FOUND: Matter "${params.matterId}" not found.`);
    }
    this.assertRowTenant(ctx, row.tenant_id, 'Matter');
    return { rowVersion: Number(row.row_version) };
  }

  public async lockOpenMatterTasksForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<LockedTaskForHandoverRow[]> {
    const lockSql = options?.forUpdate === false ? '' : ' FOR UPDATE OF t';
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      status: string;
      auto_trigger: string | null;
      assigned_person_id: string | null;
      assigned_person_ids_json: unknown;
      linked_records_json: unknown;
      profile_json: unknown;
    }>(
      `SELECT t.tenant_id, t.id, t.status, t.auto_trigger,
              t.assigned_person_id, t.assigned_person_ids_json,
              t.linked_records_json, t.profile_json
         FROM public.tasks t
        WHERE t.tenant_id = $1
          AND t.status = ANY($3::text[])
          AND (
            EXISTS (
              SELECT 1
                FROM public.task_linked_records tlr
               WHERE tlr.tenant_id = t.tenant_id
                 AND tlr.task_id = t.id
                 AND tlr.record_type = 'matter'
                 AND tlr.record_id = $2
            )
            OR t.linked_records_json @> jsonb_build_array(jsonb_build_object('recordType', 'matter', 'recordId', $2::text))
          )
        ORDER BY t.id ASC${lockSql}`,
      [ctx.tenantId, matterId, [...OPEN_TASK_STATUSES_FOR_HANDOVER]],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'Task');
      const profile = isObjectRecord(row.profile_json) ? { ...row.profile_json } : {};
      const autoTrigger =
        row.auto_trigger ??
        (typeof profile.autoTrigger === 'string' ? profile.autoTrigger : null);
      const linkedRecords: Array<{ recordType: string; recordId: string }> = [];
      if (Array.isArray(row.linked_records_json)) {
        for (const lr of row.linked_records_json) {
          if (lr && typeof lr === 'object' && !Array.isArray(lr)) {
            const rt = (lr as { recordType?: unknown }).recordType;
            const rid = (lr as { recordId?: unknown }).recordId;
            if (typeof rt === 'string' && typeof rid === 'string' && rt.trim() && rid.trim()) {
              linkedRecords.push({ recordType: rt.trim(), recordId: rid.trim() });
            }
          }
        }
      }
      return {
        tenantId: row.tenant_id,
        id: row.id,
        status: row.status,
        autoTrigger,
        assignedPersonId: row.assigned_person_id,
        assignedPersonIds: parseStringArray(row.assigned_person_ids_json),
        linkedRecords,
        profileJson: profile,
      };
    });
  }

  public async updateTaskAssigneesForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly taskId: string;
      readonly assignedPersonId: string | null;
      readonly assignedPersonIds: readonly string[];
      readonly profileJson: Record<string, unknown>;
      readonly actorId: string;
      readonly nowIso: string;
    },
  ): Promise<void> {
    const nextProfile = {
      ...params.profileJson,
      assignedPersonId: params.assignedPersonId,
      assignedPersonIds: [...params.assignedPersonIds],
      updatedById: params.actorId,
      updatedAt: params.nowIso,
    };
    await tx.query(
      `UPDATE public.tasks
          SET assigned_person_id = $3,
              assigned_person_ids_json = $4::jsonb,
              profile_json = $5::jsonb,
              updated_by_id = $6,
              updated_at = $7::timestamptz
        WHERE tenant_id = $1 AND id = $2`,
      [
        ctx.tenantId,
        params.taskId,
        params.assignedPersonId,
        JSON.stringify(params.assignedPersonIds),
        JSON.stringify(nextProfile),
        params.actorId,
        params.nowIso,
      ],
    );
  }

  public async lockOpenMatterQuotesForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<LockedQuoteForHandoverRow[]> {
    const lockSql = options?.forUpdate === false ? '' : ' FOR UPDATE';
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      status: string;
      converted_matter_id: string | null;
      prepared_by_id: string | null;
      client_person_id: string | null;
      client_organisation_id: string | null;
      profile_json: unknown;
    }>(
      `SELECT tenant_id, id, status, converted_matter_id, prepared_by_id,
              client_person_id, client_organisation_id, profile_json
         FROM public.quotes
        WHERE tenant_id = $1
          AND converted_matter_id = $2
          AND status = ANY($3::text[])
        ORDER BY id ASC${lockSql}`,
      [ctx.tenantId, matterId, [...OPEN_QUOTE_STATUSES_FOR_HANDOVER]],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'Quote');
      return {
        tenantId: row.tenant_id,
        id: row.id,
        status: row.status,
        convertedMatterId: row.converted_matter_id,
        preparedById: row.prepared_by_id,
        clientPersonId: row.client_person_id,
        clientOrganisationId: row.client_organisation_id,
        profileJson: isObjectRecord(row.profile_json) ? { ...row.profile_json } : {},
      };
    });
  }

  public async updateQuotePreparedByInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly quoteId: string;
      readonly preparedById: string;
      readonly profileJson: Record<string, unknown>;
      readonly nowIso: string;
    },
  ): Promise<void> {
    const nextProfile = {
      ...params.profileJson,
      feeEarnerId: params.preparedById,
      updatedAt: params.nowIso,
    };
    await tx.query(
      `UPDATE public.quotes
          SET prepared_by_id = $3,
              profile_json = $4::jsonb,
              updated_at = $5::timestamptz
        WHERE tenant_id = $1 AND id = $2`,
      [
        ctx.tenantId,
        params.quoteId,
        params.preparedById,
        JSON.stringify(nextProfile),
        params.nowIso,
      ],
    );
  }

  public async lockOpenMatterKeyDatesForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<LockedKeyDateForHandoverRow[]> {
    const lockSql = options?.forUpdate === false ? '' : ' FOR UPDATE';
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      matter_id: string | null;
      status: string;
      responsible_person_ids: unknown;
      version: number;
    }>(
      `SELECT tenant_id, id, matter_id, status, responsible_person_ids, version
         FROM public.key_dates
        WHERE tenant_id = $1
          AND matter_id = $2
          AND status = ANY($3::text[])
        ORDER BY id ASC${lockSql}`,
      [ctx.tenantId, matterId, [...OPEN_KEY_DATE_STATUSES_FOR_HANDOVER]],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'KeyDate');
      return {
        tenantId: row.tenant_id,
        id: row.id,
        matterId: row.matter_id,
        status: row.status,
        responsiblePersonIds: parseStringArray(row.responsible_person_ids),
        version: Number(row.version ?? 1),
      };
    });
  }

  public async updateKeyDateResponsiblePersonIdsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly keyDateId: string;
      readonly responsiblePersonIds: readonly string[];
      readonly actorId: string;
      readonly nowIso: string;
    },
  ): Promise<void> {
    await tx.query(
      `UPDATE public.key_dates
          SET responsible_person_ids = $3::jsonb,
              updated_by_id = $4,
              updated_at = $5::timestamptz,
              version = version + 1
        WHERE tenant_id = $1 AND id = $2`,
      [
        ctx.tenantId,
        params.keyDateId,
        JSON.stringify(params.responsiblePersonIds),
        params.actorId,
        params.nowIso,
      ],
    );
  }

  public async lockMatterRegisterRecordsForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<LockedRegisterRecordForHandoverRow[]> {
    const lockSql = options?.forUpdate === false ? '' : ' FOR UPDATE';
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      register_type_key: string;
      status: string;
      matter_id: string | null;
      person_id: string | null;
      organisation_id: string | null;
      owner_id: string | null;
      assigned_approver_id: string | null;
      row_version: number;
    }>(
      `SELECT tenant_id, id, register_type_key, status, matter_id,
              person_id, organisation_id, owner_id, assigned_approver_id, row_version
         FROM public.register_records
        WHERE tenant_id = $1
          AND matter_id = $2
        ORDER BY id ASC${lockSql}`,
      [ctx.tenantId, matterId],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'RegisterRecord');
      return {
        tenantId: row.tenant_id,
        id: row.id,
        registerTypeKey: row.register_type_key,
        status: row.status,
        matterId: row.matter_id,
        personId: row.person_id,
        organisationId: row.organisation_id,
        ownerId: row.owner_id,
        assignedApproverId: row.assigned_approver_id,
        rowVersion: Number(row.row_version ?? 1),
      };
    });
  }

  public async updateRegisterAssignedApproverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly registerRecordId: string;
      readonly assignedApproverId: string | null;
      readonly actorId: string;
      readonly nowIso: string;
    },
  ): Promise<void> {
    await tx.query(
      `UPDATE public.register_records
          SET assigned_approver_id = $3,
              updated_by_id = $4,
              updated_at = $5::timestamptz,
              row_version = row_version + 1
        WHERE tenant_id = $1 AND id = $2`,
      [
        ctx.tenantId,
        params.registerRecordId,
        params.assignedApproverId,
        params.actorId,
        params.nowIso,
      ],
    );
  }

  public async lockTaskByIdForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    taskId: string,
  ): Promise<LockedTaskForHandoverRow | null> {
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      status: string;
      auto_trigger: string | null;
      assigned_person_id: string | null;
      assigned_person_ids_json: unknown;
      profile_json: unknown;
    }>(
      `SELECT tenant_id, id, status, auto_trigger,
              assigned_person_id, assigned_person_ids_json, profile_json
         FROM public.tasks
        WHERE tenant_id = $1 AND id = $2
        FOR UPDATE`,
      [ctx.tenantId, taskId],
    );
    const row = res.rows[0];
    if (!row) return null;
    this.assertRowTenant(ctx, row.tenant_id, 'Task');
    const profile = isObjectRecord(row.profile_json) ? { ...row.profile_json } : {};
    const autoTrigger =
      row.auto_trigger ??
      (typeof profile.autoTrigger === 'string' ? profile.autoTrigger : null);
    return {
      tenantId: row.tenant_id,
      id: row.id,
      status: row.status,
      autoTrigger,
      assignedPersonId: row.assigned_person_id,
      assignedPersonIds: parseStringArray(row.assigned_person_ids_json),
      linkedRecords: [],
      profileJson: profile,
    };
  }

  public async closeHandoverAcceptTaskInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly taskId: string | null | undefined;
      readonly outcome: 'Done' | 'Cancelled';
      readonly actorId: string;
      readonly nowIso: string;
    },
  ): Promise<boolean> {
    const taskId = params.taskId?.trim();
    if (!taskId) return false;
    const task = await this.lockTaskByIdForHandoverInTx(tx, ctx, taskId);
    if (!task) return false;
    if (task.status === 'Done' || task.status === 'Cancelled') return false;
    const nextProfile = {
      ...task.profileJson,
      status: params.outcome,
      completedById: params.actorId,
      completedAt: params.nowIso,
      updatedById: params.actorId,
      updatedAt: params.nowIso,
    };
    await tx.query(
      `UPDATE public.tasks
          SET status = $3,
              completed_by_id = $4,
              completed_at = $5::timestamptz,
              updated_by_id = $4,
              updated_at = $5::timestamptz,
              profile_json = $6::jsonb
        WHERE tenant_id = $1 AND id = $2`,
      [
        ctx.tenantId,
        task.id,
        params.outcome,
        params.actorId,
        params.nowIso,
        JSON.stringify(nextProfile),
      ],
    );
    return true;
  }

  /**
   * Atomically cancels an open `'proposed'` handover and closes its linked `'handover_accept'`
   * task inside the caller's transaction. Safe to call from barrier updates, closure paths,
   * leaver reassignment, and person merge without circular service imports.
   */
  public async cancelOpenHandoverProposalAndCloseTaskInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly handoverId: string;
      readonly actorId: string;
      readonly nowIso?: string;
      readonly decisionNote: string;
    },
  ): Promise<MatterHandoverRecord | null> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const locked = await this.getHandoverByIdInTx(tx, ctx, params.handoverId, {
      forUpdate: true,
    });
    if (!locked || locked.status !== 'proposed') {
      return null;
    }
    const updated = await this.updateHandoverInTx(tx, ctx, {
      handoverId: locked.id,
      expectedRowVersion: locked.rowVersion,
      status: 'cancelled',
      decidedById: params.actorId,
      decidedAt: nowIso,
      decisionNote: params.decisionNote,
      nowIso,
    });
    await this.closeHandoverAcceptTaskInTx(tx, ctx, {
      taskId: locked.acceptanceTaskId,
      outcome: 'Cancelled',
      actorId: params.actorId,
      nowIso,
    });
    // R1123: Write one generic cancellation audit entry per cancelled proposal in the same transaction.
    // Never include a reason string that could reveal an information barrier.
    await this.auditRepo.appendAuditEntries(ctx, [
      {
        recordType: 'matter_handover',
        recordId: locked.id,
        action: 'matter-handover-cancelled',
        field: 'status',
        oldValue: 'proposed',
        newValue: 'cancelled',
        byId: params.actorId,
        at: nowIso,
      },
    ]);
    return updated;
  }

  public async repointMergedPersonInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly mergedId: string;
      readonly survivorId: string;
      readonly actorId: string;
      readonly nowIso?: string;
    },
  ): Promise<{ readonly repointedCount: number; readonly cancelledSelfProposals: number }> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const cols = [
      'from_person_id',
      'to_person_id',
      'undertakings_to_person_id',
      'proposed_by_id',
      'decided_by_id',
      'confirmed_by_id',
    ] as const;
    let repointedCount = 0;
    for (const col of cols) {
      const res = await tx.query(
        `UPDATE public.matter_handovers
            SET ${col} = $2,
                updated_at = $4::timestamptz
          WHERE tenant_id = $1 AND ${col} = $3`,
        [ctx.tenantId, params.survivorId, params.mergedId, nowIso],
      );
      repointedCount += res.rowCount ?? 0;
    }

    const selfProposals = await tx.query<DbHandoverRow>(
      `SELECT *
         FROM public.matter_handovers
        WHERE tenant_id = $1
          AND status = 'proposed'
          AND from_person_id = to_person_id
        ORDER BY id ASC
        FOR UPDATE`,
      [ctx.tenantId],
    );
    let cancelledSelfProposals = 0;
    for (const row of selfProposals.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'MatterHandover');
      const cancelled = await this.cancelOpenHandoverProposalAndCloseTaskInTx(tx, ctx, {
        handoverId: row.id,
        actorId: params.actorId,
        nowIso,
        decisionNote: 'Cancelled because outgoing and incoming person records were merged.',
      });
      if (cancelled) cancelledSelfProposals += 1;
    }

    return { repointedCount, cancelledSelfProposals };
  }

  public async clearTenantData(ctx: TenantContext): Promise<void> {
    await this.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        `DELETE FROM public.matter_handover_items WHERE tenant_id = $1`,
        [ctx.tenantId],
      );
      await tx.query(
        `DELETE FROM public.matter_handovers WHERE tenant_id = $1`,
        [ctx.tenantId],
      );
      await tx.query(
        `DELETE FROM public.tenant_record_sequences
          WHERE tenant_id = $1 AND counter_key = 'HO'`,
        [ctx.tenantId],
      );
    });
  }
}
