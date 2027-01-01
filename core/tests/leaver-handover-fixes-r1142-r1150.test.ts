import { afterEach, describe, expect, it } from 'vitest';
import {
  CORE_REGISTER_TYPES,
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
  getMatterRepository,
  getPartyRepository,
  getRegisterRepository,
  getTaskWorkflowRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { personDisplayName } from '@/domain/names';
import type { Matter } from '@/domain/types';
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
import {
  confirmLeaverHandoverRecord,
  loadLeaverHandoverConfirmationSummary,
  loadLeaverHandoverPreviewForViewer,
  reassignLeaverOwnedRecords,
} from '@/server/leaverHandoverServices';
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
import {
  createDefaultEmploymentRecord,
  findRecordsOwnedByLeavers,
} from '@/domain/employment';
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

  it('R1143: preserves concurrent person/organisation edits and third-party owner changes made while waiting on a matter lock', async () => {
    const tenantId = 's206b-r1143-lock';
    const ctx = await seedTenant(tenantId);
    const partyRepo = getPartyRepository();
    const matterRepo = getMatterRepository();
    const leaverId = 'P-000005';
    const recipId = 'P-000004';
    const thirdPartyId = 'P-000006';
    await markLeaver(ctx, leaverId);

    const matters = await matterRepo.listAllMattersUnfiltered<Matter>(ctx);
    const lockedMatter = matters.find((m) => !m.closedAt && !m.isStaffMatter)!;
    const allPeople = await partyRepo.listAllPeople<Person>(ctx);
    const personA = allPeople.find((p) => !p.isEmployee && !p.mergedIntoId)!;
    const personB = allPeople.find((p) => !p.isEmployee && !p.mergedIntoId && p.id !== personA.id)!;

    const directSetup = await createDirectMigrationClient({ ctx });
    try {
      await directSetup.query(
        `UPDATE public.matters SET responsible_fee_earner_id = $3 WHERE tenant_id = $1 AND id = $2`,
        [tenantId, lockedMatter.id, leaverId],
      );
      await directSetup.query(
        `UPDATE public.people SET profile_json = COALESCE(profile_json, '{}'::jsonb) || jsonb_build_object('recordOwnerId', $3::text, 'jobTitle', 'Old Title') WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [tenantId, [personA.id, personB.id], leaverId],
      );
      await directSetup.query(
        `INSERT INTO public.organisations (tenant_id, id, legal_name, profile_json, created_at, updated_at)
         VALUES ($1, 'ORG-R1143', 'R1143 Org Ltd', jsonb_build_object('recordOwnerId', $2::text, 'sector', 'Old Sector'), NOW(), NOW())
         ON CONFLICT (tenant_id, id) DO UPDATE SET profile_json = EXCLUDED.profile_json`,
        [tenantId, leaverId],
      );
    } finally {
      await directSetup.end();
    }

    const blocker = await createDirectMigrationClient({ ctx });
    const editor = await createDirectMigrationClient({ ctx });
    try {
      await blocker.query('BEGIN');
      await blocker.query(
        `SELECT id FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
        [tenantId, lockedMatter.id],
      );

      const runnerCtx = makeCtx(tenantId, 'P-000001', ['partner', 'admin'], true);
      const handoverPromise = runAsTestActor(
        'P-000001',
        () => reassignLeaverOwnedRecords(leaverId, recipId, 'P-000001'),
        runnerCtx,
      );

      // Give handover time to hit the matter row lock.
      await new Promise((r) => setTimeout(r, 400));

      // Concurrent edits while handover is waiting on the matter lock:
      await editor.query(
        `UPDATE public.people
            SET profile_json = COALESCE(profile_json, '{}'::jsonb) || '{"jobTitle":"Concurrent Title"}'::jsonb
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, personA.id],
      );
      await editor.query(
        `UPDATE public.people
            SET profile_json = COALESCE(profile_json, '{}'::jsonb) || jsonb_build_object('recordOwnerId', $3::text)
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, personB.id, thirdPartyId],
      );
      await editor.query(
        `UPDATE public.organisations
            SET profile_json = COALESCE(profile_json, '{}'::jsonb) || '{"sector":"Concurrent Sector"}'::jsonb
          WHERE tenant_id = $1 AND id = 'ORG-R1143'`,
        [tenantId],
      );

      await blocker.query('COMMIT');
      const res = await handoverPromise;
      expect(isActionDenied(res)).toBe(false);

      const verify = await editor.query<{ id: string; job_title: string | null; owner: string | null }>(
        `SELECT id, profile_json->>'jobTitle' AS job_title, profile_json->>'recordOwnerId' AS owner
           FROM public.people
          WHERE tenant_id = $1 AND id = ANY($2::text[])
          ORDER BY id ASC`,
        [tenantId, [personA.id, personB.id]],
      );
      const rowA = verify.rows.find((r) => r.id === personA.id)!;
      const rowB = verify.rows.find((r) => r.id === personB.id)!;
      expect(rowA.job_title).toBe('Concurrent Title');
      expect(rowA.owner).toBe(recipId);
      expect(rowB.owner).toBe(thirdPartyId);

      const orgVerify = await editor.query<{ sector: string | null; owner: string | null }>(
        `SELECT profile_json->>'sector' AS sector, profile_json->>'recordOwnerId' AS owner
           FROM public.organisations
          WHERE tenant_id = $1 AND id = 'ORG-R1143'`,
        [tenantId],
      );
      expect(orgVerify.rows[0]?.sector).toBe('Concurrent Sector');
      expect(orgVerify.rows[0]?.owner).toBe(recipId);
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await blocker.end();
      await editor.end();
    }
  }, 30_000);

  it('R1144: register audit entries record the real new owner display name and ID for undertaking, complaint and approver', async () => {
    const tenantId = 's206b-r1144-audit';
    const ctx = await seedTenant(tenantId);
    const people = await getPartyRepository().listAllPeople<Person>(ctx);
    const teams = await getHrAndRbacRepository().listAllTeams<Team>(ctx);
    const rbacCfg = (await loadEffectiveTenantRbacConfig(ctx)) ?? getDefaultTenantRbacConfig(tenantId);
    const tenantCfg = getActiveTenantConfiguration();
    const { resolvePersonPermissionSet } = await import('@/server/rbacRuntime');

    const leaverId = 'P-000005';
    await markLeaver(ctx, leaverId);
    const activeOthers = people.filter(
      (p) => p.isEmployee && !p.mergedIntoId && p.id !== leaverId && p.id !== 'P-000001' && p.id !== 'P-000003',
    );
    const permsOf = (p: Person) =>
      resolvePersonPermissionSet(p, {
        allPeople: people,
        teams,
        mfaVerified: true,
        config: { ...tenantCfg, rbac: rbacCfg },
      }).permissions;
    const undRecip = activeOthers.find((p) => permsOf(p).has('undertaking:manage'))!;
    const mainRecip = activeOthers.find(
      (p) =>
        p.id !== undRecip.id &&
        permsOf(p).has('risk:view') &&
        (permsOf(p).has('register:approve') || permsOf(p).has('signoff:approve')),
    ) ?? activeOthers.find((p) => p.id !== undRecip.id && permsOf(p).has('risk:view'))
      ?? activeOthers.find((p) => p.id !== undRecip.id)!;

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `INSERT INTO public.register_records (
           tenant_id, id, reference, register_type_key, title, status, matter_id, owner_id, assigned_approver_id, field_values_json, created_by_id, updated_by_id
         ) VALUES
           ($1, 'UND-R1144', 'UND-44', 'undertaking', 'R1144 Undertaking', 'open', NULL, $2, NULL, jsonb_build_object('givenByPersonId', $2::text), $2, $2),
           ($1, 'CMP-R1144', 'CMP-44', 'complaint', 'R1144 Complaint', 'open', NULL, $2, NULL, '{}'::jsonb, $2, $2),
           ($1, 'SO-R1144', 'SO-44', 'sign_off', 'R1144 Sign-off', 'pending', NULL, 'P-000001', $2, '{}'::jsonb, 'P-000001', 'P-000001')`,
        [tenantId, leaverId],
      );
    } finally {
      await direct.end();
    }

    const runnerCtx = makeCtx(tenantId, 'P-000001', ['partner', 'admin'], true);
    const res = await runAsTestActor(
      'P-000001',
      () =>
        reassignLeaverOwnedRecords(leaverId, mainRecip.id, 'P-000001', {
          undertakingsToEmployeeId: undRecip.id,
        }),
      runnerCtx,
    );
    expect(isActionDenied(res)).toBe(false);

    const audits = await getAuditRepository().listAuditEntriesForRecord(ctx, 'register_record', 'UND-R1144');
    const cmpAudits = await getAuditRepository().listAuditEntriesForRecord(ctx, 'register_record', 'CMP-R1144');
    const soAudits = await getAuditRepository().listAuditEntriesForRecord(ctx, 'register_record', 'SO-R1144');

    const undMove = audits.find((a) => a.field?.includes('ownerId'));
    const cmpMove = cmpAudits.find((a) => a.field?.includes('ownerId'));
    const soMove = soAudits.find((a) => a.field?.includes('assignedApproverId'));

    expect(undMove?.newValue).toBe(`${personDisplayName(undRecip)} (${undRecip.id})`);
    expect(cmpMove?.newValue).toBe(`${personDisplayName(mainRecip)} (${mainRecip.id})`);
    expect(soMove?.newValue).toBe(`${personDisplayName(mainRecip)} (${mainRecip.id})`);
    expect(await getRegisterRepository().getRegisterRecordById(ctx, 'UND-R1144')).toMatchObject({
      ownerId: undRecip.id,
    });
  }, 30_000);

  it('R1145: avoids false staff-matter reviews (closed matter; undertakings-only without undertaking) and holds back indirect links', async () => {
    // Part A: False review 1 — closed staff matter about replacement
    const tClosed = 's206b-r1145-closed';
    const ctxClosed = await seedTenant(tClosed);
    await markLeaver(ctxClosed, 'P-000005');
    const mClosed = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxClosed)).find(
      (m) => !m.isStaffMatter,
    )!;
    const d1 = await createDirectMigrationClient({ ctx: ctxClosed });
    try {
      await d1.query(
        `UPDATE public.matters
            SET is_staff_matter = true,
                status_id = 'matter_status.closed',
                client_type = 'person',
                client_id = 'P-000004',
                responsible_fee_earner_id = 'P-000005'
          WHERE tenant_id = $1 AND id = $2`,
        [tClosed, mClosed.id],
      );
    } finally {
      await d1.end();
    }
    const resClosed = await runAsTestActor(
      'P-000001',
      () => reassignLeaverOwnedRecords('P-000005', 'P-000004', 'P-000001'),
      makeCtx(tClosed, 'P-000001', ['partner', 'admin'], true),
    );
    expect(isActionDenied(resClosed)).toBe(false);
    const d1Check = await createDirectMigrationClient({ ctx: ctxClosed });
    try {
      const closedCnt = await d1Check.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.tasks WHERE tenant_id = $1 AND auto_trigger = 'staff_matter_leaver_reassignment'`,
        [tClosed],
      );
      expect(Number(closedCnt.rows[0]?.cnt ?? 0)).toBe(0);
    } finally {
      await d1Check.end();
    }
    const closedAudits = await getAuditRepository().listAuditEntriesForRecord(ctxClosed, 'matter_handover', resClosed.handoverId!);
    expect(closedAudits.some((a) => a.action === 'staff_matter_review')).toBe(false);

    // Part B: False review 2 — open staff matter about ONLY undertakings recipient with NO undertaking
    const tUnd = 's206b-r1145-undonly';
    const ctxUnd = await seedTenant(tUnd);
    await markLeaver(ctxUnd, 'P-000005');
    const mUnd = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxUnd)).find(
      (m) => !m.closedAt && !m.isStaffMatter,
    )!;
    const d2 = await createDirectMigrationClient({ ctx: ctxUnd });
    try {
      await d2.query(
        `UPDATE public.matters
            SET is_staff_matter = true,
                client_type = 'person',
                client_id = 'P-000002',
                responsible_fee_earner_id = 'P-000005'
          WHERE tenant_id = $1 AND id = $2`,
        [tUnd, mUnd.id],
      );
      await d2.query(
        `DELETE FROM public.register_records WHERE tenant_id = $1 AND matter_id = $2`,
        [tUnd, mUnd.id],
      );
    } finally {
      await d2.end();
    }
    const resUnd = await runAsTestActor(
      'P-000001',
      () =>
        reassignLeaverOwnedRecords('P-000005', 'P-000004', 'P-000001', {
          undertakingsToEmployeeId: 'P-000002',
        }),
      makeCtx(tUnd, 'P-000001', ['partner', 'admin'], true),
    );
    expect(isActionDenied(resUnd)).toBe(false);
    const d2Check = await createDirectMigrationClient({ ctx: ctxUnd });
    try {
      const mRow = await d2Check.query<{ fe: string | null }>(
        `SELECT responsible_fee_earner_id AS fe FROM public.matters WHERE tenant_id = $1 AND id = $2`,
        [tUnd, mUnd.id],
      );
      expect(mRow.rows[0]?.fe).toBe('P-000004');
      const revRow = await d2Check.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM public.tasks WHERE tenant_id = $1 AND auto_trigger = 'staff_matter_leaver_reassignment'`,
        [tUnd],
      );
      expect(Number(revRow.rows[0]?.cnt ?? 0)).toBe(0);
    } finally {
      await d2Check.end();
    }
    const undAudits = await getAuditRepository().listAuditEntriesForRecord(ctxUnd, 'matter_handover', resUnd.handoverId!);
    expect(undAudits.some((a) => a.action === 'staff_matter_review')).toBe(false);

    // Part C: Indirect links on an open staff matter about replacement
    const tInd = 's206b-r1145-indirect';
    const ctxInd = await seedTenant(tInd);
    await markLeaver(ctxInd, 'P-000005');
    const mInd = (await getMatterRepository().listAllMattersUnfiltered<Matter>(ctxInd)).find(
      (m) => !m.closedAt && !m.isStaffMatter,
    )!;
    const d3 = await createDirectMigrationClient({ ctx: ctxInd });
    try {
      await d3.query(
        `UPDATE public.matters
            SET is_staff_matter = true,
                client_type = 'person',
                client_id = 'P-000004',
                responsible_fee_earner_id = 'P-000003',
                responsible_partner_id = 'P-000003',
                supervisor_id = 'P-000003',
                opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || '{"teamMemberIds":[],"relationshipPartnerId":"P-000003","recordOwnerId":"P-000003"}'::jsonb
          WHERE tenant_id = $1 AND id = $2`,
        [tInd, mInd.id],
      );
      await d3.query(
        `INSERT INTO public.enquiries (tenant_id, id, reference, status, first_name, last_name, assigned_to_id, converted_matter_id, received_at, profile_json)
         VALUES ($1, 'ENQ-R1145', 'ENQ-45', 'Converted', 'Staff', 'Subject', 'P-000003', $2, NOW(), '{}'::jsonb)`,
        [tInd, mInd.id],
      );
      await d3.query(
        `INSERT INTO public.quotes (tenant_id, id, quote_reference, status, prepared_by_id, converted_matter_id, profile_json)
         VALUES ($1, 'Q-R1145', 'QUO-45', 'Accepted', 'P-000003', $2, '{}'::jsonb)`,
        [tInd, mInd.id],
      );
      await d3.query(
        `INSERT INTO public.key_dates (tenant_id, id, matter_id, enquiry_id, key_date_type_id, category, title, due_date, status, source, team_id, responsible_person_ids, verification_json, created_by_id, created_at, updated_by_id, updated_at)
         VALUES
           ($1, 'KD-R1145-MAT', $2, NULL, 'kd_type.limitation', 'deadline', 'Direct KD', '2027-06-01', 'confirmed', 'manual', 'TM-01', '["P-000003"]'::jsonb, '{}'::jsonb, 'P-000003', NOW(), 'P-000003', NOW()),
           ($1, 'KD-R1145-ENQ', NULL, 'ENQ-R1145', 'kd_type.limitation', 'deadline', 'Enq KD', '2027-06-02', 'confirmed', 'manual', 'TM-01', '["P-000005"]'::jsonb, '{}'::jsonb, 'P-000005', NOW(), 'P-000005', NOW())`,
        [tInd, mInd.id],
      );
      await d3.query(
        `INSERT INTO public.register_records (tenant_id, id, reference, register_type_key, title, status, matter_id, enquiry_id, owner_id, field_values_json, created_by_id, updated_by_id)
         VALUES ($1, 'CMP-R1145-ENQ', 'CMP-45E', 'complaint', 'Enq complaint', 'open', NULL, 'ENQ-R1145', 'P-000005', '{}'::jsonb, 'P-000005', 'P-000005')`,
        [tInd],
      );
      await d3.query(
        `INSERT INTO public.tasks (tenant_id, id, reference, title, status, assigned_person_id, assigned_person_ids_json, linked_key_date_id, linked_records_json, profile_json, created_by_id, updated_by_id, created_at, updated_at)
         VALUES
           ($1, 'TSK-R1145-Q', 'TSK-R1145-Q', 'Via Quote', 'To do', 'P-000005', '["P-000005"]'::jsonb, NULL, '[{"recordType":"quote","recordId":"Q-R1145"}]'::jsonb, '{}'::jsonb, 'P-000005', 'P-000005', NOW(), NOW()),
           ($1, 'TSK-R1145-E', 'TSK-R1145-E', 'Via Enq', 'To do', 'P-000005', '["P-000005"]'::jsonb, NULL, '[{"recordType":"enquiry","recordId":"ENQ-R1145"}]'::jsonb, '{}'::jsonb, 'P-000005', 'P-000005', NOW(), NOW()),
           ($1, 'TSK-R1145-KDCOL', 'TSK-R1145-KDCOL', 'Via KD col', 'To do', 'P-000005', '["P-000005"]'::jsonb, 'KD-R1145-MAT', '[]'::jsonb, '{}'::jsonb, 'P-000005', 'P-000005', NOW(), NOW()),
           ($1, 'TSK-R1145-KDLR', 'TSK-R1145-KDLR', 'Via KD link', 'To do', 'P-000005', '["P-000005"]'::jsonb, NULL, '[{"recordType":"key_date","recordId":"KD-R1145-MAT"}]'::jsonb, '{}'::jsonb, 'P-000005', 'P-000005', NOW(), NOW())`,
        [tInd],
      );
      await d3.query(
        `INSERT INTO public.task_linked_records (tenant_id, task_id, record_type, record_id)
         VALUES
           ($1, 'TSK-R1145-Q', 'quote', 'Q-R1145'),
           ($1, 'TSK-R1145-E', 'enquiry', 'ENQ-R1145'),
           ($1, 'TSK-R1145-KDLR', 'key_date', 'KD-R1145-MAT')`,
        [tInd],
      );
    } finally {
      await d3.end();
    }

    const resInd = await runAsTestActor(
      'P-000001',
      () => reassignLeaverOwnedRecords('P-000005', 'P-000004', 'P-000001'),
      makeCtx(tInd, 'P-000001', ['partner', 'admin'], true),
    );
    expect(isActionDenied(resInd)).toBe(false);

    const d3Check = await createDirectMigrationClient({ ctx: ctxInd });
    try {
      const taskOwners = await d3Check.query<{ id: string; owner: string | null }>(
        `SELECT id, assigned_person_id AS owner FROM public.tasks
          WHERE tenant_id = $1 AND id = ANY($2::text[]) ORDER BY id ASC`,
        [tInd, ['TSK-R1145-Q', 'TSK-R1145-E', 'TSK-R1145-KDCOL', 'TSK-R1145-KDLR']],
      );
      for (const r of taskOwners.rows) {
        expect(r.owner, `task ${r.id} must be held back`).toBe('P-000005');
      }
      const kdOwner = await d3Check.query<{ ids: string[] }>(
        `SELECT responsible_person_ids AS ids FROM public.key_dates WHERE tenant_id = $1 AND id = 'KD-R1145-ENQ'`,
        [tInd],
      );
      expect(kdOwner.rows[0]?.ids).toEqual(['P-000005']);
      const rrOwner = await d3Check.query<{ owner: string }>(
        `SELECT owner_id AS owner FROM public.register_records WHERE tenant_id = $1 AND id = 'CMP-R1145-ENQ'`,
        [tInd],
      );
      expect(rrOwner.rows[0]?.owner).toBe('P-000005');
    } finally {
      await d3Check.end();
    }
  }, 45_000);

  it('R1146: reuses one open handover_confirm task per (leaver, replacement) pair across repeated runs and confirms all handovers together', async () => {
    const tenantId = 's206b-r1146-confirm';
    const ctx = await seedTenant(tenantId);
    const leaverId = 'P-000005';
    const recipId = 'P-000004';
    await markLeaver(ctx, leaverId);

    const runnerCtx = makeCtx(tenantId, 'P-000001', ['partner', 'admin'], true);
    const r1 = await runAsTestActor(
      'P-000001',
      () => reassignLeaverOwnedRecords(leaverId, recipId, 'P-000001'),
      runnerCtx,
    );
    expect(isActionDenied(r1)).toBe(false);

    const r2 = await runAsTestActor(
      'P-000001',
      () => reassignLeaverOwnedRecords(leaverId, recipId, 'P-000001'),
      runnerCtx,
    );
    expect(isActionDenied(r2)).toBe(false);

    // Add a new task owned by the leaver before run 3
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `INSERT INTO public.tasks (tenant_id, id, reference, title, status, assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json, created_by_id, updated_by_id, created_at, updated_at)
         VALUES ($1, 'TSK-R1146-NEW', 'TSK-R1146-NEW', 'Late work', 'To do', $2, jsonb_build_array($2::text), '[]'::jsonb, '{}'::jsonb, 'P-000001', 'P-000001', NOW(), NOW())`,
        [tenantId, leaverId],
      );
    } finally {
      await direct.end();
    }

    const r3 = await runAsTestActor(
      'P-000001',
      () => reassignLeaverOwnedRecords(leaverId, recipId, 'P-000001'),
      runnerCtx,
    );
    expect(isActionDenied(r3)).toBe(false);

    const dCheck = await createDirectMigrationClient({ ctx });
    let openConfirmTaskId = '';
    try {
      const openTasks = await dCheck.query<{ id: string }>(
        `SELECT id FROM public.tasks
          WHERE tenant_id = $1 AND auto_trigger = 'handover_confirm' AND status NOT IN ('Done', 'Cancelled')`,
        [tenantId],
      );
      expect(openTasks.rows.length).toBe(1);
      openConfirmTaskId = openTasks.rows[0]!.id;
    } finally {
      await dCheck.end();
    }

    const people = await loadStaffPeople(ctx);
    const teams = await getHrAndRbacRepository().listAllTeams<Team>(ctx);
    const rbacCfg = (await loadEffectiveTenantRbacConfig(ctx)) ?? getDefaultTenantRbacConfig(tenantId);
    const recipCtx = makeCtx(tenantId, recipId, ['partner'], true);
    const summary = await loadLeaverHandoverConfirmationSummary(recipCtx, {
      confirmationTaskId: openConfirmTaskId,
      taskStatus: 'To do',
      viewerId: recipId,
      viewer: people.find((p) => p.id === recipId) ?? null,
      viewerPerms: new Set<PermissionKey>(['matter:reassign_ownership']),
      allPeople: people,
      teams,
      rbacConfig: rbacCfg,
      tenantConfig: getActiveTenantConfiguration(),
    });
    expect(summary).not.toBeNull();
    expect(summary!.movedCounts.tasks).toBeGreaterThanOrEqual(1);

    const confRes = await confirmLeaverHandoverRecord(recipCtx, {
      handoverId: r1.handoverId!,
    });
    expect(confRes.ok).toBe(true);

    const dAfter = await createDirectMigrationClient({ ctx });
    try {
      const hoRows = await dAfter.query<{ id: string; confirmed_at: Date | null }>(
        `SELECT id, confirmed_at FROM public.matter_handovers
          WHERE tenant_id = $1 AND id = ANY($2::text[]) ORDER BY id ASC`,
        [tenantId, [r1.handoverId!, r2.handoverId!, r3.handoverId!]],
      );
      expect(hoRows.rows.length).toBe(3);
      for (const row of hoRows.rows) {
        expect(row.confirmed_at, `handover ${row.id} must be confirmed`).not.toBeNull();
      }
    } finally {
      await dAfter.end();
    }
  }, 45_000);

  it('R1147: preview and findRecordsOwnedByLeavers exclude non-transferable approval register owners and unknown register types', async () => {
    const tenantId = 's206b-r1147-prev';
    const ctx = await seedTenant(tenantId);
    const leaverId = 'P-000005';
    await markLeaver(ctx, leaverId);

    // Ensure leaver owns NOTHING except an open approval sign-off (owner_id = leaver, assigned_approver_id != leaver)
    // and an unknown custom register type.
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(`UPDATE public.matters SET responsible_fee_earner_id = 'P-000001', responsible_partner_id = 'P-000001', supervisor_id = 'P-000001', opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || '{"teamMemberIds":[],"relationshipPartnerId":"P-000001","recordOwnerId":"P-000001"}'::jsonb WHERE tenant_id = $1`, [tenantId]);
      await direct.query(`UPDATE public.tasks SET assigned_person_id = 'P-000001', assigned_person_ids_json = '["P-000001"]'::jsonb WHERE tenant_id = $1`, [tenantId]);
      await direct.query(`UPDATE public.enquiries SET assigned_to_id = 'P-000001' WHERE tenant_id = $1`, [tenantId]);
      await direct.query(`UPDATE public.quotes SET prepared_by_id = 'P-000001' WHERE tenant_id = $1`, [tenantId]);
      await direct.query(`UPDATE public.key_dates SET responsible_person_ids = '["P-000001"]'::jsonb WHERE tenant_id = $1`, [tenantId]);
      await direct.query(`UPDATE public.register_records SET owner_id = 'P-000001', assigned_approver_id = NULL WHERE tenant_id = $1`, [tenantId]);
      await direct.query(`UPDATE public.people SET profile_json = COALESCE(profile_json, '{}'::jsonb) || '{"relationshipOwnerId":"P-000001","recordOwnerId":"P-000001","verificationReviewerId":"P-000001"}'::jsonb WHERE tenant_id = $1`, [tenantId]);
      await direct.query(`UPDATE public.organisations SET relationship_partner_id = 'P-000001', profile_json = COALESCE(profile_json, '{}'::jsonb) || '{"relationshipPartnerId":"P-000001","recordOwnerId":"P-000001","reviewerId":"P-000001"}'::jsonb WHERE tenant_id = $1`, [tenantId]);
      await direct.query(
        `INSERT INTO public.register_records (tenant_id, id, reference, register_type_key, title, status, matter_id, owner_id, assigned_approver_id, field_values_json, created_by_id, updated_by_id)
         VALUES
           ($1, 'SO-R1147-OWN', 'SO-47O', 'sign_off', 'Leaver-owned sign-off', 'pending', NULL, $2, 'P-000001', '{}'::jsonb, $2, $2),
           ($1, 'UNK-R1147', 'UNK-47', 'mystery_custom_type', 'Unknown type', 'open', NULL, $2, NULL, '{}'::jsonb, $2, $2)`,
        [tenantId, leaverId],
      );
    } finally {
      await direct.end();
    }

    const people = await loadStaffPeople(ctx);
    const teams = await getHrAndRbacRepository().listAllTeams<Team>(ctx);
    const rbacCfg = (await loadEffectiveTenantRbacConfig(ctx)) ?? getDefaultTenantRbacConfig(tenantId);
    const viewer = people.find((p) => p.id === 'P-000001')!;
    const preview = await loadLeaverHandoverPreviewForViewer(ctx, {
      leaverPersonId: leaverId,
      viewer,
      viewerPerms: new Set<PermissionKey>([
        'employee:edit_core',
        'matter:reassign_ownership',
        'risk:view',
        'register:view',
      ]),
      allPeople: people,
      teams,
      rbacConfig: rbacCfg,
      tenantConfig: getActiveTenantConfiguration(),
      canViewEmployment: true,
    });
    expect(preview.counts.registerRecords).toBe(0);
    expect(preview.counts.total).toBe(0);

    const owned = findRecordsOwnedByLeavers(
      people,
      [],
      [],
      [],
      [],
      leaverId,
      {
        registerTypes: Object.values(CORE_REGISTER_TYPES),
        registerRecords: [
          {
            tenantId,
            id: 'SO-R1147-OWN',
            reference: 'SO-47O',
            registerTypeKey: 'sign_off',
            title: 'Leaver-owned sign-off',
            status: 'pending',
            ownerId: leaverId,
            assignedApproverId: 'P-000001',
            fieldValues: {},
            createdById: leaverId,
            updatedById: leaverId,
            createdAt: '2026-10-01T00:00:00.000Z',
            updatedAt: '2026-10-01T00:00:00.000Z',
            rowVersion: 1,
          } as never,
        ],
      },
    );
    expect(owned.length).toBe(0);
  }, 30_000);

  it('R1148: omits hrChecklist from reassignLeaverOwnedRecords reply when runner lacks employee:view_core and includes it when runner holds it', async () => {
    const tenantId = 's206b-r1148-hr';
    const ctx = await seedTenant(tenantId);
    const partyRepo = getPartyRepository();
    const leaverId = 'P-000005';
    await markLeaver(ctx, leaverId);

    // Give P-000006 a direct report pointing to leaverId so hrChecklist is non-empty when allowed
    const people = await partyRepo.listAllPeople<Person>(ctx);
    const report = people.find((p) => p.id === 'P-000007')!;
    await partyRepo.putPerson(ctx, {
      ...report,
      employment: {
        ...(report.employment ?? createDefaultEmploymentRecord({ person: report, allPeople: people, byId: 'P-000001', status: 'Active' })),
        lineManagerId: leaverId,
      },
    });

    // Runner A: has employee:edit_core + matter:reassign_ownership WITHOUT employee:view_core
    const limitedRunner = people.find((p) => p.id === 'P-000006')!;
    await partyRepo.putPerson(ctx, {
      ...limitedRunner,
      roles: [],
      appRole: 'user',
      permissionOverrides: {
        grant: ['employee:edit_core', 'matter:reassign_ownership'],
        revoke: ['employee:view_core'],
      },
    });

    const limCtx = makeCtx(tenantId, limitedRunner.id, [], true);
    const limRes = await runAsTestActor(
      limitedRunner.id,
      () => reassignLeaverOwnedRecords(leaverId, 'P-000004', limitedRunner.id),
      limCtx,
    );
    expect(isActionDenied(limRes)).toBe(false);
    expect(limRes.hrChecklist).toBeUndefined();

    // Runner B: P-000001 (partner/admin, holds employee:view_core)
    const hrCtx = makeCtx(tenantId, 'P-000001', ['partner', 'admin'], true);
    const hrRes = await runAsTestActor(
      'P-000001',
      () => reassignLeaverOwnedRecords(leaverId, 'P-000004', 'P-000001'),
      hrCtx,
    );
    expect(isActionDenied(hrRes)).toBe(false);
    expect(hrRes.hrChecklist?.length).toBeGreaterThan(0);
  }, 30_000);
});
