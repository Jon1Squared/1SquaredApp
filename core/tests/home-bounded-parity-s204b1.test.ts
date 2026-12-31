import { AsyncLocalStorage } from 'node:async_hooks';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  TenantCatalogueRepository,
  TenantHrAndRbacRepository,
  TenantInformationBarrierRepository,
  TenantIntakeQuoteRepository,
  TenantMatterRepository,
  TenantPartyRepository,
  TenantPmsRepository,
  TenantRegisterRepository,
  TenantScopedRepository,
  TenantTaskWorkflowRepository,
  getNestedConnectionAcquisitions,
  type TenantContext,
} from '@platform/core';
import type { PermissionKey } from '@platform/core-api';
import { addDays, toIsoDate } from '@/domain/dates';
import {
  computeEnquiryDashboardMetrics,
  filterEnquiriesForPracticeAreasAndTeams,
  isEnquiryOpen,
} from '@/domain/enquiries';
import { loadHomeBoundedBundle } from '@/server/homeQueryServices';
import {
  createDefaultRoleConfigs,
  resolveHomeRoleDataNeeds,
} from '@/domain/homeConfig';
import { selectHomeCandidateTasks } from '@/domain/homeTasks';
import { resolveLabel, valueBySystemKey } from '@/domain/lists';
import { isComplianceOrOnboardingTask, isTaskOpen } from '@/domain/tasks';
import type {
  ChoiceValue,
  Enquiry,
  Matter,
  Organisation,
  Person,
  RoleHomeConfig,
  SignOffItem,
  Task,
  Team,
} from '@/domain/types';
import {
  loadEnquiriesListPageData,
  loadHomePageData,
  loadTasksListPageData,
} from '@/server/pageLoaders';
import {
  resetAllDemoData,
  saveHomePagesConfig,
  saveTaskRecord,
} from '@/server/services';
import { runAsTestActor, testTenantCtx } from '@/server/testSupport/auditTestSupport';
import {
  testDataResetContext,
  testSecondTenantContext,
} from '@/test/testTenantContexts';

const FIXED_NOW_ISO = '2026-12-31T12:00:00.000Z';
const FIXED_TODAY_ISO = '2026-12-31';

async function runAs<T>(
  actorId: string,
  roles: string[],
  mfaVerified: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  return runAsTestActor(actorId, fn, { roles, mfaVerified });
}

const cmpC = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function enquiryDisplayNameLegacy(e: Enquiry): string {
  if (e.anonymisedAt) return 'Anonymised enquirer';
  const full = `${(e.firstName ?? '').trim()} ${(e.lastName ?? '').trim()}`.trim();
  return full || 'Unknown caller';
}

function assertBoundedListParity(
  actualIds: readonly string[],
  expectedOrderedIds: readonly string[],
  limit: number,
  label: string,
) {
  if (expectedOrderedIds.length <= limit) {
    expect([...actualIds].sort(), `${label} (exact set)`).toEqual([...expectedOrderedIds].sort());
  } else {
    expect(actualIds, `${label} (first ${limit} in agreed order)`).toEqual(
      expectedOrderedIds.slice(0, limit),
    );
  }
}

interface LegacyComparison {
  ownOpenCount: number;
  ownOverdueCount: number;
  ownDueTodayCount: number;
  teamOpenCount: number;
  teamOverdueCount: number;
  teamDueTodayCount: number;
  allOpenCount: number;
  allOverdueCount: number;
  allDueTodayCount: number;
  lsQueueTotalCount: number;
  lsQueueOverdueCount: number;
  waitingOnClientCount: number;
  unassignedTeamTasksCount: number;
  toDoTaskScope: 'own' | 'team' | 'all' | 'legal_secretary';
  toDoTaskOverdueCount: number;
  toDoTaskTodayCount: number;
  toDoTaskTomorrowCount: number;
  toDoTaskExpectedIds: string[];
  myOpenTaskIdsOrdered: string[];
  lsQueueTaskIdsOrdered: string[];
  waitingTaskIdsOrdered: string[];
  unassignedTeamTaskIdsOrdered: string[];
  workloadByPersonId: Record<string, { openCount: number; overdueCount: number }>;
  complianceByTeamId: Record<string, { overdueCount: number; dueThisWeekCount: number }>;
  enquiryTotalCount: number;
  enquiryTotalConvertedCount: number;
  enquiryOpenCount: number;
  enquiryUnassignedOpenCount: number;
  enquiryAwaitingFeCount: number;
  enquiryNoResponseCount: number;
  enquiryMyOpenCount: number;
  enquiryTeamUnassignedOpenCount: number;
  enquiryMonthReceivedCount: number;
  enquiryMonthConvertedCount: number;
  enquiryMonthOpenCount: number;
  enquiryMonthInContactCount: number;
  enquiryMonthUnassignedCount: number;
  enquiryMonthDeclinedCount: number;
  enquiryMonthReferredCount: number;
  enquiryMonthNoResponseCount: number;
  enquiryCallbacksDueTodayCount: number;
  enquiryOverdueCallbacksCount: number;
  enquiryOverdueSlaCount: number;
  enquirySlaEvaluatedCount: number;
  enquirySlaMetCount: number;
  enquiryPartnerMonthReceivedCount: number;
  enquiryPartnerMonthConvertedCount: number;
  enquiryPartnerMonthOpenCount: number;
  enquiryPartnerMonthInContactCount: number;
  enquiryPartnerMonthUnassignedCount: number;
  enquiryToDoScope: 'personal' | 'all';
  enquiryToDoOverdueCount: number;
  enquiryToDoTodayCount: number;
  enquiryToDoTomorrowCount: number;
  enquiryToDoExpectedIds: string[];
  enquiryMyOpenIdsOrdered: string[];
  enquiryTeamUnassignedIdsOrdered: string[];
  enquiryCallbackSlaIdsOrdered: string[];
  enquiryUnassignedIdsOrdered: string[];
  enquiryAwaitingFeIdsOrdered: string[];
  referralSources: Array<{ label: string; count: number; converted: number }>;
  pendingSignOffCount: number;
  pendingSignOffIdsOrdered: string[];
}

/**
 * Test-only legacy implementation matching pre-S2-04b-1 (`f84d661`) full-list Home calculations.
 */
function computeLegacyHome(params: {
  tasks: Task[];
  enquiries: Enquiry[];
  signOffs: SignOffItem[];
  currentUser: Person;
  effectiveWorkPerson: Person;
  activeRoleKey: string;
  teams: Team[];
  values: ChoiceValue[];
  nowIso: string;
  todayIso: string;
}): LegacyComparison {
  const {
    tasks,
    enquiries,
    signOffs,
    currentUser,
    effectiveWorkPerson,
    activeRoleKey,
    teams,
    values,
    nowIso,
    todayIso,
  } = params;
  const tomorrowIso = toIsoDate(addDays(new Date(`${todayIso}T12:00:00Z`), 1));
  const next7Iso = toIsoDate(addDays(new Date(`${todayIso}T12:00:00Z`), 7));
  const supportedIds =
    effectiveWorkPerson.supportsIds && effectiveWorkPerson.supportsIds.length > 0
      ? effectiveWorkPerson.supportsIds
      : currentUser.supportsIds && currentUser.supportsIds.length > 0
        ? currentUser.supportsIds
        : [];
  const supportedSet = new Set(supportedIds);
  const myTeams = teams.filter(
    (t) =>
      t.active &&
      (t.memberIds.includes(effectiveWorkPerson.id) ||
        t.leadIds.includes(effectiveWorkPerson.id) ||
        t.memberIds.includes(currentUser.id) ||
        t.leadIds.includes(currentUser.id)),
  );
  const myTeamIds = new Set(myTeams.map((t) => t.id));
  const myPracticeAreaIds = new Set(myTeams.flatMap((t) => t.practiceAreaIds).filter(Boolean));
  const isOwn = (pid: string | null | undefined) =>
    pid === effectiveWorkPerson.id || pid === currentUser.id;
  const date10 = (s: string) => (s || '').slice(0, 10);

  const openTasks = tasks.filter(isTaskOpen);
  const myOpenTasks = openTasks.filter((t) => isOwn(t.assignedPersonId));
  const lsQueueTasks = openTasks.filter(
    (t) =>
      t.assignedPersonId === effectiveWorkPerson.id ||
      (t.assignedPersonId !== null && supportedSet.has(t.assignedPersonId)) ||
      (t.assignedTeamId !== null && myTeamIds.has(t.assignedTeamId)),
  );
  const waitingTasks = tasks.filter((t) => t.status === 'Waiting' && isOwn(t.assignedPersonId));
  const unassignedTeamTasks = openTasks.filter(
    (t) =>
      !t.assignedPersonId &&
      (myTeamIds.size === 0 || (t.assignedTeamId !== null && myTeamIds.has(t.assignedTeamId))),
  );

  const candidateTasks = selectHomeCandidateTasks({
    tasks,
    currentUserId: currentUser.id,
    effectiveWorkPersonId: effectiveWorkPerson.id,
    myTeamIds,
  });
  const toDoTaskScope: LegacyComparison['toDoTaskScope'] =
    activeRoleKey === 'legal_secretary'
      ? 'legal_secretary'
      : myOpenTasks.length > 0
        ? 'own'
        : myTeamIds.size > 0
          ? 'team'
          : 'all';
  const toDoTaskPool =
    activeRoleKey === 'legal_secretary'
      ? openTasks.filter(
          (t) =>
            isOwn(t.assignedPersonId) ||
            (t.assignedPersonId !== null && supportedSet.has(t.assignedPersonId)) ||
            (t.assignedTeamId !== null && myTeamIds.has(t.assignedTeamId)),
        )
      : candidateTasks;

  const isHighOrUrgentTask = (t: Task) => {
    const p = (t.priorityId ?? '').toLowerCase();
    return p.includes('high') || p.includes('urgent');
  };
  const sortTasksDue = (arr: Task[]) =>
    [...arr].sort((a, b) => cmpC(a.dueAt || '', b.dueAt || '') || cmpC(a.id, b.id));
  const sortEnqsDue = (arr: Enquiry[]) =>
    [...arr].sort(
      (a, b) =>
        cmpC(a.firstContactDueAt ?? a.receivedAt ?? '', b.firstContactDueAt ?? b.receivedAt ?? '') ||
        cmpC(a.id, b.id),
    );
  const sortToDoTasks = (arr: Task[]) =>
    [...arr].sort(
      (a, b) =>
        cmpC(date10(a.dueAt), date10(b.dueAt)) ||
        Number(isHighOrUrgentTask(b)) - Number(isHighOrUrgentTask(a)) ||
        cmpC(a.title || '', b.title || '') ||
        cmpC(a.id, b.id),
    );
  const sortToDoEnqs = (arr: Enquiry[]) =>
    [...arr].sort((a, b) => {
      const ak = date10(a.keyDate || '');
      const bk = date10(b.keyDate || '');
      const au = (a.urgencyId ?? '').toLowerCase();
      const bu = (b.urgencyId ?? '').toLowerCase();
      const aHigh = ak <= todayIso || au.includes('emergency') || au.includes('urgent');
      const bHigh = bk <= todayIso || bu.includes('emergency') || bu.includes('urgent');
      const aTitle = `${a.keyDateLabel || 'Key date'} — ${enquiryDisplayNameLegacy(a)}`;
      const bTitle = `${b.keyDateLabel || 'Key date'} — ${enquiryDisplayNameLegacy(b)}`;
      return cmpC(ak, bk) || Number(bHigh) - Number(aHigh) || cmpC(aTitle, bTitle) || cmpC(a.id, b.id);
    });

  const toDoTaskOverdue = toDoTaskPool.filter((t) => date10(t.dueAt) < todayIso);
  const toDoTaskToday = toDoTaskPool.filter((t) => date10(t.dueAt) === todayIso);
  const toDoTaskTomorrow = toDoTaskPool.filter((t) => date10(t.dueAt) === tomorrowIso);
  const toDoTaskExpectedIds = [
    ...sortToDoTasks(toDoTaskOverdue).slice(0, 50),
    ...sortToDoTasks(toDoTaskToday).slice(0, 50),
    ...sortToDoTasks(toDoTaskTomorrow).slice(0, 50),
  ]
    .map((t) => t.id)
    .sort();

  const teamOpenTasks = openTasks.filter(
    (t) => myTeamIds.size === 0 || (t.assignedTeamId !== null && myTeamIds.has(t.assignedTeamId)),
  );

  const workloadByPersonId: Record<string, { openCount: number; overdueCount: number }> = {};
  for (const t of openTasks) {
    if (!t.assignedPersonId) continue;
    const entry = workloadByPersonId[t.assignedPersonId] ?? { openCount: 0, overdueCount: 0 };
    entry.openCount += 1;
    if ((t.dueAt || '') < todayIso) entry.overdueCount += 1;
    workloadByPersonId[t.assignedPersonId] = entry;
  }

  const complianceByTeamId: Record<string, { overdueCount: number; dueThisWeekCount: number }> = {};
  for (const t of openTasks) {
    if (!t.assignedTeamId || !isComplianceOrOnboardingTask(t, values)) continue;
    const entry = complianceByTeamId[t.assignedTeamId] ?? { overdueCount: 0, dueThisWeekCount: 0 };
    if ((t.dueAt || '') < todayIso) entry.overdueCount += 1;
    else if ((t.dueAt || '') <= next7Iso) entry.dueThisWeekCount += 1;
    complianceByTeamId[t.assignedTeamId] = entry;
  }

  const openEnqs = enquiries.filter(isEnquiryOpen);
  const enqMetrics = computeEnquiryDashboardMetrics(enquiries, nowIso, { todayIso });
  const partnerMonthEnqs = filterEnquiriesForPracticeAreasAndTeams(
    enqMetrics.monthEnquiries,
    myPracticeAreaIds,
    myTeamIds,
  ).enquiries;
  const myOpenEnqs = openEnqs.filter((e) => isOwn(e.assignedToId));
  const teamUnassignedEnqs = openEnqs.filter(
    (e) =>
      !e.assignedToId &&
      (myTeamIds.size === 0 || (e.assignedTeamId !== null && myTeamIds.has(e.assignedTeamId))),
  );
  const unassignedEnqs = openEnqs.filter((e) => !e.assignedToId);
  const awaitingFeEnqs = openEnqs.filter((e) => e.assignedToId && e.status === 'Assigned');
  const noResponseCount = enquiries.filter((e) => e.contactLog.length >= 3).length;

  const personalKdEnqs = openEnqs.filter(
    (e) =>
      Boolean(e.keyDate) &&
      (isOwn(e.assignedToId) ||
        (activeRoleKey === 'legal_secretary' &&
          e.assignedToId !== null &&
          supportedSet.has(e.assignedToId)) ||
        (e.assignedTeamId !== null && myTeamIds.has(e.assignedTeamId))),
  );
  const enquiryToDoScope: 'personal' | 'all' = personalKdEnqs.length > 0 ? 'personal' : 'all';
  const enqKdPool = enquiryToDoScope === 'personal' ? personalKdEnqs : openEnqs.filter((e) => Boolean(e.keyDate));
  const enqKdOverdue = enqKdPool.filter((e) => date10(e.keyDate!) < todayIso);
  const enqKdToday = enqKdPool.filter((e) => date10(e.keyDate!) === todayIso);
  const enqKdTomorrow = enqKdPool.filter((e) => date10(e.keyDate!) === tomorrowIso);
  const enquiryToDoExpectedIds = [
    ...sortToDoEnqs(enqKdOverdue).slice(0, 50),
    ...sortToDoEnqs(enqKdToday).slice(0, 50),
    ...sortToDoEnqs(enqKdTomorrow).slice(0, 50),
  ]
    .map((e) => e.id)
    .sort();

  const byLabel = new Map<string, { label: string; count: number; converted: number }>();
  for (const e of enqMetrics.monthEnquiries) {
    const label = resolveLabel(values, e.channelId) || 'Unspecified';
    const cur = byLabel.get(label) ?? { label, count: 0, converted: 0 };
    cur.count += 1;
    if (e.status === 'Converted') cur.converted += 1;
    byLabel.set(label, cur);
  }
  const referralSources = Array.from(byLabel.values()).sort((a, b) => b.count - a.count);

  const pendingSignOffs = signOffs
    .filter((s) => s.status === 'Pending')
    .sort((a, b) => cmpC(a.requestedAt || '', b.requestedAt || '') || cmpC(a.id, b.id));

  return {
    ownOpenCount: myOpenTasks.length,
    ownOverdueCount: myOpenTasks.filter((t) => date10(t.dueAt) < todayIso).length,
    ownDueTodayCount: myOpenTasks.filter((t) => date10(t.dueAt) === todayIso).length,
    teamOpenCount: teamOpenTasks.length,
    teamOverdueCount: teamOpenTasks.filter((t) => date10(t.dueAt) < todayIso).length,
    teamDueTodayCount: teamOpenTasks.filter((t) => date10(t.dueAt) === todayIso).length,
    allOpenCount: openTasks.length,
    allOverdueCount: openTasks.filter((t) => date10(t.dueAt) < todayIso).length,
    allDueTodayCount: openTasks.filter((t) => date10(t.dueAt) === todayIso).length,
    lsQueueTotalCount: lsQueueTasks.length,
    lsQueueOverdueCount: lsQueueTasks.filter((t) => date10(t.dueAt) < todayIso).length,
    waitingOnClientCount: waitingTasks.length,
    unassignedTeamTasksCount: unassignedTeamTasks.length,
    toDoTaskScope,
    toDoTaskOverdueCount: toDoTaskOverdue.length,
    toDoTaskTodayCount: toDoTaskToday.length,
    toDoTaskTomorrowCount: toDoTaskTomorrow.length,
    toDoTaskExpectedIds,
    myOpenTaskIdsOrdered: sortTasksDue(myOpenTasks).map((t) => t.id),
    lsQueueTaskIdsOrdered: sortTasksDue(lsQueueTasks).map((t) => t.id),
    waitingTaskIdsOrdered: sortTasksDue(waitingTasks).map((t) => t.id),
    unassignedTeamTaskIdsOrdered: sortTasksDue(unassignedTeamTasks).map((t) => t.id),
    workloadByPersonId,
    complianceByTeamId,
    enquiryTotalCount: enquiries.length,
    enquiryTotalConvertedCount: enquiries.filter((e) => e.status === 'Converted').length,
    enquiryOpenCount: openEnqs.length,
    enquiryUnassignedOpenCount: unassignedEnqs.length,
    enquiryAwaitingFeCount: awaitingFeEnqs.length,
    enquiryNoResponseCount: noResponseCount,
    enquiryMyOpenCount: myOpenEnqs.length,
    enquiryTeamUnassignedOpenCount: teamUnassignedEnqs.length,
    enquiryMonthReceivedCount: enqMetrics.monthReceivedCount,
    enquiryMonthConvertedCount: enqMetrics.monthConvertedCount,
    enquiryMonthOpenCount: enqMetrics.monthOpenCount,
    enquiryMonthInContactCount: enqMetrics.monthInContactCount,
    enquiryMonthUnassignedCount: enqMetrics.monthUnassignedCount,
    enquiryMonthDeclinedCount: enqMetrics.monthDeclinedCount,
    enquiryMonthReferredCount: enqMetrics.monthReferredCount,
    enquiryMonthNoResponseCount: enqMetrics.monthNoResponseCount,
    enquiryCallbacksDueTodayCount: enqMetrics.callbacksDueTodayCount,
    enquiryOverdueCallbacksCount: enqMetrics.overdueCallbacksCount,
    enquiryOverdueSlaCount: enqMetrics.overdueSlaCount,
    enquirySlaEvaluatedCount: enqMetrics.slaEvaluatedCount,
    enquirySlaMetCount: enqMetrics.slaMetCount,
    enquiryPartnerMonthReceivedCount: partnerMonthEnqs.length,
    enquiryPartnerMonthConvertedCount: partnerMonthEnqs.filter((e) => e.status === 'Converted').length,
    enquiryPartnerMonthOpenCount: partnerMonthEnqs.filter((e) => isEnquiryOpen(e)).length,
    enquiryPartnerMonthInContactCount: partnerMonthEnqs.filter((e) => e.status === 'In contact').length,
    enquiryPartnerMonthUnassignedCount: partnerMonthEnqs.filter((e) => isEnquiryOpen(e) && !e.assignedToId).length,
    enquiryToDoScope,
    enquiryToDoOverdueCount: enqKdOverdue.length,
    enquiryToDoTodayCount: enqKdToday.length,
    enquiryToDoTomorrowCount: enqKdTomorrow.length,
    enquiryToDoExpectedIds,
    enquiryMyOpenIdsOrdered: sortEnqsDue(myOpenEnqs).map((e) => e.id),
    enquiryTeamUnassignedIdsOrdered: sortEnqsDue(teamUnassignedEnqs).map((e) => e.id),
    enquiryCallbackSlaIdsOrdered: sortEnqsDue(openEnqs).map((e) => e.id),
    enquiryUnassignedIdsOrdered: sortEnqsDue(unassignedEnqs).map((e) => e.id),
    enquiryAwaitingFeIdsOrdered: sortEnqsDue(awaitingFeEnqs).map((e) => e.id),
    referralSources,
    pendingSignOffCount: pendingSignOffs.length,
    pendingSignOffIdsOrdered: pendingSignOffs.map((s) => s.id),
  };
}

describe('S2-04b-1: Parity, edge cases, barriers, R1054, DB connections & two-tenant isolation', () => {
  beforeEach(async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
  });

  it('matches legacy full-list calculations across all 8 built-in roles, a full-panel custom role, and showsWorkOfId (with signed-in barriers)', async () => {
    const adminCtx = testTenantCtx('P-000004');
    const taskRepo = new TenantTaskWorkflowRepository();
    const intakeRepo = new TenantIntakeQuoteRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const catRepo = new TenantCatalogueRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    const matterRepo = new TenantMatterRepository();
    const teams = await hrRepo.listAllTeams<Team>(adminCtx);
    const values = await catRepo.listAllChoiceValues<ChoiceValue>(adminCtx);
    const team0 = teams[0]!;
    const conflictTypeId =
      valueBySystemKey(values, 'task_type', 'conflict_check')?.id ?? 'task_type.conflict_check';

    // Add a barred matter so we prove barred items never affect counts/totals/labels
    const matters = await matterRepo.listVisibleMatters<Matter>(adminCtx, {
      viewerId: 'P-000001',
      hasRestrictedMatterAccess: true,
      limit: 5,
    });
    const barredMatter = matters[0]!;
    await barrierRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(
        `INSERT INTO public.information_barriers (
           tenant_id, id, name, reason, status, source_kind,
           approved_by_person_id, approved_at, created_by_person_id, updated_by_person_id, created_at
         ) VALUES ($1, 'BR-PARITY-1', 'Parity barrier', 'Test', 'active', 'manual', 'P-000003', NOW(), 'P-000003', 'P-000003', NOW())`,
        [adminCtx.tenantId],
      );
      await tx.query(
        `INSERT INTO public.information_barrier_targets (tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at)
         VALUES ($1, 'BR-PARITY-1', 'matter', $2, 'P-000003', NOW())`,
        [adminCtx.tenantId, barredMatter.id],
      );
      // Only P-000001 is allowed; P-000002 (and delegated viewer P-000010) are blocked!
      await tx.query(
        `INSERT INTO public.information_barrier_principals (tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at)
         VALUES ($1, 'BR-PARITY-1', 'P-000001', 'allow', 'P-000003', NOW())`,
        [adminCtx.tenantId],
      );
    });

    // Add mixed awkward tasks, enquiries (incl. Draft, barred, GMT/BST), and legacy-overridden sign-offs
    await intakeRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(
        `INSERT INTO public.enquiries (
           tenant_id, id, reference, status, first_name, last_name,
           channel_id, practice_area_id, assigned_team_id, assigned_to_id,
           converted_matter_id, created_by_id, taken_by_id, received_at, first_contact_due_at,
           contact_log_json, profile_json
         ) VALUES
         ($1, 'E-PAR-BARRED', 'ENQ-PB', 'New', 'Barred', 'Enquiry', 'enquiry_channel.website', $3, $2, 'P-000002', $4, 'P-000001', 'P-000001', '2026-12-20T10:00:00Z', '2026-12-25T10:00:00Z', '[]'::jsonb, '{}'::jsonb),
         ($1, 'E-PAR-DRAFT-2', 'ENQ-PD2', 'Draft', 'Draft', 'ForP2', 'enquiry_channel.phone', $3, $2, 'P-000002', NULL, 'P-000002', 'P-000002', '2026-12-28T10:00:00Z', NULL, '[]'::jsonb, '{}'::jsonb),
         ($1, 'E-PAR-DEC-GMT', 'ENQ-DGMT', 'Assigned', 'Dec', 'LateGmt', 'enquiry_channel.referral', $3, $2, 'P-000002', NULL, 'P-000002', 'P-000002', '2026-12-31T23:45:00Z', '2026-12-31T10:00:00Z', '[]'::jsonb, '{"keyDate":"2026-12-31","keyDateLabel":"GMT check"}'::jsonb),
         ($1, 'E-PAR-BADLOG', 'ENQ-BL', 'In contact', 'Bad', 'Log', 'enquiry_channel.website', $3, $2, NULL, NULL, 'P-000002', 'P-000002', '2026-12-18T10:00:00Z', NULL, '{"not":"array"}'::jsonb, '{"nextActionDate":"2026-12-30"}'::jsonb),
         -- R1055: ensure EVERY monthly, partner, SLA, and key-date count is strictly > 0
         ($1, 'E-PAR-CONV', 'ENQ-CV', 'Converted', 'Conv', 'Month', 'enquiry_channel.referral', $3, $2, 'P-000001', NULL, 'P-000001', 'P-000001', '2026-12-10T10:00:00Z', '2026-12-11T10:00:00Z', '[{"at":"2026-12-10T11:00:00Z","method":"Phone","outcome":"Spoke","note":"ok"}]'::jsonb, '{}'::jsonb),
         ($1, 'E-PAR-DECL', 'ENQ-DC', 'Declined', 'Decl', 'Month', 'enquiry_channel.phone', $3, $2, 'P-000001', NULL, 'P-000001', 'P-000001', '2026-12-11T10:00:00Z', NULL, '[]'::jsonb, '{}'::jsonb),
         ($1, 'E-PAR-REF', 'ENQ-RF', 'Referred out', 'Ref', 'Month', 'enquiry_channel.website', $3, $2, 'P-000001', NULL, 'P-000001', 'P-000001', '2026-12-12T10:00:00Z', NULL, '[]'::jsonb, '{}'::jsonb),
         ($1, 'E-PAR-NORESP', 'ENQ-NR', 'No response', 'NoResp', 'Month', 'enquiry_channel.phone', $3, $2, 'P-000001', NULL, 'P-000001', 'P-000001', '2026-12-13T10:00:00Z', NULL, '[{"at":"2026-12-13T11:00:00Z"},{"at":"2026-12-14T11:00:00Z"},{"at":"2026-12-15T11:00:00Z"}]'::jsonb, '{}'::jsonb),
         ($1, 'E-PAR-NEW-UNASS', 'ENQ-NU', 'New', 'Unass', 'Month', 'enquiry_channel.website', $3, $2, NULL, NULL, 'P-000001', 'P-000001', '2026-12-14T10:00:00Z', '2026-12-20T10:00:00Z', '[]'::jsonb, '{"keyDate":"2026-12-29","keyDateLabel":"Overdue KD"}'::jsonb),
         ($1, 'E-PAR-TMW-KD', 'ENQ-TK', 'Assigned', 'Tmw', 'Kd', 'enquiry_channel.website', $3, $2, 'P-000002', NULL, 'P-000002', 'P-000002', '2026-12-15T10:00:00Z', '2027-01-02T10:00:00Z', '[]'::jsonb, '{"keyDate":"2027-01-01","keyDateLabel":"Tomorrow KD"}'::jsonb)`,
        [adminCtx.tenantId, team0.id, team0.practiceAreaIds[0] ?? 'work_type.employment_and_hr', barredMatter.id],
      );
    });

    await taskRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, description, status,
           task_type_id, priority_id, due_at, assigned_team_id, assigned_person_id,
           created_by_id, updated_by_id, created_at, updated_at,
           assigned_person_ids_json, linked_records_json, comments_json, checklist_json, profile_json
         ) VALUES
         ($1, 'T-PAR-BARRED', 'T-PB', 'Barred Task', 'Secret', 'To do', $3, 'task_priority.urgent', '2026-12-20', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, jsonb_build_array(jsonb_build_object('recordType','matter','recordId',$4::text)), '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-PAR-BLANK', 'T-BLK', 'Blank Due', 'Keep', 'To do', $3, 'task_priority.normal', NULL, $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-PAR-DAY7', 'T-D7', 'Day 7 time', 'Keep', 'To do', $3, 'task_priority.normal', '2027-01-07T09:00:00Z', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-PAR-ENQ-LINK', 'T-EL', 'Linked to barred enquiry', 'Keep', 'To do', 'task_type.general', 'task_priority.high', '2026-12-31', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[{"recordType":"enquiry","recordId":"E-PAR-BARRED"}]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-PAR-WAIT', 'T-WT', 'Waiting Task', 'Keep', 'Waiting', 'task_type.general', 'task_priority.normal', '2026-12-31', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-PAR-UNASS-TM', 'T-UT', 'Unassigned Team Task', 'Keep', 'To do', $3, 'task_priority.normal', '2026-12-30', $2, NULL, 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-PAR-TMW', 'T-TMW', 'Tomorrow Own Task', 'Keep', 'To do', 'task_type.general', 'task_priority.normal', '2027-01-01', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-PAR-LS-ONLY', 'T-LS', 'FE Over Limit Check 1', 'Keep', 'To do', 'task_type.general', 'task_priority.normal', '2026-12-28', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-PAR-FE-OV1', 'T-FO1', 'FE Over Limit Check 2', 'Keep', 'To do', 'task_type.general', 'task_priority.high', '2026-12-29', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-PAR-FE-OV2', 'T-FO2', 'FE Over Limit Check 3', 'Keep', 'To do', 'task_type.general', 'task_priority.normal', '2027-01-02', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb)
         ON CONFLICT DO NOTHING`,
        [adminCtx.tenantId, team0.id, conflictTypeId, barredMatter.id],
      );
      await tx.query(
        `INSERT INTO public.task_linked_records (tenant_id, task_id, record_type, record_id, sort_order)
         VALUES
         ($1, 'T-PAR-BARRED', 'matter', $2, 0),
         ($1, 'T-PAR-ENQ-LINK', 'enquiry', 'E-PAR-BARRED', 0)`,
        [adminCtx.tenantId, barredMatter.id],
      );
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           owner_id, row_version, created_by_id, created_at, updated_by_id, updated_at, field_values_json
         ) VALUES
         ($1, 'SO-PAR-1', 'sign_off', 'SO-P1', 'Legacy Approved', 'pending_approval', 'P-000001', 1, 'P-000001', NOW() - interval '2 days', 'P-000001', NOW(), '{"legacySignOffStatus":"Approved"}'::jsonb),
         ($1, 'SO-PAR-2', 'sign_off', 'SO-P2', 'Legacy Pending', 'approved', 'P-000001', 1, 'P-000001', NOW() - interval '3 days', 'P-000001', NOW(), '{"legacySignOffStatus":"Pending"}'::jsonb)`,
        [adminCtx.tenantId],
      );
    });

    // Configure a custom role showing EVERY card & panel in S2-04b-1, plus a custom empty role (Correction 14)
    const baseHomeData = await runAs('P-000004', ['admin'], true, () =>
      loadHomePageData('P-000004', undefined, { nowIso: FIXED_NOW_ISO }),
    );
    const homeCfg = baseHomeData.shell.homePagesConfig;
    const updatedRoles: RoleHomeConfig[] = [
      ...homeCfg.roles,
      {
        key: 'custom_all_s204b1',
        label: 'All S2-04b-1 Panels',
        shortLabel: 'All S2-04b-1',
        purpose: 'Test role covering every S2-04b-1 card and panel.',
        description: 'Covers every S2-04b-1 card and panel.',
        headlineCardIds: [
          'fe_tasks_due',
          'ec_callbacks_due',
          'pt_enquiries_month',
          'pt_sign_offs',
          'rc_overdue_tasks',
        ],
        primaryPanels: [
          'to_do',
          'my_tasks_today',
          'team_tasks_for_supported_fee_earners',
          'waiting_on_client',
          'team_enquiries_and_unassigned_tasks',
          'my_enquiries_awaiting_contact',
          'callback_sla_queue',
          'unassigned_enquiries',
          'awaiting_fee_earner_response',
          'sign_offs_and_approvals',
        ],
        summaryPanels: [
          'todays_outcomes_and_conversion',
          'referral_sources_this_month',
          'enquiries_and_conversion_by_practice_area',
          'enquiries_conversion_and_pipeline',
          'team_workload_and_utilisation',
          'overdue_compliance_tasks_by_team',
        ],
      } as RoleHomeConfig,
      {
        key: 'custom_empty_s204b1',
        label: 'No Home Data Needed',
        shortLabel: 'Empty Test',
        purpose: 'Placeholder only role.',
        description: 'Placeholder only role.',
        headlineCardIds: ['ls_letters_docs', 'rc_aml_pending'],
        primaryPanels: ['documents_and_correspondence_queue'],
        summaryPanels: ['firm_risk_and_exceptions_register'],
      } as RoleHomeConfig,
    ];
    const saveCfgRes = await runAs('P-000004', ['admin'], true, () =>
      saveHomePagesConfig({ roles: updatedRoles }, 'P-000004', { mfaVerified: true }),
    );
    expect(saveCfgRes.ok).toBe(true);

    const scenarios: Array<{ actorId: string; roles: string[]; mfa: boolean; previewRole?: string; label: string }> = [
      { actorId: 'P-000002', roles: ['fee_earner'], mfa: false, label: 'fee_earner' },
      { actorId: 'P-000001', roles: ['partner'], mfa: false, label: 'partner' },
      { actorId: 'P-000010', roles: ['legal_secretary'], mfa: false, label: 'legal_secretary' },
      { actorId: 'P-000042', roles: ['enquiries_coordinator'], mfa: false, label: 'enquiries_coordinator' },
      { actorId: 'P-000009', roles: ['finance'], mfa: false, label: 'finance' },
      { actorId: 'P-000003', roles: ['risk_compliance'], mfa: true, label: 'risk_compliance' },
      { actorId: 'P-000038', roles: ['managing_partner'], mfa: false, label: 'managing_partner' },
      { actorId: 'P-000004', roles: ['admin'], mfa: true, label: 'admin' },
      { actorId: 'P-000001', roles: ['partner'], mfa: false, previewRole: 'custom_all_s204b1', label: 'custom_all_s204b1' },
    ];

    const maxSeen: Record<string, number> = {};
    const track = (key: string, val: number) => {
      maxSeen[key] = Math.max(maxSeen[key] ?? 0, val);
    };

    for (const s of scenarios) {
      const data = await runAs(s.actorId, s.roles, s.mfa, () =>
        loadHomePageData(
          s.actorId,
          s.previewRole ? { previewRole: s.previewRole } : undefined,
          { nowIso: FIXED_NOW_ISO },
        ),
      );
      const actorCtx: TenantContext = {
        ...adminCtx,
        actorId: s.actorId,
        mfaVerified: s.mfa,
      };
      const [allTasks, allEnquiries, allSignOffs] = await Promise.all([
        taskRepo.listVisibleTasks<Task>(actorCtx, s.actorId, {
          hasRestrictedMatterAccess: data.shell.hasRestrictedMatterAccess,
        }),
        intakeRepo.listVisibleEnquiries<Enquiry>(actorCtx, s.actorId, {
          hasRestrictedMatterAccess: data.shell.hasRestrictedMatterAccess,
        }),
        taskRepo.listVisibleSignOffs<SignOffItem>(actorCtx, s.actorId, {
          hasRestrictedMatterAccess: data.shell.hasRestrictedMatterAccess,
        }),
      ]);
      const legacy = computeLegacyHome({
        tasks: allTasks,
        enquiries: allEnquiries,
        signOffs: allSignOffs,
        currentUser: data.shell.currentUser,
        effectiveWorkPerson: data.shell.effectiveWorkPerson,
        activeRoleKey: data.activeRoleKey,
        teams: data.shell.teams,
        values: data.shell.values,
        nowIso: FIXED_NOW_ISO,
        todayIso: FIXED_TODAY_ISO,
      });
      const b = data.homeBoundedData;
      const needs = resolveHomeRoleDataNeeds(data.shell.homePagesConfig, data.activeRoleKey);

      if (b.tasks) {
        // fe_tasks_due (all 3 tiers: own, team, all) & rc_overdue_tasks
        expect(b.tasks.summary.ownOpenCount, `${s.label}.ownOpenCount`).toBe(legacy.ownOpenCount);
        expect(b.tasks.summary.ownOverdueCount, `${s.label}.ownOverdueCount`).toBe(legacy.ownOverdueCount);
        expect(b.tasks.summary.ownDueTodayCount, `${s.label}.ownDueTodayCount`).toBe(legacy.ownDueTodayCount);
        expect(b.tasks.summary.teamOpenCount, `${s.label}.teamOpenCount`).toBe(legacy.teamOpenCount);
        expect(b.tasks.summary.teamOverdueCount, `${s.label}.teamOverdueCount`).toBe(legacy.teamOverdueCount);
        expect(b.tasks.summary.teamDueTodayCount, `${s.label}.teamDueTodayCount`).toBe(legacy.teamDueTodayCount);
        expect(b.tasks.summary.allOpenCount, `${s.label}.allOpenCount`).toBe(legacy.allOpenCount);
        expect(b.tasks.summary.allOverdueCount, `${s.label}.allOverdueCount`).toBe(legacy.allOverdueCount);
        expect(b.tasks.summary.allDueTodayCount, `${s.label}.allDueTodayCount`).toBe(legacy.allDueTodayCount);
        expect(b.tasks.summary.lsQueueTotalCount, `${s.label}.lsQueueTotalCount`).toBe(legacy.lsQueueTotalCount);
        expect(b.tasks.summary.lsQueueOverdueCount, `${s.label}.lsQueueOverdueCount`).toBe(legacy.lsQueueOverdueCount);
        expect(b.tasks.summary.waitingOnClientCount, `${s.label}.waitingOnClientCount`).toBe(legacy.waitingOnClientCount);
        expect(b.tasks.summary.unassignedTeamTasksCount, `${s.label}.unassignedTeamTasksCount`).toBe(legacy.unassignedTeamTasksCount);
        expect(b.tasks.toDoScope, `${s.label}.toDoTaskScope`).toBe(legacy.toDoTaskScope);
        expect(b.tasks.toDoCounts.overdue, `${s.label}.toDoTaskOverdue`).toBe(legacy.toDoTaskOverdueCount);
        expect(b.tasks.toDoCounts.today, `${s.label}.toDoTaskToday`).toBe(legacy.toDoTaskTodayCount);
        expect(b.tasks.toDoCounts.tomorrow, `${s.label}.toDoTaskTomorrow`).toBe(legacy.toDoTaskTomorrowCount);
        track('ownOpenCount', legacy.ownOpenCount);
        track('ownOverdueCount', legacy.ownOverdueCount);
        track('ownDueTodayCount', legacy.ownDueTodayCount);
        track('teamOpenCount', legacy.teamOpenCount);
        track('teamOverdueCount', legacy.teamOverdueCount);
        track('teamDueTodayCount', legacy.teamDueTodayCount);
        track('allOpenCount', legacy.allOpenCount);
        track('allOverdueCount', legacy.allOverdueCount);
        track('allDueTodayCount', legacy.allDueTodayCount);
        track('lsQueueTotalCount', legacy.lsQueueTotalCount);
        track('lsQueueOverdueCount', legacy.lsQueueOverdueCount);
        track('waitingOnClientCount', legacy.waitingOnClientCount);
        track('unassignedTeamTasksCount', legacy.unassignedTeamTasksCount);

        if (needs.needsTaskWorkload) {
          expect(b.tasks.workloadByPersonId, `${s.label}.workload`).toEqual(legacy.workloadByPersonId);
        }
        if (needs.needsComplianceTasks) {
          expect(b.tasks.complianceByTeamId, `${s.label}.compliance`).toEqual(legacy.complianceByTeamId);
        }
        if (needs.activePanelIds.includes('to_do')) {
          expect(b.tasks.toDoItems.map((t) => t.id).sort(), `${s.label}.toDoTaskIds`).toEqual(legacy.toDoTaskExpectedIds);
        }
        if (needs.activePanelIds.includes('my_tasks_today')) {
          assertBoundedListParity(b.tasks.myTasksToday.items.map((t) => t.id), legacy.myOpenTaskIdsOrdered, 6, `${s.label}.myOpenTaskIds`);
        }
        if (needs.activePanelIds.includes('team_tasks_for_supported_fee_earners')) {
          assertBoundedListParity(b.tasks.lsQueueTasks.items.map((t) => t.id), legacy.lsQueueTaskIdsOrdered, 6, `${s.label}.lsQueueTaskIds`);
        }
        if (needs.activePanelIds.includes('waiting_on_client')) {
          assertBoundedListParity(b.tasks.waitingOnClient.items.map((t) => t.id), legacy.waitingTaskIdsOrdered, 25, `${s.label}.waitingIds`);
        }
        if (needs.activePanelIds.includes('team_enquiries_and_unassigned_tasks')) {
          assertBoundedListParity(b.tasks.unassignedTeamTasks.items.map((t) => t.id), legacy.unassignedTeamTaskIdsOrdered, 25, `${s.label}.unassignedTeamIds`);
        }
      }

      if (b.enquiries) {
        if (needs.needsEnquiryToDoKeyDates) {
          expect(b.enquiries.toDoScope, `${s.label}.enqToDoScope`).toBe(legacy.enquiryToDoScope);
          expect(b.enquiries.toDoCounts.overdue, `${s.label}.enqToDoOverdue`).toBe(legacy.enquiryToDoOverdueCount);
          expect(b.enquiries.toDoCounts.today, `${s.label}.enqToDoToday`).toBe(legacy.enquiryToDoTodayCount);
          expect(b.enquiries.toDoCounts.tomorrow, `${s.label}.enqToDoTomorrow`).toBe(legacy.enquiryToDoTomorrowCount);
          expect(b.enquiries.toDoItems.map((e) => e.id).sort(), `${s.label}.enquiryToDoIds`).toEqual(legacy.enquiryToDoExpectedIds);
          track('enquiryToDoOverdueCount', legacy.enquiryToDoOverdueCount);
          track('enquiryToDoTodayCount', legacy.enquiryToDoTodayCount);
          track('enquiryToDoTomorrowCount', legacy.enquiryToDoTomorrowCount);
        }
        if (needs.needsEnquiryPersonalQueues) {
          expect(b.enquiries.metrics.myOpenCount, `${s.label}.enqMyOpen`).toBe(legacy.enquiryMyOpenCount);
          expect(b.enquiries.metrics.teamUnassignedOpenCount, `${s.label}.enqTeamUnassigned`).toBe(legacy.enquiryTeamUnassignedOpenCount);
          track('enquiryMyOpenCount', legacy.enquiryMyOpenCount);
          track('enquiryTeamUnassignedOpenCount', legacy.enquiryTeamUnassignedOpenCount);
          if (needs.activePanelIds.includes('my_enquiries_awaiting_contact')) {
            assertBoundedListParity(b.enquiries.myOpenEnquiries.items.map((e) => e.id), legacy.enquiryMyOpenIdsOrdered, 25, `${s.label}.enquiryMyOpenIds`);
          }
          if (needs.activePanelIds.includes('team_enquiries_and_unassigned_tasks')) {
            assertBoundedListParity(b.enquiries.teamUnassignedEnquiries.items.map((e) => e.id), legacy.enquiryTeamUnassignedIdsOrdered, 25, `${s.label}.enquiryTeamUnassignedIds`);
          }
        }
        if (needs.needsEnquiryDashboardMetrics) {
          expect(b.enquiries.metrics.totalCount, `${s.label}.enqTotal`).toBe(legacy.enquiryTotalCount);
          expect(b.enquiries.metrics.totalConvertedCount, `${s.label}.enqTotalConverted`).toBe(legacy.enquiryTotalConvertedCount);
          expect(b.enquiries.metrics.openCount, `${s.label}.enqOpen`).toBe(legacy.enquiryOpenCount);
          expect(b.enquiries.metrics.unassignedOpenCount, `${s.label}.enqUnassigned`).toBe(legacy.enquiryUnassignedOpenCount);
          expect(b.enquiries.metrics.awaitingFeCount, `${s.label}.enqAwaitingFe`).toBe(legacy.enquiryAwaitingFeCount);
          expect(b.enquiries.metrics.noResponseCount, `${s.label}.enqNoResponse`).toBe(legacy.enquiryNoResponseCount);
          expect(b.enquiries.metrics.monthReceivedCount, `${s.label}.enqMonthReceived`).toBe(legacy.enquiryMonthReceivedCount);
          expect(b.enquiries.metrics.monthConvertedCount, `${s.label}.enqMonthConverted`).toBe(legacy.enquiryMonthConvertedCount);
          expect(b.enquiries.metrics.monthOpenCount, `${s.label}.enqMonthOpen`).toBe(legacy.enquiryMonthOpenCount);
          expect(b.enquiries.metrics.monthInContactCount, `${s.label}.enqMonthInContact`).toBe(legacy.enquiryMonthInContactCount);
          expect(b.enquiries.metrics.monthUnassignedCount, `${s.label}.enqMonthUnassigned`).toBe(legacy.enquiryMonthUnassignedCount);
          expect(b.enquiries.metrics.monthDeclinedCount, `${s.label}.enqMonthDeclined`).toBe(legacy.enquiryMonthDeclinedCount);
          expect(b.enquiries.metrics.monthReferredCount, `${s.label}.enqMonthReferred`).toBe(legacy.enquiryMonthReferredCount);
          expect(b.enquiries.metrics.monthNoResponseCount, `${s.label}.enqMonthNoResponse`).toBe(legacy.enquiryMonthNoResponseCount);
          expect(b.enquiries.metrics.callbacksDueTodayCount, `${s.label}.enqCallbacksToday`).toBe(legacy.enquiryCallbacksDueTodayCount);
          expect(b.enquiries.metrics.overdueCallbacksCount, `${s.label}.enqCallbacksOverdue`).toBe(legacy.enquiryOverdueCallbacksCount);
          track('enquiryTotalCount', legacy.enquiryTotalCount);
          track('enquiryTotalConvertedCount', legacy.enquiryTotalConvertedCount);
          track('enquiryOpenCount', legacy.enquiryOpenCount);
          track('enquiryUnassignedOpenCount', legacy.enquiryUnassignedOpenCount);
          track('enquiryAwaitingFeCount', legacy.enquiryAwaitingFeCount);
          track('enquiryNoResponseCount', legacy.enquiryNoResponseCount);
          track('enquiryMonthReceivedCount', legacy.enquiryMonthReceivedCount);
          track('enquiryMonthConvertedCount', legacy.enquiryMonthConvertedCount);
          track('enquiryMonthOpenCount', legacy.enquiryMonthOpenCount);
          track('enquiryMonthInContactCount', legacy.enquiryMonthInContactCount);
          track('enquiryMonthUnassignedCount', legacy.enquiryMonthUnassignedCount);
          track('enquiryMonthDeclinedCount', legacy.enquiryMonthDeclinedCount);
          track('enquiryMonthReferredCount', legacy.enquiryMonthReferredCount);
          track('enquiryMonthNoResponseCount', legacy.enquiryMonthNoResponseCount);
          track('enquiryCallbacksDueTodayCount', legacy.enquiryCallbacksDueTodayCount);
          track('enquiryOverdueCallbacksCount', legacy.enquiryOverdueCallbacksCount);
          if (needs.activePanelIds.includes('callback_sla_queue')) {
            assertBoundedListParity(b.enquiries.callbackSlaQueue.items.map((e) => e.id), legacy.enquiryCallbackSlaIdsOrdered, 6, `${s.label}.enquiryCallbackSlaIds`);
          }
          if (needs.activePanelIds.includes('unassigned_enquiries')) {
            assertBoundedListParity(b.enquiries.unassignedEnquiries.items.map((e) => e.id), legacy.enquiryUnassignedIdsOrdered, 25, `${s.label}.enquiryUnassignedIds`);
          }
          if (needs.activePanelIds.includes('awaiting_fee_earner_response')) {
            assertBoundedListParity(b.enquiries.awaitingFeEnquiries.items.map((e) => e.id), legacy.enquiryAwaitingFeIdsOrdered, 25, `${s.label}.enquiryAwaitingFeIds`);
          }
        }
        if (needs.needsEnquirySlaMetrics) {
          expect(b.enquiries.metrics.overdueSlaCount, `${s.label}.enqOverdueSla`).toBe(legacy.enquiryOverdueSlaCount);
          expect(b.enquiries.metrics.slaEvaluatedCount, `${s.label}.enqSlaEval`).toBe(legacy.enquirySlaEvaluatedCount);
          expect(b.enquiries.metrics.slaMetCount, `${s.label}.enqSlaMet`).toBe(legacy.enquirySlaMetCount);
          track('enquiryOverdueSlaCount', legacy.enquiryOverdueSlaCount);
          track('enquirySlaEvaluatedCount', legacy.enquirySlaEvaluatedCount);
          track('enquirySlaMetCount', legacy.enquirySlaMetCount);
        }
        if (needs.needsEnquiryPartnerMetrics) {
          expect(b.enquiries.metrics.partnerMonthReceivedCount, `${s.label}.enqPartnerRec`).toBe(legacy.enquiryPartnerMonthReceivedCount);
          expect(b.enquiries.metrics.partnerMonthConvertedCount, `${s.label}.enqPartnerConv`).toBe(legacy.enquiryPartnerMonthConvertedCount);
          expect(b.enquiries.metrics.partnerMonthOpenCount, `${s.label}.enqPartnerOpen`).toBe(legacy.enquiryPartnerMonthOpenCount);
          expect(b.enquiries.metrics.partnerMonthInContactCount, `${s.label}.enqPartnerInContact`).toBe(legacy.enquiryPartnerMonthInContactCount);
          expect(b.enquiries.metrics.partnerMonthUnassignedCount, `${s.label}.enqPartnerUnassigned`).toBe(legacy.enquiryPartnerMonthUnassignedCount);
          track('enquiryPartnerMonthReceivedCount', legacy.enquiryPartnerMonthReceivedCount);
          track('enquiryPartnerMonthConvertedCount', legacy.enquiryPartnerMonthConvertedCount);
          track('enquiryPartnerMonthOpenCount', legacy.enquiryPartnerMonthOpenCount);
          track('enquiryPartnerMonthInContactCount', legacy.enquiryPartnerMonthInContactCount);
          track('enquiryPartnerMonthUnassignedCount', legacy.enquiryPartnerMonthUnassignedCount);
        }
        if (needs.needsReferralSources) {
          expect(b.enquiries.referralSourcesThisMonth, `${s.label}.referralSources`).toEqual(legacy.referralSources);
        }
      }

      if (b.signOffs) {
        expect(b.signOffs.totalCount, `${s.label}.signOffCount`).toBe(legacy.pendingSignOffCount);
        track('pendingSignOffCount', legacy.pendingSignOffCount);
        expect(b.signOffs.items.some((so) => so.id === 'SO-PAR-1'), `${s.label}.SO-PAR-1 excluded`).toBe(false);
        expect(b.signOffs.items.some((so) => so.id === 'SO-PAR-2'), `${s.label}.SO-PAR-2 included`).toBe(true);
        if (needs.activePanelIds.includes('sign_offs_and_approvals')) {
          const limit = b.signOffs.canOpenRegister ? 50 : legacy.pendingSignOffIdsOrdered.length;
          assertBoundedListParity(b.signOffs.items.map((so) => so.id), legacy.pendingSignOffIdsOrdered, limit, `${s.label}.pendingSignOffIds`);
        }
      }

      // Blocked viewer must NEVER see barred task, barred enquiry, or barred task-linked enquiry label
      if (s.actorId === 'P-000002' || s.actorId === 'P-000010') {
        expect(data.tasks.some((t) => t.id === 'T-PAR-BARRED')).toBe(false);
        expect(data.tasks.some((t) => t.id === 'T-PAR-ENQ-LINK')).toBe(false);
        expect(data.enquiries.some((e) => e.id === 'E-PAR-BARRED')).toBe(false);
      }
    }

    // R1055: Confirm every required count was strictly > 0 in at least one scenario (never passing on empty data)
    for (const [k, v] of Object.entries(maxSeen)) {
      expect(v, `maxSeen.${k} must be > 0`).toBeGreaterThan(0);
    }
    expect(Object.keys(maxSeen).length).toBeGreaterThanOrEqual(30);

    // Correction 14: custom role showing no tasks/enquiries/sign-offs/HRO runs 0 Home bounded queries
    const emptyData = await runAs('P-000004', ['admin'], true, () =>
      loadHomePageData('P-000004', { previewRole: 'custom_empty_s204b1' }, { nowIso: FIXED_NOW_ISO }),
    );
    expect(emptyData.homeBoundedData.tasks).toBeNull();
    expect(emptyData.homeBoundedData.enquiries).toBeNull();
    expect(emptyData.homeBoundedData.signOffs).toBeNull();
    expect(emptyData.homeBoundedData.pendingHro).toBeNull();
    expect(emptyData.tasks).toEqual([]);
    expect(emptyData.enquiries).toEqual([]);
    expect(emptyData.signOffs).toEqual([]);

    // showsWorkOfId: P-000010 viewing P-000001's work still applies P-000010's OWN barriers
    // and keeps exact parity between ls_tasks_queue (effectiveWorkPerson) and to_do (both)!
    await hrRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(
        `UPDATE public.people SET profile_json = jsonb_set(COALESCE(profile_json, '{}'::jsonb), '{showsWorkOfId}', '"P-000001"') WHERE tenant_id = $1 AND id = 'P-000010'`,
        [adminCtx.tenantId],
      );
    });
    const delegatedData = await runAs('P-000010', ['legal_secretary'], false, () =>
      loadHomePageData('P-000010', undefined, { nowIso: FIXED_NOW_ISO }),
    );
    expect(delegatedData.tasks.some((t) => t.id === 'T-PAR-BARRED')).toBe(false);
    expect(delegatedData.enquiries.some((e) => e.id === 'E-PAR-BARRED')).toBe(false);
    const delegatedCtx: TenantContext = {
      ...adminCtx,
      actorId: 'P-000010',
      mfaVerified: false,
    };
    const [delTasks, delEnquiries, delSignOffs] = await Promise.all([
      taskRepo.listVisibleTasks<Task>(delegatedCtx, 'P-000010', {
        hasRestrictedMatterAccess: delegatedData.shell.hasRestrictedMatterAccess,
      }),
      intakeRepo.listVisibleEnquiries<Enquiry>(delegatedCtx, 'P-000010', {
        hasRestrictedMatterAccess: delegatedData.shell.hasRestrictedMatterAccess,
      }),
      taskRepo.listVisibleSignOffs<SignOffItem>(delegatedCtx, 'P-000010', {
        hasRestrictedMatterAccess: delegatedData.shell.hasRestrictedMatterAccess,
      }),
    ]);
    const delLegacy = computeLegacyHome({
      tasks: delTasks,
      enquiries: delEnquiries,
      signOffs: delSignOffs,
      currentUser: delegatedData.shell.currentUser,
      effectiveWorkPerson: delegatedData.shell.effectiveWorkPerson,
      activeRoleKey: delegatedData.activeRoleKey,
      teams: delegatedData.shell.teams,
      values: delegatedData.shell.values,
      nowIso: FIXED_NOW_ISO,
      todayIso: FIXED_TODAY_ISO,
    });
    expect(delegatedData.homeBoundedData.tasks?.summary.lsQueueTotalCount).toBe(delLegacy.lsQueueTotalCount);
    expect(delegatedData.homeBoundedData.tasks?.summary.lsQueueOverdueCount).toBe(delLegacy.lsQueueOverdueCount);
    expect(delegatedData.homeBoundedData.tasks?.toDoCounts.overdue).toBe(delLegacy.toDoTaskOverdueCount);
    expect(delegatedData.homeBoundedData.tasks?.toDoCounts.today).toBe(delLegacy.toDoTaskTodayCount);
    expect(delegatedData.homeBoundedData.tasks?.toDoCounts.tomorrow).toBe(delLegacy.toDoTaskTomorrowCount);
    expect(delegatedData.homeBoundedData.enquiries?.toDoCounts.overdue).toBe(delLegacy.enquiryToDoOverdueCount);
    expect(delegatedData.homeBoundedData.enquiries?.toDoCounts.today).toBe(delLegacy.enquiryToDoTodayCount);
    expect(delegatedData.homeBoundedData.enquiries?.toDoCounts.tomorrow).toBe(delLegacy.enquiryToDoTomorrowCount);
  }, 60_000);

  it('Corrections 2, 10, 11 & 13: task choice edge cases, 60 overdue To Do tasks, save preserves fields, register-less sign-off fallback & R1054', async () => {
    const ctx = testTenantCtx('P-000001');
    const taskRepo = new TenantTaskWorkflowRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const regRepo = new TenantRegisterRepository();
    const matterRepo = new TenantMatterRepository();
    const teams = await hrRepo.listAllTeams<Team>(ctx);
    const emptyTeam = teams[0]!;
    const otherTeam = teams[1] ?? teams[0]!;
    const matter = (
      await matterRepo.listVisibleMatters<Matter>(ctx, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 1,
      })
    )[0]!;

    // Correction 2: user in a team with 0 team tasks sees 0 (no fallthrough to all tasks);
    // user whose own tasks are all due next month does NOT fall back to team tasks.
    await taskRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query('DELETE FROM public.task_linked_records WHERE tenant_id = $1', [ctx.tenantId]);
      await tx.query('DELETE FROM public.tasks WHERE tenant_id = $1', [ctx.tenantId]);
      await tx.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, description, status,
           task_type_id, priority_id, due_at, assigned_team_id, assigned_person_id,
           created_by_id, updated_by_id, created_at, updated_at,
           assigned_person_ids_json, linked_records_json, comments_json, checklist_json, profile_json
         ) VALUES
         ($1, 'T-OTHER-TEAM', 'T-OT', 'Other team task', 'Desc', 'To do', 'task_type.general', 'task_priority.normal', '2026-12-31', $2, 'P-000009', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-NEXT-MONTH', 'T-NM', 'Own next month', 'Desc', 'To do', 'task_type.general', 'task_priority.normal', '2027-01-30', $3, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb)`,
        [ctx.tenantId, otherTeam.id, emptyTeam.id],
      );
    });

    const roleNeeds = resolveHomeRoleDataNeeds(
      {
        roles: createDefaultRoleConfigs(),
        firmSettings: {
          demoMode: false,
          workingDayPaceHours: 7,
          wipAgeThresholdDays: 90,
          debtOverdueThresholdDays: 60,
          callbackSlaOverdueMinutes: 120,
        },
        lastViewingRoleByUserId: {},
        updatedAt: FIXED_NOW_ISO,
        updatedById: 'P-000004',
      },
      'fee_earner',
    );

    const noFallthroughBundle = await loadHomeBoundedBundle({
      ctx,
      currentUserId: 'P-000003',
      currentUser: { id: 'P-000003', supportsIds: [] },
      effectiveWorkPerson: { id: 'P-000003', supportsIds: [] },
      currentUserRoles: ['fee_earner'],
      currentUserPermissions: [],
      hasRestrictedMatterAccess: false,
      canViewCdd: false,
      activeStatusIds: [],
      teams: [{ ...emptyTeam, memberIds: ['P-000003'], leadIds: [], active: true }],
      values: [],
      registerTypes: [],
      activeRoleKey: 'fee_earner',
      roleDataNeeds: roleNeeds,
      nowIso: FIXED_NOW_ISO,
    });
    expect(noFallthroughBundle.tasks?.toDoScope).toBe('team');
    expect(noFallthroughBundle.tasks?.toDoCounts.total).toBe(0);
    expect(noFallthroughBundle.tasks?.toDoItems).toEqual([]);

    const ownNextMonthBundle = await loadHomeBoundedBundle({
      ctx,
      currentUserId: 'P-000002',
      currentUser: { id: 'P-000002', supportsIds: [] },
      effectiveWorkPerson: { id: 'P-000002', supportsIds: [] },
      currentUserRoles: ['fee_earner'],
      currentUserPermissions: [],
      hasRestrictedMatterAccess: false,
      canViewCdd: false,
      activeStatusIds: [],
      teams: [{ ...otherTeam, memberIds: ['P-000002'], leadIds: [], active: true }],
      values: [],
      registerTypes: [],
      activeRoleKey: 'fee_earner',
      roleDataNeeds: roleNeeds,
      nowIso: FIXED_NOW_ISO,
    });
    expect(ownNextMonthBundle.tasks?.toDoScope).toBe('own');
    expect(ownNextMonthBundle.tasks?.toDoCounts.total).toBe(0);

    // Correction 10 & 11: 60 overdue tasks + due today + due tomorrow -> today & tomorrow still appear,
    // exact totals returned, and completing a task from the cut list preserves description & linkedRecords!
    await taskRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, description, status,
           task_type_id, priority_id, due_at, assigned_team_id, assigned_person_id,
           created_by_id, updated_by_id, created_at, updated_at,
           assigned_person_ids_json, linked_records_json, comments_json, checklist_json, profile_json
         )
         SELECT
           $1, 'T-OVD-' || lpad(g::text, 2, '0'), 'T-O-' || g, 'Overdue ' || g, 'Preserved desc ' || g, 'To do',
           'task_type.general', 'task_priority.normal', to_char((DATE '2026-10-01' + g), 'YYYY-MM-DD'),
           $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(),
           '[]'::jsonb, jsonb_build_array(jsonb_build_object('recordType','matter','recordId',$3::text)),
           '[]'::jsonb, '[]'::jsonb, '{}'::jsonb
         FROM generate_series(1, 60) g
         UNION ALL
         SELECT $1, 'T-DUE-TODAY', 'T-TD', 'Due Today', 'Today desc', 'To do', 'task_type.general', 'task_priority.high', '2026-12-31', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, jsonb_build_array(jsonb_build_object('recordType','matter','recordId',$3::text)), '[]'::jsonb, '[]'::jsonb, '{}'::jsonb
         UNION ALL
         SELECT $1, 'T-DUE-TOMORROW', 'T-TM', 'Due Tomorrow', 'Tomorrow desc', 'To do', 'task_type.general', 'task_priority.normal', '2027-01-01', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb`,
        [ctx.tenantId, emptyTeam.id, matter.id],
      );
      await tx.query(
        `INSERT INTO public.task_linked_records (tenant_id, task_id, record_type, record_id, sort_order)
         SELECT $1, 'T-OVD-' || lpad(g::text, 2, '0'), 'matter', $2, 0 FROM generate_series(1, 60) g
         UNION ALL SELECT $1, 'T-DUE-TODAY', 'matter', $2, 0`,
        [ctx.tenantId, matter.id],
      );
    });

    const sixtyBundle = await loadHomeBoundedBundle({
      ctx,
      currentUserId: 'P-000002',
      currentUser: { id: 'P-000002', supportsIds: [] },
      effectiveWorkPerson: { id: 'P-000002', supportsIds: [] },
      currentUserRoles: ['fee_earner'],
      currentUserPermissions: [],
      hasRestrictedMatterAccess: true,
      canViewCdd: false,
      activeStatusIds: [],
      teams: [emptyTeam],
      values: [],
      registerTypes: [],
      activeRoleKey: 'fee_earner',
      roleDataNeeds: roleNeeds,
      nowIso: FIXED_NOW_ISO,
    });
    expect(sixtyBundle.tasks?.toDoCounts.overdue).toBe(60);
    expect(sixtyBundle.tasks?.toDoCounts.today).toBe(1);
    expect(sixtyBundle.tasks?.toDoCounts.tomorrow).toBe(1);
    expect(sixtyBundle.tasks?.toDoItems.some((t) => t.id === 'T-DUE-TODAY')).toBe(true);
    expect(sixtyBundle.tasks?.toDoItems.some((t) => t.id === 'T-DUE-TOMORROW')).toBe(true);
    expect(sixtyBundle.tasks?.toDoItems.length).toBe(52); // 50 overdue + 1 today + 1 tomorrow!

    // Correction 11: Completing task from cut Home list preserves description & linkedRecords
    const taskToComplete = sixtyBundle.tasks!.toDoItems.find((t) => t.id === 'T-DUE-TODAY')!;
    const saveRes = await runAs('P-000002', ['fee_earner'], false, () =>
      saveTaskRecord(
        {
          id: taskToComplete.id,
          title: taskToComplete.title,
          description: taskToComplete.description,
          taskTypeId: taskToComplete.taskTypeId,
          priorityId: taskToComplete.priorityId,
          dueAt: taskToComplete.dueAt,
          assignedTeamId: taskToComplete.assignedTeamId,
          assignedPersonId: taskToComplete.assignedPersonId,
          linkedRecords: taskToComplete.linkedRecords,
          status: 'Done',
        },
        'P-000002',
      ),
    );
    expect(saveRes.error).toBeUndefined();
    expect(saveRes.task?.status).toBe('Done');
    const persisted = await taskRepo.getTaskById<Task>(ctx, 'T-DUE-TODAY', {
      includeRestricted: true,
    });
    expect(persisted?.status).toBe('Done');
    expect(persisted?.description).toBe('Today desc');
    expect(persisted?.linkedRecords).toEqual([{ recordType: 'matter', recordId: matter.id }]);

    // Correction 13: Viewer without register:view gets canOpenRegister: false & ALL 55 pending sign-offs batched
    await regRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        `DELETE FROM public.register_records WHERE tenant_id = $1 AND register_type_key = 'sign_off'`,
        [ctx.tenantId],
      );
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           owner_id, row_version, created_by_id, created_at, updated_by_id, updated_at, field_values_json
         )
         SELECT $1, 'SO-BATCH-' || lpad(g::text, 2, '0'), 'sign_off', 'SO-B-' || g, 'Batch Sign-Off ' || g, 'pending_approval',
                'P-000001', 1, 'P-000001', NOW() - ((g) || ' minutes')::interval, 'P-000001', NOW(), '{}'::jsonb
         FROM generate_series(1, 55) g`,
        [ctx.tenantId],
      );
    });

    const partnerNeeds = resolveHomeRoleDataNeeds(
      {
        roles: createDefaultRoleConfigs(),
        firmSettings: {
          demoMode: false,
          workingDayPaceHours: 7,
          wipAgeThresholdDays: 90,
          debtOverdueThresholdDays: 60,
          callbackSlaOverdueMinutes: 120,
        },
        lastViewingRoleByUserId: {},
        updatedAt: FIXED_NOW_ISO,
        updatedById: 'P-000004',
      },
      'partner',
    );
    const noRegBundle = await loadHomeBoundedBundle({
      ctx,
      currentUserId: 'P-000001',
      currentUser: { id: 'P-000001', supportsIds: [] },
      effectiveWorkPerson: { id: 'P-000001', supportsIds: [] },
      currentUserRoles: ['partner'],
      currentUserPermissions: [] as PermissionKey[],
      hasRestrictedMatterAccess: true,
      canViewCdd: false,
      activeStatusIds: [],
      teams: [],
      values: [],
      registerTypes: [],
      activeRoleKey: 'partner',
      roleDataNeeds: partnerNeeds,
      nowIso: FIXED_NOW_ISO,
    });
    expect(noRegBundle.signOffs?.canOpenRegister).toBe(false);
    expect(noRegBundle.signOffs?.totalCount).toBe(55);
    expect(noRegBundle.signOffs?.items.length).toBe(55);

    // R1054 (Correction 8): pending HRO older than 200 newer register records appears on Home
    // (`loadHomePageData`), is counted, and `linkedMatters` includes visible linked matter while
    // omitting a barred linked matter.
    const barrierRepo = new TenantInformationBarrierRepository();
    const visibleMatters = await matterRepo.listVisibleMatters<Matter>(ctx, {
      viewerId: 'P-000001',
      hasRestrictedMatterAccess: true,
      limit: 2,
    });
    const openHroMatter = visibleMatters[0]!;
    const barredHroMatter = visibleMatters[1] ?? openHroMatter;
    await barrierRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        `INSERT INTO public.information_barriers (
           tenant_id, id, name, reason, status, source_kind,
           approved_by_person_id, approved_at, created_by_person_id, updated_by_person_id, created_at
         ) VALUES ($1, 'BR-HRO-MAT', 'HRO barrier', 'Test', 'active', 'manual', 'P-000003', NOW(), 'P-000003', 'P-000003', NOW())`,
        [ctx.tenantId],
      );
      await tx.query(
        `INSERT INTO public.information_barrier_targets (tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at)
         VALUES ($1, 'BR-HRO-MAT', 'matter', $2, 'P-000003', NOW())`,
        [ctx.tenantId, barredHroMatter.id],
      );
      await tx.query(
        `INSERT INTO public.information_barrier_principals (tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at)
         VALUES ($1, 'BR-HRO-MAT', 'P-000003', 'allow', 'P-000003', NOW())`,
        [ctx.tenantId],
      );
    });
    await regRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, row_version, created_by_id, created_at, updated_by_id, updated_at, field_values_json
         ) VALUES
         ($1, 'HRO-HOME-OLD', 'high_risk_opening', 'HRO-HOME-1', 'Old Visible HRO', 'pending_partner', $2, 'P-000002', 1, 'P-000002', NOW() - interval '300 days', 'P-000002', NOW() - interval '300 days', '{}'::jsonb),
         ($1, 'HRO-HOME-BARRED', 'high_risk_opening', 'HRO-HOME-2', 'Barred HRO', 'pending_partner', $3, 'P-000002', 1, 'P-000002', NOW() - interval '300 days', 'P-000002', NOW() - interval '300 days', '{}'::jsonb)`,
        [ctx.tenantId, openHroMatter.id, barredHroMatter.id],
      );
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, row_version, created_by_id, created_at, updated_by_id, updated_at, field_values_json
         )
         SELECT $1, 'RR-HOME-FILL-' || lpad(g::text, 3, '0'), 'undertaking', 'UND-H-' || g, 'Filler ' || g, 'open',
                $2, 'P-000002', 1, 'P-000002', NOW() - ((g) || ' minutes')::interval, 'P-000002', NOW() - ((g) || ' minutes')::interval, '{}'::jsonb
         FROM generate_series(1, 220) g`,
        [ctx.tenantId, openHroMatter.id],
      );
    });
    const partnerHomeWithHro = await runAs('P-000001', ['partner'], false, () =>
      loadHomePageData('P-000001', undefined, { nowIso: FIXED_NOW_ISO }),
    );
    expect(partnerHomeWithHro.homeBoundedData.pendingHro?.items.some((r) => r.id === 'HRO-HOME-OLD')).toBe(true);
    expect(partnerHomeWithHro.homeBoundedData.pendingHro?.items.some((r) => r.id === 'HRO-HOME-BARRED')).toBe(false);
    expect(partnerHomeWithHro.homeBoundedData.pendingHro?.linkedMatters.some((m) => m.id === openHroMatter.id)).toBe(true);
    expect(partnerHomeWithHro.homeBoundedData.pendingHro?.linkedMatters.some((m) => m.id === barredHroMatter.id)).toBe(false);
    expect(partnerHomeWithHro.homeBoundedData.pendingHro?.totalCount).toBe(
      partnerHomeWithHro.homeBoundedData.pendingHro?.items.length,
    );
  }, 60_000);

  it('Correction 12 & 15 & Rule 9: preserves finance client links, uses 1 DB connection in loadHomeBoundedBundle, and enforces two-tenant isolation & forged claim rejection', async () => {
    const ctxA = testTenantCtx('P-000001');
    const ctxB = testSecondTenantContext('fictional-chambers-uk');
    const pmsRepo = new TenantPmsRepository();
    const partyRepo = new TenantPartyRepository();

    // Verify finance client link hydration (`clientHrefForCode` target present in `people`/`organisations` when visible)
    const links = await pmsRepo.listPmsLinks(ctxA);
    const orgLink = links.find((l) => l.entityType === 'organisation');
    if (orgLink) {
      const org = await partyRepo.getOrganisationById<Organisation>(ctxA, orgLink.onesquaredId, {
        viewerId: 'P-000001',
      });
      if (org) {
        const finData = await runAs('P-000009', ['finance'], false, () =>
          loadHomePageData('P-000009', undefined, { nowIso: FIXED_NOW_ISO }),
        );
        // Any org referenced by aged debt invoices must be hydrated (or omitted only if barred)
        const referencedCodes = new Set(
          (finData.matterFinance?.pmsAgedDebt ?? []).map((i) => i.client_code).filter(Boolean),
        );
        for (const l of links) {
          if (l.entityType === 'organisation' && referencedCodes.has(l.pmsCode)) {
            expect(finData.organisations.some((o) => o.id === l.onesquaredId)).toBe(true);
          }
        }
      }
    }

    // Rule 9: Tenant B cannot see Tenant A's Home data
    const homeB = await loadHomeBoundedBundle({
      ctx: ctxB,
      currentUserId: 'P-000001',
      currentUser: { id: 'P-000001', supportsIds: [] },
      effectiveWorkPerson: { id: 'P-000001', supportsIds: [] },
      currentUserRoles: ['partner'],
      currentUserPermissions: ['register:view'],
      hasRestrictedMatterAccess: true,
      canViewCdd: false,
      activeStatusIds: [],
      teams: [],
      values: [],
      registerTypes: [],
      activeRoleKey: 'partner',
      roleDataNeeds: resolveHomeRoleDataNeeds(
        {
          roles: createDefaultRoleConfigs(),
          firmSettings: {
            demoMode: false,
            workingDayPaceHours: 7,
            wipAgeThresholdDays: 90,
            debtOverdueThresholdDays: 60,
            callbackSlaOverdueMinutes: 120,
          },
          lastViewingRoleByUserId: {},
          updatedAt: FIXED_NOW_ISO,
          updatedById: 'P-000004',
        },
        'partner',
      ),
      nowIso: FIXED_NOW_ISO,
    });
    expect(homeB.tasks?.summary.allOpenCount).toBe(0);
    expect(homeB.enquiries?.metrics.totalCount).toBe(0);
    expect(homeB.signOffs?.totalCount).toBe(0);

    // Forged tenant claim rejected
    await expect(
      loadHomeBoundedBundle({
        ctx: {
          ...ctxA,
          tenantId: 'forged-tenant-s204b1',
          postgresDatabaseName: 'pg_tenant_forged_tenant_s204b1_test',
        },
        currentUserId: 'P-000001',
        currentUser: { id: 'P-000001', supportsIds: [] },
        effectiveWorkPerson: { id: 'P-000001', supportsIds: [] },
        currentUserRoles: ['partner'],
        currentUserPermissions: ['register:view'],
        hasRestrictedMatterAccess: false,
        canViewCdd: false,
        activeStatusIds: [],
        teams: [],
        values: [],
        registerTypes: [],
        activeRoleKey: 'partner',
        roleDataNeeds: resolveHomeRoleDataNeeds(
          {
            roles: createDefaultRoleConfigs(),
            firmSettings: {
              demoMode: false,
              workingDayPaceHours: 7,
              wipAgeThresholdDays: 90,
              debtOverdueThresholdDays: 60,
              callbackSlaOverdueMinutes: 120,
            },
            lastViewingRoleByUserId: {},
            updatedAt: FIXED_NOW_ISO,
            updatedById: 'P-000004',
          },
          'partner',
        ),
        nowIso: FIXED_NOW_ISO,
      }),
    ).rejects.toThrow();

    // Verify strictly 1 DB connection/transaction acquired for loadHomeBoundedBundle (0 nested connections)
    const txAls = new AsyncLocalStorage<{ count: number; nested: number; depth: number }>();
    const origReadTx = TenantScopedRepository.prototype.withTenantReadTransaction;
    const origProto = TenantScopedRepository.prototype as unknown as {
      withTenantReadTransaction: (...a: unknown[]) => Promise<unknown>;
    };
    origProto.withTenantReadTransaction = async function patchedReadTx(
      this: TenantScopedRepository,
      ...args: unknown[]
    ) {
      const store = txAls.getStore();
      if (!store) {
        return (origReadTx as (...a: unknown[]) => Promise<unknown>).apply(this, args);
      }
      if (store.depth === 0) {
        store.count += 1;
      } else {
        store.nested += 1;
      }
      store.depth += 1;
      try {
        return await (origReadTx as (...a: unknown[]) => Promise<unknown>).apply(this, args);
      } finally {
        store.depth -= 1;
      }
    };
    try {
      const counter = { count: 0, nested: 0, depth: 0 };
      const nestedBefore = getNestedConnectionAcquisitions().length;
      await txAls.run(counter, () =>
        loadHomeBoundedBundle({
          ctx: ctxA,
          currentUserId: 'P-000001',
          currentUser: { id: 'P-000001', supportsIds: [] },
          effectiveWorkPerson: { id: 'P-000001', supportsIds: [] },
          currentUserRoles: ['partner'],
          currentUserPermissions: ['register:view'],
          hasRestrictedMatterAccess: true,
          canViewCdd: false,
          activeStatusIds: [],
          teams: [],
          values: [],
          registerTypes: [],
          activeRoleKey: 'partner',
          roleDataNeeds: resolveHomeRoleDataNeeds(
            {
              roles: createDefaultRoleConfigs(),
              firmSettings: {
                demoMode: false,
                workingDayPaceHours: 7,
                wipAgeThresholdDays: 90,
                debtOverdueThresholdDays: 60,
                callbackSlaOverdueMinutes: 120,
              },
              lastViewingRoleByUserId: {},
              updatedAt: FIXED_NOW_ISO,
              updatedById: 'P-000004',
            },
            'partner',
          ),
          nowIso: FIXED_NOW_ISO,
        }),
      );
      expect(counter.count).toBe(1);
      expect(counter.nested).toBeGreaterThanOrEqual(1);
      expect(getNestedConnectionAcquisitions().length - nestedBefore).toBe(0);
    } finally {
      origProto.withTenantReadTransaction = origReadTx as (...a: unknown[]) => Promise<unknown>;
    }
  }, 60_000);

  it('R1057: linked pages include team-less supported-FE tasks and team-assigned key-date enquiries', async () => {
    const adminCtx = testTenantCtx('P-000004');
    const taskRepo = new TenantTaskWorkflowRepository();
    const intakeRepo = new TenantIntakeQuoteRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const teams = await hrRepo.listAllTeams<Team>(adminCtx);
    const feTeam = teams.find((t) => t.active && t.memberIds.includes('P-000002')) ?? teams[0]!;

    // Team-less task assigned to supported fee earner P-000002 (supported by P-000010)
    await taskRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, description, status,
           task_type_id, priority_id, due_at, assigned_team_id, assigned_person_id,
           created_by_id, updated_by_id, created_at, updated_at,
           assigned_person_ids_json, linked_records_json, comments_json, checklist_json, profile_json
         ) VALUES (
           $1, 'T-R1057-NOTEAM', 'T-R1057', 'Supported FE no-team task', 'Check', 'To do',
           'task_type.general', 'task_priority.normal', '2026-12-31', NULL, 'P-000002',
           'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb
         )`,
        [adminCtx.tenantId],
      );
    });

    const lsAllPage = await runAs('P-000010', ['legal_secretary'], false, () =>
      loadTasksListPageData('P-000010', { tab: 'all', pageSize: 200 }),
    );
    const lsTeamPage = await runAs('P-000010', ['legal_secretary'], false, () =>
      loadTasksListPageData('P-000010', { tab: 'team', pageSize: 200 }),
    );
    expect(lsAllPage.tasks.some((t) => t.id === 'T-R1057-NOTEAM')).toBe(true);
    expect(lsTeamPage.tasks.some((t) => t.id === 'T-R1057-NOTEAM')).toBe(false);

    // Team-assigned open enquiry with keyDate (assigned_to_id = NULL)
    await intakeRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(
        `INSERT INTO public.enquiries (
           tenant_id, id, reference, status, first_name, last_name,
           channel_id, practice_area_id, assigned_team_id, assigned_to_id,
           created_by_id, taken_by_id, received_at, first_contact_due_at,
           contact_log_json, profile_json
         ) VALUES (
           $1, 'E-R1057-TEAMKD', 'ENQ-R1057', 'New', 'Team', 'KeyDate',
           'enquiry_channel.website', $3, $2, NULL,
           'P-000001', 'P-000001', '2026-12-20T10:00:00Z', '2026-12-31T10:00:00Z',
           '[]'::jsonb, '{"keyDate":"2026-12-31","keyDateLabel":"Team deadline"}'::jsonb
         )`,
        [adminCtx.tenantId, feTeam.id, feTeam.practiceAreaIds[0] ?? 'work_type.employment_and_hr'],
      );
    });

    const feOpenEnqs = await runAs('P-000002', ['fee_earner'], false, () =>
      loadEnquiriesListPageData('P-000002', { tab: 'open', pageSize: 200 }),
    );
    const feMineEnqs = await runAs('P-000002', ['fee_earner'], false, () =>
      loadEnquiriesListPageData('P-000002', { tab: 'mine', pageSize: 200 }),
    );
    expect(feOpenEnqs.enquiries.some((e) => e.id === 'E-R1057-TEAMKD')).toBe(true);
    expect(feMineEnqs.enquiries.some((e) => e.id === 'E-R1057-TEAMKD')).toBe(false);
  }, 60_000);
});
