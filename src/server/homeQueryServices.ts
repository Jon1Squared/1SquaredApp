/**
 * Bounded Home page query orchestration (`S2-04b-1`).
 *
 * Replaces unbounded `listVisibleTasks`, `listVisibleEnquiries`, and `listVisibleSignOffs`
 * calls in `loadHomePageData` with SQL aggregates and bounded readers inside ONE
 * `withTenantReadTransaction` (1 database connection, 0 nested connections).
 * Also loads pending `high_risk_opening` register records directly (`R1054`) so older
 * approvals are never dropped by the 200-record register slice (`B47`).
 *
 * Zero imports from `./services` (registered in `EXTRACTED_SERVICE_MODULES`).
 */

import type {
  PermissionKey,
  RegisterRecord,
  RegisterTypeDefinition,
  TenantContext,
} from '@platform/core-api';
import {
  actorCanViewRegisterType,
  type HomeEnquiryMetricsResult,
  type HomeMatterCriticalDateRow,
  type HomeMatterFinanceMatchRow,
  type HomeMatterLinkRef,
  type HomeMatterSummaryCounts,
  type HomeTaskSummaryCounts,
} from '@platform/core';
import type { HomeRoleDataNeeds } from '@/domain/homeConfig';
import { addDays, toIsoDate } from '@/domain/dates';
import { formatLondonDateIso } from '@/domain/enquiries';
import { resolveLabel, valueBySystemKey } from '@/domain/lists';
import { getAllCriticalDateFields } from '@/domain/matters';
import {
  HIGH_RISK_RATING_IDS,
  HIGH_RISK_SYSTEM_KEYS,
} from '@/domain/matterOpeningRecord';
import type {
  ChoiceValue,
  Enquiry,
  Matter,
  Person,
  SignOffItem,
  Task,
  Team,
} from '@/domain/types';
import {
  getIntakeQuoteRepository,
  getMatterRepository,
  getRegisterRepository,
  getTaskWorkflowRepository,
} from '@/platform/tenantRuntime';

/**
 * Bound time zone passed explicitly to core SQL (`AT TIME ZONE $N`).
 * Matches `formatLondonDateIso` so every Home date/month figure stays identical.
 */
export const HOME_DEFAULT_TIME_ZONE = 'Europe/London';

export const HOME_TODO_LIMIT_PER_BUCKET = 50;
export const HOME_COMPACT_QUEUE_LIMIT = 6;
export const HOME_LIST_QUEUE_LIMIT = 25;
export const HOME_SIGN_OFF_LIMIT = 50;
export const HOME_HRO_LIMIT = 50;
export const HOME_UNDERTAKINGS_LIMIT = 8;
export const HOME_MATTER_LIST_LIMIT = 25;
export const HOME_PARTNER_ATTENTION_LIMIT = 6;
const HOME_UNLINKED_BATCH_SIZE = 200;

export interface HomeBoundedList<T> {
  readonly items: T[];
  readonly totalCount: number;
}

export interface HomeCountedTaskList extends HomeBoundedList<Task> {
  readonly overdueCount: number;
}

export interface HomeToDoBucketCounts {
  readonly overdue: number;
  readonly today: number;
  readonly tomorrow: number;
  readonly total: number;
}

export interface HomeReferralSourceMergedRow {
  readonly label: string;
  readonly count: number;
  readonly converted: number;
}

export interface HomeTasksBoundedData {
  readonly summary: HomeTaskSummaryCounts;
  readonly toDoScope: 'own' | 'team' | 'all' | 'legal_secretary';
  readonly toDoItems: Task[];
  readonly toDoCounts: HomeToDoBucketCounts;
  readonly myTasksToday: HomeCountedTaskList;
  readonly lsQueueTasks: HomeCountedTaskList;
  readonly waitingOnClient: HomeBoundedList<Task>;
  readonly unassignedTeamTasks: HomeBoundedList<Task>;
  readonly workloadByPersonId: Record<string, { openCount: number; overdueCount: number }>;
  readonly complianceByTeamId: Record<string, { overdueCount: number; dueThisWeekCount: number }>;
}

export interface HomeEnquiriesBoundedData {
  readonly metrics: HomeEnquiryMetricsResult;
  readonly hasPartnerScope: boolean;
  readonly toDoScope: 'personal' | 'all';
  readonly toDoItems: Enquiry[];
  readonly toDoCounts: HomeToDoBucketCounts;
  readonly myOpenEnquiries: HomeBoundedList<Enquiry>;
  readonly teamUnassignedEnquiries: HomeBoundedList<Enquiry>;
  readonly callbackSlaQueue: HomeBoundedList<Enquiry>;
  readonly unassignedEnquiries: HomeBoundedList<Enquiry>;
  readonly awaitingFeEnquiries: HomeBoundedList<Enquiry>;
  readonly referralSourcesThisMonth: HomeReferralSourceMergedRow[];
}

export interface HomeMattersBoundedData {
  readonly summary: HomeMatterSummaryCounts;
  readonly toDoScope: 'personal' | 'all';
  readonly toDoCounts: HomeToDoBucketCounts;
  readonly toDoDateItems: HomeMatterCriticalDateRow[];
  readonly myActiveMatters: HomeBoundedList<Matter>;
  readonly matterOpenings: HomeBoundedList<Matter>;
  readonly conflictChecks: HomeBoundedList<Matter>;
  readonly highRiskMatters: HomeBoundedList<Matter>;
  readonly keyDates14d: HomeBoundedList<HomeMatterCriticalDateRow>;
  readonly upcomingCompletions7d: HomeBoundedList<HomeMatterCriticalDateRow>;
  readonly workloadOpenMattersByPersonId: Record<string, number>;
  readonly linkedMatterRefs: HomeMatterLinkRef[];
}

export interface HomeMatterPostFinanceData {
  readonly financeMatches: HomeMatterFinanceMatchRow[];
  readonly partnerAttentionCdd: HomeBoundedList<Matter>;
  readonly registerLinkedMatters: Matter[];
}

export interface HomeBoundedData {
  readonly nowIso: string;
  readonly todayIso: string;
  readonly tomorrowIso: string;
  readonly next7DaysIso: string;
  readonly next14DaysIso: string;
  readonly currentMonthKey: string;
  readonly tasks: HomeTasksBoundedData | null;
  readonly enquiries: HomeEnquiriesBoundedData | null;
  readonly taskLinkedEnquiries: Enquiry[];
  readonly signOffs: {
    readonly items: SignOffItem[];
    readonly totalCount: number;
    readonly canOpenRegister: boolean;
  } | null;
  readonly pendingHro: {
    readonly items: RegisterRecord[];
    readonly totalCount: number;
    readonly canOpenRegister: boolean;
    readonly linkedMatters: Matter[];
  } | null;
  readonly openUndertakings: {
    readonly items: RegisterRecord[];
    readonly totalCount: number;
    readonly canOpenRegister: boolean;
    readonly linkedMatters: Matter[];
  } | null;
  readonly matters: HomeMattersBoundedData | null;
  readonly matterPostFinance: HomeMatterPostFinanceData | null;
}

export interface LoadHomeBoundedBundleInput {
  readonly ctx: TenantContext;
  readonly currentUserId: string;
  readonly currentUser: Pick<Person, 'id' | 'supportsIds'>;
  readonly effectiveWorkPerson: Pick<Person, 'id' | 'supportsIds'>;
  readonly currentUserRoles: readonly string[];
  readonly currentUserPermissions: readonly PermissionKey[];
  readonly hasRestrictedMatterAccess: boolean;
  readonly canViewCdd: boolean;
  readonly activeStatusIds: readonly string[];
  readonly teams: readonly Team[];
  readonly values: readonly ChoiceValue[];
  readonly registerTypes: readonly RegisterTypeDefinition[];
  readonly activeRoleKey: string;
  readonly roleDataNeeds: HomeRoleDataNeeds;
  readonly nowIso?: string;
}

function resolveComplianceTaskTypeIds(values: readonly ChoiceValue[]): string[] {
  const mutable = values as ChoiceValue[];
  const conflictId = valueBySystemKey(mutable, 'task_type', 'conflict_check')?.id;
  const openingId = valueBySystemKey(mutable, 'task_type', 'complete_matter_opening')?.id;
  return [conflictId, openingId].filter((id): id is string => Boolean(id));
}

function addDaysToIso(baseIso: string, days: number): string {
  const d = new Date(`${baseIso}T12:00:00Z`);
  return toIsoDate(addDays(d, days));
}

export function resolveHomeMatterStatusAndRiskIds(values: readonly ChoiceValue[]): {
  openingStatusIds: string[];
  closedStatusIds: string[];
  highRiskRatingIds: string[];
  criticalRiskRatingIds: string[];
} {
  const mutable = values as ChoiceValue[];
  const prospectiveId = valueBySystemKey(mutable, 'matter_status', 'prospective')?.id;
  const cmiIncompleteId = valueBySystemKey(mutable, 'matter_status', 'cmi_incomplete')?.id;
  const openingStatusIds = [prospectiveId, cmiIncompleteId].filter(
    (id): id is string => Boolean(id),
  );
  const closedStatusIds = values
    .filter((v) => v.listKey === 'matter_status' && v.systemKey === 'closed')
    .map((v) => v.id);

  const highRiskSet = new Set<string>(HIGH_RISK_RATING_IDS);
  const criticalSet = new Set<string>(['risk_rating.critical']);
  for (const v of values) {
    if (v.listKey !== 'risk_rating') continue;
    if (v.systemKey && HIGH_RISK_SYSTEM_KEYS.has(v.systemKey)) {
      highRiskSet.add(v.id);
    }
    if (v.systemKey === 'critical') {
      criticalSet.add(v.id);
    }
  }
  return {
    openingStatusIds,
    closedStatusIds,
    highRiskRatingIds: Array.from(highRiskSet),
    criticalRiskRatingIds: Array.from(criticalSet),
  };
}

export function computeHomeClocks(rawNowIso?: string): {
  nowIso: string;
  todayIso: string;
  tomorrowIso: string;
  next7DaysIso: string;
  next14DaysIso: string;
  currentMonthKey: string;
} {
  const nowIso =
    rawNowIso && rawNowIso.trim().length > 0 ? rawNowIso : new Date().toISOString();
  const todayIso = formatLondonDateIso(nowIso);
  return {
    nowIso,
    todayIso,
    tomorrowIso: addDaysToIso(todayIso, 1),
    next7DaysIso: addDaysToIso(todayIso, 7),
    next14DaysIso: addDaysToIso(todayIso, 14),
    currentMonthKey: todayIso.slice(0, 7),
  };
}

function resolveAllowedPendingHroStatuses(
  userRoles: readonly string[],
  userPermissions: readonly PermissionKey[],
): ('pending_partner' | 'pending_compliance')[] {
  const canApproveReg = userPermissions.includes('register:approve');
  const isPartnerOrMp =
    userRoles.includes('partner') || userRoles.includes('managing_partner');
  const isRiskRole = userRoles.includes('risk_compliance');
  const out: ('pending_partner' | 'pending_compliance')[] = [];
  if (isPartnerOrMp || (userRoles.length === 0 && canApproveReg)) {
    out.push('pending_partner');
  }
  if (isRiskRole || (userRoles.length === 0 && canApproveReg)) {
    out.push('pending_compliance');
  }
  return out;
}

function canOpenRegisterType(
  userPermissions: readonly PermissionKey[],
  registerTypes: readonly RegisterTypeDefinition[],
  registerTypeKey: string,
): boolean {
  const permSet = new Set<PermissionKey>(userPermissions);
  const canAccessWorkspace =
    permSet.has('register:view') ||
    permSet.has('undertaking:manage') ||
    permSet.has('cdd:view');
  if (!canAccessWorkspace) return false;
  const def = registerTypes.find((t) => t.key === registerTypeKey);
  if (def) {
    return actorCanViewRegisterType(permSet, def);
  }
  return permSet.has('register:view');
}

function mergeReferralSourcesByLabel(
  rows: ReadonlyArray<{ channelId: string; count: number; convertedCount: number; firstSeenRank: number }>,
  values: ChoiceValue[],
): HomeReferralSourceMergedRow[] {
  // Sort by firstSeenRank ascending first so Map insertion order mirrors legacy
  // `monthEnquiries` traversal order (`ORDER BY received_at DESC, id ASC`) when counts tie!
  const byRank = [...rows].sort((a, b) => a.firstSeenRank - b.firstSeenRank);
  const merged = new Map<string, { label: string; count: number; converted: number }>();
  for (const r of byRank) {
    const label = resolveLabel(values, r.channelId) || 'Unspecified';
    const existing = merged.get(label) ?? { label, count: 0, converted: 0 };
    existing.count += r.count;
    existing.converted += r.convertedCount;
    merged.set(label, existing);
  }
  return Array.from(merged.values()).sort((a, b) => b.count - a.count);
}

/**
 * Loads all task, enquiry, sign-off and pending HRO data needed for the resolved Home role
 * inside ONE `withTenantReadTransaction` (1 database connection, 0 nested connections).
 * Runs 0 queries when the role shows none of these cards or panels.
 */
export async function loadHomeBoundedBundle(
  input: LoadHomeBoundedBundleInput,
): Promise<HomeBoundedData> {
  const {
    ctx,
    currentUserId,
    currentUser,
    effectiveWorkPerson,
    currentUserRoles,
    currentUserPermissions,
    hasRestrictedMatterAccess,
    canViewCdd,
    activeStatusIds,
    teams,
    values,
    registerTypes,
    activeRoleKey,
    roleDataNeeds,
  } = input;

  const clocks = computeHomeClocks(input.nowIso);
  const { nowIso, todayIso, tomorrowIso, next7DaysIso, next14DaysIso, currentMonthKey } = clocks;

  const canReadRegisters =
    currentUserPermissions.includes('register:view') ||
    currentUserPermissions.includes('undertaking:manage');
  const needsHroNow =
    roleDataNeeds.needsHighRiskOpenings &&
    canReadRegisters &&
    roleDataNeeds.activePanelIds.includes('sign_offs_and_approvals');
  const needsUndertakingsNow =
    roleDataNeeds.needsUndertakingsPanel && canReadRegisters;

  const needsAnything =
    roleDataNeeds.needsTasks ||
    roleDataNeeds.needsEnquiries ||
    roleDataNeeds.needsSignOffs ||
    roleDataNeeds.needsMatters ||
    needsHroNow ||
    needsUndertakingsNow;

  if (!needsAnything) {
    return {
      ...clocks,
      tasks: null,
      enquiries: null,
      taskLinkedEnquiries: [],
      signOffs: null,
      pendingHro: null,
      openUndertakings: null,
      matters: null,
      matterPostFinance: null,
    };
  }

  const supportedFeeEarnerIds =
    effectiveWorkPerson.supportsIds && effectiveWorkPerson.supportsIds.length > 0
      ? effectiveWorkPerson.supportsIds
      : currentUser.supportsIds && currentUser.supportsIds.length > 0
        ? currentUser.supportsIds
        : [];
  const ownPersonIds = Array.from(new Set([effectiveWorkPerson.id, currentUser.id]));
  const relevantPersonIds = Array.from(
    new Set([
      effectiveWorkPerson.id,
      currentUser.id,
      ...(activeRoleKey === 'legal_secretary' ? supportedFeeEarnerIds : []),
    ]),
  );
  const myTeams = teams.filter(
    (t) =>
      t.active &&
      (t.memberIds.includes(effectiveWorkPerson.id) ||
        t.leadIds.includes(effectiveWorkPerson.id) ||
        t.memberIds.includes(currentUser.id) ||
        t.leadIds.includes(currentUser.id)),
  );
  const myTeamIds = myTeams.map((t) => t.id);
  const myPracticeAreaIds = Array.from(
    new Set(myTeams.flatMap((t) => t.practiceAreaIds).filter(Boolean)),
  );
  const hasPartnerScope = myPracticeAreaIds.length > 0 || myTeamIds.length > 0;
  const activePanels = new Set(roleDataNeeds.activePanelIds);

  const taskRepo = getTaskWorkflowRepository();
  const intakeRepo = getIntakeQuoteRepository();
  const regRepo = getRegisterRepository();
  const matterRepo = getMatterRepository();

  return taskRepo.withTenantReadTransaction(ctx, async () => {
    let tasksBundle: HomeTasksBoundedData | null = null;
    const loadedTasksForLinks: Task[] = [];

    if (roleDataNeeds.needsTasks) {
      const taskBundle = await taskRepo.getHomeTasksBundle<Task>(ctx, currentUserId, {
        hasRestrictedMatterAccess,
        activeRoleKey,
        todayIso,
        tomorrowIso,
        next7DaysIso,
        ownPersonIds,
        effectiveWorkPersonId: effectiveWorkPerson.id,
        supportedFeeEarnerIds,
        myTeamIds,
        wantToDoList: activePanels.has('to_do'),
        wantMyTasksToday: activePanels.has('my_tasks_today'),
        wantLsQueue: activePanels.has('team_tasks_for_supported_fee_earners'),
        wantWaiting: activePanels.has('waiting_on_client'),
        wantUnassignedTeam: activePanels.has('team_enquiries_and_unassigned_tasks'),
        wantWorkload: roleDataNeeds.needsTaskWorkload,
        wantCompliance: roleDataNeeds.needsComplianceTasks,
        complianceTaskTypeIds: roleDataNeeds.needsComplianceTasks
          ? resolveComplianceTaskTypeIds(values)
          : [],
        toDoLimitPerBucket: HOME_TODO_LIMIT_PER_BUCKET,
        compactQueueLimit: HOME_COMPACT_QUEUE_LIMIT,
        listQueueLimit: HOME_LIST_QUEUE_LIMIT,
      });

      const { summary, toDoScope } = taskBundle;
      const toDoCounts: HomeToDoBucketCounts =
        toDoScope === 'legal_secretary'
          ? {
              overdue: summary.lsToDoOverdueCount,
              today: summary.lsToDoTodayCount,
              tomorrow: summary.lsToDoTomorrowCount,
              total:
                summary.lsToDoOverdueCount +
                summary.lsToDoTodayCount +
                summary.lsToDoTomorrowCount,
            }
          : toDoScope === 'own'
            ? {
                overdue: summary.ownToDoOverdueCount,
                today: summary.ownToDoTodayCount,
                tomorrow: summary.ownToDoTomorrowCount,
                total:
                  summary.ownToDoOverdueCount +
                  summary.ownToDoTodayCount +
                  summary.ownToDoTomorrowCount,
              }
            : toDoScope === 'team'
              ? {
                  overdue: summary.teamToDoOverdueCount,
                  today: summary.teamToDoTodayCount,
                  tomorrow: summary.teamToDoTomorrowCount,
                  total:
                    summary.teamToDoOverdueCount +
                    summary.teamToDoTodayCount +
                    summary.teamToDoTomorrowCount,
                }
              : {
                  overdue: summary.allToDoOverdueCount,
                  today: summary.allToDoTodayCount,
                  tomorrow: summary.allToDoTomorrowCount,
                  total:
                    summary.allToDoOverdueCount +
                    summary.allToDoTodayCount +
                    summary.allToDoTomorrowCount,
                };

      const workloadByPersonId: Record<string, { openCount: number; overdueCount: number }> = {};
      for (const row of taskBundle.workloadRows) {
        workloadByPersonId[row.personId] = {
          openCount: row.openCount,
          overdueCount: row.overdueCount,
        };
      }
      const complianceByTeamId: Record<string, { overdueCount: number; dueThisWeekCount: number }> = {};
      for (const row of taskBundle.complianceRows) {
        complianceByTeamId[row.teamId] = {
          overdueCount: row.overdueCount,
          dueThisWeekCount: row.dueThisWeekCount,
        };
      }

      loadedTasksForLinks.push(
        ...taskBundle.toDoItems,
        ...taskBundle.myTasksTodayItems,
        ...taskBundle.lsQueueItems,
        ...taskBundle.waitingOnClientItems,
        ...taskBundle.unassignedTeamItems,
      );

      tasksBundle = {
        summary,
        toDoScope,
        toDoItems: taskBundle.toDoItems,
        toDoCounts,
        myTasksToday: {
          items: taskBundle.myTasksTodayItems,
          totalCount: summary.ownOpenCount,
          overdueCount: summary.ownOverdueCount,
        },
        lsQueueTasks: {
          items: taskBundle.lsQueueItems,
          totalCount: summary.lsQueueTotalCount,
          overdueCount: summary.lsQueueOverdueCount,
        },
        waitingOnClient: {
          items: taskBundle.waitingOnClientItems,
          totalCount: summary.waitingOnClientCount,
        },
        unassignedTeamTasks: {
          items: taskBundle.unassignedTeamItems,
          totalCount: summary.unassignedTeamTasksCount,
        },
        workloadByPersonId,
        complianceByTeamId,
      };
    }

    // Correction 12: Collect enquiry IDs referenced by the bounded tasks shown so we can
    // load them inside the same single-CTE enquiry bundle query (with barriers applied).
    const rawTaskEnqIds = Array.from(
      new Set(
        loadedTasksForLinks.flatMap((t) =>
          (t.linkedRecords ?? [])
            .filter((r) => r.recordType === 'enquiry' && r.recordId)
            .map((r) => r.recordId),
        ),
      ),
    );

    let enquiriesBundle: HomeEnquiriesBoundedData | null = null;
    let taskLinkedEnquiries: Enquiry[] = [];
    const loadedEnquiryIds = new Set<string>();

    if (roleDataNeeds.needsEnquiries) {
      const enqBundle = await intakeRepo.getHomeEnquiriesBundle<Enquiry>(ctx, currentUserId, {
        hasRestrictedMatterAccess,
        timeZone: HOME_DEFAULT_TIME_ZONE,
        nowIso,
        todayIso,
        tomorrowIso,
        currentMonthKey,
        ownPersonIds,
        relevantPersonIds,
        myTeamIds,
        myPracticeAreaIds,
        includeDashboardMetrics: roleDataNeeds.needsEnquiryDashboardMetrics,
        includePersonalQueues: roleDataNeeds.needsEnquiryPersonalQueues,
        includeSlaMetrics: roleDataNeeds.needsEnquirySlaMetrics,
        includePartnerMetrics: roleDataNeeds.needsEnquiryPartnerMetrics,
        includeToDoKeyDates: roleDataNeeds.needsEnquiryToDoKeyDates,
        wantReferralSources: roleDataNeeds.needsReferralSources,
        wantToDoList: activePanels.has('to_do'),
        wantMyOpenList: activePanels.has('my_enquiries_awaiting_contact'),
        wantTeamUnassignedList: activePanels.has('team_enquiries_and_unassigned_tasks'),
        wantCallbackSlaList: activePanels.has('callback_sla_queue'),
        wantUnassignedList: activePanels.has('unassigned_enquiries'),
        wantAwaitingFeList: activePanels.has('awaiting_fee_earner_response'),
        toDoLimitPerBucket: HOME_TODO_LIMIT_PER_BUCKET,
        compactQueueLimit: HOME_COMPACT_QUEUE_LIMIT,
        listQueueLimit: HOME_LIST_QUEUE_LIMIT,
        extraTaskLinkedEnquiryIds: rawTaskEnqIds,
      });

      const { metrics, toDoScope } = enqBundle;
      const toDoCounts: HomeToDoBucketCounts =
        toDoScope === 'personal'
          ? {
              overdue: metrics.personalKeyDateOverdueCount,
              today: metrics.personalKeyDateTodayCount,
              tomorrow: metrics.personalKeyDateTomorrowCount,
              total:
                metrics.personalKeyDateOverdueCount +
                metrics.personalKeyDateTodayCount +
                metrics.personalKeyDateTomorrowCount,
            }
          : {
              overdue: metrics.allKeyDateOverdueCount,
              today: metrics.allKeyDateTodayCount,
              tomorrow: metrics.allKeyDateTomorrowCount,
              total:
                metrics.allKeyDateOverdueCount +
                metrics.allKeyDateTodayCount +
                metrics.allKeyDateTomorrowCount,
            };

      for (const e of [
        ...enqBundle.toDoItems,
        ...enqBundle.myOpenItems,
        ...enqBundle.teamUnassignedItems,
        ...enqBundle.callbackSlaItems,
        ...enqBundle.unassignedItems,
        ...enqBundle.awaitingFeItems,
      ]) {
        loadedEnquiryIds.add(e.id);
      }

      taskLinkedEnquiries = enqBundle.taskLinkedItems.filter((e) => !loadedEnquiryIds.has(e.id));

      enquiriesBundle = {
        metrics,
        hasPartnerScope,
        toDoScope,
        toDoItems: enqBundle.toDoItems,
        toDoCounts,
        myOpenEnquiries: {
          items: enqBundle.myOpenItems,
          totalCount: metrics.myOpenCount,
        },
        teamUnassignedEnquiries: {
          items: enqBundle.teamUnassignedItems,
          totalCount: metrics.teamUnassignedOpenCount,
        },
        callbackSlaQueue: {
          items: enqBundle.callbackSlaItems,
          totalCount: metrics.openCount,
        },
        unassignedEnquiries: {
          items: enqBundle.unassignedItems,
          totalCount: metrics.unassignedOpenCount,
        },
        awaitingFeEnquiries: {
          items: enqBundle.awaitingFeItems,
          totalCount: metrics.awaitingFeCount,
        },
        referralSourcesThisMonth: mergeReferralSourcesByLabel(
          enqBundle.referralSources,
          values as ChoiceValue[],
        ),
      };
    } else if (rawTaskEnqIds.length > 0) {
      taskLinkedEnquiries = await intakeRepo.listEnquiriesByIds<Enquiry>(ctx, rawTaskEnqIds, {
        viewerId: currentUserId,
        hasRestrictedMatterAccess,
      });
    }

    let signOffsBundle: HomeBoundedData['signOffs'] = null;
    if (roleDataNeeds.needsSignOffs) {
      const wantsSignOffList = activePanels.has('sign_offs_and_approvals');
      const canOpenRegister = canOpenRegisterType(
        currentUserPermissions,
        registerTypes,
        'sign_off',
      );
      if (!wantsSignOffList) {
        const countRes = await taskRepo.listHomePendingSignOffsWithCount<SignOffItem>(
          ctx,
          currentUserId,
          { hasRestrictedMatterAccess, countOnly: true },
        );
        signOffsBundle = { items: [], totalCount: countRes.totalCount, canOpenRegister };
      } else if (canOpenRegister) {
        const page = await taskRepo.listHomePendingSignOffsWithCount<SignOffItem>(
          ctx,
          currentUserId,
          { hasRestrictedMatterAccess, limit: HOME_SIGN_OFF_LIMIT, offset: 0 },
        );
        signOffsBundle = { items: page.items, totalCount: page.totalCount, canOpenRegister: true };
      } else {
        // Correction 13: Viewer cannot open the sign_off register, so load all pending items in batches
        // instead of showing a dead "View all" link.
        const allItems: SignOffItem[] = [];
        let offset = 0;
        let totalCount = 0;
        while (true) {
          const batch = await taskRepo.listHomePendingSignOffsWithCount<SignOffItem>(
            ctx,
            currentUserId,
            { hasRestrictedMatterAccess, limit: HOME_UNLINKED_BATCH_SIZE, offset },
          );
          totalCount = batch.totalCount;
          allItems.push(...batch.items);
          if (batch.items.length < HOME_UNLINKED_BATCH_SIZE || allItems.length >= totalCount) {
            break;
          }
          offset += HOME_UNLINKED_BATCH_SIZE;
        }
        signOffsBundle = { items: allItems, totalCount, canOpenRegister: false };
      }
    }

    let pendingHroBundle: HomeBoundedData['pendingHro'] = null;
    if (needsHroNow) {
      const allowedStatuses = resolveAllowedPendingHroStatuses(
        currentUserRoles,
        currentUserPermissions,
      );
      const canOpenRegister = canOpenRegisterType(
        currentUserPermissions,
        registerTypes,
        'high_risk_opening',
      );
      if (allowedStatuses.length === 0) {
        pendingHroBundle = { items: [], totalCount: 0, canOpenRegister, linkedMatters: [] };
      } else {
        let items: RegisterRecord[] = [];
        let totalCount = 0;
        if (canOpenRegister) {
          const page = await regRepo.listVisiblePendingHroWithCount(ctx, currentUserId, {
            statuses: allowedStatuses,
            hasRestrictedMatterAccess,
            limit: HOME_HRO_LIMIT,
            offset: 0,
          });
          items = page.items;
          totalCount = page.totalCount;
        } else {
          let offset = 0;
          while (true) {
            const batch = await regRepo.listVisiblePendingHroWithCount(ctx, currentUserId, {
              statuses: allowedStatuses,
              hasRestrictedMatterAccess,
              limit: HOME_UNLINKED_BATCH_SIZE,
              offset,
            });
            totalCount = batch.totalCount;
            items.push(...batch.items);
            if (batch.items.length < HOME_UNLINKED_BATCH_SIZE || items.length >= totalCount) {
              break;
            }
            offset += HOME_UNLINKED_BATCH_SIZE;
          }
        }
        // R1054 / Correction 8: Load linked matters by ID with barriers applied so
        // `isUserBlockedFromHroApproval` has `leadFeeEarnerId` and `responsiblePartnerId`.
        const hroMatterIds = Array.from(
          new Set(items.map((r) => r.matterId).filter((id): id is string => Boolean(id))),
        );
        const linkedMatters =
          hroMatterIds.length > 0
            ? await matterRepo.listMattersByIds<Matter>(ctx, hroMatterIds, {
                viewerId: currentUserId,
                hasRestrictedMatterAccess,
                canViewCdd,
                activeStatusIds,
              })
            : [];
        pendingHroBundle = { items, totalCount, canOpenRegister, linkedMatters };
      }
    }

    let openUndertakingsBundle: HomeBoundedData['openUndertakings'] = null;
    if (needsUndertakingsNow) {
      const canOpenRegister = canOpenRegisterType(
        currentUserPermissions,
        registerTypes,
        'undertaking',
      );
      const undertakingScope: 'all_visible' | 'fee_earner' | 'partner' =
        activeRoleKey === 'risk_compliance'
          ? 'all_visible'
          : activeRoleKey === 'partner' || activeRoleKey === 'managing_partner'
            ? 'partner'
            : 'fee_earner';
      const undertakingType = registerTypes.find((t) => t.key === 'undertaking');
      const fileReviewType = registerTypes.find((t) => t.key === 'file_review');
      const terminalUndertakingStatuses = undertakingType
        ? undertakingType.states.filter((s) => s.isTerminal).map((s) => s.key)
        : ['discharged', 'cancelled'];
      const terminalFileReviewStatuses = fileReviewType
        ? fileReviewType.states.filter((s) => s.isTerminal).map((s) => s.key)
        : undefined;
      const page = await regRepo.listHomeOpenUndertakingsWithCount(ctx, currentUserId, {
        scope: undertakingScope,
        targetPersonIds: ownPersonIds,
        terminalUndertakingStatuses,
        terminalFileReviewStatuses,
        hasRestrictedMatterAccess,
        limit: HOME_UNDERTAKINGS_LIMIT,
      });
      const undMatterIds = Array.from(
        new Set(page.items.map((r) => r.matterId).filter((id): id is string => Boolean(id))),
      );
      const linkedMatters =
        undMatterIds.length > 0
          ? await matterRepo.listMattersByIds<Matter>(ctx, undMatterIds, {
              viewerId: currentUserId,
              hasRestrictedMatterAccess,
              canViewCdd,
              activeStatusIds,
            })
          : [];
      openUndertakingsBundle = {
        items: page.items,
        totalCount: page.totalCount,
        canOpenRegister,
        linkedMatters,
      };
    }

    let mattersBundle: HomeMattersBoundedData | null = null;
    if (roleDataNeeds.needsMatters) {
      const { openingStatusIds, closedStatusIds, highRiskRatingIds, criticalRiskRatingIds } =
        resolveHomeMatterStatusAndRiskIds(values);
      const extraMatterIds = Array.from(
        new Set([
          ...loadedTasksForLinks.flatMap((t) =>
            (t.linkedRecords ?? [])
              .filter((r) => r.recordType === 'matter' && r.recordId)
              .map((r) => r.recordId),
          ),
          ...(signOffsBundle?.items ?? [])
            .map((s) => s.matterId)
            .filter((id): id is string => Boolean(id && id.trim().length > 0)),
        ]),
      );
      const extraMatterNumbers = Array.from(
        new Set(
          (signOffsBundle?.items ?? [])
            .map((s) => s.matterNumber)
            .filter(
              (n): n is string =>
                Boolean(n && n.trim().length > 0 && n.trim().toUpperCase() !== 'DRAFT'),
            ),
        ),
      );
      const rawMatters = await matterRepo.getHomeMattersBundle<Matter>(ctx, currentUserId, {
        hasRestrictedMatterAccess,
        canViewCdd,
        activeStatusIds,
        effectiveWorkPersonId: effectiveWorkPerson.id,
        relevantPersonIds,
        supportedFeeEarnerIds,
        openingStatusIds,
        closedStatusIds,
        highRiskRatingIds,
        criticalRiskRatingIds,
        criticalDateFields: getAllCriticalDateFields(),
        todayIso,
        tomorrowIso,
        next7DaysIso,
        next14DaysIso,
        wantSummary: roleDataNeeds.needsMatterSummary,
        wantMyActiveList: roleDataNeeds.needsMyActiveMatters,
        myActiveLimit: HOME_MATTER_LIST_LIMIT,
        wantOpeningsList: roleDataNeeds.needsMatterOpenings,
        openingsLimit: HOME_MATTER_LIST_LIMIT,
        wantConflictsList: roleDataNeeds.needsMatterConflicts,
        conflictsLimit: HOME_MATTER_LIST_LIMIT,
        wantHighRiskList: roleDataNeeds.needsMatterHighRisk,
        highRiskLimit: HOME_MATTER_LIST_LIMIT,
        wantToDoDates: roleDataNeeds.needsMatterToDoDates,
        toDoLimitPerBucket: HOME_TODO_LIMIT_PER_BUCKET,
        wantKeyDates14d: roleDataNeeds.needsMatterKeyDates14d,
        keyDates14dLimit: HOME_MATTER_LIST_LIMIT,
        wantUpcomingCompletions7d: roleDataNeeds.needsMatterUpcoming7d,
        upcomingCompletions7dLimit: HOME_MATTER_LIST_LIMIT,
        wantCompletions7dAllCount: roleDataNeeds.needsMatterCompletions7dAllCount,
        wantWorkload: roleDataNeeds.needsMatterWorkload,
        extraMatterIds,
        extraMatterNumbers,
      });

      const workloadOpenMattersByPersonId: Record<string, number> = {};
      for (const row of rawMatters.workloadRows) {
        workloadOpenMattersByPersonId[row.personId] = row.openCount;
      }

      mattersBundle = {
        summary: rawMatters.summary,
        toDoScope: rawMatters.summary.toDoScope,
        toDoCounts: {
          overdue: rawMatters.summary.toDoOverdueCount,
          today: rawMatters.summary.toDoTodayCount,
          tomorrow: rawMatters.summary.toDoTomorrowCount,
          total:
            rawMatters.summary.toDoOverdueCount +
            rawMatters.summary.toDoTodayCount +
            rawMatters.summary.toDoTomorrowCount,
        },
        toDoDateItems: rawMatters.toDoDateItems,
        myActiveMatters: {
          items: rawMatters.myActiveItems,
          totalCount: rawMatters.summary.myActiveCount,
        },
        matterOpenings: {
          items: rawMatters.openingsItems,
          totalCount: rawMatters.summary.openingsCount,
        },
        conflictChecks: {
          items: rawMatters.conflictsItems,
          totalCount: rawMatters.summary.conflictsPendingCount,
        },
        highRiskMatters: {
          items: rawMatters.highRiskItems,
          totalCount: rawMatters.summary.highRiskOpenCount,
        },
        keyDates14d: {
          items: rawMatters.keyDates14dItems,
          totalCount: rawMatters.summary.keyDates14dCount,
        },
        upcomingCompletions7d: {
          items: rawMatters.upcomingCompletions7dItems,
          totalCount: rawMatters.summary.upcomingCompletions7dCount,
        },
        workloadOpenMattersByPersonId,
        linkedMatterRefs: rawMatters.linkedMatterRefs,
      };
    }

    return {
      ...clocks,
      tasks: tasksBundle,
      enquiries: enquiriesBundle,
      taskLinkedEnquiries,
      signOffs: signOffsBundle,
      pendingHro: pendingHroBundle,
      openUndertakings: openUndertakingsBundle,
      matters: mattersBundle,
      matterPostFinance: null,
    };
  });
}

export interface LoadHomePostFinanceMatterLookupInput {
  readonly ctx: TenantContext;
  readonly currentUserId: string;
  readonly currentUser: Pick<Person, 'id' | 'supportsIds'>;
  readonly effectiveWorkPerson: Pick<Person, 'id' | 'supportsIds'>;
  readonly hasRestrictedMatterAccess: boolean;
  readonly canViewCdd: boolean;
  readonly activeStatusIds: readonly string[];
  readonly values: readonly ChoiceValue[];
  readonly roleDataNeeds: HomeRoleDataNeeds;
  readonly allMatterFins: ReadonlyArray<{
    readonly matter_code: string;
    readonly max_invoice_days_past_due?: number | null;
    readonly outstanding_debt: number;
    readonly estimate_used_pct?: number | null;
  }>;
  readonly pmsAllDisbursements: ReadonlyArray<{ readonly matter_code: string }>;
  readonly pmsAgedDebt: ReadonlyArray<{ readonly matter_code: string }>;
  readonly pmsLinks: ReadonlyArray<{
    readonly entityType: string;
    readonly pmsCode: string;
    readonly onesquaredId: string;
  }>;
  readonly oneSquaredBudgetByMatterId?: Readonly<
    Record<string, { readonly budgetUsedPct: number | null }>
  >;
  readonly registerTypes?: readonly RegisterTypeDefinition[];
  readonly registerRecords: ReadonlyArray<
    Pick<RegisterRecord, 'matterId' | 'registerTypeKey' | 'status'>
  >;
}

/**
 * Second sequential read for Home (`S2-04b-2`, Corrections 10 & 11).
 * NEVER nested inside another read transaction; skipped completely (0 DB queries) when
 * no panel on the active Home role needs finance matches, partner attention CDD rows,
 * or register-linked matters.
 */
export async function loadHomePostFinanceMatterLookup(
  input: LoadHomePostFinanceMatterLookupInput,
): Promise<HomeMatterPostFinanceData | null> {
  const { roleDataNeeds, ctx, currentUserId, hasRestrictedMatterAccess, canViewCdd } = input;
  const wantFin = roleDataNeeds.needsFinanceMatterLookup;
  const wantAttn = roleDataNeeds.needsPartnerAttention && canViewCdd;
  const wantReg = roleDataNeeds.needsRegisterLinkedMatters;
  if (!wantFin && !wantAttn && !wantReg) {
    return null;
  }

  const matterRepo = getMatterRepository();
  const { closedStatusIds, highRiskRatingIds } = resolveHomeMatterStatusAndRiskIds(input.values);
  const supportedFeeEarnerIds =
    input.effectiveWorkPerson.supportsIds && input.effectiveWorkPerson.supportsIds.length > 0
      ? input.effectiveWorkPerson.supportsIds
      : input.currentUser.supportsIds && input.currentUser.supportsIds.length > 0
        ? input.currentUser.supportsIds
        : [];

  return matterRepo.withTenantReadTransaction(ctx, async () => {
    let financeMatches: HomeMatterFinanceMatchRow[] = [];
    if (wantFin) {
      const candidateNumbers = new Set<string>();
      for (const mf of input.allMatterFins) {
        if (mf.matter_code) candidateNumbers.add(mf.matter_code);
      }
      for (const d of input.pmsAllDisbursements) {
        if (d.matter_code) candidateNumbers.add(d.matter_code);
      }
      for (const inv of input.pmsAgedDebt) {
        if (inv.matter_code) candidateNumbers.add(inv.matter_code);
      }
      const candidateIds: string[] = [];
      for (const link of input.pmsLinks) {
        if (link.entityType !== 'matter' || !candidateNumbers.has(link.pmsCode)) continue;
        if (link.onesquaredId) candidateIds.push(link.onesquaredId);
      }
      financeMatches = await matterRepo.listHomeMatterFinanceMatches(ctx, currentUserId, {
        hasRestrictedMatterAccess,
        effectiveWorkPersonId: input.effectiveWorkPerson.id,
        supportedFeeEarnerIds,
        candidateMatterIds: candidateIds,
        candidateMatterNumbers: Array.from(candidateNumbers),
        closedStatusIds,
      });
    }

    let partnerAttentionCdd: HomeBoundedList<Matter> = { items: [], totalCount: 0 };
    if (wantAttn) {
      const excludeMatterNumbers: string[] = [];
      const linkIdByCode = new Map<string, string>();
      for (const link of input.pmsLinks) {
        if (link.entityType === 'matter' && link.onesquaredId) {
          linkIdByCode.set(link.pmsCode, link.onesquaredId);
        }
      }
      for (const mf of input.allMatterFins) {
        const overdueDays = mf.max_invoice_days_past_due ?? 0;
        const linkedId = linkIdByCode.get(mf.matter_code);
        const osPct =
          linkedId && input.oneSquaredBudgetByMatterId
            ? input.oneSquaredBudgetByMatterId[linkedId]?.budgetUsedPct
            : undefined;
        // R1225 / R1064: Linked matters use server-computed 1Squared %; unlinked use PMS %.
        const effectivePct = linkedId && osPct !== undefined ? osPct : mf.estimate_used_pct;
        const estPct = effectivePct ? Math.round(effectivePct * 100) : 0;
        if ((overdueDays > 60 && mf.outstanding_debt > 0) || estPct >= 85) {
          excludeMatterNumbers.push(mf.matter_code);
        }
      }
      // R1064: Also resolve flagged PMS codes to OneSquared matter IDs via
      // visibility-filtered `input.pmsLinks` so mismatched `pms_code !== matter_number`
      // matters are excluded before `COUNT(*) OVER()` and `LIMIT 6`.
      const excludeNumberSet = new Set(excludeMatterNumbers);
      const excludeMatterIds: string[] = [];
      for (const link of input.pmsLinks) {
        if (link.entityType !== 'matter' || !excludeNumberSet.has(link.pmsCode)) continue;
        if (link.onesquaredId) excludeMatterIds.push(link.onesquaredId);
      }
      partnerAttentionCdd = await matterRepo.listHomePartnerAttentionCddMatters<Matter>(
        ctx,
        currentUserId,
        {
          hasRestrictedMatterAccess,
          canViewCdd,
          activeStatusIds: input.activeStatusIds,
          effectiveWorkPersonId: input.effectiveWorkPerson.id,
          highRiskRatingIds,
          closedStatusIds,
          excludeMatterNumbers,
          excludeMatterIds,
          limit: HOME_PARTNER_ATTENTION_LIMIT,
        },
      );
    }

    let registerLinkedMatters: Matter[] = [];
    if (wantReg) {
      const typeByKey = new Map((input.registerTypes ?? []).map((t) => [t.key, t]));
      const terminalFallback = new Set([
        'closed',
        'discharged',
        'completed',
        'resolved',
        'withdrawn',
        'rejected',
        'approved',
      ]);
      const regMatterIds = Array.from(
        new Set(
          input.registerRecords
            .filter((r) => {
              if (!r.matterId) return false;
              const typeKey = r.registerTypeKey;
              const status = (r.status ?? '').toLowerCase();
              if (typeKey === 'high_risk_opening') {
                return status === 'pending_partner' || status === 'pending_compliance';
              }
              if (
                typeKey === 'undertaking' ||
                typeKey === 'file_review' ||
                typeKey === 'complaint' ||
                typeKey === 'breach' ||
                typeKey === 'sra_breach'
              ) {
                const stateDef = typeByKey
                  .get(typeKey)
                  ?.states.find((s) => s.key === r.status);
                if (stateDef) return stateDef.isTerminal !== true;
                return !terminalFallback.has(status);
              }
              return false;
            })
            .map((r) => r.matterId)
            .filter((id): id is string => Boolean(id)),
        ),
      );
      if (regMatterIds.length > 0) {
        registerLinkedMatters = await matterRepo.listMattersByIds<Matter>(ctx, regMatterIds, {
          viewerId: currentUserId,
          hasRestrictedMatterAccess,
          canViewCdd,
          activeStatusIds: input.activeStatusIds,
        });
      }
    }

    return {
      financeMatches,
      partnerAttentionCdd,
      registerLinkedMatters,
    };
  });
}
