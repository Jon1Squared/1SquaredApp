import { afterEach, describe, expect, it } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  TenantMatterHandoverRepository,
  TenantMigrationRunner,
  createDirectMigrationClient,
  resolveTenantFromVerifiedToken,
  type TenantContext,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantConfiguration,
  getMatterRepository,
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
  confirmLeaverHandoverRecord,
  loadLeaverHandoverConfirmationSummary,
  loadLeaverHandoverPreviewForViewer,
  reassignLeaverOwnedRecords,
} from '@/server/leaverHandoverServices';
import { saveTaskRecord, takeTaskRecord } from '@/server/services';
import { createInformationBarrierRecord } from '@/server/informationBarrierServices';
import { loadPersonDetailPageData, loadTaskDetailPageData } from '@/server/pageLoaders';
import { createDefaultEmploymentRecord } from '@/domain/employment';
import { isActionDenied } from '@/domain/actionResult';
import type { Matter, Person, Task } from '@/domain/types';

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
    correlationId: `corr-s206b-ui-${tenantId}-${actorId}`,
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

describe('S2-06b Commit 6: handover_confirm task, profile preview, HR gating & non-disclosure (R1138-R1139)', () => {
  afterEach(() => {
    setTestActorSession(null);
    setActiveTenantConfigForTesting(null);
  });

  it('1. creates protected handover_confirm task with zero counts/names, notifies separate undertakings recipient, allows only toPersonId to confirm, and closes task if replacement later leaves (R1138)', async () => {
    const tenantId = 's206b-c6-confirm';
    const ctx = await seedTenant(tenantId);
    const tenantB = 's206b-c6-confirm-b';
    const ctxB = await seedTenant(tenantB);
    setActiveTenantConfigForTesting({ ...getActiveTenantConfiguration(), tenantId });

    await markLeaver(ctx, 'P-000002');
    const people = await getPartyRepository().listAllPeople<Person>(ctx);
    const alt = people.find((p) => p.id === 'P-000010')!;
    await getPartyRepository().putPerson(ctx, {
      ...alt,
      permissionOverrides: { grant: ['undertaking:manage'] },
    });

    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `INSERT INTO public.register_records (
           tenant_id, id, reference, register_type_key, title, status, owner_id, field_values_json, created_by_id, updated_by_id
         ) VALUES (
           $1, 'UND-SEP-1', 'UND-SEP', 'undertaking', 'Confidential Undertaking Title', 'open', 'P-000002',
           jsonb_build_object('givenByPersonId', 'P-000002'), 'P-000002', 'P-000002'
         )`,
        [tenantId],
      );
    } finally {
      await direct.end();
    }

    const res = await runAsTestActor(
      'P-000001',
      () =>
        reassignLeaverOwnedRecords('P-000002', 'P-000004', 'P-000001', {
          undertakingsToEmployeeId: 'P-000010',
        }),
      ctx,
    );
    expect(isActionDenied(res)).toBe(false);
    const hoRepo = new TenantMatterHandoverRepository();
    const ho = (await hoRepo.getHandoverById(ctx, res.handoverId!))!;
    expect(ho.confirmationTaskId).toBeTruthy();

    const confirmTask = (await getTaskWorkflowRepository().getTaskById<Task>(
      ctx,
      ho.confirmationTaskId!,
      { includeRestricted: true },
    ))!;
    expect(confirmTask.autoTrigger).toBe('handover_confirm');
    expect(confirmTask.linkedRecords).toEqual([]);
    expect(confirmTask.title).not.toMatch(/\d/);
    expect(confirmTask.description).not.toMatch(/\d/);
    expect(confirmTask.description).not.toContain('Confidential Undertaking Title');

    // Non-confidential notification sent to separate undertakings recipient
    const altNotifs = await getTaskWorkflowRepository().listNotificationsForUser(
      ctx,
      'P-000010',
    );
    const undNotif = altNotifs.find((n) => n.id === `NTF-LH-UND-${ho.id}`);
    expect(undNotif).toBeDefined();
    expect(undNotif!.title).not.toMatch(/\d/);
    expect(undNotif!.detail).not.toContain('Confidential Undertaking Title');

    // Ordinary task routes refuse editing / taking handover_confirm
    const recipCtx = makeCtx(tenantId, 'P-000004', ['partner'], true);
    const editRes = await runAsTestActor(
      'P-000004',
      () =>
        saveTaskRecord(
          { id: confirmTask.id, title: 'Tampered', status: 'Done', dueAt: '2026-12-01' },
          'P-000004',
        ),
      recipCtx,
    );
    expect(isActionDenied(editRes)).toBe(true);
    const takeRes = await runAsTestActor(
      'P-000004',
      () => takeTaskRecord(confirmTask.id, 'P-000004'),
      recipCtx,
    );
    expect(isActionDenied(takeRes)).toBe(true);

    // Another person (P-000001) CANNOT confirm; forged tenant claim CANNOT confirm
    const wrongActor = await confirmLeaverHandoverRecord(ctx, { handoverId: ho.id });
    expect(wrongActor.ok).toBe(false);
    const forgedCtx = { ...recipCtx, tenantId: ctxB.tenantId };
    await expect(
      confirmLeaverHandoverRecord(forgedCtx, { handoverId: ho.id }),
    ).rejects.toThrow();

    // Named recipient confirms cleanly
    const confirmRes = await confirmLeaverHandoverRecord(recipCtx, { handoverId: ho.id });
    expect(confirmRes.ok).toBe(true);
    const taskAfter = await getTaskWorkflowRepository().getTaskById<Task>(
      ctx,
      confirmTask.id,
      { includeRestricted: true },
    );
    expect(taskAfter?.status).toBe('Done');

    // Subsequent handover where replacement leaves cancels open handover_confirm tasks rather than moving them
    await markLeaver(ctx, 'P-000004');
    const secondHo = await runAsTestActor(
      'P-000001',
      () => reassignLeaverOwnedRecords('P-000004', 'P-000001', 'P-000001'),
      ctx,
    );
    expect(isActionDenied(secondHo)).toBe(false);
    const secondHoRow = (await hoRepo.getHandoverById(ctx, secondHo.handoverId!))!;
    // Mark P-000001 as leaver and move to P-000010 -> secondHoRow.confirmationTaskId must be Cancelled
    await markLeaver(ctx, 'P-000001');
    const thirdRunner = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000003'))!;
    await getPartyRepository().putPerson(ctx, {
      ...thirdRunner,
      permissionOverrides: { grant: ['employee:edit_core', 'matter:reassign_ownership', 'undertaking:manage'] },
    });
    const thirdCtx = makeCtx(tenantId, 'P-000003', ['partner', 'risk_compliance'], true);
    const thirdRes = await runAsTestActor(
      'P-000003',
      () => reassignLeaverOwnedRecords('P-000001', 'P-000010', 'P-000003'),
      thirdCtx,
    );
    expect(isActionDenied(thirdRes)).toBe(false);
    const closedConfirmTask = await getTaskWorkflowRepository().getTaskById<Task>(
      ctx,
      secondHoRow.confirmationTaskId!,
      { includeRestricted: true },
    );
    expect(closedConfirmTask?.status).toBe('Cancelled');
    expect(closedConfirmTask?.assignedPersonId).toBe('P-000001');
  }, 30_000);

  it('2. hides HR checklist (incl. direct reports) without HR read permission and computes exact preview totals past 500 records (R1139)', async () => {
    const tenantId = 's206b-c6-preview';
    const ctx = await seedTenant(tenantId);
    await markLeaver(ctx, 'P-000002');

    // Insert 505 open tasks owned by leaver to prove >500 exact SQL viewer-filtered totals
    const direct = await createDirectMigrationClient({ ctx });
    try {
      await direct.query(
        `INSERT INTO public.tasks (
           tenant_id, id, reference, title, status, assigned_person_id, assigned_person_ids_json, linked_records_json, profile_json, created_by_id, updated_by_id
         )
         SELECT $1, 'TSK-BULK-' || g, 'TB-' || g, 'Bulk Task ' || g, 'To do', 'P-000002', '["P-000002"]'::jsonb, '[]'::jsonb, '{}'::jsonb, 'P-000002', 'P-000002'
           FROM generate_series(1, 505) AS g`,
        [tenantId],
      );
    } finally {
      await direct.end();
    }

    // Viewer with handover permission ONLY (no employee:view_core/hr_restricted) -> HR checklist MUST be null
    const noHrViewer = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000004'))!;
    await getPartyRepository().putPerson(ctx, {
      ...noHrViewer,
      permissionOverrides: {
        grant: ['employee:edit_core', 'matter:reassign_ownership'],
        revoke: ['employee:hr_restricted', 'employee:view_core'],
      },
    });
    const noHrCtx = makeCtx(tenantId, 'P-000004', ['partner'], true);
    const people = await getPartyRepository().listAllPeople<Person>(ctx);
    const previewNoHr = await loadLeaverHandoverPreviewForViewer(noHrCtx, {
      leaverPersonId: 'P-000002',
      viewer: people.find((p) => p.id === 'P-000004'),
      viewerPerms: new Set(['employee:edit_core', 'matter:reassign_ownership']),
      allPeople: people,
      teams: [],
      rbacConfig: getActiveTenantConfiguration().rbac,
      tenantConfig: getActiveTenantConfiguration(),
      canViewEmployment: false,
    });
    expect(previewNoHr.hrChecklist).toBeNull();
    expect(previewNoHr.counts.tasks).toBeGreaterThanOrEqual(505);

    // With canViewEmployment = true -> HR checklist is returned (array, non-null)
    const previewWithHr = await loadLeaverHandoverPreviewForViewer(ctx, {
      leaverPersonId: 'P-000002',
      viewer: people.find((p) => p.id === 'P-000001'),
      viewerPerms: new Set(['employee:edit_core', 'matter:reassign_ownership', 'employee:hr_restricted']),
      allPeople: people,
      teams: [],
      rbacConfig: getActiveTenantConfiguration().rbac,
      tenantConfig: getActiveTenantConfiguration(),
      canViewEmployment: true,
    });
    expect(previewWithHr.hrChecklist).not.toBeNull();
    expect(previewWithHr.counts.tasks).toBeGreaterThanOrEqual(505);

    // Page loader check (loadPersonDetailPageData) stays consistent and returns leaverHandoverPreview
    const pageData = await runAsTestActor(
      'P-000001',
      () => loadPersonDetailPageData('P-000001', 'P-000002'),
      ctx,
    );
    expect(pageData && !('redirectTo' in pageData)).toBe(true);
    if (pageData && !('redirectTo' in pageData)) {
      expect(pageData.leaverHandoverPreview?.counts.tasks).toBeGreaterThanOrEqual(505);
    }
  }, 30_000);

  it('3. confirmation task and profile page are identical WITH vs WITHOUT hidden barred & staff matters (runner === toEmployeeId) while allowed viewer sees them (R1134-R1135, R1138)', async () => {
    const runSide = async (tenantId: string, withHidden: boolean) => {
      const ctx = await seedTenant(tenantId);
      await markLeaver(ctx, 'P-000002');
      const recipRow = (await getPartyRepository().getPersonById<Person>(ctx, 'P-000004'))!;
      await getPartyRepository().putPerson(ctx, {
        ...recipRow,
        permissionOverrides: {
          grant: ['employee:edit_core', 'matter:reassign_ownership'],
          revoke: ['matter:restricted:access'],
        },
      });
      const recipCtx = makeCtx(tenantId, 'P-000004', ['partner', 'fee_earner'], true);

      const matters = await getMatterRepository().listAllMattersUnfiltered<Matter>(ctx);
      const open = matters.filter(
        (m) => m.matterStatusId === 'matter_status.active' && !m.isStaffMatter && !m.hasEthicalWall,
      );
      const [visM, barM, stfM] = open;
      const direct = await createDirectMigrationClient({ ctx });
      try {
        await direct.query(
          `UPDATE public.matters SET responsible_fee_earner_id = 'P-000003', responsible_partner_id = 'P-000003', supervisor_id = 'P-000003',
                  opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || '{"relationshipPartnerId":"P-000003","recordOwnerId":"P-000003","teamMemberIds":[]}'::jsonb
            WHERE tenant_id = $1 AND id = ANY($2::text[])`,
          [tenantId, [barM!.id, stfM!.id]],
        );
        await direct.query(
          `UPDATE public.tasks SET assigned_person_id = 'P-000003', assigned_person_ids_json = '["P-000003"]'::jsonb
            WHERE tenant_id = $1 AND (assigned_person_id = 'P-000002' OR assigned_person_ids_json ? 'P-000002')
              AND EXISTS (SELECT 1 FROM public.task_linked_records tlr WHERE tlr.tenant_id = $1 AND tlr.task_id = tasks.id AND tlr.record_type = 'matter' AND tlr.record_id = ANY($2::text[]))`,
          [tenantId, [barM!.id, stfM!.id]],
        );
        await direct.query(
          `UPDATE public.enquiries SET assigned_to_id = 'P-000003' WHERE tenant_id = $1 AND converted_matter_id = ANY($2::text[])`,
          [tenantId, [barM!.id, stfM!.id]],
        );
        await direct.query(
          `UPDATE public.quotes SET prepared_by_id = 'P-000003' WHERE tenant_id = $1 AND converted_matter_id = ANY($2::text[])`,
          [tenantId, [barM!.id, stfM!.id]],
        );
        await direct.query(
          `UPDATE public.key_dates SET responsible_person_ids = '["P-000003"]'::jsonb WHERE tenant_id = $1 AND matter_id = ANY($2::text[])`,
          [tenantId, [barM!.id, stfM!.id]],
        );
        await direct.query(
          `UPDATE public.register_records SET owner_id = 'P-000003', assigned_approver_id = NULL WHERE tenant_id = $1 AND matter_id = ANY($2::text[])`,
          [tenantId, [barM!.id, stfM!.id]],
        );
        await direct.query(
          `UPDATE public.matters SET responsible_fee_earner_id = 'P-000002' WHERE tenant_id = $1 AND id = $2`,
          [tenantId, visM!.id],
        );
        if (withHidden) {
          await direct.query(
            `UPDATE public.matters SET responsible_fee_earner_id = 'P-000002' WHERE tenant_id = $1 AND id = $2`,
            [tenantId, barM!.id],
          );
          await direct.query(
            `UPDATE public.matters SET is_staff_matter = true, client_type = 'person', client_id = 'P-000004', responsible_fee_earner_id = 'P-000002',
                    restricted_access_user_ids_json = '["P-000002","P-000003"]'::jsonb,
                    opening_record_json = COALESCE(opening_record_json, '{}'::jsonb) || '{"hasRestrictedAccessUserIds":true,"restrictedAccessUserIdsFallback":["P-000002","P-000003"]}'::jsonb
              WHERE tenant_id = $1 AND id = $2`,
            [tenantId, stfM!.id],
          );
        }
      } finally {
        await direct.end();
      }
      if (withHidden) {
        const rcCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner'], true);
        await runAsTestActor(
          'P-000003',
          () =>
            createInformationBarrierRecord(
              {
                name: 'UI non-disclosure barrier',
                reason: 'Non-disclosure test',
                approvedByPersonId: 'P-000038',
                targets: [{ targetType: 'matter', targetId: barM!.id }],
                principals: [
                  { personId: 'P-000003', effect: 'allow' },
                  { personId: 'P-000002', effect: 'allow' },
                ],
              },
              'P-000003',
            ),
          rcCtx,
        );
      }

      const profileBefore = await runAsTestActor(
        'P-000004',
        () => loadPersonDetailPageData('P-000004', 'P-000002'),
        recipCtx,
      );
      const res = await runAsTestActor(
        'P-000004',
        () => reassignLeaverOwnedRecords('P-000002', 'P-000004', 'P-000004'),
        recipCtx,
      );
      const ho = (await new TenantMatterHandoverRepository().getHandoverById(
        recipCtx,
        res.handoverId!,
      ))!;
      const taskPage = await runAsTestActor(
        'P-000004',
        () => loadTaskDetailPageData('P-000004', ho.confirmationTaskId!),
        recipCtx,
      );

      // Allowed viewer (P-000003) sees barred matter count on confirmation summary
      const rcCtx = makeCtx(tenantId, 'P-000003', ['risk_compliance', 'partner'], true);
      const peopleAll = await getPartyRepository().listAllPeople<Person>(rcCtx);
      const allowedConfirm = await loadLeaverHandoverConfirmationSummary(rcCtx, {
        confirmationTaskId: ho.confirmationTaskId!,
        taskStatus: 'To do',
        viewerId: 'P-000003',
        viewer: peopleAll.find((p) => p.id === 'P-000003'),
        viewerPerms: new Set(['matter:edit', 'matter:restricted:access']),
        allPeople: peopleAll,
        teams: [],
        rbacConfig: getActiveTenantConfiguration().rbac,
        tenantConfig: getActiveTenantConfiguration(),
      });

      return {
        profileCounts:
          profileBefore && !('redirectTo' in profileBefore)
            ? profileBefore.leaverHandoverPreview?.counts
            : null,
        confirmCounts: taskPage?.leaverConfirmation?.movedCounts ?? null,
        confirmNotice: taskPage?.leaverConfirmation?.notice ?? null,
        allowedMatterCount: allowedConfirm?.movedCounts.matters ?? 0,
      };
    };

    const off = await runSide('s206b-c6-nd-off', false);
    const on = await runSide('s206b-c6-nd-on', true);

    expect(on.profileCounts).toEqual(off.profileCounts);
    expect(on.confirmCounts).toEqual(off.confirmCounts);
    expect(on.confirmNotice).toBe(off.confirmNotice);
    expect(on.allowedMatterCount).toBe(off.allowedMatterCount + 1);
  }, 30_000);
});
