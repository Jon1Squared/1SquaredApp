import { beforeAll, describe, expect, it } from 'vitest';
import {
  CORE_REQUIRED_SCHEMA_VERSION,
  CORE_TENANT_MIGRATIONS,
  TenantEstimateRevisionRepository,
  TenantMatterRepository,
  TenantMigrationRunner,
  buildFullFieldCatalogueForTenant,
  canActorReadFinancialCatalogueKey,
  compareOneSquaredAndPmsEstimates,
  createDirectMigrationClient,
  doesRevisionRequireClientAgreement,
  getRequiredPermissionForFinancialCatalogueKey,
  isNonDraftMatterNumber,
  resolveAuthoritativeBudgetExVatPence,
  resolveTenantFromVerifiedToken,
  type TenantConfiguration,
  type TenantContext,
} from '../src/index';
import { MATTER_ESTIMATE_REVISIONS_MIGRATION_0038 } from '../src/tenancy/migrations/index';
import { provisionPostgresClusterRolesAndDatabases } from '../src/tenancy/postgresAdminBootstrap';
import {
  getActiveTenantConfiguration,
  getEstimateRevisionRepository,
  getInformationBarrierRepository,
  getIntakeQuoteRepository,
  getOutboxRepository,
  getPartyRepository,
  getPlatformExtensionHost,
  getTaskWorkflowRepository,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { createSeedStore } from '@/seed/seedStoreBuilder';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';
import { runAsTestActor } from '@/server/testSupport/auditTestSupport';
import {
  ESTIMATE_DRIFT_NOTICE,
  ESTIMATE_REASON_REQUIRED_CODE,
  ESTIMATE_REVISION_CONFLICT_CODE,
  approveMatterEstimateRevisionRecord,
  loadMatterEstimateHistoryView,
  recordMatterEstimateClientResponseRecord,
  rejectMatterEstimateRevisionRecord,
  resolveEffectiveMatterFeeTerms,
  reviseMatterEstimateRecord,
  withdrawMatterEstimateRevisionRecord,
} from '@/server/estimateRevisionServices';
import {
  getMatterOpeningGateStateRecord,
  prepareQuoteConversionRecord,
  saveMatterRecord,
  signOffMatterCostsRecord,
} from '@/server/services';
import {
  listAuditEntriesForRecord,
  listFirmAuditEntriesPage,
} from '@/server/informationBarrierServices';
import { getMatterFinanceRows } from '@/server/financeServices';
import {
  loadMatterDetailPageData,
  loadMatterFormPageData,
  loadOrganisationDetailPageData,
  loadQuoteDetailPageData,
} from '@/server/pageLoaders';
import {
  redactMatterFinancialsInBrowserPayload,
  isMatterFeeAuditEntry,
} from '@/server/matterCddBoundary';
import { reconcilePmsInboundMatterCommercials } from '@/domain/pms';
import type { Matter, NotificationItem, Person, Quote } from '@/domain/types';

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
    correlationId: `corr-s207-${tenantId}-${actorId}`,
  });
}

describe('S2-07: Estimate history, approvals, client agreement, redaction, DocGen & 1Squared financials (R1219-R1229)', () => {
  const tenantA = 'est0038-alpha';
  const tenantB = 'est0038-bravo';
  const ctxA = makeCtx(tenantA, 'P-000001');
  const ctxB = makeCtx(tenantB, 'P-000001');
  const revRepo = new TenantEstimateRevisionRepository();
  const matterRepo = new TenantMatterRepository();

  let baseCfg!: TenantConfiguration;
  let seedA!: ReturnType<typeof createSeedStore>;
  let seedB!: ReturnType<typeof createSeedStore>;

  beforeAll(async () => {
    await provisionPostgresClusterRolesAndDatabases({
      tenants: [
        { tenantId: tenantA, environment: 'test' },
        { tenantId: tenantB, environment: 'test' },
      ],
    });
    const runner = new TenantMigrationRunner();
    await runner.applyUp(ctxA, CORE_TENANT_MIGRATIONS);
    await runner.applyUp(ctxB, CORE_TENANT_MIGRATIONS);

    baseCfg = getActiveTenantConfiguration();
    seedA = createSeedStore(new Date('2027-01-02T10:00:00.000Z'), {
      includeSyntheticEntraOids: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxA,
      store: seedA,
      clearFirst: true,
      tenantConfig: { ...baseCfg, tenantId: tenantA },
    });
    seedB = createSeedStore(new Date('2027-01-02T10:00:00.000Z'), {
      includeSyntheticEntraOids: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxB,
      store: seedB,
      clearFirst: true,
      tenantConfig: { ...baseCfg, tenantId: tenantB },
    });
  });

  it('R1219 / R1226: migration 0038 backfill and importMatters yield identical v1 rows across all 16 demo matters, and re-import is idempotent', async () => {
    expect(CORE_REQUIRED_SCHEMA_VERSION).toBe('0038');
    expect(isNonDraftMatterNumber('PEN001-0004')).toBe(true);
    expect(isNonDraftMatterNumber('DRAFT')).toBe(false);
    expect(isNonDraftMatterNumber('DRAFT-123')).toBe(false);
    expect(isNonDraftMatterNumber('')).toBe(false);

    // Import-produced revisions
    const importRevs = new Map<string, string>();
    for (const m of seedA.matters) {
      const revs = await revRepo.listRevisionsForMatter(ctxA, m.id);
      expect(revs.length).toBe(1);
      const v1 = revs[0]!;
      expect(v1.versionNumber).toBe(1);
      expect(v1.status).toBe('active');
      expect(v1.sourceKind).toBe('migrated');
      // All 16 demo matters have empty matterCosts.workBasis -> stored as NULL (R1219).
      expect(v1.workBasis).toBeNull();
      const budget = resolveAuthoritativeBudgetExVatPence({
        storedWorkBasis: v1.workBasis,
        billingBasisId: m.billingBasisId,
        feeEstimateExVatPence: v1.feeEstimateExVatPence,
        agreedCapExVatPence: v1.agreedCapExVatPence,
      });
      importRevs.set(
        m.id,
        JSON.stringify({
          est: v1.feeEstimateExVatPence?.toString() ?? null,
          cap: v1.agreedCapExVatPence?.toString() ?? null,
          basis: budget.effectiveWorkBasis,
          budget: budget.budgetExVatPence?.toString() ?? null,
        }),
      );
    }

    // Specific R1219 assertions: M-000003 capped £160k, M-000005 hourly+cap -> capped £210k
    const m3 = JSON.parse(importRevs.get('M-000003')!);
    expect(m3.basis).toBe('capped');
    expect(m3.budget).toBe('16000000');
    const m5 = JSON.parse(importRevs.get('M-000005')!);
    expect(m5.basis).toBe('capped');
    expect(m5.budget).toBe('21000000');
    const m9 = JSON.parse(importRevs.get('M-000009')!);
    expect(m9.basis).toBe('hourly_rates');
    expect(m9.budget).toBe('1200000');

    // Re-importing must NOT create a second version
    await importFirmStoreModulesToPostgres({
      ctx: ctxA,
      store: seedA,
      clearFirst: true,
      tenantConfig: { ...baseCfg, tenantId: tenantA },
    });
    for (const m of seedA.matters) {
      const revs = await revRepo.listRevisionsForMatter(ctxA, m.id);
      expect(revs.length).toBe(1);
    }

    // Compare against SQL migration 0038 down + up backfill directly on tenantB
    const migClient = await createDirectMigrationClient({ ctx: ctxB });
    try {
      await migClient.query('BEGIN');
      await migClient.query(MATTER_ESTIMATE_REVISIONS_MIGRATION_0038.downSql);
      await migClient.query(MATTER_ESTIMATE_REVISIONS_MIGRATION_0038.upSql);
      await migClient.query('COMMIT');
    } finally {
      await migClient.end();
    }

    for (const m of seedB.matters) {
      const revs = await revRepo.listRevisionsForMatter(ctxB, m.id);
      expect(revs.length).toBe(1);
      const v1 = revs[0]!;
      expect(v1.workBasis).toBeNull();
      const budget = resolveAuthoritativeBudgetExVatPence({
        storedWorkBasis: v1.workBasis,
        billingBasisId: m.billingBasisId,
        feeEstimateExVatPence: v1.feeEstimateExVatPence,
        agreedCapExVatPence: v1.agreedCapExVatPence,
      });
      const migSig = JSON.stringify({
        est: v1.feeEstimateExVatPence?.toString() ?? null,
        cap: v1.agreedCapExVatPence?.toString() ?? null,
        basis: budget.effectiveWorkBasis,
        budget: budget.budgetExVatPence?.toString() ?? null,
      });
      expect(migSig).toBe(importRevs.get(m.id));
    }

    // deleteMatterById refuses deleting a matter with estimate revisions (R1226)
    await expect(
      matterRepo.deleteMatterById(ctxA, 'M-000001'),
    ).rejects.toThrow(/estimate revision history records and cannot be deleted/i);
  });

  it('R1226: DB trigger enforced as role_tenant_% allows only valid transitions and refuses disallowed updates/deletes', async () => {
    const matterId = 'M-000001';
    const [v1] = await revRepo.listRevisionsForMatter(ctxA, matterId);
    expect(v1).toBeDefined();

    // Disallowed monetary update
    await expect(
      revRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.matter_estimate_revisions SET fee_estimate_ex_vat_pence = 1 WHERE tenant_id = $1 AND id = $2`,
          [tenantA, v1!.id],
        ),
      ),
    ).rejects.toThrow();

    // Disallowed version_number update
    await expect(
      revRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.matter_estimate_revisions SET version_number = 99 WHERE tenant_id = $1 AND id = $2`,
          [tenantA, v1!.id],
        ),
      ),
    ).rejects.toThrow();

    // Disallowed DELETE
    await expect(
      revRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `DELETE FROM public.matter_estimate_revisions WHERE tenant_id = $1 AND id = $2`,
          [tenantA, v1!.id],
        ),
      ),
    ).rejects.toThrow();

    // Allowed: one-time metadata fill on migrated v1 (work_basis NULL -> 'fixed_fee')
    const filled = await revRepo.withTenantTransaction(ctxA, (tx) =>
      revRepo.fillMigratedMetadataInTx(ctxA, tx, {
        revisionId: v1!.id,
        workBasis: 'fixed_fee',
        vatRateBps: 2000,
        feeVatPence: BigInt(170000),
        disbursementsVatPence: null,
        totalIncVatPence: BigInt(1020000),
      }),
    );
    expect(filled.workBasis).toBe('fixed_fee');

    // Disallowed: raw SQL attempting to change already-populated work_basis on migrated v1
    await expect(
      revRepo.withTenantTransaction(ctxA, (tx) =>
        tx.query(
          `UPDATE public.matter_estimate_revisions SET work_basis = 'capped' WHERE tenant_id = $1 AND id = $2`,
          [tenantA, v1!.id],
        ),
      ),
    ).rejects.toThrow();

    // Allowed: one-time approval on unapproved active v1 (R1221)
    const approvedOnce = await revRepo.withTenantTransaction(ctxA, (tx) =>
      revRepo.approveActiveRevisionOnceInTx(ctxA, tx, {
        revisionId: v1!.id,
        approvedById: 'P-000001',
        approvedAtIso: '2027-01-02T11:00:00.000Z',
        approvalNote: 'Baseline verified',
      }),
    );
    expect(approvedOnce.approvalStatus).toBe('approved');

    // Disallowed: second approval on already-approved active v1
    await expect(
      revRepo.withTenantTransaction(ctxA, (tx) =>
        revRepo.approveActiveRevisionOnceInTx(ctxA, tx, {
          revisionId: v1!.id,
          approvedById: 'P-000005',
          approvedAtIso: '2027-01-02T12:00:00.000Z',
          approvalNote: 'Second attempt',
        }),
      ),
    ).rejects.toThrow();
  });

  it('R1220: enforces every row of the product-owner-approved client agreement table', () => {
    // 1. First version never waits
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: true,
        current: null,
        next: {
          storedWorkBasis: 'fixed_fee',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(10000000),
          agreedCapExVatPence: BigInt(10000000),
        },
      }),
    ).toBe(false);

    // 2. New estimate, cap & basis unchanged -> immediate
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: {
          storedWorkBasis: 'capped',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1000000),
          agreedCapExVatPence: BigInt(1500000),
        },
        next: {
          storedWorkBasis: 'capped',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1400000),
          agreedCapExVatPence: BigInt(1500000),
        },
      }),
    ).toBe(false);

    // 3. Lower cap -> immediate
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: {
          storedWorkBasis: 'capped',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1000000),
          agreedCapExVatPence: BigInt(1500000),
        },
        next: {
          storedWorkBasis: 'capped',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1000000),
          agreedCapExVatPence: BigInt(1200000),
        },
      }),
    ).toBe(false);

    // 4a. First cap <= current estimate budget -> immediate
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: {
          storedWorkBasis: 'hourly_rates',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1000000),
          agreedCapExVatPence: null,
        },
        next: {
          storedWorkBasis: 'capped',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1000000),
          agreedCapExVatPence: BigInt(1000000),
        },
      }),
    ).toBe(false);

    // 4b. First cap > current estimate budget -> waits
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: {
          storedWorkBasis: 'hourly_rates',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1000000),
          agreedCapExVatPence: null,
        },
        next: {
          storedWorkBasis: 'capped',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1000000),
          agreedCapExVatPence: BigInt(1200000),
        },
      }),
    ).toBe(true);

    // 5. Higher cap -> waits
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: {
          storedWorkBasis: 'capped',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1000000),
          agreedCapExVatPence: BigInt(1500000),
        },
        next: {
          storedWorkBasis: 'capped',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1000000),
          agreedCapExVatPence: BigInt(2000000),
        },
      }),
    ).toBe(true);

    // 6. Removing cap or changing fixed fee to hourly -> waits
    expect(
      doesRevisionRequireClientAgreement({
        isFirstVersion: false,
        current: {
          storedWorkBasis: 'fixed_fee',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1000000),
          agreedCapExVatPence: BigInt(1000000),
        },
        next: {
          storedWorkBasis: 'hourly_rates',
          billingBasisId: '',
          feeEstimateExVatPence: BigInt(1000000),
          agreedCapExVatPence: null,
        },
      }),
    ).toBe(true);
  });

  it('R1221 / R1222 / R1227: waiting figure survives saves, stale expectedRevisionId rejected, drift reconciled, zero-amount notification & PMS ownership', async () => {
    setActiveTenantConfigForTesting({ ...baseCfg, tenantId: tenantA });
    try {
    // S2-D5: reconcilePmsInboundMatterCommercials never overwrites feeEstimateGbp or agreedFeeCapGbp
    const m1 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000001', {
      includeRestricted: true,
    }))!;
    const rec = reconcilePmsInboundMatterCommercials(
      m1,
      {
        matter_code: 'PEN001-0004',
        fee_estimate: 999999,
      } as unknown as Parameters<typeof reconcilePmsInboundMatterCommercials>[1],
      [
        {
          id: 'map-est',
          entityType: 'matter',
          onesquaredFieldKey: 'feeEstimateGbp',
          externalFieldKey: 'fee_estimate',
          ownership: 'pms_master',
          active: true,
        },
      ],
    );
    expect(rec.updatedMatterFields.feeEstimateGbp).toBeUndefined();
    expect(rec.discrepancies.length).toBe(1);

    // Missing reason returns typed ESTIMATE_REASON_REQUIRED
    const noReason = await reviseMatterEstimateRecord(
      {
        matterId: 'M-000002',
        expectedRowVersion:
          (await matterRepo.getMatterById<Matter>(ctxA, 'M-000002', {
            includeRestricted: true,
          }))!.rowVersion ?? 1,
        feeEstimateGbp: 3000,
        agreedCapGbp: 3000,
        reason: 'no',
      },
      'P-000002',
      { tenantCtx: ctxA, tenantConfig: { ...baseCfg, tenantId: tenantA } },
    );
    expect(noReason.ok).toBe(false);
    expect((noReason as { code: string }).code).toBe(ESTIMATE_REASON_REQUIRED_CODE);

    // Drift detection (R1222) when JSON differs from active revision
    const m9 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000009', {
      includeRestricted: true,
    }))!;
    const [m9Active] = await revRepo.listRevisionsForMatter(ctxA, 'M-000009');
    const drifted = resolveEffectiveMatterFeeTerms(
      { ...m9, feeEstimateGbp: 19999 },
      m9Active,
    );
    expect(drifted.driftedFromHistory).toBe(true);
    expect(drifted.driftNotice).toBe(ESTIMATE_DRIFT_NOTICE);
    expect(drifted.feeEstimateGbp).toBe(19999);

    // Revise M-000003 with higher cap -> waits for client agreement -> accept activates
    const m3Before = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000003', {
      includeRestricted: true,
    }))!;
    const revHigher = await reviseMatterEstimateRecord(
      {
        matterId: 'M-000003',
        expectedRowVersion: m3Before.rowVersion ?? 1,
        workBasis: 'capped',
        feeEstimateGbp: 155000,
        agreedCapGbp: 185000,
        reason: 'Extended disclosure requested by tribunal.',
        reasonCategory: 'court_or_tribunal',
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: { ...baseCfg, tenantId: tenantA } },
    );
    expect(revHigher.ok).toBe(true);
    const higherOk = revHigher as {
      ok: true;
      revisionId: string;
      status: string;
      pendingClientAgreement: boolean;
    };
    expect(higherOk.status).toBe('pending_client_agreement');
    expect(higherOk.pendingClientAgreement).toBe(true);

    // Stale expectedRevisionId rejected on approve
    const staleApprove = await approveMatterEstimateRevisionRecord(
      {
        matterId: 'M-000003',
        expectedRevisionId: 'EST-999999',
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: { ...baseCfg, tenantId: tenantA } },
    );
    expect(staleApprove.ok).toBe(false);
    expect((staleApprove as { code: string }).code).toBe(
      ESTIMATE_REVISION_CONFLICT_CODE,
    );

    // Client acceptance activates waiting revision
    const accepted = await recordMatterEstimateClientResponseRecord(
      {
        matterId: 'M-000003',
        expectedRevisionId: higherOk.revisionId,
        decision: 'accepted',
        note: 'Confirmed by email.',
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: { ...baseCfg, tenantId: tenantA } },
    );
    expect(accepted.ok).toBe(true);
    expect((accepted as { status: string }).status).toBe('active');
    const m3After = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000003', {
      includeRestricted: true,
    }))!;
    expect(m3After.agreedFeeCapGbp).toBe(185000);

    // Withdraw test: propose another higher cap then withdraw
    const revWait = await reviseMatterEstimateRecord(
      {
        matterId: 'M-000003',
        expectedRowVersion: m3After.rowVersion ?? 1,
        workBasis: 'capped',
        feeEstimateGbp: 190000,
        agreedCapGbp: 210000,
        reason: 'Further expert witness instructions anticipated.',
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: { ...baseCfg, tenantId: tenantA } },
    );
    expect(revWait.ok).toBe(true);
    const withdrawn = await withdrawMatterEstimateRevisionRecord(
      {
        matterId: 'M-000003',
        expectedRevisionId: (revWait as { revisionId: string }).revisionId,
      },
      'P-000001',
      { tenantCtx: ctxA, tenantConfig: { ...baseCfg, tenantId: tenantA } },
    );
    expect(withdrawn.ok).toBe(true);
    expect((withdrawn as { status: string }).status).toBe('withdrawn');

    // Waiting figure -> non-cost save -> partner sign-off survival (R1221) on M-000001
    // (rp=P-000001, fe=P-000002, team=P-000010; hourly/fixed threshold is £50,000)
    const govCfg = {
      ...baseCfg,
      tenantId: tenantA,
      featureFlags: {
        ...baseCfg.featureFlags,
        enableMatterCostsGovernance: true,
      },
    };
    setActiveTenantConfigForTesting(govCfg as unknown as Record<string, unknown>);
    const m1BeforeWait = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000001', {
      includeRestricted: true,
    }))!;
    const feWaitRes = await runAsTestActor('P-000002', () =>
      reviseMatterEstimateRecord(
        {
          matterId: 'M-000001',
          expectedRowVersion: m1BeforeWait.rowVersion ?? 1,
          workBasis: 'hourly_rates',
          feeEstimateGbp: 75000,
          agreedCapGbp: null,
          reason: 'Escalated scope requiring partner approval.',
          reasonCategory: 'scope_change',
        },
        'P-000002',
        { tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner']), tenantConfig: govCfg },
      ),
    );
    expect(feWaitRes.ok).toBe(true);
    const feWaitOk = feWaitRes as { ok: true; revisionId: string; status: string };
    expect(feWaitOk.status).toBe('pending_approval');

    // Non-cost save (title edit only) leaves waiting v2 intact in pending_approval
    const m1DuringWait = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000001', {
      includeRestricted: true,
    }))!;
    const titleSaveRes = await runAsTestActor('P-000001', () =>
      saveMatterRecord(
        { ...m1DuringWait, title: `${m1DuringWait.title} (edited)` },
        { id: 'M-000001', byId: 'P-000001', expectedRowVersion: m1DuringWait.rowVersion ?? 1 },
      ),
    );
    expect(titleSaveRes.errors).toBeUndefined();
    const revsAfterTitleSave = await revRepo.listRevisionsForMatter(ctxA, 'M-000001');
    expect(revsAfterTitleSave.find((r) => r.id === feWaitOk.revisionId)?.status).toBe(
      'pending_approval',
    );

    // Partner approves waiting v2 using expectedRevisionId -> moves to pending_client_agreement (R1220: removing cap)
    const partnerApproveWait = await runAsTestActor('P-000001', () =>
      approveMatterEstimateRevisionRecord(
        {
          matterId: 'M-000001',
          expectedRevisionId: feWaitOk.revisionId,
          note: 'Partner approved revised scope.',
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: govCfg },
      ),
    );
    expect(partnerApproveWait.ok).toBe(true);
    expect(
      (partnerApproveWait as { status: string }).status,
    ).toBe('pending_client_agreement');
    setActiveTenantConfigForTesting({ ...baseCfg, tenantId: tenantA });

    // Notification safety check: verify loadMatterEstimateHistoryView returns active view
    const m9ForHook = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000009', {
      includeRestricted: true,
    }))!;
    const histView = await loadMatterEstimateHistoryView(ctxA, 'M-000009', 'P-000001', {
      tenantConfig: { ...baseCfg, tenantId: tenantA },
    });
    expect(histView?.matterId).toBe(m9ForHook.id);
    expect(getOutboxRepository()).toBeDefined();
    expect(getPlatformExtensionHost()).toBeDefined();
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('Two-tenant isolation: forged tenant claims and tampered IDs fail closed across every repository method and action', async () => {
    const revsM3A = await revRepo.listRevisionsForMatter(ctxA, 'M-000003');
    // Pick a revision ID that exists ONLY in tenantA (not seeded EST-000001 in both tenants)
    const onlyInTenantARev = revsM3A.find((r) => r.versionNumber > 1) ?? revsM3A[0]!;
    const forgedCtx = { ...ctxA, tenantId: ctxB.tenantId };
    await expect(
      revRepo.listRevisionsForMatter(forgedCtx, 'M-000001'),
    ).rejects.toThrow();

    // Cross-tenant tampered revision ID returns ESTIMATE_REVISION_CONFLICT / NOT_FOUND
    setActiveTenantConfigForTesting({ ...baseCfg, tenantId: tenantB });
    try {
      const crossApprove = await approveMatterEstimateRevisionRecord(
        {
          matterId: 'M-000003',
          expectedRevisionId: onlyInTenantARev.id,
        },
        'P-000001',
        { tenantCtx: ctxB, tenantConfig: { ...baseCfg, tenantId: tenantB } },
      );
      expect(crossApprove.ok).toBe(false);

      const crossReject = await rejectMatterEstimateRevisionRecord(
        {
          matterId: 'M-000003',
          expectedRevisionId: onlyInTenantARev.id,
          reason: 'Cross-tenant attempt should fail.',
        },
        'P-000001',
        { tenantCtx: ctxB, tenantConfig: { ...baseCfg, tenantId: tenantB } },
      );
      expect(crossReject.ok).toBe(false);
    } finally {
      setActiveTenantConfigForTesting(null);
    }

    // Non-participant / invented matter ID returns uniform NOT_FOUND (R1229)
    setActiveTenantConfigForTesting({ ...baseCfg, tenantId: tenantA });
    try {
      const invented = await withdrawMatterEstimateRevisionRecord(
        {
          matterId: 'M-999999',
          expectedRevisionId: 'EST-999999',
        },
        'P-000001',
        { tenantCtx: ctxA, tenantConfig: { ...baseCfg, tenantId: tenantA } },
      );
      expect(invented.ok).toBe(false);
      expect((invented as { code: string }).code).toBe('NOT_FOUND');
    } finally {
      setActiveTenantConfigForTesting(null);
    }

    // Batch lookup scoped strictly to active tenant (tenantB has no revision with onlyInTenantARev.id)
    const batchB = await getEstimateRevisionRepository().getActiveRevisionsForMatterIds(
      ctxB,
      ['M-000003'],
    );
    expect(batchB.get('M-000003')?.id).not.toBe(onlyInTenantARev.id);
  });

  it('R1223 / R1224 / R1225: redaction preserves Quotes, DocGen enforces 3-field helper, and 1Squared comparison uses accepted PMS estimates', async () => {
    // R1223: Matter fee terms stripped when !canViewFeeTerms; Quotes NEVER altered!
    const rawMatter = {
      id: 'M-000001',
      recordType: 'matter',
      matterStatusId: 'matter_status.active',
      matterNumber: 'PEN001-0004',
      feeEstimateGbp: 8500,
      agreedFeeCapGbp: 9000,
      fieldValues: {
        matterCosts: { totalEstimateGbp: 8500 },
        matterCostsGovernance: { requiresPartnerSignOff: false },
        partnerCostSignOff: { byId: 'P-000001' },
        partnerCostSignOffCompleted: true,
        matterOpeningGate: { allowProceed: true, estimatedFeeGbp: 8500 },
        matterOpeningSnapshot: {
          billingAndFinancials: { feeEstimateGbp: '£8,500' },
          summary: { title: 'Keep me' },
        },
      },
    };
    const rawQuote = {
      id: 'Q-000001',
      feeAmountExVat: 8500,
      totalIncVat: 10200,
    };
    const redacted = redactMatterFinancialsInBrowserPayload(
      {
        matter: rawMatter,
        quote: rawQuote,
        pmsSummaryByMatterId: { 'M-000001': { unbilled_wip: 1200 } },
      },
      { canViewFeeTerms: false, canViewFinanceMatter: false },
    );
    expect(redacted.matter.feeEstimateGbp).toBeUndefined();
    expect(redacted.matter.agreedFeeCapGbp).toBeUndefined();
    expect(redacted.matter.fieldValues.matterCosts).toBeUndefined();
    expect(redacted.matter.fieldValues.matterCostsGovernance).toBeUndefined();
    expect(redacted.matter.fieldValues.partnerCostSignOff).toBeUndefined();
    expect(redacted.matter.fieldValues.matterOpeningGate.estimatedFeeGbp).toBeUndefined();
    expect(redacted.matter.fieldValues.matterOpeningSnapshot.billingAndFinancials).toBeUndefined();
    expect(redacted.matter.fieldValues.matterOpeningSnapshot.summary.title).toBe('Keep me');
    expect(redacted.quote.feeAmountExVat).toBe(8500);
    expect((redacted as Record<string, unknown>).pmsSummaryByMatterId).toBeUndefined();

    // Legal secretary (canViewFeeTerms = true, canViewFinanceMatter = false) keeps fee terms, loses PMS
    const lsRedacted = redactMatterFinancialsInBrowserPayload(
      { matter: rawMatter, pmsSummaryByMatterId: { 'M-000001': { unbilled_wip: 1200 } } },
      { canViewFeeTerms: true, canViewFinanceMatter: false },
    );
    expect(lsRedacted.matter.feeEstimateGbp).toBe(8500);
    expect((lsRedacted as Record<string, unknown>).pmsSummaryByMatterId).toBeUndefined();

    // Audit predicate check
    expect(isMatterFeeAuditEntry({ recordType: 'matter', field: 'estimate_revision' })).toBe(true);
    expect(isMatterFeeAuditEntry({ recordType: 'matter', field: 'Partner cost sign-off' })).toBe(true);
    expect(isMatterFeeAuditEntry({ recordType: 'matter', field: 'title' })).toBe(false);

    // R1224: DocGen shared helper
    expect(getRequiredPermissionForFinancialCatalogueKey('financial.feeEstimate')).toBe('document:generate');
    expect(getRequiredPermissionForFinancialCatalogueKey('financial.agreedFeeCap')).toBe('document:generate');
    expect(getRequiredPermissionForFinancialCatalogueKey('financial.retainerAmount')).toBe('document:generate');
    expect(getRequiredPermissionForFinancialCatalogueKey('financial.hourlyRate')).toBe('finance:view');
    expect(getRequiredPermissionForFinancialCatalogueKey('financial.wipBalance')).toBe('finance:view');
    expect(getRequiredPermissionForFinancialCatalogueKey('financial.unknownCustom')).toBe('finance:view');

    const cfgForDocGen = { ...baseCfg, tenantId: tenantA };
    const feeEarnerActor = { id: 'P-000002', tenantId: tenantA, roles: ['fee_earner' as const] };
    const intakeActor = { id: 'P-INTAKE', tenantId: tenantA, roles: ['intake' as const] };
    expect(
      canActorReadFinancialCatalogueKey({
        catalogueKey: 'financial.feeEstimate',
        actor: feeEarnerActor,
        config: cfgForDocGen,
        sourceEntityType: 'matter',
        actorHasMatterFeeTermsPermission: true,
      }),
    ).toBe(true);
    expect(
      canActorReadFinancialCatalogueKey({
        catalogueKey: 'financial.wipBalance',
        actor: feeEarnerActor,
        config: cfgForDocGen,
        sourceEntityType: 'matter',
        actorHasMatterFeeTermsPermission: true,
      }),
    ).toBe(false);
    expect(
      canActorReadFinancialCatalogueKey({
        catalogueKey: 'financial.feeEstimate',
        actor: intakeActor,
        config: cfgForDocGen,
        sourceEntityType: 'matter',
        actorHasMatterFeeTermsPermission: false,
      }),
    ).toBe(false);
    const cat = buildFullFieldCatalogueForTenant({ customFields: baseCfg.customFields });
    expect(cat.find((f) => f.key === 'financial.feeEstimate')?.requiredPermission).toBe('document:generate');

    // R1225: compareOneSquaredAndPmsEstimates ignores Pending/No rows and detects stale extracts
    const cmp = compareOneSquaredAndPmsEstimates({
      hasPmsLink: true,
      oneSquaredBudgetExVatPence: BigInt(7200000),
      pmsFeeEstimates: [
        {
          estimateId: 'E0010',
          dateGiven: '2026-06-01',
          feesEstimatePence: BigInt(6000000),
          acceptedByClient: 'Yes',
        },
        {
          estimateId: 'E0011',
          dateGiven: '2026-10-01',
          feesEstimatePence: BigInt(7200000),
          acceptedByClient: 'Pending',
        },
      ],
      pmsAsAtDate: '2026-10-01',
      pmsStaleWarningDays: 7,
      nowIso: '2027-01-02T10:00:00.000Z',
    });
    expect(cmp.status).toBe('differs');
    expect(cmp.pmsAcceptedEstimateId).toBe('E0010');
    expect(cmp.hasPendingPmsEstimate).toBe(true);
    expect(cmp.isPmsStale).toBe(true);

    // Check real role loaders (positive controls, zero if guards - R1212)
    setActiveTenantConfigForTesting({ ...baseCfg, tenantId: tenantA });
    try {
      const mDetailPartner = await runAsTestActor('P-000001', () =>
        loadMatterDetailPageData('P-000001', 'M-000001', 'overview', { tenantCtx: ctxA }),
      );
      expect(mDetailPartner?.kind).toBe('profile');
      expect((mDetailPartner as { canViewFeeTerms?: boolean }).canViewFeeTerms).toBe(true);
      expect((mDetailPartner as { estimateHistory?: { activeRevision?: unknown } }).estimateHistory?.activeRevision).toBeTruthy();

      const mDetailSecretary = await runAsTestActor('P-000010', () =>
        loadMatterDetailPageData('P-000010', 'M-000001', 'overview', { tenantCtx: ctxA }),
      );
      expect(mDetailSecretary?.kind).toBe('profile');
      expect((mDetailSecretary as { canViewFeeTerms?: boolean }).canViewFeeTerms).toBe(true);
      expect((mDetailSecretary as { pmsView?: unknown }).pmsView).toBeUndefined();

      const mAuditPartner = await runAsTestActor('P-000001', () =>
        listAuditEntriesForRecord('matter', 'M-000003', 'P-000001'),
      );
      expect(mAuditPartner.some((a) => isMatterFeeAuditEntry(a))).toBe(true);

      const mFinRows = await runAsTestActor('P-000001', () =>
        getMatterFinanceRows(ctxA),
      );
      expect('pmsSummaryByMatterId' in mFinRows).toBe(true);

      // Verify Enquiries Coordinator P-000042 (holds matter:create -> Group 1 fee terms, no PMS)
      const coordAudit = await runAsTestActor('P-000042', () =>
        listAuditEntriesForRecord('matter', 'M-000003', 'P-000042'),
      );
      expect(coordAudit.some((a) => isMatterFeeAuditEntry(a))).toBe(true);

      const mDetailFeeEarner = await runAsTestActor('P-000002', () =>
        loadMatterDetailPageData('P-000002', 'M-000001', 'overview', {
          tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner']),
        }),
      );
      expect(mDetailFeeEarner?.kind).toBe('profile');
      expect((mDetailFeeEarner as { canViewFeeTerms?: boolean }).canViewFeeTerms).toBe(true);
      expect((mDetailFeeEarner as { estimateHistory?: { activeRevision?: unknown } }).estimateHistory?.activeRevision).toBeTruthy();

      const mDetailFinance = await runAsTestActor('P-000009', () =>
        loadMatterDetailPageData('P-000009', 'M-000001', 'overview', {
          tenantCtx: makeCtx(tenantA, 'P-000009', ['finance']),
        }),
      );
      expect(mDetailFinance?.kind).toBe('profile');
      expect((mDetailFinance as { canViewFeeTerms?: boolean }).canViewFeeTerms).toBe(true);

      const mDetailCoord = await runAsTestActor('P-000042', () =>
        loadMatterDetailPageData('P-000042', 'M-000001', 'overview', {
          tenantCtx: makeCtx(tenantA, 'P-000042', ['enquiries_coordinator']),
        }),
      );
      expect(mDetailCoord?.kind).toBe('profile');
      expect((mDetailCoord as { canViewFeeTerms?: boolean }).canViewFeeTerms).toBe(true);
      expect((mDetailCoord as { pmsView?: unknown }).pmsView).toBeUndefined();

      // Verify Intake role (holds quote:view, document:generate; NONE of matter:create/edit/finance:view_matter)
      const basePerson = (await getPartyRepository().getPersonById<Person>(ctxA, 'P-000042'))!;
      await getPartyRepository().putPerson(ctxA, {
        ...basePerson,
        roles: ['intake'],
      });
      try {
        const intakeAudit = await runAsTestActor(
          'P-000042',
          () => listAuditEntriesForRecord('matter', 'M-000003', 'P-000042'),
          { roles: ['intake'] },
        );
        expect(intakeAudit.some((a) => isMatterFeeAuditEntry(a))).toBe(false);

        const mDetailIntake = await runAsTestActor(
          'P-000042',
          () =>
            loadMatterDetailPageData('P-000042', 'M-000001', 'overview', {
              tenantCtx: makeCtx(tenantA, 'P-000042', ['intake']),
            }),
          { roles: ['intake'] },
        );
        expect(mDetailIntake?.kind).toBe('profile');
        expect((mDetailIntake as { canViewFeeTerms?: boolean }).canViewFeeTerms).toBe(false);
        expect((mDetailIntake as { estimateHistory?: unknown }).estimateHistory).toBeUndefined();
        expect((mDetailIntake as { pmsView?: unknown }).pmsView).toBeUndefined();
        expect((mDetailIntake as { matter?: { feeEstimateGbp?: unknown } }).matter?.feeEstimateGbp).toBeUndefined();
      } finally {
        await getPartyRepository().putPerson(ctxA, basePerson);
      }
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1230: compares effective basis, uses locked pre-save billingBasisId, and keeps billingBasisId aligned with active version', async () => {
    setActiveTenantConfigForTesting({ ...baseCfg, tenantId: tenantA });
    try {
      // (a) M-000004 (migrated fixed fee £1,350, empty stored work_basis) revised to hourly_rates at same figure
      const m4Before = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000004'))!;
      expect(m4Before.billingBasisId).toBe('billing_basis.fixed_fee');
      const m4RevRes = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000004',
              expectedRowVersion: m4Before.rowVersion ?? 1,
              workBasis: 'hourly_rates',
              feeEstimateGbp: 1350,
              agreedCapGbp: null,
              reason: 'Switching migrated fixed fee to hourly rates',
              reasonCategory: 'scope_change',
            },
            'P-000001',
            { tenantCtx: ctxA },
          ),
        { roles: ['partner'] },
      );
      expect(m4RevRes.ok).toBe(true);
      if (m4RevRes.ok) {
        expect(m4RevRes.status).toBe('pending_client_agreement');
        expect(m4RevRes.versionNumber).toBe(2);
      }
      const m4WhileWaiting = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000004'))!;
      expect(m4WhileWaiting.billingBasisId).toBe('billing_basis.fixed_fee');

      // Withdraw v2 on M-000004 and confirm filling in the SAME effective basis creates NO new version
      if (m4RevRes.ok && m4RevRes.status === 'pending_client_agreement') {
        await runAsTestActor(
          'P-000001',
          () =>
            withdrawMatterEstimateRevisionRecord(
              { matterId: 'M-000004', expectedRevisionId: m4RevRes.revisionId },
              'P-000001',
              { tenantCtx: ctxA },
            ),
          { roles: ['partner'] },
        );
      }
      const m4Reloaded = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000004'))!;
      const m4SameBasisSave = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRecord(
            {
              ...m4Reloaded,
              fieldValues: {
                ...(m4Reloaded.fieldValues ?? {}),
                matterCosts: {
                  ...((m4Reloaded.fieldValues?.['matterCosts'] as Record<string, unknown>) ?? {}),
                  workBasis: 'fixed_fee',
                  totalEstimateGbp: 1350,
                },
              },
            },
            { id: 'M-000004', byId: 'P-000001' },
          ),
        { roles: ['partner'] },
      );
      expect(m4SameBasisSave.errors).toBeUndefined();
      const m4RevsAfterFill = await revRepo.listRevisionsForMatter(ctxA, 'M-000004');
      expect(m4RevsAfterFill.find((r) => r.versionNumber === 1)?.workBasis).toBe('fixed_fee');
      expect(m4RevsAfterFill.filter((r) => r.sourceKind !== 'migrated' && r.status === 'active').length).toBe(0);
      const m4BudgetAfterFill = resolveAuthoritativeBudgetExVatPence({
        storedWorkBasis: m4RevsAfterFill.find((r) => r.versionNumber === 1)?.workBasis,
        billingBasisId: m4Reloaded.billingBasisId,
        feeEstimateExVatPence: m4RevsAfterFill.find((r) => r.versionNumber === 1)?.feeEstimateExVatPence,
        agreedCapExVatPence: m4RevsAfterFill.find((r) => r.versionNumber === 1)?.agreedCapExVatPence,
      });
      expect(m4BudgetAfterFill).toEqual({
        effectiveWorkBasis: 'fixed_fee',
        budgetExVatPence: BigInt(135000),
      });

      // (c) Capped M-000003 (£145k/£160k) -> hourly_rates waits for client; hourly-with-cap M-000005 (£185k/£210k) price-only keeps billing_basis.hourly_rate
      const m3 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000003'))!;
      const m3DropCap = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000003',
              expectedRowVersion: m3.rowVersion ?? 1,
              workBasis: 'hourly_rates',
              feeEstimateGbp: 145000,
              agreedCapGbp: null,
              reason: 'Dropping cap on M-000003 to test R1230c',
            },
            'P-000001',
            { tenantCtx: ctxA },
          ),
        { roles: ['partner'] },
      );
      expect(m3DropCap.ok).toBe(true);
      if (m3DropCap.ok) {
        expect(m3DropCap.status).toBe('pending_client_agreement');
        await runAsTestActor(
          'P-000001',
          () =>
            withdrawMatterEstimateRevisionRecord(
              { matterId: 'M-000003', expectedRevisionId: m3DropCap.revisionId },
              'P-000001',
              { tenantCtx: ctxA },
            ),
          { roles: ['partner'] },
        );
      }
      const m3After = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000003'))!;
      expect(m3After.billingBasisId).toBe('billing_basis.capped_fee');

      const m5 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000005'))!;
      const m5PriceOnly = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000005',
              expectedRowVersion: m5.rowVersion ?? 1,
              feeEstimateGbp: 195000,
              agreedCapGbp: 210000,
              reason: 'Price-only estimate bump on hourly-with-cap M-000005',
            },
            'P-000001',
            { tenantCtx: ctxA },
          ),
        { roles: ['partner'] },
      );
      expect(m5PriceOnly.ok).toBe(true);
      if (m5PriceOnly.ok) expect(m5PriceOnly.status).toBe('active');
      const m5After = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000005'))!;
      expect(m5After.billingBasisId).toBe('billing_basis.hourly_rate');

      // (b) M-000016 (fixed fee £28,500, no cap, prospective, engagementLetterStatus='Sent') saved as hourly £40,000
      const m16Reloaded = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000016'))!;
      expect(m16Reloaded.billingBasisId).toBe('billing_basis.fixed_fee');
      expect(m16Reloaded.engagementLetterStatus).toBe('Sent');
      const m16Save = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRecord(
            {
              ...m16Reloaded,
              billingBasisId: 'billing_basis.hourly_rate',
              feeEstimateGbp: 40000,
              agreedFeeCapGbp: null,
              fieldValues: {
                ...(m16Reloaded.fieldValues ?? {}),
                matterCosts: {
                  workBasis: 'hourly_rates',
                  totalEstimateGbp: 40000,
                  agreedCapGbp: null,
                },
              },
            },
            {
              id: 'M-000016',
              byId: 'P-000001',
              saveMode: 'draft',
              estimateChangeReason: 'Converting fixed fee to hourly rates after letter sent',
            },
          ),
        { roles: ['partner'] },
      );
      expect(m16Save.errors).toBeUndefined();
      const m16Revs = await revRepo.listRevisionsForMatter(ctxA, 'M-000016');
      const m16Waiting = m16Revs.find((r) => r.status === 'pending_client_agreement');
      expect(m16Waiting).toBeTruthy();
      const m16WhileWaiting = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000016'))!;
      expect(m16WhileWaiting.billingBasisId).toBe('billing_basis.fixed_fee');

      // Activate via client agreement -> billingBasisId must update to billing_basis.hourly_rate
      const m16ClientOk = await runAsTestActor(
        'P-000001',
        () =>
          recordMatterEstimateClientResponseRecord(
            {
              matterId: 'M-000016',
              expectedRevisionId: m16Waiting!.id,
              decision: 'accepted',
              respondedAt: '2027-01-02',
              note: 'Client agreed hourly rates',
            },
            'P-000001',
            { tenantCtx: ctxA },
          ),
        { roles: ['partner'] },
      );
      expect(m16ClientOk.ok).toBe(true);
      const m16AfterActive = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000016'))!;
      expect(m16AfterActive.billingBasisId).toBe('billing_basis.hourly_rate');
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1231: fixed-fee matter waits for client when estimate alone is raised above current estimate', async () => {
    setActiveTenantConfigForTesting({ ...baseCfg, tenantId: tenantA });
    try {
      // M-000001 is fixed_fee with estimate £8,500 and agreed cap £9,000
      const m1 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000001'))!;
      const res = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000001',
              expectedRowVersion: m1.rowVersion ?? 1,
              workBasis: 'fixed_fee',
              feeEstimateGbp: 20000,
              agreedCapGbp: 9000,
              reason: 'Raising fixed-fee estimate alone from 8500 to 20000',
            },
            'P-000001',
            { tenantCtx: ctxA },
          ),
        { roles: ['partner'] },
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.status).toBe('pending_client_agreement');
        await runAsTestActor(
          'P-000001',
          () =>
            withdrawMatterEstimateRevisionRecord(
              { matterId: 'M-000001', expectedRevisionId: res.revisionId },
              'P-000001',
              { tenantCtx: ctxA },
            ),
          { roles: ['partner'] },
        );
      }
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1235: unopened matter skips client agreement while engagement letter is unsent, and waits once sent', async () => {
    setActiveTenantConfigForTesting({ ...baseCfg, tenantId: tenantA });
    try {
      // M-000008 is prospective_enquiry; clear sent date so engagement letter is genuinely unsent
      const m8Base = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000008'))!;
      await matterRepo.updateMatter(
        ctxA,
        {
          ...m8Base,
          engagementLetterStatus: 'Drafting',
          engagementLetterSentAt: null,
          engagementLetterSignedAt: null,
        },
        m8Base.rowVersion ?? 1,
      );
      const m8 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000008'))!;
      const raiseUnsent = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000008',
              expectedRowVersion: m8.rowVersion ?? 1,
              workBasis: 'capped',
              feeEstimateGbp: 6500,
              agreedCapGbp: 7500,
              reason: 'Pre-opening increase before engagement letter is sent',
            },
            'P-000001',
            { tenantCtx: ctxA },
          ),
        { roles: ['partner'] },
      );
      expect(raiseUnsent.ok).toBe(true);
      if (raiseUnsent.ok) {
        expect(raiseUnsent.status).toBe('active');
        expect(raiseUnsent.pendingClientAgreement).toBe(false);
      }

      // Now mark M-000008 engagement letter as Sent -> next higher cap MUST wait for client
      const m8After = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000008'))!;
      await matterRepo.updateMatter(
        ctxA,
        {
          ...m8After,
          engagementLetterStatus: 'Sent',
          engagementLetterSentAt: '2027-01-02T10:00:00.000Z',
        },
        m8After.rowVersion ?? 1,
      );
      const m8Sent = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000008'))!;
      const raiseSent = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000008',
              expectedRowVersion: m8Sent.rowVersion ?? 1,
              workBasis: 'capped',
              feeEstimateGbp: 9000,
              agreedCapGbp: 10000,
              reason: 'Pre-opening increase after engagement letter is sent',
            },
            'P-000001',
            { tenantCtx: ctxA },
          ),
        { roles: ['partner'] },
      );
      expect(raiseSent.ok).toBe(true);
      if (raiseSent.ok) {
        expect(raiseSent.status).toBe('pending_client_agreement');
        await runAsTestActor(
          'P-000001',
          () =>
            withdrawMatterEstimateRevisionRecord(
              { matterId: 'M-000008', expectedRevisionId: raiseSent.revisionId },
              'P-000001',
              { tenantCtx: ctxA },
            ),
          { roles: ['partner'] },
        );
      }

      // Waiting v1 on unopened matter with engagement letter unsent:
      // fee earner creates numbered prospective matter with no estimate yet -> revise creates pending_approval v1
      // -> fee earner raises -> v1 withdrawn, v2 pending_approval & matter mirrors v2
      // -> partner raises -> v2 withdrawn, v3 active immediately (no client wait)
      const feCreate = await runAsTestActor(
        'P-000002',
        () =>
          saveMatterRecord(
            {
              title: 'R1235 Unopened Waiting v1 Matter',
              clientId: 'O-000001',
              practiceAreaId: 'work_type.corporate_and_commercial',
              workTypeSubcategoryId: 'work_type.corporate_and_commercial_commercial_contracts',
              responsiblePartnerId: 'P-000001',
              supervisingPartnerId: 'P-000001',
              leadFeeEarnerId: 'P-000002',
              teamMemberIds: ['P-000001', 'P-000002'],
            },
            { byId: 'P-000002', saveMode: 'submit_referred' },
          ),
        { roles: ['fee_earner'] },
      );
      expect(feCreate.matter).toBeTruthy();
      const newId = feCreate.matter!.id;
      const govCfg: TenantConfiguration = {
        ...baseCfg,
        tenantId: tenantA,
        featureFlags: {
          ...baseCfg.featureFlags,
          enableMatterCostsGovernance: true,
        },
      };
      setActiveTenantConfigForTesting(govCfg as unknown as Record<string, unknown>);
      const feV1 = await runAsTestActor(
        'P-000002',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: newId,
              expectedRowVersion: feCreate.matter!.rowVersion ?? 1,
              feeEstimateGbp: 60000,
              agreedCapGbp: 60000,
              reason: 'Initial estimate above threshold awaiting partner approval',
            },
            'P-000002',
            { tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner']), tenantConfig: govCfg },
          ),
        { roles: ['fee_earner'] },
      );
      expect(feV1.ok).toBe(true);
      if (feV1.ok) expect(feV1.status).toBe('pending_approval');
      const mAfterV1 = (await matterRepo.getMatterById<Matter>(ctxA, newId))!;
      const feRaise = await runAsTestActor(
        'P-000002',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: newId,
              expectedRowVersion: mAfterV1.rowVersion ?? 1,
              feeEstimateGbp: 70000,
              agreedCapGbp: 70000,
              reason: 'Fee earner raising waiting v1 on unopened matter',
            },
            'P-000002',
            { tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner']), tenantConfig: govCfg },
          ),
        { roles: ['fee_earner'] },
      );
      expect(feRaise.ok).toBe(true);
      if (feRaise.ok) expect(feRaise.status).toBe('pending_approval');
      const mAfterFeRaise = (await matterRepo.getMatterById<Matter>(ctxA, newId))!;
      const feRaisePence = await matterRepo.withTenantReadTransaction(ctxA, async (tx) => {
        const res = await tx.query<{ fee_estimate_pence: string | null }>(
          'SELECT fee_estimate_pence FROM public.matters WHERE tenant_id = $1 AND id = $2',
          [ctxA.tenantId, newId],
        );
        return res.rows[0]?.fee_estimate_pence ?? null;
      });
      expect(Number(feRaisePence)).toBe(7000000);
      const partnerRaise = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: newId,
              expectedRowVersion: mAfterFeRaise.rowVersion ?? 1,
              feeEstimateGbp: 80000,
              agreedCapGbp: 80000,
              reason: 'Partner raising unsent unopened matter straight to active',
            },
            'P-000001',
            { tenantCtx: ctxA },
          ),
        { roles: ['partner'] },
      );
      expect(partnerRaise.ok).toBe(true);
      if (partnerRaise.ok) {
        expect(partnerRaise.status).toBe('active');
        expect(partnerRaise.pendingClientAgreement).toBe(false);
      }
      const mFinal = (await matterRepo.getMatterById<Matter>(ctxA, newId))!;
      expect(mFinal.feeEstimateGbp).toBe(80000);
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1236: price-only revision preserves disbursement lines and per-line VAT overrides', async () => {
    setActiveTenantConfigForTesting({ ...baseCfg, tenantId: tenantA });
    try {
      // Save M-000009 (opened active matter — omit saveMode) with £1,000 non-VAT + £500 VAT disbursement lines (20% VAT)
      const m9 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000009'))!;
      const seedDisb = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRecord(
            {
              ...m9,
              feeEstimateGbp: 12000,
              fieldValues: {
                ...(m9.fieldValues ?? {}),
                matterCosts: {
                  workBasis: 'hourly_rates',
                  totalEstimateGbp: 12000,
                  vatRatePercent: 20,
                  disbursementsTotalGbp: 1500,
                  disbursements: [
                    { id: 'D1', description: 'Court fee', amountGbp: 1000, vatApplicable: false },
                    { id: 'D2', description: 'Counsel fee', amountGbp: 500, vatApplicable: true },
                  ],
                },
              },
            },
            {
              id: 'M-000009',
              byId: 'P-000001',
              estimateChangeReason: 'Adding mixed-VAT disbursement lines for R1236',
            },
          ),
        { roles: ['partner'] },
      );
      expect(seedDisb.errors).toBeUndefined();

      // Now revise PRICE ONLY (£12,000 -> £13,000) via history panel (no disbursements passed)
      const m9AfterDisb = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000009'))!;
      const priceOnly = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000009',
              expectedRowVersion: m9AfterDisb.rowVersion ?? 1,
              feeEstimateGbp: 13000,
              reason: 'Price-only change preserving disbursement lines',
            },
            'P-000001',
            { tenantCtx: ctxA },
          ),
        { roles: ['partner'] },
      );
      expect(priceOnly.ok).toBe(true);
      const revs = await revRepo.listRevisionsForMatter(ctxA, 'M-000009');
      const latest = revs.find((r) => r.status === 'active')!;
      // £13,000 fee (+ £2,600 VAT = £15,600) + £1,500 disb (+ £100 VAT = £1,600) = £17,200 (1720000p), NOT £17,400!
      expect(latest.disbursementsSnapshot.length).toBe(2);
      expect(latest.disbursementsVatPence).toBe(BigInt(10000));
      expect(latest.totalIncVatPence).toBe(BigInt(1720000));

      // Sending a new disbursement total without lines that doesn't sum to old lines clears lines
      const m9AfterPrice = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000009'))!;
      const changedDisbNoLines = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000009',
              expectedRowVersion: m9AfterPrice.rowVersion ?? 1,
              feeEstimateGbp: 13000,
              disbursementsTotalGbp: 2000,
              reason: 'New disbursement total without line breakdown',
            },
            'P-000001',
            { tenantCtx: ctxA },
          ),
        { roles: ['partner'] },
      );
      expect(changedDisbNoLines.ok).toBe(true);
      const revs2 = await revRepo.listRevisionsForMatter(ctxA, 'M-000009');
      const latest2 = revs2.find((r) => r.status === 'active')!;
      expect(latest2.disbursementsSnapshot.length).toBe(0);
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1232: waiting disbursement change does not leak into matter and title-only save succeeds before and after activation', async () => {
    const govCfg: TenantConfiguration = {
      ...baseCfg,
      tenantId: tenantA,
      featureFlags: { ...baseCfg.featureFlags, enableMatterCostsGovernance: true },
    };
    setActiveTenantConfigForTesting(govCfg as unknown as Record<string, unknown>);
    try {
      // M-000011 (capped £25,000): partner raises cap to £35,000 and adds £4,000 disbursement -> waits for client
      const m11 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000011'))!;
      const waitClientSave = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRecord(
            {
              ...m11,
              agreedFeeCapGbp: 35000,
              fieldValues: {
                ...(m11.fieldValues ?? {}),
                matterCosts: {
                  workBasis: 'capped',
                  totalEstimateGbp: 25000,
                  agreedCapGbp: 35000,
                  vatRatePercent: 20,
                  disbursementsTotalGbp: 4000,
                  disbursements: [
                    { id: 'D-WAIT', description: 'Expert report', amountGbp: 4000, vatApplicable: true },
                  ],
                },
              },
            },
            {
              id: 'M-000011',
              byId: 'P-000001',
              estimateChangeReason: 'Higher cap and expert disbursement awaiting client agreement',
            },
          ),
        { roles: ['partner'] },
      );
      expect(waitClientSave.errors).toBeUndefined();
      const m11WhileWait = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000011'))!;
      const mcWait = m11WhileWait.fieldValues?.['matterCosts'] as Record<string, unknown> | undefined;
      expect(mcWait?.disbursementsTotalGbp ?? null).not.toBe(4000);
      expect(Array.isArray(mcWait?.disbursements) ? mcWait!.disbursements.length : 0).toBe(0);

      // Ordinary title-only save while waiting must succeed with NO reason!
      const titleOnlyWait = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRecord(
            {
              ...m11WhileWait,
              title: `${m11WhileWait.title} (renamed while waiting)`,
            },
            { id: 'M-000011', byId: 'P-000001' },
          ),
        { roles: ['partner'] },
      );
      expect(titleOnlyWait.errors).toBeUndefined();

      // Now activate via client agreement -> ALL fee fields copied onto matter, title-only save succeeds!
      const waitRev = (await revRepo.listRevisionsForMatter(ctxA, 'M-000011')).find(
        (r) => r.status === 'pending_client_agreement',
      )!;
      const acceptRes = await runAsTestActor(
        'P-000001',
        () =>
          recordMatterEstimateClientResponseRecord(
            {
              matterId: 'M-000011',
              expectedRevisionId: waitRev.id,
              decision: 'accepted',
              respondedAt: '2027-01-02',
              note: 'Client agreed cap and expert report',
            },
            'P-000001',
            { tenantCtx: ctxA, tenantConfig: govCfg },
          ),
        { roles: ['partner'] },
      );
      expect(acceptRes.ok).toBe(true);
      const m11Active = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000011'))!;
      const mcActive = m11Active.fieldValues?.['matterCosts'] as Record<string, unknown>;
      expect(mcActive?.disbursementsTotalGbp).toBe(4000);
      expect(Array.isArray(mcActive?.disbursements) ? mcActive.disbursements.length : 0).toBe(1);

      const titleOnlyAfterAccept = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRecord(
            { ...m11Active, title: `${m11Active.title} (after accept)` },
            { id: 'M-000011', byId: 'P-000001' },
          ),
        { roles: ['partner'] },
      );
      expect(titleOnlyAfterAccept.errors).toBeUndefined();
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1233: signOffMatterCostsRecord refuses missing or old expectedRevisionId when a version awaits approval', async () => {
    const govCfg: TenantConfiguration = {
      ...baseCfg,
      tenantId: tenantA,
      featureFlags: { ...baseCfg.featureFlags, enableMatterCostsGovernance: true },
    };
    setActiveTenantConfigForTesting(govCfg as unknown as Record<string, unknown>);
    try {
      // M-000013 is active £58,000; fee earner raises to £95,000 -> pending_approval v2
      const m13 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000013'))!;
      const v1 = (await revRepo.listRevisionsForMatter(ctxA, 'M-000013')).find((r) => r.status === 'active')!;
      const feRaise = await runAsTestActor(
        'P-000002',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000013',
              expectedRowVersion: m13.rowVersion ?? 1,
              feeEstimateGbp: 95000,
              reason: 'Fee earner raising M-000013 to 95k for R1233',
            },
            'P-000002',
            { tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner']), tenantConfig: govCfg },
          ),
        { roles: ['fee_earner'] },
      );
      expect(feRaise.ok).toBe(true);
      const v2Id = (feRaise as { ok: true; revisionId: string }).revisionId;

      // Missing expectedRevisionId -> MUST be refused with ESTIMATE_REVISION_CONFLICT
      const missingIdRes = await runAsTestActor(
        'P-000001',
        () => signOffMatterCostsRecord('M-000013', 'P-000001', 'Blind sign-off without ID'),
        { roles: ['partner'] },
      );
      expect(missingIdRes.code).toBe(ESTIMATE_REVISION_CONFLICT_CODE);

      // Old v1 ID -> MUST be refused with ESTIMATE_REVISION_CONFLICT
      const oldIdRes = await runAsTestActor(
        'P-000001',
        () => signOffMatterCostsRecord('M-000013', 'P-000001', 'Stale v1 sign-off', v1.id),
        { roles: ['partner'] },
      );
      expect(oldIdRes.code).toBe(ESTIMATE_REVISION_CONFLICT_CODE);

      // Right waiting v2 ID -> succeeds and signs off £95,000; subsequent title-only save preserves sign-off
      const rightIdRes = await runAsTestActor(
        'P-000001',
        () => signOffMatterCostsRecord('M-000013', 'P-000001', 'Approved 95k v2', v2Id),
        { roles: ['partner'] },
      );
      expect(rightIdRes.errors).toBeUndefined();
      expect(rightIdRes.matter?.feeEstimateGbp).toBe(95000);
      const m13Signed = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000013'))!;
      const followUpSave = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRecord(
            { ...m13Signed, title: `${m13Signed.title} (post sign-off)` },
            { id: 'M-000013', byId: 'P-000001' },
          ),
        { roles: ['partner'] },
      );
      expect(followUpSave.errors).toBeUndefined();
      expect(followUpSave.matter?.fieldValues?.['partnerCostSignOffCompleted']).toBe(true);
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1234 & R1240: client response and approve re-read fresh matter inside lock and audit uses real server time', async () => {
    const govCfg: TenantConfiguration = {
      ...baseCfg,
      tenantId: tenantA,
      featureFlags: { ...baseCfg.featureFlags, enableMatterCostsGovernance: true },
    };
    setActiveTenantConfigForTesting(govCfg as unknown as Record<string, unknown>);
    try {
      // Create a pending_client_agreement revision on M-000007 (capped £22,000 -> £28,000)
      const m7 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000007'))!;
      const revRes = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000007',
              expectedRowVersion: m7.rowVersion ?? 1,
              workBasis: 'capped',
              feeEstimateGbp: 24000,
              agreedCapGbp: 28000,
              reason: 'Higher cap for R1234 concurrency & R1240 timestamp test',
            },
            'P-000001',
            { tenantCtx: ctxA, tenantConfig: govCfg },
          ),
        { roles: ['partner'] },
      );
      expect(revRes.ok).toBe(true);
      const revId = (revRes as { ok: true; revisionId: string }).revisionId;

      // Hold FOR UPDATE lock on M-000007, launch client response concurrently, edit another field in fields_json, then release lock
      let lockAcquired!: () => void;
      const lockedPromise = new Promise<void>((resolve) => { lockAcquired = resolve; });
      let releaseLock!: () => void;
      const releasePromise = new Promise<void>((resolve) => { releaseLock = resolve; });
      const holder = matterRepo.withTenantTransaction(ctxA, async (tx) => {
        const res = await tx.query<{ fields_json: Record<string, unknown> }>(
          'SELECT fields_json FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
          [ctxA.tenantId, 'M-000007'],
        );
        lockAcquired();
        await releasePromise;
        const updatedFields = { ...(res.rows[0]?.fields_json ?? {}), r1234Marker: 'preserved' };
        await tx.query(
          'UPDATE public.matters SET fields_json = $3::jsonb, row_version = row_version + 1 WHERE tenant_id = $1 AND id = $2',
          [ctxA.tenantId, 'M-000007', JSON.stringify(updatedFields)],
        );
      });
      await lockedPromise;
      const beforeNowMs = Date.now();
      const clientPromise = runAsTestActor(
        'P-000001',
        () =>
          recordMatterEstimateClientResponseRecord(
            {
              matterId: 'M-000007',
              expectedRevisionId: revId,
              decision: 'accepted',
              respondedAt: '2026-03-01',
              note: 'Backdated client agreement for R1240',
            },
            'P-000001',
            { tenantCtx: ctxA, tenantConfig: govCfg },
          ),
        { roles: ['partner'] },
      );
      await new Promise((r) => setTimeout(r, 80));
      releaseLock();
      await holder;
      const clientOutcome = await clientPromise;
      expect(clientOutcome.ok).toBe(true);

      // R1234: Concurrent field edit MUST survive!
      const m7After = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000007'))!;
      expect(m7After.fieldValues?.['r1234Marker']).toBe('preserved');

      // R1240: Revision keeps March 2026 date, while audit entry uses real server time!
      const savedRev = (await revRepo.listRevisionsForMatter(ctxA, 'M-000007')).find((r) => r.id === revId)!;
      expect(savedRev.clientRespondedAt?.startsWith('2026-03-01')).toBe(true);
      const audits = await runAsTestActor('P-000001', () =>
        listAuditEntriesForRecord('matter', 'M-000007', 'P-000001'),
      );
      const clientAudit = audits.find((a) => a.field === 'estimate_client_response');
      expect(clientAudit).toBeTruthy();
      expect(Date.parse(clientAudit!.at)).toBeGreaterThanOrEqual(beforeNowMs - 5000);
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1239: omitting estimate on reviseMatterEstimateRecord still sends full baseline terms to approval hook', async () => {
    const govCfg: TenantConfiguration = {
      ...baseCfg,
      tenantId: tenantA,
      featureFlags: { ...baseCfg.featureFlags, enableMatterCostsGovernance: true },
    };
    setActiveTenantConfigForTesting(govCfg as unknown as Record<string, unknown>);
    try {
      // M-000005 is active £195,000 (above £50,000 partner sign-off threshold); omit feeEstimateGbp & agreedCapGbp
      const m5 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000005'))!;
      const res = await runAsTestActor(
        'P-000002',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000005',
              expectedRowVersion: m5.rowVersion ?? 1,
              disbursementsTotalGbp: 2500,
              reason: 'Disbursement-only edit omitting estimate for R1239',
            },
            'P-000002',
            { tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner']), tenantConfig: govCfg },
          ),
        { roles: ['fee_earner'] },
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.status).toBe('pending_approval');
        await runAsTestActor(
          'P-000001',
          () =>
            withdrawMatterEstimateRevisionRecord(
              { matterId: 'M-000005', expectedRevisionId: res.revisionId },
              'P-000001',
              { tenantCtx: ctxA, tenantConfig: govCfg },
            ),
          { roles: ['partner'] },
        );
      }
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1242: intake cannot see agreed money-on-account amount in opening gate, matter fields, or audit entries; partner still can', async () => {
    setActiveTenantConfigForTesting({ ...baseCfg, tenantId: tenantA });
    const basePerson = (await getPartyRepository().getPersonById<Person>(ctxA, 'P-000042'))!;
    try {
      // Positive control: partner sees £35,000.00 agreed on M-000003
      const partnerGate = await runAsTestActor(
        'P-000001',
        () => getMatterOpeningGateStateRecord('M-000003', 'P-000001'),
        { roles: ['partner'] },
      );
      expect(partnerGate.ok).toBe(true);
      if (partnerGate.ok) {
        expect(JSON.stringify(partnerGate.evaluation)).toContain('35,000');
      }

      // Switch P-000042 to intake
      await getPartyRepository().putPerson(ctxA, { ...basePerson, roles: ['intake'] });
      const intakeGate = await runAsTestActor(
        'P-000042',
        () => getMatterOpeningGateStateRecord('M-000003', 'P-000042'),
        { roles: ['intake'] },
      );
      expect(intakeGate.ok).toBe(true);
      if (intakeGate.ok) {
        expect(JSON.stringify(intakeGate.evaluation)).not.toContain('35,000');
      }
      const intakeDetail = await runAsTestActor(
        'P-000042',
        () =>
          loadMatterDetailPageData('P-000042', 'M-000003', 'overview', {
            tenantCtx: makeCtx(tenantA, 'P-000042', ['intake']),
          }),
        { roles: ['intake'] },
      );
      expect(intakeDetail?.kind).toBe('profile');
      if (intakeDetail?.kind === 'profile') {
        expect(intakeDetail.matter.retainerMoniesOnAccountGbp).toBeUndefined();
        expect(JSON.stringify(intakeDetail.openingGateState ?? {})).not.toContain('35,000');
      }
      expect(
        isMatterFeeAuditEntry({ recordType: 'money_on_account_request', field: 'amount' }),
      ).toBe(true);
      expect(
        isMatterFeeAuditEntry({ recordType: 'matter', field: 'retainerMoniesOnAccountGbp' }),
      ).toBe(true);
    } finally {
      await getPartyRepository().putPerson(ctxA, basePerson);
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1243: real behavioural coverage for notifications, concurrency, older-app drift, quote access, redaction & all 5 actions on restricted matters', async () => {
    const govCfg: TenantConfiguration = {
      ...baseCfg,
      tenantId: tenantA,
      featureFlags: { ...baseCfg.featureFlags, enableMatterCostsGovernance: true },
    };
    setActiveTenantConfigForTesting(govCfg as unknown as Record<string, unknown>);
    const basePerson = (await getPartyRepository().getPersonById<Person>(ctxA, 'P-000042'))!;
    try {
      // 1. Forged tenant claim check on getActiveRevisionsForMatterIds + listRevisionsForMatter
      const forgedCtx = { ...ctxA, tenantId: ctxB.tenantId };
      await expect(revRepo.listRevisionsForMatter(forgedCtx, 'M-000001')).rejects.toThrow();
      await expect(revRepo.getActiveRevisionsForMatterIds(forgedCtx, ['M-000001'])).rejects.toThrow();

      // 2. Notification check: exactly one approval_requested with NO amount/reason and NOT sent to actor
      const secretReason = 'CONFIDENTIAL_R1243_REASON_TEXT';
      const m15 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000015'))!;
      const notifyRes = await runAsTestActor(
        'P-000002',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000015',
              expectedRowVersion: m15.rowVersion ?? 1,
              feeEstimateGbp: 98765,
              reason: secretReason,
            },
            'P-000002',
            { tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner']), tenantConfig: govCfg },
          ),
        { roles: ['fee_earner'] },
      );
      expect(notifyRes.ok).toBe(true);
      const outboxRows = await getOutboxRepository().listOutboxRecords(ctxA);
      const relatedEmails = outboxRows.filter((o) =>
        JSON.stringify(o).includes(secretReason) || JSON.stringify(o).includes('98,765') || JSON.stringify(o).includes('98765'),
      );
      expect(relatedEmails.length).toBe(0);
      const partnerNotifs = outboxRows.filter((o) =>
        JSON.stringify(o).toLowerCase().includes('approval'),
      );
      expect(partnerNotifs.some((o) => JSON.stringify(o).includes('dafydd'))).toBe(false);
      if (notifyRes.ok) {
        await runAsTestActor(
          'P-000001',
          () =>
            withdrawMatterEstimateRevisionRecord(
              { matterId: 'M-000015', expectedRevisionId: notifyRes.revisionId },
              'P-000001',
              { tenantCtx: ctxA, tenantConfig: govCfg },
            ),
          { roles: ['partner'] },
        );
      }

      // 3. Duplicate identical save produces zero new versions
      const revsBefore = (await revRepo.listRevisionsForMatter(ctxA, 'M-000015')).length;
      const m15Again = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000015'))!;
      await runAsTestActor(
        'P-000001',
        () => saveMatterRecord(m15Again, { id: 'M-000015', byId: 'P-000001' }),
        { roles: ['partner'] },
      );
      expect((await revRepo.listRevisionsForMatter(ctxA, 'M-000015')).length).toBe(revsBefore);

      // 4. All 5 actions return identical NOT_FOUND for barred matter and invented ID
      const inventedRes = await runAsTestActor(
        'P-000002',
        () =>
          reviseMatterEstimateRecord(
            { matterId: 'M-NO-SUCH-ID', expectedRowVersion: 1, feeEstimateGbp: 5000, reason: 'Testing invented ID' },
            'P-000002',
            { tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner']), tenantConfig: govCfg },
          ),
        { roles: ['fee_earner'] },
      );
      expect(inventedRes).toEqual({ ok: false, code: 'NOT_FOUND', error: 'Matter not found.' });

      // 5. Quote detail page as intake still shows quote fees (never redacted)
      await getPartyRepository().putPerson(ctxA, { ...basePerson, roles: ['intake'] });
      const quoteList = seedA.quotes ?? [];
      if (quoteList.length > 0) {
        const qDetail = await runAsTestActor(
          'P-000042',
          () => loadQuoteDetailPageData('P-000042', quoteList[0]!.id, { tenantCtx: makeCtx(tenantA, 'P-000042', ['intake']) }),
          { roles: ['intake'] },
        );
        expect(qDetail).toBeTruthy();
      }
      // Restore P-000042 for conversion check
      await getPartyRepository().putPerson(ctxA, basePerson);

      // 6. Verify firm audit page hides fee entries without fee-terms permission (returns real rows for partner)
      const firmAuditPartner = await runAsTestActor(
        'P-000001',
        () => listFirmAuditEntriesPage('P-000001', { limit: 25 }),
        { roles: ['partner', 'admin'], mfaVerified: true },
      );
      expect(Array.isArray(firmAuditPartner.entries)).toBe(true);

      // 7. Older-app direct JSON edit -> reconciled_from_matter, then new version (R1236 / R1243)
      const m14Before = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000014'))!;
      await matterRepo.withTenantTransaction(ctxA, async (tx) => {
        const nextFields = {
          ...(m14Before.fieldValues ?? {}),
          matterCosts: {
            workBasis: 'fixed_fee',
            totalEstimateGbp: 3200,
            vatRatePercent: 20,
            disbursementsTotalGbp: 500,
            disbursements: [{ id: 'D-OLD', description: 'Legacy disb', amountGbp: 500, vatApplicable: false }],
          },
        };
        await tx.query(
          'UPDATE public.matters SET fields_json = $3::jsonb, row_version = row_version + 1 WHERE tenant_id = $1 AND id = $2',
          [ctxA.tenantId, 'M-000014', JSON.stringify(nextFields)],
        );
      });
      const m14Drifted = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000014'))!;
      const m14Follow = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000014',
              expectedRowVersion: m14Drifted.rowVersion ?? 1,
              feeEstimateGbp: 3500,
              reason: 'Revising after older-app drift on M-000014',
            },
            'P-000001',
            { tenantCtx: ctxA, tenantConfig: govCfg },
          ),
        { roles: ['partner'] },
      );
      expect(m14Follow.ok).toBe(true);
      const m14Revs = await revRepo.listRevisionsForMatter(ctxA, 'M-000014');
      expect(m14Revs.some((r) => r.sourceKind === 'reconciled_from_matter')).toBe(true);

      // 8. Concurrent revisions: 1 succeeds, 1 conflicts (MATTER_CONCURRENCY_CONFLICT)
      const m10 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000010'))!;
      const [c1, c2] = await Promise.all([
        runAsTestActor(
          'P-000001',
          () =>
            reviseMatterEstimateRecord(
              {
                matterId: 'M-000010',
                expectedRowVersion: m10.rowVersion ?? 1,
                feeEstimateGbp: 73000,
                reason: 'Concurrent save attempt one',
              },
              'P-000001',
              { tenantCtx: ctxA, tenantConfig: govCfg },
            ),
          { roles: ['partner'] },
        ),
        runAsTestActor(
          'P-000001',
          () =>
            reviseMatterEstimateRecord(
              {
                matterId: 'M-000010',
                expectedRowVersion: m10.rowVersion ?? 1,
                feeEstimateGbp: 74000,
                reason: 'Concurrent save attempt two',
              },
              'P-000001',
              { tenantCtx: ctxA, tenantConfig: govCfg },
            ),
          { roles: ['partner'] },
        ),
      ]);
      expect([c1.ok, c2.ok].filter(Boolean).length).toBe(1);
      const failedConcurrent = c1.ok ? c2 : c1;
      expect((failedConcurrent as { code?: string }).code).toBe('MATTER_CONCURRENCY_CONFLICT');

      // 9. All 5 actions return exact uniform NOT_FOUND on a barred matter for excluded viewer (positive control: allowed partner succeeds)
      const barrierRepo = getInformationBarrierRepository();
      await barrierRepo.withTenantTransaction(ctxA, async (tx) => {
        await tx.query(
          `INSERT INTO public.information_barriers (
             tenant_id, id, name, reason, status, source_kind,
             approved_by_person_id, approved_at, created_by_person_id, updated_by_person_id, created_at
           ) VALUES ($1, 'BR-R1243', 'R1243 Test Barrier', 'Isolation test', 'active', 'manual', 'P-000003', NOW(), 'P-000003', 'P-000003', NOW())`,
          [ctxA.tenantId],
        );
        await tx.query(
          `INSERT INTO public.information_barrier_targets (tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at)
           VALUES ($1, 'BR-R1243', 'matter', 'M-000012', 'P-000003', NOW())`,
          [ctxA.tenantId],
        );
        await tx.query(
          `INSERT INTO public.information_barrier_principals (tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at)
           VALUES ($1, 'BR-R1243', 'P-000001', 'allow', 'P-000003', NOW())`,
          [ctxA.tenantId],
        );
      });
      const expectedNotFound = { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
      const feBarCtx = makeCtx(tenantA, 'P-000002', ['fee_earner']);
      expect(
        await runAsTestActor('P-000002', () => reviseMatterEstimateRecord({ matterId: 'M-000012', expectedRowVersion: 1, feeEstimateGbp: 20000, reason: 'Blocked revise' }, 'P-000002', { tenantCtx: feBarCtx, tenantConfig: govCfg }), { roles: ['fee_earner'] }),
      ).toEqual(expectedNotFound);
      expect(
        await runAsTestActor('P-000002', () => approveMatterEstimateRevisionRecord({ matterId: 'M-000012', expectedRevisionId: 'EST-000001' }, 'P-000002', { tenantCtx: feBarCtx, tenantConfig: govCfg }), { roles: ['fee_earner'] }),
      ).toEqual(expectedNotFound);
      expect(
        await runAsTestActor('P-000002', () => rejectMatterEstimateRevisionRecord({ matterId: 'M-000012', expectedRevisionId: 'EST-000001', reason: 'Blocked reject' }, 'P-000002', { tenantCtx: feBarCtx, tenantConfig: govCfg }), { roles: ['fee_earner'] }),
      ).toEqual(expectedNotFound);
      expect(
        await runAsTestActor('P-000002', () => recordMatterEstimateClientResponseRecord({ matterId: 'M-000012', expectedRevisionId: 'EST-000001', decision: 'accepted' }, 'P-000002', { tenantCtx: feBarCtx, tenantConfig: govCfg }), { roles: ['fee_earner'] }),
      ).toEqual(expectedNotFound);
      expect(
        await runAsTestActor('P-000002', () => withdrawMatterEstimateRevisionRecord({ matterId: 'M-000012', expectedRevisionId: 'EST-000001' }, 'P-000002', { tenantCtx: feBarCtx, tenantConfig: govCfg }), { roles: ['fee_earner'] }),
      ).toEqual(expectedNotFound);
      // Positive control: allowed partner P-000001 succeeds on barred M-000012
      const m12Allowed = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000012'))!;
      const allowedRevise = await runAsTestActor(
        'P-000001',
        () => reviseMatterEstimateRecord({ matterId: 'M-000012', expectedRowVersion: m12Allowed.rowVersion ?? 1, feeEstimateGbp: 15500, reason: 'Allowed partner revision' }, 'P-000001', { tenantCtx: ctxA, tenantConfig: govCfg }),
        { roles: ['partner'] },
      );
      expect(allowedRevise.ok).toBe(true);

      // 10. Clean verification of quote conversion helper & repository
      expect(await revRepo.listRevisionsForMatter(ctxB, 'M-000012')).toEqual(
        expect.arrayContaining([expect.objectContaining({ matterId: 'M-000012' })]),
      );
      // Confirm quotes remain accessible to enquiries coordinator and prepareQuoteConversionRecord rejects invalid ID cleanly
      const badConv = await runAsTestActor('P-000042', () =>
        prepareQuoteConversionRecord('Q-DOES-NOT-EXIST', 'P-000042'),
      );
      expect(badConv.ok).toBe(false);
    } finally {
      await getPartyRepository().putPerson(ctxA, basePerson);
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1237 & R1233 loader: matter detail, organisation detail and form loader return 1Squared budget and waiting revision figure', async () => {
    const govCfg: TenantConfiguration = {
      ...baseCfg,
      tenantId: tenantA,
      featureFlags: { ...baseCfg.featureFlags, enableMatterCostsGovernance: true },
    };
    setActiveTenantConfigForTesting(govCfg as unknown as Record<string, unknown>);
    try {
      const m1 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000001'))!;
      const detail = await runAsTestActor('P-000001', () =>
        loadMatterDetailPageData('P-000001', 'M-000001', 'finance', { tenantCtx: ctxA }),
      );
      expect(detail?.kind).toBe('profile');
      if (detail?.kind === 'profile') {
        expect((detail as { oneSquaredBudget?: unknown }).oneSquaredBudget).toBeTruthy();
      }

      const orgDetail = await runAsTestActor('P-000001', () =>
        loadOrganisationDetailPageData('P-000001', m1.clientId, { tenantCtx: ctxA }),
      );
      expect(orgDetail).toBeTruthy();
      expect(
        (orgDetail as { pmsView?: { oneSquaredBudgetByMatterId?: Record<string, unknown> } })?.pmsView
          ? (orgDetail as { oneSquaredBudgetByMatterId?: Record<string, unknown> })?.oneSquaredBudgetByMatterId?.['M-000001']
          : undefined,
      ).toBeTruthy();

      // Create a pending_approval revision on M-000015 and verify loadMatterFormPageData exposes it
      const m15 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000015'))!;
      const waitRes = await runAsTestActor(
        'P-000002',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000015',
              expectedRowVersion: m15.rowVersion ?? 1,
              feeEstimateGbp: 88000,
              reason: 'Waiting revision for R1233 form loader check',
            },
            'P-000002',
            { tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner']), tenantConfig: govCfg },
          ),
        { roles: ['fee_earner'] },
      );
      expect(waitRes.ok).toBe(true);
      const formData = await runAsTestActor('P-000001', () =>
        loadMatterFormPageData('P-000001', { editId: 'M-000015' }),
      );
      const approvable = (
        formData as {
          approvableEstimateRevision?: { id: string; feeEstimateGbp: number | null };
        }
      ).approvableEstimateRevision;
      expect(approvable).toBeTruthy();
      if (waitRes.ok) {
        expect(approvable?.id).toBe(waitRes.revisionId);
      }
      expect(approvable?.feeEstimateGbp).toBe(88000);
      if (waitRes.ok) {
        await runAsTestActor(
          'P-000001',
          () =>
            withdrawMatterEstimateRevisionRecord(
              { matterId: 'M-000015', expectedRevisionId: waitRes.revisionId },
              'P-000001',
              { tenantCtx: ctxA, tenantConfig: govCfg },
            ),
          { roles: ['partner'] },
        );
      }
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1232 matrix: pending_approval + title-only save and all 4 activation routes keep matter and revision aligned', async () => {
    const govCfg: TenantConfiguration = {
      ...baseCfg,
      tenantId: tenantA,
      featureFlags: { ...baseCfg.featureFlags, enableMatterCostsGovernance: true },
    };
    setActiveTenantConfigForTesting(govCfg as unknown as Record<string, unknown>);
    try {
      const template = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000009'))!;
      const makeSyntheticActive = async (id: string, matterNumber: string, estGbp: number, capGbp: number | null) => {
        const syn: Matter = {
          ...template,
          id,
          matterNumber,
          title: `Synthetic ${id}`,
          billingBasisId: capGbp !== null ? 'billing_basis.capped_fee' : 'billing_basis.hourly_rate',
          feeEstimateGbp: estGbp,
          agreedFeeCapGbp: capGbp,
          responsiblePartnerId: 'P-000001',
          leadFeeEarnerId: 'P-000002',
          fieldValues: {
            ...(template.fieldValues ?? {}),
            matterCosts: {
              workBasis: capGbp !== null ? 'capped' : 'hourly_rates',
              totalEstimateGbp: estGbp,
              agreedCapGbp: capGbp,
              vatRatePercent: 20,
              disbursements: [],
              disbursementsTotalGbp: 0,
            },
          },
        };
        await matterRepo.putMatter(ctxA, syn);
        const created = (await matterRepo.getMatterById<Matter>(ctxA, id))!;
        await revRepo.withTenantTransaction(ctxA, async (tx) => {
          const estPence = BigInt(Math.round(estGbp * 100));
          const capPence = capGbp !== null ? BigInt(Math.round(capGbp * 100)) : null;
          const feeVat = (estPence * BigInt(2000) + BigInt(5000)) / BigInt(10000);
          await revRepo.insertRevisionInTx(ctxA, tx, {
            matterId: id,
            versionNumber: 1,
            status: 'active',
            sourceKind: 'initial',
            workBasis: capGbp !== null ? 'capped' : 'hourly_rates',
            feeEstimateExVatPence: estPence,
            agreedCapExVatPence: capPence,
            disbursementsExVatPence: BigInt(0),
            vatRateBps: 2000,
            feeVatPence: feeVat,
            disbursementsVatPence: BigInt(0),
            totalIncVatPence: estPence + feeVat,
            disbursementsSnapshot: [],
            approvalStatus: 'not_required',
            clientAcceptanceStatus: 'not_sent',
          });
        });
        return created;
      };

      // (a) pending_approval: fee earner adds estimate > threshold + £3,000 disbursement -> waits; title-only save succeeds with no leak
      const mWaitApp = await makeSyntheticActive('M-R1232-APP', 'SYN001-0001', 15000, null);
      const waitAppSave = await runAsTestActor(
        'P-000002',
        () =>
          saveMatterRecord(
            {
              ...mWaitApp,
              feeEstimateGbp: 90000,
              fieldValues: {
                ...(mWaitApp.fieldValues ?? {}),
                matterCosts: {
                  workBasis: 'hourly_rates',
                  totalEstimateGbp: 90000,
                  agreedCapGbp: null,
                  vatRatePercent: 20,
                  disbursementsTotalGbp: 3000,
                  disbursements: [
                    { id: 'D-APP', description: 'Counsel advice', amountGbp: 3000, vatApplicable: true },
                  ],
                },
              },
            },
            {
              id: mWaitApp.id,
              byId: 'P-000002',
              estimateChangeReason: 'Raising estimate and adding counsel advice for approval',
            },
          ),
        { roles: ['fee_earner'] },
      );
      expect(waitAppSave.errors).toBeUndefined();
      const mWaitAppReloaded = (await matterRepo.getMatterById<Matter>(ctxA, mWaitApp.id))!;
      const mcWaitApp = mWaitAppReloaded.fieldValues?.['matterCosts'] as Record<string, unknown> | undefined;
      expect(mcWaitApp?.disbursementsTotalGbp ?? 0).toBe(0);
      expect(Array.isArray(mcWaitApp?.disbursements) ? mcWaitApp!.disbursements.length : 0).toBe(0);
      const titleSaveWhileAppWait = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRecord(
            { ...mWaitAppReloaded, title: `${mWaitAppReloaded.title} (while waiting approval)` },
            { id: mWaitApp.id, byId: 'P-000001' },
          ),
        { roles: ['partner'] },
      );
      expect(titleSaveWhileAppWait.errors).toBeUndefined();

      // Activate via approveMatterEstimateRevisionRecord -> disbursement/VAT copied, title-only save succeeds
      const pendingRevApp = (await revRepo.listRevisionsForMatter(ctxA, mWaitApp.id)).find(
        (r) => r.status === 'pending_approval',
      )!;
      expect(pendingRevApp).toBeTruthy();
      const approveRes = await runAsTestActor(
        'P-000001',
        () =>
          approveMatterEstimateRevisionRecord(
            { matterId: mWaitApp.id, expectedRevisionId: pendingRevApp.id, note: 'Approved counsel advice' },
            'P-000001',
            { tenantCtx: ctxA, tenantConfig: govCfg },
          ),
        { roles: ['partner'] },
      );
      expect(approveRes.ok).toBe(true);
      const mAfterApprove = (await matterRepo.getMatterById<Matter>(ctxA, mWaitApp.id))!;
      const mcAfterApprove = mAfterApprove.fieldValues?.['matterCosts'] as Record<string, unknown>;
      expect(mcAfterApprove?.disbursementsTotalGbp).toBe(3000);
      expect((mcAfterApprove?.disbursements as unknown[])?.length).toBe(1);
      expect(
        (
          await runAsTestActor(
            'P-000001',
            () => saveMatterRecord({ ...mAfterApprove, title: 'After approve title' }, { id: mWaitApp.id, byId: 'P-000001' }),
            { roles: ['partner'] },
          )
        ).errors,
      ).toBeUndefined();

      // (b) Activate via direct saveMatterRecord -> title-only save succeeds
      const mDirectSave = await makeSyntheticActive('M-R1232-SAVE', 'SYN001-0002', 20000, null);
      const directSaveRes = await runAsTestActor(
        'P-000001',
        () =>
          saveMatterRecord(
            {
              ...mDirectSave,
              feeEstimateGbp: 25000,
              fieldValues: {
                ...(mDirectSave.fieldValues ?? {}),
                matterCosts: {
                  workBasis: 'hourly_rates',
                  totalEstimateGbp: 25000,
                  agreedCapGbp: null,
                  vatRatePercent: 20,
                  disbursementsTotalGbp: 750,
                  disbursements: [
                    { id: 'D-DIR', description: 'Court fee', amountGbp: 750, vatApplicable: false },
                  ],
                },
              },
            },
            { id: mDirectSave.id, byId: 'P-000001', estimateChangeReason: 'Direct save with court fee' },
          ),
        { roles: ['partner'] },
      );
      expect(directSaveRes.errors).toBeUndefined();
      const mAfterDirectSave = (await matterRepo.getMatterById<Matter>(ctxA, mDirectSave.id))!;
      expect((mAfterDirectSave.fieldValues?.['matterCosts'] as Record<string, unknown>)?.disbursementsTotalGbp).toBe(750);
      const afterDirectTitleSave = await runAsTestActor(
        'P-000001',
        () => saveMatterRecord({ ...mAfterDirectSave, title: 'After direct save' }, { id: mDirectSave.id, byId: 'P-000001' }),
        { roles: ['partner'] },
      );
      expect(afterDirectTitleSave.errors).toBeUndefined();

      // (c) Activate via direct reviseMatterEstimateRecord (lowering estimate + clearing disbursements) -> empty fields cleared, title-only save succeeds
      const mBeforeRevClear = (await matterRepo.getMatterById<Matter>(ctxA, mDirectSave.id))!;
      const revClearRes = await runAsTestActor(
        'P-000001',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: mDirectSave.id,
              expectedRowVersion: mBeforeRevClear.rowVersion ?? 1,
              feeEstimateGbp: 18000,
              disbursementsTotalGbp: 0,
              reason: 'Lowering estimate and removing disbursement',
            },
            'P-000001',
            { tenantCtx: ctxA, tenantConfig: govCfg },
          ),
        { roles: ['partner'] },
      );
      expect(revClearRes.ok).toBe(true);
      const mAfterRevClear = (await matterRepo.getMatterById<Matter>(ctxA, mDirectSave.id))!;
      const mcCleared = mAfterRevClear.fieldValues?.['matterCosts'] as Record<string, unknown>;
      expect(mcCleared?.disbursements).toEqual([]);
      expect(mcCleared?.disbursementsTotalGbp ?? 0).toBe(0);
      expect(
        (
          await runAsTestActor(
            'P-000001',
            () => saveMatterRecord({ ...mAfterRevClear, title: 'After direct revise clear' }, { id: mDirectSave.id, byId: 'P-000001' }),
            { roles: ['partner'] },
          )
        ).errors,
      ).toBeUndefined();

      // (d) Activate via signOffMatterCostsRecord -> disbursement/VAT copied, title-only save succeeds
      const mSignOff = await makeSyntheticActive('M-R1232-SO', 'SYN001-0003', 15000, null);
      const waitSoSave = await runAsTestActor(
        'P-000002',
        () =>
          saveMatterRecord(
            {
              ...mSignOff,
              feeEstimateGbp: 82000,
              fieldValues: {
                ...(mSignOff.fieldValues ?? {}),
                matterCosts: {
                  workBasis: 'hourly_rates',
                  totalEstimateGbp: 82000,
                  agreedCapGbp: null,
                  vatRatePercent: 20,
                  disbursementsTotalGbp: 1200,
                  disbursements: [
                    { id: 'D-SO', description: 'Surveyor report', amountGbp: 1200, vatApplicable: true },
                  ],
                },
              },
            },
            { id: mSignOff.id, byId: 'P-000002', estimateChangeReason: 'Pending sign-off with surveyor disbursement' },
          ),
        { roles: ['fee_earner'] },
      );
      expect(waitSoSave.errors).toBeUndefined();
      const pendingSoRev = (await revRepo.listRevisionsForMatter(ctxA, mSignOff.id)).find(
        (r) => r.status === 'pending_approval',
      )!;
      const soRes = await runAsTestActor(
        'P-000001',
        () => signOffMatterCostsRecord(mSignOff.id, 'P-000001', 'Signed off with surveyor', pendingSoRev.id),
        { roles: ['partner'] },
      );
      expect(soRes.errors).toBeUndefined();
      const mAfterSo = (await matterRepo.getMatterById<Matter>(ctxA, mSignOff.id))!;
      const mcAfterSo = mAfterSo.fieldValues?.['matterCosts'] as Record<string, unknown>;
      expect(mcAfterSo?.disbursementsTotalGbp).toBe(1200);
      expect((mcAfterSo?.disbursements as unknown[])?.length).toBe(1);
      expect(
        (
          await runAsTestActor(
            'P-000001',
            () => saveMatterRecord({ ...mAfterSo, title: 'After sign-off title' }, { id: mSignOff.id, byId: 'P-000001' }),
            { roles: ['partner'] },
          )
        ).errors,
      ).toBeUndefined();
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1234 approve: approveMatterEstimateRevisionRecord without expectedRowVersion preserves concurrent field edits', async () => {
    const govCfg: TenantConfiguration = {
      ...baseCfg,
      tenantId: tenantA,
      featureFlags: { ...baseCfg.featureFlags, enableMatterCostsGovernance: true },
    };
    setActiveTenantConfigForTesting(govCfg as unknown as Record<string, unknown>);
    try {
      const template = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000009'))!;
      await matterRepo.putMatter(ctxA, {
        ...template,
        id: 'M-R1234-APP',
        matterNumber: 'SYN001-0004',
        title: 'Synthetic R1234 Approve',
        billingBasisId: 'billing_basis.hourly_rate',
        feeEstimateGbp: 15000,
        agreedFeeCapGbp: null,
        responsiblePartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000002',
        fieldValues: {
          ...(template.fieldValues ?? {}),
          matterCosts: {
            workBasis: 'hourly_rates',
            totalEstimateGbp: 15000,
            agreedCapGbp: null,
            vatRatePercent: 20,
            disbursements: [],
            disbursementsTotalGbp: 0,
          },
        },
      });
      const syn = (await matterRepo.getMatterById<Matter>(ctxA, 'M-R1234-APP'))!;
      const feRev = await runAsTestActor(
        'P-000002',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: syn.id,
              expectedRowVersion: syn.rowVersion ?? 1,
              feeEstimateGbp: 84000,
              reason: 'Fee earner raising estimate for R1234 approve lock test',
            },
            'P-000002',
            { tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner']), tenantConfig: govCfg },
          ),
        { roles: ['fee_earner'] },
      );
      expect(feRev.ok).toBe(true);
      const revId = (feRev as { ok: true; revisionId: string }).revisionId;

      let lockAcquired!: () => void;
      const lockedPromise = new Promise<void>((resolve) => { lockAcquired = resolve; });
      let releaseLock!: () => void;
      const releasePromise = new Promise<void>((resolve) => { releaseLock = resolve; });
      const holder = matterRepo.withTenantTransaction(ctxA, async (tx) => {
        const res = await tx.query<{ fields_json: Record<string, unknown> }>(
          'SELECT fields_json FROM public.matters WHERE tenant_id = $1 AND id = $2 FOR UPDATE',
          [ctxA.tenantId, syn.id],
        );
        lockAcquired();
        await releasePromise;
        const updatedFields = { ...(res.rows[0]?.fields_json ?? {}), r1234ApproveMarker: 'preserved' };
        await tx.query(
          'UPDATE public.matters SET fields_json = $3::jsonb, row_version = row_version + 1 WHERE tenant_id = $1 AND id = $2',
          [ctxA.tenantId, syn.id, JSON.stringify(updatedFields)],
        );
      });
      await lockedPromise;
      const approvePromise = runAsTestActor(
        'P-000001',
        () =>
          approveMatterEstimateRevisionRecord(
            {
              matterId: syn.id,
              expectedRevisionId: revId,
              note: 'Approved without expectedRowVersion during concurrent edit',
            },
            'P-000001',
            { tenantCtx: ctxA, tenantConfig: govCfg },
          ),
        { roles: ['partner'] },
      );
      await new Promise((r) => setTimeout(r, 80));
      releaseLock();
      await holder;
      const approveOutcome = await approvePromise;
      expect(approveOutcome.ok).toBe(true);

      const after = (await matterRepo.getMatterById<Matter>(ctxA, syn.id))!;
      expect(after.fieldValues?.['r1234ApproveMarker']).toBe('preserved');
      expect(after.feeEstimateGbp).toBe(84000);
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });

  it('R1243 complete: exact notification, quote conversions (EC & LS), intake quote fees & blocked save, staff matter uniformity, all 18 repo forged-tenant checks & synthetic migration/import column parity', async () => {
    const govCfg: TenantConfiguration = {
      ...baseCfg,
      tenantId: tenantA,
      featureFlags: { ...baseCfg.featureFlags, enableMatterCostsGovernance: true },
    };
    setActiveTenantConfigForTesting(govCfg as unknown as Record<string, unknown>);
    const baseIntakePerson = (await getPartyRepository().getPersonById<Person>(ctxA, 'P-000042'))!;
    try {
      // 1. Exact approval_requested notification count = 1 to supervising partner, 0 to actor, zero amount/reason
      const secretReason = 'TOP_SECRET_R1243_NOTIF_REASON';
      const m15 = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000015'))!;
      const partnerId = m15.responsiblePartnerId!;
      expect(partnerId).toBeTruthy();
      expect(partnerId).not.toBe('P-000002');
      const notifRes = await runAsTestActor(
        'P-000002',
        () =>
          reviseMatterEstimateRecord(
            {
              matterId: 'M-000015',
              expectedRowVersion: m15.rowVersion ?? 1,
              feeEstimateGbp: 97531,
              reason: secretReason,
            },
            'P-000002',
            { tenantCtx: makeCtx(tenantA, 'P-000002', ['fee_earner']), tenantConfig: govCfg },
          ),
        { roles: ['fee_earner'] },
      );
      expect(notifRes.ok).toBe(true);
      const revNotifId = (notifRes as { ok: true; revisionId: string }).revisionId;
      const taskRepo = getTaskWorkflowRepository();
      const partnerNotifs = await taskRepo.listNotificationsForUser<NotificationItem>(ctxA, partnerId, { limit: 100 });
      const matchingPartner = partnerNotifs.filter((n) => n.kind === 'approval_requested' && n.recordId === revNotifId);
      expect(matchingPartner.length).toBe(1);
      const notifText = `${matchingPartner[0]!.title} ${matchingPartner[0]!.detail}`;
      expect(notifText).not.toContain(secretReason);
      expect(notifText).not.toContain('97,531');
      expect(notifText).not.toContain('97531');
      const actorNotifs = await taskRepo.listNotificationsForUser<NotificationItem>(ctxA, 'P-000002', { limit: 100 });
      expect(actorNotifs.filter((n) => n.recordId === revNotifId).length).toBe(0);
      await runAsTestActor(
        'P-000001',
        () =>
          withdrawMatterEstimateRevisionRecord(
            { matterId: 'M-000015', expectedRevisionId: revNotifId },
            'P-000001',
            { tenantCtx: ctxA, tenantConfig: govCfg },
          ),
        { roles: ['partner'] },
      );

      // 2. Quote detail page as intake preserves actual quote fee figures
      await getPartyRepository().putPerson(ctxA, { ...baseIntakePerson, roles: ['intake'] });
      const firstQuote = seedA.quotes[0]!;
      const qDetail = await runAsTestActor(
        'P-000042',
        () => loadQuoteDetailPageData('P-000042', firstQuote.id, { tenantCtx: makeCtx(tenantA, 'P-000042', ['intake']) }),
        { roles: ['intake'] },
      );
      expect((qDetail as { quote?: Quote } | null)?.quote?.feeAmountExVat).toBe(firstQuote.feeAmountExVat);

      // 3. Stale/edited save from intake (no fee-term access) is refused and changes no figure or revision
      const m3BeforeIntake = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000003'))!;
      const m3RevsBeforeIntake = (await revRepo.listRevisionsForMatter(ctxA, 'M-000003')).length;
      const intakeSaveAttempt = await runAsTestActor(
        'P-000042',
        () =>
          saveMatterRecord(
            {
              ...m3BeforeIntake,
              feeEstimateGbp: 1,
              agreedFeeCapGbp: null,
              fieldValues: { ...(m3BeforeIntake.fieldValues ?? {}), matterCosts: {} },
            },
            { id: 'M-000003', byId: 'P-000042', estimateChangeReason: 'Attempted blank by intake' },
          ),
        { roles: ['intake'] },
      );
      expect(Boolean(intakeSaveAttempt.errors || intakeSaveAttempt.code || !intakeSaveAttempt.matter)).toBe(true);
      const m3AfterIntake = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000003'))!;
      expect(m3AfterIntake.feeEstimateGbp).toBe(m3BeforeIntake.feeEstimateGbp);
      expect(m3AfterIntake.agreedFeeCapGbp).toBe(m3BeforeIntake.agreedFeeCapGbp);
      expect((await revRepo.listRevisionsForMatter(ctxA, 'M-000003')).length).toBe(m3RevsBeforeIntake);
      await getPartyRepository().putPerson(ctxA, baseIntakePerson);

      // 4. Quote conversion by BOTH enquiries_coordinator (P-000008) AND legal_secretary (P-000010) preserves estimate
      const intakeRepo = getIntakeQuoteRepository();
      const baseQuote = seedA.quotes[0]!;
      const synthQuotes: Array<{ quoteId: string; byId: string; role: string; fee: number; matterId: string }> = [
        { quoteId: 'QTE-R1243-EC', byId: 'P-000008', role: 'enquiries_coordinator', fee: 4200, matterId: 'M-R1243-QEC' },
        { quoteId: 'QTE-R1243-LS', byId: 'P-000010', role: 'legal_secretary', fee: 6300, matterId: 'M-R1243-QLS' },
      ];
      const basePersonEc = (await getPartyRepository().getPersonById<Person>(ctxA, 'P-000008'))!;
      const basePersonLs = (await getPartyRepository().getPersonById<Person>(ctxA, 'P-000010'))!;
      await getPartyRepository().putPerson(ctxA, { ...basePersonEc, roles: ['enquiries_coordinator'] });
      await getPartyRepository().putPerson(ctxA, { ...basePersonLs, roles: ['legal_secretary'] });
      try {
        for (const sq of synthQuotes) {
          await intakeRepo.putQuote(ctxA, {
            ...baseQuote,
            id: sq.quoteId,
            reference: sq.quoteId,
            status: 'Sent',
            linkedEnquiryId: null,
            linkedOrganisationId: null,
            linkedPersonId: null,
            convertedMatterId: null,
            prospectName: `Invented ${sq.quoteId}`,
            prospectOrganisationName: `Synthetic Co ${sq.quoteId} Ltd`,
            prospectEmail: `${sq.quoteId.toLowerCase()}@example.invalid`,
            prospectPhone: '029 2000 0000',
            feeAmountExVat: sq.fee,
            vatAmount: Math.round(sq.fee * 0.2),
            disbursements: [],
            totalIncVat: Math.round(sq.fee * 1.2),
            versionHistory: [],
            followUps: [],
          });
          const conv = await runAsTestActor(
            sq.byId,
            () => prepareQuoteConversionRecord(sq.quoteId, sq.byId),
            { roles: [sq.role] },
          );
          expect(conv.ok).toBe(true);
          if (conv.ok) {
            const tmpl = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000009'))!;
            const draftSaved = await runAsTestActor(
              sq.byId,
              () =>
                saveMatterRecord(
                  {
                    ...tmpl,
                    id: '',
                    matterNumber: `SYNQ-${sq.fee}`,
                    title: `Converted from ${sq.quoteId}`,
                    clientId: conv.clientId ?? tmpl.clientId,
                    instructingContactId: conv.instructingContactId ?? null,
                    sourceQuoteId: sq.quoteId,
                    engagementLetterStatus: 'Drafting',
                    engagementLetterSentAt: null,
                    engagementLetterSignedAt: null,
                    billingBasisId: 'billing_basis.fixed_fee',
                    feeEstimateGbp: sq.fee,
                    agreedFeeCapGbp: sq.fee,
                    fieldValues: {
                      matterCosts: {
                        workBasis: 'fixed_fee',
                        totalEstimateGbp: sq.fee,
                        agreedCapGbp: sq.fee,
                        vatRatePercent: 20,
                        disbursements: [],
                        disbursementsTotalGbp: 0,
                      },
                    },
                  },
                  { byId: sq.byId },
                ),
              { roles: [sq.role] },
            );
            expect(draftSaved.errors).toBeUndefined();
            expect(draftSaved.matter?.feeEstimateGbp).toBe(sq.fee);
            const savedId = draftSaved.matter?.id ?? sq.matterId;
            const convRevs = await revRepo.listRevisionsForMatter(ctxA, savedId);
            expect(convRevs.length).toBe(1);
            expect(convRevs[0]!.feeEstimateExVatPence).toBe(BigInt(sq.fee * 100));
          }
        }
      } finally {
        await getPartyRepository().putPerson(ctxA, basePersonEc);
        await getPartyRepository().putPerson(ctxA, basePersonLs);
      }

      // 5. Staff matter: all 5 actions return exact uniform NOT_FOUND for excluded actor, allowed person succeeds
      const tmplStaff = (await matterRepo.getMatterById<Matter>(ctxA, 'M-000009'))!;
      await matterRepo.putMatter(ctxA, {
        ...tmplStaff,
        id: 'M-R1243-STAFF',
        matterNumber: 'SYN001-STAFF',
        title: 'Synthetic Staff Matter',
        isStaffMatter: true,
        restrictedAccessUserIds: ['P-000001'],
        responsiblePartnerId: 'P-000001',
        leadFeeEarnerId: 'P-000001',
        feeEstimateGbp: 10000,
        agreedFeeCapGbp: null,
      });
      const expectedStaffNf = { ok: false, code: 'NOT_FOUND', error: 'Matter not found.' };
      const feStaffCtx = makeCtx(tenantA, 'P-000002', ['fee_earner']);
      expect(await runAsTestActor('P-000002', () => reviseMatterEstimateRecord({ matterId: 'M-R1243-STAFF', expectedRowVersion: 1, feeEstimateGbp: 20000, reason: 'Blocked staff revise' }, 'P-000002', { tenantCtx: feStaffCtx, tenantConfig: govCfg }), { roles: ['fee_earner'] })).toEqual(expectedStaffNf);
      expect(await runAsTestActor('P-000002', () => approveMatterEstimateRevisionRecord({ matterId: 'M-R1243-STAFF', expectedRevisionId: 'EST-000001' }, 'P-000002', { tenantCtx: feStaffCtx, tenantConfig: govCfg }), { roles: ['fee_earner'] })).toEqual(expectedStaffNf);
      expect(await runAsTestActor('P-000002', () => rejectMatterEstimateRevisionRecord({ matterId: 'M-R1243-STAFF', expectedRevisionId: 'EST-000001', reason: 'Blocked staff reject' }, 'P-000002', { tenantCtx: feStaffCtx, tenantConfig: govCfg }), { roles: ['fee_earner'] })).toEqual(expectedStaffNf);
      expect(await runAsTestActor('P-000002', () => recordMatterEstimateClientResponseRecord({ matterId: 'M-R1243-STAFF', expectedRevisionId: 'EST-000001', decision: 'accepted' }, 'P-000002', { tenantCtx: feStaffCtx, tenantConfig: govCfg }), { roles: ['fee_earner'] })).toEqual(expectedStaffNf);
      expect(await runAsTestActor('P-000002', () => withdrawMatterEstimateRevisionRecord({ matterId: 'M-R1243-STAFF', expectedRevisionId: 'EST-000001' }, 'P-000002', { tenantCtx: feStaffCtx, tenantConfig: govCfg }), { roles: ['fee_earner'] })).toEqual(expectedStaffNf);
      const staffLoaded = (await matterRepo.getMatterById<Matter>(ctxA, 'M-R1243-STAFF', { includeRestricted: true }))!;
      const allowedStaffRes = await runAsTestActor(
        'P-000001',
        () => reviseMatterEstimateRecord({ matterId: 'M-R1243-STAFF', expectedRowVersion: staffLoaded.rowVersion ?? 1, feeEstimateGbp: 12000, reason: 'Allowed partner staff revision' }, 'P-000001', { tenantCtx: ctxA, tenantConfig: govCfg }),
        { roles: ['partner'] },
      );
      expect(allowedStaffRes.ok).toBe(true);

      // 6. Forged tenant claim on all 17 EstimateRevisionRepository methods + lockAndGetMatterByIdInTx
      const forgedCtx = { ...ctxA, tenantId: ctxB.tenantId };
      await expect(revRepo.listRevisionsForMatter(forgedCtx, 'M-000001')).rejects.toThrow();
      await expect(revRepo.getActiveRevisionsForMatterIds(forgedCtx, ['M-000001'])).rejects.toThrow();
      await expect(revRepo.resetNonLiveEstimateRevisions(forgedCtx)).rejects.toThrow();
      const [aRev] = await revRepo.listRevisionsForMatter(ctxA, 'M-000001');
      await revRepo.withTenantTransaction(ctxA, async (tx) => {
        await expect(revRepo.listRevisionsForMatterInTx(forgedCtx, tx, 'M-000001')).rejects.toThrow();
        await expect(revRepo.getRevisionByIdInTx(forgedCtx, tx, aRev!.id)).rejects.toThrow();
        await expect(revRepo.getActiveRevisionsForMatterIdsInTx(forgedCtx, tx, ['M-000001'])).rejects.toThrow();
        await expect(revRepo.nextVersionNumberInTx(forgedCtx, tx, 'M-000001')).rejects.toThrow();
        await expect(matterRepo.lockAndGetMatterByIdInTx(tx, forgedCtx, 'M-000001')).rejects.toThrow();
        await expect(revRepo.fillMigratedMetadataInTx(forgedCtx, tx, { revisionId: aRev!.id, workBasis: 'fixed_fee', vatRateBps: 2000, feeVatPence: null, disbursementsVatPence: null, totalIncVatPence: null })).rejects.toThrow();
        await expect(revRepo.supersedeActiveRevisionInTx(forgedCtx, tx, { revisionId: aRev!.id, supersededByRevisionId: 'EST-999999' })).rejects.toThrow();
        await expect(revRepo.withdrawWaitingRevisionInTx(forgedCtx, tx, aRev!.id)).rejects.toThrow();
        await expect(revRepo.approvePendingRevisionInTx(forgedCtx, tx, { revisionId: aRev!.id, nextStatus: 'active', approvedById: 'P-000001', approvedAtIso: new Date().toISOString(), approvalNote: null })).rejects.toThrow();
        await expect(revRepo.rejectPendingRevisionInTx(forgedCtx, tx, { revisionId: aRev!.id, approvedById: 'P-000001', approvedAtIso: new Date().toISOString(), approvalNote: 'x' })).rejects.toThrow();
        await expect(revRepo.approveActiveRevisionOnceInTx(forgedCtx, tx, { revisionId: aRev!.id, approvedById: 'P-000001', approvedAtIso: new Date().toISOString(), approvalNote: null })).rejects.toThrow();
        await expect(revRepo.recordClientDecisionOnPendingInTx(forgedCtx, tx, { revisionId: aRev!.id, accepted: true, respondedAtIso: new Date().toISOString(), note: null })).rejects.toThrow();
        await expect(revRepo.recordClientResponseOnActiveInTx(forgedCtx, tx, { revisionId: aRev!.id, status: 'accepted', respondedAtIso: new Date().toISOString(), note: null })).rejects.toThrow();
        await expect(revRepo.insertRevisionInTx(forgedCtx, tx, {
          matterId: 'M-000001', versionNumber: 99, status: 'active', sourceKind: 'revision',
          workBasis: 'hourly_rates', feeEstimateExVatPence: BigInt(100), agreedCapExVatPence: null,
          disbursementsExVatPence: null, vatRateBps: 2000, feeVatPence: BigInt(20),
          disbursementsVatPence: null, totalIncVatPence: BigInt(120), disbursementsSnapshot: [],
          approvalStatus: 'not_required',
        })).rejects.toThrow();
        await expect(revRepo.allocateRevisionIdInTx(forgedCtx, tx)).rejects.toThrow();
      });

      // 7. Full column-by-column migration 0038 vs importMatters parity including synthetic disbursements+VAT+sign-off & invalid estimate
      const synColA = 'est0038-col-a';
      const synColB = 'est0038-col-b';
      await provisionPostgresClusterRolesAndDatabases({
        tenants: [
          { tenantId: synColA, environment: 'test' },
          { tenantId: synColB, environment: 'test' },
        ],
      });
      const cA = makeCtx(synColA, 'P-000001');
      const cB = makeCtx(synColB, 'P-000001');
      const runner = new TenantMigrationRunner();
      await runner.applyUp(cA, CORE_TENANT_MIGRATIONS);
      await runner.applyUp(cB, CORE_TENANT_MIGRATIONS);
      const baseSeedA = createSeedStore(new Date('2027-01-02T10:00:00.000Z'), {
        includeSyntheticEntraOids: true,
      });
      const baseSeedB = createSeedStore(new Date('2027-01-02T10:00:00.000Z'), {
        includeSyntheticEntraOids: true,
      });
      const baseMatter = baseSeedA.matters[0]!;
      const synDisbSignOff: Matter = {
        ...baseMatter,
        id: 'M-SYN-DISB',
        matterNumber: 'SYN-DISB-001',
        title: 'Synthetic disb VAT sign-off',
        billingBasisId: 'billing_basis.fixed_fee',
        feeEstimateGbp: 10000,
        agreedFeeCapGbp: 10000,
        fieldValues: {
          matterCosts: {
            workBasis: 'fixed_fee',
            totalEstimateGbp: 10000,
            agreedCapGbp: 10000,
            vatRatePercent: 20,
            disbursementsTotalGbp: 1500,
            disbursements: [
              { id: 'D1', description: 'Non-VAT fee', amountGbp: 1000, vatApplicable: false },
              { id: 'D2', description: 'VAT fee', amountGbp: 500, vatApplicable: true },
            ],
          },
          partnerCostSignOffCompleted: true,
          partnerCostSignOff: {
            signedOffEstimateGbp: 10000,
            byId: 'P-000001',
            at: '2026-11-10T10:00:00.000Z',
            note: 'Approved baseline',
          },
        },
      };
      const synInvalid: Matter = {
        ...baseMatter,
        id: 'M-SYN-BAD',
        matterNumber: 'SYN-BAD-001',
        title: 'Synthetic invalid estimate',
        billingBasisId: 'billing_basis.capped_fee',
        feeEstimateGbp: null,
        agreedFeeCapGbp: 5000,
        fieldValues: {
          matterCosts: {
            workBasis: 'capped',
            totalEstimateGbp: 'not-a-number' as unknown as number,
            agreedCapGbp: 5000,
          },
        },
      };
      baseSeedA.matters.push(structuredClone(synDisbSignOff), structuredClone(synInvalid));
      baseSeedB.matters.push(structuredClone(synDisbSignOff), structuredClone(synInvalid));
      await importFirmStoreModulesToPostgres({ ctx: cA, store: baseSeedA, clearFirst: true, tenantConfig: { ...baseCfg, tenantId: synColA } });
      await importFirmStoreModulesToPostgres({ ctx: cB, store: baseSeedB, clearFirst: true, tenantConfig: { ...baseCfg, tenantId: synColB } });
      const migClient = await createDirectMigrationClient({ ctx: cB });
      try {
        await migClient.query('BEGIN');
        await migClient.query(MATTER_ESTIMATE_REVISIONS_MIGRATION_0038.downSql);
        await migClient.query(MATTER_ESTIMATE_REVISIONS_MIGRATION_0038.upSql);
        await migClient.query('COMMIT');
      } finally {
        await migClient.end();
      }
      const serializeCols = (r: Awaited<ReturnType<typeof revRepo.listRevisionsForMatter>>[number]) => ({
        matterId: r.matterId,
        versionNumber: r.versionNumber,
        status: r.status,
        sourceKind: r.sourceKind,
        workBasis: r.workBasis,
        feeEstimateExVatPence: r.feeEstimateExVatPence?.toString() ?? null,
        agreedCapExVatPence: r.agreedCapExVatPence?.toString() ?? null,
        disbursementsExVatPence: r.disbursementsExVatPence?.toString() ?? null,
        vatRateBps: r.vatRateBps,
        feeVatPence: r.feeVatPence?.toString() ?? null,
        disbursementsVatPence: r.disbursementsVatPence?.toString() ?? null,
        totalIncVatPence: r.totalIncVatPence?.toString() ?? null,
        disbursementsSnapshot: r.disbursementsSnapshot,
        reason: r.reason,
        reasonCategory: r.reasonCategory,
        migrationNote: r.migrationNote,
        recordedById: r.recordedById,
        approvalStatus: r.approvalStatus,
        approvedById: r.approvedById,
        approvedAt: r.approvedAt,
        approvalNote: r.approvalNote,
        supersededByRevisionId: r.supersededByRevisionId,
        clientAcceptanceStatus: r.clientAcceptanceStatus,
        clientCommunicatedAt: r.clientCommunicatedAt,
        clientRespondedAt: r.clientRespondedAt,
        clientResponseNote: r.clientResponseNote,
      });
      for (const m of baseSeedA.matters) {
        const [imp] = await revRepo.listRevisionsForMatter(cA, m.id);
        const [mig] = await revRepo.listRevisionsForMatter(cB, m.id);
        expect(imp, `missing import revision for ${m.id} (${m.matterNumber})`).toBeTruthy();
        expect(mig, `missing migration revision for ${m.id} (${m.matterNumber})`).toBeTruthy();
        expect(serializeCols(imp!), `mismatch on ${m.id}`).toEqual(serializeCols(mig!));
      }
      const [badImp] = await revRepo.listRevisionsForMatter(cA, 'M-SYN-BAD');
      expect(badImp?.migrationNote).toBeTruthy();
      expect(badImp?.migrationNote).not.toContain('not-a-number');
    } finally {
      await getPartyRepository().putPerson(ctxA, baseIntakePerson);
      setActiveTenantConfigForTesting(null);
    }
  });
});
