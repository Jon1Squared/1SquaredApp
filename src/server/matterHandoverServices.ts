import 'server-only';

/**
 * Interactive matter handover and opened-matter ownership controls (`src/server/matterHandoverServices.ts`).
 *
 * Extracted S2-06a module (ADR 0046): obeys the one-way dependency rule (never imports
 * `./services` or `@/server/services`) and uses zero `includeRestricted: true` bypasses.
 */

import {
  emitTenantTelemetryEvent,
  type MatterHandoverRoleKey,
  type RbacConfiguration,
  type TenantContext,
  type TenantSqlClient,
} from '@platform/core';
import {
  filterEmployeesForMatterDepartment,
  isLeaverPerson,
} from '@/domain/employment';
import type { ChoiceValue, Matter, Person, Team } from '@/domain/types';
import { hydrateViewerBarrierContext } from './informationBarrierServices';
import {
  canPersonAccessMatter,
  hasPersonPermission,
} from './rbacRuntime';
import { resolveCurrentRequestCorrelationId } from './telemetry';

export const HANDOVER_RECIPIENT_INELIGIBLE_CODE =
  'HANDOVER_RECIPIENT_INELIGIBLE' as const;

export const HANDOVER_RECIPIENT_INELIGIBLE_MESSAGE =
  'This person cannot take over this matter. Choose another colleague or contact Risk & Compliance.';

export const MATTER_OWNERSHIP_HANDOVER_REQUIRED_CODE =
  'MATTER_OWNERSHIP_HANDOVER_REQUIRED' as const;

export const HANDOVER_ACCEPT_TASK_PROTECTED_MESSAGE =
  'This handover acceptance task can only be updated from the matter handover.';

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
 *   Explicit `null` or `''` normalizes to `null` (clearing the role, which opened-matter validation
 *   subsequently refuses if the role was previously populated).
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
  matter: Pick<Matter, 'clientId' | 'additionalClientIds' | 'parties'>,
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

export async function evaluateHandoverRecipientEligibility(params: {
  readonly ctx: TenantContext;
  readonly matter: Pick<
    Matter,
    | 'id'
    | 'clientId'
    | 'additionalClientIds'
    | 'parties'
    | 'practiceAreaId'
    | 'isStaffMatter'
    | 'hasEthicalWall'
    | 'restrictedAccessUserIds'
    | 'responsiblePartnerId'
    | 'supervisingPartnerId'
    | 'leadFeeEarnerId'
    | 'teamMemberIds'
  > & { readonly clientType?: 'person' | 'organisation' | null };
  readonly recipientId: string;
  readonly roles: readonly MatterHandoverRoleKey[];
  readonly allPeople: readonly Person[];
  readonly teams: readonly Team[];
  readonly practiceAreas: readonly ChoiceValue[];
  readonly rbacConfig: RbacConfiguration;
  readonly requireUndertakingManage?: boolean;
  readonly matterPartyPersonIds?: ReadonlySet<string>;
  readonly tx?: TenantSqlClient;
  readonly suppressLog?: boolean;
}): Promise<
  | { readonly eligible: true; readonly recipient: Person }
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
    return {
      eligible: false,
      code: HANDOVER_RECIPIENT_INELIGIBLE_CODE,
      message: HANDOVER_RECIPIENT_INELIGIBLE_MESSAGE,
    };
  };

  // (a) Active employee check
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

  // (e) Live barrier & staff-matter access check (`R1112`)
  const barrierCtx = await hydrateViewerBarrierContext(ctx, recipient.id, {
    matterIds: [matter.id],
    ...(matter.clientType === 'organisation' && matter.clientId
      ? { organisationIds: [matter.clientId] }
      : matter.clientId
        ? { personIds: [matter.clientId] }
        : {}),
  });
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

  return { eligible: true, recipient };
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
    // Populated role replaced or cleared -> handover required (`R1077`, `R1092`)
    if (check.prev !== null) {
      errors[check.fieldKey] =
        `${check.label} on an opened matter can only be changed through a matter handover.`;
      continue;
    }
    // Empty role filled -> requires matter:reassign_ownership + recipient eligibility checks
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
