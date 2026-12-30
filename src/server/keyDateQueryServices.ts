import type {
  KeyDate,
  KeyDateCalendarSync,
  KeyDateCategory,
  KeyDateException,
  KeyDateExceptionKind,
  KeyDateNotApplicable,
  KeyDateReminderState,
  KeyDateStatus,
  TeamDiaryEntry,
  TeamDiaryQuery,
  TenantContext,
} from '@platform/core-api';
import {
  appendTenantAuditEntries,
  getCatalogueRepository,
  getHrAndRbacRepository,
  getIntakeQuoteRepository,
  getKeyDateRepository,
  getMatterRepository,
} from '@/platform/tenantRuntime';
import { toIsoDate } from '@/domain/dates';
import { parseValidIsoDate } from '@/domain/keyDateUrlParams';
import {
  computeKeyDateExceptions,
  queryTeamDiaryEntries,
  resolvePermittedDiaryTeamIds,
  STABLE_ACTIVE_MATTER_STATUS_KEYS,
  STABLE_CLOSED_MATTER_STATUS_KEYS,
} from '@/domain/keyDateDiary';
import {
  hasKeyDatePermission,
  OPEN_KEY_DATE_STATUSES,
  type ResolveKeyDatePermissionsOptions,
} from '@/domain/keyDates';
import type { KeyDatesConfig } from '@/domain/keyDates.types';
import {
  canPersonAccessMatter,
  hasPersonPermission,
  type ResolvePersonPermissionsOptions,
} from '@/domain/rbac';
import type { ChoiceValue, Enquiry, Matter, Person, Team } from '@/domain/types';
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

  const safeTodayIso = parseValidIsoDate(todayIso) ?? toIsoDate(new Date());
  const safeFrom = parseValidIsoDate(query.from);
  const safeTo = parseValidIsoDate(query.to);

  const keyDateRepo = getKeyDateRepository();
  const pageRes = await keyDateRepo.queryVisibleKeyDatesDiaryPageWithCount(ctx, {
    viewerId: viewer.id,
    hasRestrictedMatterAccess,
    permittedTeamIds,
    from: safeFrom,
    to: safeTo,
    categories: query.categories as readonly KeyDateCategory[] | undefined,
    statuses: query.statuses as readonly KeyDateStatus[] | undefined,
    criticalOnly: query.criticalOnly,
    awaitingVerificationOnly: query.awaitingVerificationOnly,
    overdueOnly: query.overdueOnly,
    todayIso: safeTodayIso,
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
    query: { ...query, from: safeFrom, to: safeTo },
    permittedTeamIds,
    todayIso: safeTodayIso,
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
    todayIso: safeTodayIso,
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

  const safeTodayIso = parseValidIsoDate(todayIso) ?? toIsoDate(new Date());
  const safeFrom = parseValidIsoDate(query.from);
  const safeTo = parseValidIsoDate(query.to);

  const keyDateRepo = getKeyDateRepository();
  const allEntries: TeamDiaryEntry[] = [];
  let afterId: string | null = null;
  const BATCH_SIZE = 500;

  while (true) {
    const batch = await keyDateRepo.listVisibleKeyDatesDiaryBatch(ctx, {
      viewerId: viewer.id,
      hasRestrictedMatterAccess,
      permittedTeamIds,
      from: safeFrom,
      to: safeTo,
      categories: query.categories as readonly KeyDateCategory[] | undefined,
      statuses: query.statuses as readonly KeyDateStatus[] | undefined,
      criticalOnly: query.criticalOnly,
      awaitingVerificationOnly: query.awaitingVerificationOnly,
      todayIso: safeTodayIso,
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
      query: { ...query, from: safeFrom, to: safeTo },
      permittedTeamIds,
      todayIso: safeTodayIso,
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

export const EXCEPTIONS_SCREEN_LIMIT_MISSING_REQUIRED = 250;
export const EXCEPTIONS_SCREEN_LIMIT_CLOSED_OPEN_DATES = 250;
export const EXCEPTIONS_SCREEN_LIMIT_OTHER = 500;
const EXCEPTIONS_BATCH_SIZE = 500;

const PASS2_EXCEPTION_KINDS: readonly KeyDateExceptionKind[] = [
  'orphan_key_date_missing_matter',
  'verification_overdue',
  'critical_date_no_recent_activity',
  'calculated_from_unreviewed_rules',
  'restricted_matter_no_permitted_assignee',
  'reminder_escalated_unacknowledged',
  'calendar_sync_failed',
  'past_due_unresolved',
];

export interface KeyDateExceptionsFilter {
  teamIds?: string[];
  kinds?: KeyDateExceptionKind[];
}

export interface KeyDateExceptionsPageResult {
  exceptions: KeyDateException[];
  totalCount: number;
  missingRequiredTotal: number;
  closedOpenDatesTotal: number;
  otherTotal: number;
  truncated: boolean;
}

function resolveStatusIdsMatchingKeys(
  values: readonly ChoiceValue[],
  stableKeys: ReadonlySet<string>,
): string[] {
  const out = new Set<string>();
  for (const k of stableKeys) {
    out.add(k.trim().toLowerCase());
  }
  for (const v of values) {
    const sys = v.systemKey?.trim().toLowerCase();
    if (!sys) continue;
    if (stableKeys.has(sys) || stableKeys.has(`matter_status.${sys}`)) {
      out.add(v.id.trim().toLowerCase());
    }
  }
  return Array.from(out);
}

/**
 * Shared keyset-batched exceptions scanner (S2-04a Corrections 4, 5 & 12).
 * - SQL narrows candidates conservatively; `computeKeyDateExceptions` decides every exception.
 * - Evaluates each matter with ALL its key dates and not-applicable records.
 * - Uses keyset paging on record `id` (never `OFFSET`).
 * - Screen mode keeps first 250 missing-required, 250 closed-matter-open-dates, and 500 other
 *   exceptions while counting ALL of them. Export mode keeps every emitted exception.
 */
async function runKeyDateExceptionsCandidateScan(params: {
  mode: 'screen' | 'export';
  filter: KeyDateExceptionsFilter;
  byId: string;
  todayIso: string;
  nowIso?: string;
}): Promise<KeyDateExceptionsPageResult> {
  const { mode, filter, byId, todayIso } = params;
  const empty: KeyDateExceptionsPageResult = {
    exceptions: [],
    totalCount: 0,
    missingRequiredTotal: 0,
    closedOpenDatesTotal: 0,
    otherTotal: 0,
    truncated: false,
  };

  const resolved = await resolveKeyDatesActorContext(byId);
  if (!resolved) return empty;
  const { ctx, actor: viewer, people, teams, rbacOptions, hasRestrictedMatterAccess } =
    resolved;
  const config = await getKeyDatesConfig({ ctx, userId: viewer.id });
  const permOpts: ResolveKeyDatePermissionsOptions = {
    config,
    allPeople: people,
    teams,
    rbac: rbacOptions,
  };
  if (
    !config?.enabled ||
    !hasKeyDatePermission(viewer, 'keydate:view_any_team', permOpts)
  ) {
    return empty;
  }
  const canConfigure = hasKeyDatePermission(viewer, 'keydate:configure', permOpts);
  const requestedKinds =
    filter.kinds && filter.kinds.length > 0 ? new Set(filter.kinds) : null;
  const wantMissingRequired =
    !requestedKinds || requestedKinds.has('matter_missing_required_date');
  const wantClosedOpen =
    !requestedKinds || requestedKinds.has('closed_matter_open_dates');
  const pass2Kinds = PASS2_EXCEPTION_KINDS.filter(
    (k) =>
      (!requestedKinds || requestedKinds.has(k)) &&
      (k !== 'orphan_key_date_missing_matter' || canConfigure),
  );

  // R1048: Use one real timestamp for the entire scan rather than hardcoded 09:00.
  const nowIso = params.nowIso ?? new Date().toISOString();
  const values =
    wantMissingRequired || wantClosedOpen
      ? await getCatalogueRepository().listAllChoiceValues<ChoiceValue>(ctx)
      : [];
  const activeStatusIds = wantMissingRequired
    ? resolveStatusIdsMatchingKeys(values, STABLE_ACTIVE_MATTER_STATUS_KEYS)
    : [];
  const closedStatusIds = wantClosedOpen
    ? resolveStatusIdsMatchingKeys(values, STABLE_CLOSED_MATTER_STATUS_KEYS)
    : [];
  const requiredMatterTypeIds = wantMissingRequired
    ? Array.from(
        new Set(
          (config.matterTypes ?? [])
            .filter((mt) => (mt.requiredKeyDateTypeIds?.length ?? 0) > 0)
            .map((mt) => mt.matterTypeId),
        ),
      )
    : [];

  const matterRepo = getMatterRepository();
  const keyDateRepo = getKeyDateRepository();

  const missingRequiredKept: KeyDateException[] = [];
  let missingRequiredTotal = 0;

  // Pass 1a: Active matters with required key dates
  if (wantMissingRequired && requiredMatterTypeIds.length > 0) {
    let afterMatterId: string | null = null;
    while (true) {
      const batchMatters: Matter[] =
        await matterRepo.listVisibleMattersForKeyDateExceptionsBatch<Matter>(
          ctx,
          {
            viewerId: viewer.id,
            hasRestrictedMatterAccess,
            mode: 'active_with_required_types',
            statusIds: activeStatusIds,
            requiredMatterTypeIds,
            openKeyDateStatuses: OPEN_KEY_DATE_STATUSES,
            afterId: afterMatterId,
            limit: EXCEPTIONS_BATCH_SIZE,
          },
        );
      if (batchMatters.length === 0) break;

      const batchMatterIds = batchMatters.map((m) => m.id);
      const [batchKds, batchNa, barrierCtx] = await Promise.all([
        keyDateRepo.listKeyDatesForMatterIds(ctx, batchMatterIds, viewer.id, {
          hasRestrictedMatterAccess,
        }),
        keyDateRepo.listNotApplicableForMatterIds(ctx, batchMatterIds, {
          viewerId: viewer.id,
          hasRestrictedMatterAccess,
        }),
        hydrateViewerBarrierContextForRecords(ctx, viewer.id, {
          matters: batchMatters,
        }),
      ]);
      const visibleMatters = batchMatters.filter((m) =>
        canPersonAccessMatter(m, viewer.id, viewer, rbacOptions, barrierCtx),
      );
      const emitted = computeKeyDateExceptions({
        viewer,
        todayIso,
        nowIso,
        config,
        keyDates: batchKds,
        notApplicable: batchNa as KeyDateNotApplicable[],
        matters: visibleMatters,
        teams,
        people,
        values,
        filterTeamIds: filter.teamIds,
        filterKinds: ['matter_missing_required_date'],
        rbacOptions,
        barrierContext: barrierCtx,
      });
      missingRequiredTotal += emitted.length;
      if (mode === 'export') {
        missingRequiredKept.push(...emitted);
      } else if (missingRequiredKept.length < EXCEPTIONS_SCREEN_LIMIT_MISSING_REQUIRED) {
        const remaining =
          EXCEPTIONS_SCREEN_LIMIT_MISSING_REQUIRED - missingRequiredKept.length;
        missingRequiredKept.push(...emitted.slice(0, remaining));
      }

      if (batchMatters.length < EXCEPTIONS_BATCH_SIZE) break;
      afterMatterId = batchMatters[batchMatters.length - 1]!.id;
    }
  }

  const closedOpenKept: KeyDateException[] = [];
  let closedOpenDatesTotal = 0;

  // Pass 1b: Closed matters with open key dates
  if (wantClosedOpen) {
    let afterMatterId: string | null = null;
    while (true) {
      const batchMatters: Matter[] =
        await matterRepo.listVisibleMattersForKeyDateExceptionsBatch<Matter>(
          ctx,
          {
            viewerId: viewer.id,
            hasRestrictedMatterAccess,
            mode: 'closed_with_open_key_dates',
            statusIds: closedStatusIds,
            openKeyDateStatuses: OPEN_KEY_DATE_STATUSES,
            afterId: afterMatterId,
            limit: EXCEPTIONS_BATCH_SIZE,
          },
        );
      if (batchMatters.length === 0) break;

      const batchMatterIds = batchMatters.map((m) => m.id);
      const [batchKds, batchNa, barrierCtx] = await Promise.all([
        keyDateRepo.listKeyDatesForMatterIds(ctx, batchMatterIds, viewer.id, {
          hasRestrictedMatterAccess,
        }),
        keyDateRepo.listNotApplicableForMatterIds(ctx, batchMatterIds, {
          viewerId: viewer.id,
          hasRestrictedMatterAccess,
        }),
        hydrateViewerBarrierContextForRecords(ctx, viewer.id, {
          matters: batchMatters,
        }),
      ]);
      const visibleMatters = batchMatters.filter((m) =>
        canPersonAccessMatter(m, viewer.id, viewer, rbacOptions, barrierCtx),
      );
      const emitted = computeKeyDateExceptions({
        viewer,
        todayIso,
        nowIso,
        config,
        keyDates: batchKds,
        notApplicable: batchNa as KeyDateNotApplicable[],
        matters: visibleMatters,
        teams,
        people,
        values,
        filterTeamIds: filter.teamIds,
        filterKinds: ['closed_matter_open_dates'],
        rbacOptions,
        barrierContext: barrierCtx,
      });
      closedOpenDatesTotal += emitted.length;
      if (mode === 'export') {
        closedOpenKept.push(...emitted);
      } else if (closedOpenKept.length < EXCEPTIONS_SCREEN_LIMIT_CLOSED_OPEN_DATES) {
        const remaining =
          EXCEPTIONS_SCREEN_LIMIT_CLOSED_OPEN_DATES - closedOpenKept.length;
        closedOpenKept.push(...emitted.slice(0, remaining));
      }

      if (batchMatters.length < EXCEPTIONS_BATCH_SIZE) break;
      afterMatterId = batchMatters[batchMatters.length - 1]!.id;
    }
  }

  // Pass 2: Key-date-level exception kinds (including orphan check only for keydate:configure)
  const otherItems: Array<{ dueDate: string; keyDateId: string; orderIdx: number; ex: KeyDateException }> = [];
  let otherTotal = 0;
  let globalOrderIdx = 0;

  if (pass2Kinds.length > 0) {
    let afterKeyDateId: string | null = null;
    while (true) {
      const { keyDates: batchKds, missingMatterOrphanIds } =
        await keyDateRepo.listExceptionCandidateKeyDatesBatch(ctx, {
          viewerId: viewer.id,
          hasRestrictedMatterAccess,
          teamIds: filter.teamIds,
          kinds: pass2Kinds,
          includeMissingMatterOrphans: canConfigure,
          todayIso,
          openKeyDateStatuses: OPEN_KEY_DATE_STATUSES,
          afterId: afterKeyDateId,
          limit: EXCEPTIONS_BATCH_SIZE,
        });
      if (batchKds.length === 0) break;

      const orphanIdSet = new Set(missingMatterOrphanIds);
      const batchKdIds = batchKds.map((kd) => kd.id);
      const batchMatterIds = Array.from(
        new Set(
          batchKds
            .filter((kd) => !orphanIdSet.has(kd.id))
            .map((kd) => kd.matterId)
            .filter((id): id is string => typeof id === 'string' && id.trim().length > 0),
        ),
      );

      const [rawMatters, batchNa, batchReminders, batchSyncs] = await Promise.all([
        batchMatterIds.length > 0
          ? matterRepo.listMattersByIds<Matter>(ctx, batchMatterIds, {
              viewerId: viewer.id,
              hasRestrictedMatterAccess,
            })
          : Promise.resolve<Matter[]>([]),
        batchMatterIds.length > 0
          ? keyDateRepo.listNotApplicableForMatterIds(ctx, batchMatterIds, {
              viewerId: viewer.id,
              hasRestrictedMatterAccess,
            })
          : Promise.resolve<KeyDateNotApplicable[]>([]),
        keyDateRepo.listReminderStatesForKeyDateIds(ctx, batchKdIds, {
          viewerId: viewer.id,
          hasRestrictedMatterAccess,
        }),
        keyDateRepo.listCalendarSyncsForKeyDateIds(ctx, batchKdIds, {
          viewerId: viewer.id,
          hasRestrictedMatterAccess,
        }),
      ]);

      const barrierCtx =
        rawMatters.length > 0
          ? await hydrateViewerBarrierContextForRecords(ctx, viewer.id, {
              matters: rawMatters,
            })
          : createEmptyViewerBarrierContext(viewer.id, ctx.tenantId);

      const visibleMatters = rawMatters.filter((m) =>
        canPersonAccessMatter(m, viewer.id, viewer, rbacOptions, barrierCtx),
      );
      const visibleMatterIdSet = new Set(visibleMatters.map((m) => m.id));

      // Correction 4: Drop any key date whose matter EXISTS in the DB (not in orphanIdSet)
      // but is hidden from the viewer, so a hidden existing matter is NEVER reported as an orphan!
      const safeBatchKds = batchKds.filter(
        (kd) =>
          !kd.matterId ||
          orphanIdSet.has(kd.id) ||
          visibleMatterIdSet.has(kd.matterId),
      );

      const kdById = new Map(safeBatchKds.map((kd) => [kd.id, kd] as const));
      const emitted = computeKeyDateExceptions({
        viewer,
        todayIso,
        nowIso,
        config,
        keyDates: safeBatchKds,
        notApplicable: batchNa as KeyDateNotApplicable[],
        reminderStates: batchReminders as KeyDateReminderState[],
        calendarSyncs: batchSyncs as KeyDateCalendarSync[],
        matters: visibleMatters,
        teams,
        people,
        values,
        filterTeamIds: filter.teamIds,
        filterKinds: pass2Kinds,
        rbacOptions,
        barrierContext: barrierCtx,
      });

      otherTotal += emitted.length;
      for (const ex of emitted) {
        const kd = ex.keyDateId ? kdById.get(ex.keyDateId) : undefined;
        otherItems.push({
          dueDate: kd?.dueDate ?? '9999-12-31',
          keyDateId: ex.keyDateId ?? '',
          orderIdx: globalOrderIdx,
          ex,
        });
        globalOrderIdx += 1;
      }

      if (batchKds.length < EXCEPTIONS_BATCH_SIZE) break;
      afterKeyDateId = batchKds[batchKds.length - 1]!.id;
    }
  }

  // Canonical sort matching original computeKeyDateExceptions order:
  // Pass 1 in matterId ASC order, Pass 2 in (dueDate ASC, keyDateId ASC, rule emission order).
  otherItems.sort((a, b) => {
    if (a.dueDate !== b.dueDate) return a.dueDate.localeCompare(b.dueDate);
    if (a.keyDateId !== b.keyDateId) return a.keyDateId.localeCompare(b.keyDateId);
    return a.orderIdx - b.orderIdx;
  });

  const keptOther =
    mode === 'export'
      ? otherItems.map((item) => item.ex)
      : otherItems.slice(0, EXCEPTIONS_SCREEN_LIMIT_OTHER).map((item) => item.ex);

  const exceptions = [...missingRequiredKept, ...closedOpenKept, ...keptOther];
  const totalCount = missingRequiredTotal + closedOpenDatesTotal + otherTotal;
  const truncated =
    mode === 'screen' &&
    (missingRequiredTotal > missingRequiredKept.length ||
      closedOpenDatesTotal > closedOpenKept.length ||
      otherTotal > keptOther.length);

  return {
    exceptions,
    totalCount,
    missingRequiredTotal,
    closedOpenDatesTotal,
    otherTotal,
    truncated,
  };
}

export async function getKeyDateExceptionsPageRecord(
  filter: KeyDateExceptionsFilter = {},
  byId: string,
  todayIso: string = toIsoDate(new Date()),
): Promise<KeyDateExceptionsPageResult> {
  return runKeyDateExceptionsCandidateScan({
    mode: 'screen',
    filter,
    byId,
    todayIso,
  });
}

export async function getKeyDateExceptionsReportRecord(
  filter: KeyDateExceptionsFilter = {},
  byId: string,
  todayIso: string = toIsoDate(new Date()),
): Promise<KeyDateException[]> {
  const res = await runKeyDateExceptionsCandidateScan({
    mode: 'export',
    filter,
    byId,
    todayIso,
  });
  return res.exceptions;
}

export async function exportKeyDateExceptionsReportRecord(
  filter: {
    teamIds?: string[];
    kinds?: KeyDateExceptionKind[];
    format?: 'csv' | 'json';
  } = {},
  byId: string,
  todayIso: string = toIsoDate(new Date()),
): Promise<{
  ok: boolean;
  content?: string;
  filename?: string;
  count?: number;
  error?: string;
}> {
  const resolved = await resolveKeyDatesActorContext(byId);
  if (!resolved) {
    return { ok: false, error: `Unknown or unauthenticated user "${byId}".` };
  }
  const { ctx, actor: viewer, people, teams, rbacOptions } = resolved;
  const config = await getKeyDatesConfig({ ctx, userId: viewer.id });

  if (
    !hasKeyDatePermission(viewer, 'keydate:view_any_team', {
      config,
      allPeople: people,
      teams,
      rbac: rbacOptions,
    })
  ) {
    return {
      ok: false,
      error:
        'You need "keydate:view_any_team" to view or export compliance exceptions.',
    };
  }

  // R1048: Capture one real ISO timestamp for both the exported exceptions and the audit entry.
  const nowIso = new Date().toISOString();
  const scanRes = await runKeyDateExceptionsCandidateScan({
    mode: 'export',
    filter,
    byId,
    todayIso,
    nowIso,
  });
  const exceptions = scanRes.exceptions;
  const format = filter.format ?? 'csv';

  await appendTenantAuditEntries(ctx, [
    {
      recordType: 'key_date',
      recordId: 'KEY-DATE-EXCEPTIONS-EXPORT',
      action: 'keydate-export',
      field: 'Compliance exceptions export',
      oldValue: null,
      newValue: `Exported ${exceptions.length} exception(s) as ${format.toUpperCase()}`,
      byId: viewer.id,
      at: nowIso,
      reason: `Filter teams=${filter.teamIds?.join(',') || 'all'} kinds=${filter.kinds?.join(',') || 'all'}`,
    },
  ]);

  if (format === 'json') {
    return {
      ok: true,
      content: JSON.stringify(exceptions, null, 2),
      filename: `key-date-exceptions-${todayIso}.json`,
      count: exceptions.length,
    };
  }

  const header = 'Kind,TeamId,MatterId,KeyDateId,DetectedAt,Detail';
  const escapeCsv = (val: string | undefined) =>
    `"${String(val ?? '').replace(/"/g, '""')}"`;
  const rows = exceptions.map((ex) =>
    [
      escapeCsv(ex.kind),
      escapeCsv(ex.teamId),
      escapeCsv(ex.matterId),
      escapeCsv(ex.keyDateId),
      escapeCsv(ex.detectedAt),
      escapeCsv(ex.detail),
    ].join(','),
  );
  return {
    ok: true,
    content: [header, ...rows].join('\n'),
    filename: `key-date-exceptions-${todayIso}.csv`,
    count: exceptions.length,
  };
}
