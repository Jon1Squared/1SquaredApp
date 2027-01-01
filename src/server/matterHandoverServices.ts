import 'server-only';

/**
 * Interactive matter handover and opened-matter ownership controls (`src/server/matterHandoverServices.ts`).
 *
 * Extracted S2-06a module (ADR 0046): obeys the one-way dependency rule (never imports
 * `./services` or `@/server/services`) and uses zero `includeRestricted: true` bypasses.
 *
 * Lock order on accept (`R1111`):
 *   1. `public.matters` (`FOR UPDATE`)
 *   2. `public.matter_handovers` (`FOR UPDATE`)
 *   3. Linked candidate records in ascending `id` order (`tasks`, `quotes`, `key_dates`, `register_records`)
 */

import {
  actorCanViewRegisterType,
  emitTenantTelemetryEvent,
  hasActiveTenantTransaction,
  hasActorAlreadyApprovedInActiveCycle,
  resolveEffectiveRegisterTypes,
  type FirmAuditEntryInput,
  type LockedMatterHandoverRow,
  type MatterHandoverItemOutcome,
  type MatterHandoverItemRecord,
  type MatterHandoverItemRecordType,
  type MatterHandoverRecord,
  type MatterHandoverRoleKey,
  type PermissionKey,
  type RbacConfiguration,
  type RegisterTransition,
  type RegisterTypeDefinition,
  type RegistersConfiguration,
  type TenantConfiguration,
  type TenantContext,
  type TenantSqlClient,
  type ViewerBarrierContext,
} from '@platform/core';
import {
  filterEmployeesForMatterDepartment,
  isLeaverPerson,
  isRegisterRecordTransferableByLeaver,
} from '@/domain/employment';
import {
  isClosedArchivedOrAbortedMatterStatus,
  isProspectiveMatterStatus,
} from '@/domain/workTypeConfig';
import type { ChoiceValue, Matter, NotificationItem, Person, Task, Team } from '@/domain/types';
import {
  getActiveTenantConfiguration,
  getAuditRepository,
  getHrAndRbacRepository,
  getInformationBarrierRepository,
  getMatterHandoverRepository,
  getMatterRepository,
  getOutboxRepository,
  getRegisterRepository,
  getTaskWorkflowRepository,
} from '@/platform/tenantRuntime';
import {
  computeReviewTaskAssigneesOnReviewerDeparture,
  extractExcludedPersonIdsFromProfile,
  isAssigneeOnlyReviewTaskTrigger,
} from './reviewTaskAccess';
import { buildBarrierLookupForMatter } from './handoverBarrierCancellation';
import { syncMatterLifecycleOnSaveSync } from './documentStoreServices';
import {
  hydrateViewerBarrierContext,
  hydrateViewerBarrierContextInTx,
} from './informationBarrierServices';
import { syncKeyDateCalendarsForMatterIds } from './keyDateCalendarSyncService';
import {
  drainNotificationOutboxesBestEffort,
  enqueueNotificationInTx,
} from './notificationDeliveryServices';
import {
  canPersonAccessBarrierTarget,
  canPersonAccessMatter,
  hasPersonPermission,
  resolvePersonPermissionSet,
} from './rbacRuntime';
import {
  loadEffectiveTenantRbacConfig,
  loadStaffPeople,
} from './serviceSupport';
import { resolveCurrentRequestCorrelationId } from './telemetry';

export const HANDOVER_RECIPIENT_INELIGIBLE_CODE =
  'HANDOVER_RECIPIENT_INELIGIBLE' as const;

export const HANDOVER_RECIPIENT_INELIGIBLE_MESSAGE =
  'This person cannot take over this matter. Choose another colleague or contact Risk & Compliance.';

export const MATTER_OWNERSHIP_HANDOVER_REQUIRED_CODE =
  'MATTER_OWNERSHIP_HANDOVER_REQUIRED' as const;

export const HANDOVER_ACCEPT_TASK_PROTECTED_MESSAGE =
  'This handover acceptance task can only be updated from the matter handover.';

export const HANDOVER_CONFIRM_TASK_PROTECTED_MESSAGE =
  'This handover confirmation task can only be confirmed from the handover confirmation screen.';

export const HIDDEN_ITEMS_PREVIEW_NOTICE =
  "Open items you can't view may also move" as const;

export const HANDOVER_CANCELLED_GENERIC_NOTICE =
  'This handover proposal is no longer valid and has been cancelled.' as const;

export const HANDOVER_ROLE_FIELD_MAP: Readonly<
  Record<
    MatterHandoverRoleKey,
    {
      readonly fieldKey: 'leadFeeEarnerId' | 'responsiblePartnerId' | 'supervisingPartnerId';
      readonly label: string;
      readonly includeSupervisingPartners: boolean;
    }
  >
> = {
  leadFeeEarner: {
    fieldKey: 'leadFeeEarnerId',
    label: 'Fee earner',
    includeSupervisingPartners: false,
  },
  responsiblePartner: {
    fieldKey: 'responsiblePartnerId',
    label: 'Responsible partner',
    includeSupervisingPartners: true,
  },
  supervisingPartner: {
    fieldKey: 'supervisingPartnerId',
    label: 'Supervising partner',
    includeSupervisingPartners: true,
  },
};

export interface HandoverPreviewCounts {
  readonly tasks: number;
  readonly quotes: number;
  readonly keyDates: number;
  readonly registerRecords: number;
  readonly undertakings: number;
  readonly flaggedManualRegisters: number;
}

export interface HandoverPreviewResult {
  readonly ok: true;
  readonly matterId: string;
  readonly fromPersonId: string;
  readonly roles: readonly MatterHandoverRoleKey[];
  readonly visibleCounts: HandoverPreviewCounts;
  readonly hiddenItemsNotice: typeof HIDDEN_ITEMS_PREVIEW_NOTICE;
}

export interface HandoverFailureResult {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
}

export interface HandoverExternalSyncWarning {
  readonly kind: 'sharepoint' | 'calendar';
  readonly code: string;
}

export interface HandoverParticipantItemInput {
  readonly recordType: MatterHandoverItemRecordType;
  readonly recordId: string;
  readonly fieldKey: string;
  readonly outcome: MatterHandoverItemOutcome;
  readonly newOwnerId?: string;
}

export interface HandoverParticipantContext {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly matter: LockedMatterHandoverRow;
  readonly fromPersonId: string;
  readonly toPersonId: string;
  readonly recipient: Person;
  readonly recipientPerms: ReadonlySet<PermissionKey>;
  readonly actorId: string;
  readonly nowIso: string;
  readonly registerTypeMap: ReadonlyMap<string, RegisterTypeDefinition>;
  readonly allPeople: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
}

export interface HandoverPersonParticipantContext {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly fromPersonId: string;
  readonly toPersonId: string;
  readonly undertakingsToPersonId: string;
  readonly recipientPerms: ReadonlySet<PermissionKey>;
  readonly actorId: string;
  readonly nowIso: string;
  readonly heldBackMatterIds: ReadonlySet<string>;
  readonly undertakingsHeldBackMatterIds: ReadonlySet<string>;
  readonly heldBackEnquiryIdToMatterIds?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly heldBackQuoteIdToMatterIds?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly heldBackKeyDateIdToMatterIds?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly undertakingsHeldBackEnquiryIdToMatterIds?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly registerTypeMap: ReadonlyMap<string, RegisterTypeDefinition>;
  readonly allPeople?: readonly Person[];
  readonly teams?: readonly Team[];
  readonly rbacConfig?: RbacConfiguration;
  readonly tenantConfig?: TenantConfiguration;
}

export interface HandoverPersonParticipantResult {
  readonly items: readonly HandoverParticipantItemInput[];
  readonly movedRecords: ReadonlyArray<{
    readonly recordId: string;
    readonly matterIds: readonly string[];
    readonly linkedRecords?: Task['linkedRecords'];
    readonly personId?: string | null;
    readonly organisationId?: string | null;
    readonly enquiryId?: string | null;
    readonly fieldKey: string;
    readonly outcome: MatterHandoverItemOutcome;
    readonly newOwnerId?: string;
  }>;
  readonly cancelledConfirmTaskIds?: readonly string[];
  readonly flaggedManualRegisterCount?: number;
  readonly heldBackMatterIdsHit?: readonly string[];
}

export interface HandoverRecordParticipant {
  readonly recordType: 'task' | 'quote' | 'key_date' | 'register_record';
  readonly barrierCheckKey: 'matter' | 'quote' | 'key_date' | 'register_record';
  readonly previewInTx: (params: {
    readonly tx: TenantSqlClient;
    readonly ctx: TenantContext;
    readonly matterId: string;
    readonly fromPersonId: string;
    readonly viewer?: Person | null;
    readonly viewerPerms: ReadonlySet<PermissionKey>;
    readonly viewerBarrierCtx: ViewerBarrierContext;
    readonly registerTypeMap: ReadonlyMap<string, RegisterTypeDefinition>;
    readonly allPeople?: readonly Person[];
    readonly teams?: readonly Team[];
    readonly rbacConfig?: RbacConfiguration;
  }) => Promise<{
    readonly visibleCount: number;
    readonly visibleUndertakings?: number;
    readonly hasOpenUndertakingsForFromPerson?: boolean;
  }>;
  readonly transferInTx: (
    params: HandoverParticipantContext,
  ) => Promise<{
    readonly items: readonly HandoverParticipantItemInput[];
    readonly movedIds: readonly string[];
  }>;
  /**
   * Bulk person-scoped transfer for leaver handovers (`S2-06b`, `R1133`).
   * Moves every qualifying record owned by `fromPersonId` in sets (including records
   * with `matter_id IS NULL` or open records on closed matters), skipping `heldBackMatterIds`.
   */
  readonly transferForPersonInTx: (
    params: HandoverPersonParticipantContext,
  ) => Promise<HandoverPersonParticipantResult>;
}

export function normalizeOptionalPersonId(
  value: string | null | undefined,
): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Resolves the three ownership role IDs for `saveMatterRecord` (`R1109`).
 *
 * - On an existing matter: omitted (`undefined`) means "no change" (NEVER falls back to `byId`).
 *   Explicit `null` or `''` normalizes to `null`.
 * - On create (`!existing`): omitted (`undefined`) falls back to `byId`.
 */
export function resolveMatterRoleFieldsForSave(params: {
  readonly input: {
    readonly responsiblePartnerId?: string | null;
    readonly supervisingPartnerId?: string | null;
    readonly leadFeeEarnerId?: string | null;
  };
  readonly existing: Pick<
    Matter,
    'responsiblePartnerId' | 'supervisingPartnerId' | 'leadFeeEarnerId'
  > | null;
  readonly byId: string;
}): {
  readonly responsiblePartnerId: string | null;
  readonly supervisingPartnerId: string | null;
  readonly leadFeeEarnerId: string | null;
} {
  const { input, existing, byId } = params;
  if (existing) {
    return {
      responsiblePartnerId:
        input.responsiblePartnerId !== undefined
          ? normalizeOptionalPersonId(input.responsiblePartnerId)
          : normalizeOptionalPersonId(existing.responsiblePartnerId),
      supervisingPartnerId:
        input.supervisingPartnerId !== undefined
          ? normalizeOptionalPersonId(input.supervisingPartnerId)
          : normalizeOptionalPersonId(existing.supervisingPartnerId),
      leadFeeEarnerId:
        input.leadFeeEarnerId !== undefined
          ? normalizeOptionalPersonId(input.leadFeeEarnerId)
          : normalizeOptionalPersonId(existing.leadFeeEarnerId),
    };
  }
  return {
    responsiblePartnerId:
      input.responsiblePartnerId !== undefined
        ? normalizeOptionalPersonId(input.responsiblePartnerId)
        : byId,
    supervisingPartnerId:
      input.supervisingPartnerId !== undefined
        ? normalizeOptionalPersonId(input.supervisingPartnerId)
        : byId,
    leadFeeEarnerId:
      input.leadFeeEarnerId !== undefined
        ? normalizeOptionalPersonId(input.leadFeeEarnerId)
        : byId,
  };
}

export function isActiveEmployeeForHandover(
  person: Person | null | undefined,
): person is Person {
  return Boolean(
    person &&
      person.isEmployee &&
      !person.mergedIntoId &&
      person.recordStatusId !== 'record_status.archived' &&
      !isLeaverPerson(person),
  );
}

export function isPersonPartyOrClientOnMatter(
  matter: Pick<Matter, 'clientId' | 'additionalClientIds'> & {
    readonly parties?: Matter['parties'];
  },
  personId: string,
  matterPartyIds?: ReadonlySet<string>,
): boolean {
  if (!personId) return false;
  if (matter.clientId === personId) return true;
  if ((matter.additionalClientIds ?? []).includes(personId)) return true;
  if (matterPartyIds?.has(personId)) return true;
  for (const party of matter.parties ?? []) {
    if (party.linkedRecordId === personId) return true;
    const pRec = party as unknown as {
      entityId?: string | null;
      actingSolicitorPersonId?: string | null;
    };
    if (pRec.entityId === personId) return true;
    if (pRec.actingSolicitorPersonId === personId) return true;
  }
  return false;
}

export async function loadMatterPartyPersonIdsInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  matterId: string,
): Promise<Set<string>> {
  const out = new Set<string>();
  const res = await tx.query<{
    tenant_id: string;
    entity_type: string | null;
    entity_id: string | null;
    acting_solicitor_person_id: string | null;
  }>(
    `SELECT tenant_id, entity_type, entity_id, acting_solicitor_person_id
       FROM public.matter_parties
      WHERE tenant_id = $1 AND matter_id = $2`,
    [ctx.tenantId, matterId],
  );
  for (const row of res.rows) {
    if (row.tenant_id !== ctx.tenantId) {
      const err = new Error(
        'TENANCY_FORGERY_DETECTED: Cross-tenant matter_parties row encountered.',
      ) as Error & { code: string };
      err.code = 'TENANCY_FORGERY_DETECTED';
      throw err;
    }
    if (row.entity_type === 'person' && row.entity_id) {
      out.add(row.entity_id);
    }
    if (row.acting_solicitor_person_id) {
      out.add(row.acting_solicitor_person_id);
    }
  }
  return out;
}

function getMatterRoleOwner(
  matter: Pick<
    Matter,
    'responsiblePartnerId' | 'supervisingPartnerId' | 'leadFeeEarnerId'
  >,
  roleKey: MatterHandoverRoleKey,
): string | null {
  if (roleKey === 'responsiblePartner') return normalizeOptionalPersonId(matter.responsiblePartnerId);
  if (roleKey === 'supervisingPartner') return normalizeOptionalPersonId(matter.supervisingPartnerId);
  return normalizeOptionalPersonId(matter.leadFeeEarnerId);
}

function toMatterAccessShape(locked: LockedMatterHandoverRow): Pick<
  Matter,
  | 'id'
  | 'clientId'
  | 'additionalClientIds'
  | 'practiceAreaId'
  | 'isStaffMatter'
  | 'hasEthicalWall'
  | 'restrictedAccessUserIds'
  | 'responsiblePartnerId'
  | 'supervisingPartnerId'
  | 'leadFeeEarnerId'
  | 'teamMemberIds'
> & { readonly clientType: 'person' | 'organisation' } {
  const rawTeam = locked.openingRecordJson.teamMemberIds;
  const teamMemberIds = Array.isArray(rawTeam)
    ? rawTeam.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];
  return {
    id: locked.id,
    clientType: locked.clientType === 'person' ? 'person' : 'organisation',
    clientId: locked.clientId,
    additionalClientIds: [...locked.additionalClientIds],
    practiceAreaId: locked.practiceAreaId,
    isStaffMatter: locked.isStaffMatter,
    hasEthicalWall: locked.hasEthicalWall,
    restrictedAccessUserIds: [...locked.restrictedAccessUserIds],
    responsiblePartnerId: locked.responsiblePartnerId,
    supervisingPartnerId: locked.supervisingPartnerId,
    leadFeeEarnerId: locked.leadFeeEarnerId,
    teamMemberIds,
  };
}

export function isRegisterStatusTerminal(
  registerType: RegisterTypeDefinition | undefined,
  status: string,
): boolean {
  if (!registerType) return true;
  const state = registerType.states.find((s) => s.key === status);
  return Boolean(state?.isTerminal);
}

export function canPersonReceiveRegisterOwnership(
  recipientPerms: ReadonlySet<PermissionKey>,
  registerType: RegisterTypeDefinition,
): boolean {
  if (!actorCanViewRegisterType(recipientPerms, registerType)) return false;
  const editPerm = registerType.editPermission as PermissionKey | undefined;
  if (editPerm && !recipientPerms.has(editPerm)) return false;
  return true;
}

export function canPersonBeAssignedRegisterApprover(params: {
  readonly registerType: RegisterTypeDefinition;
  readonly recordStatus: string;
  readonly recordOwnerId: string | null;
  readonly recipientId: string;
  readonly recipientPerms: ReadonlySet<PermissionKey>;
  readonly priorTransitions?: readonly RegisterTransition[];
}): boolean {
  const {
    registerType,
    recordStatus,
    recordOwnerId,
    recipientId,
    recipientPerms,
    priorTransitions = [],
  } = params;
  if (!actorCanViewRegisterType(recipientPerms, registerType)) return false;
  if (registerType.approvalRules?.forbidSelfApproval && recordOwnerId === recipientId) {
    return false;
  }
  const approveTransitions = registerType.transitions.filter(
    (t) => t.fromStatuses.includes(recordStatus) && t.requiredPermission,
  );
  if (approveTransitions.length === 0) {
    return recipientPerms.has('register:approve');
  }
  return approveTransitions.some((t) => {
    const perm = t.requiredPermission as PermissionKey;
    const hasPerm =
      recipientPerms.has(perm) ||
      (registerType.key === 'sign_off' &&
        perm === 'register:approve' &&
        recipientPerms.has('signoff:approve'));
    if (!hasPerm) return false;
    // R1121: Share mustDifferFromPreviousApprover check via @platform/core.
    if (
      t.mustDifferFromPreviousApprover &&
      hasActorAlreadyApprovedInActiveCycle({
        registerType,
        transition: t,
        priorTransitions,
        actorId: recipientId,
      })
    ) {
      return false;
    }
    return true;
  });
}

export async function loadMatterChoiceAndRegisterContextInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  tenantCfg: TenantConfiguration,
): Promise<{
  readonly values: ChoiceValue[];
  readonly practiceAreas: ChoiceValue[];
  readonly registerTypeMap: Map<string, RegisterTypeDefinition>;
  readonly defaultTaskTypeId: string;
  readonly defaultTaskPriorityId: string;
}> {
  const valRes = await tx.query<{
    tenant_id: string;
    id: string;
    list_key: string;
    label: string;
    active: boolean;
    sort_order: number;
    parent_id: string | null;
    metadata_json: Record<string, unknown> | null;
  }>(
    `SELECT tenant_id, id, list_key, label, active, sort_order, parent_id, metadata_json
       FROM public.choice_values
      WHERE tenant_id = $1
        AND list_key IN ('matter_status', 'practice_area', 'task_type', 'task_priority')`,
    [ctx.tenantId],
  );
  const values: ChoiceValue[] = valRes.rows.map((r) => {
    if (r.tenant_id !== ctx.tenantId) {
      const err = new Error('TENANCY_FORGERY_DETECTED') as Error & { code: string };
      err.code = 'TENANCY_FORGERY_DETECTED';
      throw err;
    }
    const meta = r.metadata_json && typeof r.metadata_json === 'object' ? r.metadata_json : {};
    return {
      id: r.id,
      listKey: r.list_key as ChoiceValue['listKey'],
      label: r.label,
      active: Boolean(r.active),
      sortOrder: Number(r.sort_order ?? 0),
      parentId: r.parent_id ?? null,
      ...(typeof meta.systemKey === 'string' ? { systemKey: meta.systemKey } : {}),
    } as ChoiceValue;
  });
  const practiceAreas = values.filter((v) => v.listKey === 'practice_area');
  const regCfgRes = await tx.query<{ tenant_id: string; config_json: RegistersConfiguration | null }>(
    `SELECT tenant_id, config_json
       FROM public.tenant_module_configs
      WHERE tenant_id = $1 AND config_key = 'registers'
      LIMIT 1`,
    [ctx.tenantId],
  );
  const regOverride = regCfgRes.rows[0]?.config_json ?? null;
  const effectiveTypes = resolveEffectiveRegisterTypes(
    (tenantCfg as { registers?: RegistersConfiguration }).registers,
    regOverride ?? undefined,
  );
  const registerTypeMap = new Map<string, RegisterTypeDefinition>(
    effectiveTypes.map((t) => [t.key, t]),
  );
  const defaultTaskTypeId =
    values.find((v) => v.listKey === 'task_type' && v.active && v.systemKey === 'review')?.id ??
    values.find((v) => v.listKey === 'task_type' && v.active)?.id ??
    'task_type.review';
  const defaultTaskPriorityId =
    values.find((v) => v.listKey === 'task_priority' && v.active && v.systemKey === 'normal')?.id ??
    values.find((v) => v.listKey === 'task_priority' && v.active)?.id ??
    'task_priority.normal';

  return {
    values,
    practiceAreas,
    registerTypeMap,
    defaultTaskTypeId,
    defaultTaskPriorityId,
  };
}

function buildHandoverMatterUpdatedFields(params: {
  readonly matter: LockedMatterHandoverRow;
  readonly roles: readonly MatterHandoverRoleKey[];
  readonly fromPersonId: string;
  readonly toPersonId: string;
  readonly moveTeamMembership: boolean;
}): {
  readonly responsiblePartnerId: string | null;
  readonly supervisingPartnerId: string | null;
  readonly leadFeeEarnerId: string | null;
  readonly openingRecordJson: Record<string, unknown>;
  readonly fieldsJson: Record<string, unknown>;
  readonly fromPersonStillOnMatter: boolean;
} {
  const roleSet = new Set(params.roles);
  const responsiblePartnerId = roleSet.has('responsiblePartner')
    ? params.toPersonId
    : params.matter.responsiblePartnerId;
  const supervisingPartnerId = roleSet.has('supervisingPartner')
    ? params.toPersonId
    : params.matter.supervisingPartnerId;
  const leadFeeEarnerId = roleSet.has('leadFeeEarner')
    ? params.toPersonId
    : params.matter.leadFeeEarnerId;

  const openingRecordJson: Record<string, unknown> = { ...params.matter.openingRecordJson };
  const fieldsJson: Record<string, unknown> = { ...params.matter.fieldsJson };

  const currentTeamIds = Array.isArray(openingRecordJson.teamMemberIds)
    ? openingRecordJson.teamMemberIds.filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      )
    : [];
  let nextTeamIds = [...currentTeamIds];

  // R1114: Team swap avoids duplicates and keeps teamMemberRoles aligned with teamMemberIds.
  if (params.moveTeamMembership) {
    const replaced = currentTeamIds.map((id) =>
      id === params.fromPersonId ? params.toPersonId : id,
    );
    nextTeamIds = Array.from(new Set(replaced));
    openingRecordJson.teamMemberIds = nextTeamIds;

    const rawTeamRoles = fieldsJson.teamMemberRoles;
    if (rawTeamRoles && typeof rawTeamRoles === 'object' && !Array.isArray(rawTeamRoles)) {
      const nextTeamRoles: Record<string, unknown> = {};
      const oldRoles = rawTeamRoles as Record<string, unknown>;
      for (const memberId of nextTeamIds) {
        if (memberId === params.toPersonId) {
          if (oldRoles[params.toPersonId] !== undefined) {
            nextTeamRoles[memberId] = oldRoles[params.toPersonId];
          } else if (oldRoles[params.fromPersonId] !== undefined) {
            nextTeamRoles[memberId] = oldRoles[params.fromPersonId];
          }
        } else if (oldRoles[memberId] !== undefined) {
          nextTeamRoles[memberId] = oldRoles[memberId];
        }
      }
      fieldsJson.teamMemberRoles = nextTeamRoles;
    }
  }

  // R1125: Move recordOwnerId only when outgoing no longer holds any of the three roles.
  const fromPersonStillHoldsRole =
    responsiblePartnerId === params.fromPersonId ||
    supervisingPartnerId === params.fromPersonId ||
    leadFeeEarnerId === params.fromPersonId;
  if (openingRecordJson.recordOwnerId === params.fromPersonId && !fromPersonStillHoldsRole) {
    openingRecordJson.recordOwnerId = params.toPersonId;
  }

  const fromPersonStillOnMatter =
    fromPersonStillHoldsRole || nextTeamIds.includes(params.fromPersonId);

  return {
    responsiblePartnerId,
    supervisingPartnerId,
    leadFeeEarnerId,
    openingRecordJson,
    fieldsJson,
    fromPersonStillOnMatter,
  };
}

/**
 * Simple static extension seam for `S2-11` (third-party instructions) and `S2-12` (appointments).
 * Every participant operates strictly on `tx` (zero nested connections) in ascending `id` order.
 */
export const HANDOVER_RECORD_PARTICIPANTS: readonly HandoverRecordParticipant[] = [
  {
    recordType: 'task',
    barrierCheckKey: 'matter',
    async previewInTx(params) {
      const canViewMatter = canPersonAccessBarrierTarget(
        'matter',
        params.matterId,
        params.ctx.actorId,
        params.viewerBarrierCtx,
      );
      if (!canViewMatter) return { visibleCount: 0 };
      const tasks = await getMatterHandoverRepository().lockOpenMatterTasksForHandoverInTx(
        params.tx,
        params.ctx,
        params.matterId,
        { forUpdate: false },
      );
      const matching = tasks.filter(
        (t) =>
          t.autoTrigger !== 'handover_accept' &&
          (t.assignedPersonId === params.fromPersonId ||
            t.assignedPersonIds.includes(params.fromPersonId)),
      );
      const visibleIds = await filterVisibleTaskIdsInTx({
        tx: params.tx,
        ctx: params.ctx,
        taskIds: matching.map((t) => t.id),
        viewerId: params.ctx.actorId,
        viewer: params.viewer ?? null,
        allPeople: params.allPeople ?? [],
        teams: params.teams ?? [],
        rbacConfig: params.rbacConfig ?? null,
      });
      return { visibleCount: visibleIds.size };
    },
    async transferInTx(params) {
      const handoverRepo = getMatterHandoverRepository();
      const tasks = await handoverRepo.lockOpenMatterTasksForHandoverInTx(
        params.tx,
        params.ctx,
        params.matter.id,
      );
      const items: HandoverParticipantItemInput[] = [];
      const movedIds: string[] = [];
      for (const task of tasks) {
        // R1107: Never move handover_accept tasks with the matter's other open tasks.
        if (task.autoTrigger === 'handover_accept') continue;
        const singleMatch = task.assignedPersonId === params.fromPersonId;
        const multiMatch = task.assignedPersonIds.includes(params.fromPersonId);
        if (!singleMatch && !multiMatch) continue;
        const nextAssignedPersonId = singleMatch
          ? params.toPersonId
          : task.assignedPersonId;
        const nextAssignedPersonIds = multiMatch
          ? Array.from(
              new Set(
                task.assignedPersonIds.map((id) =>
                  id === params.fromPersonId ? params.toPersonId : id,
                ),
              ),
            )
          : [...task.assignedPersonIds];
        await handoverRepo.updateTaskAssigneesForHandoverInTx(params.tx, params.ctx, {
          taskId: task.id,
          assignedPersonId: nextAssignedPersonId,
          assignedPersonIds: nextAssignedPersonIds,
          profileJson: task.profileJson,
          actorId: params.actorId,
          nowIso: params.nowIso,
        });
        movedIds.push(task.id);
        items.push({
          recordType: 'task',
          recordId: task.id,
          fieldKey: singleMatch ? 'assignedPersonId' : 'assignedPersonIds',
          outcome: 'moved',
        });
      }
      return { items, movedIds };
    },
    async transferForPersonInTx(params) {
      const handoverRepo = getMatterHandoverRepository();
      const tasks = await handoverRepo.lockOpenTasksForPersonInTx(
        params.tx,
        params.ctx,
        params.fromPersonId,
      );
      const updates: Array<{
        id: string;
        status?: string;
        assignedPersonId: string | null;
        assignedPersonIds: string[];
        profileJson: Record<string, unknown>;
        completedAt?: string | null;
        completedById?: string | null;
      }> = [];
      const items: HandoverParticipantItemInput[] = [];
      const movedRecords: Array<{
        recordId: string;
        matterIds: string[];
        linkedRecords?: Task['linkedRecords'];
        personId?: string | null;
        organisationId?: string | null;
        enquiryId?: string | null;
        fieldKey: string;
        outcome: MatterHandoverItemOutcome;
      }> = [];
      const cancelledConfirmTaskIds: string[] = [];
      const heldBackMatterIdsHit = new Set<string>();

      for (const task of tasks) {
        if (task.autoTrigger === 'handover_accept') continue;
        const singleMatch = task.assignedPersonId === params.fromPersonId;
        const multiMatch = task.assignedPersonIds.includes(params.fromPersonId);
        if (!singleMatch && !multiMatch) continue;

        const linkedMatterIds = task.linkedRecords
          .filter((lr) => lr.recordType === 'matter')
          .map((lr) => lr.recordId);
        const indirectMatterHits: string[] = [];
        for (const mid of linkedMatterIds) {
          if (params.heldBackMatterIds.has(mid)) indirectMatterHits.push(mid);
        }
        for (const lr of task.linkedRecords) {
          if (lr.recordType === 'quote') {
            for (const mid of params.heldBackQuoteIdToMatterIds?.get(lr.recordId) ?? []) {
              indirectMatterHits.push(mid);
            }
          } else if (lr.recordType === 'enquiry') {
            for (const mid of params.heldBackEnquiryIdToMatterIds?.get(lr.recordId) ?? []) {
              indirectMatterHits.push(mid);
            }
          } else if ((lr as { recordType: string }).recordType === 'key_date') {
            for (const mid of params.heldBackKeyDateIdToMatterIds?.get(lr.recordId) ?? []) {
              indirectMatterHits.push(mid);
            }
          }
        }
        if (task.linkedKeyDateId) {
          for (const mid of params.heldBackKeyDateIdToMatterIds?.get(task.linkedKeyDateId) ?? []) {
            indirectMatterHits.push(mid);
          }
        }
        if (indirectMatterHits.length > 0) {
          for (const mid of indirectMatterHits) heldBackMatterIdsHit.add(mid);
          continue;
        }

        // R1138: If the replacement later leaves, close handover_confirm tasks rather than moving them.
        if (task.autoTrigger === 'handover_confirm') {
          updates.push({
            id: task.id,
            status: 'Cancelled',
            assignedPersonId: task.assignedPersonId,
            assignedPersonIds: [...task.assignedPersonIds],
            profileJson: task.profileJson,
            completedAt: params.nowIso,
            completedById: params.actorId,
          });
          cancelledConfirmTaskIds.push(task.id);
          continue;
        }

        // R1142: Review tasks must NOT move to a leaving reviewer's handover replacement.
        if (isAssigneeOnlyReviewTaskTrigger(task.autoTrigger)) {
          const excludedIds = extractExcludedPersonIdsFromProfile(task.profileJson);
          let barrierDeniedIds: Set<string> | undefined;
          if (task.autoTrigger === 'barrier_leaver_reassignment') {
            barrierDeniedIds = new Set<string>();
            const barrierRepo = getInformationBarrierRepository();
            for (const lr of task.linkedRecords) {
              if (lr.recordType === 'information_barrier') {
                const b = await barrierRepo.getBarrierByIdInTx(
                  params.tx,
                  params.ctx,
                  lr.recordId,
                );
                for (const p of b?.principals ?? []) {
                  if (p.effect === 'deny') barrierDeniedIds.add(p.personId);
                }
              }
            }
          }
          const nextReview =
            params.allPeople && params.teams && params.rbacConfig
              ? computeReviewTaskAssigneesOnReviewerDeparture({
                  leavingPersonId: params.fromPersonId,
                  currentAssignedPersonId: task.assignedPersonId,
                  currentAssignedPersonIds: task.assignedPersonIds,
                  trigger: task.autoTrigger,
                  excludedPersonIds: excludedIds,
                  barrierDeniedPersonIds: barrierDeniedIds,
                  allPeople: params.allPeople,
                  teams: params.teams,
                  rbacConfig: params.rbacConfig,
                  tenantConfig: params.tenantConfig,
                })
              : (() => {
                  const kept = Array.from(
                    new Set(
                      [
                        ...task.assignedPersonIds,
                        ...(task.assignedPersonId ? [task.assignedPersonId] : []),
                      ].filter((id) => id && id !== params.fromPersonId),
                    ),
                  );
                  return {
                    assignedPersonId: kept[0] ?? null,
                    assignedPersonIds: kept,
                  };
                })();
          updates.push({
            id: task.id,
            assignedPersonId: nextReview.assignedPersonId,
            assignedPersonIds: nextReview.assignedPersonIds,
            profileJson: task.profileJson,
          });
          continue;
        }

        const nextAssignedPersonId = singleMatch
          ? params.toPersonId
          : task.assignedPersonId;
        const nextAssignedPersonIds = multiMatch
          ? Array.from(
              new Set(
                task.assignedPersonIds.map((id) =>
                  id === params.fromPersonId ? params.toPersonId : id,
                ),
              ),
            )
          : [...task.assignedPersonIds];
        const fieldKey = singleMatch ? 'assignedPersonId' : 'assignedPersonIds';
        updates.push({
          id: task.id,
          assignedPersonId: nextAssignedPersonId,
          assignedPersonIds: nextAssignedPersonIds,
          profileJson: task.profileJson,
        });
        items.push({
          recordType: 'task',
          recordId: task.id,
          fieldKey,
          outcome: 'moved',
          newOwnerId: params.toPersonId,
        });
        const firstPersonLink = task.linkedRecords.find((lr) => lr.recordType === 'person')?.recordId ?? null;
        const firstOrgLink = task.linkedRecords.find((lr) => lr.recordType === 'organisation')?.recordId ?? null;
        const firstEnquiryLink = task.linkedRecords.find((lr) => lr.recordType === 'enquiry')?.recordId ?? null;
        movedRecords.push({
          recordId: task.id,
          matterIds: linkedMatterIds,
          linkedRecords: [...task.linkedRecords] as Task['linkedRecords'],
          personId: firstPersonLink,
          organisationId: firstOrgLink,
          enquiryId: firstEnquiryLink,
          fieldKey,
          outcome: 'moved',
        });
      }

      await handoverRepo.batchUpdateTasksForHandoverInTx(params.tx, params.ctx, updates, {
        actorId: params.actorId,
        nowIso: params.nowIso,
      });
      return {
        items,
        movedRecords,
        cancelledConfirmTaskIds,
        heldBackMatterIdsHit: Array.from(heldBackMatterIdsHit),
      };
    },
  },
  {
    recordType: 'quote',
    barrierCheckKey: 'quote',
    async previewInTx(params) {
      const canViewMatter = canPersonAccessBarrierTarget(
        'matter',
        params.matterId,
        params.ctx.actorId,
        params.viewerBarrierCtx,
      );
      if (!canViewMatter) return { visibleCount: 0 };
      const quotes = await getMatterHandoverRepository().lockOpenMatterQuotesForHandoverInTx(
        params.tx,
        params.ctx,
        params.matterId,
        { forUpdate: false },
      );
      const matching = quotes.filter((q) => q.preparedById === params.fromPersonId);
      const visibleIds = await filterVisibleQuoteIdsInTx({
        tx: params.tx,
        ctx: params.ctx,
        quoteIds: matching.map((q) => q.id),
        viewerId: params.ctx.actorId,
      });
      return { visibleCount: visibleIds.size };
    },
    async transferInTx(params) {
      const handoverRepo = getMatterHandoverRepository();
      const quotes = await handoverRepo.lockOpenMatterQuotesForHandoverInTx(
        params.tx,
        params.ctx,
        params.matter.id,
      );
      const items: HandoverParticipantItemInput[] = [];
      const movedIds: string[] = [];
      for (const quote of quotes) {
        if (quote.preparedById !== params.fromPersonId) continue;
        await handoverRepo.updateQuotePreparedByInTx(params.tx, params.ctx, {
          quoteId: quote.id,
          preparedById: params.toPersonId,
          profileJson: quote.profileJson,
          nowIso: params.nowIso,
        });
        movedIds.push(quote.id);
        items.push({
          recordType: 'quote',
          recordId: quote.id,
          fieldKey: 'preparedById',
          outcome: 'moved',
        });
      }
      return { items, movedIds };
    },
    async transferForPersonInTx(params) {
      const handoverRepo = getMatterHandoverRepository();
      const quotes = await handoverRepo.lockOpenQuotesForPersonInTx(
        params.tx,
        params.ctx,
        params.fromPersonId,
      );
      const updates: Array<{
        id: string;
        preparedById: string;
        profileJson: Record<string, unknown>;
      }> = [];
      const items: HandoverParticipantItemInput[] = [];
      const movedRecords: Array<{
        recordId: string;
        matterIds: string[];
        linkedRecords?: Task['linkedRecords'];
        personId?: string | null;
        organisationId?: string | null;
        fieldKey: string;
        outcome: MatterHandoverItemOutcome;
      }> = [];

      const heldBackMatterIdsHit = new Set<string>();
      for (const quote of quotes) {
        if (quote.preparedById !== params.fromPersonId) continue;
        if (quote.convertedMatterId && params.heldBackMatterIds.has(quote.convertedMatterId)) {
          heldBackMatterIdsHit.add(quote.convertedMatterId);
          continue;
        }
        updates.push({
          id: quote.id,
          preparedById: params.toPersonId,
          profileJson: quote.profileJson,
        });
        items.push({
          recordType: 'quote',
          recordId: quote.id,
          fieldKey: 'preparedById',
          outcome: 'moved',
          newOwnerId: params.toPersonId,
        });
        movedRecords.push({
          recordId: quote.id,
          matterIds: quote.convertedMatterId ? [quote.convertedMatterId] : [],
          personId: quote.clientPersonId,
          organisationId: quote.clientOrganisationId,
          fieldKey: 'preparedById',
          outcome: 'moved',
        });
      }

      await handoverRepo.batchUpdateQuotesForHandoverInTx(params.tx, params.ctx, updates, {
        nowIso: params.nowIso,
      });
      return { items, movedRecords, heldBackMatterIdsHit: Array.from(heldBackMatterIdsHit) };
    },
  },
  {
    recordType: 'key_date',
    barrierCheckKey: 'key_date',
    async previewInTx(params) {
      const canViewMatter = canPersonAccessBarrierTarget(
        'matter',
        params.matterId,
        params.ctx.actorId,
        params.viewerBarrierCtx,
      );
      if (!canViewMatter) return { visibleCount: 0 };
      const keyDates = await getMatterHandoverRepository().lockOpenMatterKeyDatesForHandoverInTx(
        params.tx,
        params.ctx,
        params.matterId,
        { forUpdate: false },
      );
      return {
        visibleCount: keyDates.filter((kd) =>
          kd.responsiblePersonIds.includes(params.fromPersonId),
        ).length,
      };
    },
    async transferInTx(params) {
      const handoverRepo = getMatterHandoverRepository();
      const keyDates = await handoverRepo.lockOpenMatterKeyDatesForHandoverInTx(
        params.tx,
        params.ctx,
        params.matter.id,
      );
      const items: HandoverParticipantItemInput[] = [];
      const movedIds: string[] = [];
      for (const kd of keyDates) {
        if (!kd.responsiblePersonIds.includes(params.fromPersonId)) continue;
        const nextIds = Array.from(
          new Set(
            kd.responsiblePersonIds.map((id) =>
              id === params.fromPersonId ? params.toPersonId : id,
            ),
          ),
        );
        await handoverRepo.updateKeyDateResponsiblePersonIdsInTx(params.tx, params.ctx, {
          keyDateId: kd.id,
          responsiblePersonIds: nextIds,
          actorId: params.actorId,
          nowIso: params.nowIso,
        });
        movedIds.push(kd.id);
        items.push({
          recordType: 'key_date',
          recordId: kd.id,
          fieldKey: 'responsiblePersonIds',
          outcome: 'moved',
        });
      }
      return { items, movedIds };
    },
    async transferForPersonInTx(params) {
      const handoverRepo = getMatterHandoverRepository();
      const keyDates = await handoverRepo.lockOpenKeyDatesForPersonInTx(
        params.tx,
        params.ctx,
        params.fromPersonId,
      );
      const updates: Array<{ id: string; responsiblePersonIds: string[] }> = [];
      const items: HandoverParticipantItemInput[] = [];
      const movedRecords: Array<{
        recordId: string;
        matterIds: string[];
        fieldKey: string;
        outcome: MatterHandoverItemOutcome;
      }> = [];

      const heldBackMatterIdsHit = new Set<string>();
      for (const kd of keyDates) {
        if (!kd.responsiblePersonIds.includes(params.fromPersonId)) continue;
        const kdIndirectHits = kd.enquiryId
          ? Array.from(params.heldBackEnquiryIdToMatterIds?.get(kd.enquiryId) ?? [])
          : [];
        if (kd.matterId && params.heldBackMatterIds.has(kd.matterId)) {
          heldBackMatterIdsHit.add(kd.matterId);
          continue;
        }
        if (kdIndirectHits.length > 0) {
          for (const mid of kdIndirectHits) heldBackMatterIdsHit.add(mid);
          continue;
        }
        const nextIds = Array.from(
          new Set(
            kd.responsiblePersonIds.map((id) =>
              id === params.fromPersonId ? params.toPersonId : id,
            ),
          ),
        );
        updates.push({ id: kd.id, responsiblePersonIds: nextIds });
        items.push({
          recordType: 'key_date',
          recordId: kd.id,
          fieldKey: 'responsiblePersonIds',
          outcome: 'moved',
          newOwnerId: params.toPersonId,
        });
        movedRecords.push({
          recordId: kd.id,
          matterIds: kd.matterId ? [kd.matterId] : [],
          fieldKey: 'responsiblePersonIds',
          outcome: 'moved',
        });
      }

      await handoverRepo.batchUpdateKeyDatesForHandoverInTx(params.tx, params.ctx, updates, {
        actorId: params.actorId,
        nowIso: params.nowIso,
      });
      return { items, movedRecords, heldBackMatterIdsHit: Array.from(heldBackMatterIdsHit) };
    },
  },
  {
    recordType: 'register_record',
    barrierCheckKey: 'register_record',
    async previewInTx(params) {
      const canViewMatter = canPersonAccessBarrierTarget(
        'matter',
        params.matterId,
        params.ctx.actorId,
        params.viewerBarrierCtx,
      );
      if (!canViewMatter) {
        return {
          visibleCount: 0,
          visibleUndertakings: 0,
          hasOpenUndertakingsForFromPerson: false,
        };
      }
      const records = await getMatterHandoverRepository().lockMatterRegisterRecordsForHandoverInTx(
        params.tx,
        params.ctx,
        params.matterId,
        { forUpdate: false },
      );
      let visibleCount = 0;
      let visibleUndertakings = 0;
      let hasOpenUndertakingsForFromPerson = false;
      const matchingRegs: Array<{ id: string; registerTypeKey: string }> = [];
      for (const rec of records) {
        const regType = params.registerTypeMap.get(rec.registerTypeKey);
        if (!regType || isRegisterStatusTerminal(regType, rec.status)) continue;
        if (rec.registerTypeKey === 'cdd') continue;

        const matchesFrom =
          regType.approvalRules !== null
            ? rec.assignedApproverId === params.fromPersonId
            : rec.ownerId === params.fromPersonId;
        if (!matchesFrom) continue;

        if (rec.registerTypeKey === 'undertaking') {
          hasOpenUndertakingsForFromPerson = true;
        }
        matchingRegs.push({ id: rec.id, registerTypeKey: rec.registerTypeKey });
      }
      const visibleRegIds = await filterVisibleRegisterIdsInTx({
        tx: params.tx,
        ctx: params.ctx,
        registerIds: matchingRegs.map((r) => r.id),
        viewerId: params.ctx.actorId,
        viewerPerms: params.viewerPerms,
        registerTypeMap: params.registerTypeMap,
      });
      for (const rec of matchingRegs) {
        if (visibleRegIds.has(rec.id)) {
          visibleCount += 1;
          if (rec.registerTypeKey === 'undertaking') {
            visibleUndertakings += 1;
          }
        }
      }
      return {
        visibleCount,
        visibleUndertakings,
        hasOpenUndertakingsForFromPerson,
      };
    },
    async transferInTx(params) {
      const handoverRepo = getMatterHandoverRepository();
      const registerRepo = getRegisterRepository();
      const records = await handoverRepo.lockMatterRegisterRecordsForHandoverInTx(
        params.tx,
        params.ctx,
        params.matter.id,
      );
      const items: HandoverParticipantItemInput[] = [];
      const movedIds: string[] = [];

      for (const rec of records) {
        const regType = params.registerTypeMap.get(rec.registerTypeKey);
        if (!regType || isRegisterStatusTerminal(regType, rec.status)) continue;
        if (rec.registerTypeKey === 'cdd') continue;

        // R1067 & R1121: Approval-gated registers keep owner_id untouched; only pending assigned_approver_id may move,
        // respecting both forbidSelfApproval and mustDifferFromPreviousApprover against transition history.
        if (regType.approvalRules !== null) {
          if (rec.assignedApproverId !== params.fromPersonId) continue;
          const priorTransitions = await registerRepo.listTransitionsForRecordInTx(
            params.tx,
            params.ctx,
            rec.id,
          );
          const canApprove = canPersonBeAssignedRegisterApprover({
            registerType: regType,
            recordStatus: rec.status,
            recordOwnerId: rec.ownerId,
            recipientId: params.toPersonId,
            recipientPerms: params.recipientPerms,
            priorTransitions,
          });
          if (canApprove) {
            await handoverRepo.updateRegisterAssignedApproverInTx(params.tx, params.ctx, {
              registerRecordId: rec.id,
              assignedApproverId: params.toPersonId,
              actorId: params.actorId,
              nowIso: params.nowIso,
            });
            movedIds.push(rec.id);
            items.push({
              recordType: 'register_record',
              recordId: rec.id,
              fieldKey: 'assignedApproverId',
              outcome: 'moved',
            });
          } else {
            await handoverRepo.updateRegisterAssignedApproverInTx(params.tx, params.ctx, {
              registerRecordId: rec.id,
              assignedApproverId: null,
              actorId: params.actorId,
              nowIso: params.nowIso,
            });
            items.push({
              recordType: 'register_record',
              recordId: rec.id,
              fieldKey: 'assignedApproverId',
              outcome: 'flagged_manual',
            });
          }
          continue;
        }

        if (rec.ownerId !== params.fromPersonId) continue;

        // R1113: Undertakings require undertaking:manage (checked before transfer); reuse updateRegisterRecordOwnerInTx.
        if (rec.registerTypeKey === 'undertaking') {
          await registerRepo.updateRegisterRecordOwnerInTx(params.tx, params.ctx, {
            recordId: rec.id,
            newOwnerId: params.toPersonId,
            expectedRowVersion: rec.rowVersion,
            updatedById: params.actorId,
          });
          movedIds.push(rec.id);
          items.push({
            recordType: 'register_record',
            recordId: rec.id,
            fieldKey: 'ownerId',
            outcome: 'moved',
          });
          continue;
        }

        // R1113: complaint and custom non-approval registers check the register type's permission.
        // If incoming person lacks permission, leave owner unchanged and record flagged_manual.
        if (canPersonReceiveRegisterOwnership(params.recipientPerms, regType)) {
          await registerRepo.updateRegisterRecordOwnerInTx(params.tx, params.ctx, {
            recordId: rec.id,
            newOwnerId: params.toPersonId,
            expectedRowVersion: rec.rowVersion,
            updatedById: params.actorId,
          });
          movedIds.push(rec.id);
          items.push({
            recordType: 'register_record',
            recordId: rec.id,
            fieldKey: 'ownerId',
            outcome: 'moved',
          });
        } else {
          items.push({
            recordType: 'register_record',
            recordId: rec.id,
            fieldKey: 'ownerId',
            outcome: 'flagged_manual',
          });
        }
      }
      return { items, movedIds };
    },
    async transferForPersonInTx(params) {
      const handoverRepo = getMatterHandoverRepository();
      const records = await handoverRepo.lockRegisterRecordsForPersonInTx(
        params.tx,
        params.ctx,
        params.fromPersonId,
      );
      const approvalRecordIds = records
        .filter((rec) => {
          const rt = params.registerTypeMap.get(rec.registerTypeKey);
          return (
            rt &&
            !isRegisterStatusTerminal(rt, rec.status) &&
            rt.approvalRules !== null &&
            rec.assignedApproverId === params.fromPersonId
          );
        })
        .map((r) => r.id);
      const transitionsByRecId = await handoverRepo.listTransitionsForRecordsInTx(
        params.tx,
        params.ctx,
        approvalRecordIds,
      );

      const ownerUpdates: Array<{ id: string; ownerId: string }> = [];
      const approverUpdates: Array<{ id: string; assignedApproverId: string | null }> = [];
      const items: HandoverParticipantItemInput[] = [];
      const movedRecords: Array<{
        recordId: string;
        matterIds: string[];
        linkedRecords?: Task['linkedRecords'];
        personId?: string | null;
        organisationId?: string | null;
        enquiryId?: string | null;
        fieldKey: string;
        outcome: MatterHandoverItemOutcome;
      }> = [];
      let flaggedManualRegisterCount = 0;
      const heldBackMatterIdsHit = new Set<string>();

      for (const rec of records) {
        const regType = params.registerTypeMap.get(rec.registerTypeKey);
        const transferCheck = isRegisterRecordTransferableByLeaver({
          registerType: regType,
          status: rec.status,
          ownerId: rec.ownerId,
          assignedApproverId: rec.assignedApproverId,
          leaverPersonId: params.fromPersonId,
        });
        if (!regType || !transferCheck.transferable) continue;

        const isUndertaking = rec.registerTypeKey === 'undertaking';
        const heldBackSet = isUndertaking
          ? params.undertakingsHeldBackMatterIds
          : params.heldBackMatterIds;
        const heldBackEnqMap = isUndertaking
          ? params.undertakingsHeldBackEnquiryIdToMatterIds
          : params.heldBackEnquiryIdToMatterIds;
        if (rec.matterId && heldBackSet.has(rec.matterId)) {
          heldBackMatterIdsHit.add(rec.matterId);
          continue;
        }
        const indirectEnqHits = rec.enquiryId
          ? Array.from(heldBackEnqMap?.get(rec.enquiryId) ?? [])
          : [];
        if (indirectEnqHits.length > 0) {
          for (const mid of indirectEnqHits) heldBackMatterIdsHit.add(mid);
          continue;
        }

        const meta = {
          recordId: rec.id,
          matterIds: rec.matterId ? [rec.matterId] : [],
          personId: rec.personId,
          organisationId: rec.organisationId,
          enquiryId: rec.enquiryId,
        };

        // R1067 & R1137: Approval-gated registers keep owner_id untouched; only pending assigned_approver_id may move.
        if (regType.approvalRules !== null) {
          if (rec.assignedApproverId !== params.fromPersonId) continue;
          const priorTransitions = (transitionsByRecId.get(rec.id) ?? []) as RegisterTransition[];
          const canApprove = canPersonBeAssignedRegisterApprover({
            registerType: regType,
            recordStatus: rec.status,
            recordOwnerId: rec.ownerId,
            recipientId: params.toPersonId,
            recipientPerms: params.recipientPerms,
            priorTransitions,
          });
          if (canApprove) {
            approverUpdates.push({ id: rec.id, assignedApproverId: params.toPersonId });
            items.push({
              recordType: 'register_record',
              recordId: rec.id,
              fieldKey: 'assignedApproverId',
              outcome: 'moved',
              newOwnerId: params.toPersonId,
            });
            movedRecords.push({ ...meta, fieldKey: 'assignedApproverId', outcome: 'moved' });
          } else {
            approverUpdates.push({ id: rec.id, assignedApproverId: null });
            items.push({
              recordType: 'register_record',
              recordId: rec.id,
              fieldKey: 'assignedApproverId',
              outcome: 'flagged_manual',
            });
            movedRecords.push({ ...meta, fieldKey: 'assignedApproverId', outcome: 'flagged_manual' });
            flaggedManualRegisterCount += 1;
          }
          continue;
        }

        if (rec.ownerId !== params.fromPersonId) continue;

        if (isUndertaking) {
          // givenByPersonId stays immutable; owner moves to undertakingsToPersonId (already checked for undertaking:manage).
          ownerUpdates.push({ id: rec.id, ownerId: params.undertakingsToPersonId });
          items.push({
            recordType: 'register_record',
            recordId: rec.id,
            fieldKey: 'ownerId',
            outcome: 'moved',
            newOwnerId: params.undertakingsToPersonId,
          });
          movedRecords.push({ ...meta, fieldKey: 'ownerId', outcome: 'moved' });
          continue;
        }

        // R1137: complaint, cdd, and custom non-approval registers check register-type permission (same as S2-06a R1113).
        if (canPersonReceiveRegisterOwnership(params.recipientPerms, regType)) {
          ownerUpdates.push({ id: rec.id, ownerId: params.toPersonId });
          items.push({
            recordType: 'register_record',
            recordId: rec.id,
            fieldKey: 'ownerId',
            outcome: 'moved',
            newOwnerId: params.toPersonId,
          });
          movedRecords.push({ ...meta, fieldKey: 'ownerId', outcome: 'moved' });
        } else {
          items.push({
            recordType: 'register_record',
            recordId: rec.id,
            fieldKey: 'ownerId',
            outcome: 'flagged_manual',
          });
          movedRecords.push({ ...meta, fieldKey: 'ownerId', outcome: 'flagged_manual' });
          flaggedManualRegisterCount += 1;
        }
      }

      await handoverRepo.batchUpdateRegisterOwnersForHandoverInTx(
        params.tx,
        params.ctx,
        ownerUpdates,
        { actorId: params.actorId, nowIso: params.nowIso },
      );
      await handoverRepo.batchUpdateRegisterApproversForHandoverInTx(
        params.tx,
        params.ctx,
        approverUpdates,
        { actorId: params.actorId, nowIso: params.nowIso },
      );
      return {
        items,
        movedRecords,
        flaggedManualRegisterCount,
        heldBackMatterIdsHit: Array.from(heldBackMatterIdsHit),
      };
    },
  },
];

export async function evaluateHandoverRecipientEligibility(params: {
  readonly ctx: TenantContext;
  readonly matter: Pick<
    Matter,
    | 'id'
    | 'clientId'
    | 'additionalClientIds'
    | 'practiceAreaId'
    | 'isStaffMatter'
    | 'hasEthicalWall'
    | 'restrictedAccessUserIds'
    | 'responsiblePartnerId'
    | 'supervisingPartnerId'
    | 'leadFeeEarnerId'
    | 'teamMemberIds'
  > & {
    readonly clientType?: 'person' | 'organisation' | null;
    readonly parties?: Matter['parties'];
  };
  readonly recipientId: string;
  readonly roles: readonly MatterHandoverRoleKey[];
  readonly allPeople: readonly Person[];
  readonly teams: readonly Team[];
  readonly practiceAreas: readonly ChoiceValue[];
  readonly rbacConfig: RbacConfiguration;
  readonly requireUndertakingManage?: boolean;
  readonly fromPersonId?: string;
  readonly matterPartyPersonIds?: ReadonlySet<string>;
  readonly tx?: TenantSqlClient;
  readonly suppressLog?: boolean;
  readonly suppressAudit?: boolean;
  readonly linkedRecordAccessCheck?: (recipientBarrierCtx: ViewerBarrierContext) => boolean;
}): Promise<
  | { readonly eligible: true; readonly recipient: Person; readonly barrierCtx: ViewerBarrierContext }
  | {
      readonly eligible: false;
      readonly code: typeof HANDOVER_RECIPIENT_INELIGIBLE_CODE;
      readonly message: string;
    }
> {
  const {
    ctx,
    matter,
    recipientId,
    roles,
    allPeople,
    teams,
    practiceAreas,
    rbacConfig,
  } = params;

  const fail = async (): Promise<{
    readonly eligible: false;
    readonly code: typeof HANDOVER_RECIPIENT_INELIGIBLE_CODE;
    readonly message: string;
  }> => {
    if (!params.suppressLog) {
      emitTenantTelemetryEvent({
        eventName: 'matter_handover.recipient_ineligible',
        tenantId: ctx.tenantId,
        correlationId: await resolveCurrentRequestCorrelationId(ctx.correlationId),
        severity: 'warn',
        properties: {
          code: HANDOVER_RECIPIENT_INELIGIBLE_CODE,
          matterId: matter.id,
          recipientId,
        },
      });
    }
    if (!params.suppressAudit && params.tx) {
      await getAuditRepository().appendAuditEntries(ctx, [
        {
          recordType: 'matter',
          recordId: matter.id,
          action: 'matter-handover-refused',
          field: 'recipientEligibility',
          oldValue: null,
          newValue: HANDOVER_RECIPIENT_INELIGIBLE_CODE,
          byId: ctx.actorId || 'system',
          at: new Date().toISOString(),
        },
      ]);
    }
    return {
      eligible: false,
      code: HANDOVER_RECIPIENT_INELIGIBLE_CODE,
      message: HANDOVER_RECIPIENT_INELIGIBLE_MESSAGE,
    };
  };

  // (a) Active employee & distinct-from-outgoing check
  if (params.fromPersonId && recipientId === params.fromPersonId) {
    return fail();
  }
  const recipient = allPeople.find((p) => p.id === recipientId) ?? null;
  if (!isActiveEmployeeForHandover(recipient)) {
    return fail();
  }

  // (b) Role eligibility check using shared MatterFormClient helper (`R1079`)
  const supervisingPartnerByEmployeeId: Record<string, string | null | undefined> = {};
  for (const emp of allPeople) {
    if (emp.isEmployee) {
      supervisingPartnerByEmployeeId[emp.id] = emp.employment?.supervisingPartnerId ?? null;
    }
  }
  const activeEmployees = allPeople.filter((p) => isActiveEmployeeForHandover(p));
  for (const roleKey of roles) {
    const roleMeta = HANDOVER_ROLE_FIELD_MAP[roleKey];
    const allowedEmployees = filterEmployeesForMatterDepartment({
      employees: activeEmployees,
      practiceAreaId: matter.practiceAreaId,
      practiceAreas: [...practiceAreas],
      includeSupervisingPartners: roleMeta.includeSupervisingPartners,
      supervisingPartnerByEmployeeId,
    });
    if (!allowedEmployees.some((emp) => emp.id === recipient.id)) {
      return fail();
    }
  }

  // (c) undertaking:manage check if open undertakings will move (`R1084`)
  if (params.requireUndertakingManage) {
    const canManageUndertakings = hasPersonPermission(recipient, 'undertaking:manage', {
      allPeople: [...allPeople],
      teams: [...teams],
      config: { rbac: rbacConfig },
    });
    if (!canManageUndertakings) {
      return fail();
    }
  }

  // (d) Not primary/additional client or matter_parties person / acting solicitor
  const partyPersonIds =
    params.matterPartyPersonIds ??
    (params.tx ? await loadMatterPartyPersonIdsInTx(params.tx, ctx, matter.id) : undefined);
  if (isPersonPartyOrClientOnMatter(matter, recipient.id, partyPersonIds)) {
    return fail();
  }

  // (e) Live barrier & staff-matter access check (`R1112`) — use tx helper when inside a TX!
  const lookup = buildBarrierLookupForMatter(matter);
  const barrierCtx = params.tx
    ? await hydrateViewerBarrierContextInTx(params.tx, ctx, recipient.id, lookup)
    : await hydrateViewerBarrierContext(ctx, recipient.id, lookup);
  const canAccess = canPersonAccessMatter(
    matter,
    recipient.id,
    recipient,
    {
      allPeople: [...allPeople],
      teams: [...teams],
      config: { rbac: rbacConfig },
    },
    barrierCtx,
  );
  if (!canAccess) {
    return fail();
  }

  if (params.linkedRecordAccessCheck && !params.linkedRecordAccessCheck(barrierCtx)) {
    return fail();
  }

  return { eligible: true, recipient, barrierCtx };
}

export async function validateOpenedMatterOwnershipEdit(params: {
  readonly ctx: TenantContext;
  readonly existing: Matter;
  readonly nextRoles: {
    readonly responsiblePartnerId: string | null;
    readonly supervisingPartnerId: string | null;
    readonly leadFeeEarnerId: string | null;
  };
  readonly nextPracticeAreaId: string;
  readonly actingUser: Person;
  readonly allPeople: readonly Person[];
  readonly teams: readonly Team[];
  readonly practiceAreas: readonly ChoiceValue[];
  readonly rbacConfig: RbacConfiguration;
}): Promise<
  | {
      readonly ok: true;
      readonly filledEmptyRoles: readonly {
        readonly roleKey: MatterHandoverRoleKey;
        readonly fieldKey: 'leadFeeEarnerId' | 'responsiblePartnerId' | 'supervisingPartnerId';
        readonly newPersonId: string;
      }[];
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly errors: Record<string, string>;
    }
> {
  const {
    ctx,
    existing,
    nextRoles,
    nextPracticeAreaId,
    actingUser,
    allPeople,
    teams,
    practiceAreas,
    rbacConfig,
  } = params;

  const canReassign = hasPersonPermission(actingUser, 'matter:reassign_ownership', {
    allPeople: [...allPeople],
    teams: [...teams],
    config: { rbac: rbacConfig },
  });

  const checks: Array<{
    readonly roleKey: MatterHandoverRoleKey;
    readonly fieldKey: 'leadFeeEarnerId' | 'responsiblePartnerId' | 'supervisingPartnerId';
    readonly label: string;
    readonly prev: string | null;
    readonly next: string | null;
  }> = [
    {
      roleKey: 'responsiblePartner',
      fieldKey: 'responsiblePartnerId',
      label: 'Responsible partner',
      prev: normalizeOptionalPersonId(existing.responsiblePartnerId),
      next: normalizeOptionalPersonId(nextRoles.responsiblePartnerId),
    },
    {
      roleKey: 'supervisingPartner',
      fieldKey: 'supervisingPartnerId',
      label: 'Supervising partner',
      prev: normalizeOptionalPersonId(existing.supervisingPartnerId),
      next: normalizeOptionalPersonId(nextRoles.supervisingPartnerId),
    },
    {
      roleKey: 'leadFeeEarner',
      fieldKey: 'leadFeeEarnerId',
      label: 'Fee earner',
      prev: normalizeOptionalPersonId(existing.leadFeeEarnerId),
      next: normalizeOptionalPersonId(nextRoles.leadFeeEarnerId),
    },
  ];

  const errors: Record<string, string> = {};
  const filledEmptyRoles: Array<{
    readonly roleKey: MatterHandoverRoleKey;
    readonly fieldKey: 'leadFeeEarnerId' | 'responsiblePartnerId' | 'supervisingPartnerId';
    readonly newPersonId: string;
  }> = [];

  for (const check of checks) {
    if (check.prev === check.next) {
      continue;
    }
    if (check.prev !== null) {
      errors[check.fieldKey] =
        `${check.label} on an opened matter can only be changed through a matter handover.`;
      continue;
    }
    if (!canReassign) {
      errors[check.fieldKey] =
        `You do not have permission (matter:reassign_ownership) to assign an empty ${check.label.toLowerCase()} on an opened matter.`;
      continue;
    }
    if (check.next !== null) {
      const elig = await evaluateHandoverRecipientEligibility({
        ctx,
        matter: {
          ...existing,
          practiceAreaId: nextPracticeAreaId,
        },
        recipientId: check.next,
        roles: [check.roleKey],
        allPeople,
        teams,
        practiceAreas,
        rbacConfig,
      });
      if (!elig.eligible) {
        return {
          ok: false,
          code: elig.code,
          message: elig.message,
          errors: { [check.fieldKey]: elig.message },
        };
      }
      filledEmptyRoles.push({
        roleKey: check.roleKey,
        fieldKey: check.fieldKey,
        newPersonId: check.next,
      });
    }
  }

  if (Object.keys(errors).length > 0) {
    const firstMsg = Object.values(errors)[0]!;
    return {
      ok: false,
      code: MATTER_OWNERSHIP_HANDOVER_REQUIRED_CODE,
      message: firstMsg,
      errors,
    };
  }

  return { ok: true, filledEmptyRoles };
}

function validateSelectedRolesAndOutgoing(
  matter: LockedMatterHandoverRow,
  requestedRoles: readonly MatterHandoverRoleKey[],
):
  | { readonly ok: true; readonly roles: readonly MatterHandoverRoleKey[]; readonly fromPersonId: string }
  | HandoverFailureResult {
  const uniqueRoles = Array.from(new Set(requestedRoles));
  if (uniqueRoles.length === 0) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: 'Select at least one role to hand over.',
    };
  }
  const owners = new Set<string>();
  for (const roleKey of uniqueRoles) {
    const owner = getMatterRoleOwner(matter, roleKey);
    if (!owner) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        message: `${HANDOVER_ROLE_FIELD_MAP[roleKey].label} is currently empty. Fill it on the matter edit form instead.`,
      };
    }
    owners.add(owner);
  }
  if (owners.size !== 1) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: 'All selected roles in one handover must belong to the same outgoing person.',
    };
  }
  return { ok: true, roles: uniqueRoles, fromPersonId: Array.from(owners)[0]! };
}

async function checkMatterEligibleForHandover(
  matter: LockedMatterHandoverRow,
  values: readonly ChoiceValue[],
): Promise<HandoverFailureResult | null> {
  if (
    matter.matterNumber.startsWith('DRAFT') ||
    isProspectiveMatterStatus(matter.statusId, values)
  ) {
    return {
      ok: false,
      code: 'MATTER_NOT_OPENED',
      message: 'Draft and prospective matters are edited directly instead of using a handover.',
    };
  }
  if (isClosedArchivedOrAbortedMatterStatus(matter.statusId, values)) {
    return {
      ok: false,
      code: 'MATTER_CLOSED',
      message: 'Closed, archived, or aborted matters cannot be handed over.',
    };
  }
  return null;
}

async function appendAuditInTxOrRepo(
  ctx: TenantContext,
  entries: readonly FirmAuditEntryInput[],
): Promise<void> {
  if (entries.length === 0) return;
  await getAuditRepository().appendAuditEntries(ctx, entries);
}

async function checkRecipientCanAccessMovingRecordsInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly matterId: string;
  readonly fromPersonId: string;
  readonly recipientId: string;
  readonly recipient: Person | null;
  readonly allPeople: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration;
  readonly recipientPerms: ReadonlySet<PermissionKey>;
  readonly registerTypeMap: ReadonlyMap<string, RegisterTypeDefinition>;
  readonly baseBarrierLookup: {
    readonly matterIds: readonly string[];
    readonly personIds?: readonly string[];
    readonly organisationIds?: readonly string[];
  };
}): Promise<{
  readonly hasOpenUndertakings: boolean;
  readonly canAccessAllMovingRecords: boolean;
}> {
  const handoverRepo = getMatterHandoverRepository();
  const [tasks, quotes, keyDates, regRecords] = await Promise.all([
    handoverRepo.lockOpenMatterTasksForHandoverInTx(params.tx, params.ctx, params.matterId),
    handoverRepo.lockOpenMatterQuotesForHandoverInTx(params.tx, params.ctx, params.matterId),
    handoverRepo.lockOpenMatterKeyDatesForHandoverInTx(params.tx, params.ctx, params.matterId),
    handoverRepo.lockMatterRegisterRecordsForHandoverInTx(params.tx, params.ctx, params.matterId),
  ]);

  const movingTasks = tasks.filter(
    (t) =>
      t.autoTrigger !== 'handover_accept' &&
      (t.assignedPersonId === params.fromPersonId ||
        t.assignedPersonIds.includes(params.fromPersonId)),
  );
  const movingQuotes = quotes.filter((q) => q.preparedById === params.fromPersonId);
  const movingKeyDates = keyDates.filter((kd) =>
    kd.responsiblePersonIds.includes(params.fromPersonId),
  );
  const extraMatterIds = new Set<string>(params.baseBarrierLookup.matterIds);
  const extraPersonIds = new Set<string>(params.baseBarrierLookup.personIds ?? []);
  const extraOrgIds = new Set<string>(params.baseBarrierLookup.organisationIds ?? []);
  const extraDocIds = new Set<string>();

  for (const t of movingTasks) {
    for (const lr of t.linkedRecords) {
      if (lr.recordType === 'matter') extraMatterIds.add(lr.recordId);
      if (lr.recordType === 'person') extraPersonIds.add(lr.recordId);
      if (lr.recordType === 'organisation') extraOrgIds.add(lr.recordId);
      if (lr.recordType === 'document') extraDocIds.add(lr.recordId);
    }
  }
  for (const q of movingQuotes) {
    if (q.clientPersonId) extraPersonIds.add(q.clientPersonId);
    if (q.clientOrganisationId) extraOrgIds.add(q.clientOrganisationId);
  }
  for (const rec of regRecords) {
    if (rec.personId) extraPersonIds.add(rec.personId);
    if (rec.organisationId) extraOrgIds.add(rec.organisationId);
  }

  const recipientBarrierCtx = await hydrateViewerBarrierContextInTx(
    params.tx,
    params.ctx,
    params.recipientId,
    {
      matterIds: Array.from(extraMatterIds),
      personIds: Array.from(extraPersonIds),
      organisationIds: Array.from(extraOrgIds),
      documentIds: Array.from(extraDocIds),
    },
  );

  let hasOpenUndertakings = false;
  let canAccessAll = canPersonAccessBarrierTarget(
    'matter',
    params.matterId,
    params.recipientId,
    recipientBarrierCtx,
  );

  for (const t of movingTasks) {
    for (const lr of t.linkedRecords) {
      if (
        (lr.recordType === 'matter' ||
          lr.recordType === 'person' ||
          lr.recordType === 'organisation' ||
          lr.recordType === 'document') &&
        !canPersonAccessBarrierTarget(lr.recordType, lr.recordId, params.recipientId, recipientBarrierCtx)
      ) {
        canAccessAll = false;
      }
      if (lr.recordType === 'matter' && lr.recordId !== params.matterId && params.recipient) {
        const secMatter = await handoverRepo.lockMatterRowForHandoverInTx(
          params.tx,
          params.ctx,
          lr.recordId,
          { forUpdate: false },
        );
        if (
          secMatter &&
          !canPersonAccessMatter(
            toMatterAccessShape(secMatter),
            params.recipientId,
            params.recipient,
            { allPeople: [...params.allPeople], teams: [...params.teams], config: { rbac: params.rbacConfig } },
            recipientBarrierCtx,
          )
        ) {
          canAccessAll = false;
        }
      }
    }
  }
  for (const q of movingQuotes) {
    if (
      q.clientPersonId &&
      !canPersonAccessBarrierTarget('person', q.clientPersonId, params.recipientId, recipientBarrierCtx)
    ) {
      canAccessAll = false;
    }
    if (
      q.clientOrganisationId &&
      !canPersonAccessBarrierTarget('organisation', q.clientOrganisationId, params.recipientId, recipientBarrierCtx)
    ) {
      canAccessAll = false;
    }
  }
  if (movingKeyDates.length > 0 && !canPersonAccessBarrierTarget('matter', params.matterId, params.recipientId, recipientBarrierCtx)) {
    canAccessAll = false;
  }
  for (const rec of regRecords) {
    const regType = params.registerTypeMap.get(rec.registerTypeKey);
    if (!regType || isRegisterStatusTerminal(regType, rec.status)) continue;
    if (rec.registerTypeKey === 'cdd') continue;

    if (regType.approvalRules !== null) {
      if (rec.assignedApproverId === params.fromPersonId) {
        if (rec.personId && !canPersonAccessBarrierTarget('person', rec.personId, params.recipientId, recipientBarrierCtx)) {
          canAccessAll = false;
        }
        if (rec.organisationId && !canPersonAccessBarrierTarget('organisation', rec.organisationId, params.recipientId, recipientBarrierCtx)) {
          canAccessAll = false;
        }
      }
      continue;
    }

    if (rec.ownerId !== params.fromPersonId) continue;
    if (rec.personId && !canPersonAccessBarrierTarget('person', rec.personId, params.recipientId, recipientBarrierCtx)) {
      canAccessAll = false;
    }
    if (rec.organisationId && !canPersonAccessBarrierTarget('organisation', rec.organisationId, params.recipientId, recipientBarrierCtx)) {
      canAccessAll = false;
    }
    if (rec.registerTypeKey === 'undertaking') {
      hasOpenUndertakings = true;
      if (!actorCanViewRegisterType(params.recipientPerms, regType)) {
        canAccessAll = false;
      }
    }
    // Non-undertaking non-approval registers (complaint, custom) either transfer or record
    // flagged_manual (`R1113`), so lack of register-type permission does NOT block proposal.
  }

  return { hasOpenUndertakings, canAccessAllMovingRecords: canAccessAll };
}

/**
 * Preview visible items that would move in an interactive handover (`R1112`).
 * Always includes `HIDDEN_ITEMS_PREVIEW_NOTICE` regardless of whether hidden items exist.
 */
export async function previewMatterHandoverRecord(
  ctx: TenantContext,
  input: {
    readonly matterId: string;
    readonly roles: readonly MatterHandoverRoleKey[];
  },
): Promise<HandoverPreviewResult | HandoverFailureResult> {
  const tenantCfg = getActiveTenantConfiguration();
  const [people, teams, rbacConfig] = await Promise.all([
    loadStaffPeople(ctx),
    getHrAndRbacRepository().listAllTeams<Team>(ctx),
    loadEffectiveTenantRbacConfig(ctx),
  ]);
  const actor = people.find((p) => p.id === ctx.actorId) ?? null;
  if (!actor || !isActiveEmployeeForHandover(actor)) {
    return { ok: false, code: 'FORBIDDEN', message: 'You do not have permission to preview a matter handover.' };
  }
  const actorPermSet = resolvePersonPermissionSet(actor, {
    allPeople: people,
    teams,
    config: { rbac: rbacConfig },
  });
  if (!actorPermSet.permissions.has('matter:reassign_ownership')) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: 'You do not have permission (matter:reassign_ownership) to hand over this matter.',
    };
  }

  const handoverRepo = getMatterHandoverRepository();
  return handoverRepo.withTenantReadTransaction(ctx, async (tx) => {
    const matter = await handoverRepo.lockMatterRowForHandoverInTx(tx, ctx, input.matterId, {
      forUpdate: false,
    });
    if (!matter) {
      return { ok: false, code: 'NOT_FOUND', message: 'Matter not found or restricted.' };
    }
    const matterShape = toMatterAccessShape(matter);
    const viewerBarrierCtx = await hydrateViewerBarrierContextInTx(
      tx,
      ctx,
      actor.id,
      buildBarrierLookupForMatter(matterShape),
    );
    if (
      !canPersonAccessMatter(
        matterShape,
        actor.id,
        actor,
        { allPeople: people, teams, config: { rbac: rbacConfig } },
        viewerBarrierCtx,
      )
    ) {
      return { ok: false, code: 'NOT_FOUND', message: 'Matter not found or restricted.' };
    }

    const { values, registerTypeMap } = await loadMatterChoiceAndRegisterContextInTx(
      tx,
      ctx,
      tenantCfg,
    );
    const eligibilityError = await checkMatterEligibleForHandover(matter, values);
    if (eligibilityError) return eligibilityError;

    const roleCheck = validateSelectedRolesAndOutgoing(matter, input.roles);
    if (!roleCheck.ok) return roleCheck;

    const taskPreview = await HANDOVER_RECORD_PARTICIPANTS[0]!.previewInTx({
      tx,
      ctx,
      matterId: matter.id,
      fromPersonId: roleCheck.fromPersonId,
      viewer: actor,
      viewerPerms: actorPermSet.permissions,
      viewerBarrierCtx,
      registerTypeMap,
      allPeople: people,
      teams,
      rbacConfig,
    });
    const quotePreview = await HANDOVER_RECORD_PARTICIPANTS[1]!.previewInTx({
      tx,
      ctx,
      matterId: matter.id,
      fromPersonId: roleCheck.fromPersonId,
      viewer: actor,
      viewerPerms: actorPermSet.permissions,
      viewerBarrierCtx,
      registerTypeMap,
      allPeople: people,
      teams,
      rbacConfig,
    });
    const keyDatePreview = await HANDOVER_RECORD_PARTICIPANTS[2]!.previewInTx({
      tx,
      ctx,
      matterId: matter.id,
      fromPersonId: roleCheck.fromPersonId,
      viewer: actor,
      viewerPerms: actorPermSet.permissions,
      viewerBarrierCtx,
      registerTypeMap,
      allPeople: people,
      teams,
      rbacConfig,
    });
    const regPreview = await HANDOVER_RECORD_PARTICIPANTS[3]!.previewInTx({
      tx,
      ctx,
      matterId: matter.id,
      fromPersonId: roleCheck.fromPersonId,
      viewer: actor,
      viewerPerms: actorPermSet.permissions,
      viewerBarrierCtx,
      registerTypeMap,
      allPeople: people,
      teams,
      rbacConfig,
    });

    return {
      ok: true,
      matterId: matter.id,
      fromPersonId: roleCheck.fromPersonId,
      roles: roleCheck.roles,
      visibleCounts: {
        tasks: taskPreview.visibleCount,
        quotes: quotePreview.visibleCount,
        keyDates: keyDatePreview.visibleCount,
        registerRecords: regPreview.visibleCount,
        undertakings: regPreview.visibleUndertakings ?? 0,
        flaggedManualRegisters: 0,
      },
      hiddenItemsNotice: HIDDEN_ITEMS_PREVIEW_NOTICE,
    };
  });
}

/**
 * Proposes an interactive matter handover (`S2-06a`, ADR 0046).
 */
export async function proposeMatterHandoverRecord(
  ctx: TenantContext,
  input: {
    readonly matterId: string;
    readonly roles: readonly MatterHandoverRoleKey[];
    readonly toPersonId: string;
    readonly moveTeamMembership?: boolean;
    readonly handoverNote?: string | null;
  },
): Promise<
  | { readonly ok: true; readonly handover: MatterHandoverRecord; readonly acceptanceTaskId: string }
  | HandoverFailureResult
> {
  const tenantCfg = getActiveTenantConfiguration();
  const [people, teams, rbacConfig] = await Promise.all([
    loadStaffPeople(ctx),
    getHrAndRbacRepository().listAllTeams<Team>(ctx),
    loadEffectiveTenantRbacConfig(ctx),
  ]);
  const actor = people.find((p) => p.id === ctx.actorId) ?? null;
  if (!actor || !isActiveEmployeeForHandover(actor)) {
    return { ok: false, code: 'FORBIDDEN', message: 'You do not have permission to propose a matter handover.' };
  }
  if (
    !hasPersonPermission(actor, 'matter:reassign_ownership', {
      allPeople: people,
      teams,
      config: { rbac: rbacConfig },
    })
  ) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: 'You do not have permission (matter:reassign_ownership) to hand over this matter.',
    };
  }

  const handoverRepo = getMatterHandoverRepository();
  const taskRepo = getTaskWorkflowRepository();
  const nowIso = new Date().toISOString();
  const cleanNote = input.handoverNote?.trim() || null;

  const txOutcome = await handoverRepo.withTenantTransaction(ctx, async (tx) => {
    const matter = await handoverRepo.lockMatterRowForHandoverInTx(tx, ctx, input.matterId);
    if (!matter) {
      return { ok: false as const, code: 'NOT_FOUND', message: 'Matter not found or restricted.' };
    }
    const matterShape = toMatterAccessShape(matter);
    const actorBarrierCtx = await hydrateViewerBarrierContextInTx(
      tx,
      ctx,
      actor.id,
      buildBarrierLookupForMatter(matterShape),
    );
    if (
      !canPersonAccessMatter(
        matterShape,
        actor.id,
        actor,
        { allPeople: people, teams, config: { rbac: rbacConfig } },
        actorBarrierCtx,
      )
    ) {
      return { ok: false as const, code: 'NOT_FOUND', message: 'Matter not found or restricted.' };
    }

    const { values, practiceAreas, registerTypeMap, defaultTaskTypeId, defaultTaskPriorityId } =
      await loadMatterChoiceAndRegisterContextInTx(tx, ctx, tenantCfg);
    const eligibilityError = await checkMatterEligibleForHandover(matter, values);
    if (eligibilityError) return eligibilityError;

    const existingOpen = await handoverRepo.getOpenProposalForMatterInTx(tx, ctx, matter.id, {
      forUpdate: true,
    });
    if (existingOpen) {
      return {
        ok: false as const,
        code: 'HANDOVER_ALREADY_PROPOSED',
        message: 'There is already an open handover proposal on this matter.',
      };
    }

    const roleCheck = validateSelectedRolesAndOutgoing(matter, input.roles);
    if (!roleCheck.ok) return roleCheck;

    const toPersonId = input.toPersonId?.trim() || '';
    const recipientCandidate = people.find((p) => p.id === toPersonId) ?? null;
    const recipientPerms = recipientCandidate
      ? resolvePersonPermissionSet(recipientCandidate, {
          allPeople: people,
          teams,
          config: { rbac: rbacConfig },
        }).permissions
      : new Set<PermissionKey>();

    const partyPersonIds = await loadMatterPartyPersonIdsInTx(tx, ctx, matter.id);
    const movingCheck = recipientCandidate
      ? await checkRecipientCanAccessMovingRecordsInTx({
          tx,
          ctx,
          matterId: matter.id,
          fromPersonId: roleCheck.fromPersonId,
          recipientId: recipientCandidate.id,
          recipient: recipientCandidate,
          allPeople: people,
          teams,
          rbacConfig,
          recipientPerms,
          registerTypeMap,
          baseBarrierLookup: buildBarrierLookupForMatter(matterShape),
        })
      : { hasOpenUndertakings: false, canAccessAllMovingRecords: false };

    const elig = await evaluateHandoverRecipientEligibility({
      ctx,
      matter: matterShape,
      recipientId: toPersonId,
      fromPersonId: roleCheck.fromPersonId,
      roles: roleCheck.roles,
      allPeople: people,
      teams,
      practiceAreas,
      rbacConfig,
      requireUndertakingManage: movingCheck.hasOpenUndertakings,
      matterPartyPersonIds: partyPersonIds,
      tx,
      linkedRecordAccessCheck: () => movingCheck.canAccessAllMovingRecords,
    });
    if (!elig.eligible) {
      return { ok: false as const, code: elig.code, message: elig.message };
    }

    const handoverId = await handoverRepo.allocateNextHandoverIdInTx(tx, ctx);
    const taskId = await taskRepo.allocateNextTaskId(ctx);
    // R1078: Zero confidential matter details in acceptance task or notifications.
    await taskRepo.upsertTaskInTx(tx, ctx, {
      id: taskId,
      reference: taskId,
      title: `Matter handover awaiting acceptance (${handoverId})`,
      description: 'Review and accept or decline this matter handover from the matter handover screen.',
      taskTypeId: defaultTaskTypeId,
      priorityId: defaultTaskPriorityId,
      dueAt: nowIso.slice(0, 10),
      status: 'To do',
      assignedTeamId: null,
      assignedPersonId: toPersonId,
      assignedPersonIds: [toPersonId],
      linkedRecords: [{ recordType: 'matter', recordId: matter.id }],
      autoTrigger: 'handover_accept',
      createdById: actor.id,
      updatedById: actor.id,
      completedById: null,
      completedAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      comments: [],
    });

    const handover = await handoverRepo.createHandoverInTx(tx, ctx, {
      id: handoverId,
      kind: 'interactive',
      matterId: matter.id,
      fromPersonId: roleCheck.fromPersonId,
      toPersonId,
      rolesToTransfer: roleCheck.roles,
      moveTeamMembership: Boolean(input.moveTeamMembership),
      handoverNote: cleanNote,
      status: 'proposed',
      proposedById: actor.id,
      proposedAt: nowIso,
      acceptanceTaskId: taskId,
    });

    const notification: NotificationItem = {
      id: `NTF-HO-${handoverId}`,
      recipientId: toPersonId,
      kind: 'task_assigned',
      title: `Matter handover awaiting acceptance (${handoverId})`,
      detail: 'A matter handover has been proposed for you to review.',
      href: `/tasks/${taskId}`,
      recordId: taskId,
      matterId: matter.id,
      read: false,
      createdAt: nowIso,
      byId: actor.id,
    };
    await enqueueNotificationInTx(tx, ctx, notification, {
      byId: actor.id,
      tenantConfig: tenantCfg,
      knownMatterIds: [matter.id],
      recipientPerson: elig.recipient,
      accessAlreadyVerified: true,
    });

    // R1082/R1086: Audit logs IDs, roles, outcome only — never handover_note, titles, client or barrier names.
    await appendAuditInTxOrRepo(ctx, [
      {
        recordType: 'matter_handover',
        recordId: handover.id,
        action: 'matter-handover-proposed',
        field: 'status',
        oldValue: null,
        newValue: `proposed (${roleCheck.roles.join(',')})`,
        byId: actor.id,
        at: nowIso,
      },
    ]);

    return { ok: true as const, handover, acceptanceTaskId: taskId };
  });

  if (txOutcome.ok && !hasActiveTenantTransaction(ctx)) {
    await drainNotificationOutboxesBestEffort(ctx, tenantCfg, actor.id);
  }
  return txOutcome;
}

/**
 * Accepts a proposed interactive handover (`S2-06a`, ADR 0046, `R1111`–`R1115`).
 * Lock order: matters -> matter_handovers -> linked records in ascending `id` order.
 */
export async function acceptMatterHandoverRecord(
  ctx: TenantContext,
  input: {
    readonly handoverId: string;
    readonly decisionNote?: string | null;
  },
): Promise<
  | {
      readonly ok: true;
      readonly handover: MatterHandoverRecord;
      readonly items: readonly MatterHandoverItemRecord[];
      readonly matterRowVersion: number;
      readonly warnings: readonly HandoverExternalSyncWarning[];
    }
  | HandoverFailureResult
> {
  const tenantCfg = getActiveTenantConfiguration();
  const [people, teams, rbacConfig] = await Promise.all([
    loadStaffPeople(ctx),
    getHrAndRbacRepository().listAllTeams<Team>(ctx),
    loadEffectiveTenantRbacConfig(ctx),
  ]);
  const actor = people.find((p) => p.id === ctx.actorId) ?? null;
  if (!actor || !actor.isEmployee) {
    return { ok: false, code: 'FORBIDDEN', message: 'You do not have permission to accept this handover.' };
  }

  const handoverRepo = getMatterHandoverRepository();
  const preHandover = await handoverRepo.getHandoverById(ctx, input.handoverId);
  if (!preHandover || !preHandover.matterId || preHandover.toPersonId !== actor.id) {
    return { ok: false, code: 'NOT_FOUND', message: 'Handover proposal not found.' };
  }

  const nowIso = new Date().toISOString();
  const txOutcome = await handoverRepo.withTenantTransaction(ctx, async (tx) => {
    // 1. Lock matter FIRST (`R1111`), reading the full record for SharePoint sync (`R1120`)
    const [fullLockedMatter] = await getMatterRepository().lockMattersForRestrictionRecompute<Matter>(
      ctx,
      { matterIds: [preHandover.matterId!] },
    );
    const previousMatterSnapshot = fullLockedMatter
      ? structuredClone(fullLockedMatter)
      : null;
    const matter = await handoverRepo.lockMatterRowForHandoverInTx(
      tx,
      ctx,
      preHandover.matterId!,
    );
    if (!matter) {
      return { ok: false as const, code: 'NOT_FOUND', message: 'Handover proposal not found.' };
    }
    // 2. Lock handover SECOND (`R1111`)
    const handover = await handoverRepo.getHandoverByIdInTx(tx, ctx, input.handoverId, {
      forUpdate: true,
    });
    if (!handover || handover.toPersonId !== actor.id) {
      return { ok: false as const, code: 'NOT_FOUND', message: 'Handover proposal not found.' };
    }
    if (handover.status !== 'proposed') {
      return {
        ok: false as const,
        code: 'HANDOVER_NOT_OPEN',
        message: 'This handover proposal is no longer open.',
      };
    }

    const cancelStale = async (): Promise<HandoverFailureResult> => {
      // cancelOpenHandoverProposalAndCloseTaskInTx writes the single matter-handover-cancelled audit entry (R1123).
      await handoverRepo.cancelOpenHandoverProposalAndCloseTaskInTx(tx, ctx, {
        handoverId: handover.id,
        actorId: actor.id,
        nowIso,
        decisionNote: HANDOVER_CANCELLED_GENERIC_NOTICE,
      });
      return {
        ok: false,
        code: 'HANDOVER_CANCELLED',
        message: HANDOVER_CANCELLED_GENERIC_NOTICE,
      };
    };

    const { values, practiceAreas, registerTypeMap } = await loadMatterChoiceAndRegisterContextInTx(
      tx,
      ctx,
      tenantCfg,
    );
    if (
      matter.matterNumber.startsWith('DRAFT') ||
      isProspectiveMatterStatus(matter.statusId, values) ||
      isClosedArchivedOrAbortedMatterStatus(matter.statusId, values)
    ) {
      return cancelStale();
    }

    // Recheck selected roles still belong to fromPersonId (`R1075`, `R1090`: fromPersonId MAY be a leaver!)
    for (const roleKey of handover.rolesToTransfer) {
      if (getMatterRoleOwner(matter, roleKey) !== handover.fromPersonId) {
        return cancelStale();
      }
    }

    const matterShape = toMatterAccessShape(matter);
    const recipientPerms = resolvePersonPermissionSet(actor, {
      allPeople: people,
      teams,
      config: { rbac: rbacConfig },
    }).permissions;
    const partyPersonIds = await loadMatterPartyPersonIdsInTx(tx, ctx, matter.id);

    // 3. Lock candidate linked records in ascending ID order & check access (`R1111`, `R1112`)
    const movingCheck = await checkRecipientCanAccessMovingRecordsInTx({
      tx,
      ctx,
      matterId: matter.id,
      fromPersonId: handover.fromPersonId,
      recipientId: actor.id,
      recipient: actor,
      allPeople: people,
      teams,
      rbacConfig,
      recipientPerms,
      registerTypeMap,
      baseBarrierLookup: buildBarrierLookupForMatter(matterShape),
    });

    const elig = await evaluateHandoverRecipientEligibility({
      ctx,
      matter: matterShape,
      recipientId: actor.id,
      fromPersonId: handover.fromPersonId,
      roles: handover.rolesToTransfer,
      allPeople: people,
      teams,
      practiceAreas,
      rbacConfig,
      requireUndertakingManage: movingCheck.hasOpenUndertakings,
      matterPartyPersonIds: partyPersonIds,
      tx,
      suppressAudit: true,
      linkedRecordAccessCheck: () => movingCheck.canAccessAllMovingRecords,
    });
    if (!elig.eligible) {
      return cancelStale();
    }

    // 4. Transfer qualifying linked records in deterministic participant order
    const pCtx: HandoverParticipantContext = {
      tx,
      ctx,
      matter,
      fromPersonId: handover.fromPersonId,
      toPersonId: handover.toPersonId,
      recipient: elig.recipient,
      recipientPerms,
      actorId: actor.id,
      nowIso,
      registerTypeMap,
      allPeople: people,
      teams,
      rbacConfig,
    };

    const taskRes = await HANDOVER_RECORD_PARTICIPANTS[0]!.transferInTx(pCtx);
    const quoteRes = await HANDOVER_RECORD_PARTICIPANTS[1]!.transferInTx(pCtx);
    const kdRes = await HANDOVER_RECORD_PARTICIPANTS[2]!.transferInTx(pCtx);
    const regRes = await HANDOVER_RECORD_PARTICIPANTS[3]!.transferInTx(pCtx);

    // 5. Update matter roles + optional team swap (`R1114`) and bump matters.row_version (`R1111`)
    const nextMatterFields = buildHandoverMatterUpdatedFields({
      matter,
      roles: handover.rolesToTransfer,
      fromPersonId: handover.fromPersonId,
      toPersonId: handover.toPersonId,
      moveTeamMembership: handover.moveTeamMembership,
    });
    const updatedMatterVer = await handoverRepo.updateMatterOwnershipAndBumpVersionInTx(
      tx,
      ctx,
      {
        matterId: matter.id,
        responsiblePartnerId: nextMatterFields.responsiblePartnerId,
        supervisingPartnerId: nextMatterFields.supervisingPartnerId,
        leadFeeEarnerId: nextMatterFields.leadFeeEarnerId,
        openingRecordJson: nextMatterFields.openingRecordJson,
        fieldsJson: nextMatterFields.fieldsJson,
        nowIso,
      },
    );

    // 6. Cancel pending internal outbox rows addressed to outgoing person for moved records (`R1115`)
    const outboxCancelled = await getOutboxRepository().cancelPendingHandoverOutboxItemsInTx(
      tx,
      ctx,
      {
        fromPersonId: handover.fromPersonId,
        matterId: matter.id,
        fromPersonStillOnMatter: nextMatterFields.fromPersonStillOnMatter,
        movedTaskIds: taskRes.movedIds,
        movedQuoteIds: quoteRes.movedIds,
        movedKeyDateIds: kdRes.movedIds,
        movedRegisterRecordIds: regRes.movedIds,
        nowIso,
      },
    );

    const ledgerInputs: HandoverParticipantItemInput[] = [
      ...handover.rolesToTransfer.map((roleKey) => ({
        recordType: 'matter' as const,
        recordId: matter.id,
        fieldKey: HANDOVER_ROLE_FIELD_MAP[roleKey].fieldKey,
        outcome: 'moved' as const,
      })),
      ...taskRes.items,
      ...quoteRes.items,
      ...kdRes.items,
      ...regRes.items,
      ...outboxCancelled.cancelledEmailIds.map((id) => ({
        recordType: 'outbox_email' as const,
        recordId: id,
        fieldKey: 'status',
        outcome: 'cancelled_outbox' as const,
      })),
      ...outboxCancelled.cancelledTeamsIds.map((id) => ({
        recordType: 'outbox_teams' as const,
        recordId: id,
        fieldKey: 'status',
        outcome: 'cancelled_outbox' as const,
      })),
    ];

    const insertedItems = await handoverRepo.insertHandoverItemsInTx(
      tx,
      ctx,
      handover.id,
      ledgerInputs,
    );

    const accepted = await handoverRepo.updateHandoverInTx(tx, ctx, {
      handoverId: handover.id,
      expectedRowVersion: handover.rowVersion,
      status: 'accepted',
      decidedById: actor.id,
      decidedAt: nowIso,
      decisionNote: input.decisionNote?.trim() || null,
      nowIso,
    });

    await handoverRepo.closeHandoverAcceptTaskInTx(tx, ctx, {
      taskId: handover.acceptanceTaskId,
      outcome: 'Done',
      actorId: actor.id,
      nowIso,
    });

    // R1117: Never return hidden ledger items (e.g. flagged_manual registers the accepting user cannot view)
    const visibleAcceptedItems = await filterVisibleHandoverItemsInTx({
      tx,
      ctx,
      items: insertedItems,
      viewerId: actor.id,
      viewer: actor,
      viewerPerms: recipientPerms,
      registerTypeMap,
      allPeople: people,
      teams,
      rbacConfig,
    });

    await appendAuditInTxOrRepo(ctx, [
      {
        recordType: 'matter_handover',
        recordId: handover.id,
        action: 'matter-handover-accepted',
        field: 'status',
        oldValue: 'proposed',
        newValue: `accepted (${handover.rolesToTransfer.join(',')})`,
        byId: actor.id,
        at: nowIso,
      },
    ]);

    return {
      ok: true as const,
      handover: accepted,
      items: visibleAcceptedItems,
      matterRowVersion: updatedMatterVer.rowVersion,
      previousMatter: previousMatterSnapshot,
      recipientHasRestrictedAccess: recipientPerms.has('matter:restricted:access'),
    };
  });

  if (!txOutcome.ok) return txOutcome;

  // Post-commit external syncs: reload full saved matter (`R1120`, `R1129`); failures never undo the handover
  const warnings: HandoverExternalSyncWarning[] = [];
  if (!hasActiveTenantTransaction(ctx)) {
    const matterId = txOutcome.handover.matterId!;
    try {
      const reloadedNextMatter = await getMatterRepository().getMatterById<Matter>(
        ctx,
        matterId,
        {
          viewerUserId: actor.id,
          hasRestrictedMatterAccess: txOutcome.recipientHasRestrictedAccess,
        },
      );
      if (reloadedNextMatter) {
        const spRes = await syncMatterLifecycleOnSaveSync({
          matter: reloadedNextMatter,
          ...(txOutcome.previousMatter
            ? { previousMatter: txOutcome.previousMatter }
            : {}),
          userId: actor.id,
          correlationId: ctx.correlationId,
        });
        if (!spRes.ok) {
          warnings.push({
            kind: 'sharepoint',
            code: spRes.errorCode ?? 'sharepoint_sync_failed',
          });
        }
      } else {
        // R1129: Never silently skip SharePoint sync when post-commit reload returns null.
        warnings.push({
          kind: 'sharepoint',
          code: 'sharepoint_sync_reload_failed',
        });
        emitTenantTelemetryEvent({
          eventName: 'matter_handover.sharepoint_sync_reload_failed',
          tenantId: ctx.tenantId,
          correlationId: await resolveCurrentRequestCorrelationId(ctx.correlationId),
          severity: 'warn',
          properties: {
            handoverId: txOutcome.handover.id,
            matterId,
            code: 'sharepoint_sync_reload_failed',
          },
        });
      }
    } catch (err) {
      warnings.push({
        kind: 'sharepoint',
        code: (err as { code?: string })?.code ?? 'sharepoint_sync_failed',
      });
      emitTenantTelemetryEvent({
        eventName: 'matter_handover.sharepoint_sync_failed',
        tenantId: ctx.tenantId,
        correlationId: await resolveCurrentRequestCorrelationId(ctx.correlationId),
        severity: 'warn',
        properties: {
          handoverId: txOutcome.handover.id,
          matterId,
          code: (err as { code?: string })?.code ?? 'sharepoint_sync_failed',
        },
      });
    }

    try {
      const calRes = await syncKeyDateCalendarsForMatterIds(ctx, [matterId], {
        nowIso,
      });
      if (calRes.calendarSyncWarning) {
        warnings.push({ kind: 'calendar', code: 'calendar_sync_failed' });
      }
    } catch (err) {
      warnings.push({
        kind: 'calendar',
        code: (err as { code?: string })?.code ?? 'calendar_sync_failed',
      });
      emitTenantTelemetryEvent({
        eventName: 'matter_handover.calendar_sync_failed',
        tenantId: ctx.tenantId,
        correlationId: await resolveCurrentRequestCorrelationId(ctx.correlationId),
        severity: 'warn',
        properties: {
          handoverId: txOutcome.handover.id,
          matterId,
          code: (err as { code?: string })?.code ?? 'calendar_sync_failed',
        },
      });
    }
  }

  return {
    ok: true,
    handover: txOutcome.handover,
    items: txOutcome.items,
    matterRowVersion: txOutcome.matterRowVersion,
    warnings,
  };
}

export async function declineMatterHandoverRecord(
  ctx: TenantContext,
  input: { readonly handoverId: string; readonly decisionNote?: string | null },
): Promise<{ readonly ok: true; readonly handover: MatterHandoverRecord } | HandoverFailureResult> {
  const tenantCfg = getActiveTenantConfiguration();
  const [people, teams, rbacConfig] = await Promise.all([
    loadStaffPeople(ctx),
    getHrAndRbacRepository().listAllTeams<Team>(ctx),
    loadEffectiveTenantRbacConfig(ctx),
  ]);
  const actor = people.find((p) => p.id === ctx.actorId) ?? null;
  const handoverRepo = getMatterHandoverRepository();
  const pre = await handoverRepo.getHandoverById(ctx, input.handoverId);
  if (!pre || !pre.matterId || pre.toPersonId !== ctx.actorId) {
    return { ok: false, code: 'NOT_FOUND', message: 'Handover proposal not found.' };
  }
  const nowIso = new Date().toISOString();
  return handoverRepo.withTenantTransaction(ctx, async (tx) => {
    const matter = await handoverRepo.lockMatterRowForHandoverInTx(tx, ctx, pre.matterId!);
    if (!matter) return { ok: false as const, code: 'NOT_FOUND', message: 'Handover proposal not found.' };
    const locked = await handoverRepo.getHandoverByIdInTx(tx, ctx, input.handoverId, { forUpdate: true });
    if (!locked || locked.toPersonId !== ctx.actorId) {
      return { ok: false as const, code: 'NOT_FOUND', message: 'Handover proposal not found.' };
    }
    if (locked.status !== 'proposed') {
      return { ok: false as const, code: 'HANDOVER_NOT_OPEN', message: 'This handover proposal is no longer open.' };
    }
    const matterShape = toMatterAccessShape(matter);
    const barrierCtx = await hydrateViewerBarrierContextInTx(
      tx,
      ctx,
      ctx.actorId,
      buildBarrierLookupForMatter(matterShape),
    );
    if (
      !actor ||
      !canPersonAccessMatter(
        matterShape,
        ctx.actorId,
        actor,
        { allPeople: people, teams, config: { rbac: rbacConfig } },
        barrierCtx,
      )
    ) {
      await handoverRepo.cancelOpenHandoverProposalAndCloseTaskInTx(tx, ctx, {
        handoverId: locked.id,
        actorId: ctx.actorId,
        nowIso,
        decisionNote: HANDOVER_CANCELLED_GENERIC_NOTICE,
      });
      return {
        ok: false as const,
        code: 'HANDOVER_CANCELLED',
        message: HANDOVER_CANCELLED_GENERIC_NOTICE,
      };
    }
    const declined = await handoverRepo.updateHandoverInTx(tx, ctx, {
      handoverId: locked.id,
      expectedRowVersion: locked.rowVersion,
      status: 'declined',
      decidedById: ctx.actorId,
      decidedAt: nowIso,
      decisionNote: input.decisionNote?.trim() || null,
      nowIso,
    });
    await handoverRepo.closeHandoverAcceptTaskInTx(tx, ctx, {
      taskId: locked.acceptanceTaskId,
      outcome: 'Cancelled',
      actorId: ctx.actorId,
      nowIso,
    });
    await appendAuditInTxOrRepo(ctx, [
      {
        recordType: 'matter_handover',
        recordId: locked.id,
        action: 'matter-handover-declined',
        field: 'status',
        oldValue: 'proposed',
        newValue: 'declined',
        byId: ctx.actorId,
        at: nowIso,
      },
    ]);
    return { ok: true as const, handover: declined };
  });
}

export async function withdrawMatterHandoverRecord(
  ctx: TenantContext,
  input: { readonly handoverId: string; readonly decisionNote?: string | null },
): Promise<{ readonly ok: true; readonly handover: MatterHandoverRecord } | HandoverFailureResult> {
  const tenantCfg = getActiveTenantConfiguration();
  const [people, teams, rbacConfig] = await Promise.all([
    loadStaffPeople(ctx),
    getHrAndRbacRepository().listAllTeams<Team>(ctx),
    loadEffectiveTenantRbacConfig(ctx),
  ]);
  const actor = people.find((p) => p.id === ctx.actorId) ?? null;
  if (
    !actor ||
    !hasPersonPermission(actor, 'matter:reassign_ownership', {
      allPeople: people,
      teams,
      config: { rbac: rbacConfig },
    })
  ) {
    return {
      ok: false,
      code: 'FORBIDDEN',
      message: 'You do not have permission (matter:reassign_ownership) to withdraw this handover.',
    };
  }
  const handoverRepo = getMatterHandoverRepository();
  const pre = await handoverRepo.getHandoverById(ctx, input.handoverId);
  if (!pre || !pre.matterId) {
    return { ok: false, code: 'NOT_FOUND', message: 'Handover proposal not found.' };
  }
  const nowIso = new Date().toISOString();
  return handoverRepo.withTenantTransaction(ctx, async (tx) => {
    const matter = await handoverRepo.lockMatterRowForHandoverInTx(tx, ctx, pre.matterId!);
    if (!matter) return { ok: false as const, code: 'NOT_FOUND', message: 'Handover proposal not found.' };
    const matterShape = toMatterAccessShape(matter);
    const barrierCtx = await hydrateViewerBarrierContextInTx(
      tx,
      ctx,
      actor.id,
      buildBarrierLookupForMatter(matterShape),
    );
    if (
      !canPersonAccessMatter(
        matterShape,
        actor.id,
        actor,
        { allPeople: people, teams, config: { rbac: rbacConfig } },
        barrierCtx,
      )
    ) {
      return { ok: false as const, code: 'NOT_FOUND', message: 'Handover proposal not found.' };
    }
    const locked = await handoverRepo.getHandoverByIdInTx(tx, ctx, input.handoverId, { forUpdate: true });
    if (!locked || locked.status !== 'proposed') {
      return { ok: false as const, code: 'HANDOVER_NOT_OPEN', message: 'This handover proposal is no longer open.' };
    }
    const withdrawn = await handoverRepo.updateHandoverInTx(tx, ctx, {
      handoverId: locked.id,
      expectedRowVersion: locked.rowVersion,
      status: 'withdrawn',
      decidedById: ctx.actorId,
      decidedAt: nowIso,
      decisionNote: input.decisionNote?.trim() || null,
      nowIso,
    });
    await handoverRepo.closeHandoverAcceptTaskInTx(tx, ctx, {
      taskId: locked.acceptanceTaskId,
      outcome: 'Cancelled',
      actorId: ctx.actorId,
      nowIso,
    });
    await appendAuditInTxOrRepo(ctx, [
      {
        recordType: 'matter_handover',
        recordId: locked.id,
        action: 'matter-handover-withdrawn',
        field: 'status',
        oldValue: 'proposed',
        newValue: 'withdrawn',
        byId: ctx.actorId,
        at: nowIso,
      },
    ]);
    return { ok: true as const, handover: withdrawn };
  });
}

async function filterVisibleTaskIdsInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly taskIds: readonly string[];
  readonly viewerId: string;
  readonly viewer: Person | null;
  readonly allPeople: readonly Person[];
  readonly teams: readonly Team[];
  readonly rbacConfig: RbacConfiguration | null;
}): Promise<Set<string>> {
  const visible = new Set<string>();
  const uniqueIds = Array.from(new Set(params.taskIds.filter(Boolean)));
  if (uniqueIds.length === 0) return visible;

  const taskRes = await params.tx.query<{
    tenant_id: string;
    id: string;
    auto_trigger: string | null;
    assigned_person_id: string | null;
    assigned_person_ids_json: unknown;
    linked_records_json: unknown;
    profile_json: unknown;
  }>(
    `SELECT tenant_id, id, auto_trigger, assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json
       FROM public.tasks
      WHERE tenant_id = $1 AND id = ANY($2::text[])`,
    [params.ctx.tenantId, uniqueIds],
  );
  const tlrRes = await params.tx.query<{
    tenant_id: string;
    task_id: string;
    record_type: string;
    record_id: string;
  }>(
    `SELECT tenant_id, task_id, record_type, record_id
       FROM public.task_linked_records
      WHERE tenant_id = $1 AND task_id = ANY($2::text[])`,
    [params.ctx.tenantId, uniqueIds],
  );

  const linksByTask = new Map<string, Array<{ recordType: string; recordId: string }>>();
  const matterIds = new Set<string>();
  const personIds = new Set<string>();
  const orgIds = new Set<string>();
  const docIds = new Set<string>();
  const enquiryIds = new Set<string>();
  const quoteIds = new Set<string>();

  const pushLink = (taskId: string, rt: string, rid: string) => {
    const cleanRt = rt.trim();
    const cleanRid = rid.trim();
    if (!cleanRt || !cleanRid) return;
    const arr = linksByTask.get(taskId) ?? [];
    arr.push({ recordType: cleanRt, recordId: cleanRid });
    linksByTask.set(taskId, arr);
    if (cleanRt === 'matter') matterIds.add(cleanRid);
    else if (cleanRt === 'person') personIds.add(cleanRid);
    else if (cleanRt === 'organisation') orgIds.add(cleanRid);
    else if (cleanRt === 'document') docIds.add(cleanRid);
    else if (cleanRt === 'enquiry') enquiryIds.add(cleanRid);
    else if (cleanRt === 'quote') quoteIds.add(cleanRid);
  };

  const hiddenAssigneeOnlyReviewTaskIds = new Set<string>();
  for (const row of taskRes.rows) {
    if (row.tenant_id !== params.ctx.tenantId) {
      const err = new Error('TENANCY_FORGERY_DETECTED') as Error & { code: string };
      err.code = 'TENANCY_FORGERY_DETECTED';
      throw err;
    }
    const profileObj =
      row.profile_json && typeof row.profile_json === 'object' && !Array.isArray(row.profile_json)
        ? (row.profile_json as Record<string, unknown>)
        : null;
    const effectiveTrigger =
      row.auto_trigger ??
      (typeof profileObj?.autoTrigger === 'string' ? profileObj.autoTrigger : null);
    if (isAssigneeOnlyReviewTaskTrigger(effectiveTrigger)) {
      const assignedIds = Array.isArray(row.assigned_person_ids_json)
        ? row.assigned_person_ids_json.filter((v): v is string => typeof v === 'string')
        : [];
      const isAssigned =
        row.assigned_person_id === params.viewerId ||
        assignedIds.includes(params.viewerId);
      if (!isAssigned) {
        hiddenAssigneeOnlyReviewTaskIds.add(row.id);
      }
    }
    if (!linksByTask.has(row.id)) linksByTask.set(row.id, []);
    if (Array.isArray(row.linked_records_json)) {
      for (const lr of row.linked_records_json) {
        if (lr && typeof lr === 'object' && !Array.isArray(lr)) {
          const rt = (lr as { recordType?: unknown }).recordType;
          const rid = (lr as { recordId?: unknown }).recordId;
          if (typeof rt === 'string' && typeof rid === 'string') {
            pushLink(row.id, rt, rid);
          }
        }
      }
    }
  }
  for (const row of tlrRes.rows) {
    if (row.tenant_id !== params.ctx.tenantId) {
      const err = new Error('TENANCY_FORGERY_DETECTED') as Error & { code: string };
      err.code = 'TENANCY_FORGERY_DETECTED';
      throw err;
    }
    pushLink(row.task_id, row.record_type, row.record_id);
  }

  // Also check quote client links for any quote linked to a task
  const quoteMetaById = new Map<string, { personId: string | null; orgId: string | null }>();
  if (quoteIds.size > 0) {
    const qRes = await params.tx.query<{
      tenant_id: string;
      id: string;
      client_person_id: string | null;
      client_organisation_id: string | null;
    }>(
      `SELECT tenant_id, id, client_person_id, client_organisation_id
         FROM public.quotes
        WHERE tenant_id = $1 AND id = ANY($2::text[])`,
      [params.ctx.tenantId, Array.from(quoteIds)],
    );
    for (const row of qRes.rows) {
      if (row.tenant_id !== params.ctx.tenantId) {
        const err = new Error('TENANCY_FORGERY_DETECTED') as Error & { code: string };
        err.code = 'TENANCY_FORGERY_DETECTED';
        throw err;
      }
      quoteMetaById.set(row.id, {
        personId: row.client_person_id,
        orgId: row.client_organisation_id,
      });
      if (row.client_person_id) personIds.add(row.client_person_id);
      if (row.client_organisation_id) orgIds.add(row.client_organisation_id);
    }
  }

    const enqMetaById = new Map<
      string,
      { personId: string | null; orgId: string | null; referrerId: string | null }
    >();
    if (enquiryIds.size > 0) {
      const eRes = await params.tx.query<{
        tenant_id: string;
        id: string;
        linked_person_id: string | null;
        linked_organisation_id: string | null;
        referrer_person_id: string | null;
      }>(
        `SELECT tenant_id, id, linked_person_id, linked_organisation_id, referrer_person_id
           FROM public.enquiries
          WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [params.ctx.tenantId, Array.from(enquiryIds)],
      );
      for (const row of eRes.rows) {
        if (row.tenant_id !== params.ctx.tenantId) {
          const err = new Error('TENANCY_FORGERY_DETECTED') as Error & { code: string };
          err.code = 'TENANCY_FORGERY_DETECTED';
          throw err;
        }
        enqMetaById.set(row.id, {
          personId: row.linked_person_id,
          orgId: row.linked_organisation_id,
          referrerId: row.referrer_person_id,
        });
        if (row.linked_person_id) personIds.add(row.linked_person_id);
        if (row.linked_organisation_id) orgIds.add(row.linked_organisation_id);
        if (row.referrer_person_id) personIds.add(row.referrer_person_id);
      }
    }

  const barrierCtx =
    matterIds.size > 0 ||
    personIds.size > 0 ||
    orgIds.size > 0 ||
    docIds.size > 0
      ? await hydrateViewerBarrierContextInTx(params.tx, params.ctx, params.viewerId, {
          ...(matterIds.size > 0 ? { matterIds: Array.from(matterIds) } : {}),
          ...(personIds.size > 0 ? { personIds: Array.from(personIds) } : {}),
          ...(orgIds.size > 0 ? { organisationIds: Array.from(orgIds) } : {}),
          ...(docIds.size > 0 ? { documentIds: Array.from(docIds) } : {}),
        })
      : null;

  const handoverRepo = getMatterHandoverRepository();
  const matterShapeCache = new Map<string, ReturnType<typeof toMatterAccessShape> | null>();
  for (const mId of matterIds) {
    const locked = await handoverRepo.lockMatterRowForHandoverInTx(params.tx, params.ctx, mId, {
      forUpdate: false,
    });
    matterShapeCache.set(mId, locked ? toMatterAccessShape(locked) : null);
  }

  for (const taskId of uniqueIds) {
    if (hiddenAssigneeOnlyReviewTaskIds.has(taskId)) continue;
    const links = linksByTask.get(taskId) ?? [];
    let allowed = true;
    for (const lr of links) {
      if (
        barrierCtx &&
        (lr.recordType === 'matter' ||
          lr.recordType === 'person' ||
          lr.recordType === 'organisation' ||
          lr.recordType === 'document') &&
        !canPersonAccessBarrierTarget(lr.recordType, lr.recordId, params.viewerId, barrierCtx)
      ) {
        allowed = false;
        break;
      }
      if (lr.recordType === 'matter' && barrierCtx && params.viewer && params.rbacConfig) {
        const shape = matterShapeCache.get(lr.recordId);
        if (
          shape &&
          !canPersonAccessMatter(
            shape,
            params.viewerId,
            params.viewer,
            {
              allPeople: [...params.allPeople],
              teams: [...params.teams],
              config: { rbac: params.rbacConfig },
            },
            barrierCtx,
          )
        ) {
          allowed = false;
          break;
        }
      }
      if (lr.recordType === 'enquiry' && barrierCtx) {
        const eMeta = enqMetaById.get(lr.recordId);
        if (
          (eMeta?.personId &&
            !canPersonAccessBarrierTarget('person', eMeta.personId, params.viewerId, barrierCtx)) ||
          (eMeta?.orgId &&
            !canPersonAccessBarrierTarget('organisation', eMeta.orgId, params.viewerId, barrierCtx)) ||
          (eMeta?.referrerId &&
            !canPersonAccessBarrierTarget('person', eMeta.referrerId, params.viewerId, barrierCtx))
        ) {
          allowed = false;
          break;
        }
      }
      if (lr.recordType === 'quote' && barrierCtx) {
        const qMeta = quoteMetaById.get(lr.recordId);
        if (
          qMeta?.personId &&
          !canPersonAccessBarrierTarget('person', qMeta.personId, params.viewerId, barrierCtx)
        ) {
          allowed = false;
          break;
        }
        if (
          qMeta?.orgId &&
          !canPersonAccessBarrierTarget('organisation', qMeta.orgId, params.viewerId, barrierCtx)
        ) {
          allowed = false;
          break;
        }
      }
    }
    if (allowed) visible.add(taskId);
  }
  return visible;
}

async function filterVisibleQuoteIdsInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly quoteIds: readonly string[];
  readonly viewerId: string;
  readonly viewerPerms?: ReadonlySet<PermissionKey>;
  readonly allPeople?: readonly Person[];
  readonly teams?: readonly Team[];
  readonly rbacConfig?: RbacConfiguration | null;
}): Promise<Set<string>> {
  const visible = new Set<string>();
  const uniqueIds = Array.from(new Set(params.quoteIds.filter(Boolean)));
  if (uniqueIds.length === 0) return visible;
  const quoteMetaById = new Map<
    string,
    {
      personId: string | null;
      organisationId: string | null;
      matterId: string | null;
      enquiryId: string | null;
    }
  >();
  const personIds = new Set<string>();
  const orgIds = new Set<string>();
  const matterIds = new Set<string>();
  const enquiryIds = new Set<string>();
  const res = await params.tx.query<{
    tenant_id: string;
    id: string;
    client_person_id: string | null;
    client_organisation_id: string | null;
    converted_matter_id: string | null;
    source_enquiry_id: string | null;
  }>(
    `SELECT tenant_id, id, client_person_id, client_organisation_id, converted_matter_id, source_enquiry_id
       FROM public.quotes
      WHERE tenant_id = $1 AND id = ANY($2::text[])`,
    [params.ctx.tenantId, uniqueIds],
  );
  for (const row of res.rows) {
    if (row.tenant_id !== params.ctx.tenantId) {
      const err = new Error('TENANCY_FORGERY_DETECTED') as Error & { code: string };
      err.code = 'TENANCY_FORGERY_DETECTED';
      throw err;
    }
    quoteMetaById.set(row.id, {
      personId: row.client_person_id,
      organisationId: row.client_organisation_id,
      matterId: row.converted_matter_id,
      enquiryId: row.source_enquiry_id,
    });
    if (row.client_person_id) personIds.add(row.client_person_id);
    if (row.client_organisation_id) orgIds.add(row.client_organisation_id);
    if (row.converted_matter_id) matterIds.add(row.converted_matter_id);
    if (row.source_enquiry_id) enquiryIds.add(row.source_enquiry_id);
  }
  const visibleMatterIds =
    matterIds.size > 0
      ? await filterVisibleMatterIdsInTx({
          tx: params.tx,
          ctx: params.ctx,
          matterIds: Array.from(matterIds),
          viewerId: params.viewerId,
          viewerPerms: params.viewerPerms,
        })
      : new Set<string>();
  const visibleEnquiryIds =
    enquiryIds.size > 0
      ? await filterVisibleEnquiryIdsInTx({
          tx: params.tx,
          ctx: params.ctx,
          enquiryIds: Array.from(enquiryIds),
          viewerId: params.viewerId,
          viewerPerms: params.viewerPerms,
        })
      : new Set<string>();
  const barrierCtx =
    personIds.size > 0 || orgIds.size > 0
      ? await hydrateViewerBarrierContextInTx(params.tx, params.ctx, params.viewerId, {
          personIds: Array.from(personIds),
          organisationIds: Array.from(orgIds),
        })
      : null;
  for (const qId of uniqueIds) {
    const meta = quoteMetaById.get(qId);
    if (!meta) continue;
    if (meta.matterId && !visibleMatterIds.has(meta.matterId)) continue;
    if (meta.enquiryId && !visibleEnquiryIds.has(meta.enquiryId)) continue;
    if (
      barrierCtx &&
      meta.personId &&
      !canPersonAccessBarrierTarget('person', meta.personId, params.viewerId, barrierCtx)
    ) {
      continue;
    }
    if (
      barrierCtx &&
      meta.organisationId &&
      !canPersonAccessBarrierTarget('organisation', meta.organisationId, params.viewerId, barrierCtx)
    ) {
      continue;
    }
    visible.add(qId);
  }
  return visible;
}

async function filterVisibleMatterIdsInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly matterIds: readonly string[];
  readonly viewerId: string;
  readonly viewerPerms?: ReadonlySet<PermissionKey>;
}): Promise<Set<string>> {
  const visible = new Set<string>();
  const uniqueIds = Array.from(new Set(params.matterIds.filter(Boolean)));
  if (uniqueIds.length === 0) return visible;
  const rows = await params.tx.query<{
    tenant_id: string;
    id: string;
    client_id: string | null;
    additional_client_ids_json: unknown;
    practice_area_id: string | null;
    is_staff_matter: boolean;
    has_ethical_wall: boolean;
    restricted_access_user_ids_json: unknown;
    responsible_partner_id: string | null;
    supervisor_id: string | null;
    responsible_fee_earner_id: string | null;
    opening_record_json: unknown;
  }>(
    `SELECT tenant_id, id, client_id, additional_client_ids_json, practice_area_id,
            is_staff_matter, has_ethical_wall, restricted_access_user_ids_json,
            responsible_partner_id, supervisor_id, responsible_fee_earner_id, opening_record_json
       FROM public.matters
      WHERE tenant_id = $1 AND id = ANY($2::text[])`,
    [params.ctx.tenantId, uniqueIds],
  );
  const matterRows = new Map<string, (typeof rows.rows)[number]>();
  const personClientIds = new Set<string>();
  const orgClientIds = new Set<string>();
  for (const r of rows.rows) {
    if (r.tenant_id !== params.ctx.tenantId) {
      const err = new Error('TENANCY_FORGERY_DETECTED') as Error & { code: string };
      err.code = 'TENANCY_FORGERY_DETECTED';
      throw err;
    }
    matterRows.set(r.id, r);
    const addIds = Array.isArray(r.additional_client_ids_json)
      ? (r.additional_client_ids_json as string[])
      : [];
    for (const cid of [r.client_id, ...addIds]) {
      if (!cid) continue;
      if (cid.startsWith('P-')) personClientIds.add(cid);
      else orgClientIds.add(cid);
    }
  }
  const barrierCtx = await hydrateViewerBarrierContextInTx(
    params.tx,
    params.ctx,
    params.viewerId,
    {
      matterIds: uniqueIds,
      ...(personClientIds.size > 0 ? { personIds: Array.from(personClientIds) } : {}),
      ...(orgClientIds.size > 0 ? { organisationIds: Array.from(orgClientIds) } : {}),
    },
  );
  const hasRestrictedPerm = Boolean(params.viewerPerms?.has('matter:restricted:access'));
  for (const mId of uniqueIds) {
    const r = matterRows.get(mId);
    if (!r) continue;
    const addIds = Array.isArray(r.additional_client_ids_json)
      ? (r.additional_client_ids_json as string[])
      : [];
    const opening =
      r.opening_record_json && typeof r.opening_record_json === 'object'
        ? (r.opening_record_json as Record<string, unknown>)
        : {};
    const teamMemberIds = Array.isArray(opening.teamMemberIds)
      ? (opening.teamMemberIds as string[])
      : [];
    const restrictedIds =
      opening.hasRestrictedAccessUserIds === true &&
      Array.isArray(opening.restrictedAccessUserIdsFallback)
        ? (opening.restrictedAccessUserIdsFallback as string[])
        : Array.isArray(r.restricted_access_user_ids_json)
          ? (r.restricted_access_user_ids_json as string[])
          : [];
    if (
      !canPersonAccessBarrierTarget('matter', mId, params.viewerId, barrierCtx)
    ) {
      continue;
    }
    let clientBlocked = false;
    for (const cid of [r.client_id, ...addIds]) {
      if (!cid) continue;
      const tType = cid.startsWith('P-') ? 'person' : 'organisation';
      if (!canPersonAccessBarrierTarget(tType, cid, params.viewerId, barrierCtx)) {
        clientBlocked = true;
        break;
      }
    }
    if (clientBlocked) continue;
    const isRestricted = Boolean(r.is_staff_matter) || restrictedIds.length > 0;
    if (isRestricted && !hasRestrictedPerm) {
      const allowed =
        restrictedIds.length > 0
          ? restrictedIds.includes(params.viewerId)
          : r.responsible_partner_id === params.viewerId ||
            r.supervisor_id === params.viewerId ||
            r.responsible_fee_earner_id === params.viewerId ||
            teamMemberIds.includes(params.viewerId);
      if (!allowed) continue;
    }
    visible.add(mId);
  }
  return visible;
}

async function filterVisibleEnquiryIdsInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly enquiryIds: readonly string[];
  readonly viewerId: string;
  readonly viewerPerms?: ReadonlySet<PermissionKey>;
}): Promise<Set<string>> {
  const visible = new Set<string>();
  const uniqueIds = Array.from(new Set(params.enquiryIds.filter(Boolean)));
  if (uniqueIds.length === 0) return visible;
  const res = await params.tx.query<{
    tenant_id: string;
    id: string;
    converted_matter_id: string | null;
    linked_person_id: string | null;
    linked_organisation_id: string | null;
    referrer_person_id: string | null;
    referred_to_organisation_id: string | null;
  }>(
    `SELECT tenant_id, id, converted_matter_id, linked_person_id, linked_organisation_id,
            referrer_person_id, referred_to_organisation_id
       FROM public.enquiries
      WHERE tenant_id = $1 AND id = ANY($2::text[])`,
    [params.ctx.tenantId, uniqueIds],
  );
  const enqById = new Map<string, (typeof res.rows)[number]>();
  const matterIds = new Set<string>();
  const personIds = new Set<string>();
  const orgIds = new Set<string>();
  for (const r of res.rows) {
    if (r.tenant_id !== params.ctx.tenantId) {
      const err = new Error('TENANCY_FORGERY_DETECTED') as Error & { code: string };
      err.code = 'TENANCY_FORGERY_DETECTED';
      throw err;
    }
    enqById.set(r.id, r);
    if (r.converted_matter_id) matterIds.add(r.converted_matter_id);
    if (r.linked_person_id) personIds.add(r.linked_person_id);
    if (r.referrer_person_id) personIds.add(r.referrer_person_id);
    if (r.linked_organisation_id) orgIds.add(r.linked_organisation_id);
    if (r.referred_to_organisation_id) orgIds.add(r.referred_to_organisation_id);
  }
  const visibleMatters =
    matterIds.size > 0
      ? await filterVisibleMatterIdsInTx({
          tx: params.tx,
          ctx: params.ctx,
          matterIds: Array.from(matterIds),
          viewerId: params.viewerId,
          viewerPerms: params.viewerPerms,
        })
      : new Set<string>();
  const barrierCtx =
    personIds.size > 0 || orgIds.size > 0
      ? await hydrateViewerBarrierContextInTx(params.tx, params.ctx, params.viewerId, {
          personIds: Array.from(personIds),
          organisationIds: Array.from(orgIds),
        })
      : null;
  for (const eId of uniqueIds) {
    const r = enqById.get(eId);
    if (!r) continue;
    if (r.converted_matter_id && !visibleMatters.has(r.converted_matter_id)) continue;
    if (barrierCtx) {
      if (r.linked_person_id && !canPersonAccessBarrierTarget('person', r.linked_person_id, params.viewerId, barrierCtx)) continue;
      if (r.referrer_person_id && !canPersonAccessBarrierTarget('person', r.referrer_person_id, params.viewerId, barrierCtx)) continue;
      if (r.linked_organisation_id && !canPersonAccessBarrierTarget('organisation', r.linked_organisation_id, params.viewerId, barrierCtx)) continue;
      if (r.referred_to_organisation_id && !canPersonAccessBarrierTarget('organisation', r.referred_to_organisation_id, params.viewerId, barrierCtx)) continue;
    }
    visible.add(eId);
  }
  return visible;
}

async function filterVisibleKeyDateIdsInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly keyDateIds: readonly string[];
  readonly viewerId: string;
  readonly viewerPerms?: ReadonlySet<PermissionKey>;
}): Promise<Set<string>> {
  const visible = new Set<string>();
  const uniqueIds = Array.from(new Set(params.keyDateIds.filter(Boolean)));
  if (uniqueIds.length === 0) return visible;
  const res = await params.tx.query<{
    tenant_id: string;
    id: string;
    matter_id: string | null;
    enquiry_id: string | null;
  }>(
    `SELECT tenant_id, id, matter_id, enquiry_id
       FROM public.key_dates
      WHERE tenant_id = $1 AND id = ANY($2::text[])`,
    [params.ctx.tenantId, uniqueIds],
  );
  const kdById = new Map<string, (typeof res.rows)[number]>();
  const matterIds = new Set<string>();
  const enquiryIds = new Set<string>();
  for (const r of res.rows) {
    if (r.tenant_id !== params.ctx.tenantId) {
      const err = new Error('TENANCY_FORGERY_DETECTED') as Error & { code: string };
      err.code = 'TENANCY_FORGERY_DETECTED';
      throw err;
    }
    kdById.set(r.id, r);
    if (r.matter_id) matterIds.add(r.matter_id);
    if (r.enquiry_id) enquiryIds.add(r.enquiry_id);
  }
  const visibleMatters =
    matterIds.size > 0
      ? await filterVisibleMatterIdsInTx({
          tx: params.tx,
          ctx: params.ctx,
          matterIds: Array.from(matterIds),
          viewerId: params.viewerId,
          viewerPerms: params.viewerPerms,
        })
      : new Set<string>();
  const visibleEnquiries =
    enquiryIds.size > 0
      ? await filterVisibleEnquiryIdsInTx({
          tx: params.tx,
          ctx: params.ctx,
          enquiryIds: Array.from(enquiryIds),
          viewerId: params.viewerId,
          viewerPerms: params.viewerPerms,
        })
      : new Set<string>();
  for (const kdId of uniqueIds) {
    const r = kdById.get(kdId);
    if (!r) continue;
    if (r.matter_id && !visibleMatters.has(r.matter_id)) continue;
    if (r.enquiry_id && !visibleEnquiries.has(r.enquiry_id)) continue;
    visible.add(kdId);
  }
  return visible;
}

async function filterVisibleOutboxIdsInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly table: 'email_outbox' | 'teams_activity_outbox';
  readonly outboxIds: readonly string[];
  readonly viewerId: string;
  readonly viewerPerms?: ReadonlySet<PermissionKey>;
}): Promise<Set<string>> {
  const visible = new Set<string>();
  const uniqueIds = Array.from(new Set(params.outboxIds.filter(Boolean)));
  if (uniqueIds.length === 0) return visible;
  const res = await params.tx.query<{
    tenant_id: string;
    id: string;
    matter_id: string | null;
    quote_id: string | null;
    enquiry_id: string | null;
    related_matter_ids_json: unknown;
    target_person_id: string | null;
    target_organisation_id: string | null;
  }>(
    `SELECT tenant_id, id, matter_id, quote_id, enquiry_id, related_matter_ids_json, target_person_id, target_organisation_id
       FROM public.${params.table}
      WHERE tenant_id = $1 AND id = ANY($2::text[])`,
    [params.ctx.tenantId, uniqueIds],
  );
  const byId = new Map<string, (typeof res.rows)[number]>();
  const matterIds = new Set<string>();
  const quoteIds = new Set<string>();
  const enquiryIds = new Set<string>();
  const personIds = new Set<string>();
  const orgIds = new Set<string>();
  for (const r of res.rows) {
    if (r.tenant_id !== params.ctx.tenantId) {
      const err = new Error('TENANCY_FORGERY_DETECTED') as Error & { code: string };
      err.code = 'TENANCY_FORGERY_DETECTED';
      throw err;
    }
    byId.set(r.id, r);
    if (r.matter_id) matterIds.add(r.matter_id);
    if (Array.isArray(r.related_matter_ids_json)) {
      for (const mid of r.related_matter_ids_json) {
        if (typeof mid === 'string' && mid.trim()) matterIds.add(mid.trim());
      }
    }
    if (r.quote_id) quoteIds.add(r.quote_id);
    if (r.enquiry_id) enquiryIds.add(r.enquiry_id);
    if (r.target_person_id) personIds.add(r.target_person_id);
    if (r.target_organisation_id) orgIds.add(r.target_organisation_id);
  }
  const [visibleMatters, visibleQuotes, visibleEnquiries] = await Promise.all([
    matterIds.size > 0
      ? filterVisibleMatterIdsInTx({
          tx: params.tx,
          ctx: params.ctx,
          matterIds: Array.from(matterIds),
          viewerId: params.viewerId,
          viewerPerms: params.viewerPerms,
        })
      : Promise.resolve(new Set<string>()),
    quoteIds.size > 0
      ? filterVisibleQuoteIdsInTx({
          tx: params.tx,
          ctx: params.ctx,
          quoteIds: Array.from(quoteIds),
          viewerId: params.viewerId,
          viewerPerms: params.viewerPerms,
        })
      : Promise.resolve(new Set<string>()),
    enquiryIds.size > 0
      ? filterVisibleEnquiryIdsInTx({
          tx: params.tx,
          ctx: params.ctx,
          enquiryIds: Array.from(enquiryIds),
          viewerId: params.viewerId,
          viewerPerms: params.viewerPerms,
        })
      : Promise.resolve(new Set<string>()),
  ]);
  const barrierCtx =
    personIds.size > 0 || orgIds.size > 0
      ? await hydrateViewerBarrierContextInTx(params.tx, params.ctx, params.viewerId, {
          personIds: Array.from(personIds),
          organisationIds: Array.from(orgIds),
        })
      : null;
  for (const oid of uniqueIds) {
    const r = byId.get(oid);
    if (!r) continue;
    if (r.matter_id && !visibleMatters.has(r.matter_id)) continue;
    if (Array.isArray(r.related_matter_ids_json)) {
      let hidden = false;
      for (const mid of r.related_matter_ids_json) {
        if (typeof mid === 'string' && mid.trim() && !visibleMatters.has(mid.trim())) {
          hidden = true;
          break;
        }
      }
      if (hidden) continue;
    }
    if (r.quote_id && !visibleQuotes.has(r.quote_id)) continue;
    if (r.enquiry_id && !visibleEnquiries.has(r.enquiry_id)) continue;
    if (barrierCtx) {
      if (r.target_person_id && !canPersonAccessBarrierTarget('person', r.target_person_id, params.viewerId, barrierCtx)) continue;
      if (r.target_organisation_id && !canPersonAccessBarrierTarget('organisation', r.target_organisation_id, params.viewerId, barrierCtx)) continue;
    }
    visible.add(oid);
  }
  return visible;
}

async function filterVisibleRegisterIdsInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly registerIds: readonly string[];
  readonly viewerId: string;
  readonly viewerPerms: ReadonlySet<PermissionKey>;
  readonly registerTypeMap: ReadonlyMap<string, RegisterTypeDefinition>;
}): Promise<Set<string>> {
  const visible = new Set<string>();
  const uniqueIds = Array.from(new Set(params.registerIds.filter(Boolean)));
  if (uniqueIds.length === 0) return visible;
  const regMetaById = new Map<
    string,
    {
      typeKey: string;
      matterId: string | null;
      enquiryId: string | null;
      personId: string | null;
      organisationId: string | null;
    }
  >();
  const personIds = new Set<string>();
  const orgIds = new Set<string>();
  const matterIds = new Set<string>();
  const enquiryIds = new Set<string>();
  const res = await params.tx.query<{
    tenant_id: string;
    id: string;
    register_type_key: string;
    matter_id: string | null;
    enquiry_id: string | null;
    person_id: string | null;
    organisation_id: string | null;
  }>(
    `SELECT tenant_id, id, register_type_key, matter_id, enquiry_id, person_id, organisation_id
       FROM public.register_records
      WHERE tenant_id = $1 AND id = ANY($2::text[])`,
    [params.ctx.tenantId, uniqueIds],
  );
  for (const row of res.rows) {
    if (row.tenant_id !== params.ctx.tenantId) {
      const err = new Error('TENANCY_FORGERY_DETECTED') as Error & { code: string };
      err.code = 'TENANCY_FORGERY_DETECTED';
      throw err;
    }
    regMetaById.set(row.id, {
      typeKey: row.register_type_key,
      matterId: row.matter_id,
      enquiryId: row.enquiry_id,
      personId: row.person_id,
      organisationId: row.organisation_id,
    });
    if (row.matter_id) matterIds.add(row.matter_id);
    if (row.enquiry_id) enquiryIds.add(row.enquiry_id);
    if (row.person_id) personIds.add(row.person_id);
    if (row.organisation_id) orgIds.add(row.organisation_id);
  }
  const [visibleMatters, visibleEnquiries] = await Promise.all([
    matterIds.size > 0
      ? filterVisibleMatterIdsInTx({
          tx: params.tx,
          ctx: params.ctx,
          matterIds: Array.from(matterIds),
          viewerId: params.viewerId,
          viewerPerms: params.viewerPerms,
        })
      : Promise.resolve(new Set<string>()),
    enquiryIds.size > 0
      ? filterVisibleEnquiryIdsInTx({
          tx: params.tx,
          ctx: params.ctx,
          enquiryIds: Array.from(enquiryIds),
          viewerId: params.viewerId,
          viewerPerms: params.viewerPerms,
        })
      : Promise.resolve(new Set<string>()),
  ]);
  const barrierCtx =
    personIds.size > 0 || orgIds.size > 0
      ? await hydrateViewerBarrierContextInTx(params.tx, params.ctx, params.viewerId, {
          personIds: Array.from(personIds),
          organisationIds: Array.from(orgIds),
        })
      : null;
  for (const rId of uniqueIds) {
    const meta = regMetaById.get(rId);
    const regType = meta ? params.registerTypeMap.get(meta.typeKey) : undefined;
    if (!regType || !meta) continue;
    if (!actorCanViewRegisterType(params.viewerPerms, regType)) continue;
    if (meta.matterId && !visibleMatters.has(meta.matterId)) continue;
    if (meta.enquiryId && !visibleEnquiries.has(meta.enquiryId)) continue;
    if (
      barrierCtx &&
      meta.personId &&
      !canPersonAccessBarrierTarget('person', meta.personId, params.viewerId, barrierCtx)
    ) {
      continue;
    }
    if (
      barrierCtx &&
      meta.organisationId &&
      !canPersonAccessBarrierTarget('organisation', meta.organisationId, params.viewerId, barrierCtx)
    ) {
      continue;
    }
    visible.add(rId);
  }
  return visible;
}

export async function filterVisibleHandoverItemsInTx(params: {
  readonly tx: TenantSqlClient;
  readonly ctx: TenantContext;
  readonly items: readonly MatterHandoverItemRecord[];
  readonly viewerId: string;
  readonly viewer?: Person | null;
  readonly viewerPerms: ReadonlySet<PermissionKey>;
  readonly registerTypeMap: ReadonlyMap<string, RegisterTypeDefinition>;
  readonly allPeople?: readonly Person[];
  readonly teams?: readonly Team[];
  readonly rbacConfig?: RbacConfiguration | null;
}): Promise<MatterHandoverItemRecord[]> {
  if (params.items.length === 0) return [];
  const taskIds = params.items.filter((i) => i.recordType === 'task').map((i) => i.recordId);
  const regIds = params.items.filter((i) => i.recordType === 'register_record').map((i) => i.recordId);
  const quoteIds = params.items.filter((i) => i.recordType === 'quote').map((i) => i.recordId);
  const matterIds = params.items.filter((i) => i.recordType === 'matter').map((i) => i.recordId);
  const enquiryIds = params.items.filter((i) => i.recordType === 'enquiry').map((i) => i.recordId);
  const keyDateIds = params.items.filter((i) => i.recordType === 'key_date').map((i) => i.recordId);
  const personIds = params.items.filter((i) => i.recordType === 'person').map((i) => i.recordId);
  const orgIds = params.items.filter((i) => i.recordType === 'organisation').map((i) => i.recordId);
  const outboxEmailIds = params.items.filter((i) => i.recordType === 'outbox_email').map((i) => i.recordId);
  const outboxTeamsIds = params.items.filter((i) => i.recordType === 'outbox_teams').map((i) => i.recordId);

  const [
    visibleTaskIds,
    visibleRegIds,
    visibleQuoteIds,
    visibleMatterIds,
    visibleEnquiryIds,
    visibleKeyDateIds,
    partyBarrierCtx,
    visibleOutboxEmailIds,
    visibleOutboxTeamsIds,
  ] = await Promise.all([
    filterVisibleTaskIdsInTx({
      tx: params.tx,
      ctx: params.ctx,
      taskIds,
      viewerId: params.viewerId,
      viewer: params.viewer ?? null,
      allPeople: params.allPeople ?? [],
      teams: params.teams ?? [],
      rbacConfig: params.rbacConfig ?? null,
    }),
    filterVisibleRegisterIdsInTx({
      tx: params.tx,
      ctx: params.ctx,
      registerIds: regIds,
      viewerId: params.viewerId,
      viewerPerms: params.viewerPerms,
      registerTypeMap: params.registerTypeMap,
    }),
    filterVisibleQuoteIdsInTx({
      tx: params.tx,
      ctx: params.ctx,
      quoteIds,
      viewerId: params.viewerId,
      viewerPerms: params.viewerPerms,
    }),
    filterVisibleMatterIdsInTx({
      tx: params.tx,
      ctx: params.ctx,
      matterIds,
      viewerId: params.viewerId,
      viewerPerms: params.viewerPerms,
    }),
    filterVisibleEnquiryIdsInTx({
      tx: params.tx,
      ctx: params.ctx,
      enquiryIds,
      viewerId: params.viewerId,
      viewerPerms: params.viewerPerms,
    }),
    filterVisibleKeyDateIdsInTx({
      tx: params.tx,
      ctx: params.ctx,
      keyDateIds,
      viewerId: params.viewerId,
      viewerPerms: params.viewerPerms,
    }),
    personIds.length > 0 || orgIds.length > 0
      ? hydrateViewerBarrierContextInTx(params.tx, params.ctx, params.viewerId, {
          ...(personIds.length > 0 ? { personIds: Array.from(new Set(personIds)) } : {}),
          ...(orgIds.length > 0 ? { organisationIds: Array.from(new Set(orgIds)) } : {}),
        })
      : Promise.resolve(null),
    filterVisibleOutboxIdsInTx({
      tx: params.tx,
      ctx: params.ctx,
      table: 'email_outbox',
      outboxIds: outboxEmailIds,
      viewerId: params.viewerId,
      viewerPerms: params.viewerPerms,
    }),
    filterVisibleOutboxIdsInTx({
      tx: params.tx,
      ctx: params.ctx,
      table: 'teams_activity_outbox',
      outboxIds: outboxTeamsIds,
      viewerId: params.viewerId,
      viewerPerms: params.viewerPerms,
    }),
  ]);

  // R1136: Check every known record type explicitly; fail closed on any unrecognised type.
  return params.items.filter((item) => {
    switch (item.recordType) {
      case 'task':
        return visibleTaskIds.has(item.recordId);
      case 'register_record':
        return visibleRegIds.has(item.recordId);
      case 'quote':
        return visibleQuoteIds.has(item.recordId);
      case 'matter':
        return visibleMatterIds.has(item.recordId);
      case 'enquiry':
        return visibleEnquiryIds.has(item.recordId);
      case 'key_date':
        return visibleKeyDateIds.has(item.recordId);
      case 'person':
        return Boolean(
          partyBarrierCtx &&
            canPersonAccessBarrierTarget('person', item.recordId, params.viewerId, partyBarrierCtx),
        );
      case 'organisation':
        return Boolean(
          partyBarrierCtx &&
            canPersonAccessBarrierTarget('organisation', item.recordId, params.viewerId, partyBarrierCtx),
        );
      case 'outbox_email':
        return visibleOutboxEmailIds.has(item.recordId);
      case 'outbox_teams':
        return visibleOutboxTeamsIds.has(item.recordId);
      default:
        return false;
    }
  });
}

export async function listMatterHandoversForMatterRecord(
  ctx: TenantContext,
  matterId: string,
): Promise<
  | {
      readonly ok: true;
      readonly handovers: readonly (MatterHandoverRecord & {
        readonly items: readonly MatterHandoverItemRecord[];
      })[];
    }
  | HandoverFailureResult
> {
  const tenantCfg = getActiveTenantConfiguration();
  const [people, teams, rbacConfig] = await Promise.all([
    loadStaffPeople(ctx),
    getHrAndRbacRepository().listAllTeams<Team>(ctx),
    loadEffectiveTenantRbacConfig(ctx),
  ]);
  const actor = people.find((p) => p.id === ctx.actorId) ?? null;
  if (!actor || !actor.isEmployee) {
    return { ok: false, code: 'NOT_FOUND', message: 'Matter not found or restricted.' };
  }
  const viewerPerms = resolvePersonPermissionSet(actor, {
    allPeople: people,
    teams,
    config: { rbac: rbacConfig },
  }).permissions;

  const handoverRepo = getMatterHandoverRepository();
  return handoverRepo.withTenantReadTransaction(ctx, async (tx) => {
    const matter = await handoverRepo.lockMatterRowForHandoverInTx(tx, ctx, matterId, {
      forUpdate: false,
    });
    if (!matter) {
      return { ok: false as const, code: 'NOT_FOUND', message: 'Matter not found or restricted.' };
    }
    const matterShape = toMatterAccessShape(matter);
    const barrierCtx = await hydrateViewerBarrierContextInTx(
      tx,
      ctx,
      actor.id,
      buildBarrierLookupForMatter(matterShape),
    );
    if (
      !canPersonAccessMatter(
        matterShape,
        actor.id,
        actor,
        { allPeople: people, teams, config: { rbac: rbacConfig } },
        barrierCtx,
      )
    ) {
      return { ok: false as const, code: 'NOT_FOUND', message: 'Matter not found or restricted.' };
    }

    const handovers = await handoverRepo.listHandoversForMatterInTx(tx, ctx, matterId);
    const itemsByHo = await handoverRepo.listHandoverItemsForHandoversInTx(
      tx,
      ctx,
      handovers.map((h) => h.id),
    );
    const { registerTypeMap } = await loadMatterChoiceAndRegisterContextInTx(
      tx,
      ctx,
      tenantCfg,
    );

    const out: Array<MatterHandoverRecord & { readonly items: readonly MatterHandoverItemRecord[] }> = [];
    for (const h of handovers) {
      const visibleItems = await filterVisibleHandoverItemsInTx({
        tx,
        ctx,
        items: itemsByHo.get(h.id) ?? [],
        viewerId: actor.id,
        viewer: actor,
        viewerPerms,
        registerTypeMap,
        allPeople: people,
        teams,
        rbacConfig,
      });
      out.push({ ...h, items: visibleItems });
    }
    return { ok: true as const, handovers: out };
  });
}

export async function getMatterHandoverDetailRecord(
  ctx: TenantContext,
  handoverId: string,
): Promise<
  | {
      readonly ok: true;
      readonly handover: MatterHandoverRecord;
      readonly items: readonly MatterHandoverItemRecord[];
    }
  | HandoverFailureResult
> {
  const handoverRepo = getMatterHandoverRepository();
  const ho = await handoverRepo.getHandoverById(ctx, handoverId);
  if (!ho || !ho.matterId) {
    return { ok: false, code: 'NOT_FOUND', message: 'Handover not found or restricted.' };
  }
  const listRes = await listMatterHandoversForMatterRecord(ctx, ho.matterId);
  if (!listRes.ok) return listRes;
  const found = listRes.handovers.find((h) => h.id === handoverId);
  if (!found) {
    return { ok: false, code: 'NOT_FOUND', message: 'Handover not found or restricted.' };
  }
  const { items, ...handover } = found;
  return { ok: true, handover, items };
}

/**
 * Cancels any open `'proposed'` handover affected by the existing leaver process (`R1106`):
 * - Proposals where the leaver is `to_person_id` (closes `handover_accept` task instead of moving it).
 * - Proposals where the leaver process just moved one of the proposal's selected roles on that matter.
 */
export async function cancelOpenHandoversAffectedByLeaverInTx(
  tx: TenantSqlClient,
  ctx: TenantContext,
  params: {
    readonly fromLeaverId: string;
    readonly movedRolesByMatterId: ReadonlyMap<string, ReadonlySet<MatterHandoverRoleKey>>;
    readonly actorId: string;
    readonly nowIso: string;
  },
): Promise<number> {
  const handoverRepo = getMatterHandoverRepository();
  const personProposals = await handoverRepo.listOpenProposalsForPersonInTx(
    tx,
    ctx,
    params.fromLeaverId,
  );
  const matterProposals = await handoverRepo.listOpenProposalsForMattersInTx(
    tx,
    ctx,
    Array.from(params.movedRolesByMatterId.keys()),
  );
  const uniqueProposals = new Map<string, MatterHandoverRecord>();
  for (const p of [...personProposals, ...matterProposals]) {
    uniqueProposals.set(p.id, p);
  }

  let cancelledCount = 0;
  for (const proposal of uniqueProposals.values()) {
    const isIncomingLeaver = proposal.toPersonId === params.fromLeaverId;
    const movedRoles = proposal.matterId
      ? params.movedRolesByMatterId.get(proposal.matterId)
      : undefined;
    const selectedRoleMoved = Boolean(
      movedRoles && proposal.rolesToTransfer.some((r) => movedRoles.has(r)),
    );
    if (!isIncomingLeaver && !selectedRoleMoved) continue;
    const cancelled = await handoverRepo.cancelOpenHandoverProposalAndCloseTaskInTx(tx, ctx, {
      handoverId: proposal.id,
      actorId: params.actorId,
      nowIso: params.nowIso,
      decisionNote: HANDOVER_CANCELLED_GENERIC_NOTICE,
    });
    if (cancelled) {
      // cancelOpenHandoverProposalAndCloseTaskInTx writes the single matter-handover-cancelled audit entry (R1123).
      cancelledCount += 1;
    }
  }
  return cancelledCount;
}
