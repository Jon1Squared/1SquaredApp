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
  type HomeComplianceTasksByTeamRow,
  type HomeEnquiryMetricsResult,
  type HomeTaskSummaryCounts,
  type HomeTaskWorkloadByPersonRow,
} from '@platform/core';
import type { HomeRoleDataNeeds } from '@/domain/homeConfig';
import { addDays, toIsoDate } from '@/domain/dates';
import { formatLondonDateIso } from '@/domain/enquiries';
import { resolveLabel } from '@/domain/lists';
import { valueBySystemKey } from '@/domain/lists';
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

export interface HomeBoundedData {
  readonly nowIso: string;
  readonly todayIso: string;
  readonly tomorrowIso: string;
  readonly next7DaysIso: string;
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

function computeHomeClocks(rawNowIso?: string): {
  nowIso: string;
  todayIso: string;
  tomorrowIso: string;
  next7DaysIso: string;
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
  const { nowIso, todayIso, tomorrowIso, next7DaysIso, currentMonthKey } = clocks;

  const canReadRegisters =
    currentUserPermissions.includes('register:view') ||
    currentUserPermissions.includes('undertaking:manage');
  const needsHroNow =
    roleDataNeeds.needsHighRiskOpenings &&
    canReadRegisters &&
    roleDataNeeds.activePanelIds.includes('sign_offs_and_approvals');

  const needsAnything =
    roleDataNeeds.needsTasks ||
    roleDataNeeds.needsEnquiries ||
    roleDataNeeds.needsSignOffs ||
    needsHroNow;

  if (!needsAnything) {
    return {
      ...clocks,
      tasks: null,
      enquiries: null,
      taskLinkedEnquiries: [],
      signOffs: null,
      pendingHro: null,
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
      const summary = await taskRepo.getHomeTaskSummary(ctx, currentUserId, {
        hasRestrictedMatterAccess,
        todayIso,
        tomorrowIso,
        ownPersonIds,
        effectiveWorkPersonId: effectiveWorkPerson.id,
        supportedFeeEarnerIds,
        myTeamIds,
      });

      const candidateScope: 'own' | 'team' | 'all' =
        summary.ownOpenCount > 0 ? 'own' : myTeamIds.length > 0 ? 'team' : 'all';
      const toDoScope: 'own' | 'team' | 'all' | 'legal_secretary' =
        activeRoleKey === 'legal_secretary' ? 'legal_secretary' : candidateScope;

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

      const toDoItems = activePanels.has('to_do') && toDoCounts.total > 0
        ? await taskRepo.listHomeToDoTasksByBucket<Task>(ctx, currentUserId, {
            hasRestrictedMatterAccess,
            todayIso,
            tomorrowIso,
            scope: toDoScope,
            ownPersonIds,
            supportedFeeEarnerIds,
            myTeamIds,
            limitPerBucket: HOME_TODO_LIMIT_PER_BUCKET,
          })
        : [];

      const myTasksTodayItems =
        activePanels.has('my_tasks_today') && summary.ownOpenCount > 0
          ? await taskRepo.listHomeScopedTasks<Task>(ctx, currentUserId, {
              hasRestrictedMatterAccess,
              mode: 'my_open',
              ownPersonIds,
              effectiveWorkPersonId: effectiveWorkPerson.id,
              supportedFeeEarnerIds,
              myTeamIds,
              limit: HOME_COMPACT_QUEUE_LIMIT,
            })
          : [];

      const lsQueueItems =
        activePanels.has('team_tasks_for_supported_fee_earners') &&
        summary.lsQueueTotalCount > 0
          ? await taskRepo.listHomeScopedTasks<Task>(ctx, currentUserId, {
              hasRestrictedMatterAccess,
              mode: 'ls_queue',
              ownPersonIds,
              effectiveWorkPersonId: effectiveWorkPerson.id,
              supportedFeeEarnerIds,
              myTeamIds,
              limit: HOME_COMPACT_QUEUE_LIMIT,
            })
          : [];

      const waitingItems =
        activePanels.has('waiting_on_client') && summary.waitingOnClientCount > 0
          ? await taskRepo.listHomeScopedTasks<Task>(ctx, currentUserId, {
              hasRestrictedMatterAccess,
              mode: 'waiting',
              ownPersonIds,
              effectiveWorkPersonId: effectiveWorkPerson.id,
              supportedFeeEarnerIds,
              myTeamIds,
              limit: HOME_LIST_QUEUE_LIMIT,
            })
          : [];

      const unassignedItems =
        activePanels.has('team_enquiries_and_unassigned_tasks') &&
        summary.unassignedTeamTasksCount > 0
          ? await taskRepo.listHomeScopedTasks<Task>(ctx, currentUserId, {
              hasRestrictedMatterAccess,
              mode: 'unassigned_team',
              ownPersonIds,
              effectiveWorkPersonId: effectiveWorkPerson.id,
              supportedFeeEarnerIds,
              myTeamIds,
              limit: HOME_LIST_QUEUE_LIMIT,
            })
          : [];

      const workloadRows: HomeTaskWorkloadByPersonRow[] = roleDataNeeds.needsTaskWorkload
        ? await taskRepo.listHomeTaskWorkloadByPerson(ctx, currentUserId, {
            hasRestrictedMatterAccess,
            todayIso,
          })
        : [];
      const workloadByPersonId: Record<string, { openCount: number; overdueCount: number }> = {};
      for (const row of workloadRows) {
        workloadByPersonId[row.personId] = {
          openCount: row.openCount,
          overdueCount: row.overdueCount,
        };
      }

      const complianceRows: HomeComplianceTasksByTeamRow[] = roleDataNeeds.needsComplianceTasks
        ? await taskRepo.listHomeComplianceTasksByTeam(ctx, currentUserId, {
            hasRestrictedMatterAccess,
            todayIso,
            next7DaysIso,
            complianceTaskTypeIds: resolveComplianceTaskTypeIds(values),
          })
        : [];
      const complianceByTeamId: Record<string, { overdueCount: number; dueThisWeekCount: number }> = {};
      for (const row of complianceRows) {
        complianceByTeamId[row.teamId] = {
          overdueCount: row.overdueCount,
          dueThisWeekCount: row.dueThisWeekCount,
        };
      }

      loadedTasksForLinks.push(
        ...toDoItems,
        ...myTasksTodayItems,
        ...lsQueueItems,
        ...waitingItems,
        ...unassignedItems,
      );

      tasksBundle = {
        summary,
        toDoScope,
        toDoItems,
        toDoCounts,
        myTasksToday: {
          items: myTasksTodayItems,
          totalCount: summary.ownOpenCount,
          overdueCount: summary.ownOverdueCount,
        },
        lsQueueTasks: {
          items: lsQueueItems,
          totalCount: summary.lsQueueTotalCount,
          overdueCount: summary.lsQueueOverdueCount,
        },
        waitingOnClient: {
          items: waitingItems,
          totalCount: summary.waitingOnClientCount,
        },
        unassignedTeamTasks: {
          items: unassignedItems,
          totalCount: summary.unassignedTeamTasksCount,
        },
        workloadByPersonId,
        complianceByTeamId,
      };
    }

    let enquiriesBundle: HomeEnquiriesBoundedData | null = null;
    const loadedEnquiryIds = new Set<string>();

    if (roleDataNeeds.needsEnquiries) {
      const metrics = await intakeRepo.getHomeEnquiryMetrics(ctx, currentUserId, {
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
        includeGlobalMetrics: roleDataNeeds.needsEnquiryGlobalMetrics,
        includeSlaMetrics: roleDataNeeds.needsEnquirySlaMetrics,
        includePartnerMetrics: roleDataNeeds.needsEnquiryPartnerMetrics,
        includeToDoKeyDates: roleDataNeeds.needsEnquiryToDoKeyDates,
      });

      const toDoScope: 'personal' | 'all' =
        metrics.personalKeyDateTotalCount > 0 ? 'personal' : 'all';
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

      const toDoItems =
        activePanels.has('to_do') && toDoCounts.total > 0
          ? await intakeRepo.listHomeToDoEnquiriesByBucket<Enquiry>(ctx, currentUserId, {
              hasRestrictedMatterAccess,
              todayIso,
              tomorrowIso,
              scope: toDoScope,
              relevantPersonIds,
              myTeamIds,
              limitPerBucket: HOME_TODO_LIMIT_PER_BUCKET,
            })
          : [];

      const myOpenItems =
        activePanels.has('my_enquiries_awaiting_contact') && metrics.myOpenCount > 0
          ? await intakeRepo.listHomeScopedEnquiries<Enquiry>(ctx, currentUserId, {
              hasRestrictedMatterAccess,
              mode: 'my_open',
              ownPersonIds,
              myTeamIds,
              limit: HOME_LIST_QUEUE_LIMIT,
            })
          : [];

      const teamUnassignedItems =
        activePanels.has('team_enquiries_and_unassigned_tasks') &&
        metrics.teamUnassignedOpenCount > 0
          ? await intakeRepo.listHomeScopedEnquiries<Enquiry>(ctx, currentUserId, {
              hasRestrictedMatterAccess,
              mode: 'team_unassigned',
              ownPersonIds,
              myTeamIds,
              limit: HOME_LIST_QUEUE_LIMIT,
            })
          : [];

      const callbackSlaItems =
        activePanels.has('callback_sla_queue') && metrics.openCount > 0
          ? await intakeRepo.listHomeScopedEnquiries<Enquiry>(ctx, currentUserId, {
              hasRestrictedMatterAccess,
              mode: 'callback_sla',
              ownPersonIds,
              myTeamIds,
              limit: HOME_COMPACT_QUEUE_LIMIT,
            })
          : [];

      const unassignedItems =
        activePanels.has('unassigned_enquiries') && metrics.unassignedOpenCount > 0
          ? await intakeRepo.listHomeScopedEnquiries<Enquiry>(ctx, currentUserId, {
              hasRestrictedMatterAccess,
              mode: 'unassigned',
              ownPersonIds,
              myTeamIds,
              limit: HOME_LIST_QUEUE_LIMIT,
            })
          : [];

      const awaitingFeItems =
        activePanels.has('awaiting_fee_earner_response') && metrics.awaitingFeCount > 0
          ? await intakeRepo.listHomeScopedEnquiries<Enquiry>(ctx, currentUserId, {
              hasRestrictedMatterAccess,
              mode: 'awaiting_fe',
              ownPersonIds,
              myTeamIds,
              limit: HOME_LIST_QUEUE_LIMIT,
            })
          : [];

      const referralRows = roleDataNeeds.needsReferralSources
        ? await intakeRepo.listHomeReferralSourcesForMonth(ctx, currentUserId, {
            hasRestrictedMatterAccess,
            timeZone: HOME_DEFAULT_TIME_ZONE,
            currentMonthKey,
          })
        : [];

      for (const e of [
        ...toDoItems,
        ...myOpenItems,
        ...teamUnassignedItems,
        ...callbackSlaItems,
        ...unassignedItems,
        ...awaitingFeItems,
      ]) {
        loadedEnquiryIds.add(e.id);
      }

      enquiriesBundle = {
        metrics,
        hasPartnerScope,
        toDoScope,
        toDoItems,
        toDoCounts,
        myOpenEnquiries: {
          items: myOpenItems,
          totalCount: metrics.myOpenCount,
        },
        teamUnassignedEnquiries: {
          items: teamUnassignedItems,
          totalCount: metrics.teamUnassignedOpenCount,
        },
        callbackSlaQueue: {
          items: callbackSlaItems,
          totalCount: metrics.openCount,
        },
        unassignedEnquiries: {
          items: unassignedItems,
          totalCount: metrics.unassignedOpenCount,
        },
        awaitingFeEnquiries: {
          items: awaitingFeItems,
          totalCount: metrics.awaitingFeCount,
        },
        referralSourcesThisMonth: mergeReferralSourcesByLabel(
          referralRows,
          values as ChoiceValue[],
        ),
      };
    }

    // Correction 12: Load enquiries linked to the bounded tasks shown (with barriers applied)
    // so task rows keep showing enquiry references when visible.
    const missingTaskEnqIds = Array.from(
      new Set(
        loadedTasksForLinks.flatMap((t) =>
          (t.linkedRecords ?? [])
            .filter((r) => r.recordType === 'enquiry' && r.recordId && !loadedEnquiryIds.has(r.recordId))
            .map((r) => r.recordId),
        ),
      ),
    );
    const taskLinkedEnquiries =
      missingTaskEnqIds.length > 0
        ? await intakeRepo.listEnquiriesByIds<Enquiry>(ctx, missingTaskEnqIds, {
            viewerId: currentUserId,
            hasRestrictedMatterAccess,
          })
        : [];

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

    return {
      ...clocks,
      tasks: tasksBundle,
      enquiries: enquiriesBundle,
      taskLinkedEnquiries,
      signOffs: signOffsBundle,
      pendingHro: pendingHroBundle,
    };
  });
}
