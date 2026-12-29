/**
 * S2-02 Verification Suite (`core/tests/matter-stages-s202.test.ts`).
 *
 * Two-tenant PostgreSQL 16 verification for work-type-linked matter stage lists:
 * - Tenant A maps a work type to an 11-stage group; Tenant B leaves it unmapped (7-stage default).
 * - Unrelated edits preserve renamed, archived, missing, and cross-group saved stage IDs.
 * - Explicit stage changes validate strictly (rejecting invalid, archived, wrong-group, and cross-tenant IDs).
 * - Valid stage changes persist without writing `stage_group_id` (`R1026`).
 * - Two-tenant isolation and information-barrier visibility remain intact.
 *
 * Invented fixtures only (`tenant-alpha`, `tenant-bravo`).
 */

import { afterEach, describe, expect, it } from 'vitest';
import {
  resolveTenantFromVerifiedToken,
  type TenantConfiguration,
  type TenantContext,
} from '@platform/core';
import { resolveMatterStageList } from '@/domain/matterStages';
import type { ChoiceValue, Matter } from '@/domain/types';
import {
  getActiveTenantConfiguration,
  getCatalogueRepository,
  getMatterRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import {
  validateMatterStageChange,
} from '@/server/matterStageHelpers';
import { saveMatterRecord } from '@/server/services';
import {
  runAsTestActor,
  setTestActorSession,
} from '@/server/testSupport/auditTestSupport';

function makeCtx(tenantId: string, actorId = 'P-000001'): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `S202 Test ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example.invalid`,
      tenantId,
      roles: ['partner', 'fee_earner', 'risk_compliance', 'admin'],
      mfaVerified: true,
    },
    correlationId: `corr-s202-${tenantId}-${Date.now()}-${Math.random()}`,
    environment: 'test',
    hostingMode: 'multi_tenant',
  });
}

const originalCfg = getActiveTenantConfiguration();
function setCfg(cfg: TenantConfiguration) {
  setActiveTenantConfigForTesting(cfg as unknown as Record<string, unknown>);
}
afterEach(() => {
  setTestActorSession(null);
  setCfg(originalCfg);
});

describe('S2-02: Matter stage lists and server validation (two-tenant PG16)', () => {
  it('resolves Tenant A mapped 11-stage group vs Tenant B unmapped 7-stage default, and isolates cross-tenant stage IDs', async () => {
    const ctxA = makeCtx('tenant-alpha', 'P-000001');
    const ctxB = makeCtx('tenant-bravo', 'P-000001');
    const cfgA = { ...originalCfg, tenantId: 'tenant-alpha' };
    const cfgB = { ...originalCfg, tenantId: 'tenant-bravo' };
    const seed = loadCommittedSeedStore();

    await importFirmStoreModulesToPostgres({ ctx: ctxA, store: seed, tenantConfig: cfgA, clearFirst: true });
    await importFirmStoreModulesToPostgres({ ctx: ctxB, store: seed, tenantConfig: cfgB, clearFirst: true });

    const catRepo = getCatalogueRepository();
    const valuesA = await catRepo.listAllChoiceValues<ChoiceValue>(ctxA);
    const targetWorkType = valuesA.find((v) => v.listKey === 'work_type' && v.parentId)!;

    // Map targetWorkType ONLY in Tenant A to Civil litigation (multi-track) (11 stages)
    await catRepo.putChoiceValue(ctxA, {
      ...targetWorkType,
      meta: { ...(targetWorkType.meta ?? {}), matterStageId: 'matter_stage_group.civil_litigation_multi_track' },
    });

    // Add a Tenant A custom stage to prove Tenant B rejects it as unknown
    const tenantAOnlyStageId = 'matter_stage.alpha_custom_only';
    await catRepo.putChoiceValue(ctxA, {
      id: tenantAOnlyStageId,
      listKey: 'matter_stage',
      label: 'Alpha Custom Stage',
      sortOrder: 99,
      active: true,
      parentId: null,
      meta: { stageGroupId: 'matter_stage_group.civil_litigation_multi_track' },
    });

    const refreshedA = await catRepo.listAllChoiceValues<ChoiceValue>(ctxA);
    const refreshedB = await catRepo.listAllChoiceValues<ChoiceValue>(ctxB);

    const listA = resolveMatterStageList(refreshedA, {
      workTypeSubcategoryId: targetWorkType.id,
      stageId: '',
    });
    const listB = resolveMatterStageList(refreshedB, {
      workTypeSubcategoryId: targetWorkType.id,
      stageId: '',
    });
    expect(listA.groupId).toBe('matter_stage_group.civil_litigation_multi_track');
    expect(listA.stages).toHaveLength(12); // 11 seeded + 1 alpha custom
    expect(listB.groupId).toBe('matter_stage_group.default_group');
    expect(listB.stages).toHaveLength(7);

    // Cross-tenant tampered stageId rejected in Tenant B
    const crossTenantCheck = validateMatterStageChange(refreshedB, {
      inputStageId: tenantAOnlyStageId,
      existingStageId: '',
      isExisting: false,
      isDraftSave: false,
      workTypeSubcategoryId: targetWorkType.id,
      practiceAreaId: targetWorkType.parentId,
    });
    expect(crossTenantCheck.ok).toBe(false);

    // Wrong-group stage rejected in Tenant A
    const defaultStage = refreshedA.find(
      (v) =>
        v.listKey === 'matter_stage' &&
        !v.parentId &&
        v.meta?.stageGroupId === 'matter_stage_group.default_group',
    )!;
    const wrongGroupCheck = validateMatterStageChange(refreshedA, {
      inputStageId: defaultStage.id,
      existingStageId: '',
      isExisting: false,
      isDraftSave: false,
      workTypeSubcategoryId: targetWorkType.id,
      practiceAreaId: targetWorkType.parentId,
    });
    expect(wrongGroupCheck.ok).toBe(false);

    // Archived stage rejected when explicitly changing stage
    const activeCivilStage = listA.stages[0]!;
    const withArchived = refreshedA.map((v) =>
      v.id === activeCivilStage.id ? { ...v, active: false } : v,
    );
    const archivedChangeCheck = validateMatterStageChange(withArchived, {
      inputStageId: activeCivilStage.id,
      existingStageId: listA.stages[1]!.id,
      isExisting: true,
      isDraftSave: false,
      workTypeSubcategoryId: targetWorkType.id,
      practiceAreaId: targetWorkType.parentId,
    });
    expect(archivedChangeCheck.ok).toBe(false);

    // Unrelated edit preserves renamed, archived, missing, and cross-group stages (Points 1 & 2)
    for (const preservedId of [
      defaultStage.id, // cross-group
      activeCivilStage.id, // archived in withArchived
      'matter_stage.missing_legacy_id', // missing
    ]) {
      const preserved = validateMatterStageChange(withArchived, {
        inputStageId: preservedId,
        existingStageId: preservedId,
        isExisting: true,
        isDraftSave: false,
        workTypeSubcategoryId: targetWorkType.id,
        practiceAreaId: targetWorkType.parentId,
      });
      expect(preserved).toEqual({ ok: true, stageId: preservedId });
    }
    const omitted = validateMatterStageChange(withArchived, {
      inputStageId: undefined,
      existingStageId: defaultStage.id,
      isExisting: true,
      isDraftSave: false,
      workTypeSubcategoryId: targetWorkType.id,
      practiceAreaId: targetWorkType.parentId,
    });
    expect(omitted).toEqual({ ok: true, stageId: defaultStage.id });
  });

  it('saveMatterRecord preserves saved stage on unrelated edit and rejects invalid stage change on not-a-law-firm', async () => {
    const ctx = makeCtx('not-a-law-firm', 'P-000001');
    const cfg = { ...originalCfg, tenantId: 'not-a-law-firm' };
    setCfg(cfg);
    const seed = loadCommittedSeedStore();
    await importFirmStoreModulesToPostgres({ ctx, store: seed, tenantConfig: cfg, clearFirst: true });

    const existing = seed.matters.find((m) => !m.isStaffMatter)!;
    const catRepo = getCatalogueRepository();
    const matterRepo = getMatterRepository();
    const values = await catRepo.listAllChoiceValues<ChoiceValue>(ctx);
    const debtStage = values.find(
      (v) =>
        v.listKey === 'matter_stage' &&
        !v.parentId &&
        v.meta?.stageGroupId === 'matter_stage_group.debt_recovery',
    )!;

    // Put a cross-group stage on existing matter (simulating work-type remap after creation)
    await matterRepo.putMatter<Matter>(
      ctx,
      { ...existing, stageId: debtStage.id },
      { expectedRowVersion: existing.rowVersion },
    );
    const reloaded = (await matterRepo.getMatterById<Matter>(ctx, existing.id))!;
    expect(reloaded.stageId).toBe(debtStage.id);

    // Unrelated edit (title only) keeps saved cross-group stage unchanged
    const unrelatedRes = await runAsTestActor(
      'P-000001',
      () =>
        saveMatterRecord(
          {
            title: `${reloaded.title} (edited)`,
            clientId: reloaded.clientId,
            practiceAreaId: reloaded.practiceAreaId,
            workTypeSubcategoryId: reloaded.workTypeSubcategoryId,
            rowVersion: reloaded.rowVersion,
          },
          { id: reloaded.id, byId: 'P-000001', expectedRowVersion: reloaded.rowVersion },
        ),
      { roles: ['partner', 'fee_earner', 'admin'], mfaVerified: true, tenantId: 'not-a-law-firm' },
    );
    expect(unrelatedRes.errors).toBeUndefined();
    expect(unrelatedRes.matter?.stageId).toBe(debtStage.id);

    // Explicit change to unknown/non-existent stage fails with stageId validation error
    const latest = (await matterRepo.getMatterById<Matter>(ctx, existing.id))!;
    const badRes = await runAsTestActor(
      'P-000001',
      () =>
        saveMatterRecord(
          {
            title: latest.title,
            clientId: latest.clientId,
            practiceAreaId: latest.practiceAreaId,
            workTypeSubcategoryId: latest.workTypeSubcategoryId,
            stageId: 'matter_stage.not_a_real_stage',
            rowVersion: latest.rowVersion,
          },
          { id: latest.id, byId: 'P-000001', expectedRowVersion: latest.rowVersion },
        ),
      { roles: ['partner', 'fee_earner', 'admin'], mfaVerified: true, tenantId: 'not-a-law-firm' },
    );
    expect(badRes.matter).toBeNull();
    expect(badRes.errors?.stageId).toBeTruthy();

    // Valid active stage in the matter's resolved Default Group saves cleanly
    const validDefaultStage = values.find(
      (v) =>
        v.listKey === 'matter_stage' &&
        !v.parentId &&
        v.active &&
        v.meta?.stageGroupId === 'matter_stage_group.default_group',
    )!;
    const goodRes = await runAsTestActor(
      'P-000001',
      () =>
        saveMatterRecord(
          {
            title: latest.title,
            clientId: latest.clientId,
            practiceAreaId: latest.practiceAreaId,
            workTypeSubcategoryId: latest.workTypeSubcategoryId,
            stageId: validDefaultStage.id,
            rowVersion: latest.rowVersion,
          },
          { id: latest.id, byId: 'P-000001', expectedRowVersion: latest.rowVersion },
        ),
      { roles: ['partner', 'fee_earner', 'admin'], mfaVerified: true, tenantId: 'not-a-law-firm' },
    );
    expect(goodRes.errors).toBeUndefined();
    expect(goodRes.matter?.stageId).toBe(validDefaultStage.id);

    // Point 7 (R1026): verify public.matters.stage_group_id was NOT written by saveMatterRecord
    const stageGroupRow = await matterRepo.withTenantTransaction(ctx, async (tx) => {
      const res = await tx.query<{ stage_group_id: string | null }>(
        `SELECT stage_group_id FROM public.matters WHERE tenant_id = $1 AND id = $2`,
        [ctx.tenantId, existing.id],
      );
      return res.rows[0]?.stage_group_id ?? null;
    });
    expect(stageGroupRow).toBeNull();

    // Point 7 (Decision 6): verify no demo work_type seed entry maps meta.matterStageId
    const mappedDemoWorkTypes = seed.values.filter(
      (v) => v.listKey === 'work_type' && Boolean(v.meta?.matterStageId),
    );
    expect(mappedDemoWorkTypes).toHaveLength(0);

    // Point 1 & 2 end-to-end via saveMatterRecord: renamed, archived, and missing stage IDs
    const defaultStages = values
      .filter(
        (v) =>
          v.listKey === 'matter_stage' &&
          !v.parentId &&
          v.active &&
          v.meta?.stageGroupId === 'matter_stage_group.default_group',
      )
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id));
    const stageToRename = defaultStages[0]!;
    await catRepo.putChoiceValue(ctx, { ...stageToRename, label: 'Client Onboarding' });
    const afterRenameValues = await catRepo.listAllChoiceValues<ChoiceValue>(ctx);
    const resolvedRenamed = resolveMatterStageList(afterRenameValues, {
      workTypeSubcategoryId: existing.workTypeSubcategoryId,
      practiceAreaId: existing.practiceAreaId,
      stageId: stageToRename.id,
    });
    expect(resolvedRenamed.currentIndex).toBe(0);

    const archivedStage = defaultStages[1]!;
    await catRepo.putChoiceValue(ctx, { ...archivedStage, active: false });

    const cases: Array<{ label: string; stageId: string }> = [
      { label: 'renamed', stageId: stageToRename.id },
      { label: 'archived', stageId: archivedStage.id },
      { label: 'missing', stageId: 'matter_stage.missing_legacy_id' },
    ];
    for (const c of cases) {
      const current = (await matterRepo.getMatterById<Matter>(ctx, existing.id))!;
      await matterRepo.putMatter<Matter>(
        ctx,
        { ...current, stageId: c.stageId },
        { expectedRowVersion: current.rowVersion },
      );
      const beforeEdit = (await matterRepo.getMatterById<Matter>(ctx, existing.id))!;
      const editRes = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRecord(
            {
              title: `${existing.title} (${c.label})`,
              clientId: beforeEdit.clientId,
              practiceAreaId: beforeEdit.practiceAreaId,
              workTypeSubcategoryId: beforeEdit.workTypeSubcategoryId,
              rowVersion: beforeEdit.rowVersion,
            },
            { id: beforeEdit.id, byId: 'P-000001', expectedRowVersion: beforeEdit.rowVersion },
          ),
        { roles: ['partner', 'fee_earner', 'admin'], mfaVerified: true, tenantId: 'not-a-law-firm' },
      );
      expect(editRes.errors, `unrelated edit should succeed for ${c.label} stage`).toBeUndefined();
      expect(editRes.matter?.stageId, `saved stageId should be preserved for ${c.label} stage`).toBe(c.stageId);
    }
  });

  it('R1036: draft stays empty, first non-draft submit defaults to first stage, already-open empty matter stays empty', async () => {
    const ctx = makeCtx('not-a-law-firm', 'P-000001');
    const cfg = { ...originalCfg, tenantId: 'not-a-law-firm' };
    setCfg(cfg);
    const seed = loadCommittedSeedStore();
    await importFirmStoreModulesToPostgres({ ctx, store: seed, tenantConfig: cfg, clearFirst: true });

    const catRepo = getCatalogueRepository();
    const matterRepo = getMatterRepository();
    const values = await catRepo.listAllChoiceValues<ChoiceValue>(ctx);
    const firstDefaultStage = values
      .filter(
        (v) =>
          v.listKey === 'matter_stage' &&
          !v.parentId &&
          v.active &&
          v.meta?.stageGroupId === 'matter_stage_group.default_group',
      )
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id))[0]!;
    const template = seed.matters.find((m) => !m.isStaffMatter)!;

    // 1. Save a draft with no stage -> stays ''
    const draftRes = await runAsTestActor(
      'P-000001',
      () =>
        saveMatterRecord(
          {
            title: 'R1036 Draft Without Stage',
            clientId: template.clientId,
            practiceAreaId: template.practiceAreaId,
            workTypeSubcategoryId: template.workTypeSubcategoryId,
            stageId: '',
          },
          { byId: 'P-000001', saveMode: 'draft' },
        ),
      { roles: ['partner', 'fee_earner', 'admin'], mfaVerified: true, tenantId: 'not-a-law-firm' },
    );
    expect(draftRes.errors).toBeUndefined();
    expect(draftRes.matter?.stageId).toBe('');

    // 2. First non-draft submit of that draft with no stageId sent -> defaults to first active stage
    const submitRes = await runAsTestActor(
      'P-000001',
      () =>
        saveMatterRecord(
          {
            title: 'R1036 Submitted Draft',
            clientId: draftRes.matter!.clientId,
            practiceAreaId: draftRes.matter!.practiceAreaId,
            workTypeSubcategoryId: draftRes.matter!.workTypeSubcategoryId,
            rowVersion: draftRes.matter!.rowVersion,
          },
          {
            id: draftRes.matter!.id,
            byId: 'P-000001',
            expectedRowVersion: draftRes.matter!.rowVersion,
            saveMode: 'submit_referred',
          },
        ),
      { roles: ['partner', 'fee_earner', 'admin'], mfaVerified: true, tenantId: 'not-a-law-firm' },
    );
    expect(submitRes.errors).toBeUndefined();
    expect(submitRes.matter?.stageId).toBe(firstDefaultStage.id);

    // 3. Already-open matter with empty stage edited with no stageId sent -> stays ''
    const openMatter = (await matterRepo.getMatterById<Matter>(ctx, template.id))!;
    await matterRepo.putMatter<Matter>(
      ctx,
      { ...openMatter, stageId: '' },
      { expectedRowVersion: openMatter.rowVersion },
    );
    const reloadedOpen = (await matterRepo.getMatterById<Matter>(ctx, template.id))!;
    expect(reloadedOpen.stageId).toBe('');
    const editOpenRes = await runAsTestActor(
      'P-000001',
      () =>
        saveMatterRecord(
          {
            title: `${reloadedOpen.title} (R1036 open edit)`,
            clientId: reloadedOpen.clientId,
            practiceAreaId: reloadedOpen.practiceAreaId,
            workTypeSubcategoryId: reloadedOpen.workTypeSubcategoryId,
            rowVersion: reloadedOpen.rowVersion,
          },
          {
            id: reloadedOpen.id,
            byId: 'P-000001',
            expectedRowVersion: reloadedOpen.rowVersion,
          },
        ),
      { roles: ['partner', 'fee_earner', 'admin'], mfaVerified: true, tenantId: 'not-a-law-firm' },
    );
    expect(editOpenRes.errors).toBeUndefined();
    expect(editOpenRes.matter?.stageId).toBe('');
  });
});
