/**
 * Tenant-Scoped Task, Notification, Sign-Off & Recently-Viewed Repository
 * (`core/src/tenancy/taskWorkflowRepository.ts`).
 *
 * Enforces ADR 0028 & Platform Architecture Standard §§4, 7, 8 (`R401`, `R402`, `R403`, `S0-17a`):
 * 1. Every read (`withTenantReadTransaction`) and write (`withTenantTransaction`) executes
 *    inside an explicit transaction after `SET LOCAL ROLE "<role_tenant_slug_env>"`.
 * 2. Every query predicates on `tenant_id = $1` bound from verified `TenantContext.tenantId`,
 *    and every returned row is verified via `this.assertRowTenant(row, ctx)`.
 * 3. Data-layer visibility filtering hides:
 *    - Tasks linked (`task_linked_records` or `linked_key_date_id`) to a restricted matter,
 *      a hidden enquiry (including personal Drafts or enquiries converted into restricted matters),
 *      a hidden quote (including quotes converted into restricted matters), or a key date on a restricted matter.
 *    - Sign-off requests on a restricted matter unless `viewerId` is in `matters.restricted_access_user_ids_json`.
 *    - Notifications and recently-viewed IDs referencing a record hidden from `viewerId`.
 * 4. Sequence allocation (`TSK-`, `NTF-`, `SO-`) uses `tenant_task_id_seq`,
 *    `tenant_notification_id_seq`, `tenant_sign_off_id_seq`, and `tenant_record_sequences` without `setval` (`R460`).
 */

import type {
  FirmAuditEntryInput as AppendTenantAuditEntryInput,
  TenantContext,
} from '../api/index';
import type { TenantPostgresPoolManager } from './postgresPoolManager';

// ============================================================================
// Shared Home SQL field-precedence helpers (S2-04b-1, Corrections 4, 5 & 7)
// ============================================================================

export const HOME_TASK_DUE_TEXT_SQL =
  "COALESCE(t.due_at, CASE WHEN jsonb_typeof(t.profile_json->'dueAt') = 'string' THEN t.profile_json->>'dueAt' ELSE NULL END, '')";

export const HOME_TASK_DUE_DATE10_SQL = `left(${HOME_TASK_DUE_TEXT_SQL}, 10)`;

export const HOME_TASK_STATUS_SQL =
  "COALESCE(NULLIF(t.status, ''), CASE WHEN jsonb_typeof(t.profile_json->'status') = 'string' THEN NULLIF(t.profile_json->>'status', '') ELSE NULL END, 'To do')";

export const HOME_TASK_OPEN_SQL = `(${HOME_TASK_STATUS_SQL} IN ('To do', 'In progress', 'Waiting'))`;

export const HOME_TASK_TYPE_ID_SQL =
  "COALESCE(t.task_type_id, CASE WHEN jsonb_typeof(t.profile_json->'taskTypeId') = 'string' THEN t.profile_json->>'taskTypeId' ELSE NULL END, '')";

export const HOME_TASK_PRIORITY_ID_SQL =
  "COALESCE(t.priority_id, CASE WHEN jsonb_typeof(t.profile_json->'priorityId') = 'string' THEN t.profile_json->>'priorityId' ELSE NULL END, '')";

export const HOME_TASK_TITLE_SQL =
  "COALESCE(t.title, CASE WHEN jsonb_typeof(t.profile_json->'title') = 'string' THEN t.profile_json->>'title' ELSE NULL END, '')";

export const HOME_TASK_IS_HIGH_OR_URGENT_SQL =
  `(lower(${HOME_TASK_PRIORITY_ID_SQL}) LIKE '%high%' OR lower(${HOME_TASK_PRIORITY_ID_SQL}) LIKE '%urgent%')`;

/**
 * Matches `mapRowToSignOff`: non-empty `field_values_json->>'legacySignOffStatus'`
 * wins over the mapped `register_records.status` (S2-04b-1, Correction 7).
 */
export const HOME_SIGN_OFF_EFFECTIVE_STATUS_SQL = `COALESCE(
  NULLIF(CASE WHEN jsonb_typeof(r.field_values_json->'legacySignOffStatus') = 'string' THEN r.field_values_json->>'legacySignOffStatus' ELSE NULL END, ''),
  CASE r.status
    WHEN 'pending_approval' THEN 'Pending'
    WHEN 'discussing' THEN 'Discussing'
    WHEN 'approved' THEN 'Approved'
    WHEN 'rejected' THEN 'Rejected'
    ELSE r.status
  END
)`;

export const HOME_SIGN_OFF_REQUESTED_AT_SQL = `COALESCE(
  NULLIF(CASE WHEN jsonb_typeof(r.field_values_json->'legacyPayload'->'requestedAt') = 'string' THEN r.field_values_json->'legacyPayload'->>'requestedAt' ELSE NULL END, ''),
  to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
)`;

export interface HomeTaskSummaryCounts {
  readonly ownOpenCount: number;
  readonly ownOverdueCount: number;
  readonly ownDueTodayCount: number;
  readonly ownToDoOverdueCount: number;
  readonly ownToDoTodayCount: number;
  readonly ownToDoTomorrowCount: number;
  readonly teamOpenCount: number;
  readonly teamOverdueCount: number;
  readonly teamDueTodayCount: number;
  readonly teamToDoOverdueCount: number;
  readonly teamToDoTodayCount: number;
  readonly teamToDoTomorrowCount: number;
  readonly allOpenCount: number;
  readonly allOverdueCount: number;
  readonly allDueTodayCount: number;
  readonly allToDoOverdueCount: number;
  readonly allToDoTodayCount: number;
  readonly allToDoTomorrowCount: number;
  readonly lsQueueTotalCount: number;
  readonly lsQueueOverdueCount: number;
  readonly lsToDoOverdueCount: number;
  readonly lsToDoTodayCount: number;
  readonly lsToDoTomorrowCount: number;
  readonly waitingOnClientCount: number;
  readonly unassignedTeamTasksCount: number;
}

export interface HomeTaskWorkloadByPersonRow {
  readonly personId: string;
  readonly openCount: number;
  readonly overdueCount: number;
}

export interface HomeComplianceTasksByTeamRow {
  readonly teamId: string;
  readonly overdueCount: number;
  readonly dueThisWeekCount: number;
}

export interface HomeTasksBundleResult<T = TenantTaskRecord> {
  readonly summary: HomeTaskSummaryCounts;
  readonly toDoScope: 'own' | 'team' | 'all' | 'legal_secretary';
  readonly toDoItems: T[];
  readonly myTasksTodayItems: T[];
  readonly lsQueueItems: T[];
  readonly waitingOnClientItems: T[];
  readonly unassignedTeamItems: T[];
  readonly workloadRows: HomeTaskWorkloadByPersonRow[];
  readonly complianceRows: HomeComplianceTasksByTeamRow[];
}
import {
  TenantScopedRepository,
  type TenantSqlClient,
} from './tenantScopedRepository';
import { TenantAuditRepository } from './auditRepository';
import {
  buildCteDocumentHiddenSql,
  buildCteEnquiryHiddenSql,
  buildCteKeyDateHiddenSql,
  buildCteMatterHiddenSql,
  buildCteQuoteHiddenSql,
  buildCteRegisterRecordHiddenSql,
  buildCteRegisterRecordVisibleSql,
  buildCteTargetBarrierHiddenSql,
  buildCteTaskHiddenSql,
  buildCteTaskVisibleSql,
  buildEnquiryDraftOnlySqlPredicate,
  buildQuoteDraftOnlySqlPredicate,
  buildSignOffVisibleSqlPredicate,
  buildTaskVisibleSqlPredicate,
  buildVisibilityCteDefinitions,
  buildVisibilityCtePrefix,
} from './visibilitySql';
import { TenantRegisterRepository } from './registerRepository';
export interface TenantTaskLinkedRecord {
  recordType:
    | 'matter'
    | 'person'
    | 'organisation'
    | 'enquiry'
    | 'quote'
    | 'information_barrier';
  recordId: string;
}

export interface TenantTaskCommentRecord {
  id: string;
  authorId: string;
  at: string;
  text: string;
}

export interface TenantTaskChecklistItemRecord {
  id: string;
  text: string;
  completed: boolean;
  completedById?: string | null;
  completedAt?: string | null;
}

export interface TenantTaskRecord {
  id: string;
  reference: string;
  title: string;
  description: string;
  taskTypeId: string;
  priorityId: string;
  dueAt: string;
  assignedTeamId: string | null;
  assignedPersonId: string | null;
  assignedPersonIds?: string[];
  multiAssigneeMode?: 'shared' | 'separate';
  status: 'To do' | 'In progress' | 'Waiting' | 'Done' | 'Cancelled';
  linkedRecords: TenantTaskLinkedRecord[];
  createdById: string;
  createdAt: string;
  updatedById: string;
  updatedAt: string;
  completedById: string | null;
  completedAt: string | null;
  comments: TenantTaskCommentRecord[];
  checklist?: TenantTaskChecklistItemRecord[];
  autoTrigger?:
    | 'enquiry_contact'
    | 'non_engagement_letter'
    | 'complete_matter_opening'
    | 'conflict_check_draft'
    | 'conflict_check_review'
    | 'work_type_auto_task'
    | 'communication_chase_escalation'
    | 'barrier_leaver_reassignment'
    | null;
  linkedKeyDateId?: string | null;
  idempotencyKey?: string | null;
  systemKey?: string | null;
}

export interface TenantNotificationRecord {
  id: string;
  recipientId: string;
  kind: string;
  title: string;
  detail: string;
  href: string;
  recordId: string;
  matterId?: string | null;
  digestSentAt?: string | null;
  byId?: string | null;
  createdAt: string;
  read: boolean;
  readAt?: string | null;
}

export interface TenantSignOffRecord {
  id: string;
  kind: string;
  title: string;
  subtitle?: string;
  summary?: string;
  matterId?: string | null;
  matterNumber?: string;
  amountGbp?: number;
  requestedById: string;
  requestedAt: string;
  assignedPartnerId?: string | null;
  approverRole?: string;
  status: string;
  approvedById?: string | null;
  approvedAt?: string | null;
  discussionNote?: string | null;
  rowVersion?: number;
}

interface TaskRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  reference: string;
  title: string;
  description: string;
  status: string;
  task_type_id: string | null;
  priority_id: string | null;
  due_at: string | null;
  assigned_team_id: string | null;
  assigned_person_id: string | null;
  multi_assignee_mode: string | null;
  linked_key_date_id: string | null;
  system_key: string | null;
  auto_trigger: string | null;
  created_by_id: string | null;
  updated_by_id: string | null;
  completed_by_id: string | null;
  completed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  assigned_person_ids_json: string[] | null;
  linked_records_json: TenantTaskLinkedRecord[] | null;
  comments_json: TenantTaskCommentRecord[] | null;
  checklist_json: TenantTaskChecklistItemRecord[] | null;
  profile_json: Record<string, unknown> | null;
}

interface TaskLinkedRecordRow extends Record<string, unknown> {
  tenant_id: string;
  task_id: string;
  record_type: string;
  record_id: string;
  sort_order: number;
}

interface NotificationRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  user_id: string;
  kind: string;
  title: string;
  body: string;
  href: string;
  record_id: string;
  by_id: string | null;
  read: boolean;
  read_at: Date | string | null;
  digest_sent_at?: Date | string | null;
  matter_id?: string | null;
  created_at: Date | string;
  metadata_json: Record<string, unknown> | null;
}

interface RegisterSignOffRow extends Record<string, unknown> {
  tenant_id: string;
  id: string;
  register_type_key: string;
  reference: string;
  title: string;
  status: string;
  matter_id: string | null;
  owner_id: string | null;
  assigned_approver_id: string | null;
  decided_by_id: string | null;
  decided_at: Date | string | null;
  field_values_json: Record<string, unknown> | null;
  row_version?: number | string | null;
  created_at: Date | string;
}

function mapSignOffStatusToRegisterStatus(status: string): string {
  switch (status) {
    case 'Approved':
    case 'approved':
      return 'approved';
    case 'Rejected':
    case 'rejected':
      return 'rejected';
    case 'Discussing':
    case 'discussing':
      return 'discussing';
    case 'Pending':
    case 'pending_approval':
    default:
      return 'pending_approval';
  }
}

function mapRegisterStatusToSignOffStatus(status: string): string {
  switch (status) {
    case 'approved':
      return 'Approved';
    case 'rejected':
      return 'Rejected';
    case 'discussing':
      return 'Discussing';
    case 'pending_approval':
      return 'Pending';
    default:
      return status;
  }
}

interface RecentlyViewedRow extends Record<string, unknown> {
  tenant_id: string;
  user_id: string;
  items_json: string[] | null;
  updated_at: Date | string;
}

function toIsoString(value: Date | string | null | undefined): string {
  if (!value) {
    return new Date(0).toISOString();
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? String(value) : parsed.toISOString();
}

function toNullableIsoString(
  value: Date | string | null | undefined,
  fallback?: string | null,
): string | null {
  if (fallback !== undefined && fallback !== null) {
    return fallback;
  }
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  return String(value);
}

function createTaskWorkflowError(
  code: string,
  message: string,
): Error & { code: string } {
  const err = new Error(`${code}: ${message}`) as Error & { code: string };
  err.code = code;
  return err;
}

function mapRowToTask(
  row: TaskRow,
  linkedRows?: readonly TaskLinkedRecordRow[],
): TenantTaskRecord {
  const profile =
    row.profile_json && typeof row.profile_json === 'object'
      ? (structuredClone(row.profile_json) as Partial<TenantTaskRecord>)
      : {};
  const linkedRecords: TenantTaskLinkedRecord[] =
    linkedRows && linkedRows.length > 0
      ? linkedRows.map((lr) => ({
          recordType: lr.record_type as TenantTaskLinkedRecord['recordType'],
          recordId: lr.record_id,
        }))
      : Array.isArray(row.linked_records_json)
        ? structuredClone(row.linked_records_json)
        : Array.isArray(profile.linkedRecords)
          ? structuredClone(profile.linkedRecords)
          : [];

  const assignedPersonIds = Array.isArray(row.assigned_person_ids_json)
    ? [...row.assigned_person_ids_json]
    : profile.assignedPersonIds
      ? [...profile.assignedPersonIds]
      : undefined;

  const checklist = Array.isArray(row.checklist_json)
    ? structuredClone(row.checklist_json)
    : profile.checklist
      ? structuredClone(profile.checklist)
      : undefined;

  const result: TenantTaskRecord = {
    ...profile,
    id: row.id,
    reference: row.reference || profile.reference || row.id,
    title: row.title ?? profile.title ?? '',
    description: row.description ?? profile.description ?? '',
    taskTypeId: row.task_type_id ?? profile.taskTypeId ?? '',
    priorityId: row.priority_id ?? profile.priorityId ?? '',
    dueAt: row.due_at ?? profile.dueAt ?? '',
    assignedTeamId:
      row.assigned_team_id !== undefined
        ? row.assigned_team_id
        : (profile.assignedTeamId ?? null),
    assignedPersonId:
      row.assigned_person_id !== undefined
        ? row.assigned_person_id
        : (profile.assignedPersonId ?? null),
    status: (row.status || profile.status || 'To do') as TenantTaskRecord['status'],
    linkedRecords,
    createdById: row.created_by_id ?? profile.createdById ?? '',
    createdAt:
      typeof profile.createdAt === 'string' && profile.createdAt
        ? profile.createdAt
        : toIsoString(row.created_at),
    updatedById: row.updated_by_id ?? profile.updatedById ?? '',
    updatedAt:
      typeof profile.updatedAt === 'string' && profile.updatedAt
        ? profile.updatedAt
        : toIsoString(row.updated_at),
    completedById:
      row.completed_by_id !== undefined
        ? row.completed_by_id
        : (profile.completedById ?? null),
    completedAt: toNullableIsoString(row.completed_at, profile.completedAt),
    comments: Array.isArray(row.comments_json)
      ? structuredClone(row.comments_json)
      : Array.isArray(profile.comments)
        ? structuredClone(profile.comments)
        : [],
  };

  if (
    assignedPersonIds !== undefined &&
    (assignedPersonIds.length > 0 || profile.assignedPersonIds !== undefined)
  ) {
    result.assignedPersonIds = assignedPersonIds;
  }
  if (row.multi_assignee_mode || profile.multiAssigneeMode) {
    result.multiAssigneeMode = (row.multi_assignee_mode ??
      profile.multiAssigneeMode) as 'shared' | 'separate';
  }
  if (
    checklist !== undefined &&
    (checklist.length > 0 || profile.checklist !== undefined)
  ) {
    result.checklist = checklist;
  }
  if (row.auto_trigger !== null || profile.autoTrigger !== undefined) {
    result.autoTrigger = (row.auto_trigger ??
      profile.autoTrigger ??
      null) as TenantTaskRecord['autoTrigger'];
  }
  if (row.linked_key_date_id !== null || profile.linkedKeyDateId !== undefined) {
    result.linkedKeyDateId =
      row.linked_key_date_id ?? profile.linkedKeyDateId ?? null;
  }
  if (row.system_key !== null || profile.systemKey !== undefined) {
    result.systemKey = row.system_key ?? profile.systemKey ?? null;
  }
  return result;
}

function mapRowToNotification(row: NotificationRow): TenantNotificationRecord {
  const meta =
    row.metadata_json && typeof row.metadata_json === 'object'
      ? (structuredClone(row.metadata_json) as Partial<TenantNotificationRecord>)
      : {};
  const result: TenantNotificationRecord = {
    ...meta,
    id: row.id,
    recipientId: row.user_id,
    kind: row.kind,
    title: row.title,
    detail: row.body,
    href: row.href,
    recordId: row.record_id,
    byId: row.by_id ?? null,
    createdAt:
      typeof meta.createdAt === 'string' && meta.createdAt
        ? meta.createdAt
        : toIsoString(row.created_at),
    read: Boolean(row.read),
  };
  if (row.read_at !== null && row.read_at !== undefined) {
    result.readAt = toIsoString(row.read_at);
  }
  if (row.matter_id !== undefined && row.matter_id !== null) {
    result.matterId = row.matter_id;
  } else if (meta.matterId !== undefined) {
    result.matterId = meta.matterId;
  }
  if (row.digest_sent_at !== undefined && row.digest_sent_at !== null) {
    result.digestSentAt = toIsoString(row.digest_sent_at);
  } else if (meta.digestSentAt !== undefined) {
    result.digestSentAt = meta.digestSentAt;
  }
  return result;
}

function mapRowToSignOff(row: RegisterSignOffRow): TenantSignOffRecord {
  const fields =
    row.field_values_json && typeof row.field_values_json === 'object'
      ? (structuredClone(row.field_values_json) as Record<string, unknown>)
      : {};
  const nestedPayload =
    fields.legacyPayload && typeof fields.legacyPayload === 'object'
      ? (fields.legacyPayload as Partial<TenantSignOffRecord>)
      : {};
  const legacyStatus =
    typeof fields.legacySignOffStatus === 'string' && fields.legacySignOffStatus
      ? fields.legacySignOffStatus
      : undefined;
  const resolvedStatus = legacyStatus ?? mapRegisterStatusToSignOffStatus(row.status);
  const resolvedKind =
    typeof fields.signOffKind === 'string' && fields.signOffKind
      ? fields.signOffKind
      : typeof nestedPayload.kind === 'string' && nestedPayload.kind
        ? nestedPayload.kind
        : 'write_off';
  const result: TenantSignOffRecord = {
    ...nestedPayload,
    id: row.id,
    kind: resolvedKind,
    title: row.title,
    subtitle:
      typeof fields.subtitle === 'string'
        ? fields.subtitle
        : typeof nestedPayload.subtitle === 'string'
          ? nestedPayload.subtitle
          : '',
    requestedById: row.owner_id ?? nestedPayload.requestedById ?? '',
    requestedAt:
      typeof nestedPayload.requestedAt === 'string' && nestedPayload.requestedAt
        ? nestedPayload.requestedAt
        : toIsoString(row.created_at),
    assignedPartnerId:
      row.assigned_approver_id !== undefined
        ? row.assigned_approver_id
        : (nestedPayload.assignedPartnerId ?? null),
    status: resolvedStatus,
  };
  if (row.matter_id !== null && row.matter_id !== undefined) {
    result.matterId = row.matter_id;
  } else {
    delete result.matterId;
  }
  const matterNum =
    typeof fields.matterNumber === 'string' ? fields.matterNumber : undefined;
  if (matterNum !== undefined) {
    result.matterNumber = matterNum;
  }
  if (fields.amountGbp !== undefined && fields.amountGbp !== null) {
    result.amountGbp = Number(fields.amountGbp);
  }
  if (row.decided_by_id !== null && row.decided_by_id !== undefined) {
    result.approvedById = row.decided_by_id;
  } else {
    delete result.approvedById;
  }
  if (row.decided_at !== null && row.decided_at !== undefined) {
    result.approvedAt =
      typeof nestedPayload.approvedAt === 'string' && nestedPayload.approvedAt
        ? nestedPayload.approvedAt
        : toIsoString(row.decided_at);
  } else {
    delete result.approvedAt;
  }
  if (typeof fields.discussionNote === 'string') {
    result.discussionNote = fields.discussionNote;
  }
  if (row.row_version !== undefined && row.row_version !== null) {
    result.rowVersion = Number(row.row_version);
  }
  return result;
}

const ENQUIRY_DRAFT_ONLY_SQL_PREDICATE = buildEnquiryDraftOnlySqlPredicate(2);
const QUOTE_DRAFT_ONLY_SQL_PREDICATE = buildQuoteDraftOnlySqlPredicate(2);

/**
 * SQL predicate returning TRUE when a task row `t` (`t.tenant_id = $1`) is visible to `viewerId` (`$2`).
 */
export const TASK_VISIBLE_SQL_PREDICATE = buildTaskVisibleSqlPredicate(2, 'FALSE');

export const TASK_DRAFT_ONLY_SQL_PREDICATE = `(
  NOT EXISTS (
    SELECT 1 FROM task_linked_records tlr
    JOIN enquiries e
      ON e.tenant_id = tlr.tenant_id
     AND e.id = tlr.record_id
    WHERE tlr.tenant_id = t.tenant_id
      AND tlr.task_id = t.id
      AND tlr.record_type = 'enquiry'
      AND NOT ${ENQUIRY_DRAFT_ONLY_SQL_PREDICATE}
  )
  AND NOT EXISTS (
    SELECT 1 FROM task_linked_records tlr
    JOIN quotes q
      ON q.tenant_id = tlr.tenant_id
     AND q.id = tlr.record_id
    WHERE tlr.tenant_id = t.tenant_id
      AND tlr.task_id = t.id
      AND tlr.record_type = 'quote'
      AND NOT ${QUOTE_DRAFT_ONLY_SQL_PREDICATE}
  )
)`;

/**
 * SQL predicate returning TRUE when a sign-off row `s` (`s.tenant_id = $1`) is visible to `viewerId` (`$2`).
 */
export const SIGN_OFF_VISIBLE_SQL_PREDICATE = buildSignOffVisibleSqlPredicate(2, 'FALSE');

export class TenantTaskWorkflowRepository extends TenantScopedRepository {
  private readonly auditRepo: TenantAuditRepository;
  private readonly registerRepo: TenantRegisterRepository;

  public constructor(options?: {
    poolManager?: TenantPostgresPoolManager;
    requiredSchemaVersion?: string;
    statementTimeoutMs?: number;
  }) {
    super(options);
    this.auditRepo = new TenantAuditRepository(options);
    this.registerRepo = new TenantRegisterRepository(options);
  }

  // ---------------------------------------------------------------------------
  // Sequence Allocation (`TSK-`, `NTF-`, `SO-`, `R460`)
  // ---------------------------------------------------------------------------

  private async allocateSequenceIds(
    ctx: TenantContext,
    params: {
      prefix: 'TSK' | 'NTF';
      sequenceName:
        | 'tenant_task_id_seq'
        | 'tenant_notification_id_seq';
      tableName: 'tasks' | 'notifications';
      count: number;
      padDigits: number;
    },
  ): Promise<string[]> {
    const safeCount = Math.max(0, Math.floor(params.count));
    if (safeCount === 0) {
      return [];
    }
    const regex = `^${params.prefix}-([0-9]+)$`;
    return this.withTenantTransaction(ctx, async (tx) => {
      const results: string[] = [];
      for (let i = 0; i < safeCount; i++) {
        const res = await tx.query<{ tenant_id: string; last_value: string }>(
          `WITH seq AS (
             SELECT nextval('${params.sequenceName}') AS val
           ),
           max_existing AS (
             SELECT COALESCE(
               MAX(SUBSTRING(id FROM $3)::bigint),
               0
             ) AS max_id
             FROM ${params.tableName}
             WHERE tenant_id = $1 AND id ~ $3
           )
           INSERT INTO tenant_record_sequences (tenant_id, counter_key, last_value)
           SELECT $1, $2, GREATEST((SELECT val FROM seq), (SELECT max_id FROM max_existing) + 1)
           ON CONFLICT (tenant_id, counter_key) DO UPDATE
             SET last_value = GREATEST(
               tenant_record_sequences.last_value + 1,
               EXCLUDED.last_value,
               (SELECT max_id FROM max_existing) + 1
             )
           RETURNING tenant_id, last_value::text AS last_value`,
          [ctx.tenantId, params.prefix, regex],
        );
        const row = res.rows[0];
        if (!row) {
          throw createTaskWorkflowError(
            'TASK_SEQUENCE_ERROR',
            `Failed to allocate next ${params.prefix} ID.`,
          );
        }
        this.assertRowTenant(ctx, row.tenant_id, `tenant_record_sequences.${params.prefix}`);
        results.push(
          `${params.prefix}-${String(Number(row.last_value)).padStart(params.padDigits, '0')}`,
        );
      }
      return results;
    });
  }

  public async allocateNextTaskIds(
    ctx: TenantContext,
    count: number,
    options?: { padDigits?: number },
  ): Promise<string[]> {
    return this.allocateSequenceIds(ctx, {
      prefix: 'TSK',
      sequenceName: 'tenant_task_id_seq',
      tableName: 'tasks',
      count,
      padDigits: options?.padDigits ?? 6,
    });
  }

  public async allocateNextTaskId(
    ctx: TenantContext,
    options?: { padDigits?: number },
  ): Promise<string> {
    const [id] = await this.allocateNextTaskIds(ctx, 1, options);
    return id!;
  }

  public async allocateNextNotificationIds(
    ctx: TenantContext,
    count: number,
    options?: { padDigits?: number },
  ): Promise<string[]> {
    return this.allocateSequenceIds(ctx, {
      prefix: 'NTF',
      sequenceName: 'tenant_notification_id_seq',
      tableName: 'notifications',
      count,
      padDigits: options?.padDigits ?? 6,
    });
  }

  public async allocateNextNotificationId(
    ctx: TenantContext,
    options?: { padDigits?: number },
  ): Promise<string> {
    const [id] = await this.allocateNextNotificationIds(ctx, 1, options);
    return id!;
  }

  public async allocateNextSignOffIds(
    ctx: TenantContext,
    count: number,
    options?: { padDigits?: number },
  ): Promise<string[]> {
    return this.registerRepo.allocateNextRecordIds(ctx, count, {
      idPrefix: 'SO',
      padDigits: options?.padDigits ?? 6,
    });
  }

  public async allocateNextSignOffId(
    ctx: TenantContext,
    options?: { padDigits?: number },
  ): Promise<string> {
    const [id] = await this.allocateNextSignOffIds(ctx, 1, options);
    return id!;
  }

  // ---------------------------------------------------------------------------
  // Tasks CRUD & Queries (`tasks` + `task_linked_records`)
  // ---------------------------------------------------------------------------

  public async upsertTaskInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    task: TenantTaskRecord,
  ): Promise<void> {
    if (!task?.id?.trim()) {
      throw createTaskWorkflowError('TASK_VALIDATION_ERROR', 'Task id is required.');
    }
    const existingCheck = await tx.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM tasks WHERE id = $1`,
      [task.id],
    );
    for (const r of existingCheck.rows) {
      if (r.tenant_id !== ctx.tenantId) {
        throw createTaskWorkflowError(
          'TENANCY_CROSS_TENANT_RECORD_ACCESS',
          `Task "${task.id}" belongs to another tenant.`,
        );
      }
    }

    const nowIso = new Date().toISOString();
    const createdAt = task.createdAt || nowIso;
    const updatedAt = task.updatedAt || nowIso;
    const linkedRecords = Array.isArray(task.linkedRecords)
      ? task.linkedRecords
      : [];

    await tx.query(
      `INSERT INTO tasks (
         tenant_id, id, reference, title, description, status,
         task_type_id, priority_id, due_at,
         assigned_team_id, assigned_person_id, multi_assignee_mode,
         linked_key_date_id, system_key, auto_trigger,
         created_by_id, updated_by_id, completed_by_id,
         completed_at, created_at, updated_at,
         assigned_person_ids_json, linked_records_json,
         comments_json, checklist_json, profile_json
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9,
         $10, $11, $12,
         $13, $14, $15,
         $16, $17, $18,
         $19::timestamptz, $20::timestamptz, $21::timestamptz,
         $22::jsonb, $23::jsonb,
         $24::jsonb, $25::jsonb, $26::jsonb
       )
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         reference = EXCLUDED.reference,
         title = EXCLUDED.title,
         description = EXCLUDED.description,
         status = EXCLUDED.status,
         task_type_id = EXCLUDED.task_type_id,
         priority_id = EXCLUDED.priority_id,
         due_at = EXCLUDED.due_at,
         assigned_team_id = EXCLUDED.assigned_team_id,
         assigned_person_id = EXCLUDED.assigned_person_id,
         multi_assignee_mode = EXCLUDED.multi_assignee_mode,
         linked_key_date_id = EXCLUDED.linked_key_date_id,
         system_key = EXCLUDED.system_key,
         auto_trigger = EXCLUDED.auto_trigger,
         created_by_id = EXCLUDED.created_by_id,
         updated_by_id = EXCLUDED.updated_by_id,
         completed_by_id = EXCLUDED.completed_by_id,
         completed_at = EXCLUDED.completed_at,
         created_at = EXCLUDED.created_at,
         updated_at = EXCLUDED.updated_at,
         assigned_person_ids_json = EXCLUDED.assigned_person_ids_json,
         linked_records_json = EXCLUDED.linked_records_json,
         comments_json = EXCLUDED.comments_json,
         checklist_json = EXCLUDED.checklist_json,
         profile_json = EXCLUDED.profile_json`,
      [
        ctx.tenantId,
        task.id,
        task.reference || task.id,
        task.title ?? '',
        task.description ?? '',
        task.status || 'To do',
        task.taskTypeId || null,
        task.priorityId || null,
        task.dueAt || null,
        task.assignedTeamId ?? null,
        task.assignedPersonId ?? null,
        task.multiAssigneeMode ?? null,
        task.linkedKeyDateId ?? null,
        task.systemKey ?? null,
        task.autoTrigger ?? null,
        task.createdById || null,
        task.updatedById || null,
        task.completedById ?? null,
        task.completedAt ?? null,
        createdAt,
        updatedAt,
        JSON.stringify(task.assignedPersonIds ?? []),
        JSON.stringify(linkedRecords),
        JSON.stringify(task.comments ?? []),
        JSON.stringify(task.checklist ?? []),
        JSON.stringify(task),
      ],
    );

    await tx.query(
      `DELETE FROM task_linked_records WHERE tenant_id = $1 AND task_id = $2`,
      [ctx.tenantId, task.id],
    );

    const seenKeys = new Set<string>();
    for (let idx = 0; idx < linkedRecords.length; idx++) {
      const lr = linkedRecords[idx]!;
      if (!lr?.recordType || !lr?.recordId) continue;
      const dedupeKey = `${lr.recordType}::${lr.recordId}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      await tx.query(
        `INSERT INTO task_linked_records (tenant_id, task_id, record_type, record_id, sort_order)
         VALUES ($1, $2, $3, $4, $5)`,
        [ctx.tenantId, task.id, lr.recordType, lr.recordId, idx],
      );
    }  }

  private async loadTaskLinkedRecordsInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    taskIds: readonly string[],
  ): Promise<Map<string, TaskLinkedRecordRow[]>> {
    const byTaskId = new Map<string, TaskLinkedRecordRow[]>();
    if (taskIds.length === 0) {
      return byTaskId;
    }
    const res = await tx.query<TaskLinkedRecordRow>(
      `SELECT tenant_id, task_id, record_type, record_id, sort_order
       FROM task_linked_records
       WHERE tenant_id = $1 AND task_id = ANY($2::text[])
       ORDER BY task_id ASC, sort_order ASC`,
      [ctx.tenantId, taskIds],
    );
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'task_linked_records');
      const list = byTaskId.get(row.task_id) ?? [];
      list.push(row);
      byTaskId.set(row.task_id, list);
    }
    return byTaskId;
  }

  public async putTask<T = TenantTaskRecord>(
    ctx: TenantContext,
    task: TenantTaskRecord,
    options?: { auditEntries?: readonly AppendTenantAuditEntryInput[] },
  ): Promise<T> {
    return this.withTenantTransaction(ctx, async (tx) => {
      await this.upsertTaskInTx(tx, ctx, task);
      if (options?.auditEntries?.length) {
        await this.auditRepo.appendAuditEntries(ctx, options.auditEntries);
      }
      const res = await tx.query<TaskRow>(
        `SELECT * FROM tasks WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, task.id],
      );
      const row = res.rows[0];
      if (!row) {
        throw createTaskWorkflowError('TASK_WRITE_ERROR', 'Failed to read saved task.');
      }
      this.assertRowTenant(ctx, row.tenant_id, 'tasks.putTask');
      const linkedMap = await this.loadTaskLinkedRecordsInTx(tx, ctx, [row.id]);
      return mapRowToTask(row, linkedMap.get(row.id)) as unknown as T;
    });
  }

  public async putTasks(
    ctx: TenantContext,
    tasks: readonly TenantTaskRecord[],
    options?: { auditEntries?: readonly AppendTenantAuditEntryInput[] },
  ): Promise<void> {
    await this.withTenantTransaction(ctx, async (tx) => {
      for (const task of tasks) {
        await this.upsertTaskInTx(tx, ctx, task);
      }
      if (options?.auditEntries?.length) {
        await this.auditRepo.appendAuditEntries(ctx, options.auditEntries);
      }
    });
  }

  public async getTaskById<T = TenantTaskRecord>(
    ctx: TenantContext,
    taskId: string,
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<T | null> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const viewerId = options?.viewerId ?? ctx.actorId;
      const ctePrefix = includeRestricted
        ? ''
        : buildVisibilityCtePrefix({
            scope: 'task',
            tenantParamIndex: 1,
            viewerParamIndex: 2,
            hasRestrictedAccessExpr: 3,
          });
      const pred = buildCteTaskVisibleSql('t');
      const res = includeRestricted
        ? await tx.query<TaskRow>(
            `SELECT * FROM tasks t WHERE t.tenant_id = $1 AND t.id = $2`,
            [ctx.tenantId, taskId],
          )
        : await tx.query<TaskRow>(
            `${ctePrefix}SELECT * FROM tasks t
             WHERE t.tenant_id = $1
               AND t.id = $4
               AND ${pred}`,
            [ctx.tenantId, viewerId, hasRestrictedMatterAccess, taskId],
          );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      this.assertRowTenant(ctx, row.tenant_id, 'tasks.getTaskById');
      const linkedMap = await this.loadTaskLinkedRecordsInTx(tx, ctx, [row.id]);
      return mapRowToTask(row, linkedMap.get(row.id)) as unknown as T;
    });
  }

  private buildTaskOverdueSqlExpr(
    params: unknown[],
    options?: {
      overdueBeforeIso?: string;
      overdueNowLocalIso?: string;
      overdueNowUtcIso?: string;
    },
  ): string {
    const fallbackUtc = options?.overdueNowUtcIso?.trim() || new Date().toISOString();
    let localIso = options?.overdueNowLocalIso?.trim();
    let utcIso = fallbackUtc;
    if (!localIso) {
      if (options?.overdueBeforeIso?.trim()) {
        const d = options.overdueBeforeIso.trim().slice(0, 10);
        localIso = `${d}T00:00:00`;
        utcIso = `${d}T00:00:00Z`;
      } else {
        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        localIso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
      }
    }
    params.push(localIso, utcIso);
    const localIdx = `$${params.length - 1}`;
    const utcIdx = `$${params.length}`;
    return `(
      t.status IN ('To do', 'In progress', 'Waiting')
      AND t.due_at IS NOT NULL
      AND t.due_at <> ''
      AND (
        CASE
          WHEN t.due_at ~ '^\\d{4}-\\d{2}-\\d{2}$' THEN (t.due_at || 'T17:30:00') < ${localIdx}
          WHEN t.due_at ~ '^\\d{4}-\\d{2}-\\d{2}T.*(Z|[+-]\\d{2}:?\\d{2})$' THEN (t.due_at::timestamptz < ${utcIdx}::timestamptz)
          WHEN t.due_at ~ '^\\d{4}-\\d{2}-\\d{2}T' THEN t.due_at < ${localIdx}
          ELSE FALSE
        END
      )
    )`;
  }

  private buildVisibleTasksWhereSql(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      status?: string;
      statusFilter?: 'open' | 'overdue' | 'done' | 'all' | string;
      overdueBeforeIso?: string;
      overdueNowLocalIso?: string;
      overdueNowUtcIso?: string;
      openOnly?: boolean;
      assignedTeamId?: string;
      assignedPersonId?: string;
      assignedPersonIdOrMulti?: string;
      linkedRecordType?: string;
      linkedRecordId?: string;
      linkedRecordIds?: readonly string[];
      tabFilter?: {
        readonly mode: 'my' | 'team' | 'created' | 'all';
        readonly actorId?: string;
        readonly teamIds?: readonly string[];
      };
      priorityId?: string;
      taskTypeId?: string;
      recordType?: string;
      query?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
    },
  ): { readonly ctePrefix: string; readonly whereSql: string; readonly params: unknown[] } {
    const includeRestricted = Boolean(options?.includeRestricted);
    const hasRestrictedMatterAccess = Boolean(
      options?.hasRestrictedMatterAccess,
    );
    const params: unknown[] = includeRestricted
      ? [ctx.tenantId]
      : [ctx.tenantId, viewerId, hasRestrictedMatterAccess];
    const ctePrefix = includeRestricted
      ? ''
      : buildVisibilityCtePrefix({
          scope: 'task',
          tenantParamIndex: 1,
          viewerParamIndex: 2,
          hasRestrictedAccessExpr: 3,
        });
    const clauses: string[] = ['t.tenant_id = $1'];
    if (!includeRestricted) {
      clauses.push(buildCteTaskVisibleSql('t'));
    }
    if (options?.status) {
      params.push(options.status);
      clauses.push(`t.status = $${params.length}`);
    } else if (options?.statusFilter && options.statusFilter !== 'all') {
      if (options.statusFilter === 'open') {
        clauses.push(`t.status IN ('To do', 'In progress', 'Waiting')`);
      } else if (options.statusFilter === 'done') {
        clauses.push(`t.status IN ('Done', 'Cancelled')`);
      } else if (options.statusFilter === 'overdue') {
        clauses.push(this.buildTaskOverdueSqlExpr(params, options));
      } else {
        params.push(options.statusFilter);
        clauses.push(`t.status = $${params.length}`);
      }
    }
    if (options?.openOnly) {
      clauses.push(`t.status IN ('To do', 'In progress', 'Waiting')`);
    }
    if (options?.overdueBeforeIso && options?.statusFilter === undefined) {
      params.push(options.overdueBeforeIso.slice(0, 10));
      clauses.push(
        `t.due_at IS NOT NULL AND t.due_at <> '' AND substring(t.due_at from 1 for 10) < $${params.length}`,
      );
    }
    if (options?.tabFilter && options.tabFilter.mode !== 'all') {
      const tabActorId = options.tabFilter.actorId?.trim() || viewerId;
      if (options.tabFilter.mode === 'my') {
        params.push(tabActorId);
        const aIdx = params.length;
        clauses.push(
          `(t.assigned_person_id = $${aIdx} OR t.assigned_person_ids_json ? $${aIdx})`,
        );
      } else if (options.tabFilter.mode === 'created') {
        params.push(tabActorId);
        clauses.push(`t.created_by_id = $${params.length}`);
      } else if (options.tabFilter.mode === 'team') {
        const teamIds = Array.from(
          new Set((options.tabFilter.teamIds ?? []).map((x) => x.trim()).filter(Boolean)),
        );
        if (teamIds.length > 0 && !options.assignedTeamId) {
          params.push(teamIds);
          clauses.push(`t.assigned_team_id = ANY($${params.length}::text[])`);
        } else {
          clauses.push(`t.assigned_team_id IS NOT NULL AND t.assigned_team_id <> ''`);
        }
      }
    }
    if (options?.priorityId) {
      params.push(options.priorityId);
      clauses.push(`t.priority_id = $${params.length}`);
    }
    if (options?.taskTypeId) {
      params.push(options.taskTypeId);
      clauses.push(`t.task_type_id = $${params.length}`);
    }
    if (options?.assignedTeamId) {
      params.push(options.assignedTeamId);
      clauses.push(`t.assigned_team_id = $${params.length}`);
    }
    const assigneeId = options?.assignedPersonIdOrMulti ?? options?.assignedPersonId;
    if (assigneeId) {
      params.push(assigneeId);
      clauses.push(
        `(t.assigned_person_id = $${params.length} OR t.assigned_person_ids_json ? $${params.length})`,
      );
    }
    if (options?.recordType) {
      params.push(options.recordType);
      clauses.push(
        `EXISTS (
           SELECT 1 FROM task_linked_records tlr
           WHERE tlr.tenant_id = t.tenant_id
             AND tlr.task_id = t.id
             AND tlr.record_type = $${params.length}
         )`,
      );
    }
    if (options?.linkedRecordType && options?.linkedRecordId) {
      params.push(options.linkedRecordType, options.linkedRecordId);
      const typeIdx = params.length - 1;
      const idIdx = params.length;
      clauses.push(
        `EXISTS (
           SELECT 1 FROM task_linked_records tlr
           WHERE tlr.tenant_id = t.tenant_id
             AND tlr.task_id = t.id
             AND tlr.record_type = $${typeIdx}
             AND tlr.record_id = $${idIdx}
         )`,
      );
    }
    const linkedRecordIds = Array.from(
      new Set((options?.linkedRecordIds ?? []).map((x) => x.trim()).filter(Boolean)),
    );
    if (linkedRecordIds.length > 0) {
      params.push(linkedRecordIds);
      clauses.push(
        `EXISTS (
           SELECT 1 FROM task_linked_records tlr
           WHERE tlr.tenant_id = t.tenant_id
             AND tlr.task_id = t.id
             AND tlr.record_id = ANY($${params.length}::text[])
         )`,
      );
    }
    const cleanQuery = options?.query?.trim().toLowerCase() ?? '';
    if (cleanQuery) {
      const patVal = `%${cleanQuery.replace(/[\\%_]/g, '\\$&')}%`;
      params.push(patVal);
      const pat = `$${params.length}`;
      clauses.push(
        `(
           lower(COALESCE(t.id, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(t.reference, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(t.title, '')) LIKE ${pat} ESCAPE '\\'
           OR lower(COALESCE(t.description, '')) LIKE ${pat} ESCAPE '\\'
           OR EXISTS (
             SELECT 1 FROM public.people ap
             WHERE ap.tenant_id = t.tenant_id
               AND (
                 ap.id = t.assigned_person_id
                 OR (
                   jsonb_typeof(COALESCE(t.assigned_person_ids_json, '[]'::jsonb)) = 'array'
                   AND t.assigned_person_ids_json ? ap.id
                 )
               )
               AND (
                 lower(COALESCE(ap.first_name, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(COALESCE(ap.preferred_name, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(COALESCE(ap.surname, '')) LIKE ${pat} ESCAPE '\\'
                 OR lower(trim(concat_ws(' ', NULLIF(ap.first_name, ''), NULLIF(ap.surname, '')))) LIKE ${pat} ESCAPE '\\'
               )
           )
           OR EXISTS (
             SELECT 1 FROM public.teams tm
             WHERE tm.tenant_id = t.tenant_id
               AND tm.id = t.assigned_team_id
               AND lower(COALESCE(tm.name, '')) LIKE ${pat} ESCAPE '\\'
           )
           OR EXISTS (
             SELECT 1 FROM public.task_linked_records tlr
             WHERE tlr.tenant_id = t.tenant_id
               AND tlr.task_id = t.id
               AND (
                 lower(COALESCE(tlr.record_id, '')) LIKE ${pat} ESCAPE '\\'
                 OR (
                   tlr.record_type = 'matter'
                   AND EXISTS (
                     SELECT 1 FROM public.matters m
                     WHERE m.tenant_id = tlr.tenant_id
                       AND m.id = tlr.record_id
                       AND (
                         lower(COALESCE(m.matter_number, '')) LIKE ${pat} ESCAPE '\\'
                         OR lower(COALESCE(m.title, '')) LIKE ${pat} ESCAPE '\\'
                         OR EXISTS (
                           SELECT 1 FROM public.people cp
                           WHERE cp.tenant_id = m.tenant_id AND cp.id = m.client_id
                             AND lower(trim(concat_ws(' ', NULLIF(cp.first_name, ''), NULLIF(cp.surname, '')))) LIKE ${pat} ESCAPE '\\'
                         )
                         OR EXISTS (
                           SELECT 1 FROM public.organisations co
                           WHERE co.tenant_id = m.tenant_id AND co.id = m.client_id
                             AND lower(COALESCE(co.legal_name, '')) LIKE ${pat} ESCAPE '\\'
                         )
                       )
                   )
                 )
                 OR (
                   tlr.record_type = 'enquiry'
                   AND EXISTS (
                     SELECT 1 FROM public.enquiries e
                     WHERE e.tenant_id = tlr.tenant_id
                       AND e.id = tlr.record_id
                       AND (
                         lower(COALESCE(e.reference, '')) LIKE ${pat} ESCAPE '\\'
                         OR lower(COALESCE(e.first_name, '')) LIKE ${pat} ESCAPE '\\'
                         OR lower(COALESCE(e.last_name, '')) LIKE ${pat} ESCAPE '\\'
                         OR lower(trim(concat_ws(' ', NULLIF(e.first_name, ''), NULLIF(e.last_name, '')))) LIKE ${pat} ESCAPE '\\'
                         OR lower(COALESCE(e.calling_on_behalf_of, '')) LIKE ${pat} ESCAPE '\\'
                         OR lower(COALESCE(e.summary_and_notes_json->>'summary', '')) LIKE ${pat} ESCAPE '\\'
                       )
                   )
                 )
                 OR (
                   tlr.record_type = 'quote'
                   AND EXISTS (
                     SELECT 1 FROM public.quotes q
                     WHERE q.tenant_id = tlr.tenant_id
                       AND q.id = tlr.record_id
                       AND (
                         lower(COALESCE(q.quote_reference, '')) LIKE ${pat} ESCAPE '\\'
                         OR lower(COALESCE(q.prospect_name, '')) LIKE ${pat} ESCAPE '\\'
                         OR lower(COALESCE(q.profile_json->>'prospectOrganisationName', '')) LIKE ${pat} ESCAPE '\\'
                       )
                   )
                 )
                 OR (
                   tlr.record_type = 'person'
                   AND EXISTS (
                     SELECT 1 FROM public.people lp
                     WHERE lp.tenant_id = tlr.tenant_id
                       AND lp.id = tlr.record_id
                       AND (
                         lower(COALESCE(lp.first_name, '')) LIKE ${pat} ESCAPE '\\'
                         OR lower(COALESCE(lp.preferred_name, '')) LIKE ${pat} ESCAPE '\\'
                         OR lower(COALESCE(lp.surname, '')) LIKE ${pat} ESCAPE '\\'
                         OR lower(trim(concat_ws(' ', NULLIF(lp.first_name, ''), NULLIF(lp.surname, '')))) LIKE ${pat} ESCAPE '\\'
                       )
                   )
                 )
                 OR (
                   tlr.record_type = 'organisation'
                   AND EXISTS (
                     SELECT 1 FROM public.organisations lo
                     WHERE lo.tenant_id = tlr.tenant_id
                       AND lo.id = tlr.record_id
                       AND (
                         lower(COALESCE(lo.legal_name, '')) LIKE ${pat} ESCAPE '\\'
                         OR lower(COALESCE(lo.trading_name, '')) LIKE ${pat} ESCAPE '\\'
                       )
                   )
                 )
               )
           )
         )`,
      );
    }
    return { ctePrefix, whereSql: clauses.join(' AND '), params };
  }

  public async listVisibleTasks<T = TenantTaskRecord>(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      status?: string;
      openOnly?: boolean;
      overdueBeforeIso?: string;
      assignedTeamId?: string;
      assignedPersonId?: string;
      assignedPersonIdOrMulti?: string;
      linkedRecordType?: string;
      linkedRecordId?: string;
      linkedRecordIds?: readonly string[];
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
      limit?: number;
    },
  ): Promise<T[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const { ctePrefix, whereSql, params } = this.buildVisibleTasksWhereSql(
        ctx,
        viewerId,
        options,
      );
      let limitClause = '';
      if (options?.limit && options.limit > 0) {
        params.push(Math.floor(options.limit));
        limitClause = ` LIMIT $${params.length}`;
      }

      const res = await tx.query<TaskRow>(
        `${ctePrefix}SELECT * FROM tasks t
         WHERE ${whereSql}
         ORDER BY t.created_at DESC, t.id ASC${limitClause}`,
        params,
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'tasks.listVisibleTasks');
      }
      const linkedMap = await this.loadTaskLinkedRecordsInTx(
        tx,
        ctx,
        res.rows.map((r) => r.id),
      );
      return res.rows.map(
        (row) => mapRowToTask(row, linkedMap.get(row.id)) as unknown as T,
      );
    });
  }

  /**
   * Loads a bounded page of visible tasks plus total match count (`R702`, `R719`, `R722`, `R729`).
   * Always orders open tasks before completed/cancelled tasks by default so newer done tasks
   * can never push older open tasks off page 1.
   */
  public async listVisibleTasksPageWithCount<T = TenantTaskRecord>(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      statusFilter?: 'open' | 'overdue' | 'done' | 'all' | string;
      overdueBeforeIso?: string;
      overdueNowLocalIso?: string;
      overdueNowUtcIso?: string;
      tabFilter?: {
        readonly mode: 'my' | 'team' | 'created' | 'all';
        readonly actorId?: string;
        readonly teamIds?: readonly string[];
      };
      priorityId?: string;
      taskTypeId?: string;
      assignedTeamId?: string;
      recordType?: string;
      query?: string;
      sortBy?: 'priority' | 'status' | 'dueAt';
      sortDir?: 'asc' | 'desc';
      urgentPriorityIds?: readonly string[];
      highPriorityIds?: readonly string[];
      lowPriorityIds?: readonly string[];
      hasRestrictedMatterAccess?: boolean;
      limit?: number;
      offset?: number;
    },
  ): Promise<{
    readonly items: T[];
    readonly totalCount: number;
    readonly effectivePage: number;
  }> {
    const limit =
      typeof options?.limit === 'number' && Number.isFinite(options.limit)
        ? Math.max(1, Math.min(500, Math.floor(options.limit)))
        : 100;
    const offset =
      typeof options?.offset === 'number' && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : 0;
    const dirSql = options?.sortDir === 'desc' ? 'DESC' : 'ASC';
    const { ctePrefix, whereSql, params } = this.buildVisibleTasksWhereSql(ctx, viewerId, {
      statusFilter: options?.statusFilter,
      overdueBeforeIso: options?.overdueBeforeIso,
      overdueNowLocalIso: options?.overdueNowLocalIso,
      overdueNowUtcIso: options?.overdueNowUtcIso,
      tabFilter: options?.tabFilter,
      priorityId: options?.priorityId,
      taskTypeId: options?.taskTypeId,
      assignedTeamId: options?.assignedTeamId,
      recordType: options?.recordType,
      query: options?.query,
      hasRestrictedMatterAccess: options?.hasRestrictedMatterAccess,
    });
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const countRes = await tx.query<{ cnt: number }>(
        `${ctePrefix}SELECT COUNT(*)::int AS cnt FROM tasks t WHERE ${whereSql}`,
        params,
      );
      const totalCount = Number(countRes.rows[0]?.cnt ?? 0);
      const totalPages = totalCount > 0 ? Math.ceil(totalCount / limit) : 1;
      const effectivePage =
        totalCount === 0
          ? 1
          : Math.min(Math.floor(offset / limit) + 1, totalPages);
      const effectiveOffset =
        totalCount > 0 && offset >= totalCount
          ? (totalPages - 1) * limit
          : offset;

      const pageParams: unknown[] = [...params];
      let orderBySql = `
        CASE WHEN t.status IN ('To do', 'In progress', 'Waiting') THEN 0 ELSE 1 END ASC,
        NULLIF(t.due_at, '') ASC NULLS LAST,
        t.created_at DESC,
        t.id ASC`;
      if (options?.sortBy === 'priority') {
        const urgentIds = Array.from(new Set((options.urgentPriorityIds ?? []).filter(Boolean)));
        const highIds = Array.from(new Set((options.highPriorityIds ?? []).filter(Boolean)));
        const lowIds = Array.from(new Set((options.lowPriorityIds ?? []).filter(Boolean)));
        pageParams.push(urgentIds, highIds, lowIds);
        const uIdx = `$${pageParams.length - 2}`;
        const hIdx = `$${pageParams.length - 1}`;
        const lIdx = `$${pageParams.length}`;
        orderBySql = `
          CASE
            WHEN t.priority_id = ANY(${uIdx}::text[]) THEN 1
            WHEN t.priority_id = ANY(${hIdx}::text[]) THEN 2
            WHEN t.priority_id = ANY(${lIdx}::text[]) THEN 4
            ELSE 3
          END ${dirSql},
          NULLIF(t.due_at, '') ASC NULLS LAST,
          t.id ASC`;
      } else if (options?.sortBy === 'status') {
        const overdueExpr = this.buildTaskOverdueSqlExpr(pageParams, options);
        orderBySql = `
          CASE
            WHEN ${overdueExpr} THEN 0
            WHEN t.status = 'In progress' THEN 1
            WHEN t.status = 'To do' THEN 2
            WHEN t.status = 'Waiting' THEN 3
            WHEN t.status = 'Done' THEN 4
            ELSE 5
          END ${dirSql},
          NULLIF(t.due_at, '') ASC NULLS LAST,
          t.id ASC`;
      } else if (options?.sortBy === 'dueAt') {
        orderBySql = `
          NULLIF(t.due_at, '') ${dirSql} NULLS LAST,
          t.id ASC`;
      }

      pageParams.push(limit, effectiveOffset);
      const res = await tx.query<TaskRow>(
        `${ctePrefix}SELECT * FROM tasks t
         WHERE ${whereSql}
         ORDER BY ${orderBySql}
         LIMIT $${pageParams.length - 1} OFFSET $${pageParams.length}`,
        pageParams,
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'tasks.listVisibleTasksPageWithCount');
      }
      const linkedMap = await this.loadTaskLinkedRecordsInTx(
        tx,
        ctx,
        res.rows.map((r) => r.id),
      );
      return {
        items: res.rows.map(
          (row) => mapRowToTask(row, linkedMap.get(row.id)) as unknown as T,
        ),
        totalCount,
        effectivePage,
      };
    });
  }

  public async countUrgentBadgeTasksForUser(
    ctx: TenantContext,
    userId: string,
    options?: {
      viewerId?: string;
      hasRestrictedMatterAccess?: boolean;
      todayIso?: string;
    },
  ): Promise<number> {
    const cleanAssigneeId = userId?.trim();
    if (!cleanAssigneeId) return 0;
    const viewerId = options?.viewerId?.trim() || cleanAssigneeId;
    const now = new Date();
    const fallbackTodayIso = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const todayIso = options?.todayIso?.trim().slice(0, 10) || fallbackTodayIso;
    const hasRestrictedMatterAccess = Boolean(
      options?.hasRestrictedMatterAccess,
    );
    const ctePrefix = buildVisibilityCtePrefix({
      scope: 'task',
      tenantParamIndex: 1,
      viewerParamIndex: 2,
      hasRestrictedAccessExpr: 5,
    });
    const predicate = buildCteTaskVisibleSql('t');
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<{ cnt: number }>(
        `${ctePrefix}SELECT COUNT(*)::int AS cnt
         FROM public.tasks t
         WHERE t.tenant_id = $1
           AND t.status IN ('To do', 'In progress', 'Waiting')
           AND (t.assigned_person_id = $3 OR t.assigned_person_ids_json ? $3)
           AND t.due_at IS NOT NULL
           AND t.due_at <> ''
           AND substring(t.due_at from 1 for 10) <= $4
           AND ${predicate}`,
        [ctx.tenantId, viewerId, cleanAssigneeId, todayIso, hasRestrictedMatterAccess],
      );
      return Number(res.rows[0]?.cnt ?? 0);
    });
  }

  public async listAllTasksUnfiltered<T = TenantTaskRecord>(
    ctx: TenantContext,
  ): Promise<T[]> {
    return (await this.listVisibleTasks(ctx, ctx.actorId, {
      includeRestricted: true,
    })) as unknown as T[];
  }

  public async deleteTaskById(
    ctx: TenantContext,
    taskId: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<{ tenant_id: string }>(
        `DELETE FROM tasks WHERE tenant_id = $1 AND id = $2 RETURNING tenant_id`,
        [ctx.tenantId, taskId],
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'tasks.deleteTaskById');
      }      return res.rowCount > 0;
    });
  }

  // ---------------------------------------------------------------------------
  // Notifications CRUD & Queries
  // ---------------------------------------------------------------------------

  public async upsertNotificationInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    notification: TenantNotificationRecord,
  ): Promise<void> {
    if (!notification?.id?.trim()) {
      throw createTaskWorkflowError(
        'NOTIFICATION_VALIDATION_ERROR',
        'Notification id is required.',
      );
    }
    const existingCheck = await tx.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM notifications WHERE id = $1`,
      [notification.id],
    );
    for (const r of existingCheck.rows) {
      if (r.tenant_id !== ctx.tenantId) {
        throw createTaskWorkflowError(
          'TENANCY_CROSS_TENANT_RECORD_ACCESS',
          `Notification "${notification.id}" belongs to another tenant.`,
        );
      }
    }

    const createdAt = notification.createdAt || new Date().toISOString();
    await tx.query(
      `INSERT INTO notifications (
         tenant_id, id, user_id, kind, title, body,
         href, record_id, by_id, read, read_at, created_at, metadata_json,
         digest_sent_at, matter_id
       )
       VALUES (
         $1, $2, $3, $4, $5, $6,
         $7, $8, $9, $10, $11::timestamptz, $12::timestamptz, $13::jsonb,
         $14::timestamptz, $15
       )
       ON CONFLICT (tenant_id, id) DO UPDATE SET
         user_id = EXCLUDED.user_id,
         kind = EXCLUDED.kind,
         title = EXCLUDED.title,
         body = EXCLUDED.body,
         href = EXCLUDED.href,
         record_id = EXCLUDED.record_id,
         by_id = EXCLUDED.by_id,
         read = EXCLUDED.read,
         read_at = EXCLUDED.read_at,
         created_at = EXCLUDED.created_at,
         metadata_json = EXCLUDED.metadata_json,
         digest_sent_at = COALESCE(EXCLUDED.digest_sent_at, notifications.digest_sent_at),
         matter_id = COALESCE(EXCLUDED.matter_id, notifications.matter_id)`,
      [
        ctx.tenantId,
        notification.id,
        notification.recipientId,
        notification.kind,
        notification.title ?? '',
        notification.detail ?? '',
        notification.href ?? '',
        notification.recordId ?? '',
        notification.byId ?? null,
        Boolean(notification.read),
        notification.readAt ?? null,
        createdAt,
        JSON.stringify(notification),
        notification.digestSentAt ?? null,
        notification.matterId ?? null,
      ],
    );  }

  public async putNotification<T = TenantNotificationRecord>(
    ctx: TenantContext,
    notification: TenantNotificationRecord,
  ): Promise<T> {
    return this.withTenantTransaction(ctx, async (tx) => {
      await this.upsertNotificationInTx(tx, ctx, notification);
      const res = await tx.query<NotificationRow>(
        `SELECT * FROM notifications WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, notification.id],
      );
      const row = res.rows[0];
      if (!row) {
        throw createTaskWorkflowError(
          'NOTIFICATION_WRITE_ERROR',
          'Failed to read saved notification.',
        );
      }
      this.assertRowTenant(ctx, row.tenant_id, 'notifications.putNotification');
      return mapRowToNotification(row) as unknown as T;
    });
  }

  public async putNotifications(
    ctx: TenantContext,
    notifications: readonly TenantNotificationRecord[],
  ): Promise<void> {
    await this.withTenantTransaction(ctx, async (tx) => {
      for (const n of notifications) {
        await this.upsertNotificationInTx(tx, ctx, n);
      }
    });
  }

  public async listNotificationsForUser<T = TenantNotificationRecord>(
    ctx: TenantContext,
    userId: string,
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
      limit?: number;
    },
  ): Promise<T[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(options?.hasRestrictedMatterAccess);
      const viewerId = options?.viewerId ?? userId;
      const hasLimit = Boolean(options?.limit && options.limit > 0);
      const limitValue = hasLimit ? Math.floor(options!.limit!) : 0;

      const res = includeRestricted
        ? await tx.query<NotificationRow>(
            `SELECT * FROM notifications n
             WHERE n.tenant_id = $1 AND n.user_id = $2
             ORDER BY n.created_at DESC, n.id ASC${hasLimit ? ' LIMIT $3' : ''}`,
            hasLimit ? [ctx.tenantId, userId, limitValue] : [ctx.tenantId, userId],
          )
        : await tx.query<NotificationRow>(
            `${buildVisibilityCtePrefix({
               scope: 'all',
               tenantParamIndex: 1,
               viewerParamIndex: 2,
               hasRestrictedAccessExpr: 4,
             })}SELECT * FROM notifications n
             WHERE n.tenant_id = $1
               AND n.user_id = $3
               AND NOT EXISTS (
                 SELECT 1 FROM _vis_hidden_matters _vhm
                  WHERE _vhm.id = n.record_id OR _vhm.id = n.matter_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM _vis_hidden_key_dates _vhkd WHERE _vhkd.id = n.record_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM _vis_hidden_enquiries _vhe WHERE _vhe.id = n.record_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM _vis_hidden_quotes _vhq WHERE _vhq.id = n.record_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM _vis_hidden_tasks _vht WHERE _vht.id = n.record_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM _vis_hidden_register_records _vhr WHERE _vhr.id = n.record_id
               )
               AND NOT EXISTS (
                 SELECT 1 FROM _vis_hidden_documents _vhd WHERE _vhd.id = n.record_id
               )
               AND NOT ${buildCteTargetBarrierHiddenSql('person', 'n.record_id')}
               AND NOT ${buildCteTargetBarrierHiddenSql('organisation', 'n.record_id')}
               AND NOT ${buildCteTargetBarrierHiddenSql('document', 'n.record_id')}
             ORDER BY n.created_at DESC, n.id ASC${hasLimit ? ' LIMIT $5' : ''}`,
            hasLimit
              ? [ctx.tenantId, viewerId, userId, hasRestrictedMatterAccess, limitValue]
              : [ctx.tenantId, viewerId, userId, hasRestrictedMatterAccess],
          );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'notifications.listNotificationsForUser');
        return mapRowToNotification(row) as unknown as T;
      });
    });
  }

  public async listAllNotificationsUnfiltered<T = TenantNotificationRecord>(
    ctx: TenantContext,
  ): Promise<T[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<NotificationRow>(
        `SELECT * FROM notifications WHERE tenant_id = $1 ORDER BY created_at DESC, id ASC`,
        [ctx.tenantId],
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'notifications.listAllNotificationsUnfiltered');
        return mapRowToNotification(row) as unknown as T;
      });
    });
  }

  public async markNotificationRead(
    ctx: TenantContext,
    notificationId: string,
    userId?: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const nowIso = new Date().toISOString();
      const selectParams: unknown[] = [ctx.tenantId, notificationId];
      let userClause = '';
      if (userId) {
        selectParams.push(userId);
        userClause = `AND user_id = $${selectParams.length}`;
      }
      const res = await tx.query<NotificationRow>(
        `SELECT * FROM notifications WHERE tenant_id = $1 AND id = $2 ${userClause} FOR UPDATE`,
        selectParams,
      );
      const row = res.rows[0];
      if (!row) {
        return false;
      }
      this.assertRowTenant(ctx, row.tenant_id, 'notifications.markNotificationRead');
      const updated: TenantNotificationRecord = {
        ...mapRowToNotification(row),
        read: true,
        readAt: nowIso,
      };
      await this.upsertNotificationInTx(tx, ctx, updated);
      return true;
    });
  }

  public async markAllNotificationsRead(
    ctx: TenantContext,
    userId: string,
  ): Promise<number> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const nowIso = new Date().toISOString();
      const res = await tx.query<NotificationRow>(
        `SELECT * FROM notifications
         WHERE tenant_id = $1 AND user_id = $2 AND read = FALSE
         FOR UPDATE`,
        [ctx.tenantId, userId],
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'notifications.markAllNotificationsRead');
        const updated: TenantNotificationRecord = {
          ...mapRowToNotification(row),
          read: true,
          readAt: nowIso,
        };
        await this.upsertNotificationInTx(tx, ctx, updated);
      }
      return res.rows.length;
    });
  }

  public async getNotificationById<T = TenantNotificationRecord>(
    ctx: TenantContext,
    notificationId: string,
  ): Promise<T | null> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<NotificationRow>(
        `SELECT * FROM notifications WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, notificationId],
      );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      this.assertRowTenant(ctx, row.tenant_id, 'notifications.getNotificationById');
      return mapRowToNotification(row) as unknown as T;
    });
  }

  public async deleteNotificationById(
    ctx: TenantContext,
    notificationId: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<{ tenant_id: string }>(
        `DELETE FROM notifications WHERE tenant_id = $1 AND id = $2 RETURNING tenant_id`,
        [ctx.tenantId, notificationId],
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'notifications.deleteNotificationById');
      }      return res.rowCount > 0;
    });
  }

  public async listUndigestedNotificationsForDigest<T = TenantNotificationRecord>(
    ctx: TenantContext,
    options?: { readonly forUpdate?: boolean },
  ): Promise<T[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<NotificationRow>(
        `SELECT *
           FROM public.notifications
          WHERE tenant_id = $1
            AND digest_sent_at IS NULL
          ORDER BY created_at ASC, id ASC${options?.forUpdate ? ' FOR UPDATE' : ''}`,
        [ctx.tenantId],
      );
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'notifications.listUndigestedNotificationsForDigest');
        return mapRowToNotification(row) as unknown as T;
      });
    });
  }

  public async markNotificationsDigestSentInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    notificationIds: readonly string[],
    digestSentAtIso: string,
  ): Promise<number> {
    if (notificationIds.length === 0) {
      return 0;
    }
    const res = await tx.query<{ tenant_id: string; id: string }>(
      `UPDATE public.notifications
          SET digest_sent_at = $3::timestamptz
        WHERE tenant_id = $1
          AND id = ANY($2::text[])
          AND digest_sent_at IS NULL
       RETURNING tenant_id, id`,
      [ctx.tenantId, [...notificationIds], digestSentAtIso],
    );
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'notifications.markNotificationsDigestSentInTx');
    }
    return res.rows.length;
  }

  // ---------------------------------------------------------------------------
  // Sign-Offs CRUD & Queries
  // ---------------------------------------------------------------------------

  public async upsertSignOffInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    signOff: TenantSignOffRecord,
    options?: { allowSeedIdempotentUpsert?: boolean },
  ): Promise<void> {
    if (!signOff?.id?.trim()) {
      throw createTaskWorkflowError('SIGN_OFF_VALIDATION_ERROR', 'Sign-off id is required.');
    }
    const existingCheck = await tx.query<{ tenant_id: string }>(
      `SELECT tenant_id FROM public.register_records WHERE id = $1`,
      [signOff.id],
    );
    for (const r of existingCheck.rows) {
      if (r.tenant_id !== ctx.tenantId) {
        throw createTaskWorkflowError(
          'TENANCY_CROSS_TENANT_RECORD_ACCESS',
          `Sign-off "${signOff.id}" belongs to another tenant.`,
        );
      }
    }

    const requestedAt = signOff.requestedAt || new Date().toISOString();
    const rawStatus = signOff.status || 'Pending';
    const canonicalStatus = mapSignOffStatusToRegisterStatus(rawStatus);
    const isCanonicalInput =
      rawStatus === 'Pending' ||
      rawStatus === 'Discussing' ||
      rawStatus === 'Approved' ||
      rawStatus === 'Rejected' ||
      rawStatus === 'pending_approval' ||
      rawStatus === 'discussing' ||
      rawStatus === 'approved' ||
      rawStatus === 'rejected';
    const fieldValues: Record<string, unknown> = {
      signOffKind: signOff.kind,
      ...(signOff.matterNumber !== undefined ? { matterNumber: signOff.matterNumber } : {}),
      ...(signOff.subtitle !== undefined ? { subtitle: signOff.subtitle } : {}),
      ...(signOff.amountGbp !== undefined && signOff.amountGbp !== null
        ? { amountGbp: Number(signOff.amountGbp) }
        : {}),
      ...(signOff.discussionNote !== undefined && signOff.discussionNote !== null
        ? { discussionNote: signOff.discussionNote }
        : {}),
      ...(!isCanonicalInput ? { legacySignOffStatus: rawStatus } : {}),
      legacyPayload: signOff,
    };

    const insertParams = [
      ctx.tenantId,
      signOff.id,
      signOff.id,
      signOff.title ?? '',
      canonicalStatus,
      signOff.matterId ?? null,
      signOff.requestedById || null,
      signOff.assignedPartnerId || null,
      signOff.approvedById ?? null,
      signOff.approvedAt ?? null,
      JSON.stringify(fieldValues),
      signOff.requestedById || ctx.actorId || 'system',
      requestedAt,
      signOff.approvedById || signOff.requestedById || ctx.actorId || 'system',
      signOff.approvedAt ?? requestedAt,
    ];

    if (options?.allowSeedIdempotentUpsert) {
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, assigned_approver_id, decided_by_id, decided_at,
           field_values_json, row_version, created_by_id, created_at, updated_by_id, updated_at
         )
         VALUES (
           $1, $2, 'sign_off', $3, $4, $5,
           $6, $7, $8, $9, $10::timestamptz,
           $11::jsonb, 1, $12, $13::timestamptz, $14, $15::timestamptz
         )
         ON CONFLICT (tenant_id, id) DO UPDATE SET
           register_type_key = 'sign_off',
           reference = EXCLUDED.reference,
           title = EXCLUDED.title,
           status = EXCLUDED.status,
           matter_id = EXCLUDED.matter_id,
           owner_id = EXCLUDED.owner_id,
           assigned_approver_id = EXCLUDED.assigned_approver_id,
           decided_by_id = EXCLUDED.decided_by_id,
           decided_at = EXCLUDED.decided_at,
           field_values_json = EXCLUDED.field_values_json,
           row_version = public.register_records.row_version + 1,
           updated_by_id = EXCLUDED.updated_by_id,
           updated_at = EXCLUDED.updated_at`,
        insertParams,
      );
      return;
    }

    try {
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, assigned_approver_id, decided_by_id, decided_at,
           field_values_json, row_version, created_by_id, created_at, updated_by_id, updated_at
         )
         VALUES (
           $1, $2, 'sign_off', $3, $4, $5,
           $6, $7, $8, $9, $10::timestamptz,
           $11::jsonb, 1, $12, $13::timestamptz, $14, $15::timestamptz
         )`,
        insertParams,
      );
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        throw createTaskWorkflowError(
          'SIGN_OFF_ID_CONFLICT',
          `Sign-off "${signOff.id}" already exists.`,
        );
      }
      throw err;
    }  }

  public async putSignOff<T = TenantSignOffRecord>(
    ctx: TenantContext,
    signOff: TenantSignOffRecord,
    options?: { auditEntries?: readonly AppendTenantAuditEntryInput[] },
  ): Promise<T> {
    return this.withTenantTransaction(ctx, async (tx) => {
      await this.upsertSignOffInTx(tx, ctx, signOff);
      if (options?.auditEntries?.length) {
        await this.auditRepo.appendAuditEntries(ctx, options.auditEntries);
      }
      const res = await tx.query<RegisterSignOffRow>(
        `SELECT tenant_id, id, register_type_key, reference, title, status,
                matter_id, owner_id, assigned_approver_id, decided_by_id, decided_at,
                field_values_json, row_version, created_at
         FROM public.register_records
         WHERE tenant_id = $1 AND id = $2 AND register_type_key = 'sign_off'`,
        [ctx.tenantId, signOff.id],
      );
      const row = res.rows[0];
      if (!row) {
        throw createTaskWorkflowError(
          'SIGN_OFF_WRITE_ERROR',
          'Failed to read saved sign-off.',
        );
      }
      this.assertRowTenant(ctx, row.tenant_id, 'sign_offs.putSignOff');
      return mapRowToSignOff(row) as unknown as T;
    });
  }

  public async putSignOffs(
    ctx: TenantContext,
    signOffs: readonly TenantSignOffRecord[],
    options?: {
      auditEntries?: readonly AppendTenantAuditEntryInput[];
      allowSeedIdempotentUpsert?: boolean;
    },
  ): Promise<void> {
    await this.withTenantTransaction(ctx, async (tx) => {
      for (const s of signOffs) {
        await this.upsertSignOffInTx(tx, ctx, s, {
          allowSeedIdempotentUpsert: options?.allowSeedIdempotentUpsert,
        });
      }
      if (options?.auditEntries?.length) {
        await this.auditRepo.appendAuditEntries(ctx, options.auditEntries);
      }
    });
  }

  public async getSignOffById<T = TenantSignOffRecord>(
    ctx: TenantContext,
    signOffId: string,
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<T | null> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const viewerId = options?.viewerId ?? ctx.actorId;
      const res = includeRestricted
        ? await tx.query<RegisterSignOffRow>(
            `SELECT tenant_id, id, register_type_key, reference, title, status,
                    matter_id, owner_id, assigned_approver_id, decided_by_id, decided_at,
                    field_values_json, row_version, created_at
             FROM public.register_records r
             WHERE r.tenant_id = $1 AND r.register_type_key = 'sign_off' AND r.id = $2`,
            [ctx.tenantId, signOffId],
          )
        : await tx.query<RegisterSignOffRow>(
            `${buildVisibilityCtePrefix({
               scope: 'register',
               tenantParamIndex: 1,
               viewerParamIndex: 2,
               hasRestrictedAccessExpr: 4,
             })}SELECT tenant_id, id, register_type_key, reference, title, status,
                    matter_id, owner_id, assigned_approver_id, decided_by_id, decided_at,
                    field_values_json, row_version, created_at
             FROM public.register_records r
             WHERE r.tenant_id = $1
               AND r.register_type_key = 'sign_off'
               AND r.id = $3
               AND ${buildCteRegisterRecordVisibleSql('r')}`,
            [ctx.tenantId, viewerId, signOffId, hasRestrictedMatterAccess],
          );
      const row = res.rows[0];
      if (!row) {
        return null;
      }
      this.assertRowTenant(ctx, row.tenant_id, 'sign_offs.getSignOffById');
      return mapRowToSignOff(row) as unknown as T;
    });
  }

  public async listVisibleSignOffs<T = TenantSignOffRecord>(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      status?: string;
      matterId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
      limit?: number;
      offset?: number;
    },
  ): Promise<T[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const params: unknown[] = includeRestricted
        ? [ctx.tenantId]
        : [ctx.tenantId, viewerId, hasRestrictedMatterAccess];
      const clauses: string[] = [
        'r.tenant_id = $1',
        "r.register_type_key = 'sign_off'",
      ];
      const ctePrefix = includeRestricted
        ? ''
        : buildVisibilityCtePrefix({
            scope: 'register',
            tenantParamIndex: 1,
            viewerParamIndex: 2,
            hasRestrictedAccessExpr: 3,
          });
      if (!includeRestricted) {
        clauses.push(buildCteRegisterRecordVisibleSql('r'));
      }
      if (options?.status) {
        params.push(options.status);
        clauses.push(`${HOME_SIGN_OFF_EFFECTIVE_STATUS_SQL} = $${params.length}`);
      }
      if (options?.matterId) {
        params.push(options.matterId);
        clauses.push(`r.matter_id = $${params.length}`);
      }

      let sql = `${ctePrefix}SELECT tenant_id, id, register_type_key, reference, title, status,
                matter_id, owner_id, assigned_approver_id, decided_by_id, decided_at,
                field_values_json, row_version, created_at
         FROM public.register_records r
         WHERE ${clauses.join(' AND ')}
         ORDER BY r.created_at DESC, r.id ASC`;
      if (typeof options?.limit === 'number' && Number.isFinite(options.limit)) {
        params.push(Math.max(1, Math.min(500, Math.floor(options.limit))));
        sql += ` LIMIT $${params.length}`;
      }
      if (typeof options?.offset === 'number' && Number.isFinite(options.offset)) {
        params.push(Math.max(0, Math.floor(options.offset)));
        sql += ` OFFSET $${params.length}`;
      }

      const res = await tx.query<RegisterSignOffRow>(sql, params);
      return res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'sign_offs.listVisibleSignOffs');
        return mapRowToSignOff(row) as unknown as T;
      });
    });
  }

  public async listAllSignOffsUnfiltered<T = TenantSignOffRecord>(
    ctx: TenantContext,
  ): Promise<T[]> {
    return (await this.listVisibleSignOffs(ctx, ctx.actorId, {
      includeRestricted: true,
    })) as unknown as T[];
  }

  // ---------------------------------------------------------------------------
  // S1-02a Scoped Task Queries
  // ---------------------------------------------------------------------------

  public async listTasksByIds<T = TenantTaskRecord>(
    ctx: TenantContext,
    taskIds: readonly string[],
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<T[]> {
    const cleanIds = Array.from(
      new Set(taskIds.map((x) => x?.trim()).filter(Boolean) as string[]),
    );
    if (cleanIds.length === 0) return [];
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const includeRestricted = Boolean(options?.includeRestricted);
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const viewerId = options?.viewerId ?? ctx.actorId;
      const ctePrefix = includeRestricted
        ? ''
        : buildVisibilityCtePrefix({
            scope: 'task',
            tenantParamIndex: 1,
            viewerParamIndex: 2,
            hasRestrictedAccessExpr: 3,
          });
      const pred = buildCteTaskVisibleSql('t');
      const res = includeRestricted
        ? await tx.query<TaskRow>(
            `SELECT * FROM tasks t
             WHERE t.tenant_id = $1 AND t.id = ANY($2::text[])
             ORDER BY t.created_at DESC, t.id ASC`,
            [ctx.tenantId, cleanIds],
          )
        : await tx.query<TaskRow>(
            `${ctePrefix}SELECT * FROM tasks t
             WHERE t.tenant_id = $1
               AND t.id = ANY($4::text[])
               AND ${pred}
             ORDER BY t.created_at DESC, t.id ASC`,
            [ctx.tenantId, viewerId, hasRestrictedMatterAccess, cleanIds],
          );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'tasks.listTasksByIds');
      }
      const linkedMap = await this.loadTaskLinkedRecordsInTx(
        tx,
        ctx,
        res.rows.map((r) => r.id),
      );
      return res.rows.map(
        (row) => mapRowToTask(row, linkedMap.get(row.id)) as unknown as T,
      );
    });
  }

  public async listTasksLinkedToRecord<T = TenantTaskRecord>(
    ctx: TenantContext,
    recordType: string,
    recordId: string,
    options?: { readonly openOnly?: boolean },
  ): Promise<T[]> {
    if (!recordType?.trim() || !recordId?.trim()) return [];
    return this.listVisibleTasks<T>(ctx, ctx.actorId, {
      linkedRecordType: recordType.trim(),
      linkedRecordId: recordId.trim(),
      includeRestricted: true,
      openOnly: options?.openOnly,
    });
  }

  public async listTasksLinkedToRecordInTx<T = TenantTaskRecord>(
    tx: TenantSqlClient,
    ctx: TenantContext,
    recordType: string,
    recordId: string,
    options?: { readonly openOnly?: boolean },
  ): Promise<T[]> {
    const cleanType = recordType?.trim();
    const cleanId = recordId?.trim();
    if (!cleanType || !cleanId) return [];
    const openClause = options?.openOnly
      ? ` AND t.status IN ('To do', 'In progress', 'Waiting')`
      : '';
    const res = await tx.query<TaskRow>(
      `SELECT t.* FROM tasks t
       JOIN task_linked_records tlr
         ON tlr.tenant_id = t.tenant_id AND tlr.task_id = t.id
       WHERE t.tenant_id = $1
         AND tlr.record_type = $2
         AND tlr.record_id = $3${openClause}
       ORDER BY t.id ASC`,
      [ctx.tenantId, cleanType, cleanId],
    );
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'tasks.listTasksLinkedToRecordInTx');
    }
    const linkedMap = await this.loadTaskLinkedRecordsInTx(
      tx,
      ctx,
      res.rows.map((r) => r.id),
    );
    return res.rows.map(
      (row) => mapRowToTask(row, linkedMap.get(row.id)) as unknown as T,
    );
  }

  public async listTasksByIdsOrIdempotencyKeysInTx<T = TenantTaskRecord>(
    tx: TenantSqlClient,
    ctx: TenantContext,
    filter: {
      readonly ids?: readonly string[];
      readonly keyDateIds?: readonly string[];
      readonly idempotencyKeys?: readonly string[];
      readonly openOnly?: boolean;
    },
  ): Promise<T[]> {
    const ids = Array.from(
      new Set((filter.ids ?? []).map((x) => x?.trim()).filter(Boolean) as string[]),
    );
    const keyDateIds = Array.from(
      new Set(
        (filter.keyDateIds ?? []).map((x) => x?.trim()).filter(Boolean) as string[],
      ),
    );
    const idempotencyKeys = Array.from(
      new Set(
        (filter.idempotencyKeys ?? [])
          .map((x) => x?.trim())
          .filter(Boolean) as string[],
      ),
    );
    if (ids.length === 0 && keyDateIds.length === 0 && idempotencyKeys.length === 0) {
      return [];
    }
    const openClause = filter.openOnly
      ? ` AND t.status IN ('To do', 'In progress', 'Waiting')`
      : '';
    const res = await tx.query<TaskRow>(
      `SELECT * FROM tasks t
       WHERE t.tenant_id = $1
         AND (
           t.id = ANY($2::text[])
           OR t.linked_key_date_id = ANY($3::text[])
           OR (t.profile_json->>'idempotencyKey') = ANY($4::text[])
         )${openClause}
       ORDER BY t.id ASC`,
      [ctx.tenantId, ids, keyDateIds, idempotencyKeys],
    );
    for (const row of res.rows) {
      this.assertRowTenant(ctx, row.tenant_id, 'tasks.listTasksByIdsOrIdempotencyKeys');
    }
    const linkedMap = await this.loadTaskLinkedRecordsInTx(
      tx,
      ctx,
      res.rows.map((r) => r.id),
    );
    return res.rows.map(
      (row) => mapRowToTask(row, linkedMap.get(row.id)) as unknown as T,
    );
  }

  public async listTasksByIdsOrIdempotencyKeys<T = TenantTaskRecord>(
    ctx: TenantContext,
    filter: {
      readonly ids?: readonly string[];
      readonly keyDateIds?: readonly string[];
      readonly idempotencyKeys?: readonly string[];
      readonly openOnly?: boolean;
    },
  ): Promise<T[]> {
    return this.withTenantReadTransaction(ctx, (tx) =>
      this.listTasksByIdsOrIdempotencyKeysInTx<T>(tx, ctx, filter),
    );
  }

  public async listTasksOwnedByPerson<T = TenantTaskRecord>(
    ctx: TenantContext,
    personId: string,
  ): Promise<T[]> {
    if (!personId?.trim()) return [];
    const pid = personId.trim();
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<TaskRow>(
        `SELECT * FROM tasks t
         WHERE t.tenant_id = $1
           AND (
             t.assigned_person_id = $2
             OR t.assigned_person_ids_json ? $2
             OR t.created_by_id = $2
           )
         ORDER BY t.id ASC`,
        [ctx.tenantId, pid],
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'tasks.listTasksOwnedByPerson');
      }
      const linkedMap = await this.loadTaskLinkedRecordsInTx(
        tx,
        ctx,
        res.rows.map((r) => r.id),
      );
      return res.rows.map(
        (row) => mapRowToTask(row, linkedMap.get(row.id)) as unknown as T,
      );
    });
  }

  public async listHiddenTaskIds(
    ctx: TenantContext,
    viewerId: string,
    options?: { hasRestrictedMatterAccess?: boolean },
  ): Promise<string[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'task',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const res = await tx.query<{ tenant_id: string; id: string }>(
        `${ctePrefix}SELECT t.tenant_id, t.id FROM tasks t
         WHERE t.tenant_id = $1 AND ${buildCteTaskHiddenSql('t')}
         ORDER BY t.id ASC`,
        [ctx.tenantId, viewerId, hasRestrictedMatterAccess],
      );
      return res.rows.map((r) => {
        this.assertRowTenant(ctx, r.tenant_id, 'tasks.listHiddenTaskIds');
        return r.id;
      });
    });
  }

  public async deleteSignOffById(
    ctx: TenantContext,
    signOffId: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<{ tenant_id: string }>(
        `DELETE FROM public.register_records WHERE tenant_id = $1 AND register_type_key = 'sign_off' AND id = $2 RETURNING tenant_id`,
        [ctx.tenantId, signOffId],
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'sign_offs.deleteSignOffById');
      }      return res.rowCount > 0;
    });
  }

  // ---------------------------------------------------------------------------
  // Recently Viewed (`recently_viewed`, `PRIMARY KEY (tenant_id, user_id)`)
  // ---------------------------------------------------------------------------

  public async upsertRecentlyViewedInTx(
    tx: TenantSqlClient,
    ctx: TenantContext,
    userId: string,
    items: readonly string[],
  ): Promise<void> {
    if (!userId?.trim()) {
      throw createTaskWorkflowError(
        'TASK_VALIDATION_ERROR',
        'userId is required for recently_viewed.',
      );
    }
    await tx.query(
      `INSERT INTO recently_viewed (tenant_id, user_id, items_json, updated_at)
       VALUES ($1, $2, $3::jsonb, NOW())
       ON CONFLICT (tenant_id, user_id) DO UPDATE SET
         items_json = EXCLUDED.items_json,
         updated_at = NOW()`,
      [ctx.tenantId, userId, JSON.stringify(items)],
    );  }

  public async putRecentlyViewedForUser(
    ctx: TenantContext,
    userId: string,
    items: readonly string[],
  ): Promise<string[]> {
    const next = [...items];
    await this.withTenantTransaction(ctx, async (tx) => {
      await this.upsertRecentlyViewedInTx(tx, ctx, userId, next);
    });
    return next;
  }

  public async recordRecentlyViewed(
    ctx: TenantContext,
    userId: string,
    recordId: string,
    maxItems = 8,
  ): Promise<string[]> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<RecentlyViewedRow>(
        `SELECT * FROM recently_viewed WHERE tenant_id = $1 AND user_id = $2 FOR UPDATE`,
        [ctx.tenantId, userId],
      );
      const row = res.rows[0];
      if (row) {
        this.assertRowTenant(ctx, row.tenant_id, 'recently_viewed.recordRecentlyViewed');
      }
      const current = Array.isArray(row?.items_json) ? row.items_json : [];
      if (current[0] === recordId) {
        return [...current];
      }
      const next = [
        recordId,
        ...current.filter((id) => id !== recordId),
      ].slice(0, maxItems);
      await this.upsertRecentlyViewedInTx(tx, ctx, userId, next);
      return next;
    });
  }

  public async getRecentlyViewedForUser(
    ctx: TenantContext,
    userId: string,
    options?: {
      viewerId?: string;
      includeRestricted?: boolean;
      hasRestrictedMatterAccess?: boolean;
    },
  ): Promise<string[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<RecentlyViewedRow>(
        `SELECT * FROM recently_viewed WHERE tenant_id = $1 AND user_id = $2`,
        [ctx.tenantId, userId],
      );
      const row = res.rows[0];
      if (!row) {
        return [];
      }
      this.assertRowTenant(ctx, row.tenant_id, 'recently_viewed.getRecentlyViewedForUser');
      const items = Array.isArray(row.items_json) ? [...row.items_json] : [];
      if (items.length === 0 || options?.includeRestricted) {
        return items;
      }
      const viewerId = options?.viewerId ?? userId;
      const hasRestrictedMatterAccess = Boolean(
        options?.hasRestrictedMatterAccess,
      );
      const hiddenRes = await tx.query<{ id: string }>(
        `${buildVisibilityCtePrefix({
           scope: 'all',
           tenantParamIndex: 1,
           viewerParamIndex: 2,
           hasRestrictedAccessExpr: 4,
         })}SELECT m.id FROM matters m
         WHERE m.tenant_id = $1 AND m.id = ANY($3::text[])
           AND ${buildCteMatterHiddenSql('m')}
         UNION ALL
         SELECT e.id FROM enquiries e
         WHERE e.tenant_id = $1 AND e.id = ANY($3::text[])
           AND ${buildCteEnquiryHiddenSql('e')}
         UNION ALL
         SELECT q.id FROM quotes q
         WHERE q.tenant_id = $1 AND q.id = ANY($3::text[])
           AND ${buildCteQuoteHiddenSql('q')}
         UNION ALL
         SELECT t.id FROM tasks t
         WHERE t.tenant_id = $1 AND t.id = ANY($3::text[])
           AND ${buildCteTaskHiddenSql('t')}
         UNION ALL
         SELECT kd.id FROM public.key_dates kd
         WHERE kd.tenant_id = $1 AND kd.id = ANY($3::text[])
           AND ${buildCteKeyDateHiddenSql('kd')}
         UNION ALL
         SELECT p.id FROM public.people p
         WHERE p.tenant_id = $1 AND p.id = ANY($3::text[])
           AND ${buildCteTargetBarrierHiddenSql('person', 'p.id')}
         UNION ALL
         SELECT o.id FROM public.organisations o
         WHERE o.tenant_id = $1 AND o.id = ANY($3::text[])
           AND ${buildCteTargetBarrierHiddenSql('organisation', 'o.id')}
         UNION ALL
         SELECT d.id FROM public.documents d
         WHERE d.tenant_id = $1 AND d.id = ANY($3::text[])
           AND ${buildCteDocumentHiddenSql('d')}
         UNION ALL
         SELECT r.id FROM public.register_records r
         WHERE r.tenant_id = $1 AND r.id = ANY($3::text[])
           AND ${buildCteRegisterRecordHiddenSql('r')}`,
        [ctx.tenantId, viewerId, items, hasRestrictedMatterAccess],
      );
      const hiddenIds = new Set(hiddenRes.rows.map((r) => r.id));
      return items.filter((id) => !hiddenIds.has(id));
    });
  }

  public async listAllRecentlyViewed(
    ctx: TenantContext,
  ): Promise<Record<string, string[]>> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<RecentlyViewedRow>(
        `SELECT * FROM recently_viewed WHERE tenant_id = $1 ORDER BY user_id ASC`,
        [ctx.tenantId],
      );
      const map: Record<string, string[]> = {};
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'recently_viewed.listAllRecentlyViewed');
        map[row.user_id] = Array.isArray(row.items_json)
          ? [...row.items_json]
          : [];
      }
      return map;
    });
  }

  public async getRecentlyViewedMap(
    ctx: TenantContext,
  ): Promise<Record<string, string[]>> {
    return this.listAllRecentlyViewed(ctx);
  }

  public async deleteRecentlyViewedForUser(
    ctx: TenantContext,
    userId: string,
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<{ tenant_id: string }>(
        `DELETE FROM recently_viewed WHERE tenant_id = $1 AND user_id = $2 RETURNING tenant_id`,
        [ctx.tenantId, userId],
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'recently_viewed.deleteRecentlyViewedForUser');
      }      return res.rowCount > 0;
    });
  }

  public async countAllTenantTaskWorkflowRows(ctx: TenantContext): Promise<{
    tasks: number;
    taskLinkedRecords: number;
    notifications: number;
    signOffs: number;
    recentlyViewed: number;
  }> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const [tskRes, tlrRes, ntfRes, soRes, rvRes] = await Promise.all([
        tx.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM tasks WHERE tenant_id = $1`,
          [ctx.tenantId],
        ),
        tx.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM task_linked_records WHERE tenant_id = $1`,
          [ctx.tenantId],
        ),
        tx.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM notifications WHERE tenant_id = $1`,
          [ctx.tenantId],
        ),
        tx.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM public.register_records WHERE tenant_id = $1 AND register_type_key = 'sign_off'`,
          [ctx.tenantId],
        ),
        tx.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM recently_viewed WHERE tenant_id = $1`,
          [ctx.tenantId],
        ),
      ]);
      return {
        tasks: Number(tskRes.rows[0]?.count ?? 0),
        taskLinkedRecords: Number(tlrRes.rows[0]?.count ?? 0),
        notifications: Number(ntfRes.rows[0]?.count ?? 0),
        signOffs: Number(soRes.rows[0]?.count ?? 0),
        recentlyViewed: Number(rvRes.rows[0]?.count ?? 0),
      };
    });
  }

  public async getOrInitReminderRolloutDate(
    ctx: TenantContext,
    localDateIso: string,
  ): Promise<string> {
    return this.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        `INSERT INTO public.tenant_reminder_rollout (tenant_id, rollout_start_date, recorded_at)
         VALUES ($1, $2::date, NOW())
         ON CONFLICT (tenant_id) DO NOTHING`,
        [ctx.tenantId, localDateIso],
      );
      const res = await tx.query<{
        tenant_id: string;
        rollout_start_date: string | Date;
      }>(
        `SELECT tenant_id, TO_CHAR(rollout_start_date, 'YYYY-MM-DD') AS rollout_start_date
           FROM public.tenant_reminder_rollout
          WHERE tenant_id = $1
          LIMIT 1`,
        [ctx.tenantId],
      );
      const row = res.rows[0];
      if (!row) {
        return localDateIso;
      }
      this.assertRowTenant(ctx, row.tenant_id, 'tenant_reminder_rollout');
      return String(row.rollout_start_date).slice(0, 10);
    });
  }

  public async recordTaskReminderState(
    ctx: TenantContext,
    input: {
      readonly taskId: string;
      readonly reminderKind: 'task_due_soon' | 'task_overdue';
      readonly recipientPersonId: string;
      readonly dueAtSnapshot: string;
      readonly notifiedAtIso?: string;
    },
  ): Promise<boolean> {
    return this.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<{ tenant_id: string }>(
        `INSERT INTO public.task_reminder_states (
           tenant_id, task_id, reminder_kind, recipient_person_id, due_at_snapshot, notified_at
         ) VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, NOW()))
         ON CONFLICT (tenant_id, task_id, reminder_kind, recipient_person_id, due_at_snapshot) DO NOTHING
         RETURNING tenant_id`,
        [
          ctx.tenantId,
          input.taskId,
          input.reminderKind,
          input.recipientPersonId,
          input.dueAtSnapshot,
          input.notifiedAtIso ?? null,
        ],
      );
      if (res.rows[0]) {
        this.assertRowTenant(ctx, res.rows[0].tenant_id, 'task_reminder_states');
        return true;
      }
      return false;
    });
  }

  public async listOpenTasksDueForReminders<T = TenantTaskRecord>(
    ctx: TenantContext,
    params: {
      readonly dueSoonUpperIso: string;
    },
  ): Promise<T[]> {
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const res = await tx.query<TaskRow>(
        `SELECT *
           FROM tasks t
          WHERE t.tenant_id = $1
            AND t.status IN ('To do', 'In progress', 'Waiting')
            AND t.linked_key_date_id IS NULL
            AND t.due_at IS NOT NULL
            AND btrim(t.due_at) <> ''
            AND left(t.due_at, 10) ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'
            AND left(t.due_at, 10) <= $2
          ORDER BY left(t.due_at, 10) ASC, t.id ASC`,
        [ctx.tenantId, params.dueSoonUpperIso.slice(0, 10)],
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'tasks.listOpenTasksDueForReminders');
      }
      const linkedMap = await this.loadTaskLinkedRecordsInTx(
        tx,
        ctx,
        res.rows.map((r) => r.id),
      );
      return res.rows.map(
        (row) => mapRowToTask(row, linkedMap.get(row.id)) as unknown as T,
      );
    });
  }

  // ---------------------------------------------------------------------------
  // S2-04b-1 Bounded Home Task & Sign-Off Queries
  // ---------------------------------------------------------------------------

  public async getHomeTaskSummary(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly todayIso: string;
      readonly tomorrowIso: string;
      readonly ownPersonIds: readonly string[];
      readonly effectiveWorkPersonId: string;
      readonly supportedFeeEarnerIds: readonly string[];
      readonly myTeamIds: readonly string[];
    },
  ): Promise<HomeTaskSummaryCounts> {
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    const ownPersonIds = Array.from(new Set(options.ownPersonIds.filter(Boolean)));
    const lsQueuePersonIds = Array.from(
      new Set([options.effectiveWorkPersonId, ...options.supportedFeeEarnerIds].filter(Boolean)),
    );
    const lsToDoPersonIds = Array.from(
      new Set([...ownPersonIds, ...options.supportedFeeEarnerIds].filter(Boolean)),
    );
    const myTeamIds = Array.from(new Set(options.myTeamIds.filter(Boolean)));
    const hasNoTeams = myTeamIds.length === 0;

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'task',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const due10 = HOME_TASK_DUE_DATE10_SQL;
      const isOwn = '(t.assigned_person_id = ANY($6::text[]))';
      const isTeam = hasNoTeams
        ? 'TRUE'
        : '(t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($7::text[]))';
      const isLsQueue = '(t.assigned_person_id = ANY($8::text[]) OR (t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($7::text[])))';
      const isLsToDo = '(t.assigned_person_id = ANY($9::text[]) OR (t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($7::text[])))';
      const isWaiting = `(${HOME_TASK_STATUS_SQL} = 'Waiting' AND ${isOwn})`;
      const isUnassignedTeam = hasNoTeams
        ? '(t.assigned_person_id IS NULL)'
        : '(t.assigned_person_id IS NULL AND t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($7::text[]))';
      const isOverdue = `(${due10} COLLATE "C" < $4 COLLATE "C")`;
      const isToday = `(${due10} COLLATE "C" = $4 COLLATE "C")`;
      const isTomorrow = `(${due10} COLLATE "C" = $5 COLLATE "C")`;

      const res = await tx.query<Record<string, number>>(
        `${ctePrefix}SELECT
          COUNT(*) FILTER (WHERE ${isOwn})::int AS "ownOpenCount",
          COUNT(*) FILTER (WHERE ${isOwn} AND ${isOverdue})::int AS "ownOverdueCount",
          COUNT(*) FILTER (WHERE ${isOwn} AND ${isToday})::int AS "ownDueTodayCount",
          COUNT(*) FILTER (WHERE ${isOwn} AND ${isOverdue})::int AS "ownToDoOverdueCount",
          COUNT(*) FILTER (WHERE ${isOwn} AND ${isToday})::int AS "ownToDoTodayCount",
          COUNT(*) FILTER (WHERE ${isOwn} AND ${isTomorrow})::int AS "ownToDoTomorrowCount",
          COUNT(*) FILTER (WHERE ${isTeam})::int AS "teamOpenCount",
          COUNT(*) FILTER (WHERE ${isTeam} AND ${isOverdue})::int AS "teamOverdueCount",
          COUNT(*) FILTER (WHERE ${isTeam} AND ${isToday})::int AS "teamDueTodayCount",
          COUNT(*) FILTER (WHERE ${isTeam} AND ${isOverdue})::int AS "teamToDoOverdueCount",
          COUNT(*) FILTER (WHERE ${isTeam} AND ${isToday})::int AS "teamToDoTodayCount",
          COUNT(*) FILTER (WHERE ${isTeam} AND ${isTomorrow})::int AS "teamToDoTomorrowCount",
          COUNT(*)::int AS "allOpenCount",
          COUNT(*) FILTER (WHERE ${isOverdue})::int AS "allOverdueCount",
          COUNT(*) FILTER (WHERE ${isToday})::int AS "allDueTodayCount",
          COUNT(*) FILTER (WHERE ${isOverdue})::int AS "allToDoOverdueCount",
          COUNT(*) FILTER (WHERE ${isToday})::int AS "allToDoTodayCount",
          COUNT(*) FILTER (WHERE ${isTomorrow})::int AS "allToDoTomorrowCount",
          COUNT(*) FILTER (WHERE ${isLsQueue})::int AS "lsQueueTotalCount",
          COUNT(*) FILTER (WHERE ${isLsQueue} AND ${isOverdue})::int AS "lsQueueOverdueCount",
          COUNT(*) FILTER (WHERE ${isLsToDo} AND ${isOverdue})::int AS "lsToDoOverdueCount",
          COUNT(*) FILTER (WHERE ${isLsToDo} AND ${isToday})::int AS "lsToDoTodayCount",
          COUNT(*) FILTER (WHERE ${isLsToDo} AND ${isTomorrow})::int AS "lsToDoTomorrowCount",
          COUNT(*) FILTER (WHERE ${isWaiting})::int AS "waitingOnClientCount",
          COUNT(*) FILTER (WHERE ${isUnassignedTeam})::int AS "unassignedTeamTasksCount"
         FROM tasks t
         WHERE t.tenant_id = $1
           AND ${HOME_TASK_OPEN_SQL}
           AND ${buildCteTaskVisibleSql('t')}`,
        [
          ctx.tenantId,
          viewerId,
          hasRestrictedMatterAccess,
          options.todayIso,
          options.tomorrowIso,
          ownPersonIds,
          myTeamIds,
          lsQueuePersonIds,
          lsToDoPersonIds,
        ],
      );
      const r = res.rows[0] ?? {};
      return {
        ownOpenCount: Number(r.ownOpenCount ?? 0),
        ownOverdueCount: Number(r.ownOverdueCount ?? 0),
        ownDueTodayCount: Number(r.ownDueTodayCount ?? 0),
        ownToDoOverdueCount: Number(r.ownToDoOverdueCount ?? 0),
        ownToDoTodayCount: Number(r.ownToDoTodayCount ?? 0),
        ownToDoTomorrowCount: Number(r.ownToDoTomorrowCount ?? 0),
        teamOpenCount: Number(r.teamOpenCount ?? 0),
        teamOverdueCount: Number(r.teamOverdueCount ?? 0),
        teamDueTodayCount: Number(r.teamDueTodayCount ?? 0),
        teamToDoOverdueCount: Number(r.teamToDoOverdueCount ?? 0),
        teamToDoTodayCount: Number(r.teamToDoTodayCount ?? 0),
        teamToDoTomorrowCount: Number(r.teamToDoTomorrowCount ?? 0),
        allOpenCount: Number(r.allOpenCount ?? 0),
        allOverdueCount: Number(r.allOverdueCount ?? 0),
        allDueTodayCount: Number(r.allDueTodayCount ?? 0),
        allToDoOverdueCount: Number(r.allToDoOverdueCount ?? 0),
        allToDoTodayCount: Number(r.allToDoTodayCount ?? 0),
        allToDoTomorrowCount: Number(r.allToDoTomorrowCount ?? 0),
        lsQueueTotalCount: Number(r.lsQueueTotalCount ?? 0),
        lsQueueOverdueCount: Number(r.lsQueueOverdueCount ?? 0),
        lsToDoOverdueCount: Number(r.lsToDoOverdueCount ?? 0),
        lsToDoTodayCount: Number(r.lsToDoTodayCount ?? 0),
        lsToDoTomorrowCount: Number(r.lsToDoTomorrowCount ?? 0),
        waitingOnClientCount: Number(r.waitingOnClientCount ?? 0),
        unassignedTeamTasksCount: Number(r.unassignedTeamTasksCount ?? 0),
      };
    });
  }

  public async listHomeToDoTasksByBucket<T = TenantTaskRecord>(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly todayIso: string;
      readonly tomorrowIso: string;
      readonly scope: 'own' | 'team' | 'all' | 'legal_secretary';
      readonly ownPersonIds: readonly string[];
      readonly supportedFeeEarnerIds: readonly string[];
      readonly myTeamIds: readonly string[];
      readonly limitPerBucket?: number;
    },
  ): Promise<T[]> {
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    const limitPerBucket = Math.max(1, Math.min(200, Math.floor(options.limitPerBucket ?? 50)));
    const ownPersonIds = Array.from(new Set(options.ownPersonIds.filter(Boolean)));
    const lsToDoPersonIds = Array.from(
      new Set([...ownPersonIds, ...options.supportedFeeEarnerIds].filter(Boolean)),
    );
    const myTeamIds = Array.from(new Set(options.myTeamIds.filter(Boolean)));
    if (options.scope === 'team' && myTeamIds.length === 0) {
      return [];
    }
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const cteDefs = buildVisibilityCteDefinitions({
        scope: 'task',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const params: unknown[] = [
        ctx.tenantId,
        viewerId,
        hasRestrictedMatterAccess,
        options.todayIso,
        options.tomorrowIso,
        limitPerBucket,
      ];
      let scopeClause = 'TRUE';
      if (options.scope === 'own') {
        params.push(ownPersonIds);
        scopeClause = `t.assigned_person_id = ANY($${params.length}::text[])`;
      } else if (options.scope === 'team') {
        params.push(myTeamIds);
        scopeClause = `(t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($${params.length}::text[]))`;
      } else if (options.scope === 'legal_secretary') {
        params.push(lsToDoPersonIds);
        const pIdx = params.length;
        params.push(myTeamIds);
        const tIdx = params.length;
        scopeClause = `(t.assigned_person_id = ANY($${pIdx}::text[]) OR (t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($${tIdx}::text[])))`;
      }
      const due10 = HOME_TASK_DUE_DATE10_SQL;
      const res = await tx.query<TaskRow>(
        `WITH ${cteDefs},
         _ranked AS (
           SELECT t.*,
             ROW_NUMBER() OVER (
               PARTITION BY CASE
                 WHEN ${due10} COLLATE "C" < $4 COLLATE "C" THEN 'overdue'
                 WHEN ${due10} COLLATE "C" = $4 COLLATE "C" THEN 'today'
                 ELSE 'tomorrow'
               END
               ORDER BY ${due10} COLLATE "C" ASC,
                        ${HOME_TASK_IS_HIGH_OR_URGENT_SQL} DESC,
                        ${HOME_TASK_TITLE_SQL} COLLATE "C" ASC,
                        t.id ASC
             ) AS _rn
           FROM tasks t
           WHERE t.tenant_id = $1
             AND ${HOME_TASK_OPEN_SQL}
             AND ${due10} COLLATE "C" <= $5 COLLATE "C"
             AND ${scopeClause}
             AND ${buildCteTaskVisibleSql('t')}
         )
         SELECT * FROM _ranked WHERE _rn <= $6
         ORDER BY id ASC`,
        params,
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'tasks.listHomeToDoTasksByBucket');
      }
      const linkedMap = await this.loadTaskLinkedRecordsInTx(
        tx,
        ctx,
        res.rows.map((r) => r.id),
      );
      return res.rows.map(
        (row) => mapRowToTask(row, linkedMap.get(row.id)) as unknown as T,
      );
    });
  }

  public async listHomeScopedTasks<T = TenantTaskRecord>(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly mode: 'my_open' | 'ls_queue' | 'waiting' | 'unassigned_team';
      readonly ownPersonIds: readonly string[];
      readonly effectiveWorkPersonId: string;
      readonly supportedFeeEarnerIds: readonly string[];
      readonly myTeamIds: readonly string[];
      readonly limit: number;
    },
  ): Promise<T[]> {
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit)));
    const ownPersonIds = Array.from(new Set(options.ownPersonIds.filter(Boolean)));
    const lsQueuePersonIds = Array.from(
      new Set([options.effectiveWorkPersonId, ...options.supportedFeeEarnerIds].filter(Boolean)),
    );
    const myTeamIds = Array.from(new Set(options.myTeamIds.filter(Boolean)));

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'task',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const params: unknown[] = [ctx.tenantId, viewerId, hasRestrictedMatterAccess, limit];
      const clauses = [
        't.tenant_id = $1',
        buildCteTaskVisibleSql('t'),
      ];
      if (options.mode === 'my_open') {
        params.push(ownPersonIds);
        clauses.push(HOME_TASK_OPEN_SQL);
        clauses.push(`t.assigned_person_id = ANY($${params.length}::text[])`);
      } else if (options.mode === 'ls_queue') {
        params.push(lsQueuePersonIds);
        const pIdx = params.length;
        params.push(myTeamIds);
        const tIdx = params.length;
        clauses.push(HOME_TASK_OPEN_SQL);
        clauses.push(
          `(t.assigned_person_id = ANY($${pIdx}::text[]) OR (t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($${tIdx}::text[])))`,
        );
      } else if (options.mode === 'waiting') {
        params.push(ownPersonIds);
        clauses.push(`${HOME_TASK_STATUS_SQL} = 'Waiting'`);
        clauses.push(`t.assigned_person_id = ANY($${params.length}::text[])`);
      } else {
        clauses.push(HOME_TASK_OPEN_SQL);
        clauses.push('t.assigned_person_id IS NULL');
        if (myTeamIds.length > 0) {
          params.push(myTeamIds);
          clauses.push(`(t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($${params.length}::text[]))`);
        }
      }

      const res = await tx.query<TaskRow>(
        `${ctePrefix}SELECT * FROM tasks t
         WHERE ${clauses.join(' AND ')}
         ORDER BY ${HOME_TASK_DUE_TEXT_SQL} COLLATE "C" ASC, t.id ASC
         LIMIT $4`,
        params,
      );
      for (const row of res.rows) {
        this.assertRowTenant(ctx, row.tenant_id, 'tasks.listHomeScopedTasks');
      }
      const linkedMap = await this.loadTaskLinkedRecordsInTx(
        tx,
        ctx,
        res.rows.map((r) => r.id),
      );
      return res.rows.map(
        (row) => mapRowToTask(row, linkedMap.get(row.id)) as unknown as T,
      );
    });
  }

  public async listHomeTaskWorkloadByPerson(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly todayIso: string;
    },
  ): Promise<HomeTaskWorkloadByPersonRow[]> {
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'task',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const res = await tx.query<{
        person_id: string;
        open_count: number;
        overdue_count: number;
      }>(
        `${ctePrefix}SELECT
          t.assigned_person_id AS person_id,
          COUNT(*)::int AS open_count,
          COUNT(*) FILTER (WHERE ${HOME_TASK_DUE_TEXT_SQL} COLLATE "C" < $4 COLLATE "C")::int AS overdue_count
         FROM tasks t
         WHERE t.tenant_id = $1
           AND t.assigned_person_id IS NOT NULL
           AND ${HOME_TASK_OPEN_SQL}
           AND ${buildCteTaskVisibleSql('t')}
         GROUP BY t.assigned_person_id
         ORDER BY t.assigned_person_id ASC`,
        [ctx.tenantId, viewerId, hasRestrictedMatterAccess, options.todayIso],
      );
      return res.rows.map((r) => ({
        personId: r.person_id,
        openCount: Number(r.open_count ?? 0),
        overdueCount: Number(r.overdue_count ?? 0),
      }));
    });
  }

  public async listHomeComplianceTasksByTeam(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly todayIso: string;
      readonly next7DaysIso: string;
      readonly complianceTaskTypeIds: readonly string[];
    },
  ): Promise<HomeComplianceTasksByTeamRow[]> {
    const typeIds = Array.from(new Set(options.complianceTaskTypeIds.filter(Boolean)));
    if (typeIds.length === 0) {
      return [];
    }
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'task',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const dueText = HOME_TASK_DUE_TEXT_SQL;
      const res = await tx.query<{
        team_id: string;
        overdue_count: number;
        due_this_week_count: number;
      }>(
        `${ctePrefix}SELECT
          t.assigned_team_id AS team_id,
          COUNT(*) FILTER (WHERE ${dueText} COLLATE "C" < $4 COLLATE "C")::int AS overdue_count,
          COUNT(*) FILTER (WHERE ${dueText} COLLATE "C" >= $4 COLLATE "C" AND ${dueText} COLLATE "C" <= $5 COLLATE "C")::int AS due_this_week_count
         FROM tasks t
         WHERE t.tenant_id = $1
           AND t.assigned_team_id IS NOT NULL
           AND ${HOME_TASK_OPEN_SQL}
           AND ${HOME_TASK_TYPE_ID_SQL} = ANY($6::text[])
           AND ${buildCteTaskVisibleSql('t')}
         GROUP BY t.assigned_team_id
         ORDER BY t.assigned_team_id ASC`,
        [
          ctx.tenantId,
          viewerId,
          hasRestrictedMatterAccess,
          options.todayIso,
          options.next7DaysIso,
          typeIds,
        ],
      );
      return res.rows.map((r) => ({
        teamId: r.team_id,
        overdueCount: Number(r.overdue_count ?? 0),
        dueThisWeekCount: Number(r.due_this_week_count ?? 0),
      }));
    });
  }

  public async listHomePendingSignOffsWithCount<T = TenantSignOffRecord>(
    ctx: TenantContext,
    viewerId: string,
    options?: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly limit?: number;
      readonly offset?: number;
      readonly countOnly?: boolean;
    },
  ): Promise<{ items: T[]; totalCount: number }> {
    const hasRestrictedMatterAccess = Boolean(options?.hasRestrictedMatterAccess);
    const countOnly = Boolean(options?.countOnly);
    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 50)));
    const offset = Math.max(0, Math.floor(options?.offset ?? 0));
    return this.withTenantReadTransaction(ctx, async (tx) => {
      const ctePrefix = buildVisibilityCtePrefix({
        scope: 'register',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });
      const whereSql = [
        'r.tenant_id = $1',
        "r.register_type_key = 'sign_off'",
        `${HOME_SIGN_OFF_EFFECTIVE_STATUS_SQL} = 'Pending'`,
        buildCteRegisterRecordVisibleSql('r'),
      ].join(' AND ');
      if (!countOnly && offset === 0) {
        const res = await tx.query<RegisterSignOffRow & { _total_count: number }>(
          `${ctePrefix}SELECT tenant_id, id, register_type_key, reference, title, status,
                  matter_id, owner_id, assigned_approver_id, decided_by_id, decided_at,
                  field_values_json, row_version, created_at,
                  COUNT(*) OVER()::int AS _total_count
           FROM public.register_records r
           WHERE ${whereSql}
           ORDER BY ${HOME_SIGN_OFF_REQUESTED_AT_SQL} COLLATE "C" ASC, r.id ASC
           LIMIT $4`,
          [ctx.tenantId, viewerId, hasRestrictedMatterAccess, limit],
        );
        if (res.rows.length === 0) {
          return { items: [], totalCount: 0 };
        }
        const totalCount = Number(res.rows[0]?._total_count ?? 0);
        const items = res.rows.map((row) => {
          this.assertRowTenant(ctx, row.tenant_id, 'sign_offs.listHomePendingSignOffsWithCount');
          return mapRowToSignOff(row) as unknown as T;
        });
        return { items, totalCount };
      }
      const countRes = await tx.query<{ cnt: number }>(
        `${ctePrefix}SELECT COUNT(*)::int AS cnt
         FROM public.register_records r
         WHERE ${whereSql}`,
        [ctx.tenantId, viewerId, hasRestrictedMatterAccess],
      );
      const totalCount = Number(countRes.rows[0]?.cnt ?? 0);
      if (countOnly || totalCount === 0) {
        return { items: [], totalCount };
      }
      const res = await tx.query<RegisterSignOffRow>(
        `${ctePrefix}SELECT tenant_id, id, register_type_key, reference, title, status,
                matter_id, owner_id, assigned_approver_id, decided_by_id, decided_at,
                field_values_json, row_version, created_at
         FROM public.register_records r
         WHERE ${whereSql}
         ORDER BY ${HOME_SIGN_OFF_REQUESTED_AT_SQL} COLLATE "C" ASC, r.id ASC
         LIMIT $4 OFFSET $5`,
        [ctx.tenantId, viewerId, hasRestrictedMatterAccess, limit, offset],
      );
      const items = res.rows.map((row) => {
        this.assertRowTenant(ctx, row.tenant_id, 'sign_offs.listHomePendingSignOffsWithCount');
        return mapRowToSignOff(row) as unknown as T;
      });
      return { items, totalCount };
    });
  }

  /**
   * Single-CTE bounded Home task loader (`S2-04b-1`).
   * Builds `_vis_hidden_tasks` ONCE inside the caller's read transaction, materialises
   * lightweight open visible tasks, computes exact summary counts, optional workload and
   * compliance groupings, and all requested bounded queue ID lists, then hydrates unique
   * winning tasks + linked records via primary-key lookups.
   */
  public async getHomeTasksBundle<T = TenantTaskRecord>(
    ctx: TenantContext,
    viewerId: string,
    options: {
      readonly hasRestrictedMatterAccess?: boolean;
      readonly activeRoleKey: string;
      readonly todayIso: string;
      readonly tomorrowIso: string;
      readonly next7DaysIso: string;
      readonly ownPersonIds: readonly string[];
      readonly effectiveWorkPersonId: string;
      readonly supportedFeeEarnerIds: readonly string[];
      readonly myTeamIds: readonly string[];
      readonly wantToDoList?: boolean;
      readonly wantMyTasksToday?: boolean;
      readonly wantLsQueue?: boolean;
      readonly wantWaiting?: boolean;
      readonly wantUnassignedTeam?: boolean;
      readonly wantWorkload?: boolean;
      readonly wantCompliance?: boolean;
      readonly complianceTaskTypeIds?: readonly string[];
      readonly toDoLimitPerBucket?: number;
      readonly compactQueueLimit?: number;
      readonly listQueueLimit?: number;
    },
  ): Promise<HomeTasksBundleResult<T>> {
    const hasRestrictedMatterAccess = Boolean(options.hasRestrictedMatterAccess);
    const ownPersonIds = Array.from(new Set(options.ownPersonIds.filter(Boolean)));
    const lsQueuePersonIds = Array.from(
      new Set([options.effectiveWorkPersonId, ...options.supportedFeeEarnerIds].filter(Boolean)),
    );
    const lsToDoPersonIds = Array.from(
      new Set([...ownPersonIds, ...options.supportedFeeEarnerIds].filter(Boolean)),
    );
    const myTeamIds = Array.from(new Set(options.myTeamIds.filter(Boolean)));
    const hasNoTeams = myTeamIds.length === 0;
    const complianceTypeIds = Array.from(
      new Set((options.complianceTaskTypeIds ?? []).filter(Boolean)),
    );
    const wantToDo = Boolean(options.wantToDoList);
    const wantMyTasksToday = Boolean(options.wantMyTasksToday);
    const wantLsQueue = Boolean(options.wantLsQueue);
    const wantWaiting = Boolean(options.wantWaiting);
    const wantUnassignedTeam = Boolean(options.wantUnassignedTeam);
    const wantWorkload = Boolean(options.wantWorkload);
    const wantCompliance = Boolean(options.wantCompliance) && complianceTypeIds.length > 0;
    const toDoLimit = Math.max(1, Math.min(200, Math.floor(options.toDoLimitPerBucket ?? 50)));
    const compactLimit = Math.max(1, Math.min(200, Math.floor(options.compactQueueLimit ?? 6)));
    const listLimit = Math.max(1, Math.min(200, Math.floor(options.listQueueLimit ?? 25)));
    const isLsRole = options.activeRoleKey === 'legal_secretary';

    return this.withTenantReadTransaction(ctx, async (tx) => {
      const cteDefs = buildVisibilityCteDefinitions({
        scope: 'task',
        tenantParamIndex: 1,
        viewerParamIndex: 2,
        hasRestrictedAccessExpr: 3,
      });

      const isOwn = '(t.assigned_person_id = ANY($7::text[]))';
      const isTeam = hasNoTeams
        ? 'TRUE'
        : '(t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($8::text[]))';
      const isLsQueue =
        '(t.assigned_person_id = ANY($9::text[]) OR (t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($8::text[])))';
      const isLsToDo =
        '(t.assigned_person_id = ANY($10::text[]) OR (t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($8::text[])))';
      const isWaiting = `(t._status = 'Waiting' AND t._is_own)`;
      const isUnassignedTeam = hasNoTeams
        ? '(t.assigned_person_id IS NULL)'
        : '(t.assigned_person_id IS NULL AND t.assigned_team_id IS NOT NULL AND t.assigned_team_id = ANY($8::text[]))';
      const isOverdue = `(t._due10 COLLATE "C" < $4 COLLATE "C")`;
      const isToday = `(t._due10 COLLATE "C" = $4 COLLATE "C")`;
      const isTomorrow = `(t._due10 COLLATE "C" = $5 COLLATE "C")`;

      const toDoScopePred = isLsRole
        ? 't._is_ls_todo'
        : hasNoTeams
          ? 'CASE WHEN s."ownOpenCount" > 0 THEN t._is_own ELSE TRUE END'
          : 'CASE WHEN s."ownOpenCount" > 0 THEN t._is_own ELSE t._is_team END';

      const toDoSelectExpr = wantToDo
        ? `ARRAY(
             SELECT id FROM (
               SELECT t.id,
                 ROW_NUMBER() OVER (
                   PARTITION BY CASE
                     WHEN t._due10 COLLATE "C" < $4 COLLATE "C" THEN 'overdue'
                     WHEN t._due10 COLLATE "C" = $4 COLLATE "C" THEN 'today'
                     ELSE 'tomorrow'
                   END
                   ORDER BY t._due10 COLLATE "C" ASC,
                            t._is_high DESC,
                            t._title COLLATE "C" ASC,
                            t.id ASC
                 ) AS _rn
               FROM _open_tasks t
               WHERE t._due10 COLLATE "C" <= $5 COLLATE "C"
                 AND ${toDoScopePred}
             ) _td
             WHERE _td._rn <= $11
             ORDER BY _td.id ASC
           )`
        : `ARRAY[]::text[]`;

      const myOpenSelectExpr = wantMyTasksToday
        ? `ARRAY(SELECT t.id FROM _open_tasks t WHERE t._is_own ORDER BY t._due_text COLLATE "C" ASC, t.id ASC LIMIT $12)`
        : `ARRAY[]::text[]`;
      const lsQueueSelectExpr = wantLsQueue
        ? `ARRAY(SELECT t.id FROM _open_tasks t WHERE t._is_ls_queue ORDER BY t._due_text COLLATE "C" ASC, t.id ASC LIMIT $12)`
        : `ARRAY[]::text[]`;
      const waitingSelectExpr = wantWaiting
        ? `ARRAY(SELECT t.id FROM _open_tasks t WHERE ${isWaiting} ORDER BY t._due_text COLLATE "C" ASC, t.id ASC LIMIT $13)`
        : `ARRAY[]::text[]`;
      const unassignedTeamSelectExpr = wantUnassignedTeam
        ? `ARRAY(SELECT t.id FROM _open_tasks t WHERE t._is_unassigned_team ORDER BY t._due_text COLLATE "C" ASC, t.id ASC LIMIT $13)`
        : `ARRAY[]::text[]`;
      const workloadSelectExpr = wantWorkload
        ? `COALESCE((
             SELECT jsonb_agg(jsonb_build_object('personId', w.person_id, 'openCount', w.open_count, 'overdueCount', w.overdue_count) ORDER BY w.person_id ASC)
             FROM (
               SELECT
                 t.assigned_person_id AS person_id,
                 COUNT(*)::int AS open_count,
                 COUNT(*) FILTER (WHERE t._due_text COLLATE "C" < $4 COLLATE "C")::int AS overdue_count
               FROM _open_tasks t
               WHERE t.assigned_person_id IS NOT NULL
               GROUP BY t.assigned_person_id
             ) w
           ), '[]'::jsonb)`
        : `'[]'::jsonb`;
      const complianceSelectExpr = wantCompliance
        ? `COALESCE((
             SELECT jsonb_agg(jsonb_build_object('teamId', c.team_id, 'overdueCount', c.overdue_count, 'dueThisWeekCount', c.due_this_week_count) ORDER BY c.team_id ASC)
             FROM (
               SELECT
                 t.assigned_team_id AS team_id,
                 COUNT(*) FILTER (WHERE t._due_text COLLATE "C" < $4 COLLATE "C")::int AS overdue_count,
                 COUNT(*) FILTER (WHERE t._due_text COLLATE "C" >= $4 COLLATE "C" AND t._due_text COLLATE "C" <= $6 COLLATE "C")::int AS due_this_week_count
               FROM _open_tasks t
               WHERE t.assigned_team_id IS NOT NULL
                 AND t._type_id = ANY($14::text[])
               GROUP BY t.assigned_team_id
             ) c
           ), '[]'::jsonb)`
        : `'[]'::jsonb`;

      const res = await tx.query<{
        summary_json: Record<string, number>;
        workload_json: HomeTaskWorkloadByPersonRow[];
        compliance_json: HomeComplianceTasksByTeamRow[];
        to_do_ids: string[];
        my_open_ids: string[];
        ls_queue_ids: string[];
        waiting_ids: string[];
        unassigned_team_ids: string[];
      }>(
        `WITH ${cteDefs},
         _open_tasks AS MATERIALIZED (
           SELECT
             t.id,
             t.assigned_person_id,
             t.assigned_team_id,
             ${HOME_TASK_STATUS_SQL} AS _status,
             ${HOME_TASK_DUE_TEXT_SQL} AS _due_text,
             ${HOME_TASK_DUE_DATE10_SQL} AS _due10,
             ${wantToDo ? HOME_TASK_IS_HIGH_OR_URGENT_SQL : 'FALSE'} AS _is_high,
             ${wantToDo ? HOME_TASK_TITLE_SQL : "''::text"} AS _title,
             ${wantCompliance ? HOME_TASK_TYPE_ID_SQL : "''::text"} AS _type_id,
             ${isOwn} AS _is_own,
             ${isTeam} AS _is_team,
             ${isLsQueue} AS _is_ls_queue,
             ${isLsToDo} AS _is_ls_todo,
             ${isUnassignedTeam} AS _is_unassigned_team
           FROM tasks t
           WHERE t.tenant_id = $1
             AND ${HOME_TASK_OPEN_SQL}
             AND ${buildCteTaskVisibleSql('t')}
         ),
         _summary AS (
           SELECT
             COUNT(*) FILTER (WHERE t._is_own)::int AS "ownOpenCount",
             COUNT(*) FILTER (WHERE t._is_own AND ${isOverdue})::int AS "ownOverdueCount",
             COUNT(*) FILTER (WHERE t._is_own AND ${isToday})::int AS "ownDueTodayCount",
             COUNT(*) FILTER (WHERE t._is_own AND ${isOverdue})::int AS "ownToDoOverdueCount",
             COUNT(*) FILTER (WHERE t._is_own AND ${isToday})::int AS "ownToDoTodayCount",
             COUNT(*) FILTER (WHERE t._is_own AND ${isTomorrow})::int AS "ownToDoTomorrowCount",
             COUNT(*) FILTER (WHERE t._is_team)::int AS "teamOpenCount",
             COUNT(*) FILTER (WHERE t._is_team AND ${isOverdue})::int AS "teamOverdueCount",
             COUNT(*) FILTER (WHERE t._is_team AND ${isToday})::int AS "teamDueTodayCount",
             COUNT(*) FILTER (WHERE t._is_team AND ${isOverdue})::int AS "teamToDoOverdueCount",
             COUNT(*) FILTER (WHERE t._is_team AND ${isToday})::int AS "teamToDoTodayCount",
             COUNT(*) FILTER (WHERE t._is_team AND ${isTomorrow})::int AS "teamToDoTomorrowCount",
             COUNT(*)::int AS "allOpenCount",
             COUNT(*) FILTER (WHERE ${isOverdue})::int AS "allOverdueCount",
             COUNT(*) FILTER (WHERE ${isToday})::int AS "allDueTodayCount",
             COUNT(*) FILTER (WHERE ${isOverdue})::int AS "allToDoOverdueCount",
             COUNT(*) FILTER (WHERE ${isToday})::int AS "allToDoTodayCount",
             COUNT(*) FILTER (WHERE ${isTomorrow})::int AS "allToDoTomorrowCount",
             COUNT(*) FILTER (WHERE t._is_ls_queue)::int AS "lsQueueTotalCount",
             COUNT(*) FILTER (WHERE t._is_ls_queue AND ${isOverdue})::int AS "lsQueueOverdueCount",
             COUNT(*) FILTER (WHERE t._is_ls_todo AND ${isOverdue})::int AS "lsToDoOverdueCount",
             COUNT(*) FILTER (WHERE t._is_ls_todo AND ${isToday})::int AS "lsToDoTodayCount",
             COUNT(*) FILTER (WHERE t._is_ls_todo AND ${isTomorrow})::int AS "lsToDoTomorrowCount",
             COUNT(*) FILTER (WHERE ${isWaiting})::int AS "waitingOnClientCount",
             COUNT(*) FILTER (WHERE t._is_unassigned_team)::int AS "unassignedTeamTasksCount"
           FROM _open_tasks t
         )
         SELECT
           to_jsonb(s.*) AS summary_json,
           ${workloadSelectExpr} AS workload_json,
           ${complianceSelectExpr} AS compliance_json,
           ${toDoSelectExpr} AS to_do_ids,
           ${myOpenSelectExpr} AS my_open_ids,
           ${lsQueueSelectExpr} AS ls_queue_ids,
           ${waitingSelectExpr} AS waiting_ids,
           ${unassignedTeamSelectExpr} AS unassigned_team_ids
         FROM _summary s
         CROSS JOIN (
           SELECT $4::text AS _today, $5::text AS _tomorrow, $6::text AS _next7,
                  $7::text[] AS _own, $8::text[] AS _teams, $9::text[] AS _lsq,
                  $10::text[] AS _lstd, $11::int AS _td_lim, $12::int AS _c_lim,
                  $13::int AS _l_lim, $14::text[] AS _comp
         ) _p`,
        [
          ctx.tenantId,
          viewerId,
          hasRestrictedMatterAccess,
          options.todayIso,
          options.tomorrowIso,
          options.next7DaysIso,
          ownPersonIds,
          myTeamIds,
          lsQueuePersonIds,
          lsToDoPersonIds,
          toDoLimit,
          compactLimit,
          listLimit,
          complianceTypeIds,
        ],
      );

      const row = res.rows[0];
      const r = row?.summary_json ?? {};
      const summary: HomeTaskSummaryCounts = {
        ownOpenCount: Number(r.ownOpenCount ?? 0),
        ownOverdueCount: Number(r.ownOverdueCount ?? 0),
        ownDueTodayCount: Number(r.ownDueTodayCount ?? 0),
        ownToDoOverdueCount: Number(r.ownToDoOverdueCount ?? 0),
        ownToDoTodayCount: Number(r.ownToDoTodayCount ?? 0),
        ownToDoTomorrowCount: Number(r.ownToDoTomorrowCount ?? 0),
        teamOpenCount: Number(r.teamOpenCount ?? 0),
        teamOverdueCount: Number(r.teamOverdueCount ?? 0),
        teamDueTodayCount: Number(r.teamDueTodayCount ?? 0),
        teamToDoOverdueCount: Number(r.teamToDoOverdueCount ?? 0),
        teamToDoTodayCount: Number(r.teamToDoTodayCount ?? 0),
        teamToDoTomorrowCount: Number(r.teamToDoTomorrowCount ?? 0),
        allOpenCount: Number(r.allOpenCount ?? 0),
        allOverdueCount: Number(r.allOverdueCount ?? 0),
        allDueTodayCount: Number(r.allDueTodayCount ?? 0),
        allToDoOverdueCount: Number(r.allToDoOverdueCount ?? 0),
        allToDoTodayCount: Number(r.allToDoTodayCount ?? 0),
        allToDoTomorrowCount: Number(r.allToDoTomorrowCount ?? 0),
        lsQueueTotalCount: Number(r.lsQueueTotalCount ?? 0),
        lsQueueOverdueCount: Number(r.lsQueueOverdueCount ?? 0),
        lsToDoOverdueCount: Number(r.lsToDoOverdueCount ?? 0),
        lsToDoTodayCount: Number(r.lsToDoTodayCount ?? 0),
        lsToDoTomorrowCount: Number(r.lsToDoTomorrowCount ?? 0),
        waitingOnClientCount: Number(r.waitingOnClientCount ?? 0),
        unassignedTeamTasksCount: Number(r.unassignedTeamTasksCount ?? 0),
      };

      const toDoIds = Array.isArray(row?.to_do_ids) ? row.to_do_ids : [];
      const myOpenIds = Array.isArray(row?.my_open_ids) ? row.my_open_ids : [];
      const lsQueueIds = Array.isArray(row?.ls_queue_ids) ? row.ls_queue_ids : [];
      const waitingIds = Array.isArray(row?.waiting_ids) ? row.waiting_ids : [];
      const unassignedTeamIds = Array.isArray(row?.unassigned_team_ids) ? row.unassigned_team_ids : [];

      const uniqueIds = Array.from(
        new Set([
          ...toDoIds,
          ...myOpenIds,
          ...lsQueueIds,
          ...waitingIds,
          ...unassignedTeamIds,
        ]),
      );

      const byId = new Map<string, TenantTaskRecord>();
      if (uniqueIds.length > 0) {
        const hydRes = await tx.query<TaskRow>(
          `SELECT * FROM tasks WHERE tenant_id = $1 AND id = ANY($2::text[])`,
          [ctx.tenantId, uniqueIds],
        );
        for (const tRow of hydRes.rows) {
          this.assertRowTenant(ctx, tRow.tenant_id, 'tasks.getHomeTasksBundle');
        }
        const linkedMap = await this.loadTaskLinkedRecordsInTx(
          tx,
          ctx,
          hydRes.rows.map((tRow) => tRow.id),
        );
        for (const tRow of hydRes.rows) {
          byId.set(tRow.id, mapRowToTask(tRow, linkedMap.get(tRow.id)));
        }
      }

      const pick = (ids: readonly string[]): T[] =>
        ids
          .map((id) => byId.get(id))
          .filter((item): item is TenantTaskRecord => Boolean(item)) as unknown as T[];

      const candidateScope: 'own' | 'team' | 'all' =
        summary.ownOpenCount > 0 ? 'own' : myTeamIds.length > 0 ? 'team' : 'all';
      const toDoScope: 'own' | 'team' | 'all' | 'legal_secretary' = isLsRole
        ? 'legal_secretary'
        : candidateScope;

      const workloadRows: HomeTaskWorkloadByPersonRow[] = Array.isArray(row?.workload_json)
        ? row.workload_json.map((w) => ({
            personId: String(w.personId ?? ''),
            openCount: Number(w.openCount ?? 0),
            overdueCount: Number(w.overdueCount ?? 0),
          }))
        : [];
      const complianceRows: HomeComplianceTasksByTeamRow[] = Array.isArray(row?.compliance_json)
        ? row.compliance_json.map((c) => ({
            teamId: String(c.teamId ?? ''),
            overdueCount: Number(c.overdueCount ?? 0),
            dueThisWeekCount: Number(c.dueThisWeekCount ?? 0),
          }))
        : [];

      return {
        summary,
        toDoScope,
        toDoItems: pick(toDoIds),
        myTasksTodayItems: pick(myOpenIds),
        lsQueueItems: pick(lsQueueIds),
        waitingOnClientItems: pick(waitingIds),
        unassignedTeamItems: pick(unassignedTeamIds),
        workloadRows,
        complianceRows,
      };
    });
  }

  public async clearTenantData(ctx: TenantContext): Promise<void> {
    await this.withTenantTransaction(ctx, async (tx) => {
      await tx.query(`DELETE FROM recently_viewed WHERE tenant_id = $1`, [
        ctx.tenantId,
      ]);
      await tx.query(
        `DELETE FROM public.task_reminder_states WHERE tenant_id = $1`,
        [ctx.tenantId],
      );
      await tx.query(
        `DELETE FROM public.tenant_reminder_rollout WHERE tenant_id = $1`,
        [ctx.tenantId],
      );
      await tx.query(
        `DELETE FROM public.register_records WHERE tenant_id = $1 AND register_type_key = 'sign_off'`,
        [ctx.tenantId],
      );
      await tx.query(`DELETE FROM sign_offs WHERE tenant_id = $1`, [
        ctx.tenantId,
      ]);
      await tx.query(`DELETE FROM notifications WHERE tenant_id = $1`, [
        ctx.tenantId,
      ]);
      await tx.query(`DELETE FROM task_linked_records WHERE tenant_id = $1`, [
        ctx.tenantId,
      ]);
      await tx.query(`DELETE FROM tasks WHERE tenant_id = $1`, [ctx.tenantId]);
      await tx.query(
        `DELETE FROM tenant_record_sequences
         WHERE tenant_id = $1 AND counter_key IN ('TSK', 'NTF', 'SO')`,
        [ctx.tenantId],
      );    });
  }
}
