import { afterEach, describe, expect, it } from 'vitest';
import {
  compileMatterFolderPermissions,
  getGlobalTenantPostgresPoolManager,
  resolveTenantFromVerifiedToken,
  TenantIntakeQuoteRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  TenantPartyRepository,
  type DocumentAccessConfig,
  type TenantContext,
} from '@platform/core';
import { TenantCatalogueRepository } from '../src/tenancy/catalogueRepository';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import { loadAndValidateTenantConfig } from '../src/config-engine';
import notALawFirmConfig from '../../client-not-a-law-firm/config/base.json';
import { saveEnquiryAction, saveMatterAction } from '@/app/actions';
import { isActionDenied } from '@/domain/actionResult';
import {
  isReadyForRetentionAnonymisation,
  resolveValidatedEnquiryReceivedAt,
} from '@/domain/enquiries';
import type {
  ChoiceValue,
  Enquiry,
  Matter,
  Organisation,
  OrgStructureCatalogue,
  Person,
} from '@/domain/types';
import {
  getActiveTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { buildMatterRoutingSubject } from '@/server/documentStoreServices';
import { setTestEntraSessionOverride } from '@/server/entraAuth';
import { closeEnquiryRecord } from '@/server/services';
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
    correlationId: `s1-exit-c-${tenantId}-${actorId}`,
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

describe('Stage 1 exit review — Group C (server validation & minor units)', () => {
  const originalConfig = getActiveTenantConfiguration();

  afterEach(async () => {
    setTestEntraSessionOverride(null);
    setActiveTenantConfigForTesting(originalConfig as unknown as Record<string, unknown>);
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  it('R978: saveEnquiryAction enforces server-owned status, convertedMatterId, contactLog, and receivedAt on new and closed enquiries across two tenants', async () => {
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

    const intakeRepo = new TenantIntakeQuoteRepository();
    const matterRepo = new TenantMatterRepository();

    const actor = seed.people.find((p) => p.id === 'P-000002')!;
    const bravoMatter = (await matterRepo.listAllMattersUnfiltered<Matter>(ctxBravo))[0]!;
    const closeReasonId =
      seed.values.find((v) => v.listKey === 'enquiry_close_reason' && v.active)?.id ??
      'enquiry_close_reason.withdrawn';

    setSessionForActor({
      personId: actor.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: false,
    });

    const basePayload = {
      firstName: 'Carys',
      lastName: 'ServerOwnedR978',
      email: 'carys.r978@invented.example',
      phone: '029 2018 0978',
      channelId: 'enquiry_channel.phone',
      practiceAreaId: 'work_type.corporate_and_commercial',
      summary: 'Commercial lease enquiry R978',
      notes: 'Caller requested review of new lease terms.',
      urgencyId: 'enquiry_urgency.standard',
      privacyNoticeGiven: true,
    };

    const forgedLog = [
      {
        id: 'CL-FORGED-R978',
        at: '2026-12-01T09:00:00.000Z',
        byId: actor.id,
        method: 'Phone' as const,
        outcome: 'Spoke' as const,
        note: 'Forged contact entry',
      },
    ];

    // 1. New enquiry with tampered { status:'Converted', convertedMatterId:'M-X', contactLog:[forged], receivedAt:'2010-01-01' }
    const countBefore = (await intakeRepo.listAllEnquiriesUnfiltered<Enquiry>(ctxAlpha)).length;
    const tamperedNewRes = await saveEnquiryAction({
      ...basePayload,
      status: 'Converted',
      convertedMatterId: bravoMatter.id,
      contactLog: forgedLog,
      receivedAt: '2010-01-01T00:00:00.000Z',
    });
    expect(isActionDenied(tamperedNewRes)).toBe(false);
    if (!isActionDenied(tamperedNewRes)) {
      expect(tamperedNewRes.errors?.receivedAt).toBeTruthy();
      expect(tamperedNewRes.enquiry).toBeUndefined();
    }
    expect((await intakeRepo.listAllEnquiriesUnfiltered<Enquiry>(ctxAlpha)).length).toBe(
      countBefore,
    );

    // Future receivedAt is also refused
    const futureRes = await saveEnquiryAction({
      ...basePayload,
      receivedAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    });
    expect(isActionDenied(futureRes)).toBe(false);
    if (!isActionDenied(futureRes)) {
      expect(futureRes.errors?.receivedAt).toBeTruthy();
    }

    // Valid new save with tampered status:'Converted', convertedMatterId: bravoMatter.id, contactLog:[forged]
    // ignores all three client-supplied fields and forces server-owned defaults
    const newSavedRes = await saveEnquiryAction({
      ...basePayload,
      status: 'Converted',
      convertedMatterId: bravoMatter.id,
      contactLog: forgedLog,
    });
    expect(isActionDenied(newSavedRes)).toBe(false);
    if (isActionDenied(newSavedRes)) return;
    expect(newSavedRes.errors).toBeUndefined();
    const savedNew = newSavedRes.enquiry!;
    expect(savedNew.status).toBe('New');
    expect(savedNew.convertedMatterId).toBeNull();
    expect(savedNew.contactLog).toEqual([]);
    expect(isReadyForRetentionAnonymisation(savedNew, 12)).toBe(false);

    // 2. Normal flow check: Draft -> Assigned still works cleanly, then Close normally
    const draftRes = await saveEnquiryAction(
      {
        ...basePayload,
        firstName: 'Drafty',
        lastName: 'FlowR978',
      },
      { asDraft: true },
    );
    expect(isActionDenied(draftRes)).toBe(false);
    if (isActionDenied(draftRes) || !draftRes.enquiry) return;
    expect(draftRes.enquiry.status).toBe('Draft');

    const routedFromDraft = await saveEnquiryAction(
      {
        ...basePayload,
        firstName: 'Drafty',
        lastName: 'FlowR978',
        status: 'Assigned',
        assignedToId: actor.id,
      },
      { id: draftRes.enquiry.id },
    );
    expect(isActionDenied(routedFromDraft)).toBe(false);
    if (isActionDenied(routedFromDraft)) return;
    expect(routedFromDraft.enquiry?.status).toBe('Assigned');

    const closeRes = await closeEnquiryRecord(
      savedNew.id,
      {
        targetStatus: 'Declined',
        closeReasonId,
        closeNotes: 'Closed normally for R978 test',
      },
      actor.id,
    );
    expect(isActionDenied(closeRes)).toBe(false);
    expect(closeRes.error).toBeUndefined();
    const closedEnq = (await intakeRepo.getEnquiryById<Enquiry>(ctxAlpha, savedNew.id, {
      includeRestricted: true,
    }))!;
    expect(closedEnq.status).toBe('Declined');
    expect(isReadyForRetentionAnonymisation(closedEnq, 12)).toBe(false);

    // 3a. Closed enquiry with { status:'Converted', convertedMatterId:'M-X', contactLog:[forged], receivedAt:'2010-01-01' } -> FORBIDDEN
    const closedStatusAttempt = await saveEnquiryAction(
      {
        ...basePayload,
        status: 'Converted',
        convertedMatterId: bravoMatter.id,
        contactLog: forgedLog,
        receivedAt: '2010-01-01T00:00:00.000Z',
      },
      { id: closedEnq.id },
    );
    expect(isActionDenied(closedStatusAttempt)).toBe(true);
    const reloadedAfterAttemptA = (await intakeRepo.getEnquiryById<Enquiry>(
      ctxAlpha,
      closedEnq.id,
      { includeRestricted: true },
    ))!;
    expect(reloadedAfterAttemptA.status).toBe('Declined');
    expect(reloadedAfterAttemptA.convertedMatterId).toBeNull();
    expect(reloadedAfterAttemptA.contactLog).toEqual([]);
    expect(reloadedAfterAttemptA.receivedAt).toBe(closedEnq.receivedAt);
    expect(isReadyForRetentionAnonymisation(reloadedAfterAttemptA, 12)).toBe(false);

    // 3b. Closed enquiry preserving status while tampering convertedMatterId, contactLog, receivedAt -> ignores all three
    const closedFieldTamper = await saveEnquiryAction(
      {
        ...basePayload,
        notes: 'Updated notes after close',
        status: closedEnq.status,
        convertedMatterId: bravoMatter.id,
        contactLog: forgedLog,
        receivedAt: '2010-01-01T00:00:00.000Z',
      },
      { id: closedEnq.id },
    );
    expect(isActionDenied(closedFieldTamper)).toBe(false);
    const reloadedAfterAttemptB = (await intakeRepo.getEnquiryById<Enquiry>(
      ctxAlpha,
      closedEnq.id,
      { includeRestricted: true },
    ))!;
    expect(reloadedAfterAttemptB.convertedMatterId).toBeNull();
    expect(reloadedAfterAttemptB.contactLog).toEqual([]);
    expect(reloadedAfterAttemptB.receivedAt).toBe(closedEnq.receivedAt);
    expect(isReadyForRetentionAnonymisation(reloadedAfterAttemptB, 12)).toBe(false);

    // 4. Two-tenant isolation: Bravo enquiry list contains no Alpha enquiries or convertedMatterId=bravoMatter.id; forged claim throws
    const bravoEnquiries = await intakeRepo.listAllEnquiriesUnfiltered<Enquiry>(ctxBravo);
    expect(bravoEnquiries.some((e) => e.id === savedNew.id)).toBe(false);
    const alphaEnquiries = await intakeRepo.listAllEnquiriesUnfiltered<Enquiry>(ctxAlpha);
    expect(alphaEnquiries.some((e) => e.convertedMatterId === bravoMatter.id)).toBe(false);

    setSessionForActor({
      personId: actor.id,
      tenantId: tenantBravo,
      roles: ['fee_earner'],
      mfaVerified: false,
    });
    await expect(saveEnquiryAction(basePayload)).rejects.toThrow(
      /TENANCY_FORGERY_DETECTED/,
    );
  });

  it('R979: saveMatterRecord validates non-PMS engagementLetterStatus against the exact allow-list, rejecting variants like signed, SENT, and Bogus', async () => {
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

    const matterRepo = new TenantMatterRepository();
    const actor = seed.people.find((p) => p.id === 'P-000001')!;
    setSessionForActor({
      personId: actor.id,
      tenantId: tenantAlpha,
      roles: ['partner'],
      mfaVerified: true,
    });

    const baseMatterInput = {
      title: 'R979 Engagement Status Validation Matter',
      clientId: 'O-000001',
      practiceAreaId: 'work_type.corporate_and_commercial',
      workTypeSubcategoryId: 'work_type.corporate_and_commercial_commercial_contracts',
    };

    for (const badStatus of ['signed', 'SENT', 'Bogus', 'Signed', 'Signed & returned']) {
      const badRes = await saveMatterAction(
        {
          ...baseMatterInput,
          engagementLetterStatus: badStatus,
        },
        { saveMode: 'draft' },
      );
      expect(isActionDenied(badRes), badStatus).toBe(false);
      if (isActionDenied(badRes)) throw new Error('Expected validation error, not ActionDenied');
      expect(badRes.matter, badStatus).toBeNull();
      expect(badRes.errors?.engagementLetterStatus, badStatus).toBeTruthy();
    }

    // Valid exact allow-list values succeed (e.g., '' -> Drafting -> Drafted -> Sent -> Sent to client)
    const emptyStatusSave = await saveMatterAction(
      {
        ...baseMatterInput,
        engagementLetterStatus: '',
      },
      { saveMode: 'draft' },
    );
    expect(isActionDenied(emptyStatusSave)).toBe(false);
    if (isActionDenied(emptyStatusSave)) throw new Error('Expected save success');
    expect(emptyStatusSave.errors).toBeUndefined();
    expect(emptyStatusSave.matter?.engagementLetterStatus).toBe('');

    const matterId = emptyStatusSave.matter!.id;
    let currentRowVersion = emptyStatusSave.matter!.rowVersion;
    for (const validStatus of ['Drafting', 'Drafted', 'Sent', 'Sent to client']) {
      const okSave = await saveMatterAction(
        {
          ...baseMatterInput,
          engagementLetterStatus: validStatus,
        },
        { id: matterId, saveMode: 'draft', expectedRowVersion: currentRowVersion },
      );
      expect(isActionDenied(okSave), validStatus).toBe(false);
      if (isActionDenied(okSave)) throw new Error('Expected save success');
      expect(okSave.errors, validStatus).toBeUndefined();
      expect(okSave.matter?.engagementLetterStatus, validStatus).toBe(validStatus);
      currentRowVersion = okSave.matter!.rowVersion;

      // Once at Drafted/Sent, lowercase/bogus variants still error and do NOT mutate DB
      const nestedBad = await saveMatterAction(
        {
          ...baseMatterInput,
          engagementLetterStatus: 'signed',
        },
        { id: matterId, saveMode: 'draft', expectedRowVersion: currentRowVersion },
      );
      expect(isActionDenied(nestedBad)).toBe(false);
      if (isActionDenied(nestedBad)) throw new Error('Expected validation error');
      expect(nestedBad.errors?.engagementLetterStatus).toBeTruthy();
      expect(
        (await matterRepo.getMatterById<Matter>(ctxAlpha, matterId, { includeRestricted: true }))
          ?.engagementLetterStatus,
      ).toBe(validStatus);
    }

    // Existing server-signed matter preserves exact 'Signed' on save, but rejects 'signed' (lowercase)
    const existingSigned = (await matterRepo.getMatterById<Matter>(ctxAlpha, matterId, {
      includeRestricted: true,
    }))!;
    const bumpedSigned = await matterRepo.putMatter(
      ctxAlpha,
      {
        ...existingSigned,
        engagementLetterStatus: 'Signed',
        engagementLetterSignedAt: '2026-11-20T10:00:00.000Z',
      },
      { expectedRowVersion: existingSigned.rowVersion },
    );
    currentRowVersion = bumpedSigned.rowVersion;

    const preserveSigned = await saveMatterAction(
      {
        ...baseMatterInput,
        engagementLetterStatus: 'Signed',
      },
      { id: matterId, saveMode: 'draft', expectedRowVersion: currentRowVersion },
    );
    expect(isActionDenied(preserveSigned)).toBe(false);
    if (isActionDenied(preserveSigned)) throw new Error('Expected save success');
    expect(preserveSigned.errors).toBeUndefined();
    expect(preserveSigned.matter?.engagementLetterStatus).toBe('Signed');
    currentRowVersion = preserveSigned.matter!.rowVersion;

    const badCaseSigned = await saveMatterAction(
      {
        ...baseMatterInput,
        engagementLetterStatus: 'signed',
      },
      { id: matterId, saveMode: 'draft', expectedRowVersion: currentRowVersion },
    );
    expect(isActionDenied(badCaseSigned)).toBe(false);
    if (isActionDenied(badCaseSigned)) throw new Error('Expected validation error');
    expect(badCaseSigned.errors?.engagementLetterStatus).toBeTruthy();

    // Two-tenant isolation: Tenant Bravo has no Alpha matter, cross-tenant matter ID rejects, & forged tenant claim throws
    const bravoSeedMatter = (await matterRepo.listAllMattersUnfiltered<Matter>(ctxBravo))[0]!;
    const bravoOnlyMatter = await matterRepo.putMatter(ctxBravo, {
      ...bravoSeedMatter,
      id: 'M-BRAVO-ONLY-R979',
      matterNumber: 'BRAVO-R979-001',
      engagementLetterStatus: 'Drafting',
    });
    expect(await matterRepo.getMatterById(ctxBravo, matterId, { includeRestricted: true })).toBeNull();
    expect(
      await matterRepo.getMatterById(ctxAlpha, bravoOnlyMatter.id, { includeRestricted: true }),
    ).toBeNull();
    const tamperedCrossTenant = await saveMatterAction(
      {
        ...baseMatterInput,
        engagementLetterStatus: 'Sent',
      },
      {
        id: bravoOnlyMatter.id,
        saveMode: 'draft',
        expectedRowVersion: bravoOnlyMatter.rowVersion,
      },
    );
    expect(isActionDenied(tamperedCrossTenant)).toBe(false);
    if (isActionDenied(tamperedCrossTenant)) throw new Error('Expected not-found save error');
    expect(tamperedCrossTenant.matter).toBeNull();
    expect(tamperedCrossTenant.errors?.access).toMatch(/not found/i);
    expect(
      (
        await matterRepo.getMatterById<Matter>(ctxBravo, bravoOnlyMatter.id, {
          includeRestricted: true,
        })
      )?.engagementLetterStatus,
    ).toBe('Drafting');

    setSessionForActor({
      personId: actor.id,
      tenantId: tenantBravo,
      roles: ['partner'],
      mfaVerified: true,
    });
    await expect(
      saveMatterAction(
        { ...baseMatterInput, engagementLetterStatus: 'Drafting' },
        { saveMode: 'draft' },
      ),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
  });

  it('R980: buildMatterRoutingSubject uses systemKey metadata so open statuses with "completed" keep write access while systemKey "closed" becomes read-only', async () => {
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

    const catalogueRepo = new TenantCatalogueRepository();
    await catalogueRepo.putChoiceValues(ctxAlpha, [
      {
        id: 'matter_status.exchange_completed_open',
        listKey: 'matter_status',
        label: 'Exchange Completed (Live Post-Completion)',
        sortOrder: 50,
        active: true,
        systemKey: 'active',
      },
      {
        id: 'matter_status.custom_finished_stage',
        listKey: 'matter_status',
        label: 'Settled & Finalised',
        sortOrder: 60,
        active: true,
        systemKey: 'closed',
      },
    ]);

    const alphaStatuses = await catalogueRepo.listChoiceValuesForList<ChoiceValue>(
      ctxAlpha,
      'matter_status',
    );
    const bravoStatuses = await catalogueRepo.listChoiceValuesForList<ChoiceValue>(
      ctxBravo,
      'matter_status',
    );
    expect(bravoStatuses.some((s) => s.id === 'matter_status.exchange_completed_open')).toBe(false);
    expect(bravoStatuses.some((s) => s.id === 'matter_status.custom_finished_stage')).toBe(false);

    const orgStructure: OrgStructureCatalogue = {
      legalEntities: [],
      offices: [],
      divisions: [],
      departments: [
        {
          id: 'DEPT-PROP',
          code: 'PROP',
          name: 'Property',
          parentDivisionId: '',
          defaultCostCentreId: 'CC-PROP',
          defaultProfitCentreId: 'PC-PROP',
          active: true,
        },
      ],
      teamsOrPracticeGroups: [
        {
          id: 'TEAM-RES',
          code: 'RES',
          name: 'Residential Property',
          parentDepartmentId: 'DEPT-PROP',
          active: true,
        },
      ],
      costCentres: [],
      profitCentres: [],
    };
    const alphaStoreView = { orgStructure, values: alphaStatuses };
    const bravoStoreView = { orgStructure, values: bravoStatuses };
    const testPeople: Person[] = seed.people.map((p) =>
      (p.id === 'P-000001' || p.id === 'P-000002') && p.employment
        ? {
            ...p,
            isEmployee: true,
            employment: {
              ...p.employment,
              departmentId: 'DEPT-PROP',
              teamOrPracticeGroupId: 'TEAM-RES',
            },
          }
        : p,
    );

    const accessConfig: DocumentAccessConfig = {
      uniqueScopeWarningThreshold: 4000,
      autoRemediateDrift: false,
      departmentEntraGroups: { 'DEPT-PROP': 'grp-dept-prop' },
      teamEntraGroups: { 'TEAM-RES': 'grp-team-res' },
      defaultPolicy: {
        libraryRoot: [
          { groupId: 'grp-dms-admins', level: 'manage', description: 'DMS Admins' },
        ],
        owningDepartment: 'read',
        owningTeam: 'edit',
        otherDepartments: 'none',
        matterTeamOutsider: 'edit',
        restrictedMatter: {
          allowedUserLevel: 'edit',
          groups: [],
        },
        closedMatter: 'read',
      },
    };
    const resolveUser = (userId: string) => ({
      entraObjectId: `oid-${userId}`,
      upn: `${userId}@example.invalid`,
      displayName: userId,
    });

    const baseMatter: Matter = {
      ...seed.matters[0]!,
      owningDepartmentId: 'DEPT-PROP',
      owningTeamId: 'TEAM-RES',
      responsiblePartnerId: 'P-000001',
      supervisingPartnerId: 'P-000001',
      leadFeeEarnerId: 'P-000002',
      teamMemberIds: ['P-000001', 'P-000002'],
      isStaffMatter: false,
      restrictedAccessUserIds: [],
      closedAt: null,
    };

    // 1. Open status whose ID happens to contain "completed" MUST keep write access
    const openCompletedSubject = buildMatterRoutingSubject(
      { ...baseMatter, matterStatusId: 'matter_status.exchange_completed_open' },
      alphaStoreView,
      testPeople,
      seed.organisations,
      [],
    );
    expect(openCompletedSubject.isClosed).toBe(false);

    const openStandardPlan = compileMatterFolderPermissions({
      accessConfig,
      storeId: 'alpha-sp-primary',
      subject: openCompletedSubject,
      resolveUserEntraObjectId: resolveUser,
    });
    expect(openStandardPlan.inherit).toBe(true);
    expect(openStandardPlan.reason).toBe('inherited_standard');

    // Also verify broken-inheritance open plan keeps team 'edit' grant
    const openOutsiderSubject = buildMatterRoutingSubject(
      {
        ...baseMatter,
        matterStatusId: 'matter_status.exchange_completed_open',
        teamMemberIds: ['P-000001', 'P-000002', 'P-000009'],
      },
      alphaStoreView,
      testPeople,
      seed.organisations,
      [],
    );
    expect(openOutsiderSubject.isClosed).toBe(false);
    const openOutsiderPlan = compileMatterFolderPermissions({
      accessConfig,
      storeId: 'alpha-sp-primary',
      subject: openOutsiderSubject,
      resolveUserEntraObjectId: resolveUser,
    });
    expect(openOutsiderPlan.reason).toBe('matter_team_outsiders');
    expect(
      openOutsiderPlan.grants.find((g) => g.principal.entraObjectId === 'grp-team-res')?.level,
    ).toBe('edit');

    // 2. Closed status with systemKey='closed' and an ID containing no "closed/completed/archived" MUST become read-only
    const closedCustomSubject = buildMatterRoutingSubject(
      { ...baseMatter, matterStatusId: 'matter_status.custom_finished_stage' },
      alphaStoreView,
      testPeople,
      seed.organisations,
      [],
    );
    expect(closedCustomSubject.isClosed).toBe(true);

    const closedPlan = compileMatterFolderPermissions({
      accessConfig,
      storeId: 'alpha-sp-primary',
      subject: closedCustomSubject,
      resolveUserEntraObjectId: resolveUser,
    });
    expect(closedPlan.inherit).toBe(false);
    expect(closedPlan.reason).toBe('closed_matter_readonly');
    expect(
      closedPlan.grants.find((g) => g.principal.entraObjectId === 'grp-team-res')?.level,
    ).toBe('read');
    expect(closedPlan.grants.some((g) => g.level === 'edit')).toBe(false);

    // 3. Tenant Bravo's isolated catalogue does not inherit Alpha's custom closed status definition
    const bravoSubjectForAlphaStatus = buildMatterRoutingSubject(
      { ...baseMatter, matterStatusId: 'matter_status.custom_finished_stage' },
      bravoStoreView,
      testPeople,
      seed.organisations,
      [],
    );
    expect(bravoSubjectForAlphaStatus.isClosed).toBe(false);
  });

  it('R995: saveEnquiryAction keeps closeReasonId, closeNotes, referredToOrganisationId, and referredToName server-owned on create and update (including Tenant B org IDs)', async () => {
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
    const intakeRepo = new TenantIntakeQuoteRepository();
    const bravoSeedOrg = structuredClone(seed.organisations[0]!) as Organisation;
    const bravoOrg: Organisation = {
      ...bravoSeedOrg,
      id: 'O-BRAVO-ONLY-R995',
      legalName: 'Bravo Exclusive Referral LLP R995',
    };
    await partyRepo.putOrganisation(ctxBravo, bravoOrg);

    const actor = seed.people.find((p) => p.id === 'P-000002')!;
    const closeReasonId =
      seed.values.find((v) => v.listKey === 'enquiry_close_reason' && v.active)?.id ??
      'enquiry_close_reason.withdrawn';

    setSessionForActor({
      personId: actor.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: false,
    });

    const basePayload = {
      firstName: 'Nadia',
      lastName: 'ClosureOwnerR995',
      email: 'nadia.r995@invented.example',
      phone: '029 2018 0995',
      channelId: 'enquiry_channel.phone',
      practiceAreaId: 'work_type.corporate_and_commercial',
      summary: 'Commercial referral R995',
      notes: 'Initial notes R995.',
      urgencyId: 'enquiry_urgency.standard',
      privacyNoticeGiven: true,
    };

    // 1. On create, tampered closure/referral fields (including Tenant B org ID) are cleared to server defaults
    const createdRes = await saveEnquiryAction({
      ...basePayload,
      closeReasonId,
      closeNotes: 'Forged create closeNotes',
      referredToOrganisationId: bravoOrg.id,
      referredToName: 'Forged Referral Firm',
    });
    expect(isActionDenied(createdRes)).toBe(false);
    if (isActionDenied(createdRes) || !createdRes.enquiry) throw new Error('Create failed');
    const created = createdRes.enquiry;
    expect(created.closeReasonId).toBeNull();
    expect(created.closeNotes ?? '').toBe('');
    expect(created.referredToOrganisationId).toBeNull();
    expect(created.referredToName ?? '').toBe('');

    // 2. On update of open enquiry, tampered closure/referral fields remain null/unchanged
    const openUpdateRes = await saveEnquiryAction(
      {
        ...basePayload,
        notes: 'Updated open notes R995',
        closeReasonId,
        closeNotes: 'Forged update closeNotes',
        referredToOrganisationId: bravoOrg.id,
        referredToName: 'Forged Referral Firm',
      },
      { id: created.id },
    );
    expect(isActionDenied(openUpdateRes)).toBe(false);
    if (isActionDenied(openUpdateRes) || !openUpdateRes.enquiry) throw new Error('Open update failed');
    expect(openUpdateRes.enquiry.closeReasonId).toBeNull();
    expect(openUpdateRes.enquiry.closeNotes ?? '').toBe('');
    expect(openUpdateRes.enquiry.referredToOrganisationId).toBeNull();
    expect(openUpdateRes.enquiry.referredToName ?? '').toBe('');

    // 3. Close normally with real values, then attempt to overwrite them via saveEnquiryAction -> preserved
    const realReferredOrg = seed.organisations[0]!;
    const closeRes = await closeEnquiryRecord(
      created.id,
      {
        targetStatus: 'Referred out',
        closeReasonId,
        closeNotes: 'Authoritative close note',
        referredToOrganisationId: realReferredOrg.id,
        referredToName: realReferredOrg.legalName,
      },
      actor.id,
    );
    expect(closeRes.error).toBeUndefined();

    const closedUpdateRes = await saveEnquiryAction(
      {
        ...basePayload,
        status: 'Referred out',
        notes: 'Updated note while closed',
        closeReasonId: 'enquiry_close_reason.tampered',
        closeNotes: 'Tampered overwrite note',
        referredToOrganisationId: bravoOrg.id,
        referredToName: 'Tampered Referral Name',
      },
      { id: created.id },
    );
    expect(isActionDenied(closedUpdateRes)).toBe(false);
    const reloaded = (await intakeRepo.getEnquiryById<Enquiry>(ctxAlpha, created.id, {
      includeRestricted: true,
    }))!;
    expect(reloaded.closeReasonId).toBe(closeReasonId);
    expect(reloaded.closeNotes).toBe('Authoritative close note');
    expect(reloaded.referredToOrganisationId).toBe(realReferredOrg.id);
    expect(reloaded.referredToName).toBe(realReferredOrg.legalName);

    // 4. Two-tenant isolation, tampered Bravo enquiry ID, and forged claim
    const bravoEnq = (await intakeRepo.listAllEnquiriesUnfiltered<Enquiry>(ctxBravo))[0]!;
    const tamperedBravoEnq = await saveEnquiryAction(
      { ...basePayload, closeNotes: 'Cross-tenant write' },
      { id: 'ENQ-BRAVO-TAMPER-R995' },
    );
    expect(isActionDenied(tamperedBravoEnq)).toBe(true);
    expect((await intakeRepo.getEnquiryById(ctxBravo, created.id, { includeRestricted: true }))).toBeNull();
    expect(bravoEnq.referredToOrganisationId ?? null).not.toBe(created.id);

    setSessionForActor({
      personId: actor.id,
      tenantId: tenantBravo,
      roles: ['fee_earner'],
      mfaVerified: false,
    });
    await expect(saveEnquiryAction(basePayload)).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
  });

  it('R996: receivedAt allows up to 5 minutes future skew (clamped to server now), refuses +10 minutes, allows unchanged old draft date, and refuses changed pre-retention date', async () => {
    const fixedNow = '2026-12-07T12:00:00.000Z';
    const plus5Min = '2026-12-07T12:05:00.000Z';
    const plus5Min1Ms = '2026-12-07T12:05:00.001Z';
    expect(
      resolveValidatedEnquiryReceivedAt({
        existing: null,
        inputReceivedAt: plus5Min,
        nowIso: fixedNow,
        retentionMonths: 12,
      }),
    ).toEqual({ receivedAt: fixedNow });
    expect(
      resolveValidatedEnquiryReceivedAt({
        existing: null,
        inputReceivedAt: plus5Min1Ms,
        nowIso: fixedNow,
        retentionMonths: 12,
      }).error,
    ).toBe('Received date and time cannot be in the future.');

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

    const intakeRepo = new TenantIntakeQuoteRepository();
    const actor = seed.people.find((p) => p.id === 'P-000002')!;
    setSessionForActor({
      personId: actor.id,
      tenantId: tenantAlpha,
      roles: ['fee_earner'],
      mfaVerified: false,
    });

    const basePayload = {
      firstName: 'Owen',
      lastName: 'ClockSkewR996',
      email: 'owen.r996@invented.example',
      phone: '029 2018 0996',
      channelId: 'enquiry_channel.phone',
      practiceAreaId: 'work_type.corporate_and_commercial',
      summary: 'Clock skew enquiry R996',
      notes: 'Draft notes R996',
      urgencyId: 'enquiry_urgency.standard',
      privacyNoticeGiven: true,
    };

    // 1. now + 2 minutes is accepted and stored as server now (not +2 minutes in the future)
    const beforeMs = Date.now();
    const plus2MinIso = new Date(beforeMs + 2 * 60_000).toISOString();
    const skew2Res = await saveEnquiryAction({
      ...basePayload,
      receivedAt: plus2MinIso,
    });
    const afterMs = Date.now();
    expect(isActionDenied(skew2Res)).toBe(false);
    if (isActionDenied(skew2Res) || !skew2Res.enquiry) throw new Error('Skew +2m failed');
    const savedMs = Date.parse(skew2Res.enquiry.receivedAt);
    expect(savedMs).toBeGreaterThanOrEqual(beforeMs - 1000);
    expect(savedMs).toBeLessThanOrEqual(afterMs + 1000);
    expect(savedMs).not.toBe(Date.parse(plus2MinIso));

    // 2. now + 10 minutes is refused
    const plus10MinIso = new Date(Date.now() + 10 * 60_000).toISOString();
    const skew10Res = await saveEnquiryAction({
      ...basePayload,
      receivedAt: plus10MinIso,
    });
    expect(isActionDenied(skew10Res)).toBe(false);
    if (!isActionDenied(skew10Res)) {
      expect(skew10Res.errors?.receivedAt).toMatch(/future/i);
      expect(skew10Res.enquiry).toBeUndefined();
    }

    // 3. Seed an old draft with receivedAt older than retention; saving with unchanged receivedAt succeeds
    const baseEnq = structuredClone(seed.enquiries[0]!) as Enquiry;
    const oldDraftDate = '2020-01-15T10:00:00.000Z';
    const oldDraft: Enquiry = {
      ...baseEnq,
      id: 'ENQ-R996-OLD-DRAFT',
      reference: 'ENQ-2026-R996',
      status: 'Draft',
      receivedAt: oldDraftDate,
      takenById: actor.id,
      createdById: actor.id,
      assignedToId: null,
      assignedTeamId: null,
      convertedMatterId: null,
      linkedPersonId: null,
      linkedOrganisationId: null,
      referrerPersonId: null,
    };
    await intakeRepo.putEnquiry(ctxAlpha, oldDraft);

    const unchangedOldSave = await saveEnquiryAction(
      {
        ...basePayload,
        notes: 'Saved again without changing old receivedAt',
        receivedAt: oldDraftDate,
      },
      { id: oldDraft.id, asDraft: true },
    );
    expect(isActionDenied(unchangedOldSave)).toBe(false);
    if (isActionDenied(unchangedOldSave) || !unchangedOldSave.enquiry) {
      throw new Error('Unchanged old draft save failed');
    }
    expect(unchangedOldSave.enquiry.receivedAt).toBe(oldDraftDate);
    expect(unchangedOldSave.enquiry.notes).toBe('Saved again without changing old receivedAt');

    // 4. Changing that old draft's receivedAt to another pre-retention date is refused
    const changedOldRes = await saveEnquiryAction(
      {
        ...basePayload,
        receivedAt: '2020-02-01T10:00:00.000Z',
      },
      { id: oldDraft.id, asDraft: true },
    );
    expect(isActionDenied(changedOldRes)).toBe(false);
    if (!isActionDenied(changedOldRes)) {
      expect(changedOldRes.errors?.receivedAt).toMatch(/retention period/i);
      expect(changedOldRes.enquiry).toBeUndefined();
    }
    expect(
      (await intakeRepo.getEnquiryById<Enquiry>(ctxAlpha, oldDraft.id, { includeRestricted: true }))
        ?.receivedAt,
    ).toBe(oldDraftDate);

    // 5. Two-tenant isolation, tampered Bravo draft ID, and forged tenant claim
    expect(
      await intakeRepo.getEnquiryById(ctxBravo, oldDraft.id, { includeRestricted: true }),
    ).toBeNull();
    const tamperedDraft = await saveEnquiryAction(
      { ...basePayload, receivedAt: oldDraftDate },
      { id: 'ENQ-BRAVO-ONLY-R996', asDraft: true },
    );
    expect(isActionDenied(tamperedDraft)).toBe(true);

    setSessionForActor({
      personId: actor.id,
      tenantId: tenantBravo,
      roles: ['fee_earner'],
      mfaVerified: false,
    });
    await expect(saveEnquiryAction(basePayload, { asDraft: true })).rejects.toThrow(
      /TENANCY_FORGERY_DETECTED/,
    );
  });

  it('R997: unchanged engagementLetterStatus outside allow-list (e.g. "Not started") saves unrelated fields cleanly while changing it to "Bogus" is refused', async () => {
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

    const matterRepo = new TenantMatterRepository();
    const actor = seed.people.find((p) => p.id === 'P-000001')!;
    const baseSeedMatter = structuredClone(
      seed.matters.find((m) => !m.isStaffMatter && !m.hasEthicalWall)!,
    ) as Matter;
    const legacyNotStartedMatter = await matterRepo.putMatter(ctxAlpha, {
      ...baseSeedMatter,
      id: 'M-R997-NOT-STARTED',
      matterNumber: 'MAT-R997-001',
      title: 'R997 Legacy Not Started Matter',
      workTypeSubcategoryId:
        baseSeedMatter.workTypeSubcategoryId ||
        'work_type.corporate_and_commercial_commercial_contracts',
      engagementLetterStatus: 'Not started',
      engagementLetterSignedAt: null,
    });
    const bravoOnlyMatter = await matterRepo.putMatter(ctxBravo, {
      ...baseSeedMatter,
      id: 'M-R997-BRAVO-ONLY',
      matterNumber: 'MAT-R997-BRV',
      workTypeSubcategoryId:
        baseSeedMatter.workTypeSubcategoryId ||
        'work_type.corporate_and_commercial_commercial_contracts',
      engagementLetterStatus: 'Not started',
    });

    setSessionForActor({
      personId: actor.id,
      tenantId: tenantAlpha,
      roles: ['partner'],
      mfaVerified: true,
    });

    // 1. Re-sending unchanged 'Not started' while updating an unrelated field (title) succeeds
    const saveUnchanged = await saveMatterAction(
      {
        title: 'R997 Updated Title While Status Unchanged',
        clientId: legacyNotStartedMatter.clientId,
        practiceAreaId: legacyNotStartedMatter.practiceAreaId,
        workTypeSubcategoryId: legacyNotStartedMatter.workTypeSubcategoryId!,
        engagementLetterStatus: 'Not started',
      },
      {
        id: legacyNotStartedMatter.id,
        expectedRowVersion: legacyNotStartedMatter.rowVersion,
      },
    );
    expect(isActionDenied(saveUnchanged)).toBe(false);
    if (isActionDenied(saveUnchanged) || !saveUnchanged.matter) {
      throw new Error(
        `Expected save with unchanged Not started status to succeed: ${JSON.stringify(saveUnchanged)}`,
      );
    }
    expect(saveUnchanged.errors).toBeUndefined();
    expect(saveUnchanged.matter.engagementLetterStatus).toBe('Not started');
    expect(saveUnchanged.matter.title).toBe('R997 Updated Title While Status Unchanged');

    // 2. Changing it to 'Bogus' is refused and leaves DB at 'Not started'
    const saveBogus = await saveMatterAction(
      {
        title: 'Should Not Persist Title R997',
        clientId: legacyNotStartedMatter.clientId,
        practiceAreaId: legacyNotStartedMatter.practiceAreaId,
        workTypeSubcategoryId: legacyNotStartedMatter.workTypeSubcategoryId!,
        engagementLetterStatus: 'Bogus',
      },
      {
        id: legacyNotStartedMatter.id,
        expectedRowVersion: saveUnchanged.matter.rowVersion,
      },
    );
    expect(isActionDenied(saveBogus)).toBe(false);
    if (isActionDenied(saveBogus)) throw new Error('Expected validation error');
    expect(saveBogus.matter).toBeNull();
    expect(saveBogus.errors?.engagementLetterStatus).toBeTruthy();
    const reloaded = await matterRepo.getMatterById<Matter>(ctxAlpha, legacyNotStartedMatter.id, {
      includeRestricted: true,
    });
    expect(reloaded?.engagementLetterStatus).toBe('Not started');
    expect(reloaded?.title).toBe('R997 Updated Title While Status Unchanged');

    // 3. Two-tenant isolation, tampered Bravo matter ID, and forged claim
    const tampered = await saveMatterAction(
      {
        title: 'Tampered',
        clientId: 'O-000001',
        practiceAreaId: 'work_type.corporate_and_commercial',
        workTypeSubcategoryId: 'work_type.corporate_and_commercial_commercial_contracts',
        engagementLetterStatus: 'Not started',
      },
      {
        id: bravoOnlyMatter.id,
        expectedRowVersion: bravoOnlyMatter.rowVersion,
      },
    );
    expect(isActionDenied(tampered)).toBe(false);
    if (!isActionDenied(tampered)) {
      expect(tampered.matter).toBeNull();
      expect(tampered.errors?.access).toMatch(/not found/i);
    }

    setSessionForActor({
      personId: actor.id,
      tenantId: tenantBravo,
      roles: ['partner'],
      mfaVerified: true,
    });
    await expect(
      saveMatterAction(
        {
          title: legacyNotStartedMatter.title,
          clientId: legacyNotStartedMatter.clientId,
          practiceAreaId: legacyNotStartedMatter.practiceAreaId,
          workTypeSubcategoryId: legacyNotStartedMatter.workTypeSubcategoryId!,
          engagementLetterStatus: 'Not started',
        },
        {
          id: legacyNotStartedMatter.id,
          expectedRowVersion: reloaded!.rowVersion,
        },
      ),
    ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/);
  });
});
