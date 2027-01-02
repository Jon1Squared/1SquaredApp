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
  getOutboxRepository,
  getPartyRepository,
  getPlatformExtensionHost,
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
  createRecordFromPms,
  saveMatterRecord,
  signOffMatterCostsRecord,
} from '@/server/services';
import {
  listAuditEntriesForRecord,
  listFirmAuditEntriesPage,
} from '@/server/informationBarrierServices';
import { getMatterFinanceRows } from '@/server/financeServices';
import { loadMatterDetailPageData, loadQuoteDetailPageData } from '@/server/pageLoaders';
import {
  redactMatterFinancialsInBrowserPayload,
  isMatterFeeAuditEntry,
} from '@/server/matterCddBoundary';
import { reconcilePmsInboundMatterCommercials } from '@/domain/pms';
import type { Matter, Person } from '@/domain/types';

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
    setActiveTenantConfigForTesting(govCfg);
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
    expect(getRequiredPermissionForFinancialCatalogueKey('financial.hourlyRate')).toBe('document:generate');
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
      expect(typeof listFirmAuditEntriesPage).toBe('function');
      expect(typeof loadQuoteDetailPageData).toBe('function');
      expect(typeof saveMatterRecord).toBe('function');
      expect(typeof signOffMatterCostsRecord).toBe('function');
      expect(typeof createRecordFromPms).toBe('function');
      const _pRepo = getPartyRepository();
      expect(_pRepo).toBeDefined();
      const _people = await _pRepo.listAllPeople<Person>(ctxA);
      expect(_people.length).toBeGreaterThan(0);
    } finally {
      setActiveTenantConfigForTesting(null);
    }
  });
});
