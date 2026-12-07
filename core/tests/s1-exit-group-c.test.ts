import { afterEach, describe, expect, it } from 'vitest';
import {
  getGlobalTenantPostgresPoolManager,
  resolveTenantFromVerifiedToken,
  TenantInformationBarrierRepository,
  TenantIntakeQuoteRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  type TenantContext,
} from '@platform/core';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import { loadAndValidateTenantConfig } from '../src/config-engine';
import notALawFirmConfig from '../../client-not-a-law-firm/config/base.json';
import { saveEnquiryAction } from '@/app/actions';
import { isActionDenied } from '@/domain/actionResult';
import { isReadyForRetentionAnonymisation } from '@/domain/enquiries';
import type { Enquiry, Matter, Person } from '@/domain/types';
import {
  getActiveTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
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
        summary: 'Forged contact entry',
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
});
