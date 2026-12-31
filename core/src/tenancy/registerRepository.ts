/**
 * Tenant-Scoped Configurable Registers PostgreSQL Repository
 * (`core/src/tenancy/registerRepository.ts`).
 *
 * Enforces ADR 0032 & Platform Architecture Standard §§4, 7, 8:
 * 1. Every read (`withTenantReadTransaction`) and write (`withTenantTransaction`) executes
 *    inside an explicit transaction after `SET LOCAL ROLE "<role_tenant_slug_env>"`.
 * 2. Every SQL query predicates on `tenant_id = $1` bound strictly from `ctx.tenantId`,
 *    and every returned row is verified via `this.assertRowTenant(ctx, row.tenant_id, ...)`.
 * 3. SQL-level visibility (`REGISTER_RECORD_VISIBLE_SQL_PREDICATE`) joins `public.matters` so
 *    records linked to a restricted staff/ethical-wall matter are omitted before leaving
 *    PostgreSQL unless `viewerId` is in `matters.restricted_access_user_ids_json`.
 * 4. Transition writes acquire `FOR UPDATE` row lock, enforce optimistic concurrency
 *    (`row_version`), record an immutable row in `public.register_transitions`, and
 *    atomically append audit entries inside the same transaction.
 */

import { randomUUID } from 'node:crypto';
import type {
  FirmAuditEntryInput,
  RegisterRecord,
  RegisterReminderSkippedReason,
  RegisterReminderState,
  RegisterReminderTriggerKind,
  RegisterTransition,
  TenantContext,
} from '../api/index';
import {
  REGISTER_DOMAIN_ERROR_CODES,
  createRegisterDomainError,
  resolveIsoTimestampToLocalYmd,
} from '../domain/registers/index';
import { TenantAuditRepository } from './auditRepository';
import {
  buildCteRegisterRecordVisibleSql,
  buildMatterHiddenFromViewerSql,
  buildRegisterRecordVisibleSqlPredicate,
  buildVisibilityCtePrefix,
} from './visibilitySql';
import type { TenantPostgresPoolManager } from './postgresPoolManager';
import {
  TenantScopedRepository,
  toIsoString,
  type TenantSqlClient,
} from './tenantScopedRepository';

export const REGISTER_RECORD_VISIBLE_SQL_PREDICATE =
  buildRegisterRecordVisibleSqlPredicate(2, 'FALSE');

export const MATTER_ACTIVE_PARTICIPANT_ROLE_KEYS_NOTE =
  'responsiblePartnerId, supervisingPartnerId, leadFeeEarnerId, relationshipPartnerId, teamMemberIds';

export function buildMatterActiveParticipantSqlPredicate(
  matterAlias: string,
  viewerParamIndex = 2,
): string {
  const v = `$${viewerParamIndex}::text`;
  return `(
    COALESCE(${matterAlias}.responsible_partner_id, '') = ${v}
    OR COALESCE(${matterAlias}.supervisor_id, '') = ${v}
    OR COALESCE(${matterAlias}.responsible_fee_earner_id, '') = ${v}
    OR COALESCE(${matterAlias}.opening_record_json->>'relationshipPartnerId', '') = ${v}
    OR (
      jsonb_typeof(${matterAlias}.opening_record_json->'teamMemberIds') = 'array'
      AND (${matterAlias}.opening_record_json->'teamMemberIds') ? ${v}
    )
  )`;
}

export function isActorActiveParticipantOnMatterRecord(
  actorId: string,
  matter: {
    responsiblePartnerId?: string | null;
    supervisingPartnerId?: string | null;
    leadFeeEarnerId?: string | null;
    relationshipPartnerId?: string | null;
    teamMemberIds?: readonly string[] | null;
  },
): boolean {
  return (
    matter.responsiblePartnerId === actorId ||
    matter.supervisingPartnerId === actorId ||
    matter.leadFeeEarnerId === actorId ||
    matter.relationshipPartnerId === actorId ||
    (Array.isArray(matter.teamMemberIds) && matter.teamMemberIds.includes(actorId))
  );
}

export function buildRegisterEmployeeClientVisibleSqlPredicate(params: {
  viewerParamIndex?: number;
  canViewCddParamIndex: number;
  canBypassEmployeeCddParamIndex: number;
}): string {
  const viewerParamIndex = params.viewerParamIndex ?? 2;
  const canCdd = `$${params.canViewCddParamIndex}::boolean`;
  const canBypass = `$${params.canBypassEmployeeCddParamIndex}::boolean`;
  return `(
    r.register_type_key <> 'cdd'
    OR (
      ${canCdd} = TRUE
      AND (
        r.person_id IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM public.people ep
          WHERE ep.tenant_id = r.tenant_id
            AND ep.id = r.person_id
            AND (
              ep.is_employee = TRUE
              OR EXISTS (
                SELECT 1 FROM public.employee_employment_records eer
                WHERE eer.tenant_id = ep.tenant_id
                  AND eer.person_id = ep.id
              )
            )
        )
        OR ${canBypass} = TRUE
        OR EXISTS (
          SELECT 1 FROM public.matters em
          WHERE em.tenant_id = r.tenant_id
            AND (
              em.client_id = r.person_id
              OR (
                jsonb_typeof(em.additional_client_ids_json) = 'array'
                AND em.additional_client_ids_json ? r.person_id
              )
            )
            AND NOT ${buildMatterHiddenFromViewerSql('em', viewerParamIndex)}
            AND ${buildMatterActiveParticipantSqlPredicate('em', viewerParamIndex)}
        )
      )
    )
  )`;
}

export interface ListVisibleRegisterRecordsOptions {
  registerTypeKey?: string;
  registerTypeKeys?: readonly string[];
  excludeRegisterTypeKeys?: readonly string[];
  status?: string;
  openUndertakingsOnMattersOnly?: boolean;
  terminalUndertakingStatuses?: readonly string[];
  search?: string;
  dueOrInProgressFilter?: {
    inProgressStatus: string;
    recordedStatus: string;
    dueBeforeIso: string;
  };
  orderBy?: 'updated_desc' | 'due_asc';
  matterId?: string;
  enquiryId?: string;
  personId?: string;
  personIds?: readonly string[];
  organisationId?: string;
  organisationIds?: readonly string[];
  includeRestricted?: boolean;
  hasRestrictedMatterAccess?: boolean;
  canViewCdd?: boolean;
  canBypassEmployeeCddVisibility?: boolean;
  limit?: number;
  offset?: number;
}

export interface ListVisibleRegisterRecordsPageOptions
  extends Omit<ListVisibleRegisterRecordsOptions, 'limit' | 'offset'> {
  page?: number;
  pageSize?: number;
}

export interface RegisterRecordsPageResult {
  records: RegisterRecord[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface RegisterRecordsCountByTypeResult {
  totalCount: number;
  byType: Record<string, number>;
}

function escapeSqlLikePattern(input: string): string {
  return input.replace(/[\\%_]/g, '\\$&');
}

interface DbRegisterRecordRow {
  tenant_id: string;
  id: string;
  register_type_key: string;
  reference: string;
  title: string;
  status: string;
  matter_id: string | null;
  enquiry_id: string | null;
  person_id: string | null;
  organisation_id: string | null;
  owner_id: string | null;
  assigned_approver_id: string | null;
  decided_by_id: string | null;
  decided_at: Date | string | null;
  due_at: Date | string | null;
  review_at: Date | string | null;
  reminder_schedule_days_json: unknown;
  field_values_json: unknown;
  row_version: number | string;
  created_by_id: string;
  created_at: Date | string;
  updated_by_id: string;
  updated_at: Date | string;
}

interface DbRegisterTransitionRow {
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
}

interface DbRegisterReminderStateRow {
  tenant_id: string;
  register_record_id: string;
  idempotency_key: string;
  trigger_kind: RegisterReminderTriggerKind;
  stage_days_before: number | string;
  last_notified_at: Date | string | null;
  last_skipped_reason: RegisterReminderSkippedReason | null;
  metadata_json: unknown;
  updated_at: Date | string;
}

function mapRegisterRecordRow(row: DbRegisterRecordRow): RegisterRecord {
  const reminderDays = Array.isArray(row.reminder_schedule_days_json)
    ? row.reminder_schedule_days_json.filter((n): n is number => typeof n === 'number' && Number.isInteger(n))
    : null;
  const fieldValues =
    row.field_values_json &&
    typeof row.field_values_json === 'object' &&
    !Array.isArray(row.field_values_json)
      ? structuredClone(row.field_values_json as Record<string, unknown>)
      : {};
  return {
    id: row.id,
    tenantId: row.tenant_id,
    registerTypeKey: row.register_type_key,
    reference: row.reference,
    title: row.title,
    status: row.status,
    matterId: row.matter_id,
    enquiryId: row.enquiry_id,
    personId: row.person_id,
    organisationId: row.organisation_id,
    ownerId: row.owner_id,
    assignedApproverId: row.assigned_approver_id,
    decidedById: row.decided_by_id,
    decidedAt: row.decided_at ? toIsoString(row.decided_at) : null,
    dueAt: row.due_at ? toIsoString(row.due_at) : null,
    reviewAt: row.review_at ? toIsoString(row.review_at) : null,
    reminderScheduleDays: reminderDays,
    fieldValues,
    rowVersion: Number(row.row_version),
    createdById: row.created_by_id,
    createdAt: toIsoString(row.created_at),
    updatedById: row.updated_by_id,
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapRegisterTransitionRow(row: DbRegisterTransitionRow): RegisterTransition {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    registerRecordId: row.register_record_id,
    registerTypeKey: row.register_type_key,
    transitionKey: row.transition_key,
    fromStatus: row.from_status,
    toStatus: row.to_status,
    actorId: row.actor_id,
    comment: row.comment,
    payload:
      row.payload_json &&
      typeof row.payload_json === 'object' &&
      !Array.isArray(row.payload_json)
        ? structuredClone(row.payload_json as Record<string, unknown>)
        : {},
    correlationId: row.correlation_id,
    transitionedAt: toIsoString(row.transitioned_at),
  };
}

function mapRegisterReminderStateRow(
  row: DbRegisterReminderStateRow,
): RegisterReminderState {
  return {
    tenantId: row.tenant_id,
    registerRecordId: row.register_record_id,
    idempotencyKey: row.idempotency_key,
    triggerKind: row.trigger_kind,
    stageDaysBefore: Number(row.stage_days_before),
    lastNotifiedAt: row.last_notified_at ? toIsoString(row.last_notified_at) : null,
    lastSkippedReason: row.last_skipped_reason,
    metadata:
      row.metadata_json &&
      typeof row.metadata_json === 'object' &&
      !Array.isArray(row.metadata_json)
        ? structuredClone(row.metadata_json as Record<string, unknown>)
        : {},
    updatedAt: toIsoString(row.updated_at),
  };
}

export class TenantRegisterRepository extends TenantScopedRepository {
  private readonly auditRepo: TenantAuditRepository;

  public constructor(options: {
    poolManager?: TenantPostgresPoolManager;
    auditRepo?: TenantAuditRepository;
  } = {}) {
    super({ poolManager: options.poolManager });
    this.auditRepo =
      options.auditRepo ??
      new TenantAuditRepository({ poolManager: this.explicitPoolManager });
  }

  public async allocateNextRecordIdsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    count: number,
    options?: { idPrefix?: string; padDigits?: number },
  ): Promise<string[]> {
    if (!Number.isInteger(count) || count <= 0) {
      return [];
    }
    const prefix = options?.idPrefix?.trim() || 'REG';
    const padDigits = options?.padDigits ?? 6;
    const counterKey = `REG_${prefix}`;
    const likePattern = `${prefix}-%`;
    const regexPattern = `^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-([0-9]+)$`;
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      const res = await tx.query<{ tenant_id: string; last_value: string }>(
        `WITH seq AS (
           SELECT nextval('public.tenant_register_record_id_seq') AS val
         ),
         max_existing AS (
           SELECT COALESCE(
             MAX(
               CASE
                 WHEN id ~ $3 THEN substring(id FROM $3)::bigint
                 WHEN reference ~ $3 THEN substring(reference FROM $3)::bigint
                 ELSE NULL
               END
             ),
             0
           ) AS max_id
           FROM public.register_records
           WHERE tenant_id = $1 AND (id LIKE $4 OR reference LIKE $4)
         ),
         legacy_counter AS (
           SELECT COALESCE(MAX(last_value), 0) AS legacy_val
           FROM public.tenant_record_sequences
           WHERE tenant_id = $1 AND $5 = 'SO' AND counter_key = 'SO'
         )
         INSERT INTO public.tenant_record_sequences (tenant_id, counter_key, last_value)
         SELECT $1, $2, GREATEST(
           (SELECT val FROM seq),
           (SELECT max_id FROM max_existing) + 1,
           (SELECT legacy_val FROM legacy_counter) + 1
         )
         ON CONFLICT (tenant_id, counter_key) DO UPDATE
           SET last_value = GREATEST(
             public.tenant_record_sequences.last_value + 1,
             EXCLUDED.last_value,
             (SELECT max_id FROM max_existing) + 1,
             (SELECT legacy_val FROM legacy_counter) + 1
           )
         RETURNING tenant_id, last_value::text AS last_value`,
        [ctx.tenantId, counterKey, regexPattern, likePattern, prefix],
      );
      const row = res.rows[0]!;
      this.assertRowTenant(ctx, row.tenant_id, 'register_records.allocateNextRecordIds');
      out.push(`${prefix}-${String(Number(row.last_value)).padStart(padDigits, '0')}`);
    }
    return out;
  }

  public async allocateNextRecordIds(
    ctx: TenantContext,
    count: number,
    options?: { idPrefix?: string; padDigits?: number },
  ): Promise<string[]> {
    if (!Number.isInteger(count) || count <= 0) {
      return [];
    }
    return this.withTenantTransaction(ctx, (tx) =>
      this.allocateNextRecordIdsInTx(tx, ctx, count, options),
    );
  }

  public async allocateNextRecordIdInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    options?: { idPrefix?: string; padDigits?: number },
  ): Promise<string> {
    const [id] = await this.allocateNextRecordIdsInTx(tx, ctx, 1, options);
    return id!;
  }

  public async allocateNextRecordId(
    ctx: TenantContext,
    options?: { idPrefix?: string; padDigits?: number },
  ): Promise<string> {
    const [id] = await this.allocateNextRecordIds(ctx, 1, options);
    return id!;
  }

  private async allocateTransitionIdInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
  ): Promise<string> {
    const maxRes = await tx.query<{ max_num: string | null }>(
      `SELECT MAX(substring(id from '^RT-([0-9]+)$')::bigint)::text AS max_num
       FROM public.register_transitions
       WHERE tenant_id = $1 AND id ~ '^RT-[0-9]+$'`,
      [ctx.tenantId],
    );
    const maxExisting = Number(maxRes.rows[0]?.max_num ?? '0') || 0;
    const seqRes = await tx.query<{ next_val: string }>(
      `SELECT nextval('public.tenant_register_transition_id_seq')::text AS next_val`,
    );
    const seqNum = Number(seqRes.rows[0]?.next_val ?? '1') || 1;
    const num = Math.max(maxExisting + 1, seqNum);
    return `RT-${String(num).padStart(6, '0')}`;
  }

  public async upsertRegisterRecordInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    record: Omit<RegisterRecord, 'tenantId' | 'rowVersion' | 'createdAt' | 'updatedAt'> & {
      rowVersion?: number;
      createdAt?: string;
      updatedAt?: string;
    },
  ): Promise<RegisterRecord> {
    if (!record.id?.trim()) {
      throw createRegisterDomainError(
        REGISTER_DOMAIN_ERROR_CODES.VALIDATION_ERROR,
        'Register record id is required.',
      );
    }
    const existingCheck = await tx.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM public.register_records WHERE id = $1`,
      [record.id],
    );
    for (const r of existingCheck.rows) {
      if (r.tenant_id !== ctx.tenantId) {
        const err = new Error(
          `TENANCY_CROSS_TENANT_RECORD_ACCESS: Register record "${record.id}" belongs to another tenant.`,
        ) as Error & { code: string };
        err.code = 'TENANCY_CROSS_TENANT_RECORD_ACCESS';
        throw err;
      }
    }

    const nowIso = new Date().toISOString();
    const createdAt = record.createdAt || nowIso;
    const updatedAt = record.updatedAt || nowIso;
    const res = await tx.query<DbRegisterRecordRow>(
      `INSERT INTO public.register_records (
         tenant_id, id, register_type_key, reference, title, status,
         matter_id, enquiry_id, person_id, organisation_id,
         owner_id, assigned_approver_id, decided_by_id, decided_at,
         due_at, review_at, reminder_schedule_days_json, field_values_json,
         row_version, created_by_id, created_at, updated_by_id, updated_at
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10,
         $11, $12, $13, $14::timestamptz,
         $15::timestamptz, $16::timestamptz, $17::jsonb, $18::jsonb,
         $19, $20, $21::timestamptz, $22, $23::timestamptz
       )
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         register_type_key = EXCLUDED.register_type_key,
         reference = EXCLUDED.reference,
         title = EXCLUDED.title,
         status = EXCLUDED.status,
         matter_id = EXCLUDED.matter_id,
         enquiry_id = EXCLUDED.enquiry_id,
         person_id = EXCLUDED.person_id,
         organisation_id = EXCLUDED.organisation_id,
         owner_id = EXCLUDED.owner_id,
         assigned_approver_id = EXCLUDED.assigned_approver_id,
         decided_by_id = EXCLUDED.decided_by_id,
         decided_at = EXCLUDED.decided_at,
         due_at = EXCLUDED.due_at,
         review_at = EXCLUDED.review_at,
         reminder_schedule_days_json = EXCLUDED.reminder_schedule_days_json,
         field_values_json = EXCLUDED.field_values_json,
         row_version = public.register_records.row_version + 1,
         updated_by_id = EXCLUDED.updated_by_id,
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [
        ctx.tenantId,
        record.id,
        record.registerTypeKey,
        record.reference,
        record.title,
        record.status,
        record.matterId ?? null,
        record.enquiryId ?? null,
        record.personId ?? null,
        record.organisationId ?? null,
        record.ownerId ?? null,
        record.assignedApproverId ?? null,
        record.decidedById ?? null,
        record.decidedAt ?? null,
        record.dueAt ?? null,
        record.reviewAt ?? null,
        record.reminderScheduleDays ? JSON.stringify(record.reminderScheduleDays) : null,
        JSON.stringify(record.fieldValues ?? {}),
        record.rowVersion ?? 1,
        record.createdById || ctx.actorId || 'system',
        createdAt,
        record.updatedById || ctx.actorId || 'system',
        updatedAt,
      ],
    );
    const saved = res.rows[0]!;
    this.assertRowTenant(ctx, saved.tenant_id, 'register_records.upsert');
    return mapRegisterRecordRow(saved);
  }

  public async createRegisterRecordInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    input: {
      id: string;
      registerTypeKey: string;
      reference: string;
      title: string;
      status: string;
      matterId?: string | null;
      enquiryId?: string | null;
      personId?: string | null;
      organisationId?: string | null;
      ownerId?: string | null;
      assignedApproverId?: string | null;
      dueAt?: string | null;
      reviewAt?: string | null;
      reminderScheduleDays?: readonly number[] | null;
      fieldValues: Record<string, unknown>;
      createdById: string;
    },
    options?: {
      auditEntries?: readonly FirmAuditEntryInput[];
      recordInitialTransition?: boolean;
    },
  ): Promise<RegisterRecord> {
    const nowIso = new Date().toISOString();
    const saved = await this.upsertRegisterRecordInTx(tx, ctx, {
      id: input.id,
      registerTypeKey: input.registerTypeKey,
      reference: input.reference,
      title: input.title,
      status: input.status,
      matterId: input.matterId ?? null,
      enquiryId: input.enquiryId ?? null,
      personId: input.personId ?? null,
      organisationId: input.organisationId ?? null,
      ownerId: input.ownerId ?? input.createdById,
      assignedApproverId: input.assignedApproverId ?? null,
      decidedById: null,
      decidedAt: null,
      dueAt: input.dueAt ?? null,
      reviewAt: input.reviewAt ?? null,
      reminderScheduleDays: input.reminderScheduleDays ?? null,
      fieldValues: input.fieldValues,
      createdById: input.createdById,
      createdAt: nowIso,
      updatedById: input.createdById,
      updatedAt: nowIso,
    });

    if (options?.recordInitialTransition !== false) {
      const trId = await this.allocateTransitionIdInTx(tx, ctx);
      await tx.query(
        `INSERT INTO public.register_transitions (
           tenant_id, id, register_record_id, register_type_key,
           transition_key, from_status, to_status, actor_id,
           comment, payload_json, correlation_id, transitioned_at
         )
         VALUES (
           $1, $2, $3, $4,
           $5, $6, $7, $8,
           $9, $10::jsonb, $11, $12::timestamptz
         )`,
        [
          ctx.tenantId,
          trId,
          saved.id,
          saved.registerTypeKey,
          'create',
          '',
          saved.status,
          input.createdById,
          null,
          JSON.stringify({ reference: saved.reference }),
          ctx.correlationId,
          nowIso,
        ],
      );
    }

    if (options?.auditEntries?.length) {
      await this.auditRepo.appendAuditEntries(ctx, options.auditEntries);
    }
    return saved;
  }

  public async createRegisterRecord(
    ctx: TenantContext,
    input: {
      id: string;
      registerTypeKey: string;
      reference: string;
      title: string;
      status: string;
      matterId?: string | null;
      enquiryId?: string | null;
      personId?: string | null;
      organisationId?: string | null;
      ownerId?: string | null;
      assignedApproverId?: string | null;
      dueAt?: string | null;
      reviewAt?: string | null;
      reminderScheduleDays?: readonly number[] | null;
      fieldValues: Record<string, unknown>;
      createdById: string;
    },
    options?: {
      auditEntries?: readonly FirmAuditEntryInput[];
      recordInitialTransition?: boolean;
    },
  ): Promise<RegisterRecord> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.createRegisterRecordInTx(tx, ctx, input, options),
    );
  }

  public async putRegisterRecords(
    ctx: TenantContext,
    records: readonly RegisterRecord[],
  ): Promise<void> {
    if (records.length === 0) return;
    await this.withTenantTransaction(ctx, async (tx) => {
      for (const r of records) {
        await this.upsertRegisterRecordInTx(tx, ctx, r);
      }
    });
  }

  public async getRegisterRecordById(
    ctx: TenantContext,
    recordId: string,
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
      canViewCdd?: boolean;
      canBypassEmployeeCddVisibility?: boolean;
    },
  ): Promise<RegisterRecord | null> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const viewerId = options?.viewerId ?? ctx.actorId;
      const canViewCdd = Boolean(options?.canViewCdd);
      const canBypassCdd =
        Boolean(options?.canBypassEmployeeCddVisibility) ||
        hasRestrictedMatterAccess;
      const res = includeRestricted
        ? await tx.query<DbRegisterRecordRow>(
            `SELECT * FROM public.register_records r WHERE r.tenant_id = $1 AND r.id = $2`,
            [ctx.tenantId, recordId],
          )
        : await tx.query<DbRegisterRecordRow>(
            `${buildVisibilityCtePrefix({
               scope: 'register',
               tenantParamIndex: 1,
               viewerParamIndex: 2,
               hasRestrictedAccessExpr: 6,
             })}SELECT * FROM public.register_records r
             WHERE r.tenant_id = $1
               AND r.id = $3
               AND ${buildCteRegisterRecordVisibleSql('r')}
               AND ${buildRegisterEmployeeClientVisibleSqlPredicate({
                 viewerParamIndex: 2,
                 canViewCddParamIndex: 4,
                 canBypassEmployeeCddParamIndex: 5,
               })}`,
            [
              ctx.tenantId,
              viewerId,
              recordId,
              canViewCdd,
              canBypassCdd,
              hasRestrictedMatterAccess,
            ],
          );
      const row = res.rows[0];
      if (!row) return null;
      this.assertRowTenant(ctx, row.tenant_id, 'register_records.getById');
      return mapRegisterRecordRow(row);
    });
  }

  private buildVisibleRegisterQueryParts(
    ctx: TenantContext,
    viewerId: string,
    options?: ListVisibleRegisterRecordsOptions,
  ): {
    emptyShortCircuit: boolean;
    ctePrefix: string;
    fromSql: string;
    whereSql: string;
    params: unknown[];
  } {
    const includeRestricted = Boolean(options?.includeRestricted);
    const hasRestrictedMatterAccess = Boolean(
      options?.hasRestrictedMatterAccess,
    );
    const params: unknown[] = includeRestricted
      ? [ctx.tenantId]
      : [
          ctx.tenantId,
          viewerId,
          Boolean(options?.canViewCdd),
          Boolean(
            options?.canBypassEmployeeCddVisibility ||
              hasRestrictedMatterAccess,
          ),
          hasRestrictedMatterAccess,
        ];
    const ctePrefix = includeRestricted
      ? ''
      : buildVisibilityCtePrefix({
          scope: 'register',
          tenantParamIndex: 1,
          viewerParamIndex: 2,
          hasRestrictedAccessExpr: 5,
        });
    const clauses: string[] = ['r.tenant_id = $1'];
    if (!includeRestricted) {
      clauses.push(buildCteRegisterRecordVisibleSql('r'));
      clauses.push(
        buildRegisterEmployeeClientVisibleSqlPredicate({
          viewerParamIndex: 2,
          canViewCddParamIndex: 3,
          canBypassEmployeeCddParamIndex: 4,
        }),
      );
    }
    if (options?.registerTypeKey) {
      params.push(options.registerTypeKey);
      clauses.push(`r.register_type_key = $${params.length}`);
    }
    if (options?.registerTypeKeys !== undefined) {
      if (options.registerTypeKeys.length === 0) {
        return {
          emptyShortCircuit: true,
          ctePrefix,
          fromSql: '',
          whereSql: '',
          params,
        };
      }
      params.push([...options.registerTypeKeys]);
      clauses.push(`r.register_type_key = ANY($${params.length}::text[])`);
    }
    if (
      options?.excludeRegisterTypeKeys &&
      options.excludeRegisterTypeKeys.length > 0
    ) {
      params.push([...options.excludeRegisterTypeKeys]);
      clauses.push(`NOT (r.register_type_key = ANY($${params.length}::text[]))`);
    }
    if (options?.status) {
      params.push(options.status);
      clauses.push(`r.status = $${params.length}`);
    }
    if (options?.openUndertakingsOnMattersOnly) {
      const terminalStatuses =
        options.terminalUndertakingStatuses && options.terminalUndertakingStatuses.length > 0
          ? [...options.terminalUndertakingStatuses]
          : ['discharged', 'cancelled'];
      clauses.push(`r.register_type_key = 'undertaking'`);
      clauses.push(`r.matter_id IS NOT NULL`);
      params.push(terminalStatuses);
      clauses.push(`NOT (r.status = ANY($${params.length}::text[]))`);
    }
    if (options?.dueOrInProgressFilter) {
      const f = options.dueOrInProgressFilter;
      params.push(f.inProgressStatus, f.recordedStatus, f.dueBeforeIso);
      const inProgIdx = params.length - 2;
      const recIdx = params.length - 1;
      const dueIdx = params.length;
      clauses.push(
        `(r.status = $${inProgIdx} OR (r.status = $${recIdx} AND r.due_at IS NOT NULL AND r.due_at <= $${dueIdx}::timestamptz))`,
      );
    }
    if (options?.matterId) {
      params.push(options.matterId);
      clauses.push(`r.matter_id = $${params.length}`);
    }
    if (options?.enquiryId) {
      params.push(options.enquiryId);
      clauses.push(`r.enquiry_id = $${params.length}`);
    }
    if (options?.personId) {
      params.push(options.personId);
      clauses.push(`r.person_id = $${params.length}`);
    }
    if (options?.personIds && options.personIds.length > 0) {
      params.push([...options.personIds]);
      clauses.push(`r.person_id = ANY($${params.length}::text[])`);
    }
    if (options?.organisationId) {
      params.push(options.organisationId);
      clauses.push(`r.organisation_id = $${params.length}`);
    }
    if (options?.organisationIds && options.organisationIds.length > 0) {
      params.push([...options.organisationIds]);
      clauses.push(`r.organisation_id = ANY($${params.length}::text[])`);
    }
    const trimmedSearch = options?.search?.trim() ?? '';
    let fromSql = 'public.register_records r';
    if (trimmedSearch.length > 0) {
      fromSql +=
        ' LEFT JOIN public.matters m ON m.tenant_id = r.tenant_id AND m.id = r.matter_id';
      params.push(`%${escapeSqlLikePattern(trimmedSearch)}%`);
      const qIdx = params.length;
      const matterVisGuard = includeRestricted
        ? 'm.id IS NOT NULL'
        : 'm.id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM _vis_hidden_matters _vhm WHERE _vhm.id = m.id)';
      clauses.push(
        `(r.reference ILIKE $${qIdx} ESCAPE '\\' OR r.title ILIKE $${qIdx} ESCAPE '\\' OR (${matterVisGuard} AND (m.matter_number ILIKE $${qIdx} ESCAPE '\\' OR m.title ILIKE $${qIdx} ESCAPE '\\')))`,
      );
    }
    return {
      emptyShortCircuit: false,
      ctePrefix,
      fromSql,
      whereSql: clauses.join(' AND '),
      params,
    };
  }

  public async listVisibleRegisterRecords(
    ctx: TenantContext,
    viewerId: string,
    options?: ListVisibleRegisterRecordsOptions,
  ): Promise<RegisterRecord[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const parts = this.buildVisibleRegisterQueryParts(ctx, viewerId, options);
      if (parts.emptyShortCircuit) {
        return [];
      }
      const params = [...parts.params];
      let limitOffsetClause = '';
      if (options?.limit && options.limit > 0) {
        params.push(Math.floor(options.limit));
        limitOffsetClause += ` LIMIT $${params.length}`;
      }
      if (options?.offset && options.offset > 0) {
        params.push(Math.floor(options.offset));
        limitOffsetClause += ` OFFSET $${params.length}`;
      }
      const orderByClause =
        options?.orderBy === 'due_asc'
          ? `ORDER BY CASE WHEN r.due_at IS NOT NULL THEN 0 ELSE 1 END ASC, r.due_at ASC, r.updated_at DESC, r.id ASC`
          : `ORDER BY r.updated_at DESC, r.created_at DESC, r.id ASC`;
      const res = await tx.query<DbRegisterRecordRow>(
        `${parts.ctePrefix}SELECT r.* FROM ${parts.fromSql}
         WHERE ${parts.whereSql}
         ${orderByClause}${limitOffsetClause}`,
        params,
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'register_records.listVisible');
        return mapRegisterRecordRow(row);
      });
    });
  }

  public async listVisibleRegisterRecordsPageWithCount(
    ctx: TenantContext,
    viewerId: string,
    options?: ListVisibleRegisterRecordsPageOptions,
  ): Promise<RegisterRecordsPageResult> {
    const rawPageSize = Number(options?.pageSize ?? 50);
    const pageSize = Number.isFinite(rawPageSize)
      ? Math.max(1, Math.min(100, Math.floor(rawPageSize)))
      : 50;
    const rawPage = Number(options?.page ?? 1);
    const requestedPage = Number.isFinite(rawPage)
      ? Math.max(1, Math.floor(rawPage))
      : 1;

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const parts = this.buildVisibleRegisterQueryParts(ctx, viewerId, options);
      if (parts.emptyShortCircuit) {
        return { records: [], totalCount: 0, page: 1, pageSize, totalPages: 1 };
      }
      const countRes = await tx.query<{ cnt: number }>(
        `${parts.ctePrefix}SELECT COUNT(*)::int AS cnt FROM ${parts.fromSql}
         WHERE ${parts.whereSql}`,
        parts.params,
      );
      const totalCount = Number(countRes.rows[0]?.cnt ?? 0);
      if (totalCount === 0) {
        return { records: [], totalCount: 0, page: 1, pageSize, totalPages: 1 };
      }
      const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
      const page = Math.min(requestedPage, totalPages);
      const offset = (page - 1) * pageSize;

      const pageParams = [...parts.params, pageSize, offset];
      const limitIdx = pageParams.length - 1;
      const offsetIdx = pageParams.length;
      const orderByClause =
        options?.orderBy === 'due_asc'
          ? `ORDER BY CASE WHEN r.due_at IS NOT NULL THEN 0 ELSE 1 END ASC, r.due_at ASC, r.updated_at DESC, r.id ASC`
          : `ORDER BY r.updated_at DESC, r.created_at DESC, r.id ASC`;
      const res = await tx.query<DbRegisterRecordRow>(
        `${parts.ctePrefix}SELECT r.* FROM ${parts.fromSql}
         WHERE ${parts.whereSql}
         ${orderByClause} LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        pageParams,
      );
      const records = res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'register_records.listVisiblePage');
        return mapRegisterRecordRow(row);
      });
      return { records, totalCount, page, pageSize, totalPages };
    });
  }

  public async countVisibleRegisterRecordsByType(
    ctx: TenantContext,
    viewerId: string,
    options?: Omit<ListVisibleRegisterRecordsOptions, 'registerTypeKey' | 'limit' | 'offset' | 'orderBy'>,
  ): Promise<RegisterRecordsCountByTypeResult> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const parts = this.buildVisibleRegisterQueryParts(ctx, viewerId, {
        ...options,
        registerTypeKey: undefined,
      });
      if (parts.emptyShortCircuit) {
        return { totalCount: 0, byType: {} };
      }
      const res = await tx.query<{ register_type_key: string; cnt: number }>(
        `${parts.ctePrefix}SELECT r.register_type_key, COUNT(*)::int AS cnt
         FROM ${parts.fromSql}
         WHERE ${parts.whereSql}
         GROUP BY r.register_type_key`,
        parts.params,
      );
      const byType: Record<string, number> = {};
      let totalCount = 0;
      for (const row of res.rows) {
        const cnt = Number(row.cnt ?? 0);
        byType[row.register_type_key] = cnt;
        totalCount += cnt;
      }
      return { totalCount, byType };
    });
  }

  public async listTransitionsForRecordIds(
    ctx: TenantContext,
    registerRecordIds: readonly string[],
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
      canViewCdd?: boolean;
      canBypassEmployeeCddVisibility?: boolean;
    },
  ): Promise<Record<string, RegisterTransition[]>> {
    const uniqueIds = Array.from(
      new Set(registerRecordIds.filter((id) => typeof id === 'string' && id.trim().length > 0)),
    );
    const out: Record<string, RegisterTransition[]> = {};
    for (const id of uniqueIds) {
      out[id] = [];
    }
    if (uniqueIds.length === 0) {
      return out;
    }
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const viewerId = options?.viewerId ?? ctx.actorId;
      const canViewCdd = Boolean(options?.canViewCdd);
      const canBypassCdd =
        Boolean(options?.canBypassEmployeeCddVisibility) ||
        hasRestrictedMatterAccess;
      const res = includeRestricted
        ? await tx.query<DbRegisterTransitionRow>(
            `SELECT t.*
             FROM public.register_transitions t
             INNER JOIN public.register_records r
               ON r.tenant_id = t.tenant_id AND r.id = t.register_record_id
             WHERE t.tenant_id = $1
               AND r.id = ANY($2::text[])
             ORDER BY t.register_record_id ASC, t.transitioned_at DESC, t.id DESC`,
            [ctx.tenantId, uniqueIds],
          )
        : await tx.query<DbRegisterTransitionRow>(
            `${buildVisibilityCtePrefix({
               scope: 'register',
               tenantParamIndex: 1,
               viewerParamIndex: 2,
               hasRestrictedAccessExpr: 6,
             })}SELECT t.*
             FROM public.register_transitions t
             INNER JOIN public.register_records r
               ON r.tenant_id = t.tenant_id AND r.id = t.register_record_id
             WHERE t.tenant_id = $1
               AND r.id = ANY($3::text[])
               AND ${buildCteRegisterRecordVisibleSql('r')}
               AND ${buildRegisterEmployeeClientVisibleSqlPredicate({
                 viewerParamIndex: 2,
                 canViewCddParamIndex: 4,
                 canBypassEmployeeCddParamIndex: 5,
               })}
             ORDER BY t.register_record_id ASC, t.transitioned_at DESC, t.id DESC`,
            [
              ctx.tenantId,
              viewerId,
              uniqueIds,
              canViewCdd,
              canBypassCdd,
              hasRestrictedMatterAccess,
            ],
          );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'register_transitions.listForRecordIds');
        const list = out[row.register_record_id] ?? [];
        list.push(mapRegisterTransitionRow(row));
        out[row.register_record_id] = list;
      }
      return out;
    });
  }

  public async listTransitionsForRecord(
    ctx: TenantContext,
    registerRecordId: string,
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
      canViewCdd?: boolean;
      canBypassEmployeeCddVisibility?: boolean;
    },
  ): Promise<RegisterTransition[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const viewerId = options?.viewerId ?? ctx.actorId;
      const canViewCdd = Boolean(options?.canViewCdd);
      const canBypassCdd =
        Boolean(options?.canBypassEmployeeCddVisibility) ||
        hasRestrictedMatterAccess;
      const recordVisible = includeRestricted
        ? await tx.query<{ tenant_id: string }>(
            `SELECT r.tenant_id FROM public.register_records r WHERE r.tenant_id = $1 AND r.id = $2`,
            [ctx.tenantId, registerRecordId],
          )
        : await tx.query<{ tenant_id: string }>(
            `${buildVisibilityCtePrefix({
               scope: 'register',
               tenantParamIndex: 1,
               viewerParamIndex: 2,
               hasRestrictedAccessExpr: 6,
             })}SELECT r.tenant_id FROM public.register_records r
             WHERE r.tenant_id = $1
               AND r.id = $3
               AND ${buildCteRegisterRecordVisibleSql('r')}
               AND ${buildRegisterEmployeeClientVisibleSqlPredicate({
                 viewerParamIndex: 2,
                 canViewCddParamIndex: 4,
                 canBypassEmployeeCddParamIndex: 5,
               })}`,
            [
              ctx.tenantId,
              viewerId,
              registerRecordId,
              canViewCdd,
              canBypassCdd,
              hasRestrictedMatterAccess,
            ],
          );
      if (!recordVisible.rows[0]) {
        return [];
      }
      this.assertRowTenant(ctx, recordVisible.rows[0].tenant_id, 'register_records.listTransitions.check');

      const res = await tx.query<DbRegisterTransitionRow>(
        `SELECT * FROM public.register_transitions
         WHERE tenant_id = $1 AND register_record_id = $2
         ORDER BY transitioned_at DESC, id DESC`,
        [ctx.tenantId, registerRecordId],
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'register_transitions.list');
        return mapRegisterTransitionRow(row);
      });
    });
  }

  public async lockRegisterRecordForUpdateInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    recordId: string,
  ): Promise<RegisterRecord | null> {
    const lockRes = await tx.query<DbRegisterRecordRow>(
      `SELECT * FROM public.register_records
       WHERE tenant_id = $1 AND id = $2
       FOR UPDATE`,
      [ctx.tenantId, recordId],
    );
    const lockedRow = lockRes.rows[0];
    if (!lockedRow) return null;
    this.assertRowTenant(ctx, lockedRow.tenant_id, 'register_records.lockForUpdate');
    return mapRegisterRecordRow(lockedRow);
  }

  public async updateRegisterRecordDetails(
    ctx: TenantContext,
    params: {
      recordId: string;
      expectedRowVersion?: number;
      title?: string;
      assignedApproverId?: string | null;
      dueAt?: string | null;
      reviewAt?: string | null;
      fieldValues?: Record<string, unknown>;
      updatedById: string;
      auditEntries?: readonly FirmAuditEntryInput[];
    },
  ): Promise<{ previousRecord: RegisterRecord; updatedRecord: RegisterRecord }> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const lockRes = await tx.query<DbRegisterRecordRow>(
        `SELECT * FROM public.register_records
         WHERE tenant_id = $1 AND id = $2
         FOR UPDATE`,
        [ctx.tenantId, params.recordId],
      );
      const lockedRow = lockRes.rows[0];
      if (!lockedRow) {
        throw createRegisterDomainError(
          REGISTER_DOMAIN_ERROR_CODES.NOT_FOUND,
          `Register record "${params.recordId}" not found.`,
        );
      }
      this.assertRowTenant(ctx, lockedRow.tenant_id, 'register_records.updateDetails.lock');
      const previousRecord = mapRegisterRecordRow(lockedRow);

      if (
        params.expectedRowVersion !== undefined &&
        previousRecord.rowVersion !== params.expectedRowVersion
      ) {
        throw createRegisterDomainError(
          REGISTER_DOMAIN_ERROR_CODES.CONCURRENCY_CONFLICT,
          `Register record "${params.recordId}" modified concurrently (expected ${params.expectedRowVersion}, actual ${previousRecord.rowVersion}).`,
        );
      }

      const nowIso = new Date().toISOString();
      const mergedFields = {
        ...previousRecord.fieldValues,
        ...(params.fieldValues ?? {}),
      };

      const updRes = await tx.query<DbRegisterRecordRow>(
        `UPDATE public.register_records
         SET title = $3,
             assigned_approver_id = $4,
             due_at = $5::timestamptz,
             review_at = $6::timestamptz,
             field_values_json = $7::jsonb,
             row_version = row_version + 1,
             updated_by_id = $8,
             updated_at = $9::timestamptz
         WHERE tenant_id = $1 AND id = $2
         RETURNING *`,
        [
          ctx.tenantId,
          params.recordId,
          params.title !== undefined ? params.title : previousRecord.title,
          params.assignedApproverId !== undefined
            ? params.assignedApproverId
            : previousRecord.assignedApproverId,
          params.dueAt !== undefined ? params.dueAt : previousRecord.dueAt,
          params.reviewAt !== undefined ? params.reviewAt : previousRecord.reviewAt,
          JSON.stringify(mergedFields),
          params.updatedById,
          nowIso,
        ],
      );
      const updatedRow = updRes.rows[0]!;
      this.assertRowTenant(ctx, updatedRow.tenant_id, 'register_records.updateDetails.return');

      if (params.auditEntries?.length) {
        await this.auditRepo.appendAuditEntries(ctx, params.auditEntries);
      }

      return {
        previousRecord,
        updatedRecord: mapRegisterRecordRow(updatedRow),
      };
    });
  }

  public async listRegisterRecordsForMatterInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
    registerTypeKey?: string,
    options?: { forUpdate?: boolean },
  ): Promise<RegisterRecord[]> {
    const params: unknown[] = [ctx.tenantId, matterId];
    let typeClause = '';
    if (registerTypeKey) {
      params.push(registerTypeKey);
      typeClause = ` AND register_type_key = $${params.length}`;
    }
    const lockClause = options?.forUpdate ? ' FOR UPDATE' : '';
    const res = await tx.query<DbRegisterRecordRow>(
      `SELECT *
         FROM public.register_records
        WHERE tenant_id = $1
          AND matter_id = $2${typeClause}
        ORDER BY updated_at DESC, created_at DESC, id ASC${lockClause}`,
      params,
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'register_records.listForMatterInTx');
      return mapRegisterRecordRow(row);
    });
  }

  /**
   * System-scoped in-transaction count of open undertakings on a matter for closure checks (R957).
   * Returns visible open undertaking items plus `hasHiddenOpen: boolean` without leaking hidden details.
   */
  public async countOpenUndertakingsForMatterInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    matterId: string,
    viewerId: string,
    options?: {
      hasRestrictedMatterAccess?: boolean;
      canViewCdd?: boolean;
      canBypassEmployeeCddVisibility?: boolean;
    },
  ): Promise<{
    totalOpen: number;
    visibleOpenItems: Array<{
      id: string;
      reference: string;
      title: string;
      status: string;
      dueAt: string | null;
    }>;
    hasHiddenOpen: boolean;
  }> {
    const hasRestrictedMatterAccess = Boolean(options?.hasRestrictedMatterAccess);
    const canViewCdd = Boolean(options?.canViewCdd);
    const canBypassCdd =
      Boolean(options?.canBypassEmployeeCddVisibility) || hasRestrictedMatterAccess;

    const res = await tx.query<{
      tenant_id: string;
      id: string;
      reference: string;
      title: string;
      status: string;
      due_at: string | Date | null;
      is_visible: boolean;
    }>(
      `${buildVisibilityCtePrefix({
         scope: 'register',
         tenantParamIndex: 1,
         viewerParamIndex: 2,
         hasRestrictedAccessExpr: 6,
       })}SELECT r.tenant_id,
              r.id,
              r.reference,
              r.title,
              r.status,
              r.due_at,
              (
                ${buildCteRegisterRecordVisibleSql('r')}
                AND ${buildRegisterEmployeeClientVisibleSqlPredicate({
                  viewerParamIndex: 2,
                  canViewCddParamIndex: 4,
                  canBypassEmployeeCddParamIndex: 5,
                })}
              ) AS is_visible
         FROM public.register_records r
        WHERE r.tenant_id = $1
          AND r.matter_id = $3
          AND r.register_type_key = 'undertaking'
          AND r.status NOT IN ('discharged', 'cancelled')
        ORDER BY r.due_at ASC NULLS LAST, r.id ASC`,
      [
        ctx.tenantId,
        viewerId,
        matterId,
        canViewCdd,
        canBypassCdd,
        hasRestrictedMatterAccess,
      ],
    );
    const visibleOpenItems: Array<{
      id: string;
      reference: string;
      title: string;
      status: string;
      dueAt: string | null;
    }> = [];
    let hasHiddenOpen = false;
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'register_records.closureUndertakingsCount');
      if (row.is_visible) {
        visibleOpenItems.push({
          id: row.id,
          reference: row.reference,
          title: row.title,
          status: row.status,
          dueAt:
            row.due_at instanceof Date
              ? row.due_at.toISOString()
              : row.due_at
                ? String(row.due_at)
                : null,
        });
      } else {
        hasHiddenOpen = true;
      }
    }
    return {
      totalOpen: res.rows.length,
      visibleOpenItems,
      hasHiddenOpen,
    };
  }

  public async countOpenUndertakingsForMatter(
    ctx: TenantContext,
    matterId: string,
    viewerId: string,
    options?: {
      hasRestrictedMatterAccess?: boolean;
      canViewCdd?: boolean;
      canBypassEmployeeCddVisibility?: boolean;
    },
  ) {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.countOpenUndertakingsForMatterInTx(tx, ctx, matterId, viewerId, options),
    );
  }

  public async listRegisterRecordsForClientInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    input: {
      subjectType: 'person' | 'organisation';
      subjectId: string;
      registerTypeKey?: string;
    },
    options?: { forShare?: boolean },
  ): Promise<RegisterRecord[]> {
    const subjectColumn =
      input.subjectType === 'organisation' ? 'organisation_id' : 'person_id';
    const params: unknown[] = [ctx.tenantId, input.subjectId];
    let typeClause = '';
    if (input.registerTypeKey) {
      params.push(input.registerTypeKey);
      typeClause = ` AND register_type_key = $${params.length}`;
    }
    const lockClause = options?.forShare ? ' FOR SHARE' : '';
    const res = await tx.query<DbRegisterRecordRow>(
      `SELECT *
         FROM public.register_records
        WHERE tenant_id = $1
          AND ${subjectColumn} = $2${typeClause}
        ORDER BY updated_at DESC, created_at DESC, id ASC${lockClause}`,
      params,
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'register_records.listForClientInTx');
      return mapRegisterRecordRow(row);
    });
  }

  public async listTransitionsForRecordInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    registerRecordId: string,
  ): Promise<RegisterTransition[]> {
    const res = await tx.query<DbRegisterTransitionRow>(
      `SELECT *
         FROM public.register_transitions
        WHERE tenant_id = $1
          AND register_record_id = $2
        ORDER BY transitioned_at ASC, id ASC`,
      [ctx.tenantId, registerRecordId],
    );
    return res.rows.map((row) => {
      this.assertRowTenant(ctx, row.tenant_id, 'register_transitions.listInTx');
      return mapRegisterTransitionRow(row);
    });
  }

  public async lockAndExecuteTransitionInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      recordId: string;
      transitionKey: string;
      actorId: string;
      comment: string | null;
      validateAndCompute: (
        lockedRecord: RegisterRecord,
        priorTransitions: readonly RegisterTransition[],
      ) =>
        | {
            nextStatus: string;
            setsDecidedAt: boolean;
            mergedFieldValues: Record<string, unknown>;
            dueAt?: string | null;
            reviewAt?: string | null;
            extraPayload?: Record<string, unknown>;
          }
        | Promise<{
            nextStatus: string;
            setsDecidedAt: boolean;
            mergedFieldValues: Record<string, unknown>;
            dueAt?: string | null;
            reviewAt?: string | null;
            extraPayload?: Record<string, unknown>;
          }>;
      buildAuditEntries?: (result: {
        previousRecord: RegisterRecord;
        updatedRecord: RegisterRecord;
        transition: RegisterTransition;
      }) => readonly FirmAuditEntryInput[];
    },
  ): Promise<{
    previousRecord: RegisterRecord;
    updatedRecord: RegisterRecord;
    transition: RegisterTransition;
  }> {
    const lockRes = await tx.query<DbRegisterRecordRow>(
      `SELECT * FROM public.register_records
       WHERE tenant_id = $1 AND id = $2
       FOR UPDATE`,
      [ctx.tenantId, params.recordId],
    );
    const lockedRow = lockRes.rows[0];
    if (!lockedRow) {
      throw createRegisterDomainError(
        REGISTER_DOMAIN_ERROR_CODES.NOT_FOUND,
        `Register record "${params.recordId}" not found.`,
      );
    }
    this.assertRowTenant(ctx, lockedRow.tenant_id, 'register_records.transition.lock');
    const previousRecord = mapRegisterRecordRow(lockedRow);

    const priorTransitions = await this.listTransitionsForRecordInTx(
      tx,
      ctx,
      params.recordId,
    );

    const computed = await params.validateAndCompute(
      previousRecord,
      priorTransitions,
    );
    const nowIso = new Date().toISOString();
    const decidedById = computed.setsDecidedAt
      ? params.actorId
      : previousRecord.decidedById;
    const decidedAt = computed.setsDecidedAt ? nowIso : previousRecord.decidedAt;
    const nextDueAt =
      computed.dueAt !== undefined ? computed.dueAt : previousRecord.dueAt;
    const nextReviewAt =
      computed.reviewAt !== undefined ? computed.reviewAt : previousRecord.reviewAt;

    const updRes = await tx.query<DbRegisterRecordRow>(
      `UPDATE public.register_records
       SET status = $3,
           decided_by_id = $4,
           decided_at = $5::timestamptz,
           due_at = $6::timestamptz,
           review_at = $7::timestamptz,
           field_values_json = $8::jsonb,
           row_version = row_version + 1,
           updated_by_id = $9,
           updated_at = $10::timestamptz
       WHERE tenant_id = $1 AND id = $2
       RETURNING *`,
      [
        ctx.tenantId,
        params.recordId,
        computed.nextStatus,
        decidedById,
        decidedAt,
        nextDueAt,
        nextReviewAt,
        JSON.stringify(computed.mergedFieldValues),
        params.actorId,
        nowIso,
      ],
    );
    const updatedRow = updRes.rows[0]!;
    this.assertRowTenant(ctx, updatedRow.tenant_id, 'register_records.transition.update');
    const updatedRecord = mapRegisterRecordRow(updatedRow);

    const transitionId = await this.allocateTransitionIdInTx(tx, ctx);
    const trRes = await tx.query<DbRegisterTransitionRow>(
      `INSERT INTO public.register_transitions (
         tenant_id, id, register_record_id, register_type_key,
         transition_key, from_status, to_status, actor_id,
         comment, payload_json, correlation_id, transitioned_at
       )
       VALUES (
         $1, $2, $3, $4,
         $5, $6, $7, $8,
         $9, $10::jsonb, $11, $12::timestamptz
       )
       RETURNING *`,
      [
        ctx.tenantId,
        transitionId,
        updatedRecord.id,
        updatedRecord.registerTypeKey,
        params.transitionKey,
        previousRecord.status,
        updatedRecord.status,
        params.actorId,
        params.comment,
        JSON.stringify(computed.extraPayload ?? {}),
        ctx.correlationId,
        nowIso,
      ],
    );
    const transitionRow = trRes.rows[0]!;
    this.assertRowTenant(ctx, transitionRow.tenant_id, 'register_transitions.insert');
    const transition = mapRegisterTransitionRow(transitionRow);

    if (params.buildAuditEntries) {
      const auditEntries = params.buildAuditEntries({
        previousRecord,
        updatedRecord,
        transition,
      });
      if (auditEntries.length > 0) {
        await this.auditRepo.appendAuditEntries(ctx, auditEntries);
      }
    }

    return {
      previousRecord,
      updatedRecord,
      transition,
    };
  }

  public async lockAndExecuteTransition(
    ctx: TenantContext,
    params: {
      recordId: string;
      transitionKey: string;
      actorId: string;
      comment: string | null;
      validateAndCompute: (
        lockedRecord: RegisterRecord,
        priorTransitions: readonly RegisterTransition[],
      ) =>
        | {
            nextStatus: string;
            setsDecidedAt: boolean;
            mergedFieldValues: Record<string, unknown>;
            dueAt?: string | null;
            reviewAt?: string | null;
            extraPayload?: Record<string, unknown>;
          }
        | Promise<{
            nextStatus: string;
            setsDecidedAt: boolean;
            mergedFieldValues: Record<string, unknown>;
            dueAt?: string | null;
            reviewAt?: string | null;
            extraPayload?: Record<string, unknown>;
          }>;
      buildAuditEntries?: (result: {
        previousRecord: RegisterRecord;
        updatedRecord: RegisterRecord;
        transition: RegisterTransition;
      }) => readonly FirmAuditEntryInput[];
    },
  ): Promise<{
    previousRecord: RegisterRecord;
    updatedRecord: RegisterRecord;
    transition: RegisterTransition;
  }> {
    return this.withTenantTransaction(ctx, (tx) =>
      this.lockAndExecuteTransitionInTx(tx, ctx, params),
    );
  }

  /**
   * Re-checks an undertaking's type, status (`open` | `varied`), and local due date under
   * `FOR UPDATE` lock (R1096). Writes nothing if the locked row no longer qualifies.
   */
  public async tryAutoMarkUndertakingOverdue(
    ctx: TenantContext,
    params: {
      recordId: string;
      localDateYmd: string;
      timeZone: string;
      actorId: string;
      comment: string;
      nowIso: string;
    },
  ): Promise<{ transitioned: boolean; record: RegisterRecord }> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const lockRes = await tx.query<DbRegisterRecordRow>(
        `SELECT * FROM public.register_records
          WHERE tenant_id = $1 AND id = $2
          FOR UPDATE`,
        [ctx.tenantId, params.recordId],
      );
      const lockedRow = lockRes.rows[0];
      if (!lockedRow) {
        throw createRegisterDomainError(
          REGISTER_DOMAIN_ERROR_CODES.NOT_FOUND,
          `Register record "${params.recordId}" not found.`,
        );
      }
      this.assertRowTenant(ctx, lockedRow.tenant_id, 'register_records.autoOverdue.lock');
      const previousRecord = mapRegisterRecordRow(lockedRow);
      const dueLocalYmd = previousRecord.dueAt
        ? resolveIsoTimestampToLocalYmd(previousRecord.dueAt, params.timeZone)
        : null;
      if (
        previousRecord.registerTypeKey !== 'undertaking' ||
        (previousRecord.status !== 'open' && previousRecord.status !== 'varied') ||
        !dueLocalYmd ||
        !(dueLocalYmd < params.localDateYmd)
      ) {
        return { transitioned: false, record: previousRecord };
      }

      const updRes = await tx.query<DbRegisterRecordRow>(
        `UPDATE public.register_records
            SET status = 'overdue',
                row_version = row_version + 1,
                updated_by_id = $3,
                updated_at = $4::timestamptz
          WHERE tenant_id = $1 AND id = $2
          RETURNING *`,
        [ctx.tenantId, params.recordId, params.actorId, params.nowIso],
      );
      const updatedRow = updRes.rows[0]!;
      this.assertRowTenant(ctx, updatedRow.tenant_id, 'register_records.autoOverdue.update');
      const updatedRecord = mapRegisterRecordRow(updatedRow);

      const transitionId = await this.allocateTransitionIdInTx(tx, ctx);
      const trRes = await tx.query<DbRegisterTransitionRow>(
        `INSERT INTO public.register_transitions (
           tenant_id, id, register_record_id, register_type_key,
           transition_key, from_status, to_status, actor_id,
           comment, payload_json, correlation_id, transitioned_at
         )
         VALUES (
           $1, $2, $3, $4,
           'mark_overdue', $5, 'overdue', $6,
           $7, '{}'::jsonb, $8, $9::timestamptz
         )
         RETURNING *`,
        [
          ctx.tenantId,
          transitionId,
          updatedRecord.id,
          updatedRecord.registerTypeKey,
          previousRecord.status,
          params.actorId,
          params.comment,
          ctx.correlationId,
          params.nowIso,
        ],
      );
      this.assertRowTenant(ctx, trRes.rows[0]!.tenant_id, 'register_transitions.autoOverdue.insert');

      await this.auditRepo.appendAuditEntries(ctx, [
        {
          recordType: 'register_record',
          recordId: updatedRecord.id,
          action: 'status-change',
          field: 'Status',
          oldValue: previousRecord.status,
          newValue: 'overdue (automatic)',
          byId: params.actorId,
          at: params.nowIso,
        },
      ]);

      return { transitioned: true, record: updatedRecord };
    });
  }

  public async updateRegisterRecordOwnerInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      recordId: string;
      newOwnerId: string;
      expectedRowVersion?: number;
      updatedById: string;
    },
  ): Promise<{ previousRecord: RegisterRecord; updatedRecord: RegisterRecord }> {
    const lockRes = await tx.query<DbRegisterRecordRow>(
      `SELECT * FROM public.register_records
       WHERE tenant_id = $1 AND id = $2
       FOR UPDATE`,
      [ctx.tenantId, params.recordId],
    );
    const lockedRow = lockRes.rows[0];
    if (!lockedRow) {
      throw createRegisterDomainError(
        REGISTER_DOMAIN_ERROR_CODES.NOT_FOUND,
        `Register record "${params.recordId}" not found.`,
      );
    }
    this.assertRowTenant(ctx, lockedRow.tenant_id, 'register_records.updateOwner.lock');
    const previousRecord = mapRegisterRecordRow(lockedRow);
    if (
      params.expectedRowVersion !== undefined &&
      previousRecord.rowVersion !== params.expectedRowVersion
    ) {
      throw createRegisterDomainError(
        REGISTER_DOMAIN_ERROR_CODES.CONCURRENCY_CONFLICT,
        `Register record "${params.recordId}" modified concurrently (expected ${params.expectedRowVersion}, actual ${previousRecord.rowVersion}).`,
      );
    }
    const nowIso = new Date().toISOString();
    const updRes = await tx.query<DbRegisterRecordRow>(
      `UPDATE public.register_records
          SET owner_id = $3,
              row_version = row_version + 1,
              updated_by_id = $4,
              updated_at = $5::timestamptz
        WHERE tenant_id = $1 AND id = $2
        RETURNING *`,
      [ctx.tenantId, params.recordId, params.newOwnerId, params.updatedById, nowIso],
    );
    const updatedRow = updRes.rows[0]!;
    this.assertRowTenant(ctx, updatedRow.tenant_id, 'register_records.updateOwner.return');
    return { previousRecord, updatedRecord: mapRegisterRecordRow(updatedRow) };
  }

  public async updateRegisterRecordDetailsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    params: {
      recordId: string;
      expectedRowVersion?: number;
      title?: string;
      assignedApproverId?: string | null;
      dueAt?: string | null;
      reviewAt?: string | null;
      fieldValues?: Record<string, unknown>;
      nextStatus?: string;
      updatedById: string;
      transitionComment?: string | null;
      transitionKey?: string | null;
      validateLockedRecordInTx?: (lockedRecord: RegisterRecord) => Promise<void> | void;
      computeNextStatusInTx?: (lockedRecord: RegisterRecord) => Promise<{
        nextStatus: string;
        transitionKey: string;
        transitionComment: string | null;
      } | null>;
    },
  ): Promise<{ previousRecord: RegisterRecord; updatedRecord: RegisterRecord }> {
    const lockRes = await tx.query<DbRegisterRecordRow>(
      `SELECT * FROM public.register_records
       WHERE tenant_id = $1 AND id = $2
       FOR UPDATE`,
      [ctx.tenantId, params.recordId],
    );
    const lockedRow = lockRes.rows[0];
    if (!lockedRow) {
      throw createRegisterDomainError(
        REGISTER_DOMAIN_ERROR_CODES.NOT_FOUND,
        `Register record "${params.recordId}" not found.`,
      );
    }
    this.assertRowTenant(ctx, lockedRow.tenant_id, 'register_records.updateDetailsInTx.lock');
    const previousRecord = mapRegisterRecordRow(lockedRow);
    if (
      params.expectedRowVersion !== undefined &&
      previousRecord.rowVersion !== params.expectedRowVersion
    ) {
      throw createRegisterDomainError(
        REGISTER_DOMAIN_ERROR_CODES.CONCURRENCY_CONFLICT,
        `Register record "${params.recordId}" modified concurrently (expected ${params.expectedRowVersion}, actual ${previousRecord.rowVersion}).`,
      );
    }
    if (params.validateLockedRecordInTx) {
      await params.validateLockedRecordInTx(previousRecord);
    }
    const computedStatus = params.computeNextStatusInTx
      ? await params.computeNextStatusInTx(previousRecord)
      : null;
    const nowIso = new Date().toISOString();
    const mergedFields = {
      ...previousRecord.fieldValues,
      ...(params.fieldValues ?? {}),
    };
    const nextStatus = computedStatus?.nextStatus ?? params.nextStatus ?? previousRecord.status;
    const effectiveTransitionKey = computedStatus?.transitionKey ?? params.transitionKey ?? 'due_date_extended';
    const effectiveTransitionComment =
      computedStatus !== null ? computedStatus.transitionComment : (params.transitionComment ?? null);
    const updRes = await tx.query<DbRegisterRecordRow>(
      `UPDATE public.register_records
       SET title = $3,
           assigned_approver_id = $4,
           due_at = $5::timestamptz,
           review_at = $6::timestamptz,
           field_values_json = $7::jsonb,
           status = $8,
           row_version = row_version + 1,
           updated_by_id = $9,
           updated_at = $10::timestamptz
       WHERE tenant_id = $1 AND id = $2
       RETURNING *`,
      [
        ctx.tenantId,
        params.recordId,
        params.title !== undefined ? params.title : previousRecord.title,
        params.assignedApproverId !== undefined
          ? params.assignedApproverId
          : previousRecord.assignedApproverId,
        params.dueAt !== undefined ? params.dueAt : previousRecord.dueAt,
        params.reviewAt !== undefined ? params.reviewAt : previousRecord.reviewAt,
        JSON.stringify(mergedFields),
        nextStatus,
        params.updatedById,
        nowIso,
      ],
    );
    const updatedRow = updRes.rows[0]!;
    this.assertRowTenant(ctx, updatedRow.tenant_id, 'register_records.updateDetailsInTx.return');
    if (nextStatus !== previousRecord.status) {
      const trId = `RTR-${randomUUID().slice(0, 12).toUpperCase()}`;
      await tx.query(
        `INSERT INTO public.register_transitions (
           tenant_id, id, register_record_id, register_type_key,
           transition_key, from_status, to_status, actor_id,
           comment, payload_json, correlation_id, transitioned_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, '{}'::jsonb, $10, $11::timestamptz)`,
        [
          ctx.tenantId,
          trId,
          params.recordId,
          previousRecord.registerTypeKey,
          effectiveTransitionKey,
          previousRecord.status,
          nextStatus,
          params.updatedById,
          effectiveTransitionComment,
          ctx.correlationId,
          nowIso,
        ],
      );
    }
    return { previousRecord, updatedRecord: mapRegisterRecordRow(updatedRow) };
  }

  public async listReminderCandidateRecords(
    ctx: TenantContext,
    options?: { excludeTerminalByType?: Record<string, readonly string[]> },
  ): Promise<RegisterRecord[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const excludeTypes: string[] = [];
      const excludeStatuses: string[] = [];
      if (options?.excludeTerminalByType) {
        for (const [rtype, statuses] of Object.entries(options.excludeTerminalByType)) {
          for (const st of statuses) {
            excludeTypes.push(rtype);
            excludeStatuses.push(st);
          }
        }
      }
      const res =
        excludeTypes.length > 0
          ? await tx.query<DbRegisterRecordRow>(
              `SELECT * FROM public.register_records r
               WHERE r.tenant_id = $1
                 AND (r.due_at IS NOT NULL OR r.review_at IS NOT NULL)
                 AND NOT EXISTS (
                   SELECT 1
                     FROM unnest($2::text[], $3::text[]) AS term(rtype, rstatus)
                    WHERE term.rtype = r.register_type_key
                      AND term.rstatus = r.status
                 )
               ORDER BY COALESCE(r.due_at, r.review_at) ASC, r.id ASC`,
              [ctx.tenantId, excludeTypes, excludeStatuses],
            )
          : await tx.query<DbRegisterRecordRow>(
              `SELECT * FROM public.register_records
               WHERE tenant_id = $1
                 AND (due_at IS NOT NULL OR review_at IS NOT NULL)
               ORDER BY COALESCE(due_at, review_at) ASC, id ASC`,
              [ctx.tenantId],
            );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'register_records.reminderCandidates');
        return mapRegisterRecordRow(row);
      });
    });
  }

  public async listAllRegisterRecordsUnfiltered(
    ctx: TenantContext,
  ): Promise<RegisterRecord[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<DbRegisterRecordRow>(
        `SELECT * FROM public.register_records
         WHERE tenant_id = $1
         ORDER BY created_at ASC, id ASC`,
        [ctx.tenantId],
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'register_records.listAllUnfiltered');
        return mapRegisterRecordRow(row);
      });
    });
  }

  public async listReminderStatesForTenant(
    ctx: TenantContext,
  ): Promise<RegisterReminderState[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<DbRegisterReminderStateRow>(
        `SELECT * FROM public.register_reminder_states
         WHERE tenant_id = $1
         ORDER BY updated_at DESC`,
        [ctx.tenantId],
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'register_reminder_states.list');
        return mapRegisterReminderStateRow(row);
      });
    });
  }

  public async tryAcquireReminderDispatchInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    input: {
      registerRecordId: string;
      idempotencyKey: string;
      triggerKind: RegisterReminderTriggerKind;
      stageDaysBefore: number;
      lastNotifiedAt: string | null;
      lastSkippedReason: RegisterReminderSkippedReason | null;
      metadata?: Record<string, unknown>;
    },
  ): Promise<boolean> {
    const res = await tx.query<{ tenant_id: string }>(
      `INSERT INTO public.register_reminder_states (
         tenant_id, register_record_id, idempotency_key, trigger_kind,
         stage_days_before, last_notified_at, last_skipped_reason,
         metadata_json, updated_at
       )
       VALUES (
         $1, $2, $3, $4,
         $5, $6::timestamptz, $7,
         $8::jsonb, NOW()
       )
       ON CONFLICT (tenant_id, register_record_id, trigger_kind, stage_days_before)
       DO UPDATE SET
         idempotency_key = EXCLUDED.idempotency_key,
         last_notified_at = EXCLUDED.last_notified_at,
         last_skipped_reason = EXCLUDED.last_skipped_reason,
         metadata_json = EXCLUDED.metadata_json,
         updated_at = NOW()
       WHERE public.register_reminder_states.idempotency_key <> EXCLUDED.idempotency_key
       RETURNING tenant_id`,
      [
        ctx.tenantId,
        input.registerRecordId,
        input.idempotencyKey,
        input.triggerKind,
        input.stageDaysBefore,
        input.lastNotifiedAt,
        input.lastSkippedReason,
        JSON.stringify(input.metadata ?? {}),
      ],
    );
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'register_reminder_states.tryAcquire');
    }
    return res.rowCount > 0;
  }

  public async deleteRegisterRecordById(
    ctx: TenantContext,
    recordId: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<{ tenant_id: string }>(
        `DELETE FROM public.register_records WHERE tenant_id = $1 AND id = $2 RETURNING tenant_id`,
        [ctx.tenantId, recordId],
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'register_records.delete');
      }
      return res.rowCount > 0;
    });
  }

  /**
   * Lists pending `high_risk_opening` register records across the entire tenant (never
   * truncated to the most recent 200 register records) ordered oldest first with an exact
   * visibility-filtered total count (`R1054`).
   */
  public async listVisiblePendingHroWithCount(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly statuses: readonly ('pending_partner' | 'pending_compliance')[];
      readonly hasRestrictedMatterAccess?: boolean;
      readonly limit?: number;
      readonly offset?: number;
    },
  ): Promise<{ items: RegisterRecord[]; totalCount: number }> {
    const cleanStatuses = Array.from(
      new Set(
        options.statuses.filter(
          (s): s is 'pending_partner' | 'pending_compliance' =>
            s === 'pending_partner' || s === 'pending_compliance',
        ),
      ),
    );
    if (cleanStatuses.length === 0) {
      return { items: [], totalCount: 0 };
    }
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'register',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const whereSql = [
        'r.tenant_id = $1',
        "r.register_type_key = 'high_risk_opening'",
        'r.status = ANY($4::text[])',
        buildCteRegisterRecordVisibleSql('r'),
      ].join(' AND ');
      if (offset === 0) {
        const res = await tx.query<DbRegisterRecordRow & { _total_count: number }>(
          `${ctePrefix}SELECT r.*, COUNT(*) OVER()::int AS _total_count
           FROM public.register_records r
           WHERE ${whereSql}
           ORDER BY r.created_at ASC, r.id ASC
           LIMIT $5`,
          [ctx.tenantId, viewerId, hasRestrictedMatterAccess, cleanStatuses, limit],
        );
        if (res.rows.length === 0) {
          return { items: [], totalCount: 0 };
        }
        const totalCount = Number(res.rows[0]?._total_count ?? 0);
        const items = res.rows.map((row) => {
          this.assertRowTenant(ctx, row.tenant_id, 'register_records.listVisiblePendingHroWithCount');
          return mapRegisterRecordRow(row);
        });
        return { items, totalCount };
      }
      const countRes = await tx.query<{ cnt: number }>(
        `${ctePrefix}SELECT COUNT(*)::int AS cnt
         FROM public.register_records r
         WHERE ${whereSql}`,
        [ctx.tenantId, viewerId, hasRestrictedMatterAccess, cleanStatuses],
      );
      const totalCount = Number(countRes.rows[0]?.cnt ?? 0);
      if (totalCount === 0) {
        return { items: [], totalCount: 0 };
      }
      const res = await tx.query<DbRegisterRecordRow>(
        `${ctePrefix}SELECT r.*
         FROM public.register_records r
         WHERE ${whereSql}
         ORDER BY r.created_at ASC, r.id ASC
         LIMIT $5 OFFSET $6`,
        [ctx.tenantId, viewerId, hasRestrictedMatterAccess, cleanStatuses, limit, offset],
      );
      const items = res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'register_records.listVisiblePendingHroWithCount');
        return mapRegisterRecordRow(row);
      });
      return { items, totalCount };
    });
  }

  /**
   * Lists open undertakings (and tenant `file_review` records for `all_visible` scope)
   * with an exact visibility-filtered SQL count and bounded limit (`S2-D19`, `B47` partial).
   * Reuses any ambient tenant read transaction (zero nested connections).
   */
  public async listHomeOpenUndertakingsWithCount(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly scope: 'all_visible' | 'fee_earner' | 'partner';
      readonly targetPersonIds?: readonly string[];
      readonly terminalUndertakingStatuses?: readonly string[];
      readonly terminalFileReviewStatuses?: readonly string[];
      readonly hasRestrictedMatterAccess?: boolean;
      readonly limit?: number;
    },
  ): Promise<{ items: RegisterRecord[]; totalCount: number }> {
    const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 8)));
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    const targetPersonIds = Array.from(
      new Set((options.targetPersonIds ?? [viewerId]).filter(Boolean)),
    );
    const terminalUndertakingStatuses = Array.from(
      new Set(
        (options.terminalUndertakingStatuses ?? ['discharged', 'cancelled']).filter(Boolean),
      ),
    );
    const terminalFileReviewStatuses = Array.from(
      new Set(
        (
          options.terminalFileReviewStatuses ?? [
            'closed',
            'completed',
            'resolved',
            'cancelled',
            'discharged',
            'approved',
            'rejected',
            'withdrawn',
          ]
        ).filter(Boolean),
      ),
    );
    if (options.scope !== 'all_visible' && targetPersonIds.length === 0) {
      return { items: [], totalCount: 0 };
    }

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'register',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const params: unknown[] = [
        ctx.tenantId,
        viewerId,
        hasRestrictedMatterAccess,
        terminalUndertakingStatuses,
      ];
      const clauses: string[] = [
        'r.tenant_id = $1',
        buildCteRegisterRecordVisibleSql('r'),
      ];

      if (options.scope === 'all_visible') {
        params.push(terminalFileReviewStatuses);
        const frParam = params.length;
        clauses.push(
          `(
            (r.register_type_key = 'undertaking' AND r.status <> ALL($4::text[]))
            OR (r.register_type_key = 'file_review' AND r.status <> ALL($${frParam}::text[]))
          )`,
        );
      } else {
        params.push(targetPersonIds);
        const tpParam = `$${params.length}::text[]`;
        clauses.push("r.register_type_key = 'undertaking'");
        clauses.push('r.status <> ALL($4::text[])');
        if (options.scope === 'partner') {
          clauses.push(
            `(
              r.owner_id = ANY(${tpParam})
              OR COALESCE(r.field_values_json->>'givenByPersonId', '') = ANY(${tpParam})
              OR EXISTS (
                SELECT 1
                FROM public.matters um
                WHERE um.tenant_id = r.tenant_id
                  AND um.id = r.matter_id
                  AND (
                    COALESCE(um.supervisor_id, '') = ANY(${tpParam})
                    OR COALESCE(um.responsible_partner_id, '') = ANY(${tpParam})
                    OR COALESCE(um.opening_record_json->>'relationshipPartnerId', '') = ANY(${tpParam})
                  )
              )
            )`,
          );
        } else {
          clauses.push(
            `(
              r.owner_id = ANY(${tpParam})
              OR COALESCE(r.field_values_json->>'givenByPersonId', '') = ANY(${tpParam})
              OR EXISTS (
                SELECT 1
                FROM public.matters um
                WHERE um.tenant_id = r.tenant_id
                  AND um.id = r.matter_id
                  AND (
                    COALESCE(um.responsible_fee_earner_id, '') = ANY(${tpParam})
                    OR COALESCE(um.supervisor_id, '') = ANY(${tpParam})
                    OR COALESCE(um.responsible_partner_id, '') = ANY(${tpParam})
                    OR COALESCE(um.opening_record_json->>'relationshipPartnerId', '') = ANY(${tpParam})
                    OR (
                      jsonb_typeof(um.opening_record_json->'teamMemberIds') = 'array'
                      AND EXISTS (
                        SELECT 1
                        FROM jsonb_array_elements_text(um.opening_record_json->'teamMemberIds') AS tm(val)
                        WHERE tm.val = ANY(${tpParam})
                      )
                    )
                  )
              )
            )`,
          );
        }
      }

      params.push(limit);
      const limitParam = params.length;

      const res = await tx.query<DbRegisterRecordRow & { _total_count: number }>(
        `${ctePrefix}SELECT r.*, COUNT(*) OVER()::int AS _total_count
         FROM public.register_records r
         WHERE ${clauses.join(' AND ')}
         ORDER BY COALESCE(r.due_at, r.review_at) ASC NULLS LAST, r.created_at ASC, r.id ASC
         LIMIT $${limitParam}`,
        params,
      );
      if (res.rows.length === 0) {
        return { items: [], totalCount: 0 };
      }
      const totalCount = Number(res.rows[0]?._total_count ?? 0);
      const items = res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'register_records.listHomeOpenUndertakingsWithCount');
        return mapRegisterRecordRow(row);
      });
      return { items, totalCount };
    });
  }

  /**
   * Returns a strictly viewer-filtered count of open undertakings for Administration.
   * Never reveals undertakings linked to barred or staff matters hidden from the viewer.
   */
  public async countVisibleOpenUndertakingsForAdmin(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      readonly terminalStatuses?: readonly string[];
      readonly hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<number> {
    const hasRestrictedMatterAccess = Boolean(options?.hasRestrictedMatterAccess);
    const terminalStatuses = Array.from(
      new Set((options?.terminalStatuses ?? ['discharged', 'cancelled']).filter(Boolean)),
    );
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'register',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const res = await tx.query<{ cnt: number }>(
        `${ctePrefix}SELECT COUNT(*)::int AS cnt
         FROM public.register_records r
         WHERE r.tenant_id = $1
           AND r.register_type_key = 'undertaking'
           AND r.status <> ALL($4::text[])
           AND ${buildCteRegisterRecordVisibleSql('r')}`,
        [ctx.tenantId, viewerId, hasRestrictedMatterAccess, terminalStatuses],
      );
      return Number(res.rows[0]?.cnt ?? 0);
    });
  }

  public async countAllTenantRegisterRows(ctx: TenantContext): Promise<{
    registerRecords: number;
    registerTransitions: number;
    registerReminderStates: number;
  }> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const [recRes, trRes, remRes] = await Promise.all([
        tx.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM public.register_records WHERE tenant_id = $1`,
          [ctx.tenantId],
        ),
        tx.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM public.register_transitions WHERE tenant_id = $1`,
          [ctx.tenantId],
        ),
        tx.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM public.register_reminder_states WHERE tenant_id = $1`,
          [ctx.tenantId],
        ),
      ]);
      return {
        registerRecords: Number(recRes.rows[0]?.count ?? '0'),
        registerTransitions: Number(trRes.rows[0]?.count ?? '0'),
        registerReminderStates: Number(remRes.rows[0]?.count ?? '0'),
      };
    });
  }

  public async getOrInitUndertakingReminderRolloutDate(
    ctx: TenantContext,
    localDateIso: string,
  ): Promise<string> {
    return this.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        `INSERT INTO public.undertaking_reminder_rollout (tenant_id, rollout_start_date, recorded_at)
         VALUES ($1, $2::date, NOW())
         ON CONFLICT (tenant_id) DO NOTHING`,
        [ctx.tenantId, localDateIso],
      );
      const res = await tx.query<{
        tenant_id: string;
        rollout_start_date: string | Date;
      }>(
        `SELECT tenant_id, TO_CHAR(rollout_start_date, 'YYYY-MM-DD') AS rollout_start_date
           FROM public.undertaking_reminder_rollout
          WHERE tenant_id = $1
          LIMIT 1`,
        [ctx.tenantId],
      );
      const row = res.rows[0];
      if (!row) {
        return localDateIso;
      }
      this.assertRowTenant(ctx, row.tenant_id, 'undertaking_reminder_rollout');
      return String(row.rollout_start_date).slice(0, 10);
    });
  }

  public async clearTenantData(ctx: TenantContext): Promise<void> {
    await this.withTenantTransaction(ctx, async (tx) => {
      await tx.query(`DELETE FROM public.undertaking_reminder_rollout WHERE tenant_id = $1`, [
        ctx.tenantId,
      ]);
      await tx.query(`DELETE FROM public.register_reminder_states WHERE tenant_id = $1`, [
        ctx.tenantId,
      ]);
      await tx.query(`DELETE FROM public.register_transitions WHERE tenant_id = $1`, [
        ctx.tenantId,
      ]);
      await tx.query(`DELETE FROM public.register_records WHERE tenant_id = $1`, [
        ctx.tenantId,
      ]);
    });
  }
}
