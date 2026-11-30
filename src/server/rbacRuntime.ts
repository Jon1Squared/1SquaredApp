import 'server-only';

/**
 * Server-only RBAC runtime helpers (`src/server/rbacRuntime.ts`).
 *
 * Reads the active tenant configuration from `src/platform/tenantRuntime.ts`
 * directly without relying on side-effect registration callbacks.
 */

import {
  canAccessMatter,
  evaluateTargetBarrierAccess,
  hasPermission,
  requirePermission,
  toBarrierTargetKey,
  type EntraIdRawTokenClaims,
  type PermissionKey,
  type RbacConfiguration,
  type ResolvedPermissionSet,
  type TenantConfiguration,
  type VerifiedOidcTokenClaims,
  type ViewerBarrierContext,
} from '@platform/core';
import {
  canUserAccessMatter as domainCanUserAccessMatter,
  filterEmploymentForUser as domainFilterEmploymentForUser,
  hasEmployeePermission as domainHasEmployeePermission,
  resolveConfiguredFirmPrimaryDomain as domainResolveConfiguredFirmPrimaryDomain,
  resolveEmployeePermissions as domainResolveEmployeePermissions,
} from '@/domain/employment';
import {
  canUserReopenEnquiry as domainCanUserReopenEnquiry,
} from '@/domain/enquiries';
import {
  getLeftRailVisibility as domainGetLeftRailVisibility,
  type LeftRailVisibility,
} from '@/domain/homeConfig';
import type {
  KeyDate,
  KeyDatePermission,
  KeyDatesConfig,
} from '@/domain/keyDates.types';
import {
  canUserVerifyKeyDate as domainCanUserVerifyKeyDate,
  canViewerAccessMatterKeyDates as domainCanViewerAccessMatterKeyDates,
  createOrProposeKeyDate as domainCreateOrProposeKeyDate,
  hasKeyDatePermission as domainHasKeyDatePermission,
  reassignKeyDateTeamAndOwners as domainReassignKeyDateTeamAndOwners,
  resolveKeyDatePermissions as domainResolveKeyDatePermissions,
  supersedeConfirmedKeyDate as domainSupersedeConfirmedKeyDate,
  type ResolveKeyDatePermissionsOptions,
} from '@/domain/keyDates';
import {
  computeKeyDateExceptions as domainComputeKeyDateExceptions,
  queryTeamDiaryEntries as domainQueryTeamDiaryEntries,
  type ComputeKeyDateExceptionsParams,
  type QueryTeamDiaryParams,
} from '@/domain/keyDateDiary';
import {
  filterRecipientsForMatterRestriction as domainFilterRecipientsForMatterRestriction,
  resolveEscalationRecipientIds as domainResolveEscalationRecipientIds,
  runTenantKeyDateReminderJob as domainRunTenantKeyDateReminderJob,
  syncReminderForConfirmedKeyDate as domainSyncReminderForConfirmedKeyDate,
  type RunTenantKeyDateReminderJobInput,
  type SyncReminderForConfirmedKeyDateParams,
} from '@/domain/keyDateReminders';
import {
  canUserViewFinance as domainCanUserViewFinance,
} from '@/domain/pms';
import {
  isPrivilegedPersonForEmailLinking,
  resolvePersonForEntraClaims as domainResolvePersonForEntraClaims,
  resolvePersonPermissionSet as domainResolvePersonPermissionSet,
  getActiveActorSession,
  type ResolvePersonPermissionsOptions,
} from '@/domain/rbac';
import {
  canUserReassignTask as domainCanUserReassignTask,
  canUserTakeTask as domainCanUserTakeTask,
  resolveUserAppRole as domainResolveUserAppRole,
} from '@/domain/tasks';
import type {
  AppRole,
  ChoiceValue,
  EmployeePermission,
  EmploymentRecord,
  Enquiry,
  Matter,
  OrgStructureCatalogue,
  Person,
  Task,
  Team,
} from '@/domain/types';

type PersonId = string;
import { getActiveTenantConfiguration } from '@/platform/tenantRuntime';

export function getServerTenantConfiguration(): Pick<
  TenantConfiguration,
  'tenantId' | 'displayName' | 'branding' | 'rbac'
> {
  return getActiveTenantConfiguration();
}

export function resolveConfiguredFirmPrimaryDomain(
  configOverride?: { branding?: { primaryDomain?: string } } | null,
): string {
  return domainResolveConfiguredFirmPrimaryDomain(
    configOverride !== undefined ? configOverride : getServerTenantConfiguration(),
  );
}

function requireActiveTenantRbacBase(tenantId: string): RbacConfiguration {
  const activeCfg = getServerTenantConfiguration();
  if (tenantId !== activeCfg.tenantId) {
    throw new Error(
      `TENANT_MISMATCH: Cannot resolve RBAC configuration for tenant "${tenantId}" while active tenant is "${activeCfg.tenantId}".`,
    );
  }
  return activeCfg.rbac;
}

export function getDefaultTenantRbacConfig(
  tenantId?: string,
): RbacConfiguration {
  const activeCfg = getServerTenantConfiguration();
  const targetTenantId = tenantId?.trim() || activeCfg.tenantId;
  return requireActiveTenantRbacBase(targetTenantId);
}

export function resolveActiveTenantIdForRbac(
  explicitTenantId?: string,
): string {
  if (explicitTenantId && explicitTenantId.trim().length > 0) {
    return explicitTenantId.trim();
  }
  const sessionTenantId = getActiveActorSession()?.tenantId?.trim();
  if (sessionTenantId) {
    return sessionTenantId;
  }
  return getServerTenantConfiguration().tenantId;
}

export function withActiveTenantRbacOptions(
  options: ResolvePersonPermissionsOptions = {},
): ResolvePersonPermissionsOptions {
  const activeTenantId = resolveActiveTenantIdForRbac(
    options.tenantId ?? options.context?.tenantId,
  );
  const activeSession = getActiveActorSession();
  const sessionRbacConfig =
    activeSession?.tenantId === activeTenantId
      ? activeSession.effectiveRbacConfig
      : undefined;
  const rbacConfig =
    options.config?.rbac ??
    sessionRbacConfig ??
    getDefaultTenantRbacConfig(activeTenantId);
  const explicitEnv =
    options.config && typeof options.config === 'object' && 'environment' in options.config
      ? (options.config as { environment?: TenantConfiguration['environment'] }).environment
      : undefined;
  const environment = explicitEnv ?? getActiveTenantConfiguration().environment;
  return {
    ...options,
    tenantId: activeTenantId,
    config: options.config
      ? { ...options.config, environment, rbac: rbacConfig }
      : { environment, rbac: rbacConfig },
    context: options.context
      ? { ...options.context, tenantId: activeTenantId }
      : { tenantId: activeTenantId },
  };
}

export function resolvePersonPermissionSet(
  user: Person | null | undefined,
  options: ResolvePersonPermissionsOptions = {},
): ResolvedPermissionSet {
  return domainResolvePersonPermissionSet(
    user,
    withActiveTenantRbacOptions(options),
  );
}

export function resolvePersonPermissions(
  user: Person | null | undefined,
  options: ResolvePersonPermissionsOptions = {},
): PermissionKey[] {
  return [...resolvePersonPermissionSet(user, options).permissionList];
}

export function hasPersonPermission(
  user: Person | null | undefined,
  permission: PermissionKey,
  options: ResolvePersonPermissionsOptions & { enforceMfa?: boolean } = {},
): boolean {
  const set = resolvePersonPermissionSet(user, options);
  return hasPermission(set, permission, { enforceMfa: options.enforceMfa });
}

export function requirePersonPermission(
  user: Person | null | undefined,
  permission: PermissionKey,
  actionDescription?: string,
  options: ResolvePersonPermissionsOptions = {},
): ResolvedPermissionSet {
  const set = resolvePersonPermissionSet(user, options);
  return requirePermission(set, permission, actionDescription);
}

export function canPersonAccessMatter(
  matter: Pick<
    Matter,
    | 'id'
    | 'clientId'
    | 'additionalClientIds'
    | 'isStaffMatter'
    | 'hasEthicalWall'
    | 'restrictedAccessUserIds'
    | 'responsiblePartnerId'
    | 'supervisingPartnerId'
    | 'leadFeeEarnerId'
    | 'teamMemberIds'
  > & { readonly clientType?: 'person' | 'organisation' | null } | null | undefined,
  userId: string,
  user: Person | null | undefined,
  options: ResolvePersonPermissionsOptions | undefined,
  barrierContext: ViewerBarrierContext,
): boolean {
  if (!matter || !userId) return false;
  const effectiveUser: Person = user ?? {
    id: userId,
    recordType: 'person',
    recordOwnerId: null,
    recordStatusId: 'record_status.active',
    createdById: userId,
    createdAt: '',
    updatedById: userId,
    updatedAt: '',
    sourceId: null,
    lastVerifiedAt: null,
    tags: [],
    duplicateStatusId: 'duplicate_status.unique',
    notDuplicateOf: [],
    possibleMatchIds: [],
    mergedIntoId: null,
    lastInteractionAt: null,
    customFields: {},
    titleId: null,
    firstName: '',
    middleNames: '',
    surname: '',
    preferredName: '',
    otherNames: [],
    jobTitle: '',
    emails: [],
    phones: [],
    preferredContactMethodId: null,
    preferredLanguageId: null,
    addresses: [],
    website: '',
    relationshipOwnerId: null,
    relationshipStatusId: null,
    relationshipStandingId: null,
    relationshipRoleIds: [],
    originId: null,
    firstKnownAt: null,
    engagementLevelId: null,
    interests: '',
    relationshipNotes: '',
    marketingConsentId: null,
    consentRecord: '',
    verificationStatusId: null,
    verifiedAt: null,
    verificationMethodId: null,
    verificationReviewerId: null,
    riskReferences: '',
    isEmployee: true,
    employeeRoleId: null,
    departmentId: null,
    roles: [],
  };
  const permSet = resolvePersonPermissionSet(effectiveUser, options);
  return canAccessMatter(
    permSet,
    {
      id: matter.id,
      clientId: matter.clientId,
      clientType: matter.clientType,
      additionalClientIds: matter.additionalClientIds,
      isStaffMatter: matter.isStaffMatter,
      hasEthicalWall: matter.hasEthicalWall,
      restrictedAccessUserIds: matter.restrictedAccessUserIds,
      responsiblePartnerId: matter.responsiblePartnerId,
      supervisingPartnerId: matter.supervisingPartnerId,
      leadFeeEarnerId: matter.leadFeeEarnerId,
      teamMemberIds: matter.teamMemberIds,
    },
    barrierContext,
  );
}

export function canPersonAccessBarrierTarget(
  targetType: 'matter' | 'person' | 'organisation' | 'document',
  targetId: string | null | undefined,
  userId: string,
  barrierContext: ViewerBarrierContext,
  options?: { readonly failClosedIfUncovered?: boolean },
): boolean {
  const cleanId = typeof targetId === 'string' ? targetId.trim() : '';
  if (!cleanId) return true;
  if (!userId) return false;
  if (barrierContext.isSystemNoBarriers) return true;
  const key = toBarrierTargetKey(targetType, cleanId);
  if (
    !barrierContext.coveredTargetKeys.has(key) &&
    options?.failClosedIfUncovered !== true
  ) {
    return true;
  }
  const ev = evaluateTargetBarrierAccess(
    barrierContext,
    targetType,
    cleanId,
    userId,
  );
  return !ev.hasActiveBarrier || ev.allowed;
}

export { isPrivilegedPersonForEmailLinking };

export function resolvePersonForEntraClaims(params: {
  claims: EntraIdRawTokenClaims;
  people: readonly Person[];
  teams?: readonly Team[];
  tenantId?: string;
  rbacConfig?: RbacConfiguration;
  primaryDomain?: string;
  environment?: TenantConfiguration['environment'];
}): {
  person: Person | null;
  matchedByEmailOnly?: boolean;
  ambiguousEmailMatchPersonIds?: string[];
  refusedPrivilegedEmailLinkPersonId?: string;
  verifiedToken: VerifiedOidcTokenClaims;
  permissions: ResolvedPermissionSet;
} {
  const serverConfig = getServerTenantConfiguration();
  const activeTenantId = params.tenantId?.trim() || serverConfig.tenantId;
  const rbacConfig =
    params.rbacConfig ?? getDefaultTenantRbacConfig(activeTenantId);
  return domainResolvePersonForEntraClaims({
    ...params,
    tenantId: activeTenantId,
    rbacConfig,
    primaryDomain: params.primaryDomain ?? serverConfig.branding.primaryDomain,
    environment: params.environment ?? getActiveTenantConfiguration().environment,
  });
}

export function resolveEmployeePermissions(
  user: Person | null | undefined,
  allPeople: Person[] = [],
  teams: Team[] = [],
  options: ResolvePersonPermissionsOptions = {},
): EmployeePermission[] {
  return domainResolveEmployeePermissions(
    user,
    allPeople,
    teams,
    withActiveTenantRbacOptions(options),
  );
}

export function hasEmployeePermission(
  user: Person | null | undefined,
  perm: EmployeePermission,
  allPeople: Person[] = [],
  teams: Team[] = [],
  options: ResolvePersonPermissionsOptions = {},
): boolean {
  return domainHasEmployeePermission(
    user,
    perm,
    allPeople,
    teams,
    withActiveTenantRbacOptions(options),
  );
}

export function filterEmploymentForUser(
  employment: EmploymentRecord | null | undefined,
  user: Person | null | undefined,
  allPeople: Person[] = [],
  teams: Team[] = [],
  orgStructure?: OrgStructureCatalogue,
  options: ResolvePersonPermissionsOptions & { includePayroll?: boolean } = {},
  matterVisibility?: {
    canViewMatterId: (matterId: string) => boolean;
    visibleMatterNumberById?: ReadonlyMap<string, string>;
  },
): EmploymentRecord | null {
  return domainFilterEmploymentForUser(
    employment,
    user,
    allPeople,
    teams,
    orgStructure,
    withActiveTenantRbacOptions(options),
    matterVisibility,
  );
}

export function canUserAccessMatter(
  matter: Matter,
  userId: string,
  user: Person | null | undefined,
  options: ResolvePersonPermissionsOptions | undefined,
  barrierContext: ViewerBarrierContext,
): boolean {
  return domainCanUserAccessMatter(
    matter,
    userId,
    user,
    withActiveTenantRbacOptions(options),
    barrierContext,
  );
}

export function getLeftRailVisibility(
  activeRole: string,
  userRoles: string[] = [activeRole],
  options: {
    config?: {
      environment?: TenantConfiguration['environment'];
      rbac?: RbacConfiguration;
    };
    tenantId?: string;
  } = {},
): LeftRailVisibility {
  const activeTenantId = resolveActiveTenantIdForRbac(options.tenantId);
  const activeSession = getActiveActorSession();
  const sessionRbacConfig =
    activeSession?.tenantId === activeTenantId
      ? activeSession.effectiveRbacConfig
      : undefined;
  const rbacConfig =
    options.config?.rbac ??
    sessionRbacConfig ??
    getDefaultTenantRbacConfig(activeTenantId);
  const environment =
    options.config?.environment ?? getActiveTenantConfiguration().environment;
  return domainGetLeftRailVisibility(activeRole, userRoles, {
    tenantId: activeTenantId,
    config: { environment, rbac: rbacConfig },
  });
}

export function resolveUserAppRole(
  person: Person | null | undefined,
  teams: Team[],
  values: ChoiceValue[] = [],
  options: ResolvePersonPermissionsOptions = {},
): AppRole {
  return domainResolveUserAppRole(
    person,
    teams,
    values,
    withActiveTenantRbacOptions(options),
  );
}

export function canUserReassignTask(
  userId: string,
  task: Task,
  teams: Team[],
  people: Person[],
  values: ChoiceValue[] = [],
  userPermissions?: Iterable<string>,
  options: ResolvePersonPermissionsOptions = {},
): boolean {
  return domainCanUserReassignTask(
    userId,
    task,
    teams,
    people,
    values,
    userPermissions,
    withActiveTenantRbacOptions(options),
  );
}

export function canUserTakeTask(
  userId: string,
  task: Task,
  teams: Team[],
  people: Person[],
  values: ChoiceValue[] = [],
  userPermissions?: Iterable<string>,
  options: ResolvePersonPermissionsOptions = {},
): boolean {
  return domainCanUserTakeTask(
    userId,
    task,
    teams,
    people,
    values,
    userPermissions,
    withActiveTenantRbacOptions(options),
  );
}

export function canUserViewFinance(
  user: Person | null | undefined,
  teams: Team[],
  values: ChoiceValue[] = [],
  options: ResolvePersonPermissionsOptions = {},
): boolean {
  return domainCanUserViewFinance(
    user,
    teams,
    values,
    withActiveTenantRbacOptions(options),
  );
}

export function canUserReopenEnquiry(
  userId: string,
  enquiry: Enquiry,
  teams: Team[],
  people: Person[],
  values: ChoiceValue[],
  options: ResolvePersonPermissionsOptions = {},
): boolean {
  return domainCanUserReopenEnquiry(
    userId,
    enquiry,
    teams,
    people,
    values,
    withActiveTenantRbacOptions(options),
  );
}

function normalizeKeyDateOptionsForServer(
  secondArg?:
    | ResolveKeyDatePermissionsOptions
    | KeyDatesConfig
    | readonly Person[]
    | null,
  thirdArg?: readonly Team[],
): ResolveKeyDatePermissionsOptions {
  const base: ResolveKeyDatePermissionsOptions = !secondArg
    ? { teams: thirdArg ?? [] }
    : Array.isArray(secondArg)
      ? { allPeople: secondArg, teams: thirdArg ?? [] }
      : 'enabled' in secondArg || 'keyDateTypes' in secondArg
        ? { config: secondArg as KeyDatesConfig, teams: thirdArg ?? [] }
        : (secondArg as ResolveKeyDatePermissionsOptions);
  return {
    ...base,
    rbac: withActiveTenantRbacOptions(base.rbac),
  };
}

export function resolveKeyDatePermissions(
  user: Person | null | undefined,
  optionsOrPeople?:
    | ResolveKeyDatePermissionsOptions
    | KeyDatesConfig
    | readonly Person[]
    | null,
  teamsArg?: readonly Team[],
): KeyDatePermission[] {
  return domainResolveKeyDatePermissions(
    user,
    normalizeKeyDateOptionsForServer(optionsOrPeople, teamsArg),
  );
}

export function hasKeyDatePermission(
  user: Person | null | undefined,
  perm: KeyDatePermission,
  optionsOrPeople?:
    | ResolveKeyDatePermissionsOptions
    | KeyDatesConfig
    | readonly Person[]
    | null,
  teamsArg?: readonly Team[],
): boolean {
  return domainHasKeyDatePermission(
    user,
    perm,
    normalizeKeyDateOptionsForServer(optionsOrPeople, teamsArg),
  );
}

export function canUserVerifyKeyDate(
  verifier: Person | null | undefined,
  keyDate: Pick<KeyDate, 'status' | 'verification' | 'createdById'>,
  options?: ResolveKeyDatePermissionsOptions | KeyDatesConfig | null,
): { allowed: boolean; reason?: string } {
  return domainCanUserVerifyKeyDate(
    verifier,
    keyDate,
    normalizeKeyDateOptionsForServer(options),
  );
}

export function canViewerAccessMatterKeyDates(
  matter:
    | Pick<Matter, 'id' | 'isStaffMatter' | 'restrictedAccessUserIds'>
    | null
    | undefined,
  viewerUserId: PersonId | Person | null | undefined,
  viewerPerson: Person | null | undefined,
  people: readonly Person[] | undefined,
  options: ResolvePersonPermissionsOptions | undefined,
  barrierContext: ViewerBarrierContext,
): boolean {
  return domainCanViewerAccessMatterKeyDates(
    matter,
    viewerUserId,
    viewerPerson,
    people,
    withActiveTenantRbacOptions(options),
    barrierContext,
  );
}

export function queryTeamDiaryEntries(
  params: QueryTeamDiaryParams,
) {
  return domainQueryTeamDiaryEntries({
    ...params,
    rbacOptions: withActiveTenantRbacOptions(params.rbacOptions),
  });
}

export function computeKeyDateExceptions(
  params: ComputeKeyDateExceptionsParams,
) {
  return domainComputeKeyDateExceptions({
    ...params,
    rbacOptions: withActiveTenantRbacOptions(params.rbacOptions),
  });
}

export function filterRecipientsForMatterRestriction(
  candidatePersonIds: readonly PersonId[],
  matter:
    | Pick<Matter, 'id' | 'isStaffMatter' | 'restrictedAccessUserIds'>
    | null
    | undefined,
  people: readonly Person[] | undefined,
  options: ResolvePersonPermissionsOptions | undefined,
  getRecipientBarrierContext: (recipientPersonId: string) => ViewerBarrierContext,
  restrictionOptions?: { readonly hasActiveBarrier?: boolean },
): PersonId[] {
  return domainFilterRecipientsForMatterRestriction(
    candidatePersonIds,
    matter,
    people,
    withActiveTenantRbacOptions(options),
    getRecipientBarrierContext,
    restrictionOptions,
  );
}

export function resolveEscalationRecipientIds(
  levelSpec: string,
  keyDate: Pick<KeyDate, 'teamId'> & { matterId?: string },
  teams: readonly Team[],
  people: readonly Person[],
  matter:
    | Pick<Matter, 'id' | 'isStaffMatter' | 'restrictedAccessUserIds'>
    | null
    | undefined,
  options: ResolvePersonPermissionsOptions | undefined,
  getRecipientBarrierContext: (recipientPersonId: string) => ViewerBarrierContext,
  restrictionOptions?: { readonly hasActiveBarrier?: boolean },
): PersonId[] {
  return domainResolveEscalationRecipientIds(
    levelSpec,
    keyDate,
    teams,
    people,
    matter,
    withActiveTenantRbacOptions(options),
    getRecipientBarrierContext,
    restrictionOptions,
  );
}

export function syncReminderForConfirmedKeyDate(
  params: SyncReminderForConfirmedKeyDateParams,
) {
  return domainSyncReminderForConfirmedKeyDate({
    ...params,
    rbacOptions: withActiveTenantRbacOptions(params.rbacOptions),
  });
}

export function runTenantKeyDateReminderJob(
  input: RunTenantKeyDateReminderJobInput,
) {
  return domainRunTenantKeyDateReminderJob({
    ...input,
    rbacOptions: withActiveTenantRbacOptions(input.rbacOptions),
  });
}

export function createOrProposeKeyDate(
  input: Parameters<typeof domainCreateOrProposeKeyDate>[0],
) {
  return domainCreateOrProposeKeyDate({
    ...input,
    rbacOptions: withActiveTenantRbacOptions(input.rbacOptions),
  });
}

export function supersedeConfirmedKeyDate(
  params: Parameters<typeof domainSupersedeConfirmedKeyDate>[0],
) {
  return domainSupersedeConfirmedKeyDate({
    ...params,
    rbacOptions: withActiveTenantRbacOptions(params.rbacOptions),
  });
}

export function reassignKeyDateTeamAndOwners(
  params: Parameters<typeof domainReassignKeyDateTeamAndOwners>[0],
) {
  return domainReassignKeyDateTeamAndOwners({
    ...params,
    rbacOptions: withActiveTenantRbacOptions(params.rbacOptions),
  });
}

export * from '@/domain/rbac';
