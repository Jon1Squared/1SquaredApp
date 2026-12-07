import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CORE_TENANT_MIGRATIONS,
  drainEmailOutboxForTenant,
  getGlobalTenantPostgresPoolManager,
  getPlatformTelemetryRecorder,
  resolveTenantFromVerifiedToken,
  TenantAuditRepository,
  TenantChasingRepository,
  TenantMigrationRunner,
  TenantOutboxRepository,
  type EmailSender,
  type TenantConfiguration,
  type TenantContext,
} from '@platform/core';
import { loadAndValidateTenantConfig } from '../src/config-engine';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import notALawFirmBaseConfig from '../../client-not-a-law-firm/config/base.json';
import {
  createAndSendMoneyOnAccountRequestAction,
  recordEngagementLetterSignedAction,
  recordMoneyOnAccountReceiptAction,
  recordQuoteOutcomeAction,
  saveChasingConfigAction,
  saveMatterAction,
  saveQuoteAction,
  sendEngagementLetterAction,
  stopCommunicationChaseAction,
} from '@/app/actions';
import { addDays } from '@/domain/dates';
import { isActionDenied } from '@/domain/actionResult';
import {
  createVerifiedTenantContext,
  getActiveTenantConfiguration,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { setTestEntraSessionOverride } from '@/server/entraAuth';
import {
  executeCommunicationChasesForTenant,
  uploadEvidenceArtifactRecord,
} from '@/server/services';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';

function buildTenantConfigs(
  tenantId: string,
  emailProvider: 'disabled' | 'dev_catcher' = 'disabled',
): { readonly raw: Record<string, unknown>; readonly cfg: TenantConfiguration } {
  const baseObj = notALawFirmBaseConfig as unknown as Record<string, unknown>;
  const baseIntegrations = (baseObj.integrations ?? {}) as Record<string, unknown>;
  const baseEmail = (baseIntegrations.email ?? {}) as Record<string, unknown>;
  const raw: Record<string, unknown> = {
    ...baseObj,
    tenantId,
    integrations: {
      ...baseIntegrations,
      email: {
        ...baseEmail,
        provider: emailProvider,
      },
    },
    chasing: {
      engagementLetter: {
        enabled: true,
        sendEmails: true,
        firstChaseDays: 7,
        secondChaseDays: 14,
        escalateTaskDays: 21,
      },
      quote: {
        enabled: true,
        sendEmails: true,
        firstChaseDays: 7,
        secondChaseDays: 14,
        escalateTaskDays: 21,
      },
      moneyOnAccount: {
        enabled: true,
        sendEmails: true,
        firstChaseDays: 7,
        secondChaseDays: 14,
        escalateTaskDays: 21,
      },
    },
  };
  const cfg = loadAndValidateTenantConfig(
    raw,
    { tenantId, environment: 'test' },
    'test',
    'multi_tenant',
  );
  return { raw, cfg };
}

function makeTenantCtx(
  tenantId: string,
  actorId = 'P-000001',
  roles: readonly string[] = ['partner', 'admin'],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Actor ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example`,
      tenantId,
      roles: [...roles],
      mfaVerified,
    },
    correlationId: `s1-exit-e-${tenantId}-${actorId}`,
    environment: 'test',
    hostingMode: 'multi_tenant',
  });
}

async function runWithTenantSession<T>(
  params: {
    tenantId: string;
    personId: string;
    roles: string[];
    mfaVerified?: boolean;
    rawConfig: Record<string, unknown>;
  },
  fn: () => Promise<T>,
): Promise<T> {
  setActiveTenantConfigForTesting(params.rawConfig, {});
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
  try {
    return await fn();
  } finally {
    setTestEntraSessionOverride(null);
  }
}

async function setupTwoTenantsSeeded(): Promise<{
  tenantAlpha: string;
  tenantBravo: string;
  ctxAlpha: TenantContext;
  ctxBravo: TenantContext;
  alphaDisabledRaw: Record<string, unknown>;
  alphaDisabledCfg: TenantConfiguration;
  alphaEnabledCfg: TenantConfiguration;
  bravoDisabledRaw: Record<string, unknown>;
  bravoDisabledCfg: TenantConfiguration;
}> {
  const tenantAlpha = 'tenant-alpha';
  const tenantBravo = 'tenant-bravo';
  await provisionPostgresClusterRolesAndDatabases({
    tenants: [
      { tenantId: tenantAlpha, environment: 'test' },
      { tenantId: tenantBravo, environment: 'test' },
    ],
  });
  const runner = new TenantMigrationRunner();
  const ctxAlpha = makeTenantCtx(tenantAlpha, 'P-000001');
  const ctxBravo = makeTenantCtx(tenantBravo, 'P-000001');
  await runner.applyUp(ctxAlpha, CORE_TENANT_MIGRATIONS);
  await runner.applyUp(ctxBravo, CORE_TENANT_MIGRATIONS);

  const seedStore = createSeedStore(new Date('2026-11-15T10:00:00.000Z'));
  const chasingRepo = new TenantChasingRepository();
  const outboxRepo = new TenantOutboxRepository();

  // Seed Bravo first before Alpha active config / storage singleton is touched.
  const bravoDisabled = buildTenantConfigs(tenantBravo, 'disabled');
  setActiveTenantConfigForTesting(bravoDisabled.raw, {});
  await chasingRepo.clearTenantData(ctxBravo);
  await outboxRepo.clearTenantData(ctxBravo);
  await importFirmStoreModulesToPostgres({
    ctx: ctxBravo,
    tenantConfig: bravoDisabled.cfg as never,
    store: seedStore,
    clearFirst: true,
  });

  const alphaDisabled = buildTenantConfigs(tenantAlpha, 'disabled');
  const alphaEnabled = buildTenantConfigs(tenantAlpha, 'dev_catcher');
  setActiveTenantConfigForTesting(alphaDisabled.raw, {});
  await chasingRepo.clearTenantData(ctxAlpha);
  await outboxRepo.clearTenantData(ctxAlpha);
  await importFirmStoreModulesToPostgres({
    ctx: ctxAlpha,
    tenantConfig: alphaDisabled.cfg as never,
    store: seedStore,
    clearFirst: true,
  });

  return {
    tenantAlpha,
    tenantBravo,
    ctxAlpha,
    ctxBravo,
    alphaDisabledRaw: alphaDisabled.raw,
    alphaDisabledCfg: alphaDisabled.cfg,
    alphaEnabledCfg: alphaEnabled.cfg,
    bravoDisabledRaw: bravoDisabled.raw,
    bravoDisabledCfg: bravoDisabled.cfg,
  };
}

function makeThrowingSender(): EmailSender {
  return {
    provider: 'dev_catcher',
    send: async () => {
      throw new Error('SMTP_TRANSIENT_FAILURE');
    },
  };
}

function makeSpySender() {
  const send = vi.fn<EmailSender['send']>(async () => ({
    status: 'sent',
    provider: 'dev_catcher',
    providerMessageId: 'msg-unexpected-send',
  }));
  return {
    send,
    sender: {
      provider: 'dev_catcher',
      send,
    } satisfies EmailSender,
  };
}

describe('Stage 1 exit review — Group E (R970 stopped chase cancels queued emails)', () => {
  const originalConfig = getActiveTenantConfiguration();

  afterEach(async () => {
    setTestEntraSessionOverride(null);
    setActiveTenantConfigForTesting(
      originalConfig as unknown as Record<string, unknown>,
    );
    await getGlobalTenantPostgresPoolManager().closeAllPools();
  });

  it('R970 quote acceptance: drops retrying step-1 chase email atomically and keeps Tenant B untouched', async () => {
    const env = await setupTwoTenantsSeeded();
    const outboxRepo = new TenantOutboxRepository();
    const chasingRepo = new TenantChasingRepository();
    const auditRepo = new TenantAuditRepository();

    await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000004',
        roles: ['admin'],
        mfaVerified: true,
        rawConfig: env.alphaDisabledRaw,
      },
      () => saveChasingConfigAction(env.alphaDisabledCfg.chasing ?? {}, 'Enable R970 quote test'),
    );
    await runWithTenantSession(
      {
        tenantId: env.tenantBravo,
        personId: 'P-000004',
        roles: ['admin'],
        mfaVerified: true,
        rawConfig: env.bravoDisabledRaw,
      },
      () => saveChasingConfigAction(env.bravoDisabledCfg.chasing ?? {}, 'Enable R970 quote test bravo'),
    );

    const sentAlpha = await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.alphaDisabledRaw,
      },
      () =>
        saveQuoteAction(
          {
            clientType: 'prospect',
            prospectName: 'R970 Quote Client Alpha',
            prospectEmail: 'r970-alpha@external-client.example',
            practiceAreaId: 'work_type.corporate_and_commercial',
            scope: 'Quote acceptance chase cancellation',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 1500,
            validUntil: '2027-06-30',
            feeEarnerId: 'P-000002',
            followUpAfterDays: 7,
          },
          { markAsSent: true, sendMode: 'email', idempotencyKey: 'r970-q-alpha-1' },
        ),
    );
    const alphaQuoteId = sentAlpha.quote!.id;
    const alphaChaseId = sentAlpha.chase!.id;
    const sentBravo = await runWithTenantSession(
      {
        tenantId: env.tenantBravo,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.bravoDisabledRaw,
      },
      () =>
        saveQuoteAction(
          {
            clientType: 'prospect',
            prospectName: 'R970 Quote Client Bravo',
            prospectEmail: 'r970-bravo@external-client.example',
            practiceAreaId: 'work_type.corporate_and_commercial',
            scope: 'Bravo quote active',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 1500,
            validUntil: '2027-06-30',
            feeEarnerId: 'P-000002',
            followUpAfterDays: 7,
          },
          { markAsSent: true, sendMode: 'email', idempotencyKey: 'r970-q-bravo-1' },
        ),
    );
    const bravoChaseId = sentBravo.chase!.id;

    // Drain initial quote dispatch so only step-1 chase email is due next
    setActiveTenantConfigForTesting(env.alphaDisabledRaw, {});
    const initialAlphaDrain = await drainEmailOutboxForTenant(env.ctxAlpha, {
      tenantConfig: env.alphaEnabledCfg,
      emailSender: makeSpySender().sender,
      now: new Date(Date.now() + 60_000),
    });
    expect(initialAlphaDrain.sentCount).toBe(1);

    // Queue step-1 chase emails on both tenants (day +7), then fail Alpha step-1 transiently so it stays 'pending'
    const alphaDueAt = addDays(new Date(sentAlpha.chase!.sentAt), 7);
    setActiveTenantConfigForTesting(env.alphaDisabledRaw, {});
    await executeCommunicationChasesForTenant(env.ctxAlpha, {
      triggerSource: 'manual',
      triggeredById: 'system:communication-chases',
      tenantConfig: env.alphaDisabledCfg,
      drainAfterCommit: false,
      now: alphaDueAt,
    });
    const bravoDueAt = addDays(new Date(sentBravo.chase!.sentAt), 7);
    setActiveTenantConfigForTesting(env.bravoDisabledRaw, {});
    await executeCommunicationChasesForTenant(env.ctxBravo, {
      triggerSource: 'manual',
      triggeredById: 'system:communication-chases',
      tenantConfig: env.bravoDisabledCfg,
      drainAfterCommit: false,
      now: bravoDueAt,
    });
    setActiveTenantConfigForTesting(env.alphaDisabledRaw, {});

    const alphaFailDrain = await drainEmailOutboxForTenant(env.ctxAlpha, {
      tenantConfig: env.alphaEnabledCfg,
      emailSender: makeThrowingSender(),
      now: alphaDueAt,
    });
    expect(alphaFailDrain.retriedCount).toBe(1);
    const alphaPending = await outboxRepo.getOutboxRecordByIdempotencyKey(
      env.ctxAlpha,
      `chase:${alphaChaseId}:step:1`,
    );
    expect(alphaPending?.status).toBe('pending');
    expect(alphaPending?.attemptCount).toBe(1);

    // Client accepts Alpha quote -> stops chase & cancels retrying step-1 email immediately
    await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.alphaDisabledRaw,
      },
      () =>
        recordQuoteOutcomeAction(alphaQuoteId, {
          outcome: 'Accepted',
          note: 'Client accepted quote',
        }),
    );

    const alphaChaseAfter = await chasingRepo.getChaseById(env.ctxAlpha, alphaChaseId);
    expect(alphaChaseAfter?.status).toBe('stopped');
    expect(alphaChaseAfter?.stoppedReason).toBe('accepted');

    const alphaDropped = await outboxRepo.getOutboxRecordById(
      env.ctxAlpha,
      alphaPending!.id,
    );
    expect(alphaDropped?.status).toBe('dropped_chase_stopped');
    expect(alphaDropped?.lastErrorCode).toBe('CHASE_STOPPED');

    const outboxAudits = await auditRepo.listAuditEntriesForRecord(
      env.ctxAlpha,
      'email_outbox',
      alphaPending!.id,
    );
    const stopAudit = outboxAudits.find(
      (a) => a.action === 'email-dropped-chase-stopped',
    );
    expect(stopAudit).toBeDefined();
    expect(stopAudit?.newValue).toBe('dropped_chase_stopped');
    expect(JSON.stringify(stopAudit)).not.toContain('r970-alpha@external-client.example');
    expect(JSON.stringify(stopAudit)).not.toContain('Quote acceptance chase cancellation');

    // Retry drain well past backoff -> sender.send must NOT be called
    const { sender, send } = makeSpySender();
    const drainAfterStop = await drainEmailOutboxForTenant(env.ctxAlpha, {
      tenantConfig: env.alphaEnabledCfg,
      emailSender: sender,
      now: addDays(alphaDueAt, 1),
    });
    expect(send).not.toHaveBeenCalled();
    expect(drainAfterStop.sentCount).toBe(0);

    // Tenant Bravo stays untouched
    const bravoChaseAfter = await chasingRepo.getChaseById(env.ctxBravo, bravoChaseId);
    expect(bravoChaseAfter?.status).toBe('active');
    const bravoStep1 = await outboxRepo.getOutboxRecordByIdempotencyKey(
      env.ctxBravo,
      `chase:${bravoChaseId}:step:1`,
    );
    expect(bravoStep1?.status).toBe('pending');
  }, 60_000);

  it('R970 engagement signing: drops retrying step-1 chase email immediately and keeps Tenant B untouched', async () => {
    const env = await setupTwoTenantsSeeded();
    const outboxRepo = new TenantOutboxRepository();
    const chasingRepo = new TenantChasingRepository();
    const auditRepo = new TenantAuditRepository();

    await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000004',
        roles: ['admin'],
        mfaVerified: true,
        rawConfig: env.alphaDisabledRaw,
      },
      () => saveChasingConfigAction(env.alphaDisabledCfg.chasing ?? {}, 'Enable R970 EL test'),
    );

    const savedAlphaMatter = await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000001',
        roles: ['partner'],
        mfaVerified: false,
        rawConfig: env.alphaDisabledRaw,
      },
      () =>
        saveMatterAction(
          {
            title: 'R970 Alpha Engagement Matter',
            clientId: 'O-000001',
            practiceAreaId: 'work_type.real_estate_and_property',
            workTypeSubcategoryId:
              'work_type.real_estate_and_property_residential_conveyancing',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000001', 'P-000002'],
            feeEstimateGbp: 1850,
            agreedFeeCapGbp: 2200,
          },
          { saveMode: 'draft' },
        ),
    );
    if (isActionDenied(savedAlphaMatter) || !savedAlphaMatter.matter) {
      throw new Error(`Failed to save EL matter: ${JSON.stringify(savedAlphaMatter)}`);
    }
    const alphaMatterId = savedAlphaMatter.matter.id;

    const sendElRes = await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.alphaDisabledRaw,
      },
      () =>
        sendEngagementLetterAction({
          matterId: alphaMatterId,
          recipientEmail: 'el-r970-alpha@external-client.example',
          recipientName: 'Alpha Signatory',
        }),
    );
    if (!sendElRes.ok) throw new Error(String(sendElRes.error));
    const elChaseId = sendElRes.chase!.id;

    // Bravo has a pending quote chase row that must stay untouched
    const bravoChaseRes = await runWithTenantSession(
      {
        tenantId: env.tenantBravo,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.bravoDisabledRaw,
      },
      () =>
        saveQuoteAction(
          {
            clientType: 'prospect',
            prospectName: 'Bravo EL Untouched',
            prospectEmail: 'el-r970-bravo@external-client.example',
            practiceAreaId: 'work_type.corporate_and_commercial',
            scope: 'Bravo untouched',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 900,
            validUntil: '2027-06-30',
            feeEarnerId: 'P-000002',
            followUpAfterDays: 7,
          },
          { markAsSent: true, sendMode: 'email', idempotencyKey: 'r970-el-bravo-1' },
        ),
    );
    const bravoDue = addDays(new Date(bravoChaseRes.chase!.sentAt), 7);
    setActiveTenantConfigForTesting(env.bravoDisabledRaw, {});
    await executeCommunicationChasesForTenant(env.ctxBravo, {
      triggerSource: 'manual',
      triggeredById: 'system:communication-chases',
      tenantConfig: env.bravoDisabledCfg,
      drainAfterCommit: false,
      now: bravoDue,
    });

    // Clear initial EL outbox email so step-1 chase email is isolated
    setActiveTenantConfigForTesting(env.alphaDisabledRaw, {});
    const initialElDrain = await drainEmailOutboxForTenant(env.ctxAlpha, {
      tenantConfig: env.alphaEnabledCfg,
      emailSender: makeSpySender().sender,
      now: new Date(Date.now() + 60_000),
    });
    expect(initialElDrain.sentCount).toBe(1);

    const elDue = addDays(new Date(sendElRes.chase!.sentAt), 7);
    setActiveTenantConfigForTesting(env.alphaDisabledRaw, {});
    await executeCommunicationChasesForTenant(env.ctxAlpha, {
      triggerSource: 'manual',
      triggeredById: 'system:communication-chases',
      tenantConfig: env.alphaDisabledCfg,
      drainAfterCommit: false,
      now: elDue,
    });
    const elFail = await drainEmailOutboxForTenant(env.ctxAlpha, {
      tenantConfig: env.alphaEnabledCfg,
      emailSender: makeThrowingSender(),
      now: elDue,
    });
    expect(elFail.retriedCount).toBe(1);
    const elStep1 = await outboxRepo.getOutboxRecordByIdempotencyKey(
      env.ctxAlpha,
      `chase:${elChaseId}:step:1`,
    );
    expect(elStep1?.status).toBe('pending');

    // Upload signed copy & sign -> immediately cancels retrying step-1 chase email
    await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.alphaDisabledRaw,
      },
      async () => {
        const up = await uploadEvidenceArtifactRecord(
          {
            subjectType: 'matter',
            subjectId: alphaMatterId,
            purpose: 'engagement_signed',
            fileName: `signed-${alphaMatterId}.pdf`,
            contentType: 'application/pdf',
            bytes: Buffer.from('%PDF-1.4\n% Signed Copy\n%%EOF\n'),
          },
          'P-000002',
        );
        if (!up.ok) throw new Error(up.message);
        const signed = await recordEngagementLetterSignedAction({
          matterId: alphaMatterId,
          evidenceArtifactId: up.artifact.id,
          status: 'Signed & returned',
          note: 'Countersigned copy received',
        });
        if (!signed.ok) throw new Error(signed.message);
      },
    );

    expect((await chasingRepo.getChaseById(env.ctxAlpha, elChaseId))?.status).toBe('stopped');
    const elStep1After = await outboxRepo.getOutboxRecordById(env.ctxAlpha, elStep1!.id);
    expect(elStep1After?.status).toBe('dropped_chase_stopped');
    expect(elStep1After?.lastErrorCode).toBe('CHASE_STOPPED');
    const elStopAudit = (
      await auditRepo.listAuditEntriesForRecord(env.ctxAlpha, 'email_outbox', elStep1!.id)
    ).find((a) => a.action === 'email-dropped-chase-stopped');
    expect(elStopAudit?.newValue).toBe('dropped_chase_stopped');
    expect(JSON.stringify(elStopAudit)).not.toContain('el-r970-alpha@external-client.example');

    const { sender, send } = makeSpySender();
    await drainEmailOutboxForTenant(env.ctxAlpha, {
      tenantConfig: env.alphaEnabledCfg,
      emailSender: sender,
      now: addDays(elDue, 1),
    });
    expect(send).not.toHaveBeenCalled();

    const bravoOutbox = await outboxRepo.getOutboxRecordByIdempotencyKey(
      env.ctxBravo,
      `chase:${bravoChaseRes.chase!.id}:step:1`,
    );
    expect(bravoOutbox?.status).toBe('pending');
  }, 60_000);

  it('R970 money on account receipt: drops retrying step-1 chase email immediately and keeps Tenant B untouched', async () => {
    const env = await setupTwoTenantsSeeded();
    const outboxRepo = new TenantOutboxRepository();
    const chasingRepo = new TenantChasingRepository();
    const auditRepo = new TenantAuditRepository();

    await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000004',
        roles: ['admin'],
        mfaVerified: true,
        rawConfig: env.alphaDisabledRaw,
      },
      () => saveChasingConfigAction(env.alphaDisabledCfg.chasing ?? {}, 'Enable R970 MoA test'),
    );

    const savedMatter = await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000001',
        roles: ['partner'],
        mfaVerified: false,
        rawConfig: env.alphaDisabledRaw,
      },
      () =>
        saveMatterAction(
          {
            title: 'R970 MoA Chase Stop Matter',
            clientId: 'O-000001',
            practiceAreaId: 'work_type.real_estate_and_property',
            workTypeSubcategoryId:
              'work_type.real_estate_and_property_residential_conveyancing',
            responsiblePartnerId: 'P-000001',
            supervisingPartnerId: 'P-000001',
            leadFeeEarnerId: 'P-000002',
            teamMemberIds: ['P-000001', 'P-000002'],
          },
          { saveMode: 'draft' },
        ),
    );
    if (isActionDenied(savedMatter) || !savedMatter.matter) {
      throw new Error(`Failed to save MoA matter: ${JSON.stringify(savedMatter)}`);
    }
    const matterId = savedMatter.matter.id;

    const moaSent = await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.alphaDisabledRaw,
      },
      () =>
        createAndSendMoneyOnAccountRequestAction({
          matterId,
          requestedAmountPence: 40_000,
          recipientEmail: 'moa-r970-alpha@external-client.example',
          idempotencyKey: 'r970-moa-req-1',
        }),
    );
    if (!moaSent.ok) throw new Error(String(moaSent.error));
    const moaChaseId = moaSent.chase!.id;

    // Drain initial MoA request email
    setActiveTenantConfigForTesting(env.alphaDisabledRaw, {});
    const initialMoaDrain = await drainEmailOutboxForTenant(env.ctxAlpha, {
      tenantConfig: env.alphaEnabledCfg,
      emailSender: makeSpySender().sender,
      now: new Date(Date.now() + 60_000),
    });
    expect(initialMoaDrain.sentCount).toBe(1);

    // Seed Bravo pending chase email
    const bravoChaseRes = await runWithTenantSession(
      {
        tenantId: env.tenantBravo,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.bravoDisabledRaw,
      },
      () =>
        saveQuoteAction(
          {
            clientType: 'prospect',
            prospectName: 'Bravo MoA Untouched',
            prospectEmail: 'moa-r970-bravo@external-client.example',
            practiceAreaId: 'work_type.corporate_and_commercial',
            scope: 'Bravo untouched',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 800,
            validUntil: '2027-06-30',
            feeEarnerId: 'P-000002',
            followUpAfterDays: 7,
          },
          { markAsSent: true, sendMode: 'email', idempotencyKey: 'r970-moa-bravo-1' },
        ),
    );
    setActiveTenantConfigForTesting(env.bravoDisabledRaw, {});
    await executeCommunicationChasesForTenant(env.ctxBravo, {
      triggerSource: 'manual',
      triggeredById: 'system:communication-chases',
      tenantConfig: env.bravoDisabledCfg,
      drainAfterCommit: false,
      now: addDays(new Date(bravoChaseRes.chase!.sentAt), 7),
    });

    // Queue step-1 MoA chase email & fail delivery once so it waits pending
    const moaDue = addDays(new Date(moaSent.chase!.sentAt), 7);
    setActiveTenantConfigForTesting(env.alphaDisabledRaw, {});
    await executeCommunicationChasesForTenant(env.ctxAlpha, {
      triggerSource: 'manual',
      triggeredById: 'system:communication-chases',
      tenantConfig: env.alphaDisabledCfg,
      drainAfterCommit: false,
      now: moaDue,
    });
    const moaFail = await drainEmailOutboxForTenant(env.ctxAlpha, {
      tenantConfig: env.alphaEnabledCfg,
      emailSender: makeThrowingSender(),
      now: moaDue,
    });
    expect(moaFail.retriedCount).toBe(1);
    const moaStep1 = await outboxRepo.getOutboxRecordByIdempotencyKey(
      env.ctxAlpha,
      `chase:${moaChaseId}:step:1`,
    );
    expect(moaStep1?.status).toBe('pending');

    // Finance records full receipt -> stops MoA chase & cancels retrying email
    const receiptRes = await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000009',
        roles: ['finance'],
        mfaVerified: false,
        rawConfig: env.alphaDisabledRaw,
      },
      () =>
        recordMoneyOnAccountReceiptAction({
          requestId: moaSent.request.id,
          amountPence: 40_000,
          receivedDate: '2026-11-27',
        }),
    );
    expect(receiptRes.ok).toBe(true);

    expect((await chasingRepo.getChaseById(env.ctxAlpha, moaChaseId))?.status).toBe('stopped');
    const moaStep1After = await outboxRepo.getOutboxRecordById(env.ctxAlpha, moaStep1!.id);
    expect(moaStep1After?.status).toBe('dropped_chase_stopped');
    expect(moaStep1After?.lastErrorCode).toBe('CHASE_STOPPED');
    const moaStopAudit = (
      await auditRepo.listAuditEntriesForRecord(env.ctxAlpha, 'email_outbox', moaStep1!.id)
    ).find((a) => a.action === 'email-dropped-chase-stopped');
    expect(moaStopAudit?.newValue).toBe('dropped_chase_stopped');
    expect(JSON.stringify(moaStopAudit)).not.toContain('moa-r970-alpha@external-client.example');

    const { sender, send } = makeSpySender();
    await drainEmailOutboxForTenant(env.ctxAlpha, {
      tenantConfig: env.alphaEnabledCfg,
      emailSender: sender,
      now: addDays(moaDue, 1),
    });
    expect(send).not.toHaveBeenCalled();

    const bravoOutbox = await outboxRepo.getOutboxRecordByIdempotencyKey(
      env.ctxBravo,
      `chase:${bravoChaseRes.chase!.id}:step:1`,
    );
    expect(bravoOutbox?.status).toBe('pending');
  }, 60_000);

  it('R970 Route (b) drain race guard, tampered cross-tenant ID & forged claim isolation', async () => {
    const env = await setupTwoTenantsSeeded();
    const outboxRepo = new TenantOutboxRepository();
    const chasingRepo = new TenantChasingRepository();
    const auditRepo = new TenantAuditRepository();

    // Queue step-1 email on Alpha while chase is active
    const sentAlpha = await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.alphaDisabledRaw,
      },
      () =>
        saveQuoteAction(
          {
            clientType: 'prospect',
            prospectName: 'R970 Route B Client',
            prospectEmail: 'routeb-alpha@external-client.example',
            practiceAreaId: 'work_type.corporate_and_commercial',
            scope: 'Route B race test',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 1200,
            validUntil: '2027-06-30',
            feeEarnerId: 'P-000002',
            followUpAfterDays: 7,
          },
          { markAsSent: true, sendMode: 'email', idempotencyKey: 'r970-rb-alpha' },
        ),
    );
    const alphaChaseId = sentAlpha.chase!.id;
    // Create two quotes on Bravo so bravoUniqueChaseId (CHS-000002) exists ONLY in Bravo's DB
    await runWithTenantSession(
      {
        tenantId: env.tenantBravo,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.bravoDisabledRaw,
      },
      () =>
        saveQuoteAction(
          {
            clientType: 'prospect',
            prospectName: 'R970 BravoFiller',
            prospectEmail: 'filler-bravo@external-client.example',
            practiceAreaId: 'work_type.corporate_and_commercial',
            scope: 'Bravo filler',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 900,
            validUntil: '2027-06-30',
            feeEarnerId: 'P-000002',
            followUpAfterDays: 7,
          },
          { markAsSent: true, sendMode: 'email', idempotencyKey: 'r970-rb-bravo-0' },
        ),
    );
    const sentBravo = await runWithTenantSession(
      {
        tenantId: env.tenantBravo,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.bravoDisabledRaw,
      },
      () =>
        saveQuoteAction(
          {
            clientType: 'prospect',
            prospectName: 'R970 Bravo Route B',
            prospectEmail: 'routeb-bravo@external-client.example',
            practiceAreaId: 'work_type.corporate_and_commercial',
            scope: 'Bravo untouched',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 1200,
            validUntil: '2027-06-30',
            feeEarnerId: 'P-000002',
            followUpAfterDays: 7,
          },
          { markAsSent: true, sendMode: 'email', idempotencyKey: 'r970-rb-bravo' },
        ),
    );
    const bravoChaseId = sentBravo.chase!.id;
    expect(bravoChaseId).not.toBe(alphaChaseId);

    // Drain initial quote dispatch first
    setActiveTenantConfigForTesting(env.alphaDisabledRaw, {});
    const initialRbDrain = await drainEmailOutboxForTenant(env.ctxAlpha, {
      tenantConfig: env.alphaEnabledCfg,
      emailSender: makeSpySender().sender,
      now: new Date(Date.now() + 60_000),
    });
    expect(initialRbDrain.sentCount).toBe(1);

    const dueAlpha = addDays(new Date(sentAlpha.chase!.sentAt), 7);
    setActiveTenantConfigForTesting(env.alphaDisabledRaw, {});
    await executeCommunicationChasesForTenant(env.ctxAlpha, {
      triggerSource: 'manual',
      triggeredById: 'system:communication-chases',
      tenantConfig: env.alphaDisabledCfg,
      drainAfterCommit: false,
      now: dueAlpha,
    });
    const dueBravo = addDays(new Date(sentBravo.chase!.sentAt), 7);
    setActiveTenantConfigForTesting(env.bravoDisabledRaw, {});
    await executeCommunicationChasesForTenant(env.ctxBravo, {
      triggerSource: 'manual',
      triggeredById: 'system:communication-chases',
      tenantConfig: env.bravoDisabledCfg,
      drainAfterCommit: false,
      now: dueBravo,
    });
    setActiveTenantConfigForTesting(env.alphaDisabledRaw, {});

    const alphaStep1 = await outboxRepo.getOutboxRecordByIdempotencyKey(
      env.ctxAlpha,
      `chase:${alphaChaseId}:step:1`,
    );
    const bravoStep1 = await outboxRepo.getOutboxRecordByIdempotencyKey(
      env.ctxBravo,
      `chase:${bravoChaseId}:step:1`,
    );
    expect(alphaStep1?.status).toBe('pending');
    expect(bravoStep1?.status).toBe('pending');

    // Simulate race: worker claims row into 'sending' with stale lease right before chase stops in DB
    const staleClaimedAt = new Date(dueAlpha.getTime() - 10 * 60_000).toISOString();
    await outboxRepo.withTenantTransaction(env.ctxAlpha, async (tx) => {
      await tx.query(
        `UPDATE public.email_outbox
            SET status = 'sending',
                claimed_at = $3::timestamptz,
                claim_token = 'stale-race-token'
          WHERE tenant_id = $1 AND id = $2`,
        [env.tenantAlpha, alphaStep1!.id, staleClaimedAt],
      );
      await tx.query(
        `UPDATE public.communication_chases
            SET status = 'stopped',
                stopped_reason = 'accepted',
                stopped_at = $3::timestamptz,
                stopped_by_person_id = 'P-000002',
                next_action_at = NULL
          WHERE tenant_id = $1 AND id = $2`,
        [env.tenantAlpha, alphaChaseId, dueAlpha.toISOString()],
      );
    });

    getPlatformTelemetryRecorder().clearForTesting();
    const { sender, send } = makeSpySender();
    const drainRes = await drainEmailOutboxForTenant(env.ctxAlpha, {
      tenantConfig: env.alphaEnabledCfg,
      emailSender: sender,
      now: dueAlpha,
    });
    expect(send).not.toHaveBeenCalled();
    expect(drainRes.droppedChaseStoppedCount).toBe(1);
    expect(drainRes.sentCount).toBe(0);

    const droppedRow = await outboxRepo.getOutboxRecordById(env.ctxAlpha, alphaStep1!.id);
    expect(droppedRow?.status).toBe('dropped_chase_stopped');
    expect(droppedRow?.lastErrorCode).toBe('CHASE_STOPPED');

    const routeBAudits = await auditRepo.listAuditEntriesForRecord(
      env.ctxAlpha,
      'email_outbox',
      alphaStep1!.id,
    );
    expect(
      routeBAudits.some(
        (a) =>
          a.action === 'email-dropped-chase-stopped' &&
          a.oldValue === 'sending' &&
          a.newValue === 'dropped_chase_stopped',
      ),
    ).toBe(true);

    const telemetry = getPlatformTelemetryRecorder().getRecentEntries({
      tenantId: env.tenantAlpha,
    });
    expect(
      telemetry.some(
        (t) =>
          t.eventName === 'outbox.delivery.dropped_chase_stopped' &&
          t.properties.outboxId === alphaStep1!.id &&
          t.properties.chaseId === alphaChaseId,
      ),
    ).toBe(true);

    // Tampered cross-tenant chase ID and outbox ID checks against Tenant Bravo
    const tamperedStopAction = await runWithTenantSession(
      {
        tenantId: env.tenantAlpha,
        personId: 'P-000002',
        roles: ['fee_earner'],
        mfaVerified: false,
        rawConfig: env.alphaDisabledRaw,
      },
      () => stopCommunicationChaseAction({ chaseId: bravoChaseId }),
    );
    expect(tamperedStopAction).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    const crossCheck = await outboxRepo.checkEmailOutboxChaseActive(env.ctxAlpha, {
      outboxId: bravoStep1!.id,
      chaseIdFromKey: bravoChaseId,
    });
    expect(crossCheck.found).toBe(false);
    const crossDrop = await outboxRepo.markOutboxDroppedChaseStopped(env.ctxAlpha, {
      id: bravoStep1!.id,
      claimToken: 'forged-claim-token',
    });
    expect(crossDrop).toEqual({ updated: false, record: null });
    expect((await chasingRepo.getChaseById(env.ctxBravo, bravoChaseId))?.status).toBe('active');
    expect((await outboxRepo.getOutboxRecordById(env.ctxBravo, bravoStep1!.id))?.status).toBe(
      'pending',
    );

    // Forged tenant claim rejected with TENANCY_FORGERY_DETECTED
    expect(() =>
      createVerifiedTenantContext(
        {
          sub: 'P-000001',
          name: 'Actor P-000001',
          email: 'p1@tenant-alpha.example',
          tenantId: env.tenantBravo,
          roles: ['partner'],
          mfaVerified: true,
        },
        env.alphaDisabledCfg as never,
      ),
    ).toThrow(/TENANCY_FORGERY_DETECTED/);
  }, 60_000);
});
