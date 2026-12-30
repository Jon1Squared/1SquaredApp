import type {
  KeyDate,
  KeyDateCategory,
  KeyDateReminderState,
  KeyDateStatus,
  TeamDiaryEntry,
  TeamDiaryQuery,
  TenantContext,
} from '@platform/core-api';
import {
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getKeyDateRepository,
  getMatterRepository,
} from '@/platform/tenantRuntime';
import { toIsoDate } from '@/domain/dates';
import {
  queryTeamDiaryEntries,
  resolvePermittedDiaryTeamIds,
} from '@/domain/keyDateDiary';
import {
  hasKeyDatePermission,
  OPEN_KEY_DATE_STATUSES,
  type ResolveKeyDatePermissionsOptions,
} from '@/domain/keyDates';
import type { KeyDatesConfig } from '@/domain/keyDates.types';
import {
  hasPersonPermission,
  type ResolvePersonPermissionsOptions,
} from '@/domain/rbac';
import type { Enquiry, Matter, Person, Team } from '@/domain/types';
import { getActiveActorSession } from './rbacRuntime';
import {
  createEmptyViewerBarrierContext,
  hydrateViewerBarrierContextForRecords,
} from './informationBarrierServices';
import { getKeyDatesConfig } from './keyDateCalendarSyncService';
import {
  loadEffectiveTenantRbacConfig,
  loadStaffPeople,
  resolveDefaultServiceTenantContext,
} from './serviceSupport';

export const DEFAULT_DIARY_PAGE_SIZE = 100;
export const MAX_DIARY_PAGE_SIZE = 200;
export const MAX_DIARY_CALENDAR_ROWS = 500;

export interface TeamDiaryPageQuery extends TeamDiaryQuery {
  overdueOnly?: boolean;
  mode?: 'list' | 'calendar';
  page?: number;
  pageSize?: number;
  calendarLimit?: number;
}

export interface TeamDiaryPageResult {
  entries: TeamDiaryEntry[];
  totalCount: number;
  page: number;
  pageSize: number;
  totalPages: number;
  truncated: boolean;
  overdueCount: number;
  outsideWindowBeforeCount: number;
  outsideWindowAfterCount: number;
  awaitingVerificationCount: number;
  todayIso: string;
}

export interface KeyDatesActorContext {
  ctx: TenantContext;
  actor: Person;
  people: Person[];
  teams: Team[];
  rbacOptions: ResolvePersonPermissionsOptions;
  personRbacOptions: ResolvePersonPermissionsOptions;
  hasRestrictedMatterAccess: boolean;
}

function resolveActorFromPeopleForKeyDates(
  people: readonly Person[],
  byId: string,
): Person | null {
  if (!byId || !byId.trim()) return null;
  return (
    people.find((p) => p.id === byId && p.isEmployee && !p.mergedIntoId) ??
    null
  );
}

/**
 * Resolves the authenticated key-dates actor, staff people, teams and RBAC config
 * WITHOUT loading visible matters (S2-04a).
 */
export async function resolveKeyDatesActorContext(
  byId: string,
  options?: { tenantCtx?: TenantContext | null },
): Promise<KeyDatesActorContext | null> {
  if (!byId || !byId.trim()) return null;
  let prelimCtx: TenantContext;
  try {
    prelimCtx = resolveDefaultServiceTenantContext(null, null, {
      tenantCtx: options?.tenantCtx,
    });
  } catch {
    return null;
  }
  const [people, teams, rbacConfig] = await Promise.all([
    loadStaffPeople(prelimCtx),
    getHrAndRbacRepository().listAllTeams<Team>(prelimCtx),
    loadEffectiveTenantRbacConfig(prelimCtx),
  ]);
  const actor = resolveActorFromPeopleForKeyDates(people, byId);
  if (!actor) return null;

  const activeSession = getActiveActorSession();
  const tokenRoles =
    activeSession &&
    activeSession.tenantId === prelimCtx.tenantId &&
    activeSession.personId === actor.id
      ? activeSession.tokenRoles
      : undefined;
  const ctx = resolveDefaultServiceTenantContext(null, actor.id, {
    tenantCtx: options?.tenantCtx,
  });
  const personRbacOptions: ResolvePersonPermissionsOptions = {
    allPeople: people,
    teams,
    config: { rbac: rbacConfig },
    tenantId: ctx.tenantId,
  };
  const rbacOptions: ResolvePersonPermissionsOptions = {
    ...personRbacOptions,
    tokenRoles,
    context: ctx,
    tokenRolesActorId: actor.id,
  };
  const hasRestrictedMatterAccess = hasPersonPermission(
    actor,
    'matter:restricted:access',
    rbacOptions,
  );
  return {
    ctx,
    actor,
    people,
    teams,
    rbacOptions,
    personRbacOptions,
    hasRestrictedMatterAccess,
  };
}

function emptyDiaryPageResult(
  pageSize: number,
  todayIso: string,
): TeamDiaryPageResult {
  return {
    entries: [],
    totalCount: 0,
    page: 1,
    pageSize,
    totalPages: 1,
    truncated: false,
    overdueCount: 0,
    outsideWindowBeforeCount: 0,
    outsideWindowAfterCount: 0,
    awaitingVerificationCount: 0,
    todayIso,
  };
}

async function hydrateAndFormatDiaryEntries(params: {
  ctx: TenantContext;
  viewer: Person;
  people: Person[];
  teams: Team[];
  rbacOptions: ResolvePersonPermissionsOptions;
  hasRestrictedMatterAccess: boolean;
  config: KeyDatesConfig;
  keyDates: readonly KeyDate[];
  query: TeamDiaryQuery;
  permittedTeamIds: readonly string[];
  todayIso: string;
}): Promise<TeamDiaryEntry[]> {
  const {
    ctx,
    viewer,
    people,
    teams,
    rbacOptions,
    hasRestrictedMatterAccess,
    config,
    keyDates,
    query,
    permittedTeamIds,
    todayIso,
  } = params;
  if (keyDates.length === 0) return [];

  const matterIds = Array.from(
    new Set(
      keyDates
        .map((kd) => kd.matterId)
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
    ),
  );
  const enquiryIds = Array.from(
    new Set(
      keyDates
        .map((kd) => kd.enquiryId)
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
    ),
  );

  const matterRepo = getMatterRepository();
  const intakeRepo = getIntakeQuoteRepository();
  const keyDateRepo = getKeyDateRepository();

  const [matters, enquiries, reminderStates] = await Promise.all([
    matterIds.length > 0
      ? matterRepo.listMattersByIds<Matter>(ctx, matterIds, {
          viewerId: viewer.id,
          hasRestrictedMatterAccess,
        })
      : Promise.resolve<Matter[]>([]),
    enquiryIds.length > 0
      ? intakeRepo.listEnquiriesByIds<Enquiry>(ctx, enquiryIds, {
          viewerId: viewer.id,
          hasRestrictedMatterAccess,
        })
      : Promise.resolve<Enquiry[]>([]),
    keyDateRepo.listReminderStatesForKeyDateIds(
      ctx,
      keyDates.map((kd) => kd.id),
      { viewerId: viewer.id, hasRestrictedMatterAccess },
    ),
  ]);

  const barrierContext =
    matters.length > 0
      ? await hydrateViewerBarrierContextForRecords(ctx, viewer.id, {
          matters,
          enquiries,
        })
      : createEmptyViewerBarrierContext(viewer.id, ctx.tenantId);

  // Correction 12: Keep domain `queryTeamDiaryEntries` (which runs `canViewerAccessMatterKeyDates`)
  // as a second defence-in-depth check after the SQL CTE.
  return queryTeamDiaryEntries({
    viewer,
    query: {
      ...query,
      teamIds: [...permittedTeamIds],
    },
    todayIso,
    config,
    keyDates,
    reminderStates: reminderStates as KeyDateReminderState[],
    matters,
    enquiries,
    teams,
    people,
    rbacOptions,
    barrierContext,
  });
}

function resolvePermittedTeamsForDiary(params: {
  viewer: Person;
  config: KeyDatesConfig;
  people: Person[];
  teams: Team[];
  rbacOptions: ResolvePersonPermissionsOptions;
  requestedTeamIds?: readonly string[];
}): string[] {
  const permOpts: ResolveKeyDatePermissionsOptions = {
    config: params.config,
    allPeople: params.people,
    teams: params.teams,
    rbac: params.rbacOptions,
  };
  if (
    !params.config?.enabled ||
    !hasKeyDatePermission(params.viewer, 'keydate:view', permOpts)
  ) {
    return [];
  }
  return resolvePermittedDiaryTeamIds(
    params.viewer,
    params.requestedTeamIds,
    params.teams,
    permOpts,
  );
}

/**
 * Bounded Team Diary query supporting both List paging (`pageSize` default 100, max 200)
 * and Calendar mode (42-day Month / 7-day Week windows, up to 500 rows with `truncated` flag).
 * Applies every filter in SQL before `LIMIT` and counts (S2-04a Corrections 2, 3 & 12).
 */
export async function queryKeyDatesTeamDiaryPageRecord(
  query: TeamDiaryPageQuery,
  byId: string,
  todayIso: string = toIsoDate(new Date()),
): Promise<TeamDiaryPageResult> {
  const mode = query.mode === 'calendar' ? 'calendar' : 'list';
  const rawPageSize = Number(query.pageSize ?? DEFAULT_DIARY_PAGE_SIZE);
  const defaultSize =
    mode === 'calendar'
      ? Math.max(1, Math.min(MAX_DIARY_CALENDAR_ROWS, Math.floor(query.calendarLimit ?? MAX_DIARY_CALENDAR_ROWS)))
      : Number.isFinite(rawPageSize)
        ? Math.max(1, Math.min(MAX_DIARY_PAGE_SIZE, Math.floor(rawPageSize)))
        : DEFAULT_DIARY_PAGE_SIZE;

  const resolved = await resolveKeyDatesActorContext(byId);
  if (!resolved) {
    return emptyDiaryPageResult(defaultSize, todayIso);
  }
  const { ctx, actor: viewer, people, teams, rbacOptions, hasRestrictedMatterAccess } =
    resolved;
  const config = await getKeyDatesConfig({ ctx, userId: viewer.id });

  // Correction 2: Team privacy & keydate:view gate BEFORE any SQL counts or queries.
  const permittedTeamIds = resolvePermittedTeamsForDiary({
    viewer,
    config,
    people,
    teams,
    rbacOptions,
    requestedTeamIds: query.teamIds,
  });
  if (permittedTeamIds.length === 0) {
    return emptyDiaryPageResult(defaultSize, todayIso);
  }

  const keyDateRepo = getKeyDateRepository();
  const pageRes = await keyDateRepo.queryVisibleKeyDatesDiaryPageWithCount(ctx, {
    viewerId: viewer.id,
    hasRestrictedMatterAccess,
    permittedTeamIds,
    from: query.from,
    to: query.to,
    categories: query.categories as readonly KeyDateCategory[] | undefined,
    statuses: query.statuses as readonly KeyDateStatus[] | undefined,
    criticalOnly: query.criticalOnly,
    awaitingVerificationOnly: query.awaitingVerificationOnly,
    overdueOnly: query.overdueOnly,
    todayIso,
    openKeyDateStatuses: OPEN_KEY_DATE_STATUSES,
    mode,
    page: query.page,
    pageSize: query.pageSize,
    calendarLimit: query.calendarLimit ?? MAX_DIARY_CALENDAR_ROWS,
  });

  const entries = await hydrateAndFormatDiaryEntries({
    ctx,
    viewer,
    people,
    teams,
    rbacOptions,
    hasRestrictedMatterAccess,
    config,
    keyDates: pageRes.keyDates,
    query,
    permittedTeamIds,
    todayIso,
  });

  return {
    entries,
    totalCount: pageRes.totalCount,
    page: pageRes.page,
    pageSize: pageRes.pageSize,
    totalPages: pageRes.totalPages,
    truncated: pageRes.truncated,
    overdueCount: pageRes.overdueCount,
    outsideWindowBeforeCount: pageRes.outsideWindowBeforeCount,
    outsideWindowAfterCount: pageRes.outsideWindowAfterCount,
    awaitingVerificationCount: pageRes.awaitingVerificationCount,
    todayIso,
  };
}

/**
 * Backwards-compatible Team Diary reader backed by keyset-batched SQL CTE queries
 * (zero `listAllVisibleKeyDates`, zero `listVisibleEnquiries`, zero `listVisibleMatters`).
 */
export async function queryKeyDatesTeamDiaryRecord(
  query: TeamDiaryQuery,
  byId: string,
  todayIso: string = toIsoDate(new Date()),
): Promise<TeamDiaryEntry[]> {
  const resolved = await resolveKeyDatesActorContext(byId);
  if (!resolved) return [];
  const { ctx, actor: viewer, people, teams, rbacOptions, hasRestrictedMatterAccess } =
    resolved;
  const config = await getKeyDatesConfig({ ctx, userId: viewer.id });
  const permittedTeamIds = resolvePermittedTeamsForDiary({
    viewer,
    config,
    people,
    teams,
    rbacOptions,
    requestedTeamIds: query.teamIds,
  });
  if (permittedTeamIds.length === 0) return [];

  const keyDateRepo = getKeyDateRepository();
  const allEntries: TeamDiaryEntry[] = [];
  let afterId: string | null = null;
  const BATCH_SIZE = 500;

  while (true) {
    const batch = await keyDateRepo.listVisibleKeyDatesDiaryBatch(ctx, {
      viewerId: viewer.id,
      hasRestrictedMatterAccess,
      permittedTeamIds,
      from: query.from,
      to: query.to,
      categories: query.categories as readonly KeyDateCategory[] | undefined,
      statuses: query.statuses as readonly KeyDateStatus[] | undefined,
      criticalOnly: query.criticalOnly,
      awaitingVerificationOnly: query.awaitingVerificationOnly,
      todayIso,
      openKeyDateStatuses: OPEN_KEY_DATE_STATUSES,
      afterId,
      limit: BATCH_SIZE,
    });
    if (batch.length === 0) break;

    const batchEntries = await hydrateAndFormatDiaryEntries({
      ctx,
      viewer,
      people,
      teams,
      rbacOptions,
      hasRestrictedMatterAccess,
      config,
      keyDates: batch,
      query,
      permittedTeamIds,
      todayIso,
    });
    allEntries.push(...batchEntries);

    if (batch.length < BATCH_SIZE) break;
    afterId = batch[batch.length - 1]!.id;
  }

  return allEntries.sort((a, b) => {
    if (a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
    if (a.isCritical !== b.isCritical) return a.isCritical ? -1 : 1;
    return a.keyDateId.localeCompare(b.keyDateId);
  });
}
