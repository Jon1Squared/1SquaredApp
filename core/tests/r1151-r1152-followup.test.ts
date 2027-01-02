import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  TenantMigrationRunner,
  resolveTenantFromVerifiedToken,
  type TenantContext,
} from '../src/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantConfiguration,
  getCatalogueRepository,
  getHrAndRbacRepository,
  getMatterHandoverRepository,
  getPartyRepository,
  getRegisterRepository,
  getTaskWorkflowRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import {
  clearMigratedPostgresModulesForTenant,
  importFirmStoreModulesToPostgres,
} from '@/server/storePostgresImport';
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import { saveTaskRecord } from '@/server/services';
import {
  loadHomePageData,
  loadTaskDetailPageData,
  loadTasksListPageData,
} from '@/server/pageLoaders';
import { saveTaskAction } from '@/app/actions';
import {
  loadLeaverHandoverPreviewForViewer,
  reassignLeaverOwnedRecords,
} from '@/server/leaverHandoverServices';
import { createDefaultEmploymentRecord } from '@/domain/employment';
import type { PermissionKey } from '@platform/core';
import type { Person, Team } from '@/domain/types';

vi.mock('next/cache', () => ({
  revalidatePath: () => undefined,
  revalidateTag: () => undefined,
  unstable_cache: (fn: unknown) => fn,
}));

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
    correlationId: `corr-r1151-${tenantId}-${actorId}`,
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
  const runner = new TenantMigrationRunner();
  await runner.applyUp(ctx, CORE_TENANT_MIGRATIONS);
  const seed = createSeedStore();
  await clearMigratedPostgresModulesForTenant({ ctx });
  await importFirmStoreModulesToPostgres({
    ctx,
    store: seed,
    tenantConfig: { ...getActiveTenantConfiguration(), tenantId },
  });
  return { ctx, seed };
}

function hasExcludedPersonIdsAnywhere(value: unknown): boolean {
  const seen = new WeakSet<object>();
  const walk = (v: unknown): boolean => {
    if (v === null || typeof v !== 'object') return false;
    if (seen.has(v)) return false;
    seen.add(v);
    if (Array.isArray(v)) return v.some(walk);
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (k === 'excludedPersonIds') return true;
      if (walk(child)) return true;
    }
    return false;
  };
  return walk(value);
}

describe('WP2 follow-ups: R1151, R1152 and R1176', () => {
  afterEach(() => {
    setTestActorSession(null);
    setActiveTenantConfigForTesting(null);
    vi.restoreAllMocks();
  });

  it('R1151: saveTaskRecord preserves excludedPersonIds on edit, keeps refusing excluded assignee, and person merge repoints excludedPersonIds', async () => {
    const tenantId = 'r1151-persist';
    const { ctx } = await seedTenant(tenantId);
    const people = await getPartyRepository().listAllPeople<Person>(ctx);
    const actor = people.find((p) => p.id === 'P-000001')!;
    const subject = people.find((p) => p.id === 'P-000004')!;
    const extraExcluded = people.find((p) => p.id === 'P-000005')!;
    const mergeSource = people.find((p) => p.id === 'P-000006')!;

    const taskRepo = getTaskWorkflowRepository();
    const taskId = await taskRepo.allocateNextTaskId(ctx);
    await taskRepo.putTask(ctx, {
      id: taskId,
      reference: taskId,
      title: 'Staff matter handover review',
      description: 'Initial review description',
      taskTypeId: 'task_type.review',
      priorityId: 'task_priority.high',
      dueAt: '2027-01-15T12:00:00.000Z',
      assignedTeamId: null,
      assignedPersonId: actor.id,
      assignedPersonIds: [actor.id],
      multiAssigneeMode: 'shared',
      status: 'To do',
      linkedRecords: [],
      autoTrigger: 'staff_matter_leaver_reassignment',
      excludedPersonIds: [subject.id, mergeSource.id],
      createdById: actor.id,
      createdAt: '2027-01-01T10:00:00.000Z',
      updatedById: actor.id,
      updatedAt: '2027-01-01T10:00:00.000Z',
      completedById: null,
      completedAt: null,
      comments: [],
    });

    const editRes = await runAsTestActor(
      actor.id,
      () =>
        saveTaskRecord(
          {
            id: taskId,
            title: 'Staff matter handover review',
            description: 'Updated description text',
            dueAt: '2027-01-15T12:00:00.000Z',
            assignedPersonIds: [actor.id],
            status: 'To do',
          },
          actor.id,
        ),
      ctx,
    );
    expect(editRes.task).toBeDefined();

    const afterEdit = await taskRepo.getTaskById(ctx, taskId, { includeRestricted: true });
    expect(afterEdit?.excludedPersonIds).toEqual([subject.id, mergeSource.id]);

    // Attempting to assign to the excluded person must still be refused after the edit.
    const badAssign = await runAsTestActor(
      actor.id,
      () =>
        saveTaskRecord(
          {
            id: taskId,
            title: 'Staff matter handover review',
            description: 'Updated description text',
            dueAt: '2027-01-15T12:00:00.000Z',
            assignedPersonIds: [subject.id],
            status: 'To do',
          },
          actor.id,
        ),
      ctx,
    );
    expect(badAssign.task).toBeUndefined();
    expect(badAssign.error).toBeTruthy();

    // Merging mergeSource into extraExcluded must repoint excludedPersonIds.
    const mergedSourcePerson = {
      ...mergeSource,
      mergedIntoId: extraExcluded.id,
      mergedAt: '2027-01-01T11:00:00.000Z',
    };
    await getPartyRepository().executeMergeInTransaction(ctx, {
      recordType: 'person',
      survivorId: extraExcluded.id,
      mergedId: mergeSource.id,
      survivorPerson: extraExcluded,
      mergedPerson: mergedSourcePerson,
      barrierMergeAuth: {
        actorId: actor.id,
        canManageBarriersWithMfa: true,
        bypassBarrierCheck: true,
      },
    });
    const afterMerge = await taskRepo.getTaskById(ctx, taskId, { includeRestricted: true });
    expect(afterMerge?.excludedPersonIds).toContain(extraExcluded.id);
    expect(afterMerge?.excludedPersonIds).toContain(subject.id);
    expect(afterMerge?.excludedPersonIds).not.toContain(mergeSource.id);
  });

  it('R1176: excludedPersonIds is stripped from task detail, task list, Home and saveTaskAction for both admin and partner', async () => {
    const tenantId = 'r1176-strip';
    const { ctx } = await seedTenant(tenantId);
    const people = await getPartyRepository().listAllPeople<Person>(ctx);
    const employees = people.filter((p) => p.isEmployee && !p.mergedIntoId);
    const adminUser = employees.find((p) => p.id === 'P-000001')!;
    const rawPartnerUser = employees.find((p) => p.id === 'P-000002')!;
    const excluded = employees.find((p) => p.id === 'P-000004')!;
    const partnerUser = await getPartyRepository().putPerson(ctx, {
      ...rawPartnerUser,
      permissionOverrides: {
        grant: ['matter:restricted:access'],
        revoke: [],
      },
    });

    const taskRepo = getTaskWorkflowRepository();
    const taskId = await taskRepo.allocateNextTaskId(ctx);
    await taskRepo.putTask(ctx, {
      id: taskId,
      reference: taskId,
      title: 'Restricted review task for stripping',
      description: 'Verify stripping',
      taskTypeId: 'task_type.review',
      priorityId: 'task_priority.high',
      dueAt: '2027-01-15T12:00:00.000Z',
      assignedTeamId: null,
      assignedPersonId: partnerUser.id,
      assignedPersonIds: [adminUser.id, partnerUser.id],
      multiAssigneeMode: 'shared',
      status: 'To do',
      linkedRecords: [],
      autoTrigger: 'staff_matter_leaver_reassignment',
      excludedPersonIds: [excluded.id],
      createdById: adminUser.id,
      createdAt: '2027-01-01T10:00:00.000Z',
      updatedById: adminUser.id,
      updatedAt: '2027-01-01T10:00:00.000Z',
      completedById: null,
      completedAt: null,
      comments: [],
    });

    for (const [label, user, roles] of [
      ['admin', adminUser, ['admin']],
      ['partner', partnerUser, ['partner']],
    ] as const) {
      const userCtx = makeCtx(tenantId, user.id, roles);

      const detail = await loadTaskDetailPageData(user.id, taskId, { tenantCtx: userCtx });
      expect(detail, `${label} detail`).not.toBeNull();
      expect(hasExcludedPersonIdsAnywhere(detail), `${label} detail leak`).toBe(false);

      const list = await loadTasksListPageData(user.id, { tenantCtx: userCtx });
      expect(hasExcludedPersonIdsAnywhere(list), `${label} list leak`).toBe(false);

      const home = await loadHomePageData(user.id, undefined, { tenantCtx: userCtx });
      expect(hasExcludedPersonIdsAnywhere(home), `${label} home leak`).toBe(false);

      setTestActorSession(user.id, {
        tenantId,
        roles: [...roles],
        mfaVerified: true,
      });
      const saved = await saveTaskAction({
        id: taskId,
        title: 'Restricted review task for stripping',
        description: `Edited by ${label}`,
        dueAt: '2027-01-15T12:00:00.000Z',
        assignedPersonIds: [adminUser.id, partnerUser.id],
        status: 'To do',
      });
      setTestActorSession(null);
      expect(saved.task, `${label} saveTaskAction error=${saved.error ?? saved.code ?? 'unknown'}`).toBeDefined();
      expect(hasExcludedPersonIdsAnywhere(saved), `${label} saveTaskAction leak`).toBe(false);
    }

    // Stored record in DB must still retain excludedPersonIds!
    const stored = await taskRepo.getTaskById(ctx, taskId, { includeRestricted: true });
    expect(stored?.excludedPersonIds).toEqual([excluded.id]);
  });

  it('R1152: leaver handover preview counts each flagged_manual record once and drops reassigned ones', async () => {
    const tenantId = 'r1152-flagged';
    const { ctx } = await seedTenant(tenantId);
    const people = await getPartyRepository().listAllPeople<Person>(ctx);
    const teams = await getHrAndRbacRepository().listAllTeams<Team>(ctx);
    const values = await getCatalogueRepository().listAllChoiceValues(ctx);
    const runner = people.find((p) => p.id === 'P-000001')!;
    const leaver = people.find((p) => p.id === 'P-000002')!;
    const recipient = people.find((p) => p.id === 'P-000004')!; // legal_secretary / no cdd:record if overridden
    const cddClient1 = people.find((p) => !p.isEmployee && !p.mergedIntoId)!;
    const cddClient2 = people.find(
      (p) => !p.isEmployee && !p.mergedIntoId && p.id !== cddClient1.id,
    )!;

    // Revoke cdd:view/cdd:record on recipient so leaver handover flags both cdd records.
    const noCddRecipient = await getPartyRepository().putPerson<Person>(ctx, {
      ...recipient,
      permissionOverrides: {
        grant: [],
        revoke: ['cdd:view', 'cdd:record', 'register:approve'] as PermissionKey[],
      },
    });
    const updatedPeople = people.map((p) => (p.id === noCddRecipient.id ? noCddRecipient : p));

    // Mark leaver as Leaver.
    await getPartyRepository().putPerson(ctx, {
      ...leaver,
      employment: {
        ...(leaver.employment ??
          createDefaultEmploymentRecord({
            person: leaver,
            allPeople: updatedPeople,
            byId: runner.id,
            status: 'Leaver',
          })),
        status: 'Leaver',
      },
    });

    const regRepo = getRegisterRepository();
    const cdd1Id = await regRepo.allocateNextRecordId(ctx, { idPrefix: 'CDD' });
    const cdd2Id = await regRepo.allocateNextRecordId(ctx, { idPrefix: 'CDD' });
    for (const [id, clientId] of [
      [cdd1Id, cddClient1.id],
      [cdd2Id, cddClient2.id],
    ] as const) {
      await regRepo.createRegisterRecord(ctx, {
        id,
        registerTypeKey: 'cdd',
        reference: id,
        title: `CDD check ${id}`,
        status: 'in_progress',
        ownerId: leaver.id,
        assignedApproverId: null,
        personId: clientId,
        organisationId: null,
        matterId: null,
        dueAt: '2027-06-01T00:00:00.000Z',
        reviewAt: null,
        fieldValues: {},
        createdById: runner.id,
      });
    }

    // Run leaver handover -> flags both cdd records as flagged_manual.
    const handoverRes = await runAsTestActor(
      runner.id,
      () => reassignLeaverOwnedRecords(leaver.id, noCddRecipient.id, runner.id),
      ctx,
    );
    expect(handoverRes.handoverId).toBeDefined();

    // Confirm both flagged rows exist in matter_handover_items.
    const handoverRepo = getMatterHandoverRepository();
    const flaggedRows = await handoverRepo.withTenantReadTransaction(ctx, (tx) =>
      tx.query<{ record_id: string }>(
        `SELECT record_id FROM public.matter_handover_items WHERE tenant_id = $1 AND outcome = 'flagged_manual' AND record_id = ANY($2::text[])`,
        [ctx.tenantId, [cdd1Id, cdd2Id]],
      ),
    );
    expect(flaggedRows.rows.map((r) => r.record_id).sort()).toEqual([cdd1Id, cdd2Id].sort());

    const freshPeople = await getPartyRepository().listAllPeople<Person>(ctx);
    const runnerPerms = new Set<PermissionKey>([
      'cdd:view',
      'cdd:record',
      'register:view',
      'register:create',
      'register:edit',
      'register:approve',
      'matter:edit',
      'matter:reassign_ownership',
      'matter:restricted:access',
      'barrier:view',
      'barrier:manage',
      'employee:view_core',
      'employee:edit_core',
      'undertaking:manage',
      'quote:view',
      'keydate:view',
    ]);

    const activeCfg = { ...getActiveTenantConfiguration(), tenantId };
    const preview = await loadLeaverHandoverPreviewForViewer(ctx, {
      leaverPersonId: leaver.id,
      viewer: runner,
      viewerPerms: runnerPerms,
      allPeople: freshPeople,
      teams,
      rbacConfig: activeCfg.rbac,
      tenantConfig: activeCfg,
      canViewEmployment: true,
    });

    // Flagged records must include both CDD rows, have ZERO overlap with counts,
    // and drop by 1 when cdd1Id is manually reassigned away!
    const flaggedIds = (preview.flaggedManualItems ?? []).map((i) => i.recordId);
    expect(flaggedIds).toContain(cdd1Id);
    expect(flaggedIds).toContain(cdd2Id);
    const flaggedBefore = preview.flaggedManualCount ?? 0;
    expect(flaggedBefore).toBeGreaterThanOrEqual(2);
    expect(preview.counts.registerRecords).toBe(0);
    expect(preview.counts.total).toBe(
      preview.counts.matters +
        preview.counts.tasks +
        preview.counts.enquiries +
        preview.counts.quotes +
        preview.counts.keyDates +
        preview.counts.registerRecords +
        preview.counts.people +
        preview.counts.organisations,
    );

    // Manually reassign one flagged record away -> flaggedManualCount drops by 1.
    await regRepo.withTenantTransaction(ctx, async (tx) => {
      await regRepo.updateRegisterRecordOwnerInTx(tx, ctx, {
        recordId: cdd1Id,
        newOwnerId: runner.id,
        updatedById: runner.id,
      });
    });

    const previewAfter = await loadLeaverHandoverPreviewForViewer(ctx, {
      leaverPersonId: leaver.id,
      viewer: runner,
      viewerPerms: runnerPerms,
      allPeople: freshPeople,
      teams,
      rbacConfig: activeCfg.rbac,
      tenantConfig: activeCfg,
      canViewEmployment: true,
    });
    expect(previewAfter.flaggedManualCount).toBe(flaggedBefore - 1);
    expect((previewAfter.flaggedManualItems ?? []).map((i) => i.recordId)).not.toContain(cdd1Id);
    expect((previewAfter.flaggedManualItems ?? []).map((i) => i.recordId)).toContain(cdd2Id);
    expect(previewAfter.counts.registerRecords).toBe(0);
    expect(values.length).toBeGreaterThan(0);
  });
});
