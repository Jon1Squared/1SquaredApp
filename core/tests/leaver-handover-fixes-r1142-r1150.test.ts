import { afterEach, describe, expect, it } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  TenantMatterHandoverRepository,
  TenantMigrationRunner,
  TenantSearchRepository,
  createDirectMigrationClient,
  resolveTenantFromVerifiedToken,
  type PermissionKey,
  type TenantContext,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantConfiguration,
  getAuditRepository,
  getPartyRepository,
  getTaskWorkflowRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import {
  clearMigratedPostgresModulesForTenant,
  importFirmStoreModulesToPostgres,
} from '@/server/storePostgresImport';
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import {
  listAuditEntriesForRecord,
  listFirmAuditEntriesPage,
} from '@/server/informationBarrierServices';
import { reassignLeaverOwnedRecords } from '@/server/leaverHandoverServices';
import { filterVisibleHandoverItemsInTx } from '@/server/matterHandoverServices';
import { saveTaskRecord, takeTaskRecord } from '@/server/services';
import { notifyUnassignedLeaverBarrierReviews } from '@/server/notificationDeliveryServices';
import { resolveEligibleReviewTaskAssignees } from '@/server/reviewTaskAccess';
import { getDefaultTenantRbacConfig } from '@/server/rbacRuntime';
import {
  loadEffectiveTenantRbacConfig,
  loadStaffPeople,
} from '@/server/serviceSupport';
import { getHrAndRbacRepository } from '@/platform/tenantRuntime';
import type { Team } from '@/domain/types';
import { createDefaultEmploymentRecord } from '@/domain/employment';
import { isActionDenied } from '@/domain/actionResult';
import type { Person, Task } from '@/domain/types';

function makeCtx(
  tenantId: string,
  actorId: string,
  roles: readonly string[] = ['partner', 'admin'],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Test ${actorId}`,
      email: `${actorId.replace(/[^a-z0-9]/gi, '_')}@${tenantId}.example`,
      tenantId,
      roles,
      mfaVerified,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-r1142-${tenantId}-${actorId}`,
  });
}

async function seedTenant(tenantId: string) {
  await provisionPostgresClusterRolesAndDatabases({
    tenants: [{ tenantId, environment: 'test' }],
  });
  setActiveTenantConfigForTesting({
    ...getActiveTenantConfiguration(),
    tenantId,
  });
  const ctx = makeCtx(tenantId, 'P-000001');
  await new TenantMigrationRunner().applyUp(ctx, CORE_TENANT_MIGRATIONS);
  const seed = createSeedStore();
  await clearMigratedPostgresModulesForTenant({ ctx });
  await importFirmStoreModulesToPostgres({
    ctx,
    store: seed,
    tenantConfig: { ...getActiveTenantConfiguration(), tenantId },
  });
  return ctx;
}

async function markLeaver(ctx: TenantContext, personId: string) {
  const all = await getPartyRepository().listAllPeople<Person>(ctx);
  const p = all.find((x) => x.id === personId)!;
  await getPartyRepository().putPerson(ctx, {
    ...p,
    employment: {
      ...(p.employment ??
        createDefaultEmploymentRecord({
          person: p,
          allPeople: all,
          byId: 'P-000001',
          status: 'Leaver',
        })),
      status: 'Leaver',
    },
  });
}

describe('S2-06b PR #108 Review Fixes (R1142-R1150)', () => {
  afterEach(() => {
    setTestActorSession(null);
    setActiveTenantConfigForTesting(null);
  });

  it('R1142a: hides barrier, staff-matter and flagged-register review tasks from replacement, undertakings recipient, creator/runner, and uninvolved staff across list, count, by-ID, search, audit and ledger filter while showing to assigned reviewer', async () => {
    const tenantId = 's206b-r1142-vis';
    const ctx = await seedTenant(tenantId);
    const taskRepo = getTaskWorkflowRepository();
    const searchRepo = new TenantSearchRepository();
    const hoRepo = new TenantMatterHandoverRepository();

    // Actors: reviewer = P-000003, runner/creator = P-000001, replacement = P-000004,
    // undertakings recipient = P-000010, uninvolved employee = P-000006
    const reviewerId = 'P-000003';
    const runnerId = 'P-000001';
    const replacementId = 'P-000004';
    const undertakingsId = 'P-000010';
    const uninvolvedId = 'P-000006';

    const triggers = [
      { id: 'TSK-R1142-BAR', trigger: 'barrier_leaver_reassignment', title: 'R1142 Barrier Secret Review' },
      { id: 'TSK-R1142-STF', trigger: 'staff_matter_leaver_reassignment', title: 'R1142 Staff Secret Review' },
      { id: 'TSK-R1142-FLG', trigger: 'flagged_register_leaver_reassignment', title: 'R1142 Flagged Secret Review' },
    ] as const;

    const nowIso = '2026-10-01T10:00:00.000Z';
    const direct = await createDirectMigrationClient({ ctx });
    try {
      for (const item of triggers) {
        await direct.query(
          `INSERT INTO public.tasks (
             tenant_id, id, reference, title, status, auto_trigger,
             assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json,
             created_by_id, updated_by_id, created_at, updated_at
           ) VALUES (
             $1, $2, $2, $3, 'To do', $4,
             $5, jsonb_build_array($5::text), '[]'::jsonb,
             jsonb_build_object('description', 'Secret count 2 records', 'autoTrigger', $4::text),
             $6, $6, $7::timestamptz, $7::timestamptz
           )`,
          [tenantId, item.id, item.title, item.trigger, reviewerId, runnerId, nowIso],
        );
      }
    } finally {
      await direct.end();
    }
    await getAuditRepository().appendAuditEntries(
      ctx,
      triggers.map((item) => ({
        recordType: 'task' as const,
        recordId: item.id,
        action: 'create' as const,
        field: 'title',
        oldValue: null,
        newValue: item.title,
        byId: runnerId,
        at: nowIso,
      })),
    );

    const hiddenActors = [
      { id: replacementId, roles: ['partner'] as const },
      { id: undertakingsId, roles: ['fee_earner'] as const },
      { id: runnerId, roles: ['partner', 'admin'] as const },
      { id: uninvolvedId, roles: ['fee_earner'] as const },
    ];

    for (const item of triggers) {
      // Assigned reviewer CAN see it in list, count, by-ID, search, and audit
      const revCtx = makeCtx(tenantId, reviewerId, ['risk_compliance', 'partner'], true);
      expect((await taskRepo.getTaskById<Task>(revCtx, item.id, { viewerId: reviewerId, hasRestrictedMatterAccess: true }))?.id).toBe(item.id);
      const revList = await taskRepo.listVisibleTasks<Task>(revCtx, reviewerId, { hasRestrictedMatterAccess: true });
      expect(revList.some((t) => t.id === item.id)).toBe(true);
      const revSearch = await searchRepo.searchRecords(revCtx, {
        query: item.title,
        entityTypes: ['task'],
        actor: {
          actorId: reviewerId,
          hasRestrictedMatterAccess: true,
          canViewPeople: true,
          canViewOrganisations: true,
          canViewMatters: true,
          canViewEnquiries: true,
          canViewQuotes: true,
          canViewTasks: true,
          canViewFinance: false,
          canViewKeyDates: false,
          permittedDiaryTeamIds: [],
          canViewRegisters: false,
          canManageUndertakings: false,
        } as never,
      });
      expect(revSearch.hits.some((h) => h.id === item.id)).toBe(true);

      for (const actor of hiddenActors) {
        const aCtx = makeCtx(tenantId, actor.id, actor.roles, true);
        const byId = await taskRepo.getTaskById<Task>(aCtx, item.id, {
          viewerId: actor.id,
          hasRestrictedMatterAccess: actor.id === runnerId,
        });
        expect(byId, `${actor.id} must not load ${item.trigger} by ID`).toBeNull();

        const list = await taskRepo.listVisibleTasks<Task>(aCtx, actor.id, {
          hasRestrictedMatterAccess: actor.id === runnerId,
        });
        expect(list.some((t) => t.id === item.id), `${actor.id} must not see ${item.trigger} in list`).toBe(false);

        const page = await taskRepo.listVisibleTasksPageWithCount<Task>(aCtx, actor.id, {
          hasRestrictedMatterAccess: actor.id === runnerId,
          limit: 500,
          offset: 0,
        });
        expect(page.items.some((t) => t.id === item.id), `${actor.id} must not see ${item.trigger} in page`).toBe(false);
        expect(page.totalCount, `${actor.id} page count must equal visible list length`).toBe(list.length);

        const searchRes = await searchRepo.searchRecords(aCtx, {
          query: item.title,
          entityTypes: ['task'],
          actor: {
            actorId: actor.id,
            hasRestrictedMatterAccess: actor.id === runnerId,
            canViewPeople: true,
            canViewOrganisations: true,
            canViewMatters: true,
            canViewEnquiries: true,
            canViewQuotes: true,
            canViewTasks: true,
            canViewFinance: false,
            canViewKeyDates: false,
            permittedDiaryTeamIds: [],
            canViewRegisters: false,
            canManageUndertakings: false,
          } as never,
        });
        expect(searchRes.hits.some((h) => h.id === item.id), `${actor.id} must not find ${item.trigger} in search`).toBe(false);

        const audits = await runAsTestActor(
          actor.id,
          () => listAuditEntriesForRecord('task', item.id, actor.id),
          aCtx,
        );
        expect(audits, `${actor.id} must not see audit entries for ${item.trigger}`).toEqual([]);

        const ledgerVis = await hoRepo.withTenantReadTransaction(aCtx, (tx) =>
          filterVisibleHandoverItemsInTx({
            tx,
            ctx: aCtx,
            items: [
              {
                id: `HOI-${item.id}`,
                tenantId,
                handoverId: 'HO-1',
                recordType: 'task',
                recordId: item.id,
                fieldKey: 'assignedPersonId',
                outcome: 'moved',
                occurredAt: nowIso,
              },
            ],
            viewerId: actor.id,
            viewerPerms: new Set<PermissionKey>(['matter:restricted:access']),
            registerTypeMap: new Map(),
          }),
        );
        expect(ledgerVis, `${actor.id} must not see ${item.trigger} in ledger filter`).toEqual([]);
      }

      // Firm audit log hides it from runner (admin, not assigned)
      const runnerCtx = makeCtx(tenantId, runnerId, ['partner', 'admin'], true);
      const firmAudit = await runAsTestActor(
        runnerId,
        () => listFirmAuditEntriesPage(runnerId, { limit: 250 }),
        runnerCtx,
      );
      expect(firmAudit.entries.some((e) => e.recordId === item.id)).toBe(false);
    }
  }, 30_000);

  it('R1142b: admin fallback excludes conflicted parties, reviewer departure removes leaver without moving to subject, and ordinary task routes block ineligible assignment', async () => {
    const tenantId = 's206b-r1142-life';
    const ctx = await seedTenant(tenantId);
    const taskRepo = getTaskWorkflowRepository();
    const nowIso = '2026-10-01T10:00:00.000Z';

    // Put a barrier/staff/flagged task assigned to P-000003 (leaving reviewer) and P-000005 (remaining),
    // and one assigned ONLY to P-000003 (no remaining reviewer).
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, status, auto_trigger,
           assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json,
           created_by_id, updated_by_id, created_at, updated_at
         ) VALUES
           ($1, 'TSK-REV-SOLO', 'TSK-REV-SOLO', 'Staff review solo', 'To do', 'staff_matter_leaver_reassignment',
            'P-000003', '["P-000003"]'::jsonb, '[]'::jsonb,
            '{"autoTrigger":"staff_matter_leaver_reassignment","excludedPersonIds":["P-000004"]}'::jsonb,
            'P-000001', 'P-000001', $2::timestamptz, $2::timestamptz),
           ($1, 'TSK-REV-MULTI', 'TSK-REV-MULTI', 'Flagged review multi', 'To do', 'flagged_register_leaver_reassignment',
            'P-000003', '["P-000003","P-000005"]'::jsonb, '[]'::jsonb,
            '{"autoTrigger":"flagged_register_leaver_reassignment","excludedPersonIds":["P-000004"]}'::jsonb,
            'P-000001', 'P-000001', $2::timestamptz, $2::timestamptz)`,
        [tenantId, nowIso],
      );
    } finally {
      await direct.end();
    }

    // Ordinary takeTaskRecord MUST refuse claiming review tasks
    const recipCtx = makeCtx(tenantId, 'P-000004', ['partner', 'admin'], true);
    const takeRes = await runAsTestActor(
      'P-000004',
      () => takeTaskRecord('TSK-REV-SOLO', 'P-000004'),
      recipCtx,
    );
    expect(isActionDenied(takeRes)).toBe(true);

    // Forging a review task via saveTaskRecord MUST be refused
    const forgeRes = await runAsTestActor(
      'P-000004',
      () =>
        saveTaskRecord(
          {
            title: 'Forged review',
            dueAt: '2026-12-01',
            autoTrigger: 'flagged_register_leaver_reassignment' as never,
          },
          'P-000004',
        ),
      recipCtx,
    );
    expect(isActionDenied(forgeRes)).toBe(true);

    // Leaving reviewer P-000003 replaced by P-000004 (the excluded subject!)
    await markLeaver(ctx, 'P-000003');
    const runnerCtx = makeCtx(tenantId, 'P-000001', ['partner', 'admin'], true);
    const res = await runAsTestActor(
      'P-000001',
      () => reassignLeaverOwnedRecords('P-000003', 'P-000004', 'P-000001'),
      runnerCtx,
    );
    expect(isActionDenied(res)).toBe(false);

    const soloAfter = await taskRepo.getTaskById<Task>(ctx, 'TSK-REV-SOLO', { includeRestricted: true });
    expect(soloAfter?.assignedPersonIds ?? []).not.toContain('P-000003');
    expect(soloAfter?.assignedPersonIds ?? []).not.toContain('P-000004');
    expect(soloAfter?.assignedPersonId).not.toBe('P-000004');

    const multiAfter = await taskRepo.getTaskById<Task>(ctx, 'TSK-REV-MULTI', { includeRestricted: true });
    expect(multiAfter?.assignedPersonIds).toEqual(['P-000005']);
    expect(multiAfter?.assignedPersonId).toBe('P-000005');
  }, 30_000);

  it('R1142c: falls back to non-excluded admins and keeps unassigned alerts away from conflicted parties', async () => {
    const tenantId = 's206b-r1142-alert';
    const ctx = await seedTenant(tenantId);
    const taskRepo = getTaskWorkflowRepository();
    const people = await loadStaffPeople(ctx);
    const teams = await getHrAndRbacRepository().listAllTeams<Team>(ctx);
    const rbacConfig = await loadEffectiveTenantRbacConfig(ctx);

    // Confirm resolveEligibleReviewTaskAssignees never selects an excluded person even with admin:access
    const excluded = new Set(['P-000001', 'P-000004', 'P-000010']);
    const selected = resolveEligibleReviewTaskAssignees({
      trigger: 'staff_matter_leaver_reassignment',
      excludedPersonIds: excluded,
      allPeople: people,
      teams,
      rbacConfig: rbacConfig ?? getDefaultTenantRbacConfig(tenantId),
      tenantConfig: getActiveTenantConfiguration(),
    });
    for (const ex of excluded) {
      expect(selected).not.toContain(ex);
    }

    // Confirm unassigned alert skips excluded parties (replacement, undertakings recipient, staff-matter subject)
    await notifyUnassignedLeaverBarrierReviews({
      ctx,
      people,
      teams,
      rbacConfig: rbacConfig ?? getDefaultTenantRbacConfig(tenantId),
      tenantConfig: getActiveTenantConfiguration(),
      unassignedCount: 1,
      affectedRecordCount: 2,
      excludePersonIds: excluded,
      byId: 'P-000001',
      nowIso: '2026-10-01T10:00:00.000Z',
    });
    for (const ex of excluded) {
      const notifs = await taskRepo.listNotificationsForUser(ctx, ex, { includeRestricted: true });
      expect(notifs.some((n) => n.title.includes('barrier') || n.detail.includes('review'))).toBe(false);
    }

    // Confirm admin fallback selects a non-excluded admin:access holder when all primary reviewers are excluded
    const nonAdminPrimaryExcluded = new Set<string>(['P-000001', 'P-000004', 'P-000010']);
    const withAllPrimaryExcluded = new Set<string>(nonAdminPrimaryExcluded);
    const { resolvePersonPermissionSet } = await import('@/server/rbacRuntime');
    const effRbac = rbacConfig ?? getDefaultTenantRbacConfig(tenantId);
    const tenantCfg = getActiveTenantConfiguration();
    const adminCandidates: string[] = [];
    for (const p of people) {
      if (!p.isEmployee || p.mergedIntoId) continue;
      const perms = resolvePersonPermissionSet(p, {
        allPeople: people,
        teams,
        mfaVerified: true,
        config: { ...tenantCfg, rbac: effRbac },
      }).permissions;
      if (perms.has('matter:restricted:access') || perms.has('barrier:manage')) {
        if (!perms.has('admin:access')) {
          withAllPrimaryExcluded.add(p.id);
        } else if (!withAllPrimaryExcluded.has(p.id)) {
          // Exclude from primary by testing a non-primary admin if one exists, otherwise verify exclusion still holds
          adminCandidates.push(p.id);
        }
      } else if (perms.has('admin:access') && !withAllPrimaryExcluded.has(p.id)) {
        adminCandidates.push(p.id);
      }
    }
    const fallbackSelected = resolveEligibleReviewTaskAssignees({
      trigger: 'staff_matter_leaver_reassignment',
      excludedPersonIds: withAllPrimaryExcluded,
      allPeople: people,
      teams,
      rbacConfig: effRbac,
      tenantConfig: tenantCfg,
    });
    for (const ex of withAllPrimaryExcluded) {
      expect(fallbackSelected).not.toContain(ex);
    }
    if (adminCandidates.length > 0) {
      expect(fallbackSelected.length).toBeGreaterThan(0);
    }
  }, 30_000);
});
