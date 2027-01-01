/**
 * Host Server Services for External Document Store Integration (`src/server/documentStoreServices.ts`).
 *
 * Bridges the Next.js host with `@platform/core` Document Store domain,
 * SharePoint provider, two-identity token service, folder template engine, lifecycle jobs, and
 * permission drift reconciliation.
 *
 * Persists all locations, folder scopes, lifecycle jobs, reconciliation findings, audit events,
 * and tenant configuration overrides solely in per-tenant PostgreSQL (`TenantDocumentStoreRepository`, `R405`).
 */

import { randomUUID } from 'node:crypto';
import {
  canActorAccessMatterRecord,
  collectBarrierTargetKeysForRecords,
  DocumentStoreProviderRegistry,
  TenantDocumentStoreRepository,
  applyTemplateAdditionsToOpenMattersJob,
  buildDocumentStoreAuditEvent,
  closeMatterFolderJob,
  compileDepartmentFolderPermissions,
  compileMatterFolderPermissions,
  compileTeamFolderPermissions,
  computeAdditiveTemplateDiff,
  computeTenantLibraryScaleStatuses,
  executeUserMatterDocumentOperation,
  extractEffectiveBarrierAllowedUserIds,
  isViewerNamedMatterParticipant,
  linkExistingMatterFolderJob,
  loadAndValidateTenantConfig,
  normaliseDocumentStoreError,
  parseSharePointLocationUrl,
  provisionMatterDocumentsJob,
  recalculateMatterPermissionsJob,
  reconcileDocumentStorePermissionsJob,
  remediateReconciliationFinding,
  reopenMatterFolderJob,
  resolveMatterDocumentRoute,
  resolveMatterFolderTemplate,
  validateDocumentConfigAgainstTenantData,
  validateMatterFolderTemplatesConfig,
  type DepartmentChangeStrategy,
  type DocumentAccessConfig,
  type DocumentConflictBehavior,
  type DocumentEffectiveAccess,
  type DocumentLifecycleDependencies,
  type DocumentLifecycleJobRecord,
  type DocumentLocationResolutionResult,
  type DocumentReconciliationFindingRecord,
  type DocumentRoutingRule,
  type DocumentStoreAuditEventRecord,
  type DocumentStoreConfig,
  type DocumentStoreConnectionTestResult,
  type DocumentStoreErrorCode,
  type DocumentStoreItem,
  type DocumentStoreListPage,
  type InformationBarrierRecord,
  type LibraryScopeScaleStatus,
  type MatterDocumentLocationRecord,
  type MatterFolderTemplatesConfig,
  type MatterRoutingSubject,
  type PermissionKey,
  type ProvisioningAccessContext,
  type RbacConfiguration,
  type ResolvedMatterFolderTemplate,
  type TenantConfiguration,
  type TenantContext,
  type UserAccessContext,
} from '@platform/core';
import { toMatterAccessSubject } from '@/domain/documentGeneration';
import { resolveEmployeeRoles } from '@/domain/homeConfig';
import { personDisplayName } from '@/domain/names';
import { isClosedArchivedOrAbortedMatterStatus } from '@/domain/workTypeConfig';
import {
  canPersonAccessMatter,
  getActiveActorSession,
  resolvePersonPermissions,
} from './rbacRuntime';
import { loadEffectiveTenantRbacConfig } from './serviceSupport';
import { buildDefaultOrgStructure } from '@/domain/orgStructure';
import type {
  ChoiceValue,
  Matter,
  OrgStructureCatalogue,
  Organisation,
  Person,
  Team,
} from '@/domain/types';
import {
  createVerifiedTenantContext,
  getActiveTenantConfiguration,
  getActiveTenantRawBaseConfig,
  getCatalogueRepository,
  getHrAndRbacRepository,
  getInformationBarrierRepository,
  getMatterRepository,
  getPartyRepository,
  isNonLiveDemoEnvironment,
  resolveCurrentTenantContext,
} from '@/platform/tenantRuntime';
import {
  createVerifiedSessionActorFromEntraSession,
  type VerifiedEntraSessionPayload,
} from './entraAuth';

export type DocStoreCatalogueView = {
  orgStructure: OrgStructureCatalogue;
  values: ChoiceValue[];
};

const EMPTY_DOC_STORE_CATALOGUE_VIEW: DocStoreCatalogueView = {
  orgStructure: {
    legalEntities: [],
    offices: [],
    divisions: [],
    departments: [],
    teamsOrPracticeGroups: [],
    costCentres: [],
    profitCentres: [],
  },
  values: [],
};

declare global {
  var __oneSquaredDocStoreRegistry: DocumentStoreProviderRegistry | undefined;
  var __oneSquaredDocStoreRepo: TenantDocumentStoreRepository | undefined;
}

export function getRegistrySingleton(): DocumentStoreProviderRegistry {
  if (!globalThis.__oneSquaredDocStoreRegistry) {
    globalThis.__oneSquaredDocStoreRegistry =
      new DocumentStoreProviderRegistry();
  }
  return globalThis.__oneSquaredDocStoreRegistry;
}

export function getRepositorySingleton(): TenantDocumentStoreRepository {
  if (!globalThis.__oneSquaredDocStoreRepo) {
    globalThis.__oneSquaredDocStoreRepo = new TenantDocumentStoreRepository();
  }
  return globalThis.__oneSquaredDocStoreRepo;
}

export function resetDocumentStoreSingletonsForTesting(): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      'SECURITY_ERROR: resetDocumentStoreSingletonsForTesting is only permitted when NODE_ENV === "test".',
    );
  }
  globalThis.__oneSquaredDocStoreRegistry = undefined;
  globalThis.__oneSquaredDocStoreRepo = undefined;
}

export async function loadActiveDocumentTenantConfig(
  ctx: TenantContext,
  repo: TenantDocumentStoreRepository = getRepositorySingleton(),
  baseConfig?: TenantConfiguration,
): Promise<TenantConfiguration> {
  const activeConfig = baseConfig ?? getActiveTenantConfiguration();
  const override = (await repo.getDocumentStoreTenantConfig(ctx)) ?? {};

  const hasOverride =
    override.documentStores !== undefined ||
    override.documentRouting !== undefined ||
    override.matterFolderNameTemplate !== undefined ||
    override.documentAccess !== undefined ||
    override.matterFolderTemplates !== undefined;
  if (!hasOverride) {
    return activeConfig;
  }

  const rawBase = baseConfig
    ? (baseConfig as unknown as Record<string, unknown>)
    : getActiveTenantRawBaseConfig();
  const overlay: Record<string, unknown> = {};
  if (override.documentStores) {
    overlay.documentStores = override.documentStores;
  }
  if (override.documentRouting) {
    overlay.documentRouting = override.documentRouting;
  }
  if (override.matterFolderNameTemplate) {
    overlay.matterFolderNameTemplate = override.matterFolderNameTemplate;
  }
  if (override.documentAccess) {
    overlay.documentAccess = override.documentAccess;
  }
  if (override.matterFolderTemplates) {
    overlay.matterFolderTemplates = override.matterFolderTemplates;
  }

  const validated = loadAndValidateTenantConfig(
    rawBase,
    overlay,
    activeConfig.environment,
    activeConfig.hostingMode,
  );
  return {
    ...activeConfig,
    documentStores: validated.documentStores,
    documentRouting: validated.documentRouting,
    matterFolderNameTemplate: validated.matterFolderNameTemplate,
    documentAccess: validated.documentAccess,
    matterFolderTemplates: validated.matterFolderTemplates,
  };
}

/**
 * Resolves the department and team for a person from their employment record or configured orgStructure.
 */
export function resolvePersonOrgAssignment(
  person: Person,
  store: DocStoreCatalogueView = EMPTY_DOC_STORE_CATALOGUE_VIEW,
): { departmentId: string; teamId: string } {
  const matchedDept = store.orgStructure.departments.find(
    (d) =>
      d.id === person.employment?.departmentId ||
      d.id === person.departmentId ||
      (Boolean(person.departmentId) &&
        d.legacyChoiceValueId === person.departmentId),
  );
  const deptId = person.employment?.departmentId || matchedDept?.id || '';
  const explicitTeamId = person.employment?.teamOrPracticeGroupId ?? '';
  return { departmentId: deptId, teamId: explicitTeamId };
}

/**
 * Resolves the Entra Object ID (`oid`) and UPN for an employee record.
 */
export function resolvePersonEntraIdentity(person: Person): {
  entraObjectId: string | undefined;
  upn: string;
} {
  const primaryEmail = (
    person.emails?.find((e) => e.isPrimary)?.address ||
    person.emails?.[0]?.address ||
    ''
  ).trim();

  if (person.tags?.includes('no-entra-id') || person.entraObjectId === '') {
    return {
      entraObjectId: undefined,
      upn: primaryEmail,
    };
  }

  return {
    entraObjectId: person.entraObjectId?.trim() || undefined,
    upn: primaryEmail,
  };
}

export interface BuildTenantContextOptions {
  session?: VerifiedEntraSessionPayload;
  mfaVerified?: boolean;
  correlationId?: string;
  organisationIds?: readonly string[];
}

export async function buildTenantContextForUser(
  userId: string,
  _store?: DocStoreCatalogueView,
  config: TenantConfiguration = getActiveTenantConfiguration(),
  options?: BuildTenantContextOptions,
): Promise<{
  ctx: TenantContext;
  store: DocStoreCatalogueView;
  user: Person;
  grantedPermissions: PermissionKey[];
  people: Person[];
  organisations: Organisation[];
  teams: Team[];
}> {
  const trimmedId = (userId ?? '').trim();
  if (!trimmedId) {
    const err = new Error(
      `UNAUTHENTICATED: Authenticated employee "${trimmedId}" was not found.`,
    ) as Error & { code: DocumentStoreErrorCode };
    err.code = 'reauthentication_required';
    throw err;
  }

  const verifiedSession =
    options?.session ??
    (getActiveActorSession()?.verifiedSession as
      | VerifiedEntraSessionPayload
      | undefined);

  const isSystemActor = trimmedId.startsWith('system:');
  const isUnitTestEnv = process.env.NODE_ENV === 'test';
  if (!verifiedSession && !isSystemActor && !isUnitTestEnv) {
    const err = new Error(
      `UNAUTHENTICATED: Verified Entra ID session is required for employee "${trimmedId}".`,
    ) as Error & { code: DocumentStoreErrorCode };
    err.code = 'reauthentication_required';
    throw err;
  }

  const prelimCtx = verifiedSession
    ? resolveCurrentTenantContext(
        createVerifiedSessionActorFromEntraSession(verifiedSession, {
          correlationId: options?.correlationId ?? `corr-${randomUUID()}`,
        }),
        config,
      )
    : createVerifiedTenantContext(
        {
          sub: trimmedId,
          tenantId: config.tenantId,
          roles: ['fee-earner'],
          mfaVerified: false,
        },
        config,
      );

  const partyRepo = getPartyRepository();
  const hrRepo = getHrAndRbacRepository();
  const catalogueRepo = getCatalogueRepository();
  const scopedOrgIds = Array.from(
    new Set(
      (options?.organisationIds ?? []).filter(
        (id): id is string => typeof id === 'string' && id.trim().length > 0,
      ),
    ),
  );
  const [people, organisations, teams, orgStructureRow, values] = await Promise.all([
    partyRepo.listAllPeople<Person>(prelimCtx, {
      employeesAndLeaversOnly: true,
    }),
    scopedOrgIds.length > 0
      ? partyRepo.listOrganisationsByIds<Organisation>(prelimCtx, scopedOrgIds)
      : Promise.resolve<Organisation[]>([]),
    hrRepo.listAllTeams<Team>(prelimCtx),
    catalogueRepo.getOrgStructureConfig<OrgStructureCatalogue>(prelimCtx),
    catalogueRepo.listAllChoiceValues<ChoiceValue>(prelimCtx),
  ]);
  const store: DocStoreCatalogueView = {
    orgStructure:
      orgStructureRow ??
      buildDefaultOrgStructure({ legalName: config.displayName }),
    values,
  };

  const user = people.find(
    (p) => p.id === trimmedId && p.isEmployee && !p.mergedIntoId,
  );
  if (!user) {
    const err = new Error(
      `UNAUTHENTICATED: Authenticated employee "${trimmedId}" was not found.`,
    ) as Error & { code: DocumentStoreErrorCode };
    err.code = 'reauthentication_required';
    throw err;
  }

  const resolvedPerms = resolvePersonPermissions(user, {
    allPeople: people,
    teams,
  });

  const grantedPermissions: PermissionKey[] = resolvedPerms;

  if (!verifiedSession) {
    const err = new Error(
      `UNAUTHENTICATED: Verified Entra ID session is required for employee "${user.id}".`,
    ) as Error & { code: DocumentStoreErrorCode };
    err.code = 'reauthentication_required';
    throw err;
  }
  if (verifiedSession.personId !== user.id) {
    const err = new Error(
      `TENANCY_ACTOR_MISMATCH: Verified session personId "${verifiedSession.personId}" does not match requested employee "${user.id}".`,
    ) as Error & { code: DocumentStoreErrorCode };
    err.code = 'access_denied';
    throw err;
  }

  const effectiveCtx =
    options?.mfaVerified === false
      ? Object.freeze({ ...prelimCtx, mfaVerified: false })
      : prelimCtx;

  return {
    ctx: effectiveCtx,
    store,
    user,
    grantedPermissions,
    people,
    organisations,
    teams,
  };
}

/**
 * Maps a `Matter` in `FirmStore` to its canonical `MatterRoutingSubject`.
 * Resolves department and team strictly from `matter.owningDepartmentId` and `matter.owningTeamId`
 * against the tenant's configured `orgStructure` without guessing or falling back.
 */
export function buildMatterRoutingSubject(
  matter: Matter,
  store: DocStoreCatalogueView = EMPTY_DOC_STORE_CATALOGUE_VIEW,
  people: readonly Person[] = [],
  organisations: readonly Organisation[] = [],
  activeBarriers: readonly Pick<
    InformationBarrierRecord,
    'status' | 'principals'
  >[] = [],
): MatterRoutingSubject {
  const orgDept = matter.owningDepartmentId
    ? store.orgStructure.departments.find(
        (d) =>
          d.id === matter.owningDepartmentId ||
          d.legacyChoiceValueId === matter.owningDepartmentId,
      )
    : undefined;

  const departmentId = orgDept?.id ?? '';
  const departmentCode = orgDept?.code ?? '';

  const orgTeam =
    matter.owningTeamId && departmentId
      ? store.orgStructure.teamsOrPracticeGroups.find(
          (t) =>
            t.id === matter.owningTeamId &&
            t.parentDepartmentId === departmentId,
        )
      : undefined;

  const teamId = orgTeam?.id ?? '';
  const teamCode = orgTeam?.code ?? '';

  const owningTeamMemberIds = people
    .filter((p) => {
      if (!p.isEmployee) return false;
      const assign = resolvePersonOrgAssignment(p, store);
      return (
        (Boolean(teamId) && assign.teamId === teamId) ||
        (Boolean(departmentId) && assign.departmentId === departmentId)
      );
    })
    .map((p) => p.id);

  const matterTeamMemberIds = Array.from(
    new Set(
      [
        matter.responsiblePartnerId,
        matter.supervisingPartnerId,
        matter.leadFeeEarnerId,
        ...(matter.teamMemberIds ?? []),
      ].filter((id): id is string => Boolean(id)),
    ),
  );

  const clientOrg = organisations.find((o) => o.id === matter.clientId);
  const clientNumber =
    clientOrg?.clientReference || matter.clientId || 'CLI-001';

  const isClosed =
    isClosedArchivedOrAbortedMatterStatus(matter.matterStatusId, store.values) ||
    Boolean(matter.closedAt);

  const activeOnly = activeBarriers.filter((b) => b.status === 'active');
  const hasActiveInformationBarrier = activeOnly.length > 0;
  const barrierEffectiveAllowedUserIds = hasActiveInformationBarrier
    ? extractEffectiveBarrierAllowedUserIds(activeOnly)
    : undefined;

  return {
    matterId: matter.id,
    matterNumber: matter.matterNumber || matter.id,
    clientNumber,
    matterDescription: matter.title || matter.shortDescription || 'Matter',
    departmentId,
    departmentCode,
    teamId,
    teamCode,
    workTypeId: matter.workTypeSubcategoryId || matter.practiceAreaId,
    practiceAreaId: matter.practiceAreaId,
    workTypeCode: matter.typeBadge || 'MAT',
    isRestricted: Boolean(
      matter.isStaffMatter || (matter.restrictedAccessUserIds?.length ?? 0) > 0,
    ),
    ...(hasActiveInformationBarrier
      ? {
          hasActiveInformationBarrier: true,
          barrierEffectiveAllowedUserIds,
        }
      : {}),
    restrictedAccessUserIds: matter.restrictedAccessUserIds ?? [],
    owningTeamMemberIds,
    matterTeamMemberIds,
    isClosed,
  };
}

let customBeforeMatterDocumentsCloseHook:
  | DocumentLifecycleDependencies['onBeforeMatterDocumentsClose']
  | undefined;

export function setBeforeMatterDocumentsCloseHookForTesting(
  hook:
    | DocumentLifecycleDependencies['onBeforeMatterDocumentsClose']
    | undefined,
): void {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      'SECURITY_ERROR: setBeforeMatterDocumentsCloseHookForTesting is only permitted in test environments.',
    );
  }
  customBeforeMatterDocumentsCloseHook = hook;
}

export function buildLifecycleDependencies(
  ctx: TenantContext,
  store: DocStoreCatalogueView = EMPTY_DOC_STORE_CATALOGUE_VIEW,
  config: TenantConfiguration = getActiveTenantConfiguration(),
  people: readonly Person[] = [],
): DocumentLifecycleDependencies {
  const repo = getRepositorySingleton();
  const registry = getRegistrySingleton();

  const protectedContainerPaths = new Set<string>();
  const addProtectedPathAndPrefixes = (rawPath: string) => {
    const cleaned = rawPath.trim().replace(/^\/+|\/+$/g, '');
    if (!cleaned) return;
    const segments = cleaned.split('/').filter(Boolean);
    let prefix = '';
    for (const seg of segments) {
      if (seg.includes('{')) break;
      prefix = prefix ? `${prefix}/${seg}` : seg;
      protectedContainerPaths.add(prefix);
    }
  };

  for (const rule of config.documentRouting ?? []) {
    if (rule.basePath) {
      addProtectedPathAndPrefixes(rule.basePath);
    }
  }

  for (const dept of store.orgStructure.departments ?? []) {
    if (dept.code) protectedContainerPaths.add(dept.code);
    if (dept.id) protectedContainerPaths.add(dept.id);
    for (const rule of config.documentRouting ?? []) {
      if (rule.basePath) {
        const renderedDept = rule.basePath
          .replace(/\{departmentCode\}/g, dept.code || '')
          .replace(/\{departmentId\}/g, dept.id || '');
        addProtectedPathAndPrefixes(renderedDept);
      }
    }
    for (const team of store.orgStructure.teamsOrPracticeGroups ?? []) {
      if (team.parentDepartmentId === dept.id) {
        if (dept.code && team.code) {
          protectedContainerPaths.add(`${dept.code}/${team.code}`);
        }
        if (dept.id && team.id) {
          protectedContainerPaths.add(`${dept.id}/${team.id}`);
        }
        for (const rule of config.documentRouting ?? []) {
          if (rule.basePath) {
            const renderedTeam = rule.basePath
              .replace(/\{departmentCode\}/g, dept.code || '')
              .replace(/\{departmentId\}/g, dept.id || '')
              .replace(/\{teamCode\}/g, team.code || '')
              .replace(/\{teamId\}/g, team.id || '');
            addProtectedPathAndPrefixes(renderedTeam);
          }
        }
      }
    }
  }

  return {
    repository: repo,
    getProvider: (storeId: string) => {
      const storeCfg = (config.documentStores ?? []).find(
        (s) => s.storeId === storeId,
      );
      if (!storeCfg) {
        throw new Error(`Document store "${storeId}" is not configured.`);
      }
      return registry.createProvider(ctx, storeCfg);
    },
    stores: config.documentStores ?? [],
    routingRules: config.documentRouting ?? [],
    accessConfig: config.documentAccess ?? {
      departmentEntraGroups: {},
      teamEntraGroups: {},
    },
    templatesConfig: config.matterFolderTemplates ?? {
      default: {
        templateId: 'tpl-default',
        version: 1,
        mode: 'replaces',
        nodes: [{ name: '01 Correspondence' }],
      },
    },
    matterFolderNameTemplate:
      config.matterFolderNameTemplate ??
      '{matterNumber} - {matterDescription}',
    protectedContainerPaths: Array.from(protectedContainerPaths),
    onBeforeMatterDocumentsClose: customBeforeMatterDocumentsCloseHook,
    resolveUserEntraObjectId: (_c: TenantContext, userId: string) => {
      const p = people.find((person) => person.id === userId);
      if (!p) return null;
      const info = resolvePersonEntraIdentity(p);
      if (!info.entraObjectId || !info.upn) return null;
      return {
        entraObjectId: info.entraObjectId,
        upn: info.upn,
        displayName: personDisplayName(p),
      };
    },
  };
}

function createAccessDeniedError(
  message: string,
): Error & { code: DocumentStoreErrorCode } {
  const err = new Error(message) as Error & { code: DocumentStoreErrorCode };
  err.code = 'access_denied';
  return err;
}

function assertAdminPermissionAndMfa(
  ctx: TenantContext,
  grantedPermissions: readonly string[],
  requiredAnyOf: readonly PermissionKey[],
): void {
  const permSet = new Set(grantedPermissions);
  const hasPermission = requiredAnyOf.some((p) => permSet.has(p));
  if (!hasPermission) {
    if (!ctx.mfaVerified) {
      throw createAccessDeniedError(
        `MFA_REQUIRED: Multi-factor authentication and ${requiredAnyOf.join(' or ')} permission are required for document store administration.`,
      );
    }
    throw createAccessDeniedError(
      `PERMISSION_DENIED: Requires ${requiredAnyOf.join(' or ')} permission.`,
    );
  }
  if (!ctx.mfaVerified) {
    throw createAccessDeniedError(
      'MFA_REQUIRED: Multi-factor authentication is required for document store administration.',
    );
  }
}

function createMatterTreeItemVerifier(
  provider: ReturnType<DocumentLifecycleDependencies['getProvider']>,
) {
  return async (
    userCtx: UserAccessContext,
    itemId: string,
    location: MatterDocumentLocationRecord,
  ): Promise<boolean> => {
    if (!itemId) return false;
    const allowedFolderIds = new Set<string>([
      location.providerFolderItemId,
      ...Object.values(location.folderItemMap ?? {}),
    ]);
    if (allowedFolderIds.has(itemId)) {
      return true;
    }

    let currentId: string | null | undefined = itemId;
    const visited = new Set<string>();
    for (let depth = 0; depth < 25 && currentId; depth++) {
      if (allowedFolderIds.has(currentId)) {
        return true;
      }
      if (currentId === 'root' || visited.has(currentId)) {
        return false;
      }
      visited.add(currentId);
      const item = await provider.getItem(userCtx, {
        storeId: location.storeId,
        siteId: location.providerSiteId,
        driveId: location.providerDriveId,
        itemId: currentId,
      });
      if (allowedFolderIds.has(item.itemId)) {
        return true;
      }
      if (item.parentItemId && allowedFolderIds.has(item.parentItemId)) {
        return true;
      }
      currentId = item.parentItemId;
    }
    return false;
  };
}

/**
 * Seeds sample files into a newly provisioned matter folder in the mocked SharePoint store
 * only when Demo Mode (`featureFlags.enableDemoMode`) is explicitly enabled in a non-live environment (R20).
 */
async function seedSampleDocumentsForMatterLocation(
  ctx: TenantContext,
  deps: DocumentLifecycleDependencies,
  matter: Matter,
  location: MatterDocumentLocationRecord,
  config: TenantConfiguration,
): Promise<void> {
  if (location.provisioningStatus !== 'provisioned') return;
  if (!isNonLiveDemoEnvironment(config)) {
    return;
  }

  const provider = deps.getProvider(location.storeId);
  const clientCareFolderId =
    location.folderItemMap['01 Client Care'] ?? location.providerFolderItemId;
  const correspondenceFolderId =
    location.folderItemMap['02 Correspondence'] ??
    location.providerFolderItemId;
  const draftsFolderId =
    location.folderItemMap['03 Drafts'] ?? location.providerFolderItemId;

  const provCtx: ProvisioningAccessContext = {
    kind: 'provisioning',
    tenantContext: {
      ...ctx,
      actorGroups: [],
    },
    triggerEvent: 'matter.documents.demo_seed',
  };

  try {
    const existing = await provider.listItems(provCtx, {
      storeId: location.storeId,
      libraryId: location.libraryId,
      siteId: location.providerSiteId,
      driveId: location.providerDriveId,
      folderItemId: clientCareFolderId,
    });
    if (existing.items.some((i) => i.itemType === 'file')) {
      return;
    }

    const seedFile = async (
      folderItemId: string,
      fileName: string,
      text: string,
      mimeType: string,
    ) => {
      const folderListing = await provider.listItems(provCtx, {
        storeId: location.storeId,
        libraryId: location.libraryId,
        siteId: location.providerSiteId,
        driveId: location.providerDriveId,
        folderItemId,
      });
      if (folderListing.items.some((item) => item.name === fileName)) {
        return;
      }
      const bytes = new TextEncoder().encode(text);
      const uploaded = await provider.uploadContent(
        provCtx,
        {
          storeId: location.storeId,
          libraryId: location.libraryId,
          siteId: location.providerSiteId,
          driveId: location.providerDriveId,
          folderItemId,
        },
        fileName,
        bytes,
        bytes.byteLength,
        {
          conflictBehavior: 'replace',
          mimeType,
        },
      );
      await deps.repository.appendAuditEvent(
        ctx,
        buildDocumentStoreAuditEvent({
          context: ctx,
          identityUsed: 'provisioning',
          triggerEvent: 'matter.documents.demo_seed',
          action: 'document:uploaded',
          matterId: matter.id,
          storeId: location.storeId,
          libraryId: location.libraryId,
          providerItemId: uploaded.itemId,
          outcome: 'succeeded',
        }),
      );
    };

    await seedFile(
      clientCareFolderId,
      `${matter.matterNumber} - Client Care & Engagement Letter.docx`,
      `Client Care & Engagement Letter for ${matter.matterNumber} — ${matter.title}`,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    await seedFile(
      correspondenceFolderId,
      `${matter.matterNumber} - Initial Attendance Note.docx`,
      `Initial Client Attendance Note for ${matter.matterNumber} — ${matter.title}`,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    await seedFile(
      draftsFolderId,
      `${matter.matterNumber} - Working Issues List.xlsx`,
      `Working Issues List & Draft Schedule for ${matter.matterNumber}`,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
  } catch {
    // Non-fatal if seeding sample files is skipped
  }
}

/**
 * Ensures a matter has been provisioned in its routed document store, returning its locations.
 */
export async function ensureMatterDocumentStoreProvisioned(
  matterId: string,
  userId: string,
  options?: BuildTenantContextOptions,
): Promise<{
  locations: MatterDocumentLocationRecord[];
  jobs: DocumentLifecycleJobRecord[];
}> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, user, grantedPermissions, people } =
    await buildTenantContextForUser(userId, undefined, baseCfg, options);
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);
  const deps = buildLifecycleDependencies(ctx, store, config, people);

  const hasRestrictedMatterAccess = grantedPermissions.includes(
    'matter:restricted:access',
  );
  const matter = await getMatterRepository().getMatterById<Matter>(
    ctx,
    matterId,
    {
      viewerId: user.id,
      hasRestrictedMatterAccess,
    },
  );
  if (!matter) {
    throw new Error(`Matter "${matterId}" not found.`);
  }

  let existing = await deps.repository.listMatterLocationsByMatterId(
    ctx,
    matterId,
  );

  const [matterOrgs, activeBarriers] = await Promise.all([
    loadOrganisationsForMatters(ctx, [matter]),
    getInformationBarrierRepository().listActiveBarriersForMatter(ctx, matter.id),
  ]);
  const subject = buildMatterRoutingSubject(
    matter,
    store,
    people,
    matterOrgs,
    activeBarriers,
  );
  if (existing.length === 0) {
    const provisioned = await provisionMatterDocumentsJob({
      ctx,
      deps,
      subject,
      triggerEvent: 'matter.documents.auto_provision',
    });
    await seedSampleDocumentsForMatterLocation(
      ctx,
      deps,
      matter,
      provisioned.location,
      config,
    );
    existing = await deps.repository.listMatterLocationsByMatterId(
      ctx,
      matterId,
    );
  } else {
    for (const loc of existing) {
      if (loc.provisioningStatus === 'provisioned') {
        try {
          const provider = deps.getProvider(loc.storeId);
          const provCtx: ProvisioningAccessContext = {
            kind: 'provisioning',
            tenantContext: ctx,
            triggerEvent: 'matter.hydrate_check',
          };
          await provider.getItem(provCtx, {
            storeId: loc.storeId,
            siteId: loc.providerSiteId,
            driveId: loc.providerDriveId,
            itemId: loc.providerFolderItemId,
          });
        } catch {
          const reprovisioned = await provisionMatterDocumentsJob({
            ctx,
            deps,
            subject,
            triggerEvent: 'matter.documents.rehydrate',
          });
          await seedSampleDocumentsForMatterLocation(
            ctx,
            deps,
            matter,
            reprovisioned.location,
            config,
          );
          existing = await deps.repository.listMatterLocationsByMatterId(
            ctx,
            matterId,
          );
        }
      }
    }
  }

  const jobs = await deps.repository.listLifecycleJobs(ctx, matterId);
  return { locations: existing, jobs };
}

async function loadOrganisationsForMatters(
  ctx: TenantContext,
  matters: readonly Matter[],
): Promise<Organisation[]> {
  const clientIds = Array.from(
    new Set(
      matters
        .map((m) => m.clientId)
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
    ),
  );
  if (clientIds.length === 0) return [];
  return getPartyRepository().listOrganisationsByIds<Organisation>(ctx, clientIds);
}

async function loadMatterByIdForAccessCheck(
  ctx: TenantContext,
  matterId: string,
): Promise<Matter | null> {
  return getMatterRepository().getMatterById<Matter>(ctx, matterId, {
    includeRestricted: true, // Reason: SharePoint permission-sync reconciles barriered matter folder state directly (`canPersonAccessMatter` applied downstream).
  });
}

/**
 * Retries a failed or pending matter document provisioning job idempotently.
 */
export async function retryMatterDocumentProvisioning(
  matterId: string,
  userId: string,
  options?: BuildTenantContextOptions,
): Promise<{
  location: MatterDocumentLocationRecord;
  job: DocumentLifecycleJobRecord;
}> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, user, grantedPermissions, people, organisations, teams } =
    await buildTenantContextForUser(
      userId,
      undefined,
      baseCfg,
      options,
    );
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);
  const deps = buildLifecycleDependencies(ctx, store, config, people);

  const matter = await loadMatterByIdForAccessCheck(ctx, matterId);
  if (!matter) {
    throw new Error(`Matter "${matterId}" not found.`);
  }

  const accessCheck = await checkMatterAccessForActor(
    ctx,
    user,
    matter,
    teams,
    config,
  );
  const permSet = new Set(grantedPermissions);
  const canRetry =
    accessCheck.canAccess &&
    !accessCheck.hasActiveInformationBarrier &&
    (!accessCheck.isRestricted ||
      accessCheck.isOnRestrictedAllowlist ||
      permSet.has('matter:restricted:access')) &&
    (permSet.has('document:edit') || permSet.has('document_store:configure'));

  if (!canRetry) {
    await deps.repository.appendAuditEvent(
      ctx,
      buildDocumentStoreAuditEvent({
        context: ctx,
        identityUsed: 'user',
        triggerEvent: 'matter.documents.manual_retry',
        action: 'lifecycle:matter:provisioned',
        matterId: matter.id,
        storeId: config.documentStores?.[0]?.storeId ?? 'default',
        outcome: 'denied',
        errorCode: 'access_denied',
      }),
    );
    throw createAccessDeniedError(
      'PERMISSION_DENIED: You do not have permission to retry provisioning for this matter.',
    );
  }

  const matterOrgs = await loadOrganisationsForMatters(ctx, [matter]);
  const subject = buildMatterRoutingSubject(
    matter,
    store,
    people,
    matterOrgs,
    accessCheck.activeBarriers,
  );
  const res = await provisionMatterDocumentsJob({
    ctx,
    deps,
    subject,
    triggerEvent: 'matter.documents.manual_retry',
  });
  await seedSampleDocumentsForMatterLocation(
    ctx,
    deps,
    matter,
    res.location,
    config,
  );
  return res;
}

/**
 * Links an existing folder in a configured document store to a matter.
 */
export async function linkExistingMatterDocumentFolder(params: {
  matterId: string;
  storeId: string;
  libraryId: string;
  folderUrlOrPath: string;
  applyMissingTemplateFolders?: boolean;
  allowRoutingMismatchOverride?: boolean;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  mfaVerified?: boolean;
  correlationId?: string;
}): Promise<{
  location: MatterDocumentLocationRecord;
  job: DocumentLifecycleJobRecord;
}> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, user, grantedPermissions, people, organisations, teams } =
    await buildTenantContextForUser(
      params.userId ?? '',
      undefined,
      baseCfg,
      {
        session: params.session,
        mfaVerified: params.mfaVerified,
        correlationId: params.correlationId,
      },
    );
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);
  const deps = buildLifecycleDependencies(ctx, store, config, people);

  const matter = await loadMatterByIdForAccessCheck(ctx, params.matterId);
  if (!matter) {
    throw new Error(`Matter "${params.matterId}" not found.`);
  }

  const accessCheck = await checkMatterAccessForActor(
    ctx,
    user,
    matter,
    teams,
    config,
  );
  const permSet = new Set(grantedPermissions);
  const canLink =
    accessCheck.canAccess &&
    (!accessCheck.hasActiveInformationBarrier ||
      accessCheck.isOnRestrictedAllowlist) &&
    (!accessCheck.isRestricted ||
      accessCheck.isOnRestrictedAllowlist ||
      permSet.has('matter:restricted:access')) &&
    permSet.has('document_store:configure') &&
    ctx.mfaVerified;

  if (!canLink) {
    await deps.repository.appendAuditEvent(
      ctx,
      buildDocumentStoreAuditEvent({
        context: ctx,
        identityUsed: 'user',
        triggerEvent: 'matter.folder.linked',
        action: 'lifecycle:matter:linked',
        matterId: matter.id,
        storeId: params.storeId,
        libraryId: params.libraryId,
        outcome: 'denied',
        errorCode: 'access_denied',
      }),
    );
    throw createAccessDeniedError(
      'PERMISSION_DENIED: You do not have permission to link a document store folder to this matter.',
    );
  }

  const matterOrgs = await loadOrganisationsForMatters(ctx, [matter]);
  const subject = buildMatterRoutingSubject(
    matter,
    store,
    people,
    matterOrgs,
    accessCheck.activeBarriers,
  );
  return linkExistingMatterFolderJob({
    ctx,
    deps,
    subject,
    storeId: params.storeId,
    libraryId: params.libraryId,
    folderUrlOrPath: params.folderUrlOrPath,
    applyMissingTemplateFolders: params.applyMissingTemplateFolders ?? true,
    allowRoutingMismatchOverride: Boolean(
      params.allowRoutingMismatchOverride &&
        permSet.has('document_store:configure') &&
        ctx.mfaVerified,
    ),
  });
}

/**
 * Synchronises matter lifecycle changes (team, restriction, department, closure, reopening)
 * to its linked document store folders.
 */
export async function syncMatterLifecycleToDocumentStore(params: {
  matterId: string;
  event: 'updated' | 'closed' | 'reopened';
  departmentChangeStrategy?: DepartmentChangeStrategy;
  userId: string;
}): Promise<{
  locations: MatterDocumentLocationRecord[];
  jobs: DocumentLifecycleJobRecord[];
}> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, people, organisations } = await buildTenantContextForUser(
    params.userId,
    undefined,
    baseCfg,
  );
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);
  const deps = buildLifecycleDependencies(ctx, store, config, people);

  const matter = await loadMatterByIdForAccessCheck(ctx, params.matterId);
  if (!matter) {
    return { locations: [], jobs: [] };
  }

  const [matterOrgs, activeBarriers] = await Promise.all([
    loadOrganisationsForMatters(ctx, [matter]),
    getInformationBarrierRepository().listActiveBarriersForMatter(ctx, matter.id),
  ]);
  const subject = buildMatterRoutingSubject(
    matter,
    store,
    people,
    matterOrgs,
    activeBarriers,
  );
  if (params.event === 'closed') {
    return closeMatterFolderJob({ ctx, deps, subject });
  }
  if (params.event === 'reopened') {
    return reopenMatterFolderJob({ ctx, deps, subject });
  }
  return recalculateMatterPermissionsJob({
    ctx,
    deps,
    subject,
    departmentChangeStrategy:
      params.departmentChangeStrategy ?? 'repermission_in_place',
  });
}

const pendingLifecycleSyncPromises = new Set<Promise<unknown>>();

export async function flushDocumentLifecycleSyncForTesting(): Promise<void> {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error(
      'SECURITY_ERROR: flushDocumentLifecycleSyncForTesting is only permitted when NODE_ENV === "test".',
    );
  }
  while (
    pendingLifecycleSyncPromises.size > 0 ||
    pendingLifecycleDrainPromises.size > 0
  ) {
    const batch = [
      ...Array.from(pendingLifecycleSyncPromises),
      ...Array.from(pendingLifecycleDrainPromises),
    ];
    await Promise.allSettled(batch);
  }
}

/**
 * Updates document store location records and applies permission changes through `DocumentStoreProvider.setPermissions`
 * via the canonical lifecycle jobs (`closeMatterFolderJob`, `reopenMatterFolderJob`, `recalculateMatterPermissionsJob`,
 * all executed through `runTenantBackgroundJob`).
 * Fails closed synchronously with `UNAUTHENTICATED` if `userId` is missing or unknown; logs and records failed jobs &
 * reconciliation findings on provider failure without writing premature `succeeded` records.
 */
export function syncMatterLifecycleOnSaveSync(params: {
  matter: Matter;
  previousMatter?: Matter | null;
  departmentChangeStrategy?: DepartmentChangeStrategy;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  correlationId?: string;
  store?: DocStoreCatalogueView;
}): Promise<{ ok: boolean; errorCode?: DocumentStoreErrorCode }> {
  const trimmedUserId = (params.userId ?? '').trim();
  if (!trimmedUserId) {
    const err = new Error(
      `UNAUTHENTICATED: Authenticated employee "${trimmedUserId}" was not found.`,
    ) as Error & { code: DocumentStoreErrorCode };
    err.code = 'reauthentication_required';
    throw err;
  }
  const verifiedSession =
    params.session ??
    (getActiveActorSession()?.verifiedSession as
      | VerifiedEntraSessionPayload
      | undefined);
  if (!verifiedSession) {
    const err = new Error(
      `UNAUTHENTICATED: Verified Entra ID session is required for employee "${trimmedUserId}".`,
    ) as Error & { code: DocumentStoreErrorCode };
    err.code = 'reauthentication_required';
    throw err;
  }

  const baseCfg = getActiveTenantConfiguration();

  const runPromise = (async () => {
    const { ctx, store, people, organisations } = await buildTenantContextForUser(
      trimmedUserId,
      params.store,
      baseCfg,
      {
        session: params.session,
        correlationId: params.correlationId,
        organisationIds: [params.matter.clientId, params.previousMatter?.clientId].filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0,
        ),
      },
    );
    const repo = getRepositorySingleton();
    const config = await loadActiveDocumentTenantConfig(ctx, repo);
    const deps = buildLifecycleDependencies(ctx, store, config, people);
    const existingLocs = await deps.repository.listMatterLocationsByMatterId(
      ctx,
      params.matter.id,
    );
    if (existingLocs.length === 0) {
      return { ok: true };
    }

    const jobIdsBefore = new Set(
      (await deps.repository.listLifecycleJobs(ctx, params.matter.id)).map(
        (j) => j.id,
      ),
    );
    let event: 'updated' | 'closed' | 'reopened' = 'updated';
    try {
      const activeBarriers =
        await getInformationBarrierRepository().listActiveBarriersForMatter(
          ctx,
          params.matter.id,
        );
      const subject = buildMatterRoutingSubject(
        params.matter,
        store,
        people,
        organisations,
        activeBarriers,
      );
      const prevClosed = params.previousMatter
        ? buildMatterRoutingSubject(
            params.previousMatter,
            store,
            people,
            organisations,
            activeBarriers,
          ).isClosed
        : false;
      event =
        !prevClosed && subject.isClosed
          ? 'closed'
          : prevClosed && !subject.isClosed
            ? 'reopened'
            : 'updated';

      let jobRes: { jobs: Array<{ status: string; lastErrorCode: string | null }> };
      if (event === 'closed') {
        jobRes = await closeMatterFolderJob({ ctx, deps, subject });
      } else if (event === 'reopened') {
        jobRes = await reopenMatterFolderJob({ ctx, deps, subject });
      } else {
        jobRes = await recalculateMatterPermissionsJob({
          ctx,
          deps,
          subject,
          departmentChangeStrategy:
            params.departmentChangeStrategy ?? 'repermission_in_place',
        });
      }
      const failedJob = jobRes.jobs.find((j) => j.status === 'failed');
      if (failedJob) {
        return {
          ok: false,
          errorCode:
            (failedJob.lastErrorCode as DocumentStoreErrorCode | null) ??
            'unavailable',
        };
      }
      return { ok: true };
    } catch (err) {
      const normalised = normaliseDocumentStoreError(err);
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'document_store.lifecycle_sync_failed',
          tenantId: ctx.tenantId,
          correlationId: ctx.correlationId,
          code: normalised.code,
        }),
      );
      const jobsAfter = await deps.repository.listLifecycleJobs(
        ctx,
        params.matter.id,
      );
      const hasNewFailedJob = jobsAfter.some(
        (j) => !jobIdsBefore.has(j.id) && j.status === 'failed',
      );
      if (!hasNewFailedJob) {
        const nowIso = new Date().toISOString();
        const jobType =
          event === 'closed'
            ? 'close_matter_folder'
            : event === 'reopened'
              ? 'reopen_matter_folder'
              : 'recalculate_permissions';
        await deps.repository.putLifecycleJob(ctx, {
          id: `job-lifecycle-fail-${randomUUID()}`,
          tenantId: ctx.tenantId,
          correlationId: ctx.correlationId,
          storeId: existingLocs[0]?.storeId ?? 'default',
          matterId: params.matter.id,
          jobType,
          status: 'failed',
          attemptCount: 1,
          maxAttempts: 3,
          triggeredByUserId: ctx.actorId ?? null,
          triggerEvent: `matter.lifecycle.${event}`,
          payload: { event },
          result: null,
          lastErrorCode: normalised.code,
          lastErrorMessage: normalised.code,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
      return { ok: false, errorCode: normalised.code };
    }
  })();

  pendingLifecycleSyncPromises.add(runPromise);
  void runPromise
    .finally(() => {
      pendingLifecycleSyncPromises.delete(runPromise);
    })
    .catch(() => {});
  return runPromise;
}

async function checkMatterAccessForActor(
  ctx: TenantContext,
  user: Person,
  matter: Matter,
  teams: Team[],
  config: TenantConfiguration,
): Promise<{
  canAccess: boolean;
  isRestricted: boolean;
  hasActiveInformationBarrier: boolean;
  isOnRestrictedAllowlist: boolean;
  activeBarriers: InformationBarrierRecord[];
}> {
  const roles = resolveEmployeeRoles(user, teams);
  const barrierRepo = getInformationBarrierRepository();
  const [activeBarriersMap, barrierContext] = await Promise.all([
    barrierRepo.listActiveBarriersForMatterIds(ctx, [matter.id]),
    barrierRepo.listBarrierContextForTargets(
      ctx,
      user.id,
      collectBarrierTargetKeysForRecords({ matters: [matter] }),
    ),
  ]);
  const activeBarriers = activeBarriersMap.get(matter.id) ?? [];
  const hasActiveInformationBarrier = activeBarriers.length > 0;
  const isRestricted = Boolean(
    matter.isStaffMatter || (matter.restrictedAccessUserIds?.length ?? 0) > 0,
  );
  const effectiveBarrierAllowed = hasActiveInformationBarrier
    ? extractEffectiveBarrierAllowedUserIds(activeBarriers)
    : [];
  const hasExplicitMatterAllowList =
    Array.isArray(matter.restrictedAccessUserIds) &&
    matter.restrictedAccessUserIds.length > 0;
  const isOnRestrictedAllowlist = hasActiveInformationBarrier
    ? effectiveBarrierAllowed.includes(user.id)
    : isRestricted &&
      Boolean(
        hasExplicitMatterAllowList
          ? matter.restrictedAccessUserIds!.includes(user.id)
          : isViewerNamedMatterParticipant(matter, user.id),
      );
  const subject = toMatterAccessSubject(matter);

  const activeActorSession = getActiveActorSession();
  const canAccess = canActorAccessMatterRecord(
    {
      id: user.id,
      tenantId: config.tenantId,
      roles,
      tokenRoles:
        activeActorSession && activeActorSession.personId === user.id
          ? activeActorSession.tokenRoles
          : [],
      departmentId: user.departmentId ?? user.employment?.departmentId ?? null,
      permissionOverrides: user.permissionOverrides ?? null,
      documentPermissions: user.documentPermissions,
    },
    subject,
    config,
    barrierContext,
  );

  return {
    canAccess,
    isRestricted,
    hasActiveInformationBarrier,
    isOnRestrictedAllowlist,
    activeBarriers,
  };
}

/**
 * Lists items and effective access inside a matter's document store folder **as the signed-in user**
 * (using the OBO delegated identity).
 */
export async function browseMatterDocumentStoreFolder(params: {
  matterId: string;
  locationId?: string;
  folderItemId?: string;
  cursor?: string;
  pageSize?: number;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  correlationId?: string;
}): Promise<{
  requiresEntraSignIn?: boolean;
  entraSignInExplanation?: string;
  stores: DocumentStoreConfig[];
  locations: MatterDocumentLocationRecord[];
  activeLocation: MatterDocumentLocationRecord | null;
  currentFolder: DocumentStoreItem | null;
  itemsPage: DocumentStoreListPage | null;
  effectiveAccess: DocumentEffectiveAccess | null;
  isRestrictedMatter: boolean;
  isClosedMatter: boolean;
  jobs: DocumentLifecycleJobRecord[];
  errorCode?: string;
  errorMessage?: string;
}> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, user, grantedPermissions, people, organisations, teams } =
    await buildTenantContextForUser(
      params.userId ?? '',
      undefined,
      baseCfg,
      { session: params.session, correlationId: params.correlationId },
    );
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);
  const deps = buildLifecycleDependencies(ctx, store, config, people);

  const matter = await loadMatterByIdForAccessCheck(ctx, params.matterId);
  if (!matter) {
    throw new Error(`Matter "${params.matterId}" not found.`);
  }

  // 1. Check 1Squared RBAC + matter access FIRST before any Entra check, location read, or provisioning/seeding!
  const accessCheck = await checkMatterAccessForActor(
    ctx,
    user,
    matter,
    teams,
    config,
  );
  const permSet = new Set(grantedPermissions);
  const hasViewPerm = permSet.has('document:view');
  const blockedByBarrier =
    accessCheck.hasActiveInformationBarrier && !accessCheck.isOnRestrictedAllowlist;
  const blockedByRestricted =
    accessCheck.isRestricted &&
    !accessCheck.isOnRestrictedAllowlist &&
    !permSet.has('matter:restricted:access');

  if (!hasViewPerm || blockedByBarrier || blockedByRestricted || !accessCheck.canAccess) {
    const denyReason = !hasViewPerm
      ? 'rbac_denied'
      : blockedByBarrier || blockedByRestricted
        ? 'restricted_matter_denied'
        : 'matter_access_denied';
    await deps.repository.appendAuditEvent(
      ctx,
      buildDocumentStoreAuditEvent({
        context: ctx,
        identityUsed: 'user',
        triggerEvent: 'user.document:listed',
        action: 'document:listed',
        matterId: matter.id,
        storeId: config.documentStores?.[0]?.storeId ?? 'default',
        libraryId:
          config.documentStores?.[0]?.sharepoint?.libraries?.[0]?.libraryId ??
          'default',
        providerItemId: params.folderItemId ?? null,
        outcome: 'denied',
        errorCode: denyReason,
      }),
    );
    return {
      stores: [],
      locations: [],
      activeLocation: null,
      currentFolder: null,
      itemsPage: null,
      effectiveAccess: null,
      isRestrictedMatter: false,
      isClosedMatter: false,
      jobs: [],
      errorCode: 'access_denied',
      errorMessage:
        'You do not have permission to view or modify this folder or document.',
    };
  }

  const matterOrgs = await loadOrganisationsForMatters(ctx, [matter]);
  const subject = buildMatterRoutingSubject(
    matter,
    store,
    people,
    matterOrgs,
    accessCheck.activeBarriers,
  );

  if (!ctx.entraObjectId) {
    const [existingLocs, existingJobs] = await Promise.all([
      deps.repository.listMatterLocationsByMatterId(ctx, params.matterId),
      deps.repository.listLifecycleJobs(ctx, params.matterId),
    ]);
    return {
      requiresEntraSignIn: true,
      entraSignInExplanation:
        'Document store browsing and editing require you to sign in with your firm Microsoft Entra ID account so SharePoint can enforce your individual permissions and audit trail.',
      stores: config.documentStores ?? [],
      locations: existingLocs,
      activeLocation: existingLocs[0] ?? null,
      currentFolder: null,
      itemsPage: null,
      effectiveAccess: null,
      isRestrictedMatter: subject.isRestricted,
      isClosedMatter: subject.isClosed,
      jobs: existingJobs,
    };
  }

  const { locations, jobs } = await ensureMatterDocumentStoreProvisioned(
    params.matterId,
    user.id,
    {
      session: params.session,
      correlationId: ctx.correlationId,
    },
  );

  const requestedLocation = params.locationId
    ? await deps.repository.getMatterLocationById(ctx, params.locationId)
    : undefined;

  const activeLocation =
    (params.locationId
      ? locations.find((l) => l.id === params.locationId)
      : undefined) ??
    locations.find((l) => {
      const st = (config.documentStores ?? []).find(
        (s) => s.storeId === l.storeId,
      );
      return st?.isDefault;
    }) ??
    locations[0] ??
    null;

  if (
    !params.locationId &&
    (!activeLocation || activeLocation.provisioningStatus !== 'provisioned')
  ) {
    return {
      stores: config.documentStores ?? [],
      locations,
      activeLocation,
      currentFolder: null,
      itemsPage: null,
      effectiveAccess: null,
      isRestrictedMatter: subject.isRestricted,
      isClosedMatter: subject.isClosed,
      jobs,
    };
  }

  const fallbackStoreId =
    activeLocation?.storeId ??
    requestedLocation?.storeId ??
    config.documentStores?.[0]?.storeId ??
    'default';
  const fallbackLibraryId =
    activeLocation?.libraryId ??
    requestedLocation?.libraryId ??
    config.documentStores?.[0]?.sharepoint?.libraries?.[0]?.libraryId ??
    'default';

  const targetFolderId =
    params.folderItemId || activeLocation?.providerFolderItemId || 'root';
  const provider = deps.getProvider(fallbackStoreId);

  try {
    const result = await executeUserMatterDocumentOperation(
      {
        ctx,
        requiredPermission: 'document:view',
        grantedPermissions,
        matterId: matter.id,
        canAccessMatterIn1Squared: accessCheck.canAccess,
        isRestrictedMatter: accessCheck.isRestricted,
        isUserOnRestrictedAllowlist: accessCheck.isOnRestrictedAllowlist,
        storeId: fallbackStoreId,
        libraryId: fallbackLibraryId,
        providerItemId: targetFolderId,
        locationId: params.locationId ?? activeLocation?.id,
        location: params.locationId
          ? (requestedLocation ?? null)
          : activeLocation,
        targetItemIds: [targetFolderId],
        verifyItemInMatterTree: createMatterTreeItemVerifier(provider),
        auditAction: 'document:listed',
        repository: deps.repository,
      },
      async (userCtx) => {
        const loc = activeLocation!;
        const [currentFolder, itemsPage, effectiveAccess] = await Promise.all([
          provider.getItem(userCtx, {
            storeId: loc.storeId,
            siteId: loc.providerSiteId,
            driveId: loc.providerDriveId,
            itemId: targetFolderId,
          }),
          provider.listItems(
            userCtx,
            {
              storeId: loc.storeId,
              libraryId: loc.libraryId,
              siteId: loc.providerSiteId,
              driveId: loc.providerDriveId,
              folderItemId: targetFolderId,
            },
            { pageSize: params.pageSize ?? 100, cursor: params.cursor },
          ),
          provider.getEffectiveAccess(userCtx, {
            storeId: loc.storeId,
            siteId: loc.providerSiteId,
            driveId: loc.providerDriveId,
            itemId: targetFolderId,
          }),
        ]);
        return { currentFolder, itemsPage, effectiveAccess };
      },
    );

    return {
      stores: config.documentStores ?? [],
      locations,
      activeLocation,
      currentFolder: result.currentFolder,
      itemsPage: result.itemsPage,
      effectiveAccess: result.effectiveAccess,
      isRestrictedMatter: subject.isRestricted,
      isClosedMatter: subject.isClosed,
      jobs,
    };
  } catch (err) {
    const normalised = normaliseDocumentStoreError(err);
    const isAccessDenied = normalised.code === 'access_denied';
    return {
      stores: isAccessDenied ? [] : (config.documentStores ?? []),
      locations: isAccessDenied ? [] : locations,
      activeLocation: isAccessDenied ? null : activeLocation,
      currentFolder: null,
      itemsPage: null,
      effectiveAccess: null,
      isRestrictedMatter: isAccessDenied ? false : subject.isRestricted,
      isClosedMatter: isAccessDenied ? false : subject.isClosed,
      jobs: isAccessDenied ? [] : jobs,
      errorCode: normalised.code,
      errorMessage: normalised.userMessage,
    };
  }
}

/**
 * Performs a delegated user-context file upload into a matter folder.
 */
export async function uploadMatterStoreDocument(params: {
  matterId: string;
  locationId: string;
  folderItemId: string;
  fileName: string;
  bytes: Uint8Array;
  mimeType?: string;
  conflictBehavior?: DocumentConflictBehavior;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  correlationId?: string;
}): Promise<DocumentStoreItem> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, user, grantedPermissions, people, teams } =
    await buildTenantContextForUser(
      params.userId ?? '',
      undefined,
      baseCfg,
      { session: params.session, correlationId: params.correlationId },
    );
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);
  const deps = buildLifecycleDependencies(ctx, store, config, people);
  const matter = await loadMatterByIdForAccessCheck(ctx, params.matterId);
  if (!matter) throw new Error('Matter not found.');

  const loc = await deps.repository.getMatterLocationById(
    ctx,
    params.locationId,
  );
  const matterLoc =
    loc?.matterId === matter.id
      ? loc
      : ((await deps.repository.listMatterLocationsByMatterId(ctx, matter.id))[0] ??
        loc);
  const fallbackStoreId =
    matterLoc?.storeId ?? config.documentStores?.[0]?.storeId ?? 'default';
  const fallbackLibraryId =
    matterLoc?.libraryId ??
    config.documentStores?.[0]?.sharepoint?.libraries?.[0]?.libraryId ??
    'default';

  const accessCheck = await checkMatterAccessForActor(
    ctx,
    user,
    matter,
    teams,
    config,
  );
  const provider = deps.getProvider(fallbackStoreId);

  return executeUserMatterDocumentOperation(
    {
      ctx,
      requiredPermission: 'document:upload',
      grantedPermissions,
      matterId: matter.id,
      canAccessMatterIn1Squared: accessCheck.canAccess,
      isRestrictedMatter: accessCheck.isRestricted,
      hasActiveInformationBarrier: accessCheck.hasActiveInformationBarrier,
      isUserOnRestrictedAllowlist: accessCheck.isOnRestrictedAllowlist,
      storeId: fallbackStoreId,
      libraryId: fallbackLibraryId,
      providerItemId: params.folderItemId,
      locationId: params.locationId,
      location: loc ?? null,
      targetItemIds: [params.folderItemId],
      verifyItemInMatterTree: createMatterTreeItemVerifier(provider),
      auditAction: 'document:uploaded',
      repository: deps.repository,
    },
    async (userCtx) =>
      provider.uploadContent(
        userCtx,
        {
          storeId: loc!.storeId,
          libraryId: loc!.libraryId,
          siteId: loc!.providerSiteId,
          driveId: loc!.providerDriveId,
          folderItemId: params.folderItemId,
        },
        params.fileName,
        params.bytes,
        params.bytes.byteLength,
        {
          conflictBehavior: params.conflictBehavior ?? 'rename',
          mimeType: params.mimeType,
        },
      ),
  );
}

/**
 * Downloads a file from a matter's document store folder as the signed-in user.
 */
export async function downloadMatterStoreDocument(params: {
  matterId: string;
  locationId: string;
  itemId: string;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  correlationId?: string;
}): Promise<{
  bytes: Uint8Array;
  fileName: string;
  mimeType: string;
}> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, user, grantedPermissions, people, teams } =
    await buildTenantContextForUser(
      params.userId ?? '',
      undefined,
      baseCfg,
      { session: params.session, correlationId: params.correlationId },
    );
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);
  const deps = buildLifecycleDependencies(ctx, store, config, people);
  const matter = await loadMatterByIdForAccessCheck(ctx, params.matterId);
  if (!matter) throw new Error('Matter not found.');

  const loc = await deps.repository.getMatterLocationById(
    ctx,
    params.locationId,
  );
  const matterLoc =
    loc?.matterId === matter.id
      ? loc
      : ((await deps.repository.listMatterLocationsByMatterId(ctx, matter.id))[0] ??
        loc);
  const fallbackStoreId =
    matterLoc?.storeId ?? config.documentStores?.[0]?.storeId ?? 'default';
  const fallbackLibraryId =
    matterLoc?.libraryId ??
    config.documentStores?.[0]?.sharepoint?.libraries?.[0]?.libraryId ??
    'default';

  const accessCheck = await checkMatterAccessForActor(
    ctx,
    user,
    matter,
    teams,
    config,
  );
  const provider = deps.getProvider(fallbackStoreId);

  const dl = await executeUserMatterDocumentOperation(
    {
      ctx,
      requiredPermission: 'document:download',
      grantedPermissions,
      matterId: matter.id,
      canAccessMatterIn1Squared: accessCheck.canAccess,
      isRestrictedMatter: accessCheck.isRestricted,
      hasActiveInformationBarrier: accessCheck.hasActiveInformationBarrier,
      isUserOnRestrictedAllowlist: accessCheck.isOnRestrictedAllowlist,
      storeId: fallbackStoreId,
      libraryId: fallbackLibraryId,
      providerItemId: params.itemId,
      locationId: params.locationId,
      location: loc ?? null,
      targetItemIds: [params.itemId],
      verifyItemInMatterTree: createMatterTreeItemVerifier(provider),
      auditAction: 'document:downloaded',
      repository: deps.repository,
    },
    async (userCtx) =>
      provider.downloadContent(userCtx, {
        storeId: loc!.storeId,
        siteId: loc!.providerSiteId,
        driveId: loc!.providerDriveId,
        itemId: params.itemId,
      }),
  );

  const reader = dl.stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    bytes.set(c, offset);
    offset += c.byteLength;
  }

  return {
    bytes,
    fileName: dl.fileName,
    mimeType: dl.mimeType,
  };
}

/**
 * Performs folder creation, rename, move, delete, or getWebUrl as the signed-in user.
 */
export async function mutateMatterStoreItem(params: {
  matterId: string;
  locationId: string;
  action: 'create_folder' | 'rename' | 'move' | 'delete' | 'get_web_url';
  itemId?: string;
  parentFolderItemId?: string;
  destinationFolderItemId?: string;
  name?: string;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  correlationId?: string;
}): Promise<{
  item?: DocumentStoreItem;
  webUrl?: string;
  openInAppUrl?: string;
}> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, user, grantedPermissions, people, teams } =
    await buildTenantContextForUser(
      params.userId ?? '',
      undefined,
      baseCfg,
      { session: params.session, correlationId: params.correlationId },
    );
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);
  const deps = buildLifecycleDependencies(ctx, store, config, people);
  const matter = await loadMatterByIdForAccessCheck(ctx, params.matterId);
  if (!matter) throw new Error('Matter not found.');

  const loc = await deps.repository.getMatterLocationById(
    ctx,
    params.locationId,
  );
  const matterLoc =
    loc?.matterId === matter.id
      ? loc
      : ((await deps.repository.listMatterLocationsByMatterId(ctx, matter.id))[0] ??
        loc);
  const fallbackStoreId =
    matterLoc?.storeId ?? config.documentStores?.[0]?.storeId ?? 'default';
  const fallbackLibraryId =
    matterLoc?.libraryId ??
    config.documentStores?.[0]?.sharepoint?.libraries?.[0]?.libraryId ??
    'default';

  const accessCheck = await checkMatterAccessForActor(
    ctx,
    user,
    matter,
    teams,
    config,
  );
  const provider = deps.getProvider(fallbackStoreId);

  const permMap = {
    create_folder: 'document:upload' as const,
    rename: 'document:edit' as const,
    move: 'document:edit' as const,
    delete: 'document:delete' as const,
    get_web_url: 'document:view' as const,
  };
  const auditMap = {
    create_folder: 'document:folder_created' as const,
    rename: 'document:renamed' as const,
    move: 'document:moved' as const,
    delete: 'document:deleted' as const,
    get_web_url: 'document:listed' as const,
  };

  return executeUserMatterDocumentOperation(
    {
      ctx,
      requiredPermission: permMap[params.action],
      grantedPermissions,
      matterId: matter.id,
      canAccessMatterIn1Squared: accessCheck.canAccess,
      isRestrictedMatter: accessCheck.isRestricted,
      hasActiveInformationBarrier: accessCheck.hasActiveInformationBarrier,
      isUserOnRestrictedAllowlist: accessCheck.isOnRestrictedAllowlist,
      storeId: fallbackStoreId,
      libraryId: fallbackLibraryId,
      providerItemId: params.itemId ?? params.parentFolderItemId ?? null,
      locationId: params.locationId,
      location: loc ?? null,
      targetItemIds: [
        params.itemId,
        params.parentFolderItemId,
        params.destinationFolderItemId,
      ],
      verifyItemInMatterTree: createMatterTreeItemVerifier(provider),
      auditAction: auditMap[params.action],
      repository: deps.repository,
    },
    async (userCtx) => {
      const verifiedLoc = loc!;
      switch (params.action) {
        case 'create_folder': {
          const item = await provider.createFolder(
            userCtx,
            {
              storeId: verifiedLoc.storeId,
              libraryId: verifiedLoc.libraryId,
              siteId: verifiedLoc.providerSiteId,
              driveId: verifiedLoc.providerDriveId,
              folderItemId:
                params.parentFolderItemId ?? verifiedLoc.providerFolderItemId,
            },
            params.name ?? 'New Folder',
            'fail',
          );
          return { item };
        }
        case 'rename': {
          const item = await provider.renameItem(
            userCtx,
            {
              storeId: verifiedLoc.storeId,
              siteId: verifiedLoc.providerSiteId,
              driveId: verifiedLoc.providerDriveId,
              itemId: params.itemId!,
            },
            params.name ?? 'Renamed',
          );
          return { item };
        }
        case 'move': {
          const item = await provider.moveItem(
            userCtx,
            {
              storeId: verifiedLoc.storeId,
              siteId: verifiedLoc.providerSiteId,
              driveId: verifiedLoc.providerDriveId,
              itemId: params.itemId!,
            },
            {
              storeId: verifiedLoc.storeId,
              libraryId: verifiedLoc.libraryId,
              siteId: verifiedLoc.providerSiteId,
              driveId: verifiedLoc.providerDriveId,
              folderItemId:
                params.destinationFolderItemId ??
                verifiedLoc.providerFolderItemId,
            },
            params.name,
          );
          return { item };
        }
        case 'delete': {
          await provider.deleteItem(userCtx, {
            storeId: verifiedLoc.storeId,
            siteId: verifiedLoc.providerSiteId,
            driveId: verifiedLoc.providerDriveId,
            itemId: params.itemId!,
          });
          return {};
        }
        case 'get_web_url': {
          const urls = await provider.getWebUrl(userCtx, {
            storeId: verifiedLoc.storeId,
            siteId: verifiedLoc.providerSiteId,
            driveId: verifiedLoc.providerDriveId,
            itemId: params.itemId!,
          });
          return urls;
        }
      }
    },
  );
}

// ============================================================================
// Admin Operations (Stores, Connection Test, URL Resolution, Routing, Templates, Access Review)
// ============================================================================

export interface ExhaustedDocumentLifecycleJobView {
  id: string;
  jobType: DocumentLifecycleJobRecord['jobType'];
  storeId: string;
  matterId: string | null;
  matterNumber: string | null;
  matterName: string;
  isRestricted: boolean;
  attemptCount: number;
  maxAttempts: number;
  lastErrorCode: string | null;
  updatedAt: string;
  createdAt: string;
}

export interface DocumentLifecycleDrainResult {
  attemptedCount: number;
  succeededCount: number;
  supersededCount: number;
  failedRetryableCount: number;
  failedPermanentCount: number;
  stoppedByBudget: boolean;
}

export interface DocumentStoresAdminDashboardData {
  config: {
    documentStores: DocumentStoreConfig[];
    documentRouting: DocumentRoutingRule[];
    matterFolderNameTemplate: string;
    documentAccess: DocumentAccessConfig;
    matterFolderTemplates: MatterFolderTemplatesConfig;
  };
  catalog: {
    departments: { id: string; code: string; name: string }[];
    teams: {
      id: string;
      code: string;
      name: string;
      parentDepartmentId: string;
    }[];
    workTypes: { id: string; label: string; parentId: string | null }[];
  };
  libraryScaleStatuses: LibraryScopeScaleStatus[];
  reconciliationFindings: DocumentReconciliationFindingRecord[];
  recentJobs: DocumentLifecycleJobRecord[];
  exhaustedJobs: ExhaustedDocumentLifecycleJobView[];
  recentAuditEvents: DocumentStoreAuditEventRecord[];
  hiddenRestrictedCount?: number;
  permissions: {
    canConfigureStores: boolean;
    canConfigureTemplates: boolean;
    canReviewAccess: boolean;
  };
}

async function buildActorMatterVisibilityPredicate(
  ctx: TenantContext,
  actor: Person,
  people: readonly Person[],
  teams: readonly Team[],
  candidateMatterIds: readonly (string | null | undefined)[],
  preloadedMatters?: readonly Matter[],
): Promise<(matterId: string | null | undefined) => boolean> {
  const uniqueIds = Array.from(
    new Set(
      candidateMatterIds
        .map((id) => (typeof id === 'string' ? id.trim() : ''))
        .filter(Boolean),
    ),
  );
  if (uniqueIds.length === 0) {
    return () => true;
  }
  const activeSession = getActiveActorSession();
  const tokenRoles =
    activeSession && activeSession.personId === actor.id
      ? activeSession.tokenRoles
      : undefined;
  const matters = preloadedMatters
    ? preloadedMatters
    : await getMatterRepository().listMattersByIds<Matter>(ctx, uniqueIds, {
        // Reason: Evaluate record-level matter/client barrier & staff-matter visibility on loaded records.
        includeRestricted: true,
      });
  const [barrierContext, rbacConfig] = await Promise.all([
    getInformationBarrierRepository().listBarrierContextForTargets(
      ctx,
      actor.id,
      collectBarrierTargetKeysForRecords({ matters, matterIds: uniqueIds }),
    ),
    loadEffectiveTenantRbacConfig(ctx),
  ]);
  const matterById = new Map(matters.map((m) => [m.id, m]));
  return (rawMatterId) => {
    const cleanId = typeof rawMatterId === 'string' ? rawMatterId.trim() : '';
    if (!cleanId) return true;
    const matter = matterById.get(cleanId);
    if (!matter) return false;
    return canPersonAccessMatter(
      matter,
      actor.id,
      actor,
      {
        allPeople: people,
        teams,
        tokenRoles,
        tokenRolesActorId: actor.id,
        config: { rbac: rbacConfig },
      },
      barrierContext,
    );
  };
}

export async function getDocumentStoresAdminDashboard(
  userId: string,
  options?: BuildTenantContextOptions,
): Promise<DocumentStoresAdminDashboardData> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, user, grantedPermissions, people, teams } =
    await buildTenantContextForUser(
      userId,
      undefined,
      baseCfg,
      options,
    );
  assertAdminPermissionAndMfa(ctx, grantedPermissions, [
    'document_store:configure',
    'document_template:configure',
    'document_access:review',
  ]);
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);
  const permSet = new Set(grantedPermissions);

  const workTypes = store.values
    .filter((v) => v.listKey === 'work_type' && v.active)
    .map((v) => ({
      id: v.id,
      label: v.label,
      parentId: v.parentId ?? null,
    }));

  const [
    libraryScaleStatuses,
    reconciliationFindings,
    allJobs,
    exhaustedJobRows,
    recentAuditEvents,
  ] = await Promise.all([
    computeTenantLibraryScaleStatuses({
      ctx,
      repository: repo,
      stores: config.documentStores ?? [],
      warningThreshold: config.documentAccess?.uniqueScopeWarningThreshold,
    }),
    repo.listReconciliationFindings(ctx),
    repo.listLifecycleJobs(ctx),
    repo.listExhaustedLifecycleJobs(ctx, 100),
    repo.listAuditEvents(ctx, { limit: 40 }),
  ]);

  const matterIdsForVisibility = [
    ...reconciliationFindings.map((f) => f.matterId),
    ...allJobs.map((j) => j.matterId),
    ...exhaustedJobRows.map((j) => j.matterId),
    ...recentAuditEvents.map((e) => e.matterId),
  ];
  const uniqueVisibleLookupIds = Array.from(
    new Set(
      exhaustedJobRows
        .map((j) => j.matterId)
        .filter((id): id is string => Boolean(id)),
    ),
  );
  const exhaustedMatters =
    uniqueVisibleLookupIds.length > 0
      ? await getMatterRepository().listMattersByIds<Matter>(
          ctx,
          uniqueVisibleLookupIds,
          {
            viewerId: user.id,
            hasRestrictedMatterAccess: permSet.has('matter:restricted:access'),
          },
        )
      : [];
  const visibleMatterById = new Map(exhaustedMatters.map((m) => [m.id, m]));

  const canSeeMatter = await buildActorMatterVisibilityPredicate(
    ctx,
    user,
    people,
    teams,
    matterIdsForVisibility,
  );
  const visibleFindings = reconciliationFindings.filter((f) =>
    canSeeMatter(f.matterId),
  );
  const visibleJobsAll = allJobs.filter((j) => canSeeMatter(j.matterId));
  const visibleAuditEvents = recentAuditEvents.filter((e) =>
    canSeeMatter(e.matterId),
  );
  const exhaustedJobs: ExhaustedDocumentLifecycleJobView[] =
    exhaustedJobRows.map((j) => {
      const accessible = Boolean(!j.matterId || canSeeMatter(j.matterId));
      const matter = j.matterId && accessible ? visibleMatterById.get(j.matterId) : undefined;
      return {
        id: j.id,
        jobType: j.jobType,
        storeId: j.storeId,
        matterId: accessible ? j.matterId : null,
        matterNumber: accessible ? (matter?.matterNumber ?? null) : null,
        matterName: accessible
          ? (matter?.title || matter?.shortDescription || j.matterId || 'Matter')
          : 'Restricted matter',
        isRestricted: !accessible,
        attemptCount: j.attemptCount,
        maxAttempts: j.maxAttempts,
        lastErrorCode: j.lastErrorCode,
        updatedAt: j.updatedAt,
        createdAt: j.createdAt,
      };
    });
  const hiddenMatterIdsSet = new Set<string>();
  for (const f of reconciliationFindings) {
    if (f.matterId && !canSeeMatter(f.matterId)) hiddenMatterIdsSet.add(f.matterId);
  }
  for (const j of allJobs) {
    if (j.matterId && !canSeeMatter(j.matterId)) hiddenMatterIdsSet.add(j.matterId);
  }
  for (const e of recentAuditEvents) {
    if (e.matterId && !canSeeMatter(e.matterId)) hiddenMatterIdsSet.add(e.matterId);
  }

  return {
    config: {
      documentStores: config.documentStores ?? [],
      documentRouting: config.documentRouting ?? [],
      matterFolderNameTemplate:
        config.matterFolderNameTemplate ??
        '{matterNumber} - {matterDescription}',
      documentAccess: config.documentAccess ?? {
        departmentEntraGroups: {},
        teamEntraGroups: {},
      },
      matterFolderTemplates: config.matterFolderTemplates ?? {
        default: {
          templateId: 'tpl-firm-default',
          version: 1,
          mode: 'replaces',
          nodes: [],
        },
      },
    },
    catalog: {
      departments: store.orgStructure.departments.map((d) => ({
        id: d.id,
        code: d.code,
        name: d.name,
      })),
      teams: store.orgStructure.teamsOrPracticeGroups.map((t) => ({
        id: t.id,
        code: t.code,
        name: t.name,
        parentDepartmentId: t.parentDepartmentId,
      })),
      workTypes,
    },
    libraryScaleStatuses,
    reconciliationFindings: visibleFindings,
    recentJobs: visibleJobsAll.slice(0, 30),
    exhaustedJobs,
    recentAuditEvents: visibleAuditEvents,
    hiddenRestrictedCount: hiddenMatterIdsSet.size,
    permissions: {
      canConfigureStores: permSet.has('document_store:configure'),
      canConfigureTemplates: permSet.has('document_template:configure'),
      canReviewAccess: permSet.has('document_access:review'),
    },
  };
}

export async function testAdminDocumentStoreConnection(params: {
  storeId: string;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  mfaVerified?: boolean;
  correlationId?: string;
}): Promise<DocumentStoreConnectionTestResult> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, grantedPermissions, people } = await buildTenantContextForUser(
    params.userId ?? '',
    undefined,
    baseCfg,
    {
      session: params.session,
      mfaVerified: params.mfaVerified,
      correlationId: params.correlationId,
    },
  );
  assertAdminPermissionAndMfa(ctx, grantedPermissions, [
    'document_store:configure',
  ]);
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);
  const deps = buildLifecycleDependencies(ctx, store, config, people);
  const provider = deps.getProvider(params.storeId);

  const provCtx: ProvisioningAccessContext = {
    kind: 'provisioning',
    tenantContext: ctx,
    triggeredByUserId: ctx.actorId,
    triggerEvent: 'admin.store.test_connection',
  };

  const res = await provider.testConnection(provCtx);
  await deps.repository.appendAuditEvent(
    ctx,
    buildDocumentStoreAuditEvent({
      context: ctx,
      identityUsed: 'provisioning',
      triggerEvent: 'admin.store.test_connection',
      action: 'store:connection:tested',
      storeId: params.storeId,
      outcome: res.ok ? 'succeeded' : 'failed',
      errorCode: res.errorCode ?? null,
    }),
  );
  return res;
}

export async function resolveAdminSharePointLocationUrl(params: {
  storeId?: string;
  rawUrlOrPath: string;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  mfaVerified?: boolean;
  correlationId?: string;
}): Promise<{
  parsed: ReturnType<typeof parseSharePointLocationUrl>;
  resolution?: DocumentLocationResolutionResult;
}> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, grantedPermissions, people } = await buildTenantContextForUser(
    params.userId ?? '',
    undefined,
    baseCfg,
    {
      session: params.session,
      mfaVerified: params.mfaVerified,
      correlationId: params.correlationId,
    },
  );
  assertAdminPermissionAndMfa(ctx, grantedPermissions, [
    'document_store:configure',
  ]);
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);

  const parsed = parseSharePointLocationUrl(params.rawUrlOrPath);
  if (!parsed.valid) {
    return { parsed };
  }

  const targetStoreId = params.storeId ?? config.documentStores?.[0]?.storeId;
  if (!targetStoreId) {
    return { parsed };
  }

  const deps = buildLifecycleDependencies(ctx, store, config, people);
  const provider = deps.getProvider(targetStoreId);
  const provCtx: ProvisioningAccessContext = {
    kind: 'provisioning',
    tenantContext: ctx,
    triggeredByUserId: ctx.actorId,
    triggerEvent: 'admin.store.resolve_location',
  };

  const resolution = await provider.resolveLocation(provCtx, {
    storeId: targetStoreId,
    rawUrlOrPath: params.rawUrlOrPath,
  });

  await deps.repository.appendAuditEvent(
    ctx,
    buildDocumentStoreAuditEvent({
      context: ctx,
      identityUsed: 'provisioning',
      triggerEvent: 'admin.store.resolve_location',
      action: 'store:location:resolved',
      storeId: targetStoreId,
      providerItemId: resolution.folderItemId ?? null,
      outcome: resolution.resolved ? 'succeeded' : 'failed',
      errorCode: resolution.errorCode ?? null,
    }),
  );

  return { parsed, resolution };
}

export async function saveAdminDocumentStoreConfiguration(params: {
  section: 'stores' | 'routing_and_access' | 'templates';
  documentStores?: DocumentStoreConfig[];
  documentRouting?: DocumentRoutingRule[];
  matterFolderNameTemplate?: string;
  documentAccess?: DocumentAccessConfig;
  matterFolderTemplates?: MatterFolderTemplatesConfig;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  mfaVerified?: boolean;
  correlationId?: string;
}): Promise<DocumentStoresAdminDashboardData> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, grantedPermissions } = await buildTenantContextForUser(
    params.userId ?? '',
    undefined,
    baseCfg,
    {
      session: params.session,
      mfaVerified: params.mfaVerified,
      correlationId: params.correlationId,
    },
  );

  if (params.section === 'stores' || params.section === 'routing_and_access') {
    assertAdminPermissionAndMfa(ctx, grantedPermissions, [
      'document_store:configure',
    ]);
  }
  if (params.section === 'templates') {
    assertAdminPermissionAndMfa(ctx, grantedPermissions, [
      'document_template:configure',
    ]);
  }

  const repo = getRepositorySingleton();
  const currentConfig = await loadActiveDocumentTenantConfig(ctx, repo);
  const currentOverride =
    (await repo.getDocumentStoreTenantConfig(ctx)) ?? {};

  const nextOverride = {
    ...currentOverride,
    ...(params.documentStores !== undefined
      ? { documentStores: params.documentStores }
      : {}),
    ...(params.documentRouting !== undefined
      ? { documentRouting: params.documentRouting }
      : {}),
    ...(params.matterFolderNameTemplate !== undefined
      ? { matterFolderNameTemplate: params.matterFolderNameTemplate }
      : {}),
    ...(params.documentAccess !== undefined
      ? { documentAccess: params.documentAccess }
      : {}),
    ...(params.matterFolderTemplates !== undefined
      ? { matterFolderTemplates: params.matterFolderTemplates }
      : {}),
  };

  const rawBase = getActiveTenantRawBaseConfig();
  const validated = loadAndValidateTenantConfig(
    rawBase,
    nextOverride,
    currentConfig.environment,
    currentConfig.hostingMode,
  );

  const workTypeIds = store.values
    .filter((v) => v.listKey === 'work_type')
    .map((v) => v.id);

  const catalogCheck = validateDocumentConfigAgainstTenantData(validated, {
    departmentIds: store.orgStructure.departments.map((d) => d.id),
    teamIds: store.orgStructure.teamsOrPracticeGroups.map((t) => t.id),
    workTypeIds,
  });
  if (!catalogCheck.valid) {
    throw new Error(catalogCheck.errors.join(' '));
  }

  await repo.putDocumentStoreTenantConfig(ctx, nextOverride, ctx.actorId);

  const actionMap = {
    stores: 'config:stores:updated' as const,
    routing_and_access: 'config:access:updated' as const,
    templates: 'config:templates:updated' as const,
  };

  const storeScopeMetadata =
    params.section === 'stores' && params.documentStores
      ? {
          delegatedPermissionScopes: Object.fromEntries(
            params.documentStores.map((ds) => [
              ds.storeId,
              ds.auth?.delegatedPermissionScope ?? 'Files.ReadWrite.All',
            ]),
          ),
        }
      : undefined;

  await repo.appendAuditEvent(
    ctx,
    buildDocumentStoreAuditEvent({
      context: ctx,
      identityUsed: 'user',
      triggerEvent: `admin.${params.section}.saved`,
      action: actionMap[params.section],
      outcome: 'succeeded',
      ...(storeScopeMetadata ? { metadata: storeScopeMetadata } : {}),
    }),
  );

  return getDocumentStoresAdminDashboard(params.userId ?? '', {
    session: params.session,
    mfaVerified: params.mfaVerified,
  });
}

export async function previewAdminMatterFolderTemplate(params: {
  departmentId?: string;
  workTypeId?: string;
  templatesConfigOverride?: MatterFolderTemplatesConfig;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  mfaVerified?: boolean;
  correlationId?: string;
}): Promise<
  ResolvedMatterFolderTemplate & {
    validation: ReturnType<typeof validateMatterFolderTemplatesConfig>;
  }
> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, grantedPermissions } = await buildTenantContextForUser(
    params.userId ?? '',
    undefined,
    baseCfg,
    {
      session: params.session,
      mfaVerified: params.mfaVerified,
      correlationId: params.correlationId,
    },
  );
  assertAdminPermissionAndMfa(ctx, grantedPermissions, [
    'document_template:configure',
  ]);
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);

  const templatesConfig =
    params.templatesConfigOverride ??
    config.matterFolderTemplates ?? {
      default: {
        templateId: 'tpl-firm-default',
        version: 1,
        mode: 'replaces',
        nodes: [],
      },
    };

  const validation = validateMatterFolderTemplatesConfig(templatesConfig);
  const resolved = resolveMatterFolderTemplate({
    templatesConfig,
    departmentId: params.departmentId,
    workTypeId: params.workTypeId,
  });

  return {
    ...resolved,
    validation,
  };
}

export async function applyAdminTemplateAdditionsToOpenMatters(
  userId: string,
  options?: BuildTenantContextOptions,
): Promise<{
  job: DocumentLifecycleJobRecord;
  updatedMatterCount: number;
  addedFoldersByMatterId: Record<string, string[]>;
  hiddenRestrictedCount: number;
}> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, user, grantedPermissions, people, organisations, teams } =
    await buildTenantContextForUser(
      userId,
      undefined,
      baseCfg,
      options,
    );
  assertAdminPermissionAndMfa(ctx, grantedPermissions, [
    'document_template:configure',
  ]);
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);

  const deps = buildLifecycleDependencies(ctx, store, config, people);
  const allMatters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
  const [matterOrgs, activeBarriersByMatterId] = await Promise.all([
    loadOrganisationsForMatters(ctx, allMatters),
    getInformationBarrierRepository().listActiveBarriersForMatterIds(
      ctx,
      allMatters.map((m) => m.id),
    ),
  ]);
  const openSubjects = allMatters
    .map((m) =>
      buildMatterRoutingSubject(
        m,
        store,
        people,
        matterOrgs,
        activeBarriersByMatterId.get(m.id) ?? [],
      ),
    )
    .filter((s) => !s.isClosed);

  const res = await applyTemplateAdditionsToOpenMattersJob({
    ctx,
    deps,
    openMatterSubjects: openSubjects,
  });

  const canSeeMatter = await buildActorMatterVisibilityPredicate(
    ctx,
    user,
    people,
    teams,
    Object.keys(res.addedFoldersByMatterId),
    allMatters,
  );
  const filteredAddedFoldersByMatterId: Record<string, string[]> = {};
  let hiddenRestrictedCount = 0;
  for (const [mId, folders] of Object.entries(res.addedFoldersByMatterId)) {
    if (canSeeMatter(mId)) {
      filteredAddedFoldersByMatterId[mId] = folders;
    } else {
      hiddenRestrictedCount += 1;
    }
  }

  return {
    job: res.job,
    updatedMatterCount: Object.keys(filteredAddedFoldersByMatterId).length,
    addedFoldersByMatterId: filteredAddedFoldersByMatterId,
    hiddenRestrictedCount,
  };
}

export async function runAdminDocumentReconciliationScan(params: {
  storeId?: string;
  autoRemediate?: boolean;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  mfaVerified?: boolean;
  correlationId?: string;
}): Promise<{
  findings: DocumentReconciliationFindingRecord[];
  remediatedCount: number;
  hiddenRestrictedCount: number;
}> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, user, grantedPermissions, people, teams } =
    await buildTenantContextForUser(
      params.userId ?? '',
      undefined,
      baseCfg,
      {
        session: params.session,
        mfaVerified: params.mfaVerified,
        correlationId: params.correlationId,
      },
    );
  assertAdminPermissionAndMfa(ctx, grantedPermissions, [
    'document_access:review',
  ]);
  const repo = getRepositorySingleton();
  const config = await loadActiveDocumentTenantConfig(ctx, repo);

  const deps = buildLifecycleDependencies(ctx, store, config, people);
  const res = await reconcileDocumentStorePermissionsJob({
    ctx,
    deps: {
      repository: deps.repository,
      getProvider: deps.getProvider,
      stores: deps.stores,
      autoRemediate: params.autoRemediate ?? false,
    },
    storeId: params.storeId,
    autoRemediate: params.autoRemediate,
    triggerEvent: 'admin.access_review.manual_scan',
  });

  const canSeeMatter = await buildActorMatterVisibilityPredicate(
    ctx,
    user,
    people,
    teams,
    res.findings.map((f) => f.matterId),
  );
  const visibleFindings: DocumentReconciliationFindingRecord[] = [];
  let hiddenRestrictedCount = 0;
  for (const finding of res.findings) {
    if (canSeeMatter(finding.matterId)) {
      visibleFindings.push(finding);
    } else {
      hiddenRestrictedCount += 1;
    }
  }

  return {
    findings: visibleFindings,
    remediatedCount: res.remediatedCount,
    hiddenRestrictedCount,
  };
}

export async function remediateAdminReconciliationFinding(params: {
  findingId: string;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  mfaVerified?: boolean;
  correlationId?: string;
}): Promise<DocumentReconciliationFindingRecord> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, store, user, grantedPermissions, people, teams } =
    await buildTenantContextForUser(
      params.userId ?? '',
      undefined,
      baseCfg,
      {
        session: params.session,
        mfaVerified: params.mfaVerified,
        correlationId: params.correlationId,
      },
    );
  assertAdminPermissionAndMfa(ctx, grantedPermissions, [
    'document_access:review',
  ]);
  const repo = getRepositorySingleton();
  const existingFinding = await repo.getReconciliationFindingById(
    ctx,
    params.findingId,
  );
  if (existingFinding?.matterId) {
    const canSeeMatter = await buildActorMatterVisibilityPredicate(
      ctx,
      user,
      people,
      teams,
      [existingFinding.matterId],
    );
    if (!canSeeMatter(existingFinding.matterId)) {
      throw createAccessDeniedError(
        'DOCUMENT_ACCESS_DENIED: You do not have permission to remediate findings for this matter.',
      );
    }
  }
  const config = await loadActiveDocumentTenantConfig(ctx, repo);

  const deps = buildLifecycleDependencies(ctx, store, config, people);
  return remediateReconciliationFinding({
    ctx,
    deps: {
      repository: deps.repository,
      getProvider: deps.getProvider,
      stores: deps.stores,
    },
    findingId: params.findingId,
  });
}

// ============================================================================
// Persistent SharePoint Lifecycle Queue & Retry (`S2-06b`, `R1140`–`R1141`)
// ============================================================================

const pendingLifecycleDrainPromises = new Set<Promise<void>>();

export async function awaitPendingDocumentLifecycleDrainsForTesting(): Promise<void> {
  if (process.env.NODE_ENV !== 'test') return;
  while (pendingLifecycleDrainPromises.size > 0) {
    await Promise.allSettled(Array.from(pendingLifecycleDrainPromises));
  }
}

function buildMatterLifecycleStateFingerprint(
  matter: Matter,
  activeBarriers: readonly InformationBarrierRecord[],
  storeValues: readonly ChoiceValue[],
): string {
  const isClosed =
    isClosedArchivedOrAbortedMatterStatus(matter.matterStatusId, [...storeValues]) ||
    Boolean(matter.closedAt);
  const barrierSig = activeBarriers
    .filter((b) => b.status === 'active')
    .map((b) => `${b.id}:${b.updatedAt}:${b.principals.map((p) => `${p.personId}:${p.effect}`).sort().join(',')}`)
    .sort()
    .join('|');
  return JSON.stringify({
    isClosed,
    rp: matter.responsiblePartnerId ?? null,
    sp: matter.supervisingPartnerId ?? null,
    lfe: matter.leadFeeEarnerId ?? null,
    team: [...(matter.teamMemberIds ?? [])].sort(),
    staff: Boolean(matter.isStaffMatter),
    restricted: [...(matter.restrictedAccessUserIds ?? [])].sort(),
    dept: matter.owningDepartmentId ?? null,
    owningTeam: matter.owningTeamId ?? null,
    barrierSig,
  });
}

function emitLifecyclePermanentFailureAlertOnce(params: {
  ctx: TenantContext;
  job: DocumentLifecycleJobRecord;
  errorCode: string;
}): boolean {
  if (params.job.result && params.job.result.failureAlertEmittedAt) {
    return false;
  }
  console.error(
    JSON.stringify({
      level: 'error',
      event: 'outbox.delivery.failed_permanent',
      channel: 'document_lifecycle',
      tenantId: params.ctx.tenantId,
      correlationId: params.job.correlationId,
      jobId: params.job.id,
      jobType: params.job.jobType,
      storeId: params.job.storeId,
      errorCode: params.errorCode,
    }),
  );
  return true;
}

export async function executeClaimedDocumentLifecycleJob(
  ctx: TenantContext,
  params: {
    readonly job: DocumentLifecycleJobRecord;
    readonly tenantConfig: TenantConfiguration;
    readonly now?: Date;
    readonly repository?: TenantDocumentStoreRepository;
    readonly depsOverride?: DocumentLifecycleDependencies;
  },
): Promise<'succeeded' | 'superseded' | 'failed_retryable' | 'failed_permanent'> {
  const repo = params.repository ?? getRepositorySingleton();
  const { job } = params;
  const nowIso = (params.now ?? new Date()).toISOString();

  if (!job.matterId) {
    await repo.markLifecycleJobResult(ctx, {
      jobId: job.id,
      status: 'succeeded',
      result: { ...(job.result ?? {}), skippedNoMatter: true },
      lastErrorCode: null,
      lastErrorMessage: null,
      updatedAt: nowIso,
    });
    return 'succeeded';
  }

  // Superseded check: if a strictly newer job for this matter, store, and folder already succeeded, close out this row without calling SharePoint (R1150).
  const superseded = await repo.hasNewerSucceededLifecycleJobForMatter(ctx, {
    matterId: job.matterId,
    storeId: job.storeId,
    locationId:
      typeof job.payload?.locationId === 'string' ? job.payload.locationId : null,
    afterCreatedAt: job.createdAt,
    excludeJobId: job.id,
  });
  if (superseded) {
    await repo.markLifecycleJobResult(ctx, {
      jobId: job.id,
      status: 'succeeded',
      result: { ...(job.result ?? {}), supersededByNewerJob: true },
      lastErrorCode: null,
      lastErrorMessage: null,
      updatedAt: nowIso,
    });
    return 'superseded';
  }

  const effectiveConfig = await loadActiveDocumentTenantConfig(
    ctx,
    repo,
    params.tenantConfig,
  );
  const catalogueRepo = getCatalogueRepository();
  const partyRepo = getPartyRepository();
  const barrierRepo = getInformationBarrierRepository();

  const loadSnapshot = async () => {
    const [matter, orgStructureRow, values, staffPeople, activeBarrierMap] =
      await Promise.all([
        loadMatterByIdForAccessCheck(ctx, job.matterId!),
        catalogueRepo.getOrgStructureConfig<OrgStructureCatalogue>(ctx),
        catalogueRepo.listAllChoiceValues<ChoiceValue>(ctx),
        partyRepo.listAllPeople<Person>(ctx, { employeesAndLeaversOnly: true }),
        barrierRepo.listActiveBarriersForMatterIds(ctx, [job.matterId!]),
      ]);
    const orgIds = matter?.clientId ? [matter.clientId] : [];
    const organisations =
      orgIds.length > 0
        ? await partyRepo.listOrganisationsByIds<Organisation>(ctx, orgIds)
        : [];
    const storeView: DocStoreCatalogueView = {
      orgStructure:
        orgStructureRow ??
        buildDefaultOrgStructure({ legalName: effectiveConfig.displayName }),
      values,
    };
    const activeBarriers = activeBarrierMap.get(job.matterId!) ?? [];
    return { matter, storeView, staffPeople, organisations, activeBarriers };
  };

  try {
    let lastFingerprint = '';
    const maxPasses = 3;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      const snap = await loadSnapshot();
      if (!snap.matter) {
        await repo.markLifecycleJobResult(ctx, {
          jobId: job.id,
          status: 'succeeded',
          result: { ...(job.result ?? {}), skippedMissingMatter: true },
          lastErrorCode: null,
          lastErrorMessage: null,
          updatedAt: (params.now ?? new Date()).toISOString(),
        });
        return 'succeeded';
      }

      const subject = buildMatterRoutingSubject(
        snap.matter,
        snap.storeView,
        snap.staffPeople,
        snap.organisations,
        snap.activeBarriers,
      );
      lastFingerprint = buildMatterLifecycleStateFingerprint(
        snap.matter,
        snap.activeBarriers,
        snap.storeView.values,
      );

      const deps =
        params.depsOverride ??
        buildLifecycleDependencies(ctx, snap.storeView, effectiveConfig, snap.staffPeople);

      // Always apply the matter's CURRENT state (e.g. closed wins even if originally queued as recalculate_permissions).
      const jobRes = subject.isClosed
        ? await closeMatterFolderJob({
            ctx,
            deps,
            subject,
            triggerEvent: job.triggerEvent,
            existingJob: job,
          })
        : job.jobType === 'reopen_matter_folder'
          ? await reopenMatterFolderJob({
              ctx,
              deps,
              subject,
              triggerEvent: job.triggerEvent,
              existingJob: job,
            })
          : await recalculateMatterPermissionsJob({
              ctx,
              deps,
              subject,
              triggerEvent: job.triggerEvent,
              existingJob: job,
            });
      if (jobRes.jobs.length === 0) {
        await repo.markLifecycleJobResult(ctx, {
          jobId: job.id,
          status: 'succeeded',
          result: { ...(job.result ?? {}), skippedNoProvisionedLocation: true },
          lastErrorCode: null,
          lastErrorMessage: null,
          updatedAt: (params.now ?? new Date()).toISOString(),
        });
        return 'succeeded';
      }

      // Mid-call state-change check: reload current matter & barriers; re-run if changed during SharePoint call.
      const afterSnap = await loadSnapshot();
      if (!afterSnap.matter) break;
      const afterFingerprint = buildMatterLifecycleStateFingerprint(
        afterSnap.matter,
        afterSnap.activeBarriers,
        afterSnap.storeView.values,
      );
      if (afterFingerprint === lastFingerprint) {
        break;
      }
    }
    return 'succeeded';
  } catch (err) {
    const normalised = normaliseDocumentStoreError(err);
    const errorCode =
      (err as { code?: DocumentStoreErrorCode })?.code ?? normalised.code ?? 'unavailable';
    const failNowIso = (params.now ?? new Date()).toISOString();
    const isExhausted = job.attemptCount >= job.maxAttempts;
    let nextResult = job.result ?? null;
    if (isExhausted) {
      const emitted = emitLifecyclePermanentFailureAlertOnce({
        ctx,
        job,
        errorCode,
      });
      if (emitted) {
        nextResult = {
          ...(job.result ?? {}),
          failureAlertEmittedAt: failNowIso,
        };
      }
    }
    await repo.markLifecycleJobResult(ctx, {
      jobId: job.id,
      status: 'failed',
      result: nextResult,
      lastErrorCode: errorCode,
      lastErrorMessage: errorCode,
      updatedAt: failNowIso,
    });
    return isExhausted ? 'failed_permanent' : 'failed_retryable';
  }
}

export async function drainDocumentLifecycleJobsForTenant(
  ctx: TenantContext,
  options: {
    readonly tenantConfig: TenantConfiguration;
    readonly maxConcurrency?: number;
    readonly budgetMs?: number;
    readonly signal?: AbortSignal;
    readonly now?: Date;
    readonly maxJobs?: number;
    readonly staleLeaseMs?: number;
    readonly baseBackoffMs?: number;
    readonly repository?: TenantDocumentStoreRepository;
    readonly depsOverride?: DocumentLifecycleDependencies;
  },
): Promise<DocumentLifecycleDrainResult> {
  const repo = options.repository ?? getRepositorySingleton();
  const maxConcurrency = Math.min(4, Math.max(1, Math.floor(options.maxConcurrency ?? 4)));
  const maxJobs = Math.max(1, Math.floor(options.maxJobs ?? 100));
  const deadlineMs =
    options.budgetMs !== undefined ? Date.now() + Math.max(0, options.budgetMs) : null;

  let attemptedCount = 0;
  let succeededCount = 0;
  let supersededCount = 0;
  let failedRetryableCount = 0;
  let failedPermanentCount = 0;
  let stoppedByBudget = false;
  const seenJobIds = new Set<string>();
  let claimCount = 0;

  const worker = async (): Promise<void> => {
    while (true) {
      if (options.signal?.aborted) {
        stoppedByBudget = true;
        return;
      }
      if (deadlineMs !== null && Date.now() >= deadlineMs) {
        stoppedByBudget = true;
        return;
      }
      if (claimCount >= maxJobs) return;

      const { claimed, exhaustedStaleJobs } = await repo.claimNextDueLifecycleJob(ctx, {
        now: options.now,
        staleLeaseMs: options.staleLeaseMs,
        baseBackoffMs: options.baseBackoffMs,
        excludeJobIds: Array.from(seenJobIds),
      });

      for (const staleJob of exhaustedStaleJobs) {
        const emitted = emitLifecyclePermanentFailureAlertOnce({
          ctx,
          job: staleJob,
          errorCode: staleJob.lastErrorCode ?? 'stale_lease_exhausted',
        });
        if (emitted) {
          failedPermanentCount += 1;
          await repo.markLifecycleJobResult(ctx, {
            jobId: staleJob.id,
            status: 'failed',
            result: {
              ...(staleJob.result ?? {}),
              failureAlertEmittedAt: (options.now ?? new Date()).toISOString(),
            },
            lastErrorCode: staleJob.lastErrorCode ?? 'stale_lease_exhausted',
            lastErrorMessage: staleJob.lastErrorMessage ?? 'stale_lease_exhausted',
            updatedAt: (options.now ?? new Date()).toISOString(),
          });
        }
      }

      if (!claimed) return;
      seenJobIds.add(claimed.id);
      claimCount += 1;
      attemptedCount += 1;

      const outcome = await executeClaimedDocumentLifecycleJob(ctx, {
        job: claimed,
        tenantConfig: options.tenantConfig,
        now: options.now,
        repository: repo,
        depsOverride: options.depsOverride,
      });
      if (outcome === 'succeeded') succeededCount += 1;
      else if (outcome === 'superseded') supersededCount += 1;
      else if (outcome === 'failed_retryable') failedRetryableCount += 1;
      else if (outcome === 'failed_permanent') failedPermanentCount += 1;
    }
  };

  const workers: Promise<void>[] = [];
  for (let i = 0; i < maxConcurrency; i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);

  return {
    attemptedCount,
    succeededCount,
    supersededCount,
    failedRetryableCount,
    failedPermanentCount,
    stoppedByBudget,
  };
}

export function scheduleDocumentLifecycleDrainInBackground(
  ctx: TenantContext,
  options: {
    readonly tenantConfig: TenantConfiguration;
    readonly maxConcurrency?: number;
    readonly budgetMs?: number;
    readonly depsOverride?: DocumentLifecycleDependencies;
  },
): void {
  const sysCtx: TenantContext = {
    ...ctx,
    actorId: 'system:document-lifecycle-drain',
    actorSub: 'system:document-lifecycle-drain',
    actorRoles: [],
    jobPermissions: ['notification:drain_outbox'],
    mfaVerified: false,
  };
  const promise = drainDocumentLifecycleJobsForTenant(sysCtx, {
    tenantConfig: options.tenantConfig,
    maxConcurrency: Math.min(4, options.maxConcurrency ?? 4),
    budgetMs: options.budgetMs ?? 60_000,
    depsOverride: options.depsOverride,
  })
    .then(() => undefined)
    .catch((err) => {
      console.error(
        JSON.stringify({
          level: 'error',
          event: 'document_lifecycle.background_drain_error',
          tenantId: ctx.tenantId,
          correlationId: ctx.correlationId,
          code: (err as { code?: string })?.code ?? 'unavailable',
        }),
      );
    })
    .finally(() => {
      pendingLifecycleDrainPromises.delete(promise);
    });
  pendingLifecycleDrainPromises.add(promise);
}

export async function retryAdminDocumentLifecycleJob(params: {
  jobId: string;
  userId?: string;
  session?: VerifiedEntraSessionPayload;
  mfaVerified?: boolean;
  correlationId?: string;
}): Promise<DocumentLifecycleJobRecord> {
  const baseCfg = getActiveTenantConfiguration();
  const { ctx, user, grantedPermissions, people, teams } =
    await buildTenantContextForUser(
      params.userId ?? '',
      undefined,
      baseCfg,
      {
        session: params.session,
        mfaVerified: params.mfaVerified,
        correlationId: params.correlationId,
      },
    );
  assertAdminPermissionAndMfa(ctx, grantedPermissions, [
    'document_access:review',
  ]);

  const repo = getRepositorySingleton();
  const existing = await repo.getLifecycleJobById(ctx, params.jobId);
  if (!existing) {
    throw createAccessDeniedError(
      'DOCUMENT_JOB_NOT_FOUND: Lifecycle job was not found.',
    );
  }
  if (existing.matterId) {
    const canSeeMatter = await buildActorMatterVisibilityPredicate(
      ctx,
      user,
      people,
      teams,
      [existing.matterId],
    );
    if (!canSeeMatter(existing.matterId)) {
      throw createAccessDeniedError(
        'DOCUMENT_ACCESS_DENIED: You do not have permission to retry jobs for this matter.',
      );
    }
  }
  const nowIso = new Date().toISOString();
  const requeued = await repo.requeueExhaustedLifecycleJob(ctx, {
    jobId: existing.id,
    nowIso,
  });
  if (!requeued) {
    throw new Error('Only exhausted failed SharePoint update jobs can be retried.');
  }

  await repo.appendAuditEvent(
    ctx,
    buildDocumentStoreAuditEvent({
      context: ctx,
      identityUsed: 'user',
      triggerEvent: 'admin.lifecycle_job.manual_retry',
      action: 'lifecycle:matter:permissions_updated',
      matterId: requeued.matterId,
      storeId: requeued.storeId,
      libraryId: 'default',
      providerItemId: null,
      outcome: 'succeeded',
      metadata: {
        jobId: requeued.id,
        jobType: requeued.jobType,
        action: 'manual_requeue',
      },
    }),
  );

  const effectiveCfg = await loadActiveDocumentTenantConfig(ctx, repo, baseCfg);
  scheduleDocumentLifecycleDrainInBackground(ctx, {
    tenantConfig: effectiveCfg,
    maxConcurrency: 4,
  });
  return requeued;
}

export type UnusedHelperRef =
  | typeof compileDepartmentFolderPermissions
  | typeof compileTeamFolderPermissions
  | typeof compileMatterFolderPermissions
  | typeof computeAdditiveTemplateDiff
  | typeof resolveMatterDocumentRoute;
