import { afterEach, describe, expect, it } from 'vitest';
import {
  getGlobalTenantPostgresPoolManager,
  resolveTenantFromVerifiedToken,
  TenantAuditRepository,
  TenantInformationBarrierRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantPartyRepository,
  type TenantContext,
} from '@platform/core';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import { loadAndValidateTenantConfig } from '../src/config-engine';
import notALawFirmConfig from '../../client-not-a-law-firm/config/base.json';
import { runMatterConflictSearchAction } from '@/app/actions';
import type { Matter, Organisation } from '@/domain/types';
import {
  getActiveTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { setTestEntraSessionOverride } from '@/server/entraAuth';
import {
  resolveDefaultServiceTenantContext,
  runMatterConflictSearchRecord,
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
    correlationId: `s1-exit-a-${tenantId}-${actorId}`,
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
    mfaVerified: params.mfaVerified ?? false,
    amr: params.mfaVerified ? ['pwd', 'mfa'] : ['pwd'],
    authenticatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
}

describe('Stage 1 exit review — Group A (two-tenant PG16)', () => {
  const originalConfig = getActiveTenantConfiguration();

  afterEach(async () => {
    setTestEntraSessionOverride(null);
    setActiveTenantConfigForTesting(originalConfig as unknown as Record<string, unknown>);
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  it('R971: runMatterConflictSearchRecord treats inaccessible currentMatterId (barriered, client-barrier cascade, staff matter, Tenant B) identically to missing ID while allowing permitted principal and rejecting forged claims', async () => {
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

    const outsideFeeEarner = seed.people.find(
      (p) =>
        p.isEmployee &&
        p.id !== 'P-000001' &&
        p.employeeRoleId === 'employee_role.fee_earner' &&
        !(p.roles ?? []).some((r) =>
          ['partner', 'managing_partner', 'admin', 'risk_compliance'].includes(r),
        ),
    );
    expect(outsideFeeEarner).toBeDefined();
    if (!outsideFeeEarner) return;

    const partyRepo = new TenantPartyRepository();
    const matterRepo = new TenantMatterRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    const auditRepo = new TenantAuditRepository();

    const baseMatter = structuredClone(
      seed.matters.find((m) => !m.isStaffMatter && !m.hasEthicalWall)!,
    ) as Matter;
    const baseOrg = structuredClone(seed.organisations[0]!) as Organisation;
    const blankConflictRecord: NonNullable<Matter['conflictCheckRecord']> = {
      status: 'Not started',
      outcomeLabel: 'Pending',
      declarationConfirmed: false,
      reviewerMessage: '',
      lastRunAtDisplay: null,
      lastRunById: null,
      lastRunByName: null,
      parties: [],
      matches: [],
      runs: [],
      comments: [],
    };

    const wallClientOrg: Organisation = {
      ...baseOrg,
      id: 'O-R971-WALL-CLIENT',
      legalName: 'Alpha Wall Client Holdings Ltd R971',
      companyNumber: '09710001',
      parentOrganisationId: null,
      notDuplicateOf: [],
    };
    await partyRepo.putOrganisation(ctxAlpha, wallClientOrg);

    const directWallMatter: Matter = {
      ...baseMatter,
      id: 'M-R971-BARRIER',
      matterNumber: 'MAT-R971-WALL',
      title: 'Alpha Direct Wall Acquisition R971',
      responsiblePartnerId: 'P-000001',
      supervisingPartnerId: 'P-000001',
      leadFeeEarnerId: 'P-000001',
      teamMemberIds: ['P-000001'],
      isStaffMatter: false,
      hasEthicalWall: true,
      restrictedAccessUserIds: ['P-000001'],
      parties: [],
      conflictCheckRecord: structuredClone(blankConflictRecord),
    };
    const clientCascadeMatter: Matter = {
      ...baseMatter,
      id: 'M-R971-CLIENT-CASCADE',
      matterNumber: 'MAT-R971-CLW',
      title: 'Alpha Client Cascade Project R971',
      clientId: wallClientOrg.id,
      additionalClientIds: [],
      responsiblePartnerId: 'P-000001',
      supervisingPartnerId: 'P-000001',
      leadFeeEarnerId: 'P-000001',
      teamMemberIds: ['P-000001'],
      isStaffMatter: false,
      hasEthicalWall: false,
      restrictedAccessUserIds: [],
      parties: [],
      conflictCheckRecord: structuredClone(blankConflictRecord),
    };
    const staffMatter: Matter = {
      ...baseMatter,
      id: 'M-R971-STAFF',
      matterNumber: 'MAT-R971-STF',
      title: 'Alpha Internal Staff Matter R971',
      responsiblePartnerId: 'P-000001',
      supervisingPartnerId: 'P-000001',
      leadFeeEarnerId: 'P-000001',
      teamMemberIds: ['P-000001'],
      isStaffMatter: true,
      hasEthicalWall: false,
      restrictedAccessUserIds: ['P-000001'],
      parties: [],
      conflictCheckRecord: structuredClone(blankConflictRecord),
    };
    const bravoMatter: Matter = {
      ...baseMatter,
      id: 'M-R971-BRAVO',
      matterNumber: 'MAT-R971-BRV',
      title: 'Bravo Secret Merger R971',
      responsiblePartnerId: 'P-000001',
      supervisingPartnerId: 'P-000001',
      leadFeeEarnerId: 'P-000001',
      teamMemberIds: ['P-000001'],
      isStaffMatter: false,
      hasEthicalWall: false,
      restrictedAccessUserIds: [],
      parties: [],
      conflictCheckRecord: structuredClone(blankConflictRecord),
    };

    const directWallSaved = await matterRepo.putMatter(ctxAlpha, directWallMatter, {
      expectedRowVersion: null,
    });
    const clientCascadeSaved = await matterRepo.putMatter(ctxAlpha, clientCascadeMatter, {
      expectedRowVersion: null,
    });
    const staffSaved = await matterRepo.putMatter(ctxAlpha, staffMatter, {
      expectedRowVersion: null,
    });
    const bravoSaved = await matterRepo.putMatter(ctxBravo, bravoMatter, {
      expectedRowVersion: null,
    });

    await barrierRepo.withTenantTransaction(ctxAlpha, async (tx) => {
      await barrierRepo.createBarrierInTx(tx, ctxAlpha, {
        name: 'R971 Matter Wall',
        reason: 'Block outside fee earners on direct matter',
        sourceKind: 'manual',
        createdByPersonId: 'P-000001',
        approvedByPersonId: 'P-000001',
        targets: [{ targetType: 'matter', targetId: directWallMatter.id }],
        principals: [{ personId: 'P-000001', effect: 'allow' }],
      });
      await barrierRepo.createBarrierInTx(tx, ctxAlpha, {
        name: 'R971 Client Wall',
        reason: 'Cascade barrier to client matters',
        sourceKind: 'manual',
        createdByPersonId: 'P-000001',
        approvedByPersonId: 'P-000001',
        targets: [{ targetType: 'organisation', targetId: wallClientOrg.id }],
        principals: [{ personId: 'P-000001', effect: 'allow' }],
      });
    });

    const benignParties = [
      {
        id: 'pty-r971-benign',
        name: 'Unrelated Benign Search Enterprises Ltd',
        entityType: 'organisation' as const,
        role: 'Opponent',
        linkedRecordId: null,
      },
    ];
    const forbiddenSecrets = [
      directWallMatter.title,
      directWallMatter.matterNumber,
      clientCascadeMatter.title,
      clientCascadeMatter.matterNumber,
      staffMatter.title,
      staffMatter.matterNumber,
      bravoMatter.title,
      bravoMatter.matterNumber,
    ];

    // Outside fee earner in tenant-alpha
    setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
    setSessionForActor({
      personId: outsideFeeEarner.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: false,
    });

    const missingRes = await runMatterConflictSearchRecord(
      { currentMatterId: 'M-R971-DOES-NOT-EXIST', parties: benignParties },
      outsideFeeEarner.id,
    );
    expect(missingRes.matter).toBeUndefined();
    expect(missingRes.errors).toBeUndefined();

    for (const inaccessibleId of [
      directWallMatter.id,
      clientCascadeMatter.id,
      staffMatter.id,
      bravoMatter.id,
    ]) {
      const res = await runMatterConflictSearchRecord(
        { currentMatterId: inaccessibleId, parties: benignParties },
        outsideFeeEarner.id,
      );
      expect(res.matter).toBeUndefined();
      expect(res.errors).toBeUndefined();
      expect(Object.keys(res).sort()).toEqual(Object.keys(missingRes).sort());
      expect(res.matches).toEqual(missingRes.matches);
      expect(res.run?.matchesCount).toBe(missingRes.run?.matchesCount);
      expect(res.run?.potentialConflictsCount).toBe(
        missingRes.run?.potentialConflictsCount,
      );

      const serialized = JSON.stringify(res);
      for (const secret of forbiddenSecrets) {
        expect(serialized).not.toContain(secret);
      }
    }

    // Searching by client name while passing an inaccessible currentMatterId does not leak or exclude it
    const missingCascadeSearch = await runMatterConflictSearchRecord(
      {
        currentMatterId: 'M-R971-DOES-NOT-EXIST',
        parties: [
          {
            id: 'pty-r971-wall-client',
            name: wallClientOrg.legalName,
            entityType: 'organisation',
            role: 'Opponent',
            linkedRecordId: null,
          },
        ],
      },
      outsideFeeEarner.id,
    );
    const inaccessibleCascadeSearch = await runMatterConflictSearchRecord(
      {
        currentMatterId: clientCascadeMatter.id,
        parties: [
          {
            id: 'pty-r971-wall-client',
            name: wallClientOrg.legalName,
            entityType: 'organisation',
            role: 'Opponent',
            linkedRecordId: null,
          },
        ],
      },
      outsideFeeEarner.id,
    );
    expect(inaccessibleCascadeSearch.matter).toBeUndefined();
    expect(inaccessibleCascadeSearch.errors).toBeUndefined();
    const stripOpaqueMatchId = (
      ms: typeof inaccessibleCascadeSearch.matches,
    ) => ms.map(({ id: _id, ...rest }) => rest);
    expect(stripOpaqueMatchId(inaccessibleCascadeSearch.matches)).toEqual(
      stripOpaqueMatchId(missingCascadeSearch.matches),
    );
    expect(inaccessibleCascadeSearch.matches.some((m) => m.restricted)).toBe(true);
    expect(inaccessibleCascadeSearch.matches.map((m) => m.id)).not.toEqual(
      missingCascadeSearch.matches.map((m) => m.id),
    );
    for (const secret of forbiddenSecrets) {
      expect(JSON.stringify(inaccessibleCascadeSearch)).not.toContain(secret);
    }

    // Server action wrapper also omits res.matter & leaks nothing
    const actionRes = await runMatterConflictSearchAction({
      currentMatterId: directWallMatter.id,
      parties: benignParties,
    });
    expect('matter' in actionRes ? actionRes.matter : undefined).toBeUndefined();
    for (const secret of forbiddenSecrets) {
      expect(JSON.stringify(actionRes)).not.toContain(secret);
    }

    // None of the inaccessible matters were mutated or audited
    expect(
      (
        await matterRepo.getMatterById<Matter>(ctxAlpha, directWallMatter.id, {
          includeRestricted: true,
        })
      )?.rowVersion,
    ).toBe(directWallSaved.rowVersion);
    expect(
      (
        await matterRepo.getMatterById<Matter>(ctxAlpha, clientCascadeMatter.id, {
          includeRestricted: true,
        })
      )?.rowVersion,
    ).toBe(clientCascadeSaved.rowVersion);
    expect(
      (
        await matterRepo.getMatterById<Matter>(ctxAlpha, staffMatter.id, {
          includeRestricted: true,
        })
      )?.rowVersion,
    ).toBe(staffSaved.rowVersion);
    expect(
      (
        await matterRepo.getMatterById<Matter>(ctxBravo, bravoMatter.id, {
          includeRestricted: true,
        })
      )?.rowVersion,
    ).toBe(bravoSaved.rowVersion);

    for (const alphaId of [directWallMatter.id, clientCascadeMatter.id, staffMatter.id]) {
      const audits = await auditRepo.listAuditEntriesForRecord(ctxAlpha, 'matter', alphaId);
      expect(audits).toHaveLength(0);
    }
    expect(
      await auditRepo.listAuditEntriesForRecord(ctxBravo, 'matter', bravoMatter.id),
    ).toHaveLength(0);

    // Positive control: allow-listed principal gets res.matter on Alpha inaccessible-to-others matters,
    // while tampered Tenant B matter ID remains hidden even to Alpha principal
    setSessionForActor({
      personId: 'P-000001',
      tenantId: tenantAlpha,
      roles: ['partner'],
      mfaVerified: true,
    });

    const allowedDirect = await runMatterConflictSearchRecord(
      { currentMatterId: directWallMatter.id, parties: benignParties },
      'P-000001',
    );
    expect(allowedDirect.errors).toBeUndefined();
    expect(allowedDirect.matter?.id).toBe(directWallMatter.id);
    expect(allowedDirect.matter?.rowVersion).toBe((directWallSaved.rowVersion ?? 1) + 1);

    const allowedCascade = await runMatterConflictSearchRecord(
      { currentMatterId: clientCascadeMatter.id, parties: benignParties },
      'P-000001',
    );
    expect(allowedCascade.errors).toBeUndefined();
    expect(allowedCascade.matter?.id).toBe(clientCascadeMatter.id);

    const allowedStaff = await runMatterConflictSearchRecord(
      { currentMatterId: staffMatter.id, parties: benignParties },
      'P-000001',
    );
    expect(allowedStaff.errors).toBeUndefined();
    expect(allowedStaff.matter?.id).toBe(staffMatter.id);

    const principalCrossTenant = await runMatterConflictSearchRecord(
      { currentMatterId: bravoMatter.id, parties: benignParties },
      'P-000001',
    );
    expect(principalCrossTenant.matter).toBeUndefined();
    expect(JSON.stringify(principalCrossTenant)).not.toContain(bravoMatter.title);
    expect(JSON.stringify(principalCrossTenant)).not.toContain(bravoMatter.matterNumber);

    // Forged tenant claim (session claims tenant-bravo while active tenant is tenant-alpha) fails closed
    setSessionForActor({
      personId: 'P-000001',
      tenantId: tenantBravo,
      roles: ['partner'],
      mfaVerified: true,
    });
    expect(() => resolveDefaultServiceTenantContext(null, 'P-000001')).toThrow(
      /TENANCY_FORGERY_DETECTED/,
    );
    await expect(
      runMatterConflictSearchAction({
        currentMatterId: directWallMatter.id,
        parties: benignParties,
      }),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
  });
});
