import type {
  PermissionKey,
  RegisterRecord,
  RegistersConfiguration,
  RegisterTransition,
  RegisterTypeDefinition,
  TenantConfiguration,
  TenantContext,
} from '@platform/core-api';
import {
  actorCanViewRegisterType,
  DEFAULT_REGISTERS_CONFIG,
  mergeRegistersConfigurations,
  resolveEffectiveRegisterTypes,
} from '@platform/core';
import { canPersonAccessMatter } from '@/domain/rbac';
import type { Matter } from '@/domain/types';
import {
  createEmptyViewerBarrierContext,
  hydrateViewerBarrierContextForRecords,
} from './informationBarrierServices';
import {
  getCatalogueRepository,
  getMatterRepository,
  getRegisterRepository,
} from '@/platform/tenantRuntime';
import {
  mapRegisterErrorToDenial,
  registerServiceFailure,
  resolveRegisterActorAndConfig,
  type RegisterServiceDenialOrError,
} from './serviceSupport';

export const DEFAULT_REGISTERS_PAGE_SIZE = 50;
export const MAX_REGISTERS_PAGE_SIZE = 100;

/**
 * Slim staff entry returned to the Registers workspace (`S2-04a`, Correction 10).
 * Intentionally excludes `employment` and all HR/payroll fields.
 */
export interface RegisterStaffOption {
  id: string;
  firstName: string;
  surname: string;
  preferredName?: string;
  isEmployee?: boolean;
  mergedIntoId?: string | null;
}

export interface ListRegistersWorkspaceFilter {
  registerTypeKey?: string;
  status?: string;
  openUndertakingsOnMattersOnly?: boolean;
  matterId?: string;
  search?: string;
  page?: number;
  pageSize?: number;
  selectedRecordId?: string;
}

export interface ListRegistersWorkspaceSuccess {
  ok: true;
  records: RegisterRecord[];
  selectedRecord: RegisterRecord | null;
  transitionsByRecordId: Record<string, RegisterTransition[]>;
  registerTypes: RegisterTypeDefinition[];
  registersConfig: RegistersConfiguration;
  matters: Matter[];
  people: RegisterStaffOption[];
  totalCount: number;
  allTypesTotalCount: number;
  countsByType: Record<string, number>;
  page: number;
  pageSize: number;
  totalPages: number;
}

function canActorViewRegisterRecordType(
  permissions: ReadonlySet<PermissionKey>,
  typeByKey: ReadonlyMap<string, RegisterTypeDefinition>,
  registerTypeKey: string,
): boolean {
  const def = typeByKey.get(registerTypeKey);
  if (def) {
    return actorCanViewRegisterType(permissions, def);
  }
  return permissions.has('register:view');
}

export async function listRegistersWorkspaceDataRecord(
  filter: ListRegistersWorkspaceFilter = {},
  byId?: string,
  options?: {
    readonly tenantCtx?: TenantContext | null;
    readonly tenantConfig?: TenantConfiguration;
  },
): Promise<ListRegistersWorkspaceSuccess | RegisterServiceDenialOrError> {
  try {
    const { ctx, tenantCfg, actor, people, teams, rbacConfig, permSet } =
      await resolveRegisterActorAndConfig(byId, undefined, options);
    const hasRegisterView = permSet.permissions.has('register:view');
    const canView =
      hasRegisterView ||
      permSet.permissions.has('undertaking:manage') ||
      permSet.permissions.has('cdd:view');
    if (!canView) {
      return registerServiceFailure(
        'FORBIDDEN',
        'You do not have permission to view firm registers.',
      );
    }

    const dbOverride =
      await getCatalogueRepository().getModuleConfig<RegistersConfiguration>(
        ctx,
        'registers',
      );
    const baseRegisters = tenantCfg.registers ?? DEFAULT_REGISTERS_CONFIG;
    const registersConfig = mergeRegistersConfigurations(
      baseRegisters,
      dbOverride,
    );
    const allRegisterTypes = resolveEffectiveRegisterTypes(
      baseRegisters,
      dbOverride,
    );
    const registerTypes = allRegisterTypes.filter((t) =>
      actorCanViewRegisterType(permSet.permissions, t),
    );
    const typeByKey = new Map(allRegisterTypes.map((t) => [t.key, t] as const));

    const allowedKnownKeys = registerTypes.map((t) => t.key);
    const disallowedKnownKeys = allRegisterTypes
      .filter((t) => !actorCanViewRegisterType(permSet.permissions, t))
      .map((t) => t.key);

    // Correction 9: Push type permissions into SQL before LIMIT and COUNT(*).
    // - Without `register:view`, restrict strictly to allowed known keys (unknown keys excluded).
    // - With `register:view`, exclude disallowed known keys (unknown keys remain visible).
    const typePermissionSqlFilter = hasRegisterView
      ? disallowedKnownKeys.length > 0
        ? { excludeRegisterTypeKeys: disallowedKnownKeys }
        : {}
      : { registerTypeKeys: allowedKnownKeys };

    const registerRepo = getRegisterRepository();
    const matterRepo = getMatterRepository();
    const hasRestrictedMatterAccess = permSet.permissions.has(
      'matter:restricted:access',
    );
    const canViewCdd = permSet.permissions.has('cdd:view');
    const canBypassEmployeeCddVisibility =
      permSet.permissions.has('risk:view') || hasRestrictedMatterAccess;

    const matterIdFilter = filter.matterId?.trim() || undefined;
    const registerTypeKeyFilter = filter.registerTypeKey?.trim() || undefined;
    const statusFilter = filter.status?.trim() || undefined;
    const searchFilter = filter.search?.trim() || undefined;
    const selectedRecordIdFilter = filter.selectedRecordId?.trim() || undefined;
    const openUndertakingsOnMattersOnly = Boolean(
      filter.openUndertakingsOnMattersOnly &&
        (!registerTypeKeyFilter || registerTypeKeyFilter === 'undertaking'),
    );
    const undertakingTypeDef = typeByKey.get('undertaking');
    const terminalUndertakingStatuses = undertakingTypeDef
      ? undertakingTypeDef.states.filter((s) => s.isTerminal).map((s) => s.key)
      : ['discharged', 'cancelled'];

    const requestedTypeForbidden = Boolean(
      registerTypeKeyFilter &&
        !canActorViewRegisterRecordType(
          permSet.permissions,
          typeByKey,
          registerTypeKeyFilter,
        ),
    );

    const commonFilter = {
      ...(statusFilter ? { status: statusFilter } : {}),
      ...(openUndertakingsOnMattersOnly
        ? {
            openUndertakingsOnMattersOnly: true,
            terminalUndertakingStatuses,
          }
        : {}),
      ...(matterIdFilter ? { matterId: matterIdFilter } : {}),
      ...(searchFilter ? { search: searchFilter } : {}),
      ...typePermissionSqlFilter,
      hasRestrictedMatterAccess,
      canViewCdd,
      canBypassEmployeeCddVisibility,
    };

    const rawPageSize = Number(filter.pageSize ?? DEFAULT_REGISTERS_PAGE_SIZE);
    const pageSize = Number.isFinite(rawPageSize)
      ? Math.max(1, Math.min(MAX_REGISTERS_PAGE_SIZE, Math.floor(rawPageSize)))
      : DEFAULT_REGISTERS_PAGE_SIZE;

    let rawRecords: RegisterRecord[];
    let totalCount: number;
    let page: number;
    let effectivePageSize: number;
    let totalPages: number;

    if (matterIdFilter) {
      // Correction 7: Matter detail page always gets every visible record for that matter (unpaged).
      rawRecords = requestedTypeForbidden
        ? []
        : await registerRepo.listVisibleRegisterRecords(ctx, actor.id, {
            ...commonFilter,
            ...(registerTypeKeyFilter
              ? { registerTypeKey: registerTypeKeyFilter }
              : {}),
          });
      totalCount = rawRecords.length;
      page = 1;
      effectivePageSize = Math.max(1, rawRecords.length);
      totalPages = 1;
    } else if (requestedTypeForbidden) {
      rawRecords = [];
      totalCount = 0;
      page = 1;
      effectivePageSize = pageSize;
      totalPages = 1;
    } else {
      const pageRes = await registerRepo.listVisibleRegisterRecordsPageWithCount(
        ctx,
        actor.id,
        {
          ...commonFilter,
          ...(registerTypeKeyFilter
            ? { registerTypeKey: registerTypeKeyFilter }
            : {}),
          page: filter.page,
          pageSize,
        },
      );
      rawRecords = pageRes.records;
      totalCount = pageRes.totalCount;
      page = pageRes.page;
      effectivePageSize = pageRes.pageSize;
      totalPages = pageRes.totalPages;
    }

    // Belt-and-braces type permission check after SQL
    let records = rawRecords.filter((r) =>
      canActorViewRegisterRecordType(
        permSet.permissions,
        typeByKey,
        r.registerTypeKey,
      ),
    );

    const countsResult = await registerRepo.countVisibleRegisterRecordsByType(
      ctx,
      actor.id,
      // R1051: Type tab counts ignore status and search (clicking a tab clears status).
      // The Entries total (`totalCount`) continues to use `commonFilter`.
      {
        ...(matterIdFilter ? { matterId: matterIdFilter } : {}),
        ...typePermissionSqlFilter,
        hasRestrictedMatterAccess,
        canViewCdd,
        canBypassEmployeeCddVisibility,
      },
    );

    // Correction 8: Deep-link `?record=<id>` outside the current page
    let candidateSelectedRecord: RegisterRecord | null = null;
    if (selectedRecordIdFilter) {
      const onPage = records.find((r) => r.id === selectedRecordIdFilter);
      if (onPage) {
        candidateSelectedRecord = onPage;
      } else {
        const fetched = await registerRepo.getRegisterRecordById(
          ctx,
          selectedRecordIdFilter,
          {
            viewerId: actor.id,
            hasRestrictedMatterAccess,
            canViewCdd,
            canBypassEmployeeCddVisibility,
          },
        );
        if (
          fetched &&
          canActorViewRegisterRecordType(
            permSet.permissions,
            typeByKey,
            fetched.registerTypeKey,
          ) &&
          (!matterIdFilter || fetched.matterId === matterIdFilter)
        ) {
          candidateSelectedRecord = fetched;
        }
      }
    }

    // Correction 12: Load ONLY linked matters for displayed rows (+ selectedRecord + matterId filter)
    // and keep `canPersonAccessMatter` as a second defence-in-depth check after SQL.
    const referencedMatterIds = Array.from(
      new Set(
        [
          ...(matterIdFilter ? [matterIdFilter] : []),
          ...records.map((r) => r.matterId),
          candidateSelectedRecord?.matterId ?? null,
        ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
      ),
    );

    const candidateMatters =
      referencedMatterIds.length > 0
        ? await matterRepo.listMattersByIds<Matter>(ctx, referencedMatterIds, {
            viewerId: actor.id,
            hasRestrictedMatterAccess,
            canViewCdd,
          })
        : [];

    const candidateMatterIdSet = new Set(candidateMatters.map((m) => m.id));
    const missingFromVisibleIds = referencedMatterIds.filter(
      (id) => !candidateMatterIdSet.has(id),
    );
    // R1049: Distinguish missing-matter orphans (still shown, matching SQL counts & R949)
    // from existing matters hidden from this viewer (never shown).
    const existingHiddenIdSet =
      missingFromVisibleIds.length > 0
        ? await matterRepo.listExistingMatterIds(ctx, missingFromVisibleIds)
        : new Set<string>();

    const barrierCtx =
      candidateMatters.length > 0
        ? await hydrateViewerBarrierContextForRecords(ctx, actor.id, {
            matters: candidateMatters,
          })
        : createEmptyViewerBarrierContext(actor.id, ctx.tenantId);

    const accessOpts = {
      allPeople: people,
      teams,
      config: { rbac: rbacConfig },
      tenantId: ctx.tenantId,
    };
    const visibleMatters = candidateMatters.filter((m) =>
      canPersonAccessMatter(m, actor.id, actor, accessOpts, barrierCtx),
    );
    const visibleMatterIdSet = new Set(visibleMatters.map((m) => m.id));
    const isAllowedByMatter = (r: RegisterRecord): boolean =>
      !r.matterId ||
      visibleMatterIdSet.has(r.matterId) ||
      (!candidateMatterIdSet.has(r.matterId) && !existingHiddenIdSet.has(r.matterId));

    records = records.filter(isAllowedByMatter);

    const selectedRecord =
      candidateSelectedRecord && isAllowedByMatter(candidateSelectedRecord)
        ? candidateSelectedRecord
        : null;

    const transitionRecordIds = Array.from(
      new Set([
        ...records.map((r) => r.id),
        ...(selectedRecord ? [selectedRecord.id] : []),
      ]),
    );
    const transitionsByRecordId =
      transitionRecordIds.length > 0
        ? await registerRepo.listTransitionsForRecordIds(
            ctx,
            transitionRecordIds,
            {
              viewerId: actor.id,
              hasRestrictedMatterAccess,
              canViewCdd,
              canBypassEmployeeCddVisibility,
            },
          )
        : {};

    // Correction 10: Slim staff list with names, IDs and employee status only (no employment details).
    const staffOptions: RegisterStaffOption[] = people
      .filter((p) => !p.mergedIntoId)
      .map((p) => ({
        id: p.id,
        firstName: p.firstName,
        surname: p.surname,
        ...(p.preferredName ? { preferredName: p.preferredName } : {}),
        ...(p.isEmployee !== undefined ? { isEmployee: p.isEmployee } : {}),
        mergedIntoId: p.mergedIntoId ?? null,
      }));

    return {
      ok: true,
      records,
      selectedRecord,
      transitionsByRecordId,
      registerTypes,
      registersConfig,
      matters: visibleMatters,
      people: staffOptions,
      totalCount,
      allTypesTotalCount: countsResult.totalCount,
      countsByType: countsResult.byType,
      page,
      pageSize: effectivePageSize,
      totalPages,
    };
  } catch (err) {
    return mapRegisterErrorToDenial(err);
  }
}
