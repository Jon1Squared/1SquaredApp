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
  readonly linkedKeyDateId?: string | null;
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
  readonly enquiryId?: string | null;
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
  readonly enquiryId?: string | null;
  readonly personId: string | null;
  readonly organisationId: string | null;
  readonly ownerId: string | null;
  readonly assignedApproverId: string | null;
  readonly rowVersion: number;
  readonly fieldValues?: Record<string, unknown>;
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

  public async getHandoverByConfirmationTaskId(
    ctx: TenantContext,
    taskId: string,
  ): Promise<MatterHandoverRecord | null> {
    const list = await this.listHandoversByConfirmationTaskId(ctx, taskId);
    return list[0] ?? null;
  }

  /**
   * R1146: Lists all leaver handover rows sharing a single `confirmation_task_id`
   * in ascending ID order so counts and confirmations cover every unconfirmed run together.
   */
  public async listHandoversByConfirmationTaskId(
    ctx: TenantContext,
    taskId: string,
  ): Promise<MatterHandoverRecord[]> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.listHandoversByConfirmationTaskIdInTx(tx, ctx, taskId),
    );
  }

  public async listHandoversByConfirmationTaskIdInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    taskId: string,
    options?: { readonly forUpdate?: boolean },
  ): Promise<MatterHandoverRecord[]> {
    const res = await tx.query<DbHandoverRow>(
      `SELECT *
         FROM public.matter_handovers
        WHERE tenant_id = $1
          AND confirmation_task_id = $2
        ORDER BY id ASC${options?.forUpdate ? '\n        FOR UPDATE' : ''}`,
      [ctx.tenantId, taskId],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'MatterHandover');
      return mapHandoverRow(row);
    });
  }

  /**
   * R1146: Finds an existing open `handover_confirm` task for `(fromPersonId, toPersonId)`
   * so repeated leaver handovers reuse one open confirmation task per pair.
   */
  public async findOpenConfirmationTaskForPairInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    fromPersonId: string,
    toPersonId: string,
  ): Promise<string | null> {
    const res = await tx.query<{ tenant_id: string; id: string }>(
      `SELECT t.tenant_id, t.id
         FROM public.tasks t
         JOIN public.matter_handovers h
           ON h.tenant_id = t.tenant_id
          AND h.confirmation_task_id = t.id
        WHERE t.tenant_id = $1
          AND t.auto_trigger = 'handover_confirm'
          AND t.status NOT IN ('Done', 'Cancelled')
          AND h.kind = 'leaver'
          AND h.from_person_id = $2
          AND h.to_person_id = $3
          AND h.confirmed_at IS NULL
        ORDER BY t.created_at ASC, t.id ASC
        LIMIT 1`,
      [ctx.tenantId, fromPersonId, toPersonId],
    );
    const row = res.rows[0];
    if (!row) return null;
    this.assertRowTenant(ctx, row.tenant_id, 'Task');
    return row.id;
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

  // ============================================================================
  // Leaver Handover Bulk Discovery, Ordered Locking & Set-Based Updates (S2-06b)
  // ============================================================================

  public async tryAcquireLeaverHandoverLockInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    fromLeaverId: string,
  ): Promise<boolean> {
    const res = await tx.query<{ acquired: boolean }>(
      `SELECT pg_try_advisory_xact_lock(hashtext('leaver_handover:' || $1 || ':' || $2)) AS acquired`,
      [ctx.tenantId, fromLeaverId],
    );
    return Boolean(res.rows[0]?.acquired);
  }

  public async discoverLeaverCandidateMatterIdsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    fromLeaverId: string,
  ): Promise<string[]> {
    const res = await tx.query<{ matter_id: string }>(
      `SELECT DISTINCT matter_id
         FROM (
           SELECT m.id AS matter_id
             FROM public.matters m
            WHERE m.tenant_id = $1
              AND (
                m.responsible_partner_id = $2
                OR m.responsible_fee_earner_id = $2
                OR m.supervisor_id = $2
                OR (
                  jsonb_typeof(m.opening_record_json->'teamMemberIds') = 'array'
                  AND (m.opening_record_json->'teamMemberIds') ? $2
                )
                OR m.opening_record_json->>'relationshipPartnerId' = $2
                OR m.opening_record_json->>'recordOwnerId' = $2
              )
           UNION
           SELECT h.matter_id AS matter_id
             FROM public.matter_handovers h
            WHERE h.tenant_id = $1
              AND h.status = 'proposed'
              AND h.matter_id IS NOT NULL
              AND (h.from_person_id = $2 OR h.to_person_id = $2)
           UNION
           SELECT tlr.record_id AS matter_id
             FROM public.tasks t
             JOIN public.task_linked_records tlr
               ON tlr.tenant_id = t.tenant_id AND tlr.task_id = t.id
            WHERE t.tenant_id = $1
              AND t.status = ANY($3::text[])
              AND tlr.record_type = 'matter'
              AND (
                t.assigned_person_id = $2
                OR (
                  jsonb_typeof(t.assigned_person_ids_json) = 'array'
                  AND t.assigned_person_ids_json ? $2
                )
              )
           UNION
           SELECT (elem->>'recordId') AS matter_id
             FROM public.tasks t,
                  LATERAL jsonb_array_elements(
                    CASE WHEN jsonb_typeof(t.linked_records_json) = 'array'
                         THEN t.linked_records_json ELSE '[]'::jsonb END
                  ) AS elem
            WHERE t.tenant_id = $1
              AND t.status = ANY($3::text[])
              AND (elem->>'recordType') = 'matter'
              AND NULLIF(elem->>'recordId', '') IS NOT NULL
              AND (
                t.assigned_person_id = $2
                OR (
                  jsonb_typeof(t.assigned_person_ids_json) = 'array'
                  AND t.assigned_person_ids_json ? $2
                )
              )
           UNION
           SELECT q.converted_matter_id AS matter_id
             FROM public.quotes q
            WHERE q.tenant_id = $1
              AND q.status = ANY($4::text[])
              AND q.prepared_by_id = $2
              AND q.converted_matter_id IS NOT NULL
           UNION
           SELECT kd.matter_id AS matter_id
             FROM public.key_dates kd
            WHERE kd.tenant_id = $1
              AND kd.status = ANY($5::text[])
              AND jsonb_typeof(kd.responsible_person_ids) = 'array'
              AND kd.responsible_person_ids ? $2
              AND kd.matter_id IS NOT NULL
           UNION
           SELECT rr.matter_id AS matter_id
             FROM public.register_records rr
            WHERE rr.tenant_id = $1
              AND (rr.owner_id = $2 OR rr.assigned_approver_id = $2)
              AND rr.matter_id IS NOT NULL
           UNION
           SELECT e.converted_matter_id AS matter_id
             FROM public.enquiries e
            WHERE e.tenant_id = $1
              AND e.assigned_to_id = $2
              AND e.converted_matter_id IS NOT NULL
              AND e.status NOT IN ('Converted', 'Declined', 'Referred out', 'No response')
           UNION
           -- R1145 indirect: task -> quote -> matter (or quote -> enquiry -> matter, or matters.source_quote_id)
           SELECT m_q.id AS matter_id
             FROM public.tasks t
             JOIN public.task_linked_records tlr
               ON tlr.tenant_id = t.tenant_id AND tlr.task_id = t.id AND tlr.record_type = 'quote'
             JOIN public.quotes q
               ON q.tenant_id = t.tenant_id AND q.id = tlr.record_id
             JOIN public.matters m_q
               ON m_q.tenant_id = t.tenant_id AND (m_q.id = q.converted_matter_id OR m_q.source_quote_id = q.id)
            WHERE t.tenant_id = $1
              AND t.status = ANY($3::text[])
              AND (t.assigned_person_id = $2 OR (jsonb_typeof(t.assigned_person_ids_json) = 'array' AND t.assigned_person_ids_json ? $2))
           UNION
           -- R1145 indirect: task -> enquiry -> matter (or matters.source_enquiry_id)
           SELECT m_e.id AS matter_id
             FROM public.tasks t
             JOIN public.task_linked_records tlr
               ON tlr.tenant_id = t.tenant_id AND tlr.task_id = t.id AND tlr.record_type = 'enquiry'
             JOIN public.enquiries e
               ON e.tenant_id = t.tenant_id AND e.id = tlr.record_id
             JOIN public.matters m_e
               ON m_e.tenant_id = t.tenant_id AND (m_e.id = e.converted_matter_id OR m_e.source_enquiry_id = e.id)
            WHERE t.tenant_id = $1
              AND t.status = ANY($3::text[])
              AND (t.assigned_person_id = $2 OR (jsonb_typeof(t.assigned_person_ids_json) = 'array' AND t.assigned_person_ids_json ? $2))
           UNION
           -- R1145 indirect: task -> key_date (via linked_key_date_id column) -> matter (or enquiry -> matter)
           SELECT COALESCE(kd.matter_id, e_kd.converted_matter_id) AS matter_id
             FROM public.tasks t
             JOIN public.key_dates kd
               ON kd.tenant_id = t.tenant_id AND kd.id = t.linked_key_date_id
             LEFT JOIN public.enquiries e_kd
               ON e_kd.tenant_id = kd.tenant_id AND e_kd.id = kd.enquiry_id
            WHERE t.tenant_id = $1
              AND t.status = ANY($3::text[])
              AND t.linked_key_date_id IS NOT NULL
              AND COALESCE(kd.matter_id, e_kd.converted_matter_id) IS NOT NULL
              AND (t.assigned_person_id = $2 OR (jsonb_typeof(t.assigned_person_ids_json) = 'array' AND t.assigned_person_ids_json ? $2))
           UNION
           -- R1145 indirect: task -> key_date (via task_linked_records) -> matter (or enquiry -> matter)
           SELECT COALESCE(kd.matter_id, e_kd.converted_matter_id) AS matter_id
             FROM public.tasks t
             JOIN public.task_linked_records tlr
               ON tlr.tenant_id = t.tenant_id AND tlr.task_id = t.id AND tlr.record_type = 'key_date'
             JOIN public.key_dates kd
               ON kd.tenant_id = t.tenant_id AND kd.id = tlr.record_id
             LEFT JOIN public.enquiries e_kd
               ON e_kd.tenant_id = kd.tenant_id AND e_kd.id = kd.enquiry_id
            WHERE t.tenant_id = $1
              AND t.status = ANY($3::text[])
              AND COALESCE(kd.matter_id, e_kd.converted_matter_id) IS NOT NULL
              AND (t.assigned_person_id = $2 OR (jsonb_typeof(t.assigned_person_ids_json) = 'array' AND t.assigned_person_ids_json ? $2))
           UNION
           -- R1145 indirect: key_date -> enquiry -> matter
           SELECT e_kd.converted_matter_id AS matter_id
             FROM public.key_dates kd
             JOIN public.enquiries e_kd
               ON e_kd.tenant_id = kd.tenant_id AND e_kd.id = kd.enquiry_id
            WHERE kd.tenant_id = $1
              AND kd.status = ANY($5::text[])
              AND jsonb_typeof(kd.responsible_person_ids) = 'array'
              AND kd.responsible_person_ids ? $2
              AND e_kd.converted_matter_id IS NOT NULL
           UNION
           -- R1145 indirect: register_record -> enquiry -> matter
           SELECT e_rr.converted_matter_id AS matter_id
             FROM public.register_records rr
             JOIN public.enquiries e_rr
               ON e_rr.tenant_id = rr.tenant_id AND e_rr.id = rr.enquiry_id
            WHERE rr.tenant_id = $1
              AND (rr.owner_id = $2 OR rr.assigned_approver_id = $2)
              AND e_rr.converted_matter_id IS NOT NULL
         ) AS candidates
        WHERE matter_id IS NOT NULL AND matter_id <> ''
        ORDER BY matter_id ASC`,
      [
        ctx.tenantId,
        fromLeaverId,
        [...OPEN_TASK_STATUSES_FOR_HANDOVER],
        [...OPEN_QUOTE_STATUSES_FOR_HANDOVER],
        [...OPEN_KEY_DATE_STATUSES_FOR_HANDOVER],
      ],
    );
    return res.rows.map((r) => r.matter_id);
  }

  public async lockOpenProposalsForLeaverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly matterIds: readonly string[];
      readonly leaverPersonId: string;
    },
  ): Promise<MatterHandoverRecord[]> {
    const res = await tx.query<DbHandoverRow>(
      `SELECT *
         FROM public.matter_handovers
        WHERE tenant_id = $1
          AND status = 'proposed'
          AND (
            from_person_id = $2
            OR to_person_id = $2
            OR (array_length($3::text[], 1) IS NOT NULL AND matter_id = ANY($3::text[]))
          )
        ORDER BY id ASC
        FOR UPDATE`,
      [ctx.tenantId, params.leaverPersonId, [...params.matterIds]],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'MatterHandover');
      return mapHandoverRow(row);
    });
  }

  public async loadMatterPartyPersonIdsBatchInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterIds: readonly string[],
  ): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    if (matterIds.length === 0) return out;
    const res = await tx.query<{
      tenant_id: string;
      matter_id: string;
      entity_type: string | null;
      entity_id: string | null;
      acting_solicitor_person_id: string | null;
    }>(
      `SELECT tenant_id, matter_id, entity_type, entity_id, acting_solicitor_person_id
         FROM public.matter_parties
        WHERE tenant_id = $1
          AND matter_id = ANY($2::text[])`,
      [ctx.tenantId, [...matterIds]],
    );
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'MatterParty');
      const set = out.get(row.matter_id) ?? new Set<string>();
      if (row.entity_type === 'person' && row.entity_id) {
        set.add(row.entity_id);
      }
      if (row.acting_solicitor_person_id) {
        set.add(row.acting_solicitor_person_id);
      }
      out.set(row.matter_id, set);
    }
    return out;
  }

  public async hasProvisionedFolderMatterIdsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterIds: readonly string[],
  ): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    if (matterIds.length === 0) return map;
    const res = await tx.query<{
      tenant_id: string;
      matter_id: string;
      store_id: string;
    }>(
      `SELECT DISTINCT ON (matter_id) tenant_id, matter_id, store_id
         FROM public.matter_document_locations
        WHERE tenant_id = $1
          AND matter_id = ANY($2::text[])
          AND provisioning_status = 'provisioned'
        ORDER BY matter_id ASC, id ASC`,
      [ctx.tenantId, [...matterIds]],
    );
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'MatterDocumentLocation');
      map.set(row.matter_id, row.store_id);
    }
    return map;
  }

  public async lockOpenTasksForPersonInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    personId: string,
  ): Promise<LockedTaskForHandoverRow[]> {
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      status: string;
      auto_trigger: string | null;
      assigned_person_id: string | null;
      assigned_person_ids_json: unknown;
      linked_key_date_id: string | null;
      linked_records_json: unknown;
      profile_json: unknown;
    }>(
      `SELECT tenant_id, id, status, auto_trigger,
              assigned_person_id, assigned_person_ids_json,
              linked_key_date_id, linked_records_json, profile_json
         FROM public.tasks
        WHERE tenant_id = $1
          AND status = ANY($3::text[])
          AND (
            assigned_person_id = $2
            OR (
              jsonb_typeof(assigned_person_ids_json) = 'array'
              AND assigned_person_ids_json ? $2
            )
          )
        ORDER BY id ASC
        FOR UPDATE`,
      [ctx.tenantId, personId, [...OPEN_TASK_STATUSES_FOR_HANDOVER]],
    );
    const taskIds = res.rows.map((r) => r.id);
    const tlrByTask = new Map<string, Array<{ recordType: string; recordId: string }>>();
    if (taskIds.length > 0) {
      const tlrRes = await tx.query<{
        tenant_id: string;
        task_id: string;
        record_type: string;
        record_id: string;
      }>(
        `SELECT tenant_id, task_id, record_type, record_id
           FROM public.task_linked_records
          WHERE tenant_id = $1 AND task_id = ANY($2::text[])`,
        [ctx.tenantId, taskIds],
      );
      for (const r of tlrRes.rows) {
        this.assertRowTenant(ctx, r.tenant_id, 'TaskLinkedRecord');
        const list = tlrByTask.get(r.task_id) ?? [];
        list.push({ recordType: r.record_type, recordId: r.record_id });
        tlrByTask.set(r.task_id, list);
      }
    }
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'Task');
      const profile = isObjectRecord(row.profile_json) ? { ...row.profile_json } : {};
      const autoTrigger =
        row.auto_trigger ??
        (typeof profile.autoTrigger === 'string' ? profile.autoTrigger : null);
      const linkedMap = new Map<string, { recordType: string; recordId: string }>();
      if (Array.isArray(row.linked_records_json)) {
        for (const lr of row.linked_records_json) {
          if (lr && typeof lr === 'object' && !Array.isArray(lr)) {
            const rt = (lr as { recordType?: unknown }).recordType;
            const rid = (lr as { recordId?: unknown }).recordId;
            if (typeof rt === 'string' && typeof rid === 'string' && rt.trim() && rid.trim()) {
              linkedMap.set(`${rt.trim()}:${rid.trim()}`, {
                recordType: rt.trim(),
                recordId: rid.trim(),
              });
            }
          }
        }
      }
      for (const lr of tlrByTask.get(row.id) ?? []) {
        linkedMap.set(`${lr.recordType}:${lr.recordId}`, lr);
      }
      return {
        tenantId: row.tenant_id,
        id: row.id,
        status: row.status,
        autoTrigger,
        assignedPersonId: row.assigned_person_id,
        assignedPersonIds: parseStringArray(row.assigned_person_ids_json),
        linkedKeyDateId: row.linked_key_date_id ?? null,
        linkedRecords: Array.from(linkedMap.values()),
        profileJson: profile,
      };
    });
  }

  public async lockOpenEnquiriesForPersonInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    personId: string,
  ): Promise<
    Array<{
      readonly tenantId: string;
      readonly id: string;
      readonly status: string;
      readonly assignedToId: string | null;
      readonly convertedMatterId: string | null;
      readonly linkedPersonId: string | null;
      readonly linkedOrganisationId: string | null;
      readonly profileJson: Record<string, unknown>;
    }>
  > {
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      status: string;
      assigned_to_id: string | null;
      converted_matter_id: string | null;
      linked_person_id: string | null;
      linked_organisation_id: string | null;
      profile_json: unknown;
    }>(
      `SELECT tenant_id, id, status, assigned_to_id,
              converted_matter_id, linked_person_id, linked_organisation_id,
              profile_json
         FROM public.enquiries
        WHERE tenant_id = $1
          AND assigned_to_id = $2
          AND status NOT IN ('Converted', 'Declined', 'Referred out', 'No response')
        ORDER BY id ASC
        FOR UPDATE`,
      [ctx.tenantId, personId],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'Enquiry');
      return {
        tenantId: row.tenant_id,
        id: row.id,
        status: row.status,
        assignedToId: row.assigned_to_id,
        convertedMatterId: row.converted_matter_id,
        linkedPersonId: row.linked_person_id,
        linkedOrganisationId: row.linked_organisation_id,
        profileJson: isObjectRecord(row.profile_json) ? { ...row.profile_json } : {},
      };
    });
  }

  public async lockOpenQuotesForPersonInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    personId: string,
  ): Promise<LockedQuoteForHandoverRow[]> {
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
          AND prepared_by_id = $2
          AND status = ANY($3::text[])
        ORDER BY id ASC
        FOR UPDATE`,
      [ctx.tenantId, personId, [...OPEN_QUOTE_STATUSES_FOR_HANDOVER]],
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

  public async lockOpenKeyDatesForPersonInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    personId: string,
  ): Promise<LockedKeyDateForHandoverRow[]> {
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      matter_id: string | null;
      enquiry_id: string | null;
      status: string;
      responsible_person_ids: unknown;
      version: number;
    }>(
      `SELECT tenant_id, id, matter_id, enquiry_id, status, responsible_person_ids, version
         FROM public.key_dates
        WHERE tenant_id = $1
          AND status = ANY($3::text[])
          AND jsonb_typeof(responsible_person_ids) = 'array'
          AND responsible_person_ids ? $2
        ORDER BY id ASC
        FOR UPDATE`,
      [ctx.tenantId, personId, [...OPEN_KEY_DATE_STATUSES_FOR_HANDOVER]],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'KeyDate');
      return {
        tenantId: row.tenant_id,
        id: row.id,
        matterId: row.matter_id,
        enquiryId: row.enquiry_id ?? null,
        status: row.status,
        responsiblePersonIds: parseStringArray(row.responsible_person_ids),
        version: Number(row.version ?? 1),
      };
    });
  }

  public async lockRegisterRecordsForPersonInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    personId: string,
  ): Promise<LockedRegisterRecordForHandoverRow[]> {
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      register_type_key: string;
      status: string;
      matter_id: string | null;
      enquiry_id: string | null;
      person_id: string | null;
      organisation_id: string | null;
      owner_id: string | null;
      assigned_approver_id: string | null;
      row_version: number;
      field_values_json: unknown;
    }>(
      `SELECT tenant_id, id, register_type_key, status,
              matter_id, enquiry_id, person_id, organisation_id,
              owner_id, assigned_approver_id, row_version, field_values_json
         FROM public.register_records
        WHERE tenant_id = $1
          AND (owner_id = $2 OR assigned_approver_id = $2)
        ORDER BY id ASC
        FOR UPDATE`,
      [ctx.tenantId, personId],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'RegisterRecord');
      return {
        tenantId: row.tenant_id,
        id: row.id,
        registerTypeKey: row.register_type_key,
        status: row.status,
        matterId: row.matter_id,
        enquiryId: row.enquiry_id,
        personId: row.person_id,
        organisationId: row.organisation_id,
        ownerId: row.owner_id,
        assignedApproverId: row.assigned_approver_id,
        rowVersion: Number(row.row_version ?? 1),
        fieldValues: isObjectRecord(row.field_values_json)
          ? { ...row.field_values_json }
          : {},
      };
    });
  }

  public async listTransitionsForRecordsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    recordIds: readonly string[],
  ): Promise<
    Map<
      string,
      Array<{
        readonly id: string;
        readonly tenantId: string;
        readonly registerRecordId: string;
        readonly registerTypeKey: string;
        readonly transitionKey: string;
        readonly fromStatus: string;
        readonly toStatus: string;
        readonly actorId: string;
        readonly comment: string | null;
        readonly payload: Record<string, unknown>;
        readonly correlationId: string;
        readonly transitionedAt: string;
      }>
    >
  > {
    const map = new Map<
      string,
      Array<{
        readonly id: string;
        readonly tenantId: string;
        readonly registerRecordId: string;
        readonly registerTypeKey: string;
        readonly transitionKey: string;
        readonly fromStatus: string;
        readonly toStatus: string;
        readonly actorId: string;
        readonly comment: string | null;
        readonly payload: Record<string, unknown>;
        readonly correlationId: string;
        readonly transitionedAt: string;
      }>
    >();
    if (recordIds.length === 0) return map;
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      register_record_id: string;
      register_type_key: string;
      transition_key: string;
      from_status: string;
      to_status: string;
      actor_id: string;
      comment: string | null;
      payload_json: unknown;
      correlation_id: string;
      transitioned_at: Date | string;
    }>(
      `SELECT tenant_id, id, register_record_id, register_type_key, transition_key,
              from_status, to_status, actor_id, comment, payload_json, correlation_id, transitioned_at
         FROM public.register_transitions
        WHERE tenant_id = $1 AND register_record_id = ANY($2::text[])
        ORDER BY register_record_id ASC, transitioned_at ASC, id ASC`,
      [ctx.tenantId, [...recordIds]],
    );
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'RegisterTransition');
      const list = map.get(row.register_record_id) ?? [];
      list.push({
        id: row.id,
        tenantId: row.tenant_id,
        registerRecordId: row.register_record_id,
        registerTypeKey: row.register_type_key,
        transitionKey: row.transition_key,
        fromStatus: row.from_status,
        toStatus: row.to_status,
        actorId: row.actor_id,
        comment: row.comment,
        payload: isObjectRecord(row.payload_json) ? { ...row.payload_json } : {},
        correlationId: row.correlation_id,
        transitionedAt:
          row.transitioned_at instanceof Date
            ? row.transitioned_at.toISOString()
            : String(row.transitioned_at),
      });
      map.set(row.register_record_id, list);
    }
    return map;
  }

  public async batchUpdateMattersForLeaverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    updates: ReadonlyArray<{
      readonly id: string;
      readonly responsiblePartnerId: string | null;
      readonly supervisingPartnerId: string | null;
      readonly leadFeeEarnerId: string | null;
      readonly isStaffMatter: boolean;
      readonly hasEthicalWall: boolean;
      readonly restrictedAccessUserIds: readonly string[];
      readonly openingRecordJson: Record<string, unknown>;
      readonly fieldsJson: Record<string, unknown>;
    }>,
    params: { readonly actorId: string; readonly nowIso: string },
  ): Promise<void> {
    if (updates.length === 0) return;
    await tx.query(
      `UPDATE public.matters AS m
          SET responsible_partner_id = u.rp_id,
              supervisor_id = u.sp_id,
              responsible_fee_earner_id = u.lfe_id,
              is_staff_matter = u.is_staff,
              has_ethical_wall = u.has_wall,
              restricted_access_user_ids_json = u.restricted_json::jsonb,
              opening_record_json = COALESCE(m.opening_record_json, '{}'::jsonb) || u.opening_json::jsonb,
              fields_json = COALESCE(m.fields_json, '{}'::jsonb) || u.fields_json::jsonb,
              row_version = m.row_version + 1,
              updated_at = $2::timestamptz
         FROM unnest(
           $3::text[],
           $4::text[],
           $5::text[],
           $6::text[],
           $7::boolean[],
           $8::boolean[],
           $9::text[],
           $10::text[],
           $11::text[]
         ) AS u(id, rp_id, sp_id, lfe_id, is_staff, has_wall, restricted_json, opening_json, fields_json)
        WHERE m.tenant_id = $1 AND m.id = u.id`,
      [
        ctx.tenantId,
        params.nowIso,
        updates.map((u) => u.id),
        updates.map((u) => u.responsiblePartnerId),
        updates.map((u) => u.supervisingPartnerId),
        updates.map((u) => u.leadFeeEarnerId),
        updates.map((u) => u.isStaffMatter),
        updates.map((u) => u.hasEthicalWall),
        updates.map((u) => JSON.stringify(u.restrictedAccessUserIds)),
        updates.map((u) => JSON.stringify(u.openingRecordJson)),
        updates.map((u) => JSON.stringify(u.fieldsJson)),
      ],
    );
  }

  public async batchUpdateTasksForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    updates: ReadonlyArray<{
      readonly id: string;
      readonly status?: string;
      readonly assignedPersonId: string | null;
      readonly assignedPersonIds: readonly string[];
      readonly profileJson: Record<string, unknown>;
      readonly completedAt?: string | null;
      readonly completedById?: string | null;
    }>,
    params: { readonly actorId: string; readonly nowIso: string },
  ): Promise<void> {
    if (updates.length === 0) return;
    await tx.query(
      `UPDATE public.tasks AS t
          SET status = COALESCE(u.next_status, t.status),
              assigned_person_id = u.ap_id,
              assigned_person_ids_json = u.ap_ids_json::jsonb,
              profile_json = u.profile_json::jsonb,
              completed_at = CASE WHEN u.next_status IN ('Done','Cancelled') THEN COALESCE(u.completed_at::timestamptz, $3::timestamptz) ELSE t.completed_at END,
              completed_by_id = CASE WHEN u.next_status IN ('Done','Cancelled') THEN COALESCE(u.completed_by_id, $2) ELSE t.completed_by_id END,
              updated_by_id = $2,
              updated_at = $3::timestamptz
         FROM unnest(
           $4::text[],
           $5::text[],
           $6::text[],
           $7::text[],
           $8::text[],
           $9::text[],
           $10::text[]
         ) AS u(id, next_status, ap_id, ap_ids_json, profile_json, completed_at, completed_by_id)
        WHERE t.tenant_id = $1 AND t.id = u.id`,
      [
        ctx.tenantId,
        params.actorId,
        params.nowIso,
        updates.map((u) => u.id),
        updates.map((u) => u.status ?? null),
        updates.map((u) => u.assignedPersonId),
        updates.map((u) => JSON.stringify(u.assignedPersonIds)),
        updates.map((u) =>
          JSON.stringify({
            ...u.profileJson,
            ...(u.status ? { status: u.status } : {}),
            assignedPersonId: u.assignedPersonId,
            assignedPersonIds: [...u.assignedPersonIds],
            updatedById: params.actorId,
            updatedAt: params.nowIso,
          }),
        ),
        updates.map((u) => u.completedAt ?? null),
        updates.map((u) => u.completedById ?? null),
      ],
    );
  }

  public async batchUpdateEnquiriesForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    updates: ReadonlyArray<{
      readonly id: string;
      readonly assignedToId: string;
      readonly profileJson: Record<string, unknown>;
    }>,
    params: { readonly actorId: string; readonly nowIso: string },
  ): Promise<void> {
    if (updates.length === 0) return;
    await tx.query(
      `UPDATE public.enquiries AS e
          SET assigned_to_id = u.assigned_to_id,
              profile_json = u.profile_json::jsonb,
              updated_by_id = $2,
              updated_at = $3::timestamptz
         FROM unnest($4::text[], $5::text[], $6::text[])
           AS u(id, assigned_to_id, profile_json)
        WHERE e.tenant_id = $1 AND e.id = u.id`,
      [
        ctx.tenantId,
        params.actorId,
        params.nowIso,
        updates.map((u) => u.id),
        updates.map((u) => u.assignedToId),
        updates.map((u) =>
          JSON.stringify({
            ...u.profileJson,
            assignedToId: u.assignedToId,
            updatedById: params.actorId,
            updatedAt: params.nowIso,
          }),
        ),
      ],
    );
  }

  public async batchUpdateQuotesForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    updates: ReadonlyArray<{
      readonly id: string;
      readonly preparedById: string;
      readonly profileJson: Record<string, unknown>;
    }>,
    params: { readonly nowIso: string },
  ): Promise<void> {
    if (updates.length === 0) return;
    await tx.query(
      `UPDATE public.quotes AS q
          SET prepared_by_id = u.prepared_by_id,
              profile_json = u.profile_json::jsonb,
              updated_at = $2::timestamptz
         FROM unnest($3::text[], $4::text[], $5::text[])
           AS u(id, prepared_by_id, profile_json)
        WHERE q.tenant_id = $1 AND q.id = u.id`,
      [
        ctx.tenantId,
        params.nowIso,
        updates.map((u) => u.id),
        updates.map((u) => u.preparedById),
        updates.map((u) =>
          JSON.stringify({
            ...u.profileJson,
            feeEarnerId: u.preparedById,
            updatedAt: params.nowIso,
          }),
        ),
      ],
    );
  }

  public async batchUpdateKeyDatesForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    updates: ReadonlyArray<{
      readonly id: string;
      readonly responsiblePersonIds: readonly string[];
    }>,
    params: { readonly actorId: string; readonly nowIso: string },
  ): Promise<void> {
    if (updates.length === 0) return;
    await tx.query(
      `UPDATE public.key_dates AS kd
          SET responsible_person_ids = u.resp_json::jsonb,
              updated_by_id = $2,
              updated_at = $3::timestamptz,
              version = kd.version + 1
         FROM unnest($4::text[], $5::text[]) AS u(id, resp_json)
        WHERE kd.tenant_id = $1 AND kd.id = u.id`,
      [
        ctx.tenantId,
        params.actorId,
        params.nowIso,
        updates.map((u) => u.id),
        updates.map((u) => JSON.stringify(u.responsiblePersonIds)),
      ],
    );
  }

  public async batchUpdateRegisterOwnersForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    updates: ReadonlyArray<{
      readonly id: string;
      readonly ownerId: string;
    }>,
    params: { readonly actorId: string; readonly nowIso: string },
  ): Promise<void> {
    if (updates.length === 0) return;
    await tx.query(
      `UPDATE public.register_records AS rr
          SET owner_id = u.owner_id,
              row_version = rr.row_version + 1,
              updated_by_id = $2,
              updated_at = $3::timestamptz
         FROM unnest($4::text[], $5::text[]) AS u(id, owner_id)
        WHERE rr.tenant_id = $1 AND rr.id = u.id`,
      [
        ctx.tenantId,
        params.actorId,
        params.nowIso,
        updates.map((u) => u.id),
        updates.map((u) => u.ownerId),
      ],
    );
  }

  public async batchUpdateRegisterApproversForHandoverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    updates: ReadonlyArray<{
      readonly id: string;
      readonly assignedApproverId: string | null;
    }>,
    params: { readonly actorId: string; readonly nowIso: string },
  ): Promise<void> {
    if (updates.length === 0) return;
    await tx.query(
      `UPDATE public.register_records AS rr
          SET assigned_approver_id = u.approver_id,
              row_version = rr.row_version + 1,
              updated_by_id = $2,
              updated_at = $3::timestamptz
         FROM unnest($4::text[], $5::text[]) AS u(id, approver_id)
        WHERE rr.tenant_id = $1 AND rr.id = u.id`,
      [
        ctx.tenantId,
        params.actorId,
        params.nowIso,
        updates.map((u) => u.id),
        updates.map((u) => u.assignedApproverId),
      ],
    );
  }

  public async batchInsertHandoverItemsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    handoverId: string,
    items: ReadonlyArray<{
      readonly recordType: MatterHandoverItemRecordType;
      readonly recordId: string;
      readonly fieldKey: string;
      readonly outcome: MatterHandoverItemOutcome;
      readonly occurredAt?: string;
    }>,
  ): Promise<MatterHandoverItemRecord[]> {
    if (items.length === 0) return [];
    const nowIso = new Date().toISOString();
    const ids = items.map(() => `HOI-${randomUUID()}`);
    const res = await tx.query<DbHandoverItemRow>(
      `INSERT INTO public.matter_handover_items (
         tenant_id, id, handover_id, record_type, record_id, field_key, outcome, occurred_at
       )
       SELECT $1, u.id, $2, u.record_type, u.record_id, u.field_key, u.outcome, u.occurred_at::timestamptz
         FROM unnest(
           $3::text[],
           $4::text[],
           $5::text[],
           $6::text[],
           $7::text[],
           $8::text[]
         ) AS u(id, record_type, record_id, field_key, outcome, occurred_at)
       RETURNING *`,
      [
        ctx.tenantId,
        handoverId,
        ids,
        items.map((i) => i.recordType),
        items.map((i) => i.recordId),
        items.map((i) => i.fieldKey),
        items.map((i) => i.outcome),
        items.map((i) => i.occurredAt ?? nowIso),
      ],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'MatterHandoverItem');
      return mapHandoverItemRow(row);
    });
  }

  /**
   * R1143: Locks and re-reads all staff/required actors plus all leaver-owned people
   * in ascending ID order (`FOR UPDATE`) so concurrent edits are never lost.
   */
  public async lockAndLoadPeopleForLeaverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      readonly requiredPersonIds: readonly string[];
      readonly fromLeaverId: string;
    },
  ): Promise<
    Array<{
      readonly id: string;
      readonly mergedIntoId: string | null;
      readonly profileJson: Record<string, unknown>;
      readonly relationshipOwnerId: string | null;
      readonly recordOwnerId: string | null;
      readonly verificationReviewerId: string | null;
    }>
  > {
    const reqIds = Array.from(new Set(params.requiredPersonIds.filter(Boolean)));
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      merged_into_id: string | null;
      profile_json: unknown;
    }>(
      `SELECT tenant_id, id, merged_into_id, profile_json
         FROM public.people
        WHERE tenant_id = $1
          AND (
            id = ANY($2::text[])
            OR profile_json->>'relationshipOwnerId' = $3
            OR profile_json->>'recordOwnerId' = $3
            OR profile_json->>'verificationReviewerId' = $3
          )
        ORDER BY id ASC
        FOR NO KEY UPDATE`,
      [ctx.tenantId, reqIds, params.fromLeaverId],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'Person');
      const profile = isObjectRecord(row.profile_json) ? { ...row.profile_json } : {};
      return {
        id: row.id,
        mergedIntoId: row.merged_into_id,
        profileJson: profile,
        relationshipOwnerId:
          typeof profile.relationshipOwnerId === 'string' ? profile.relationshipOwnerId : null,
        recordOwnerId:
          typeof profile.recordOwnerId === 'string' ? profile.recordOwnerId : null,
        verificationReviewerId:
          typeof profile.verificationReviewerId === 'string'
            ? profile.verificationReviewerId
            : null,
      };
    });
  }

  /**
   * R1143: Locks and re-reads all organisations currently owned by `fromLeaverId`
   * in ascending ID order (`FOR UPDATE`).
   */
  public async lockAndLoadOrganisationsForLeaverInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    fromLeaverId: string,
  ): Promise<
    Array<{
      readonly id: string;
      readonly mergedIntoId: string | null;
      readonly relationshipPartnerId: string | null;
      readonly recordOwnerId: string | null;
      readonly reviewerId: string | null;
      readonly profileJson: Record<string, unknown>;
    }>
  > {
    const res = await tx.query<{
      tenant_id: string;
      id: string;
      merged_into_id: string | null;
      relationship_partner_id: string | null;
      profile_json: unknown;
    }>(
      `SELECT tenant_id, id, merged_into_id, relationship_partner_id, profile_json
         FROM public.organisations
        WHERE tenant_id = $1
          AND (
            relationship_partner_id = $2
            OR profile_json->>'relationshipPartnerId' = $2
            OR profile_json->>'recordOwnerId' = $2
            OR profile_json->>'reviewerId' = $2
          )
        ORDER BY id ASC
        FOR NO KEY UPDATE`,
      [ctx.tenantId, fromLeaverId],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'Organisation');
      const profile = isObjectRecord(row.profile_json) ? { ...row.profile_json } : {};
      return {
        id: row.id,
        mergedIntoId: row.merged_into_id,
        relationshipPartnerId:
          row.relationship_partner_id ??
          (typeof profile.relationshipPartnerId === 'string'
            ? profile.relationshipPartnerId
            : null),
        recordOwnerId:
          typeof profile.recordOwnerId === 'string' ? profile.recordOwnerId : null,
        reviewerId:
          typeof profile.reviewerId === 'string' ? profile.reviewerId : null,
        profileJson: profile,
      };
    });
  }

  /**
   * R1143: Merges ONLY owner keys into `people.profile_json` using JSONB `||`
   * so unrelated concurrent edits (such as `jobTitle`) are never overwritten.
   */
  public async batchPatchPersonOwnersInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    patches: ReadonlyArray<{
      readonly id: string;
      readonly patch: Record<string, unknown>;
    }>,
    options: { readonly actorId: string; readonly nowIso: string },
  ): Promise<void> {
    if (patches.length === 0) return;
    await tx.query(
      `UPDATE public.people p
          SET profile_json = COALESCE(p.profile_json, '{}'::jsonb) || u.patch::jsonb,
              updated_at = $4::timestamptz
         FROM unnest($2::text[], $3::text[]) AS u(id, patch)
        WHERE p.tenant_id = $1
          AND p.id = u.id`,
      [
        ctx.tenantId,
        patches.map((x) => x.id),
        patches.map((x) =>
          JSON.stringify({
            ...x.patch,
            updatedAt: options.nowIso,
            updatedById: options.actorId,
          }),
        ),
        options.nowIso,
      ],
    );
  }

  /**
   * R1143: Merges ONLY owner keys into `organisations.profile_json` (and updates
   * `relationship_partner_id` when included) so concurrent edits are never lost.
   */
  public async batchPatchOrganisationOwnersInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    patches: ReadonlyArray<{
      readonly id: string;
      readonly relationshipPartnerId?: string | null;
      readonly updateRelationshipPartnerColumn: boolean;
      readonly patch: Record<string, unknown>;
    }>,
    options: { readonly actorId: string; readonly nowIso: string },
  ): Promise<void> {
    if (patches.length === 0) return;
    await tx.query(
      `UPDATE public.organisations o
          SET relationship_partner_id = CASE
                WHEN u.update_rp THEN u.rp_id
                ELSE o.relationship_partner_id
              END,
              profile_json = COALESCE(o.profile_json, '{}'::jsonb) || u.patch::jsonb,
              updated_at = $6::timestamptz
         FROM unnest($2::text[], $3::boolean[], $4::text[], $5::text[]) AS u(id, update_rp, rp_id, patch)
        WHERE o.tenant_id = $1
          AND o.id = u.id`,
      [
        ctx.tenantId,
        patches.map((x) => x.id),
        patches.map((x) => x.updateRelationshipPartnerColumn),
        patches.map((x) => x.relationshipPartnerId ?? null),
        patches.map((x) =>
          JSON.stringify({
            ...x.patch,
            updatedAt: options.nowIso,
            updatedById: options.actorId,
          }),
        ),
        options.nowIso,
      ],
    );
  }

  /**
   * R1145: Maps enquiries, quotes, and key dates linked to any matter in `matterIds`
   * so child-record transfers can detect indirect staff-matter hold-backs.
   */
  public async loadIndirectHoldBackLinkMapsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterIds: readonly string[],
  ): Promise<{
    readonly enquiryIdToMatterIds: Map<string, Set<string>>;
    readonly quoteIdToMatterIds: Map<string, Set<string>>;
    readonly keyDateIdToMatterIds: Map<string, Set<string>>;
  }> {
    const enquiryIdToMatterIds = new Map<string, Set<string>>();
    const quoteIdToMatterIds = new Map<string, Set<string>>();
    const keyDateIdToMatterIds = new Map<string, Set<string>>();
    if (matterIds.length === 0) {
      return { enquiryIdToMatterIds, quoteIdToMatterIds, keyDateIdToMatterIds };
    }
    const add = (map: Map<string, Set<string>>, key: string | null | undefined, matterId: string) => {
      if (!key) return;
      const set = map.get(key) ?? new Set<string>();
      set.add(matterId);
      map.set(key, set);
    };

    const [enqRes, quoteRes, kdRes] = await Promise.all([
      tx.query<{ id: string; matter_id: string }>(
        `SELECT e.id, m.id AS matter_id
           FROM public.enquiries e
           JOIN public.matters m
             ON m.tenant_id = e.tenant_id
            AND (m.id = e.converted_matter_id OR m.source_enquiry_id = e.id)
          WHERE e.tenant_id = $1 AND m.id = ANY($2::text[])`,
        [ctx.tenantId, [...matterIds]],
      ),
      tx.query<{ id: string; matter_id: string }>(
        `SELECT q.id, m.id AS matter_id
           FROM public.quotes q
           JOIN public.matters m
             ON m.tenant_id = q.tenant_id
            AND (m.id = q.converted_matter_id OR m.source_quote_id = q.id)
          WHERE q.tenant_id = $1 AND m.id = ANY($2::text[])`,
        [ctx.tenantId, [...matterIds]],
      ),
      tx.query<{ id: string; matter_id: string }>(
        `SELECT kd.id, COALESCE(kd.matter_id, m_e.id) AS matter_id
           FROM public.key_dates kd
           LEFT JOIN public.enquiries e
             ON e.tenant_id = kd.tenant_id AND e.id = kd.enquiry_id
           LEFT JOIN public.matters m_e
             ON m_e.tenant_id = e.tenant_id AND (m_e.id = e.converted_matter_id OR m_e.source_enquiry_id = e.id)
          WHERE kd.tenant_id = $1
            AND (
              (kd.matter_id IS NOT NULL AND kd.matter_id = ANY($2::text[]))
              OR (m_e.id IS NOT NULL AND m_e.id = ANY($2::text[]))
            )`,
        [ctx.tenantId, [...matterIds]],
      ),
    ]);

    for (const r of enqRes.rows) add(enquiryIdToMatterIds, r.id, r.matter_id);
    for (const r of quoteRes.rows) add(quoteIdToMatterIds, r.id, r.matter_id);
    for (const r of kdRes.rows) add(keyDateIdToMatterIds, r.id, r.matter_id);

    return { enquiryIdToMatterIds, quoteIdToMatterIds, keyDateIdToMatterIds };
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
