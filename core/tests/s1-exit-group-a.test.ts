import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import {
  getGlobalTenantPostgresPoolManager,
  resolveTenantFromVerifiedToken,
  TenantAuditRepository,
  TenantHrAndRbacRepository,
  TenantInformationBarrierRepository,
  TenantIntakeQuoteRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantPartyRepository,
  type RbacConfiguration,
  type TenantContext,
} from '@platform/core';
import { getDefaultTenantRbacConfig } from '@/server/rbacRuntime';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import { loadAndValidateTenantConfig } from '../src/config-engine';
import notALawFirmConfig from '../../client-not-a-law-firm/config/base.json';
import { runMatterConflictSearchAction } from '@/app/actions';
import { isActionDenied } from '@/domain/actionResult';
import type {
  EmploymentRecord,
  Enquiry,
  Matter,
  Organisation,
  Person,
} from '@/domain/types';
import {
  getActiveTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { setTestEntraSessionOverride } from '@/server/entraAuth';
import { setAuditAdapterFailureHookForTesting } from '@/server/testSupport/auditTestSupport';
import {
  previewIntakeDuplicatesAndConflictsRecord,
  resolveDefaultServiceTenantContext,
  runMatterConflictSearchRecord,
  savePersonRecord,
  updateTenantRbacConfig,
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
    setAuditAdapterFailureHookForTesting(null);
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
      { ...notALawFirmConfig, tenantId: tenantAlpha, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantBravo, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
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

  it('R972 & R974: per-run opaque conflict tokens differ across previews and collapse per category+term, stored snapshots re-redact on read, barriered enquiries yield one redacted hit, other Drafts are excluded, and Tenant B stays isolated', async () => {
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
      { ...notALawFirmConfig, tenantId: tenantAlpha, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantBravo, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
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
    )!;
    expect(outsideFeeEarner).toBeDefined();

    const partyRepo = new TenantPartyRepository();
    const matterRepo = new TenantMatterRepository();
    const intakeRepo = new TenantIntakeQuoteRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    const basePerson = structuredClone(seed.people.find((p) => !p.isEmployee)!) as Person;
    const baseMatter = structuredClone(
      seed.matters.find((m) => !m.isStaffMatter && !m.hasEthicalWall)!,
    ) as Matter;
    const baseEnq = structuredClone(seed.enquiries[0]!) as Enquiry;

    const pBlocked1: Person = {
      ...basePerson,
      id: 'P-R972-1',
      firstName: 'Jordan',
      surname: 'BlackthornR972',
      preferredName: '',
      isEmployee: false,
      emails: [],
      phones: [],
      addresses: [],
      notDuplicateOf: [],
      possibleMatchIds: [],
    };
    const pBlocked2: Person = {
      ...basePerson,
      id: 'P-R972-2',
      firstName: 'Jordan',
      surname: 'BlackthornR972',
      preferredName: '',
      isEmployee: false,
      emails: [
        {
          id: 'em-r972-2',
          address: 'jordan2.r972@invented.example',
          typeId: 'email_type.personal',
          isPrimary: true,
        },
      ],
      phones: [],
      addresses: [],
      notDuplicateOf: [],
      possibleMatchIds: [],
    };
    await partyRepo.putPerson(ctxAlpha, pBlocked1);
    await partyRepo.putPerson(ctxAlpha, pBlocked2);

    const barrieredEnquiryMatter: Matter = {
      ...baseMatter,
      id: 'M-R974-ENQ-WALL',
      matterNumber: 'MAT-R974-WALL',
      title: 'Alpha Confidential Source Matter R974',
      responsiblePartnerId: 'P-000001',
      leadFeeEarnerId: 'P-000001',
      teamMemberIds: ['P-000001'],
      hasEthicalWall: true,
      restrictedAccessUserIds: ['P-000001'],
      parties: [],
      sourceEnquiryId: 'ENQ-R974-BARRIER',
    };
    await matterRepo.putMatter(ctxAlpha, barrieredEnquiryMatter, {
      expectedRowVersion: null,
    });

    const barrieredEnquiry: Enquiry = {
      ...baseEnq,
      id: 'ENQ-R974-BARRIER',
      reference: 'ENQ-2026-R974WALL',
      receivedAt: '2026-10-08T11:30:00.000Z',
      createdAt: '2026-10-08T11:30:00.000Z',
      createdById: 'P-000001',
      takenById: 'P-000001',
      status: 'Converted',
      convertedMatterId: barrieredEnquiryMatter.id,
      firstName: 'HiddenEnqCallerR974',
      lastName: 'ConfidentialSurnameR974',
      callingOnBehalfOf: 'HiddenEnqOrgR974',
      linkedPersonId: null,
      linkedOrganisationId: null,
      otherPartiesNamed: 'TargetX R974Counterparty',
    };
    const otherUsersDraftEnq: Enquiry = {
      ...baseEnq,
      id: 'ENQ-R974-OTHER-DRAFT',
      reference: 'ENQ-2026-DRAFT974',
      receivedAt: '2026-11-10T09:00:00.000Z',
      createdAt: '2026-11-10T09:00:00.000Z',
      createdById: 'P-000001',
      takenById: 'P-000001',
      status: 'Draft',
      firstName: 'DraftCallerHiddenR974',
      lastName: 'PersonY',
      callingOnBehalfOf: '',
      linkedPersonId: null,
      linkedOrganisationId: null,
      otherPartiesNamed: 'TargetY OtherUserDraftPartyR974',
    };
    const ownDraftEnq: Enquiry = {
      ...baseEnq,
      id: 'ENQ-R974-OWN-DRAFT',
      reference: 'ENQ-2026-OWNDRAFT',
      receivedAt: '2026-11-11T09:00:00.000Z',
      createdAt: '2026-11-11T09:00:00.000Z',
      createdById: outsideFeeEarner.id,
      takenById: outsideFeeEarner.id,
      status: 'Draft',
      firstName: 'OwnDraftCallerR974',
      lastName: 'VisibleDraft',
      callingOnBehalfOf: '',
      linkedPersonId: null,
      linkedOrganisationId: null,
      otherPartiesNamed: 'OwnDraftCounterpartyR974',
    };
    const legacySnapshotHitHash1 = `restricted-${crypto
      .createHash('sha256')
      .update(`${tenantAlpha}:person:${pBlocked1.id}`)
      .digest('hex')
      .slice(0, 16)}`;
    const legacySnapshotHitHash2 = `restricted-${crypto
      .createHash('sha256')
      .update(`${tenantAlpha}:person:${pBlocked2.id}`)
      .digest('hex')
      .slice(0, 16)}`;
    const enqWithLegacySnapshot: Enquiry = {
      ...baseEnq,
      id: 'ENQ-R972-LEGACY-SNAP',
      reference: 'ENQ-2026-LEGACY972',
      createdById: outsideFeeEarner.id,
      takenById: outsideFeeEarner.id,
      status: 'Assigned',
      firstName: 'Snapshot',
      lastName: 'Owner',
      otherPartiesNamed: 'UnrelatedLegacyParty972',
      conflictSnapshot: {
        recordedAt: '2026-11-01T10:00:00.000Z',
        recordedById: outsideFeeEarner.id,
        searchedInput: {
          firstName: 'Snapshot',
          lastName: 'Owner',
          callingOnBehalfOf: '',
          otherPartiesNamed: 'BlackthornR972',
          email: '',
          phone: '',
          postcode: '',
          addressLine1: '',
          addressLine2: '',
        },
        matchCount: 2,
        highestSeverity: 'high',
        conflictStatus: 'Possible conflict',
        conflicts: [
          {
            recordId: legacySnapshotHitHash1,
            recordType: 'matter',
            name: 'Restricted client',
            recordLabel: 'Restricted client',
            queryTerm: 'BlackthornR972',
            href: '',
            reason: 'Other party "BlackthornR972" matches a restricted client',
            matchedFields: ['other parties'],
            severity: 'high',
            strength: 5,
            blocking: true,
          },
          {
            recordId: legacySnapshotHitHash2,
            recordType: 'matter',
            name: 'Restricted client',
            recordLabel: 'Restricted client',
            queryTerm: 'BlackthornR972',
            href: '',
            reason: 'Other party "BlackthornR972" matches a restricted client',
            matchedFields: ['other parties'],
            severity: 'high',
            strength: 5,
            blocking: true,
          },
        ],
        knownPeople: [],
        knownOrganisations: [],
      },
    };
    await intakeRepo.putEnquiry(ctxAlpha, barrieredEnquiry);
    await intakeRepo.putEnquiry(ctxAlpha, otherUsersDraftEnq);
    await intakeRepo.putEnquiry(ctxAlpha, ownDraftEnq);
    await intakeRepo.putEnquiry(ctxAlpha, enqWithLegacySnapshot);

    // Seed Tenant B records that must never leak into Tenant A previews
    const bravoOnlyPerson: Person = {
      ...basePerson,
      id: 'P-R972-BRAVO-ONLY',
      firstName: 'SecretBravo',
      surname: 'BravoExclusiveCounterpartyR972',
      preferredName: '',
      isEmployee: false,
      emails: [],
      phones: [],
      addresses: [],
      notDuplicateOf: [],
      possibleMatchIds: [],
    };
    const bravoBarrieredEnq: Enquiry = {
      ...baseEnq,
      id: 'ENQ-R974-BRAVO-SECRET',
      reference: 'ENQ-2026-BRV974',
      createdById: 'P-000001',
      takenById: 'P-000001',
      status: 'Assigned',
      firstName: 'BravoSecretEnquirer',
      lastName: 'BravoSurname',
      callingOnBehalfOf: 'BravoExclusiveOrgR974',
      otherPartiesNamed: 'TargetX R974Counterparty, BravoOnlyOtherPartyR974',
    };
    await partyRepo.putPerson(ctxBravo, bravoOnlyPerson);
    await intakeRepo.putEnquiry(ctxBravo, bravoBarrieredEnq);

    await barrierRepo.withTenantTransaction(ctxAlpha, async (tx) => {
      await barrierRepo.createBarrierInTx(tx, ctxAlpha, {
        name: 'R972 Restricted Clients',
        reason: 'Block outside fee earner on both people',
        sourceKind: 'manual',
        createdByPersonId: 'P-000001',
        approvedByPersonId: 'P-000001',
        targets: [
          { targetType: 'person', targetId: pBlocked1.id },
          { targetType: 'person', targetId: pBlocked2.id },
        ],
        principals: [{ personId: 'P-000001', effect: 'allow' }],
      });
      await barrierRepo.createBarrierInTx(tx, ctxAlpha, {
        name: 'R974 Restricted Enquiry via Matter Barrier',
        reason: 'Hide barriered enquiry details while allowing redacted hit',
        sourceKind: 'manual',
        createdByPersonId: 'P-000001',
        approvedByPersonId: 'P-000001',
        targets: [{ targetType: 'matter', targetId: barrieredEnquiryMatter.id }],
        principals: [{ personId: 'P-000001', effect: 'allow' }],
      });
    });

    setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
    setSessionForActor({
      personId: outsideFeeEarner.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: false,
    });

    // R972(1) Two barriered people matching one term collapse to ONE hit, and two runs give different 32-hex IDs != legacy SHA-256
    const previewRun1 = await previewIntakeDuplicatesAndConflictsRecord(
      {
        kind: 'quick_enquiry',
        firstName: 'Probe',
        lastName: 'Viewer',
        otherPartiesNamed: 'Jordan BlackthornR972',
        includeConflicts: true,
      },
      outsideFeeEarner.id,
    );
    const previewRun2 = await previewIntakeDuplicatesAndConflictsRecord(
      {
        kind: 'quick_enquiry',
        firstName: 'Probe',
        lastName: 'Viewer',
        otherPartiesNamed: 'Jordan BlackthornR972',
        includeConflicts: true,
      },
      outsideFeeEarner.id,
    );
    if (isActionDenied(previewRun1)) throw new Error(previewRun1.error);
    if (isActionDenied(previewRun2)) throw new Error(previewRun2.error);
    expect(previewRun1.possibleConflicts).toHaveLength(1);
    expect(previewRun2.possibleConflicts).toHaveLength(1);
    const tok1 = previewRun1.possibleConflicts[0]!.recordId;
    const tok2 = previewRun2.possibleConflicts[0]!.recordId;
    expect(tok1).toMatch(/^restricted-[0-9a-f]{32}$/);
    expect(tok2).toMatch(/^restricted-[0-9a-f]{32}$/);
    expect(tok1).not.toBe(tok2);
    expect(tok1).not.toBe(legacySnapshotHitHash1);
    expect(tok1).not.toBe(legacySnapshotHitHash2);
    expect(tok2).not.toBe(legacySnapshotHitHash1);
    expect(tok2).not.toBe(legacySnapshotHitHash2);
    expect(JSON.stringify(previewRun1.possibleConflicts)).not.toContain('P-R972-1');
    expect(JSON.stringify(previewRun1.possibleConflicts)).not.toContain('P-R972-2');

    // R972(2) Legacy conflictSnapshot in DB is re-redacted on read (fresh tokens per read) and collapsed to 1
    const viewerAlphaCtx = makeTenantCtx(
      tenantAlpha,
      outsideFeeEarner.id,
      ['fee_earner'],
      false,
    );
    const snapRead1 = await intakeRepo.getEnquiryById<Enquiry>(
      viewerAlphaCtx,
      enqWithLegacySnapshot.id,
      { viewerId: outsideFeeEarner.id },
    );
    const snapRead2 = await intakeRepo.getEnquiryById<Enquiry>(
      viewerAlphaCtx,
      enqWithLegacySnapshot.id,
      { viewerId: outsideFeeEarner.id },
    );
    expect(snapRead1?.conflictSnapshot?.conflicts).toHaveLength(1);
    expect(snapRead2?.conflictSnapshot?.conflicts).toHaveLength(1);
    expect(snapRead1?.conflictSnapshot?.matchCount).toBe(1);
    const readTok1 = snapRead1!.conflictSnapshot!.conflicts[0]!.recordId;
    const readTok2 = snapRead2!.conflictSnapshot!.conflicts[0]!.recordId;
    expect(readTok1).toMatch(/^restricted-[0-9a-f]{32}$/);
    expect(readTok2).toMatch(/^restricted-[0-9a-f]{32}$/);
    expect(readTok1).not.toBe(readTok2);
    expect(readTok1).not.toBe(legacySnapshotHitHash1);
    expect(readTok1).not.toBe(legacySnapshotHitHash2);

    // R974(1) Other party named ONLY on barriered non-Draft enquiry yields exactly 1 redacted hit with zero name, ref, or date
    const barrierEnqPreview = await previewIntakeDuplicatesAndConflictsRecord(
      {
        kind: 'quick_enquiry',
        firstName: 'Probe',
        lastName: 'Viewer',
        otherPartiesNamed: 'TargetX R974Counterparty',
        includeConflicts: true,
      },
      outsideFeeEarner.id,
    );
    if (isActionDenied(barrierEnqPreview)) throw new Error(barrierEnqPreview.error);
    expect(barrierEnqPreview.possibleConflicts).toHaveLength(1);
    const enqHit = barrierEnqPreview.possibleConflicts[0]!;
    expect(enqHit.recordId).toMatch(/^restricted-[0-9a-f]{32}$/);
    expect(enqHit.name).toBe('Restricted enquiry');
    expect(enqHit.recordLabel).toBe('Restricted enquiry');
    expect(enqHit.href).toBe('');
    const serializedEnqPreview = JSON.stringify(barrierEnqPreview);
    expect(serializedEnqPreview).not.toContain(barrieredEnquiry.firstName);
    expect(serializedEnqPreview).not.toContain(barrieredEnquiry.lastName);
    expect(serializedEnqPreview).not.toContain(barrieredEnquiry.callingOnBehalfOf);
    expect(serializedEnqPreview).not.toContain(barrieredEnquiry.reference);
    expect(serializedEnqPreview).not.toContain('2026-10-08');
    expect(serializedEnqPreview).not.toContain(barrieredEnquiry.id);
    expect(serializedEnqPreview).not.toContain(bravoBarrieredEnq.reference);

    // R974(2) Other user's personal Draft enquiry is completely excluded (neither visible nor redacted)
    const otherDraftPreview = await previewIntakeDuplicatesAndConflictsRecord(
      {
        kind: 'quick_enquiry',
        firstName: 'Probe',
        lastName: 'Viewer',
        otherPartiesNamed: 'TargetY OtherUserDraftPartyR974',
        includeConflicts: true,
      },
      outsideFeeEarner.id,
    );
    if (isActionDenied(otherDraftPreview)) throw new Error(otherDraftPreview.error);
    expect(otherDraftPreview.possibleConflicts).toHaveLength(0);

    // R974(3) Viewer's own Draft enquiry remains searchable
    const ownDraftPreview = await previewIntakeDuplicatesAndConflictsRecord(
      {
        kind: 'quick_enquiry',
        firstName: 'Probe',
        lastName: 'Viewer',
        otherPartiesNamed: 'OwnDraftCounterpartyR974',
        includeConflicts: true,
      },
      outsideFeeEarner.id,
    );
    if (isActionDenied(ownDraftPreview)) throw new Error(ownDraftPreview.error);
    expect(
      ownDraftPreview.possibleConflicts.some((h) => h.recordId === ownDraftEnq.id),
    ).toBe(true);

    // R972 & R974 Two-tenant isolation: Tenant B person & enquiry never appear for Tenant A
    const bravoProbePreview = await previewIntakeDuplicatesAndConflictsRecord(
      {
        kind: 'quick_enquiry',
        firstName: 'Probe',
        lastName: 'Viewer',
        otherPartiesNamed: 'BravoExclusiveCounterpartyR972, BravoOnlyOtherPartyR974',
        includeConflicts: true,
      },
      outsideFeeEarner.id,
    );
    if (isActionDenied(bravoProbePreview)) throw new Error(bravoProbePreview.error);
    expect(bravoProbePreview.possibleConflicts).toHaveLength(0);
    expect(bravoProbePreview.duplicatePeople).toHaveLength(0);
  });

  it('R973 (D5): pure admin with MFA cannot alter barrier permission holders via roles, departmentGrants, relationshipGrants, or identityMapping and is audited without content; MFA barrier manager succeeds; non-barrier admin edits succeed', async () => {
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
      { ...notALawFirmConfig, tenantId: tenantAlpha, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantBravo, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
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
    const hrRepo = new TenantHrAndRbacRepository();
    const auditRepo = new TenantAuditRepository();

    const baseEmp = structuredClone(seed.people.find((p) => p.id === 'P-000004')!) as Person;
    const pureAdmin: Person = {
      ...baseEmp,
      id: 'P-PURE-ADMIN-R973',
      firstName: 'Pure',
      surname: 'AdminR973',
      roles: ['admin'],
      appRole: 'admin',
      employeeRoleId: 'employee_role.system_administrator',
      permissionOverrides: undefined,
    };
    const managingPartnerWithRbac: Person = {
      ...baseEmp,
      id: 'P-MP-RBAC-R973',
      firstName: 'Managing',
      surname: 'PartnerR973',
      roles: ['managing_partner', 'admin'],
      employeeRoleId: 'employee_role.partner',
      permissionOverrides: undefined,
    };
    await partyRepo.putPerson(ctxAlpha, pureAdmin);
    await partyRepo.putPerson(ctxAlpha, managingPartnerWithRbac);

    setActiveTenantConfigForTesting(cfgAlpha as unknown as Record<string, unknown>);
    const baseRbac = getDefaultTenantRbacConfig(tenantAlpha);

    setSessionForActor({
      personId: pureAdmin.id,
      tenantId: tenantAlpha,
      roles: ['admin'],
      mfaVerified: true,
    });

    const vectors: Array<{ label: string; patch: Partial<RbacConfiguration>; secretMarker: string }> = [
      {
        label: 'roles.admin.permissions + barrier:manage',
        secretMarker: 'SECRET-ROLE-VECTOR-R973',
        patch: {
          roles: {
            ...baseRbac.roles,
            admin: {
              ...baseRbac.roles.admin,
              label: 'SECRET-ROLE-VECTOR-R973',
              permissions: [...baseRbac.roles.admin.permissions, 'barrier:manage'],
            },
          },
        },
      },
      {
        label: 'departmentGrants + barrier:view',
        secretMarker: 'DEPT-SECRET-R973',
        patch: {
          departmentGrants: {
            ...baseRbac.departmentGrants,
            'DEPT-SECRET-R973': ['barrier:view'],
          },
        },
      },
      {
        label: 'relationshipGrants + barrier:manage',
        secretMarker: 'is_team_lead_of_any_team',
        patch: {
          relationshipGrants: [
            ...baseRbac.relationshipGrants,
            {
              relationship: 'is_team_lead_of_any_team',
              permissions: ['barrier:manage'],
            },
          ],
        },
      },
      {
        label: 'entraAppRoleToRoleKey 1Squared.Admin -> risk_compliance',
        secretMarker: '1Squared.Admin',
        patch: {
          identityMapping: {
            ...baseRbac.identityMapping,
            entraAppRoleToRoleKey: {
              ...baseRbac.identityMapping.entraAppRoleToRoleKey,
              '1Squared.Admin': ['risk_compliance'],
            },
          },
        },
      },
      {
        label: 'R993: authorityMode switch to token_only even with empty barrier role mappings',
        secretMarker: 'token_only',
        patch: {
          identityMapping: {
            ...baseRbac.identityMapping,
            authorityMode: 'token_only',
            entraAppRoleToRoleKey: {},
            entraGroupToRoleKey: {},
          },
        },
      },
      {
        label: 'R993: authorityMode switch to store_only',
        secretMarker: 'store_only',
        patch: {
          identityMapping: {
            ...baseRbac.identityMapping,
            authorityMode: 'store_only',
          },
        },
      },
    ];

    for (const v of vectors) {
      const beforeOverride = await hrRepo.getRbacConfigOverride<RbacConfiguration>(ctxAlpha);
      const beforeAudits = await auditRepo.listAuditEntriesForRecord(
        ctxAlpha,
        'system',
        'TENANT-RBAC-CONFIG',
        { limit: 200 },
      );

      const attempt = await updateTenantRbacConfig(v.patch, pureAdmin.id, {
        mfaVerified: true,
      });
      expect(attempt.ok, v.label).toBe(false);
      expect(attempt.code, v.label).toBe('FORBIDDEN');

      expect(
        await hrRepo.getRbacConfigOverride<RbacConfiguration>(ctxAlpha),
        v.label,
      ).toEqual(beforeOverride);

      const afterAudits = await auditRepo.listAuditEntriesForRecord(
        ctxAlpha,
        'system',
        'TENANT-RBAC-CONFIG',
        { limit: 200 },
      );
      expect(afterAudits.length).toBe(beforeAudits.length + 1);
      const refusalRow = afterAudits[0]!;
      expect(refusalRow.action).toBe('rbac-barrier-change-denied');
      expect(refusalRow.oldValue).toBeNull();
      expect(refusalRow.newValue).toBeNull();
      expect(refusalRow.byId).toBe(pureAdmin.id);
      expect(JSON.stringify(refusalRow)).not.toContain(v.secretMarker);
    }

    // Admin with MFA CAN still make non-barrier RBAC changes
    const nonBarrierRes = await updateTenantRbacConfig(
      {
        departmentGrants: {
          ...baseRbac.departmentGrants,
          'DEPT-HR': ['employee:view_core'],
        },
      },
      pureAdmin.id,
      { mfaVerified: true },
    );
    expect(nonBarrierRes.ok).toBe(true);
    expect(nonBarrierRes.rbacConfig?.departmentGrants['DEPT-HR']).toEqual([
      'employee:view_core',
    ]);

    // Managing partner holding rbac:manage_config WITHOUT MFA is refused
    setSessionForActor({
      personId: managingPartnerWithRbac.id,
      tenantId: tenantAlpha,
      roles: ['managing_partner', 'admin'],
      mfaVerified: false,
    });
    const mpNoMfaRes = await updateTenantRbacConfig(
      {
        identityMapping: {
          ...baseRbac.identityMapping,
          entraAppRoleToRoleKey: {
            ...baseRbac.identityMapping.entraAppRoleToRoleKey,
            'Custom.BarrierReviewer': ['risk_compliance'],
          },
        },
      },
      managingPartnerWithRbac.id,
      { mfaVerified: false },
    );
    expect(mpNoMfaRes.ok).toBe(false);

    // Managing partner with MFA succeeds on barrier-affecting RBAC config
    setSessionForActor({
      personId: managingPartnerWithRbac.id,
      tenantId: tenantAlpha,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    const mpSuccessRes = await updateTenantRbacConfig(
      {
        identityMapping: {
          ...baseRbac.identityMapping,
          entraAppRoleToRoleKey: {
            ...baseRbac.identityMapping.entraAppRoleToRoleKey,
            'Custom.BarrierReviewer': ['risk_compliance'],
          },
        },
      },
      managingPartnerWithRbac.id,
      { mfaVerified: true },
    );
    expect(mpSuccessRes.ok).toBe(true);
    expect(
      mpSuccessRes.rbacConfig?.identityMapping.entraAppRoleToRoleKey[
        'Custom.BarrierReviewer'
      ],
    ).toEqual(['risk_compliance']);

    // Tenant Bravo override remains untouched, and forged tenant claim rejects
    expect(await hrRepo.getRbacConfigOverride(ctxBravo)).toBeNull();
    setSessionForActor({
      personId: managingPartnerWithRbac.id,
      tenantId: tenantBravo,
      roles: ['managing_partner', 'admin'],
      mfaVerified: true,
    });
    await expect(
      updateTenantRbacConfig(
        { departmentGrants: { 'DEPT-HR': ['employee:view_core'] } },
        managingPartnerWithRbac.id,
        { mfaVerified: true },
      ),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
  });

  it('R959: clearing employee payroll writes one update-payroll audit entry in the same transaction, refuses callers without employee:payroll, and isolates Tenant B', async () => {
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
      { ...notALawFirmConfig, tenantId: tenantAlpha, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
      { environment: 'test' },
      'test',
      'multi_tenant',
    );
    const cfgBravo = loadAndValidateTenantConfig(
      { ...notALawFirmConfig, tenantId: tenantBravo, hostingMode: 'multi_tenant', authentication: { requireMfaForSignIn: false } },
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
    const hrRepo = new TenantHrAndRbacRepository();
    const auditRepo = new TenantAuditRepository();

    const adminActor = seed.people.find((p) => p.id === 'P-000004')!;
    const hrManagerNoPayroll: Person = {
      ...structuredClone(adminActor),
      id: 'P-HR-NO-PAY-R959',
      firstName: 'Hanna',
      surname: 'NoPayrollR959',
      roles: ['fee_earner'],
      appRole: 'fee_earner',
      permissionOverrides: {
        grant: ['employee:view_core', 'employee:edit_core'],
        revoke: ['employee:payroll'],
      },
    };
    await partyRepo.putPerson(ctxAlpha, hrManagerNoPayroll);

    const seedTarget = seed.people.find((p) => p.id === 'P-000002')!;
    const payrollFixture: EmploymentRecord['payroll'] = {
      externalPayrollReference: 'PAY-R959-01',
      nationalInsuranceNumber: 'QQ123456C',
      bankAccountName: 'Alice PayrollClearA',
      bankSortCode: '20-00-00',
      bankAccountNumber: '12345678',
      starterDeclarationOrP45: 'A',
      studentLoanPlan: 'None',
      pensionAutoEnrolmentStatus: 'Enrolled',
      pensionOptOutDate: null,
    };
    const targetAlpha: Person = {
      ...structuredClone(seedTarget),
      id: 'P-EMP-R959-A',
      firstName: 'Alice',
      surname: 'PayrollClearA',
      employment: {
        ...structuredClone(seedTarget.employment!),
        personId: 'P-EMP-R959-A',
        employeeNumber: 'EMP-R959-A',
        feeEarner: seedTarget.employment!.feeEarner
          ? { ...seedTarget.employment!.feeEarner, timekeeperCode: 'FER959A' }
          : null,
        payroll: payrollFixture,
      },
    };
    const targetBravo: Person = {
      ...structuredClone(seedTarget),
      id: 'P-EMP-R959-B',
      firstName: 'Boris',
      surname: 'PayrollKeepB',
      employment: {
        ...structuredClone(seedTarget.employment!),
        personId: 'P-EMP-R959-B',
        employeeNumber: 'EMP-R959-B',
        feeEarner: seedTarget.employment!.feeEarner
          ? { ...seedTarget.employment!.feeEarner, timekeeperCode: 'FER959B' }
          : null,
        payroll: payrollFixture,
      },
    };
    await partyRepo.putPerson(ctxAlpha, targetAlpha);
    await partyRepo.putPerson(ctxBravo, targetBravo);

    // 1. Caller WITHOUT employee:payroll sending payroll: null is refused
    setSessionForActor({
      personId: hrManagerNoPayroll.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: true,
    });
    const deniedClear = await savePersonRecord(
      {
        firstName: targetAlpha.firstName,
        surname: targetAlpha.surname,
      },
      {
        id: targetAlpha.id,
        byId: hrManagerNoPayroll.id,
        employmentSubmitted: {
          ...targetAlpha.employment!,
          payroll: null,
        },
      },
    );
    expect(isActionDenied(deniedClear)).toBe(true);
    if (isActionDenied(deniedClear)) {
      expect(deniedClear.code).toBe('FORBIDDEN');
    }
    expect(await hrRepo.getPayrollRecordByPersonId(ctxAlpha, targetAlpha.id)).toMatchObject({
      externalPayrollReference: 'PAY-R959-01',
    });

    // 2. Forced audit failure rolls back clearing payroll (same-transaction guarantee)
    setSessionForActor({
      personId: adminActor.id,
      tenantId: tenantAlpha,
      roles: ['admin', 'managing_partner'],
      mfaVerified: true,
    });
    setAuditAdapterFailureHookForTesting(({ entries }) => {
      if (entries.some((e) => e.action === 'update-payroll')) {
        throw new Error('INJECTED_AUDIT_FAILURE_R959');
      }
    });
    await expect(
      savePersonRecord(
        {
          firstName: targetAlpha.firstName,
          surname: targetAlpha.surname,
        },
        {
          id: targetAlpha.id,
          byId: adminActor.id,
          mfaVerified: true,
          employmentSubmitted: {
            ...targetAlpha.employment!,
            payroll: null,
          },
        },
      ),
    ).rejects.toThrow(/INJECTED_AUDIT_FAILURE_R959/);
    setAuditAdapterFailureHookForTesting(null);
    expect(await hrRepo.getPayrollRecordByPersonId(ctxAlpha, targetAlpha.id)).toMatchObject({
      externalPayrollReference: 'PAY-R959-01',
    });

    // 3. Caller WITH employee:payroll clears payroll -> 1 update-payroll audit row with masked oldValue & 'Cleared'
    const auditsBefore = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'employee_payroll',
      targetAlpha.id,
      { limit: 50 },
    );
    expect(auditsBefore).toHaveLength(0);

    const clearedRes = await savePersonRecord(
      {
        firstName: targetAlpha.firstName,
        surname: targetAlpha.surname,
      },
      {
        id: targetAlpha.id,
        byId: adminActor.id,
        mfaVerified: true,
        employmentSubmitted: {
          ...targetAlpha.employment!,
          payroll: null,
        },
      },
    );
    expect(isActionDenied(clearedRes)).toBe(false);
    expect(clearedRes.errors).toBeUndefined();
    expect(await hrRepo.getPayrollRecordByPersonId(ctxAlpha, targetAlpha.id)).toBeNull();
    const reloadedAlpha = await partyRepo.getPersonById<Person>(ctxAlpha, targetAlpha.id);
    expect(reloadedAlpha?.employment?.payroll ?? null).toBeNull();

    const auditsAfter = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'employee_payroll',
      targetAlpha.id,
      { limit: 50 },
    );
    expect(auditsAfter).toHaveLength(1);
    const clearEntry = auditsAfter[0]!;
    expect(clearEntry.action).toBe('update-payroll');
    expect(clearEntry.oldValue).toBeTruthy();
    expect(clearEntry.oldValue).not.toContain('QQ123456C');
    expect(clearEntry.oldValue).not.toContain('12345678');
    expect(clearEntry.newValue).toBe('Cleared');
    expect(clearEntry.byId).toBe(adminActor.id);

    // 4. Saving payroll: null again when already cleared does not emit a duplicate audit row
    const secondSave = await savePersonRecord(
      {
        firstName: targetAlpha.firstName,
        surname: targetAlpha.surname,
      },
      {
        id: targetAlpha.id,
        byId: adminActor.id,
        mfaVerified: true,
        employmentSubmitted: {
          ...reloadedAlpha!.employment!,
          payroll: null,
        },
      },
    );
    expect(isActionDenied(secondSave)).toBe(false);
    const auditsAfterSecond = await auditRepo.listAuditEntriesForRecord(
      ctxAlpha,
      'employee_payroll',
      targetAlpha.id,
      { limit: 50 },
    );
    expect(auditsAfterSecond).toHaveLength(1);

    // 5. Two-tenant isolation: tampered Tenant B person ID & forged tenant claim rejected
    const tamperedCrossTenant = await savePersonRecord(
      {
        firstName: targetBravo.firstName,
        surname: targetBravo.surname,
      },
      {
        id: targetBravo.id,
        byId: adminActor.id,
        mfaVerified: true,
        employmentSubmitted: {
          ...targetBravo.employment!,
          payroll: null,
        },
      },
    );
    expect(isActionDenied(tamperedCrossTenant)).toBe(true);
    expect(await hrRepo.getPayrollRecordByPersonId(ctxBravo, targetBravo.id)).toMatchObject({
      externalPayrollReference: 'PAY-R959-01',
    });
    expect(
      await auditRepo.listAuditEntriesForRecord(ctxBravo, 'employee_payroll', targetBravo.id, {
        limit: 50,
      }),
    ).toHaveLength(0);

    setSessionForActor({
      personId: adminActor.id,
      tenantId: tenantBravo,
      roles: ['admin', 'managing_partner'],
      mfaVerified: true,
    });
    await expect(
      savePersonRecord(
        {
          firstName: targetAlpha.firstName,
          surname: targetAlpha.surname,
        },
        {
          id: targetAlpha.id,
          byId: adminActor.id,
          mfaVerified: true,
          employmentSubmitted: {
            ...targetAlpha.employment!,
            payroll: null,
          },
        },
      ),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
  });
});
