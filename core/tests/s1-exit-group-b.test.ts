import { afterEach, describe, expect, it } from 'vitest';
import {
  getGlobalTenantPostgresPoolManager,
  resolveTenantFromVerifiedToken,
  TenantInformationBarrierRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantPartyRepository,
  TenantPmsRepository,
  TenantTaskWorkflowRepository,
  type TenantContext,
} from '@platform/core';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import { loadAndValidateTenantConfig } from '../src/config-engine';
import notALawFirmConfig from '../../client-not-a-law-firm/config/base.json';
import { rerunAutomaticPmsMatchingAction } from '@/app/actions';
import { isActionDenied } from '@/domain/actionResult';
import type { Matter, Organisation, Person, PmsLink, Task } from '@/domain/types';
import {
  getActiveTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { setTestEntraSessionOverride } from '@/server/entraAuth';
import { getPmsAdminSnapshot } from '@/server/financeServices';
import {
  getClientPmsViewBundle,
  reassignLeaverOwnedRecords,
  rerunAutomaticPmsMatching,
} from '@/server/services';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';

function makeTenantCtx(
  tenantId: string,
  actorId = 'P-000001',
  roles: readonly string[] = ['partner', 'risk_compliance', 'admin'],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Actor ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example`,
      tenantId,
      roles,
      mfaVerified,
    },
    correlationId: `s1-exit-b-${tenantId}-${actorId}`,
    environment: 'test',
    hostingMode: 'multi_tenant',
  });
}

function setSessionForActor(params: {
  personId: string;
  tenantId: string;
  roles: string[];
  mfaVerified?: boolean;
}) {
  setTestEntraSessionOverride({
    personId: params.personId,
    tenantId: params.tenantId,
    oid: `oid-${params.tenantId}-${params.personId}`,
    tid: `tid-${params.tenantId}`,
    sub: params.personId,
    email: `${params.personId.toLowerCase()}@${params.tenantId}.example`,
    displayName: `Actor ${params.personId}`,
    entraRoles: params.roles,
    mappedRoles: params.roles,
    entraGroups: [],
    mfaVerified: params.mfaVerified ?? true,
    amr: params.mfaVerified === false ? ['pwd'] : ['pwd', 'mfa'],
    authenticatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

describe('Stage 1 exit review — Group B (two-tenant PG16)', () => {
  const originalConfig = getActiveTenantConfiguration();

  afterEach(async () => {
    setTestEntraSessionOverride(null);
    setActiveTenantConfigForTesting(originalConfig as unknown as Record<string, unknown>);
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  it('R977: leaver barrier review dedupe counts only open review tasks inside write tx, raises second count-only review after completion, and isolates Tenant B', async () => {
    const tenantAlpha = 'tenant-alpha';
    const tenantBravo = 'tenant-bravo';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantAlpha, environment: 'test' },
        { tenantId: tenantBravo, environment: 'test' },
      ],
    });
    const ctxAlpha = makeTenantCtx(tenantAlpha, 'P-000001');
    const ctxBravo = makeTenantCtx(tenantBravo, 'P-000001');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha);
    await runner.applyUp(ctxBravo);

    const cfgAlpha = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantAlpha, hostingMode: 'multi_tenant' },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantBravo, hostingMode: 'multi_tenant' },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );

    const seed = createSeedStore(new Date('2026-11-15T10:00:00.000Z'));
    setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
    await importFirmStoreModulesToPostgres({
      ctx: ctxAlpha,
      tenantConfig: cfgAlpha as never,
      store: seed,
      clearFirst: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxBravo,
      tenantConfig: cfgBravo as never,
      store: seed,
      clearFirst: true,
    });

    const partyRepo = new TenantPartyRepository();
    const matterRepo = new TenantMatterRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    const taskRepo = new TenantTaskWorkflowRepository();

    const adminActor = seed.people.find((p) => p.id === 'P-000004')!;
    const rcActor = seed.people.find((p) => p.id === 'P-000003')!;
    const recipient = seed.people.find((p) => p.id === 'P-000002')!;
    const leaverTemplate = seed.people.find((p) => p.id === 'P-000010') ?? recipient;

    const leaverAlpha: Person = {
      ...structuredClone(leaverTemplate),
      id: 'P-LEAVER-R977-A',
      firstName: 'Llew',
      surname: 'LeaverAlphaR977',
      employment: {
        ...structuredClone(leaverTemplate.employment!),
        personId: 'P-LEAVER-R977-A',
        employeeNumber: 'EMP-R977-A',
        status: 'Leaver',
        feeEarner: leaverTemplate.employment?.feeEarner
          ? { ...leaverTemplate.employment.feeEarner, timekeeperCode: 'FER977A' }
          : null,
        payroll: null,
      },
    };
    const leaverBravo: Person = {
      ...structuredClone(leaverAlpha),
      id: 'P-LEAVER-R977-B',
      surname: 'LeaverBravoR977',
    };
    await partyRepo.putPerson(ctxAlpha, leaverAlpha);
    await partyRepo.putPerson(ctxBravo, leaverBravo);

    const barredOrg: Organisation = {
      ...structuredClone(seed.organisations[0]!),
      id: 'O-BARRED-R977-A',
      legalName: 'Secret Client Co R977 Ltd',
      clientReference: 'SEC977',
    };
    await partyRepo.putOrganisation(ctxAlpha, barredOrg);

    const barrieredMatter: Matter = {
      ...structuredClone(seed.matters[0]!),
      id: 'M-BARRED-R977-A',
      matterNumber: 'MAT-R977-SEC',
      title: 'Top Secret Barriered Matter R977',
      clientId: barredOrg.id,
      additionalClientIds: [],
      responsiblePartnerId: 'P-000001',
      leadFeeEarnerId: 'P-000001',
      teamMemberIds: ['P-000001'],
    };
    await matterRepo.putMatter(ctxAlpha, barrieredMatter);

    const barrier = await barrierRepo.withTenantTransaction(ctxAlpha, (tx) =>
      barrierRepo.createBarrierInTx(tx, ctxAlpha, {
        name: 'R977 Client Barrier',
        reason: 'Isolate Secret Client Co R977 Ltd',
        sourceKind: 'manual',
        approvedByPersonId: rcActor.id,
        createdByPersonId: rcActor.id,
        targets: [{ targetType: 'organisation', targetId: barredOrg.id }],
        principals: [
          { personId: 'P-000001', effect: 'allow' },
          { personId: rcActor.id, effect: 'allow' },
          { personId: recipient.id, effect: 'deny' },
        ],
      }),
    );

    const baseTask = (await taskRepo.listAllTasksUnfiltered<Task>(ctxAlpha))[0]!;
    const createOpenTaskOnMatter = async (taskId: string, title: string) => {
      await taskRepo.putTask(ctxAlpha, {
        ...structuredClone(baseTask),
        id: taskId,
        reference: taskId,
        title,
        description: '',
        status: 'To do',
        assignedTeamId: null,
        assignedPersonId: leaverAlpha.id,
        assignedPersonIds: [leaverAlpha.id],
        linkedKeyDateId: null,
        linkedRecords: [{ recordType: 'matter', recordId: barrieredMatter.id }],
        autoTrigger: null,
        idempotencyKey: undefined,
      });
    };

    const task1Id = 'T-R977-FIRST';
    await createOpenTaskOnMatter(task1Id, 'Confidential First Task R977');

    setSessionForActor({
      personId: adminActor.id,
      tenantId: tenantAlpha,
      roles: ['admin', 'managing_partner'],
      mfaVerified: true,
    });

    const expectedKey = `barrier-leaver-reassignment:${barrier.id}:${leaverAlpha.id}:${recipient.id}`;

    // 1. First handover raises 1st count-only review task
    const run1 = await reassignLeaverOwnedRecords(
      leaverAlpha.id,
      recipient.id,
      adminActor.id,
    );
    expect(isActionDenied(run1)).toBe(false);
    expect(run1.errors).toBeUndefined();

    const reviewsAfter1 = (
      await taskRepo.listVisibleTasks<Task>(ctxAlpha, rcActor.id, {
        includeRestricted: true,
      })
    ).filter((t) => t.idempotencyKey === expectedKey);
    expect(reviewsAfter1).toHaveLength(1);
    const review1 = reviewsAfter1[0]!;
    expect(review1.status).toBe('To do');
    expect(review1.description).toContain('1 open task');

    // 2. Complete the 1st review task ('Done')
    await taskRepo.putTask(ctxAlpha, {
      ...review1,
      status: 'Done',
      completedById: rcActor.id,
      completedAt: '2026-12-02T12:00:00.000Z',
      updatedById: rcActor.id,
      updatedAt: '2026-12-02T12:00:00.000Z',
    });

    // 3. Give the leaver a new open task on the barriered matter
    const task2Id = 'T-R977-SECOND';
    await createOpenTaskOnMatter(task2Id, 'Confidential Second Task R977');

    // 4. Second handover raises a SECOND count-only review task (ignoring the completed one)
    const run2 = await reassignLeaverOwnedRecords(
      leaverAlpha.id,
      recipient.id,
      adminActor.id,
    );
    expect(isActionDenied(run2)).toBe(false);
    expect(run2.errors).toBeUndefined();

    const reviewsAfter2 = (
      await taskRepo.listVisibleTasks<Task>(ctxAlpha, rcActor.id, {
        includeRestricted: true,
      })
    ).filter((t) => t.idempotencyKey === expectedKey);
    expect(reviewsAfter2).toHaveLength(2);
    const review2 = reviewsAfter2.find((t) => t.id !== review1.id)!;
    expect(review2).toBeDefined();
    expect(review2.status).toBe('To do');
    expect(review2.description).toContain('1 open task');
    expect(review2.title).not.toContain('Secret Client');
    expect(review2.description).not.toContain('Top Secret Barriered Matter');
    expect(review2.description).not.toContain('Confidential Second Task');

    // 5. While review2 is STILL open, a 3rd handover with another open task dedupes against open review2
    const task3Id = 'T-R977-THIRD';
    await createOpenTaskOnMatter(task3Id, 'Confidential Third Task R977');
    const run3 = await reassignLeaverOwnedRecords(
      leaverAlpha.id,
      recipient.id,
      adminActor.id,
    );
    expect(isActionDenied(run3)).toBe(false);
    const reviewsAfter3 = (
      await taskRepo.listVisibleTasks<Task>(ctxAlpha, rcActor.id, {
        includeRestricted: true,
      })
    ).filter((t) => t.idempotencyKey === expectedKey);
    expect(reviewsAfter3).toHaveLength(2);

    // 6. Rule 9 two-tenant isolation: Tenant B tasks untouched, tampered cross-tenant ID refused, forged claim rejected
    const bravoBeforeTasks = await taskRepo.listAllTasksUnfiltered<Task>(ctxBravo);
    expect(bravoBeforeTasks.some((t) => t.autoTrigger === 'barrier_leaver_reassignment')).toBe(
      false,
    );
    const crossTenantAttempt = await reassignLeaverOwnedRecords(
      leaverBravo.id,
      recipient.id,
      adminActor.id,
    );
    expect(isActionDenied(crossTenantAttempt)).toBe(true);
    const bravoAfterTasks = await taskRepo.listAllTasksUnfiltered<Task>(ctxBravo);
    expect(bravoAfterTasks.length).toBe(bravoBeforeTasks.length);

    setSessionForActor({
      personId: adminActor.id,
      tenantId: tenantBravo,
      roles: ['admin', 'managing_partner'],
      mfaVerified: true,
    });
    await expect(
      reassignLeaverOwnedRecords(leaverAlpha.id, recipient.id, adminActor.id),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
  });

  it('R961: rerunAutomaticPmsMatching preserves automatic links for barriered clients when run by an excluded admin while keeping PMS figures hidden and Tenant B isolated', async () => {
    const tenantAlpha = 'tenant-alpha';
    const tenantBravo = 'tenant-bravo';
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantAlpha, environment: 'test' },
        { tenantId: tenantBravo, environment: 'test' },
      ],
    });
    const ctxAlpha = makeTenantCtx(tenantAlpha, 'P-000001');
    const ctxBravo = makeTenantCtx(tenantBravo, 'P-000001');
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxAlpha);
    await runner.applyUp(ctxBravo);

    const cfgAlpha = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantAlpha, hostingMode: 'multi_tenant' },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantBravo, hostingMode: 'multi_tenant' },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );

    const seed = createSeedStore(new Date('2026-11-15T10:00:00.000Z'));
    setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
    await importFirmStoreModulesToPostgres({
      ctx: ctxAlpha,
      tenantConfig: cfgAlpha as never,
      store: seed,
      clearFirst: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxBravo,
      tenantConfig: cfgBravo as never,
      store: seed,
      clearFirst: true,
    });

    const pmsRepo = new TenantPmsRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    const adminActor = seed.people.find((p) => p.id === 'P-000004')!;
    const rcActor = seed.people.find((p) => p.id === 'P-000003')!;

    // Pick an automatic organisation PMS link (or automatic person link if present)
    const linksBefore = await pmsRepo.listPmsLinks<PmsLink>(ctxAlpha);
    const autoOrgLink = linksBefore.find(
      (l) => l.entityType === 'organisation' && l.matchedBy === 'auto_company_number',
    );
    expect(autoOrgLink).toBeDefined();
    const autoPersonLink = linksBefore.find(
      (l) => l.entityType === 'person' && l.matchedBy === 'auto_email',
    );

    const bravoLinksBefore = await pmsRepo.listPmsLinks<PmsLink>(ctxBravo);

    // Place an active client barrier on that organisation (and optional person) excluding adminActor
    await barrierRepo.withTenantTransaction(ctxAlpha, (tx) =>
      barrierRepo.createBarrierInTx(tx, ctxAlpha, {
        name: 'R961 Barriered PMS Client',
        reason: 'Exclude admin from PMS client while preserving auto PMS link on rematch',
        sourceKind: 'manual',
        approvedByPersonId: rcActor.id,
        createdByPersonId: rcActor.id,
        targets: [
          { targetType: 'organisation', targetId: autoOrgLink!.onesquaredId },
          ...(autoPersonLink
            ? [{ targetType: 'person' as const, targetId: autoPersonLink.onesquaredId }]
            : []),
        ],
        principals: [
          { personId: 'P-000001', effect: 'allow' },
          { personId: rcActor.id, effect: 'allow' },
          { personId: adminActor.id, effect: 'deny' },
        ],
      }),
    );

    // Admin outside the barrier reruns automatic PMS matching
    setSessionForActor({
      personId: adminActor.id,
      tenantId: tenantAlpha,
      roles: ['admin', 'managing_partner'],
      mfaVerified: true,
    });
    const rematchRes = await rerunAutomaticPmsMatchingAction();
    expect(isActionDenied(rematchRes)).toBe(false);
    expect(Object.keys(rematchRes)).toEqual(['totalLinks']);
    if (!isActionDenied(rematchRes)) {
      expect(rematchRes.totalLinks).toBeGreaterThanOrEqual(linksBefore.length);
    }

    // Verify automatic link(s) for the barriered client(s) were preserved
    const linksAfter = await pmsRepo.listPmsLinks<PmsLink>(ctxAlpha);
    const preservedOrgLink = linksAfter.find(
      (l) =>
        l.entityType === 'organisation' &&
        l.onesquaredId === autoOrgLink!.onesquaredId &&
        l.pmsCode === autoOrgLink!.pmsCode,
    );
    expect(preservedOrgLink).toBeDefined();
    expect(preservedOrgLink?.matchedBy).toBe('auto_company_number');
    if (autoPersonLink) {
      const preservedPersonLink = linksAfter.find(
        (l) =>
          l.entityType === 'person' &&
          l.onesquaredId === autoPersonLink.onesquaredId &&
          l.pmsCode === autoPersonLink.pmsCode,
      );
      expect(preservedPersonLink).toBeDefined();
      expect(preservedPersonLink?.matchedBy).toBe('auto_email');
    }

    // PMS figures and admin snapshot still hide the barriered client from adminActor
    const adminFinanceCtx = makeTenantCtx(
      tenantAlpha,
      adminActor.id,
      ['admin', 'managing_partner'],
      true,
    );
    const clientBundle = await getClientPmsViewBundle(
      'organisation',
      autoOrgLink!.onesquaredId,
      adminFinanceCtx,
    );
    expect(isActionDenied(clientBundle)).toBe(true);
    const pmsAdminSnap = await getPmsAdminSnapshot(adminFinanceCtx);
    expect(isActionDenied(pmsAdminSnap)).toBe(false);
    if (!isActionDenied(pmsAdminSnap)) {
      expect(
        pmsAdminSnap.pmsClients.some((c) => c.client_code === autoOrgLink!.pmsCode),
      ).toBe(false);
      expect(
        pmsAdminSnap.pmsLinks.some((l) => l.onesquaredId === autoOrgLink!.onesquaredId),
      ).toBe(false);
    }

    // Two-tenant isolation: Tenant B PMS links untouched; forged tenant claim rejected
    const bravoLinksAfter = await pmsRepo.listPmsLinks<PmsLink>(ctxBravo);
    expect(bravoLinksAfter).toEqual(bravoLinksBefore);

    setSessionForActor({
      personId: adminActor.id,
      tenantId: tenantBravo,
      roles: ['admin', 'managing_partner'],
      mfaVerified: true,
    });
    await expect(rerunAutomaticPmsMatching(adminActor.id)).rejects.toThrow(
      /TENANCY_FORGERY_DETECTED/,
    );
  });
});
