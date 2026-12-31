import { beforeEach, describe, expect, it } from 'vitest';
import {
  TenantCatalogueRepository,
  TenantHrAndRbacRepository,
  TenantIntakeQuoteRepository,
  TenantMatterRepository,
  TenantRegisterRepository,
  TenantTaskWorkflowRepository,
} from '@platform/core';
import {
  createDefaultRoleConfigs,
  resolveHomeRoleDataNeeds,
} from '@/domain/homeConfig';
import type { ChoiceValue, Matter, Team } from '@/domain/types';
import { loadHomeBoundedBundle } from '@/server/homeQueryServices';
import { resetAllDemoData } from '@/server/services';
import { testTenantCtx } from '@/server/testSupport/auditTestSupport';
import {
  testDataResetContext,
  testSecondTenantContext,
} from '@/test/testTenantContexts';

function makeTenantBCtx() {
  return testSecondTenantContext('fictional-chambers-uk');
}

describe('S2-04b-1: Bounded Home repository helpers, aggregates & readers', () => {
  beforeEach(async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
  });

  it('handles awkward task data (blank/invalid due_at, day-7 timestamp, profile_json fallback) with COLLATABLE C parity', async () => {
    const ctx = testTenantCtx('P-000001');
    const taskRepo = new TenantTaskWorkflowRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const catRepo = new TenantCatalogueRepository();
    const teams = await hrRepo.listAllTeams<Team>(ctx);
    const teamId = teams[0]!.id;
    const values = await catRepo.listAllChoiceValues<ChoiceValue>(ctx);
    const conflictTypeId =
      values.find((v) => v.listKey === 'task_type' && v.meta?.systemKey === 'conflict_check')?.id ??
      'task_type.conflict_check';

    await taskRepo.withTenantTransaction(ctx, async (tx) => {
      // Clear any seeded tasks so counts are exact
      await tx.query('DELETE FROM public.task_linked_records WHERE tenant_id = $1', [ctx.tenantId]);
      await tx.query('DELETE FROM public.tasks WHERE tenant_id = $1', [ctx.tenantId]);

      await tx.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, description, status,
           task_type_id, priority_id, due_at, assigned_team_id, assigned_person_id,
           created_by_id, updated_by_id, created_at, updated_at,
           assigned_person_ids_json, linked_records_json, comments_json, checklist_json, profile_json
         ) VALUES
         ($1, 'T-BLANK', 'T-1', 'Blank due date', '', 'To do', $3, 'task_priority.normal', NULL, $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-INVALID', 'T-2', 'Invalid due date', '', 'To do', $3, 'task_priority.normal', 'not-a-date', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-PROFILE-DUE', 'T-3', 'Profile JSON due', '', 'To do', $3, 'task_priority.high', NULL, $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{"dueAt":"2026-12-31"}'::jsonb),
         ($1, 'T-DAY7-TIME', 'T-4', 'Day 7 with timestamp', '', 'To do', $3, 'task_priority.normal', '2027-01-07T09:00:00Z', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-DAY7-DATE', 'T-5', 'Day 7 date-only', '', 'To do', $3, 'task_priority.normal', '2027-01-07', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-WAITING', 'T-6', 'Waiting task', '', 'Waiting', 'task_type.general', 'task_priority.normal', '2027-01-01', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb)`,
        [ctx.tenantId, teamId, conflictTypeId],
      );
    });

    const bundle = await taskRepo.getHomeTasksBundle(ctx, 'P-000002', {
      activeRoleKey: 'fee_earner',
      todayIso: '2026-12-31',
      tomorrowIso: '2027-01-01',
      next7DaysIso: '2027-01-07',
      ownPersonIds: ['P-000002'],
      effectiveWorkPersonId: 'P-000002',
      supportedFeeEarnerIds: [],
      myTeamIds: [teamId],
      wantToDoList: true,
      wantMyTasksToday: true,
      wantWaiting: true,
      wantWorkload: true,
      toDoLimitPerBucket: 50,
    });
    // Blank '' < '2026-12-31' counts as overdue; 'not-a-date' > '2026-12-31' is NOT overdue
    expect(bundle.summary.ownOpenCount).toBe(6);
    expect(bundle.summary.ownOverdueCount).toBe(1);
    expect(bundle.summary.ownDueTodayCount).toBe(1);
    expect(bundle.summary.ownToDoTomorrowCount).toBe(1);
    expect(bundle.summary.waitingOnClientCount).toBe(1);
    expect(bundle.waitingOnClientItems.map((t) => t.id)).toEqual(['T-WAITING']);
    expect(bundle.myTasksTodayItems.length).toBe(6);
    expect(bundle.workloadRows.find((r) => r.personId === 'P-000002')).toEqual({
      personId: 'P-000002',
      openCount: 6,
      overdueCount: 1,
    });

    // Compliance tasks: full-text comparison excludes '2027-01-07T09:00:00Z' from <= '2027-01-07'
    const compBundle = await taskRepo.getHomeTasksBundle(ctx, 'P-000003', {
      hasRestrictedMatterAccess: true,
      activeRoleKey: 'risk_compliance',
      todayIso: '2026-12-31',
      tomorrowIso: '2027-01-01',
      next7DaysIso: '2027-01-07',
      ownPersonIds: ['P-000003'],
      effectiveWorkPersonId: 'P-000003',
      supportedFeeEarnerIds: [],
      myTeamIds: [teamId],
      wantCompliance: true,
      complianceTaskTypeIds: [conflictTypeId],
    });
    const row = compBundle.complianceRows.find((r) => r.teamId === teamId)!;
    expect(row.overdueCount).toBe(1); // T-BLANK only
    expect(row.dueThisWeekCount).toBe(2); // T-PROFILE-DUE ('2026-12-31') and T-DAY7-DATE ('2027-01-07'), NOT T-DAY7-TIME!

    // To Do buckets: T-BLANK in overdue, T-PROFILE-DUE in today, T-WAITING in tomorrow
    expect(bundle.toDoScope).toBe('own');
    expect(bundle.toDoItems.map((t) => t.id).sort()).toEqual(['T-BLANK', 'T-PROFILE-DUE', 'T-WAITING']);
  }, 30_000);

  it('handles awkward enquiry data (profile_json-only fields, non-array contact_log_json, drafts, GMT/BST boundaries)', async () => {
    const ctx = testTenantCtx('P-000001');
    const intakeRepo = new TenantIntakeQuoteRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const teams = await hrRepo.listAllTeams<Team>(ctx);
    const teamId = teams[0]!.id;

    await intakeRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query('DELETE FROM public.enquiries WHERE tenant_id = $1', [ctx.tenantId]);
      await tx.query(
        `INSERT INTO public.enquiries (
           tenant_id, id, reference, status, first_name, last_name,
           channel_id, practice_area_id, assigned_team_id, assigned_to_id,
           created_by_id, taken_by_id, received_at, first_contact_due_at,
           contact_log_json, profile_json
         ) VALUES
         -- Draft owned by P-000002 (open, visible to P-000002)
         ($1, 'E-DRAFT', 'ENQ-D', 'Draft', 'Draft', 'One', 'ch.web', 'pa.1', $2, 'P-000002', 'P-000002', 'P-000002', '2026-12-15T12:00:00Z', NULL, '[]'::jsonb, '{}'::jsonb),
         -- Non-array contact_log_json must NOT break jsonb_array_length
         ($1, 'E-BADLOG', 'ENQ-B', 'New', 'Bad', 'Log', 'ch.web', 'pa.1', $2, 'P-000002', 'P-000002', 'P-000002', '2026-12-15T12:00:00Z', '2026-12-31T10:00:00Z', '{"not":"an-array"}'::jsonb, '{}'::jsonb),
         -- GMT boundary: received 2026-12-31T23:30Z (still Dec 2026 in Europe/London)
         ($1, 'E-GMT-DEC', 'ENQ-GD', 'New', 'Gmt', 'Dec', 'ch.web', 'pa.1', $2, NULL, 'P-000002', 'P-000002', '2026-12-31T23:30:00Z', NULL, '[]'::jsonb, '{}'::jsonb),
         -- GMT boundary: received 2027-01-01T00:30Z (Jan 2027 in Europe/London)
         ($1, 'E-GMT-JAN', 'ENQ-GJ', 'New', 'Gmt', 'Jan', 'ch.web', 'pa.1', $2, NULL, 'P-000002', 'P-000002', '2027-01-01T00:30:00Z', NULL, '[]'::jsonb, '{}'::jsonb),
         -- BST boundary: received 2026-06-30T22:30Z (23:30 BST = Jun 30), vs 23:30Z (00:30 BST = Jul 1!)
         ($1, 'E-BST-JUN', 'ENQ-BJ', 'New', 'Bst', 'Jun', 'ch.ref', 'pa.1', $2, NULL, 'P-000002', 'P-000002', '2026-06-30T22:30:00Z', NULL, '[]'::jsonb, '{}'::jsonb),
         ($1, 'E-BST-JUL', 'ENQ-BJL', 'Converted', 'Bst', 'Jul', 'ch.ref', 'pa.1', $2, NULL, 'P-000002', 'P-000002', '2026-06-30T23:30:00Z', NULL, '[]'::jsonb, '{}'::jsonb),
         -- Profile-only keyDate and nextActionDate (even with contact log present, overdue nextActionDate counts!)
         ($1, 'E-PROF', 'ENQ-P', 'In contact', 'Prof', 'Only', 'ch.web', 'pa.1', $2, 'P-000002', 'P-000002', 'P-000002', '2026-12-10T10:00:00Z', NULL, '[{"at":"2026-12-10T11:00:00Z"}]'::jsonb, '{"keyDate":"2026-12-31","keyDateLabel":"Deadline","nextActionDate":"2026-12-30","receivedAt":"2026-12-12T10:00:00Z"}'::jsonb)`,
        [ctx.tenantId, teamId],
      );
    });

    const decBundle = await intakeRepo.getHomeEnquiriesBundle(ctx, 'P-000002', {
      timeZone: 'Europe/London',
      nowIso: '2026-12-31T12:00:00.000Z',
      todayIso: '2026-12-31',
      tomorrowIso: '2027-01-01',
      currentMonthKey: '2026-12',
      ownPersonIds: ['P-000002'],
      relevantPersonIds: ['P-000002'],
      myTeamIds: [teamId],
      myPracticeAreaIds: ['pa.1'],
      includeDashboardMetrics: true,
      includePersonalQueues: true,
      includeSlaMetrics: true,
      includePartnerMetrics: true,
      includeToDoKeyDates: true,
      wantToDoList: true,
      wantMyOpenList: true,
      wantCallbackSlaList: true,
    });
    expect(decBundle.metrics.monthReceivedCount).toBe(4); // E-DRAFT, E-BADLOG, E-GMT-DEC, E-PROF
    expect(decBundle.metrics.openCount).toBe(6); // includes E-DRAFT, excludes E-BST-JUL
    expect(decBundle.metrics.callbacksDueTodayCount).toBe(1); // E-BADLOG
    expect(decBundle.metrics.overdueCallbacksCount).toBe(2); // E-BADLOG (firstContactDueAt < now) + E-PROF (nextActionDate < today even with contactLog!)
    expect(decBundle.metrics.personalKeyDateTodayCount).toBe(1); // E-PROF
    expect(decBundle.toDoScope).toBe('personal');
    expect(decBundle.toDoItems.map((e) => e.id)).toEqual(['E-PROF']);
    expect(decBundle.myOpenItems.map((e) => e.id).sort()).toEqual(['E-BADLOG', 'E-DRAFT', 'E-PROF']);
    expect(decBundle.callbackSlaItems.length).toBe(6);

    const julBundle = await intakeRepo.getHomeEnquiriesBundle(ctx, 'P-000002', {
      timeZone: 'Europe/London',
      nowIso: '2026-07-01T12:00:00.000Z',
      todayIso: '2026-07-01',
      tomorrowIso: '2026-07-02',
      currentMonthKey: '2026-07',
      ownPersonIds: ['P-000002'],
      relevantPersonIds: ['P-000002'],
      myTeamIds: [teamId],
      myPracticeAreaIds: ['pa.1'],
      includeDashboardMetrics: true,
      includePersonalQueues: true,
    });
    expect(julBundle.metrics.monthReceivedCount).toBe(1); // E-BST-JUL only (23:30 UTC on Jun 30 = 00:30 BST Jul 1!)
    expect(julBundle.metrics.monthConvertedCount).toBe(1);

    const junBundle = await intakeRepo.getHomeEnquiriesBundle(ctx, 'P-000002', {
      timeZone: 'Europe/London',
      nowIso: '2026-06-30T23:00:00.000Z',
      todayIso: '2026-06-30',
      tomorrowIso: '2026-07-01',
      currentMonthKey: '2026-06',
      ownPersonIds: ['P-000002'],
      relevantPersonIds: ['P-000002'],
      myTeamIds: [teamId],
      myPracticeAreaIds: ['pa.1'],
      wantReferralSources: true,
    });
    expect(junBundle.referralSources).toHaveLength(1);
    expect(junBundle.referralSources[0]?.channelId).toBe('ch.ref');
    expect(junBundle.referralSources[0]?.count).toBe(1); // E-BST-JUN only!
  }, 30_000);

  it('respects legacySignOffStatus precedence over register_records.status for sign-offs (Correction 7)', async () => {
    const ctx = testTenantCtx('P-000001');
    const taskRepo = new TenantTaskWorkflowRepository();

    await taskRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        `DELETE FROM public.register_records WHERE tenant_id = $1 AND register_type_key = 'sign_off'`,
        [ctx.tenantId],
      );
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           owner_id, row_version, created_by_id, created_at, updated_by_id, updated_at, field_values_json
         ) VALUES
         -- pending_approval overridden by legacySignOffStatus = 'Approved' -> MUST BE EXCLUDED
         ($1, 'SO-OVR-APP', 'sign_off', 'SO-1', 'Overridden Approved', 'pending_approval', 'P-000001', 1, 'P-000001', NOW() - interval '3 days', 'P-000001', NOW(), '{"legacySignOffStatus":"Approved"}'::jsonb),
         -- approved overridden by legacySignOffStatus = 'Pending' -> MUST BE INCLUDED (oldest!)
         ($1, 'SO-OVR-PND', 'sign_off', 'SO-2', 'Overridden Pending', 'approved', 'P-000001', 1, 'P-000001', NOW() - interval '2 days', 'P-000001', NOW(), '{"legacySignOffStatus":"Pending"}'::jsonb),
         -- Normal pending_approval (newer)
         ($1, 'SO-NORM-PND', 'sign_off', 'SO-3', 'Normal Pending', 'pending_approval', 'P-000001', 1, 'P-000001', NOW() - interval '1 day', 'P-000001', NOW(), '{}'::jsonb)`,
        [ctx.tenantId],
      );
    });

    const pending = await taskRepo.listHomePendingSignOffsWithCount(ctx, 'P-000001', {
      hasRestrictedMatterAccess: true,
      limit: 50,
    });
    expect(pending.totalCount).toBe(2);
    // Oldest first (Correction 9)
    expect(pending.items.map((s) => s.id)).toEqual(['SO-OVR-PND', 'SO-NORM-PND']);

    const viaList = await taskRepo.listVisibleSignOffs(ctx, 'P-000001', {
      status: 'Pending',
      hasRestrictedMatterAccess: true,
    });
    expect(viaList.map((s) => s.id).sort()).toEqual(['SO-NORM-PND', 'SO-OVR-PND']);
  }, 30_000);

  it('R1054: listVisiblePendingHroWithCount finds pending HRO older than 200 newer register records and isolates two tenants', async () => {
    const ctxA = testTenantCtx('P-000001');
    const ctxB = makeTenantBCtx();
    const regRepo = new TenantRegisterRepository();
    const matterRepo = new TenantMatterRepository();
    const taskRepo = new TenantTaskWorkflowRepository();
    const intakeRepo = new TenantIntakeQuoteRepository();
    const matterA = (
      await matterRepo.listVisibleMatters<Matter>(ctxA, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 1,
      })
    )[0]!;

    await regRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, row_version, created_by_id, created_at, updated_by_id, updated_at, field_values_json
         ) VALUES (
           $1, 'HRO-OLD-250', 'high_risk_opening', 'HRO-OLD', 'Old Pending HRO', 'pending_partner',
           $2, 'P-000002', 1, 'P-000002', NOW() - interval '300 days', 'P-000002', NOW() - interval '300 days', '{}'::jsonb
         )`,
        [ctxA.tenantId, matterA.id],
      );
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, row_version, created_by_id, created_at, updated_by_id, updated_at, field_values_json
         )
         SELECT
           $1, 'RR-NEWER-' || lpad(g::text, 3, '0'), 'undertaking', 'UND-N-' || g, 'Newer ' || g, 'open',
           $2, 'P-000002', 1, 'P-000002', NOW() - ((g) || ' minutes')::interval, 'P-000002', NOW() - ((g) || ' minutes')::interval, '{}'::jsonb
         FROM generate_series(1, 220) g`,
        [ctxA.tenantId, matterA.id],
      );
    });

    const foundA = await regRepo.listVisiblePendingHroWithCount(ctxA, 'P-000001', {
      statuses: ['pending_partner'],
      hasRestrictedMatterAccess: true,
      limit: 50,
    });
    expect(foundA.items.some((r) => r.id === 'HRO-OLD-250')).toBe(true);
    expect(foundA.totalCount).toBeGreaterThanOrEqual(1);

    // Rule 9: Tenant B cannot see Tenant A's HRO, tasks, enquiries, or sign-offs
    const foundB = await regRepo.listVisiblePendingHroWithCount(ctxB, 'P-000001', {
      statuses: ['pending_partner', 'pending_compliance'],
      hasRestrictedMatterAccess: true,
      limit: 50,
    });
    expect(foundB.items.some((r) => r.id === 'HRO-OLD-250')).toBe(false);

    const tasksB = await taskRepo.getHomeTasksBundle(ctxB, 'P-000001', {
      activeRoleKey: 'partner',
      todayIso: '2026-12-31',
      tomorrowIso: '2027-01-01',
      next7DaysIso: '2027-01-07',
      ownPersonIds: ['P-000001'],
      effectiveWorkPersonId: 'P-000001',
      supportedFeeEarnerIds: [],
      myTeamIds: [],
      wantToDoList: true,
      wantMyTasksToday: true,
      wantLsQueue: true,
      wantWaiting: true,
      wantUnassignedTeam: true,
      wantWorkload: true,
      wantCompliance: true,
      complianceTaskTypeIds: ['task_type.conflict_check'],
    });
    expect(tasksB.summary.allOpenCount).toBe(0);
    expect(tasksB.toDoItems).toEqual([]);
    expect(tasksB.myTasksTodayItems).toEqual([]);
    expect(tasksB.lsQueueItems).toEqual([]);
    expect(tasksB.waitingOnClientItems).toEqual([]);
    expect(tasksB.unassignedTeamItems).toEqual([]);
    expect(tasksB.workloadRows).toEqual([]);
    expect(tasksB.complianceRows).toEqual([]);

    const signOffsB = await taskRepo.listHomePendingSignOffsWithCount(ctxB, 'P-000001', {
      hasRestrictedMatterAccess: true,
    });
    expect(signOffsB.items).toEqual([]);

    const enqB = await intakeRepo.getHomeEnquiriesBundle(ctxB, 'P-000001', {
      timeZone: 'Europe/London',
      nowIso: '2026-12-31T12:00:00.000Z',
      todayIso: '2026-12-31',
      tomorrowIso: '2027-01-01',
      currentMonthKey: '2026-12',
      ownPersonIds: ['P-000001'],
      relevantPersonIds: ['P-000001'],
      myTeamIds: [],
      myPracticeAreaIds: [],
      includeDashboardMetrics: true,
      includePersonalQueues: true,
      includeSlaMetrics: true,
      includePartnerMetrics: true,
      includeToDoKeyDates: true,
      wantReferralSources: true,
      wantToDoList: true,
      wantMyOpenList: true,
      wantTeamUnassignedList: true,
      wantCallbackSlaList: true,
      wantUnassignedList: true,
      wantAwaitingFeList: true,
    });
    expect(enqB.metrics.totalCount).toBe(0);
    expect(enqB.referralSources).toEqual([]);
    expect(enqB.toDoItems).toEqual([]);
    expect(enqB.myOpenItems).toEqual([]);
    expect(enqB.teamUnassignedItems).toEqual([]);
    expect(enqB.callbackSlaItems).toEqual([]);
    expect(enqB.unassignedItems).toEqual([]);
    expect(enqB.awaitingFeItems).toEqual([]);

    // Forged tenant claim rejected (R439: claims Tenant B while targeting Tenant A's database;
    // Tenant B's role has no USAGE on Tenant A's public schema so PostgreSQL fails closed with 42P01
    // without triggering PgBouncer's 15s server_login_retry on a non-existent database)
    const forgedCtx = Object.freeze({
      ...ctxA,
      tenantId: ctxB.tenantId,
    });
    await expect(
      regRepo.listVisiblePendingHroWithCount(forgedCtx, 'P-000001', {
        statuses: ['pending_partner'],
      }),
    ).rejects.toThrow();
    await expect(
      taskRepo.getHomeTasksBundle(forgedCtx, 'P-000001', {
        activeRoleKey: 'partner',
        todayIso: '2026-12-31',
        tomorrowIso: '2027-01-01',
        next7DaysIso: '2027-01-07',
        ownPersonIds: ['P-000001'],
        effectiveWorkPersonId: 'P-000001',
        supportedFeeEarnerIds: [],
        myTeamIds: [],
      }),
    ).rejects.toThrow();
    await expect(
      intakeRepo.getHomeEnquiriesBundle(forgedCtx, 'P-000001', {
        timeZone: 'Europe/London',
        nowIso: '2026-12-31T12:00:00.000Z',
        todayIso: '2026-12-31',
        tomorrowIso: '2027-01-01',
        currentMonthKey: '2026-12',
        ownPersonIds: ['P-000001'],
        relevantPersonIds: ['P-000001'],
        myTeamIds: [],
        myPracticeAreaIds: [],
      }),
    ).rejects.toThrow();
  }, 30_000);

  it('getHomeTasksBundle & getHomeEnquiriesBundle hydrate closed task-linked enquiries and respect profile_json overrides & tenant isolation', async () => {
    const ctxA = testTenantCtx('P-000001');
    const ctxB = makeTenantBCtx();
    const taskRepo = new TenantTaskWorkflowRepository();
    const intakeRepo = new TenantIntakeQuoteRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const teams = await hrRepo.listAllTeams<Team>(ctxA);
    const teamId = teams[0]!.id;

    await intakeRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query('DELETE FROM public.enquiries WHERE tenant_id = $1', [ctxA.tenantId]);
      await tx.query(
        `INSERT INTO public.enquiries (
           tenant_id, id, reference, status, first_name, last_name,
           channel_id, practice_area_id, assigned_team_id, assigned_to_id,
           created_by_id, taken_by_id, received_at, first_contact_due_at,
           contact_log_json, profile_json
         ) VALUES
         ($1, 'E-BND-CLOSED', 'ENQ-BC', 'Converted', 'Closed', 'Linked', 'ch.web', 'pa.1', $2, 'P-000002', 'P-000002', 'P-000002', '2026-12-01T12:00:00Z', '2026-12-02T12:00:00Z', '[{"at":"2026-12-01T15:00:00Z"}]'::jsonb, '{}'::jsonb),
         ($1, 'E-BND-OVR', 'ENQ-BO', 'New', 'Override', 'Profile', 'ch.ref', 'pa.1', $2, 'P-000002', 'P-000002', 'P-000002', '2026-11-15T12:00:00Z', '2026-12-20T12:00:00Z', '[]'::jsonb, '{"receivedAt":"2026-12-10T10:00:00Z","firstContactDueAt":"2026-12-31T10:00:00Z","keyDate":"2026-12-31","keyDateLabel":"Review"}'::jsonb)`,
        [ctxA.tenantId, teamId],
      );
    });

    await taskRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query('DELETE FROM public.task_linked_records WHERE tenant_id = $1', [ctxA.tenantId]);
      await tx.query('DELETE FROM public.tasks WHERE tenant_id = $1', [ctxA.tenantId]);
      await tx.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, description, status,
           task_type_id, priority_id, due_at, assigned_team_id, assigned_person_id,
           created_by_id, updated_by_id, created_at, updated_at,
           assigned_person_ids_json, linked_records_json, comments_json, checklist_json, profile_json
         ) VALUES
         ($1, 'T-BND-1', 'T-B1', 'Task linked to closed enquiry', 'Keep description', 'To do', 'task_type.general', 'task_priority.high', '2026-12-31', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[{"recordType":"enquiry","recordId":"E-BND-CLOSED"}]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb)`,
        [ctxA.tenantId, teamId],
      );
      await tx.query(
        `INSERT INTO public.task_linked_records (tenant_id, task_id, record_type, record_id, sort_order)
         VALUES ($1, 'T-BND-1', 'enquiry', 'E-BND-CLOSED', 0)`,
        [ctxA.tenantId],
      );
    });

    const taskBundle = await taskRepo.getHomeTasksBundle(ctxA, 'P-000002', {
      activeRoleKey: 'fee_earner',
      todayIso: '2026-12-31',
      tomorrowIso: '2027-01-01',
      next7DaysIso: '2027-01-07',
      ownPersonIds: ['P-000002'],
      effectiveWorkPersonId: 'P-000002',
      supportedFeeEarnerIds: [],
      myTeamIds: [teamId],
      wantToDoList: true,
      wantMyTasksToday: true,
      wantWorkload: true,
    });
    expect(taskBundle.summary.ownOpenCount).toBe(1);
    expect(taskBundle.toDoScope).toBe('own');
    expect(taskBundle.toDoItems[0]?.id).toBe('T-BND-1');
    expect(taskBundle.toDoItems[0]?.description).toBe('Keep description');
    expect(taskBundle.toDoItems[0]?.linkedRecords).toEqual([
      { recordType: 'enquiry', recordId: 'E-BND-CLOSED' },
    ]);

    const enqBundle = await intakeRepo.getHomeEnquiriesBundle(ctxA, 'P-000002', {
      timeZone: 'Europe/London',
      nowIso: '2026-12-31T12:00:00.000Z',
      todayIso: '2026-12-31',
      tomorrowIso: '2027-01-01',
      currentMonthKey: '2026-12',
      ownPersonIds: ['P-000002'],
      relevantPersonIds: ['P-000002'],
      myTeamIds: [teamId],
      myPracticeAreaIds: ['pa.1'],
      includeDashboardMetrics: true,
      includePersonalQueues: true,
      includeSlaMetrics: true,
      includePartnerMetrics: true,
      includeToDoKeyDates: true,
      wantReferralSources: true,
      wantToDoList: true,
      wantMyOpenList: true,
      wantCallbackSlaList: true,
      extraTaskLinkedEnquiryIds: ['E-BND-CLOSED'],
    });
    // E-BND-OVR has profile_json.receivedAt in 2026-12 (overrides column 2026-11)
    expect(enqBundle.metrics.monthReceivedCount).toBe(2);
    // E-BND-OVR has profile_json.firstContactDueAt = 2026-12-31T10:00:00Z (overrides 2026-12-20, overdue at 12:00Z, due today)
    expect(enqBundle.metrics.callbacksDueTodayCount).toBe(1);
    expect(enqBundle.metrics.overdueCallbacksCount).toBe(1);
    expect(enqBundle.taskLinkedItems.map((e) => e.id)).toEqual(['E-BND-CLOSED']);
    expect(enqBundle.toDoItems.map((e) => e.id)).toEqual(['E-BND-OVR']);
    expect(enqBundle.referralSources.reduce((s, r) => s + r.count, 0)).toBe(2);

    // Tenant B isolation on bundle methods
    const tasksB = await taskRepo.getHomeTasksBundle(ctxB, 'P-000002', {
      activeRoleKey: 'fee_earner',
      todayIso: '2026-12-31',
      tomorrowIso: '2027-01-01',
      next7DaysIso: '2027-01-07',
      ownPersonIds: ['P-000002'],
      effectiveWorkPersonId: 'P-000002',
      supportedFeeEarnerIds: [],
      myTeamIds: [teamId],
      wantToDoList: true,
    });
    expect(tasksB.summary.allOpenCount).toBe(0);
    expect(tasksB.toDoItems).toEqual([]);

    const enqB = await intakeRepo.getHomeEnquiriesBundle(ctxB, 'P-000002', {
      timeZone: 'Europe/London',
      nowIso: '2026-12-31T12:00:00.000Z',
      todayIso: '2026-12-31',
      tomorrowIso: '2027-01-01',
      currentMonthKey: '2026-12',
      ownPersonIds: ['P-000002'],
      relevantPersonIds: ['P-000002'],
      myTeamIds: [teamId],
      myPracticeAreaIds: ['pa.1'],
      includeDashboardMetrics: true,
      extraTaskLinkedEnquiryIds: ['E-BND-CLOSED'],
    });
    expect(enqB.metrics.totalCount).toBe(0);
    expect(enqB.taskLinkedItems).toEqual([]);
  }, 30_000);

  it('R1058: staff matters stay hidden from non-allow-listed viewers across all four Home queries and loadHomeBoundedBundle', async () => {
    const ctx = testTenantCtx('P-000001');
    const taskRepo = new TenantTaskWorkflowRepository();
    const intakeRepo = new TenantIntakeQuoteRepository();
    const regRepo = new TenantRegisterRepository();
    const matterRepo = new TenantMatterRepository();
    const hrRepo = new TenantHrAndRbacRepository();
    const catRepo = new TenantCatalogueRepository();

    const blockedViewerId = 'P-000002';
    const allowedViewerId = 'P-000001';
    const nowIso = '2026-12-31T12:00:00.000Z';
    const todayIso = '2026-12-31';
    const tomorrowIso = '2027-01-01';
    const next7DaysIso = '2027-01-07';
    const currentMonthKey = '2026-12';

    const [teams, values, baseMatters] = await Promise.all([
      hrRepo.listAllTeams<Team>(ctx),
      catRepo.listAllChoiceValues<ChoiceValue>(ctx),
      matterRepo.listVisibleMatters<Matter>(ctx, {
        viewerId: allowedViewerId,
        hasRestrictedMatterAccess: true,
        limit: 1,
      }),
    ]);
    const baseMatter = baseMatters[0]!;
    const blockedTeamIds = teams
      .filter(
        (t) =>
          t.active &&
          (t.memberIds.includes(blockedViewerId) || t.leadIds.includes(blockedViewerId)),
      )
      .map((t) => t.id);
    const teamId = blockedTeamIds[0] ?? teams[0]!.id;
    const conflictTypeId =
      values.find((v) => v.listKey === 'task_type' && v.meta?.systemKey === 'conflict_check')
        ?.id ?? 'task_type.conflict_check';

    const makeTaskOpts = (ownIds: string[], effectiveId: string) => ({
      activeRoleKey: 'partner',
      todayIso,
      tomorrowIso,
      next7DaysIso,
      ownPersonIds: ownIds,
      effectiveWorkPersonId: effectiveId,
      supportedFeeEarnerIds: [],
      myTeamIds: blockedTeamIds.length > 0 ? blockedTeamIds : [teamId],
      hasRestrictedMatterAccess: false,
      wantToDoList: true,
      wantMyTasksToday: true,
      wantLsQueue: true,
      wantWaiting: true,
      wantUnassignedTeam: true,
      wantWorkload: true,
      wantCompliance: true,
      complianceTaskTypeIds: [conflictTypeId],
    });
    const makeEnqOpts = (ownIds: string[], relevantIds: string[], extraIds?: string[]) => ({
      timeZone: 'Europe/London',
      nowIso,
      todayIso,
      tomorrowIso,
      currentMonthKey,
      ownPersonIds: ownIds,
      relevantPersonIds: relevantIds,
      myTeamIds: [teamId],
      myPracticeAreaIds: [baseMatter.practiceAreaId],
      hasRestrictedMatterAccess: false,
      includeDashboardMetrics: true,
      includePersonalQueues: true,
      includeSlaMetrics: true,
      includePartnerMetrics: true,
      includeToDoKeyDates: true,
      wantReferralSources: true,
      wantToDoList: true,
      wantMyOpenList: true,
      wantTeamUnassignedList: true,
      wantCallbackSlaList: true,
      wantUnassignedList: true,
      wantAwaitingFeList: true,
      extraTaskLinkedEnquiryIds: extraIds,
    });

    // Baseline for blocked viewer BEFORE adding staff matter & linked records
    const [beforeTasks, beforeEnq, beforeSignOffs, beforeHro] = await Promise.all([
      taskRepo.getHomeTasksBundle(
        ctx,
        blockedViewerId,
        makeTaskOpts([blockedViewerId], blockedViewerId),
      ),
      intakeRepo.getHomeEnquiriesBundle(
        ctx,
        blockedViewerId,
        makeEnqOpts([blockedViewerId], [blockedViewerId]),
      ),
      taskRepo.listHomePendingSignOffsWithCount(ctx, blockedViewerId, {
        hasRestrictedMatterAccess: false,
        limit: 50,
      }),
      regRepo.listVisiblePendingHroWithCount(ctx, blockedViewerId, {
        statuses: ['pending_partner'],
        hasRestrictedMatterAccess: false,
        limit: 50,
      }),
    ]);

    // Insert staff matter (NO information barrier) + linked enquiry, tasks, sign-off and HRO
    await matterRepo.withTenantTransaction(ctx, async (tx) => {
      await tx.query(
        `INSERT INTO public.matters (
           tenant_id, id, row_version, matter_number, title, client_type, client_id,
           practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
           responsible_partner_id, responsible_fee_earner_id, team_id,
           risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
           engagement_letter_status, created_at, updated_at,
           additional_client_ids_json, restricted_access_user_ids_json,
           fields_json, custom_fields_json, opening_record_json, milestones_json
         )
         SELECT
           tenant_id, 'MAT-R1058-STAFF', 1, 'STF-1058', 'Staff Restricted Matter', client_type, client_id,
           practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
           'P-000001', 'P-000002', $3,
           risk_rating_id, 'Cleared', TRUE, FALSE,
           'Signed & returned', NOW(), NOW(),
           '[]'::jsonb, '["P-000001"]'::jsonb,
           '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
         FROM public.matters
         WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, baseMatter.id, teamId],
      );

      await tx.query(
        `INSERT INTO public.enquiries (
           tenant_id, id, reference, status, first_name, last_name,
           channel_id, practice_area_id, assigned_team_id, assigned_to_id,
           created_by_id, taken_by_id, converted_matter_id,
           received_at, first_contact_due_at, contact_log_json, profile_json
         ) VALUES (
           $1, 'E-R1058-STAFF', 'ENQ-1058', 'New', 'Staff', 'Enquiry',
           'enquiry_channel.website', $2, $3, 'P-000002',
           'P-000001', 'P-000001', 'MAT-R1058-STAFF',
           '2026-12-20T10:00:00Z', '2026-12-25T10:00:00Z', '[]'::jsonb,
           '{"keyDate":"2026-12-28","keyDateLabel":"Staff enquiry key date"}'::jsonb
         )`,
        [ctx.tenantId, baseMatter.practiceAreaId, teamId],
      );

      await tx.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, description, status,
           task_type_id, priority_id, due_at, assigned_team_id, assigned_person_id,
           created_by_id, updated_by_id, created_at, updated_at,
           assigned_person_ids_json, linked_records_json, comments_json, checklist_json, profile_json
         ) VALUES
         ($1, 'T-R1058-STAFF', 'T-1058', 'Staff Matter Overdue Task', 'Hidden staff task', 'To do', 'task_type.general', 'task_priority.urgent', '2026-12-20', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[{"recordType":"matter","recordId":"MAT-R1058-STAFF"}]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb),
         ($1, 'T-R1058-ENQ-LINK', 'T-1058E', 'Task Linked To Staff Enquiry', 'Hidden enquiry-linked task', 'To do', 'task_type.general', 'task_priority.high', '2026-12-21', $2, 'P-000002', 'P-000001', 'P-000001', NOW(), NOW(), '[]'::jsonb, '[{"recordType":"enquiry","recordId":"E-R1058-STAFF"}]'::jsonb, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb)`,
        [ctx.tenantId, teamId],
      );
      await tx.query(
        `INSERT INTO public.task_linked_records (tenant_id, task_id, record_type, record_id, sort_order)
         VALUES
         ($1, 'T-R1058-STAFF', 'matter', 'MAT-R1058-STAFF', 0),
         ($1, 'T-R1058-ENQ-LINK', 'enquiry', 'E-R1058-STAFF', 0)`,
        [ctx.tenantId],
      );

      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, row_version, created_by_id, created_at, updated_by_id, updated_at, field_values_json
         ) VALUES
         ($1, 'SO-R1058-STAFF', 'sign_off', 'SO-1058', 'Staff Matter Sign-Off', 'pending_approval', 'MAT-R1058-STAFF', 'P-000001', 1, 'P-000001', NOW() - interval '10 days', 'P-000001', NOW() - interval '10 days', '{}'::jsonb),
         ($1, 'HRO-R1058-STAFF', 'high_risk_opening', 'HRO-1058', 'Staff Matter HRO', 'pending_partner', 'MAT-R1058-STAFF', 'P-000001', 1, 'P-000001', NOW() - interval '10 days', 'P-000001', NOW() - interval '10 days', '{}'::jsonb)`,
        [ctx.tenantId],
      );

      // Confirm NO information barrier exists on MAT-R1058-STAFF (proves staff-matter rule itself)
      const barrierCheck = await tx.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
           FROM public.information_barrier_targets
          WHERE tenant_id = $1 AND target_type = 'matter' AND target_id = 'MAT-R1058-STAFF'`,
        [ctx.tenantId],
      );
      expect(Number(barrierCheck.rows[0]?.cnt ?? 0)).toBe(0);
    });

    // Blocked viewer (P-000002, NOT on allow-list, hasRestrictedMatterAccess: false) on all 4 repo queries
    const [afterTasks, afterEnq, afterSignOffs, afterHro] = await Promise.all([
      taskRepo.getHomeTasksBundle(
        ctx,
        blockedViewerId,
        makeTaskOpts([blockedViewerId], blockedViewerId),
      ),
      intakeRepo.getHomeEnquiriesBundle(
        ctx,
        blockedViewerId,
        makeEnqOpts([blockedViewerId], [blockedViewerId], ['E-R1058-STAFF']),
      ),
      taskRepo.listHomePendingSignOffsWithCount(ctx, blockedViewerId, {
        hasRestrictedMatterAccess: false,
        limit: 50,
      }),
      regRepo.listVisiblePendingHroWithCount(ctx, blockedViewerId, {
        statuses: ['pending_partner'],
        hasRestrictedMatterAccess: false,
        limit: 50,
      }),
    ]);

    expect(afterTasks.summary).toEqual(beforeTasks.summary);
    expect(afterTasks.workloadRows).toEqual(beforeTasks.workloadRows);
    expect(afterTasks.complianceRows).toEqual(beforeTasks.complianceRows);
    const allBlockedTaskIds = [
      ...afterTasks.toDoItems,
      ...afterTasks.myTasksTodayItems,
      ...afterTasks.lsQueueItems,
      ...afterTasks.waitingOnClientItems,
      ...afterTasks.unassignedTeamItems,
    ].map((t) => t.id);
    expect(allBlockedTaskIds).not.toContain('T-R1058-STAFF');
    expect(allBlockedTaskIds).not.toContain('T-R1058-ENQ-LINK');

    expect(afterEnq.metrics).toEqual(beforeEnq.metrics);
    const allBlockedEnqIds = [
      ...afterEnq.toDoItems,
      ...afterEnq.myOpenItems,
      ...afterEnq.teamUnassignedItems,
      ...afterEnq.callbackSlaItems,
      ...afterEnq.unassignedItems,
      ...afterEnq.awaitingFeItems,
      ...afterEnq.taskLinkedItems,
    ].map((e) => e.id);
    expect(allBlockedEnqIds).not.toContain('E-R1058-STAFF');

    expect(afterSignOffs.totalCount).toBe(beforeSignOffs.totalCount);
    expect(afterSignOffs.items.map((s) => s.id)).not.toContain('SO-R1058-STAFF');

    expect(afterHro.totalCount).toBe(beforeHro.totalCount);
    expect(afterHro.items.map((r) => r.id)).not.toContain('HRO-R1058-STAFF');

    // Blocked viewer via loadHomeBoundedBundle (partner role, hasRestrictedMatterAccess: false)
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
        updatedAt: nowIso,
        updatedById: allowedViewerId,
      },
      'partner',
    );
    const blockedHome = await loadHomeBoundedBundle({
      ctx,
      currentUserId: blockedViewerId,
      currentUser: { id: blockedViewerId, supportsIds: [] },
      effectiveWorkPerson: { id: blockedViewerId, supportsIds: [] },
      currentUserRoles: ['partner'],
      currentUserPermissions: ['register:view', 'register:approve'],
      hasRestrictedMatterAccess: false,
      canViewCdd: false,
      activeStatusIds: [],
      teams,
      values,
      registerTypes: [],
      activeRoleKey: 'partner',
      roleDataNeeds: partnerNeeds,
      nowIso,
    });

    expect(blockedHome.tasks?.summary).toEqual(beforeTasks.summary);
    expect(blockedHome.tasks?.toDoCounts).toEqual({
      overdue: beforeTasks.summary.ownToDoOverdueCount,
      today: beforeTasks.summary.ownToDoTodayCount,
      tomorrow: beforeTasks.summary.ownToDoTomorrowCount,
      total:
        beforeTasks.summary.ownToDoOverdueCount +
        beforeTasks.summary.ownToDoTodayCount +
        beforeTasks.summary.ownToDoTomorrowCount,
    });
    expect(blockedHome.tasks?.toDoItems.map((t) => t.id)).not.toContain('T-R1058-STAFF');
    expect(blockedHome.tasks?.toDoItems.map((t) => t.id)).not.toContain('T-R1058-ENQ-LINK');
    expect(blockedHome.tasks?.myTasksToday.items.map((t) => t.id)).not.toContain('T-R1058-STAFF');
    expect(blockedHome.tasks?.myTasksToday.items.map((t) => t.id)).not.toContain('T-R1058-ENQ-LINK');
    expect(blockedHome.enquiries?.toDoItems.map((e) => e.id)).not.toContain('E-R1058-STAFF');
    expect(blockedHome.enquiries?.myOpenEnquiries.items.map((e) => e.id)).not.toContain('E-R1058-STAFF');
    expect(blockedHome.taskLinkedEnquiries.map((e) => e.id)).not.toContain('E-R1058-STAFF');
    expect(blockedHome.signOffs?.totalCount).toBe(beforeSignOffs.totalCount);
    expect(blockedHome.signOffs?.items.map((s) => s.id)).not.toContain('SO-R1058-STAFF');
    expect(blockedHome.pendingHro?.totalCount).toBe(beforeHro.totalCount);
    expect(blockedHome.pendingHro?.items.map((r) => r.id)).not.toContain('HRO-R1058-STAFF');
    expect(blockedHome.pendingHro?.linkedMatters.map((m) => m.id)).not.toContain('MAT-R1058-STAFF');

    // Positive control: allow-listed viewer (P-000001, hasRestrictedMatterAccess: false) DOES see all records
    const [allowedTasks, allowedEnq, allowedSignOffs, allowedHro] = await Promise.all([
      taskRepo.getHomeTasksBundle(
        ctx,
        allowedViewerId,
        makeTaskOpts([allowedViewerId, blockedViewerId], blockedViewerId),
      ),
      intakeRepo.getHomeEnquiriesBundle(
        ctx,
        allowedViewerId,
        makeEnqOpts(
          [allowedViewerId, blockedViewerId],
          [allowedViewerId, blockedViewerId],
          ['E-R1058-STAFF'],
        ),
      ),
      taskRepo.listHomePendingSignOffsWithCount(ctx, allowedViewerId, {
        hasRestrictedMatterAccess: false,
        limit: 50,
      }),
      regRepo.listVisiblePendingHroWithCount(ctx, allowedViewerId, {
        statuses: ['pending_partner'],
        hasRestrictedMatterAccess: false,
        limit: 50,
      }),
    ]);

    expect(allowedTasks.summary.ownOverdueCount).toBeGreaterThanOrEqual(2);
    expect(allowedTasks.toDoItems.map((t) => t.id)).toContain('T-R1058-STAFF');
    expect(allowedTasks.toDoItems.map((t) => t.id)).toContain('T-R1058-ENQ-LINK');
    expect(allowedEnq.toDoItems.map((e) => e.id)).toContain('E-R1058-STAFF');
    expect(allowedEnq.myOpenItems.map((e) => e.id)).toContain('E-R1058-STAFF');
    expect(allowedEnq.taskLinkedItems.map((e) => e.id)).toContain('E-R1058-STAFF');
    expect(allowedSignOffs.items.map((s) => s.id)).toContain('SO-R1058-STAFF');
    expect(allowedHro.items.map((r) => r.id)).toContain('HRO-R1058-STAFF');

    const allowedHome = await loadHomeBoundedBundle({
      ctx,
      currentUserId: allowedViewerId,
      currentUser: { id: allowedViewerId, supportsIds: [] },
      effectiveWorkPerson: { id: blockedViewerId, supportsIds: [] },
      currentUserRoles: ['partner'],
      currentUserPermissions: ['register:view', 'register:approve'],
      hasRestrictedMatterAccess: false,
      canViewCdd: false,
      activeStatusIds: [],
      teams,
      values,
      registerTypes: [],
      activeRoleKey: 'partner',
      roleDataNeeds: partnerNeeds,
      nowIso,
    });

    expect(allowedHome.tasks?.toDoItems.map((t) => t.id)).toContain('T-R1058-STAFF');
    expect(allowedHome.tasks?.toDoItems.map((t) => t.id)).toContain('T-R1058-ENQ-LINK');
    expect(allowedHome.enquiries?.toDoItems.map((e) => e.id)).toContain('E-R1058-STAFF');
    expect(allowedHome.enquiries?.myOpenEnquiries.items.map((e) => e.id)).toContain('E-R1058-STAFF');
    expect(allowedHome.signOffs?.items.map((s) => s.id)).toContain('SO-R1058-STAFF');
    expect(allowedHome.pendingHro?.items.map((r) => r.id)).toContain('HRO-R1058-STAFF');
    expect(allowedHome.pendingHro?.linkedMatters.map((m) => m.id)).toContain('MAT-R1058-STAFF');
  }, 30_000);
});
