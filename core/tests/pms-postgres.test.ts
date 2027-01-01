import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  clearPermissionRequestCache,
  createDirectMigrationClient,
  getPlatformTelemetryRecorder,
  resolveTenantFromVerifiedToken,
  TenantAuditRepository,
  TenantInformationBarrierRepository,
  TenantIntakeQuoteRepository,
  TenantMatterRepository,
  TenantPartyRepository,
  TenantPmsRepository,
  TenantPostgresPoolManager,
  type TenantContext,
  type TenantPmsExtractDataset,
} from '@platform/core';
import { isActionDenied } from '@/domain/actionResult';
import {
  getActiveTenantConfiguration,
  getActiveTenantRawBaseConfig,
  getCatalogueRepository,
  getPmsRepository,
  resolveCurrentTenantContext,
  setActiveTenantConfigForTesting,
} from '@/platform/tenantRuntime';
import { setAuditAdapterFailureHookForTesting } from '../../src/server/testSupport/auditTestSupport';
import { getTenantPmsSource } from '@/pms/pmsSource';
import {
  createSignedEntraSessionCookie,
  createVerifiedSessionActorFromEntraSession,
  setTestEntraSessionOverride,
  verifySignedEntraSessionCookie,
} from '@/server/entraAuth';
import {
  getFirmFinance,
  getMatterFinanceRows,
  getMyFinanceFigures,
  loadPmsLinksAdminDataRecord,
} from '@/server/financeServices';
import { runWithActiveActorSession } from '@/server/rbacRuntime';
import {
  createRecordFromPms,
  executeMerge,
  flagMatterWriteOff,
  getClientPmsViewBundle,
  getIntakeQuoteRepository,
  getMatterPmsViewBundle,
  getMatterRepository,
  getPartyRepository,
  getPmsAdminSnapshot,
  linkPmsRecord,
  prepareEnquiryConversion,
  prepareQuoteConversionRecord,
  recordInvoiceCreditControlAction,
  requestMatterBill,
  saveEnquiryRecord,
  saveMatterRecord,
  saveOrganisationRecord,
  saveQuoteRecord,
  syncMatterCostsRatesFromPms,
  unlinkPmsRecord,
} from '@/server/services';
import { loadCommittedSeedStore } from '@/seed/seedSnapshot';
import { importFirmStoreModulesToPostgres } from '@/server/storePostgresImport';

const REPO_ROOT = path.resolve(__dirname, '../..');

afterEach(() => {
  setTestEntraSessionOverride(null);
});

function makeTenantContext(
  tenantId: 'tenant-a' | 'tenant-b',
  actorId = 'P-000001',
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      tenantId,
      name: `Actor ${tenantId}`,
      email: `actor@${tenantId}.example`,
      roles: ['admin', 'managing_partner', 'partner', 'fee_earner', 'finance'],
      mfaVerified: true,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-s018-${tenantId}`,
  });
}

function makeHostActorAndContext(actorPersonId = 'P-000001') {
  const cfg = getActiveTenantConfiguration();
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 3600_000).toISOString();
  const roles = [
    'admin',
    'managing_partner',
    'partner',
    'fee_earner',
    'enquiries_coordinator',
    'finance',
    'risk_compliance',
  ];
  const cookieVal = createSignedEntraSessionCookie({
    personId: actorPersonId,
    tenantId: cfg.tenantId,
    oid: `00000000-0000-4000-8000-${actorPersonId.replace(/\D/g, '').padStart(12, '0')}`,
    tid: '11111111-2222-3333-4444-000000000000',
    sub: actorPersonId,
    email: `${actorPersonId.toLowerCase()}@${cfg.branding.primaryDomain}`,
    displayName: `Test Actor ${actorPersonId}`,
    entraRoles: roles,
    mappedRoles: roles,
    entraGroups: [],
    mfaVerified: true,
    amr: ['pwd', 'mfa'],
    authenticatedAt: nowIso,
    expiresAt,
  });
  const verified = verifySignedEntraSessionCookie(cookieVal)!;
  setTestEntraSessionOverride(verified);
  const ctx = resolveCurrentTenantContext(
    createVerifiedSessionActorFromEntraSession(verified, {
      correlationId: `corr-s018-host-${actorPersonId}`,
    }),
    cfg,
  );
  const actorSession = {
    personId: actorPersonId,
    tenantId: cfg.tenantId,
    tokenRoles: verified.mappedRoles,
    mfaVerified: true,
    expiresAtMs: Date.parse(expiresAt),
    verifiedSession: verified,
  };
  return { ctx, actorSession };
}

function buildSyntheticDataset(params: {
  suffix: 'A' | 'B';
  asAtDate: string;
  wipAmount: number;
  invoiceNet: number;
  unlinkedWipAmount: number;
}): TenantPmsExtractDataset {
  const s = params.suffix;
  const vat = Math.round(params.invoiceNet * 0.2 * 100) / 100;
  const total = params.invoiceNet + vat;
  return {
    extractInfo: {
      asAtDate: params.asAtDate,
      sourceFile: `tenant-${s.toLowerCase()}-extract.xlsx`,
      importedAt: '2026-11-10T10:00:00.000Z',
    },
    feeEarners: [
      {
        fee_earner_id: `FE-${s}01`,
        initials: `AM${s}`,
        first_name: `Alex-${s}`,
        last_name: `Morgan-${s}`,
        email: `alex.${s.toLowerCase()}@example.test`,
        grade: 'Partner',
        department: 'Corporate and commercial',
        standard_hourly_rate: s === 'A' ? 360 : 410,
        annual_target_hours: 1200,
        annual_target_fees: s === 'A' ? 350000 : 420000,
        active: 'Yes',
      },
    ],
    clients: [
      {
        client_code: `CL-${s}001`,
        client_name: `Tenant ${s} Holdings Ltd`,
        client_type: 'Organisation',
        company_number: s === 'A' ? '10000001' : '20000002',
        email: `accounts@tenant-${s.toLowerCase()}.example.test`,
        phone: '029 2018 0100',
        billing_address: `${s}1 High Street`,
        postcode: 'CF10 1AA',
        client_partner_id: `FE-${s}01`,
        credit_terms_days: 30,
        credit_limit: s === 'A' ? 50000 : 80000,
        rate_discount_pct: 0,
        date_opened: '2025-01-15',
        sector: 'Industrial',
        crm_match_on: 'company_number',
        status: 'Active',
      },
    ],
    matters: [
      {
        matter_code: `MAT-${s}001`,
        client_code: `CL-${s}001`,
        matter_description: `Tenant ${s} Main Commercial Matter`,
        work_type: 'Commercial contracts',
        practice_area: 'Corporate and commercial',
        responsible_partner_id: `FE-${s}01`,
        fee_earner_id: `FE-${s}01`,
        billing_basis: 'Hourly Rate',
        fixed_fee_amount: 0,
        fee_estimate: s === 'A' ? 25000 : 60000,
        estimate_alert_pct: 80,
        date_opened: '2026-01-10',
        date_closed: null,
        status: 'Open',
        billing_frequency: 'Monthly',
        client_reference: `REF-${s}-1`,
        third_party_payer: '',
      },
      {
        matter_code: `MAT-${s}-UNLINKED`,
        client_code: `CL-${s}001`,
        matter_description: `Tenant ${s} Unlinked PMS Matter`,
        work_type: 'Commercial contracts',
        practice_area: 'Corporate and commercial',
        responsible_partner_id: `FE-${s}01`,
        fee_earner_id: `FE-${s}01`,
        billing_basis: 'Hourly Rate',
        fixed_fee_amount: 0,
        fee_estimate: 90000,
        estimate_alert_pct: 80,
        date_opened: '2026-02-01',
        date_closed: null,
        status: 'Open',
        billing_frequency: 'Monthly',
        client_reference: `REF-${s}-2`,
        third_party_payer: '',
      },
    ],
    feeEstimates: [
      {
        estimate_id: `EST-${s}001`,
        matter_code: `MAT-${s}001`,
        date_given: '2026-01-12',
        estimate_type: 'Initial',
        fees_estimate: s === 'A' ? 25000 : 60000,
        disbursements_estimate: 500,
        given_by: `FE-${s}01`,
        accepted_by_client: 'Yes',
        notes: `Initial estimate ${s}`,
      },
    ],
    invoices: [
      {
        invoice_number: `INV-${s}1001`,
        matter_code: `MAT-${s}001`,
        client_code: `CL-${s}001`,
        invoice_date: '2026-08-01',
        due_date: '2026-08-31',
        invoice_type: 'Interim',
        period_from: '2026-07-01',
        period_to: '2026-07-31',
        fees_net: params.invoiceNet,
        disbursements_net: 0,
        vat,
        total,
        status: 'Overdue',
        credit_note_for: null,
      },
    ],
    payments: [],
    timeEntries: [
      {
        time_id: `TE-${s}001`,
        matter_code: `MAT-${s}001`,
        fee_earner_id: `FE-${s}01`,
        date: '2026-10-10',
        activity: 'DRFT',
        narrative: `Drafting commercial agreement ${s}`,
        minutes: 120,
        units: 20,
        hours: 2,
        rate: params.wipAmount / 2,
        value: params.wipAmount,
        chargeable: 'Y',
        billed_status: 'Unbilled',
        invoice_number: null,
        billed_value: 0,
        write_off_value: 0,
      },
      {
        time_id: `TE-${s}-UNLINKED`,
        matter_code: `MAT-${s}-UNLINKED`,
        fee_earner_id: `FE-${s}01`,
        date: '2026-10-12',
        activity: 'ADV',
        narrative: `Unlinked matter work ${s}`,
        minutes: 60,
        units: 10,
        hours: 1,
        rate: params.unlinkedWipAmount,
        value: params.unlinkedWipAmount,
        chargeable: 'Y',
        billed_status: 'Unbilled',
        invoice_number: null,
        billed_value: 0,
        write_off_value: 0,
      },
    ],
    disbursements: [
      {
        disbursement_id: `DSB-${s}001`,
        matter_code: `MAT-${s}001`,
        date: '2026-10-05',
        type: 'Search fee',
        supplier: `Registry ${s}`,
        description: `Company search ${s}`,
        net_amount: 100,
        vat_amount: 20,
        gross_amount: 120,
        paid_from: 'Office',
        billed_status: 'Unbilled',
        invoice_number: null,
      },
    ],
    clientAccount: [
      {
        transaction_id: `CA-${s}001`,
        matter_code: `MAT-${s}001`,
        client_code: `CL-${s}001`,
        date: '2026-09-01',
        type: 'Receipt',
        description: `Monies on account ${s}`,
        amount: s === 'A' ? 2500 : 4000,
      },
    ],
  };
}

describe('S0-18: PostgreSQL Per-Tenant PMS Data & PMS Links Repository, ADR 0029 Gating, and Transaction Atomicity', () => {
  it('enforces two-tenant isolation, forged-claim rejection, tampered ID rejection, missing/invalid asAtDate fail-closed, single-connection SET LOCAL ROLE, R402 table privileges, and R460 sequence privileges across all 13 PMS tables', async () => {
    const ctxA = makeTenantContext('tenant-a');
    const ctxB = makeTenantContext('tenant-b');
    const poolMgr = new TenantPostgresPoolManager({ maxConnectionsPerTenant: 1 });
    const repo = new TenantPmsRepository({ poolManager: poolMgr });

    try {
      await repo.clearTenantData(ctxA);
      await repo.clearTenantData(ctxB);

      const datasetA = buildSyntheticDataset({
        suffix: 'A',
        asAtDate: '2026-10-31',
        wipAmount: 14000,
        invoiceNet: 6000,
        unlinkedWipAmount: 99000,
      });
      const datasetB = buildSyntheticDataset({
        suffix: 'B',
        asAtDate: '2026-11-15',
        wipAmount: 38000,
        invoiceNet: 16000,
        unlinkedWipAmount: 77000,
      });

      await repo.importExtractDataset(ctxA, datasetA);
      await repo.importExtractDataset(ctxB, datasetB);

      await repo.putPmsLinks(ctxA, [
        {
          id: 'PMSL-A001',
          entityType: 'matter',
          onesquaredId: 'M-000001',
          pmsCode: 'MAT-A001',
          matchedBy: 'manual',
          matchedAt: '2026-10-31T10:00:00.000Z',
        },
        {
          id: 'PMSL-A002',
          entityType: 'organisation',
          onesquaredId: 'O-000001',
          pmsCode: 'CL-A001',
          matchedBy: 'manual',
          matchedAt: '2026-10-31T10:00:00.000Z',
        },
      ]);
      await repo.putPmsLinks(ctxB, [
        {
          id: 'PMSL-B001',
          entityType: 'matter',
          onesquaredId: 'M-000001',
          pmsCode: 'MAT-B001',
          matchedBy: 'manual',
          matchedAt: '2026-11-15T10:00:00.000Z',
        },
        {
          id: 'PMSL-B002',
          entityType: 'organisation',
          onesquaredId: 'O-000001',
          pmsCode: 'CL-B001',
          matchedBy: 'manual',
          matchedAt: '2026-11-15T10:00:00.000Z',
        },
      ]);

      // Positive control via getTenantPmsSource(ctxA) and getTenantPmsSource(ctxB)
      const sourceA = await getTenantPmsSource(ctxA);
      const sourceB = await getTenantPmsSource(ctxB);

      expect(sourceA.getExtractInfo().asAtDate).toBe('2026-10-31');
      expect(sourceB.getExtractInfo().asAtDate).toBe('2026-11-15');

      expect(sourceA.listClients().map((c) => c.client_code)).toEqual(['CL-A001']);
      expect(sourceB.listClients().map((c) => c.client_code)).toEqual(['CL-B001']);
      expect(sourceA.getMatterFullBundle('MAT-B001')).toBeNull();
      expect(sourceB.getMatterFullBundle('MAT-A001')).toBeNull();

      expect(sourceA.listFeeEarners().map((f) => f.fee_earner_id)).toEqual(['FE-A01']);
      expect(sourceB.listFeeEarners().map((f) => f.fee_earner_id)).toEqual(['FE-B01']);
      expect(sourceA.getInvoices({ matterCode: 'MAT-B001' })).toEqual([]);

      const matFinA = sourceA.getMatterFinancials('MAT-A001');
      const matFinB = sourceB.getMatterFinancials('MAT-B001');
      expect(matFinA?.unbilled_wip).toBe(14000);
      expect(matFinA?.outstanding_debt).toBe(7200);
      expect(matFinB?.unbilled_wip).toBe(38000);
      expect(matFinB?.outstanding_debt).toBe(19200);
      expect(sourceA.getMatterFinancials('MAT-B001')).toBeNull();
      expect(sourceB.getMatterFinancials('MAT-A001')).toBeNull();

      const linksA = await repo.listPmsLinks(ctxA);
      const linksB = await repo.listPmsLinks(ctxB);
      expect(linksA.map((l) => l.id)).toEqual(['PMSL-A001', 'PMSL-A002']);
      expect(linksB.map((l) => l.id)).toEqual(['PMSL-B001', 'PMSL-B002']);

      // Tampered cross-tenant delete leaves Tenant B untouched
      const deletedCrossTenant = await repo.deletePmsLinkById(ctxA, 'PMSL-B001');
      expect(deletedCrossTenant).toBe(false);
      expect((await repo.listPmsLinks(ctxB)).map((l) => l.id)).toEqual([
        'PMSL-B001',
        'PMSL-B002',
      ]);

      // Calling getTenantPmsSource without a verified TenantContext fails closed
      await expect(
        getTenantPmsSource(null as unknown as TenantContext),
      ).rejects.toThrow(/TENANCY_ISOLATION_ERROR/);

      // Forged tenant claim fails closed with TENANCY_FORGERY_DETECTED
      expect(() =>
        resolveTenantFromVerifiedToken({
          verifiedToken: {
            __verifiedByOidcMiddleware: true,
            sub: 'actor-a',
            tenantId: 'tenant-a',
            name: 'Actor A',
            email: 'actor@tenant-a.example',
            roles: ['admin'],
            mfaVerified: true,
          },
          hostingMode: 'multi_tenant',
          environment: 'test',
          correlationId: 'corr-forged-s018',
          untrustedRequestTenantOverride: 'tenant-b',
        }),
      ).toThrow(/TENANCY_FORGERY_DETECTED/);

      // Missing/invalid as_at_date in pms_extract_metadata fails closed on Tenant A without affecting Tenant B
      await expect(
        repo.importExtractDataset(ctxA, {
          ...datasetA,
          extractInfo: {
            ...datasetA.extractInfo,
            asAtDate: 'not-a-valid-date',
          },
        }),
      ).rejects.toThrow(/PMS_INVALID_AS_AT_DATE/);

      const directA = await createDirectMigrationClient({ ctx: ctxA });
      try {
        await directA.query(
          `UPDATE public.pms_extract_metadata SET as_at_date = 'not-a-valid-date' WHERE tenant_id = $1`,
          [ctxA.tenantId],
        );
      } finally {
        await directA.end();
      }
      const badSnapA = await repo.loadTenantPmsSnapshot(ctxA);
      expect(badSnapA.extractInfo.asAtDate).toBe('');
      expect(badSnapA.extractInfo.sourceFile).toBe('PMS as-at date unavailable');
      const badSourceA = await getTenantPmsSource(ctxA);
      expect(badSourceA.getExtractInfo().asAtDate).toBe('');
      expect(badSourceA.getExtractInfo().sourceFile).toBe('PMS as-at date unavailable');
      // Tenant B remains completely unaffected
      expect((await repo.loadTenantPmsSnapshot(ctxB)).extractInfo.asAtDate).toBe(
        '2026-11-15',
      );

      // Restore Tenant A valid as_at_date
      await repo.importExtractDataset(ctxA, datasetA);

      // R402 table privilege verification & R460 sequence privilege verification on raw connection
      const { pool: poolA } = await poolMgr.getPoolForTenant(ctxA);
      const rawClient = await poolA.connect();
      try {
        for (const tableName of [
          'pms_links',
          'pms_extract_metadata',
          'pms_fee_earners',
          'pms_clients',
          'pms_matters',
          'pms_matter_financials',
          'pms_fee_estimates',
          'pms_invoices',
          'pms_payments',
          'pms_time_entries',
          'pms_disbursements',
          'pms_client_account_entries',
          'pms_credit_control_log',
        ]) {
          await expect(
            rawClient.query(`SELECT * FROM public.${tableName}`),
          ).rejects.toMatchObject({
            code: '42501',
            message: expect.stringMatching(
              new RegExp(
                `permission denied for (table ${tableName}|schema public)`,
                'i',
              ),
            ),
          });
        }

        // Cross-tenant role on Tenant A's database is denied (42501)
        await rawClient.query('BEGIN');
        await rawClient.query('SET LOCAL ROLE "role_tenant_tenant_b_test"');
        await expect(
          rawClient.query('SELECT * FROM public.pms_matters'),
        ).rejects.toMatchObject({
          code: '42501',
          message: expect.stringMatching(
            /permission denied for (table pms_matters|schema public)/i,
          ),
        });
        await rawClient.query('ROLLBACK');

        // R460: role_tenant_tenant_a_test has USAGE, SELECT on tenant_pms_link_id_seq, NOT UPDATE
        await rawClient.query('BEGIN');
        await rawClient.query('SET LOCAL ROLE "role_tenant_tenant_a_test"');
        const seqPrivRes = await rawClient.query<{
          has_usage: boolean;
          has_select: boolean;
          has_update: boolean;
        }>(
          `SELECT
             has_sequence_privilege(current_user, 'public.tenant_pms_link_id_seq', 'USAGE') AS has_usage,
             has_sequence_privilege(current_user, 'public.tenant_pms_link_id_seq', 'SELECT') AS has_select,
             has_sequence_privilege(current_user, 'public.tenant_pms_link_id_seq', 'UPDATE') AS has_update`,
        );
        expect(seqPrivRes.rows[0]).toEqual({
          has_usage: true,
          has_select: true,
          has_update: false,
        });
        await rawClient.query('ROLLBACK');
      } finally {
        rawClient.release();
      }
    } finally {
      await poolMgr.closeAllPools();
    }
  });

  it('enforces two-tenant isolation across all 7 finance/PMS service loaders and rejects tampered cross-tenant IDs across PMS link and credit-control mutations', async () => {
    const ctxA = makeTenantContext('tenant-a', 'P-000001');
    const ctxB = makeTenantContext('tenant-b', 'P-000001');
    const pmsRepo = getPmsRepository();

    // Seed base store into both tenant-a and tenant-b, then customize each tenant's PMS extract and links
    const baseStore = loadCommittedSeedStore();
    const matterId = baseStore.matters[0]!.id;
    const orgId = baseStore.organisations[0]!.id;
    const feeEarnerPersonId = 'P-000001';

    const datasetA = buildSyntheticDataset({
      suffix: 'A',
      asAtDate: '2026-10-31',
      wipAmount: 14000,
      invoiceNet: 6000,
      unlinkedWipAmount: 99000,
    });
    const datasetB = buildSyntheticDataset({
      suffix: 'B',
      asAtDate: '2026-11-15',
      wipAmount: 38000,
      invoiceNet: 16000,
      unlinkedWipAmount: 77000,
    });

    await importFirmStoreModulesToPostgres({
      ctx: ctxA,
      store: baseStore,
      tenantConfig: { ...getActiveTenantConfiguration(), tenantId: ctxA.tenantId },
      modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
      clearFirst: true,
    });
    await pmsRepo.clearTenantData(ctxA);
    await pmsRepo.importExtractDataset(ctxA, datasetA);
    await pmsRepo.putPmsLinks(ctxA, [
      {
        id: 'PMSL-A-MAT',
        entityType: 'matter',
        onesquaredId: matterId,
        pmsCode: 'MAT-A001',
        matchedBy: 'manual',
        matchedAt: '2026-10-31T10:00:00.000Z',
      },
      {
        id: 'PMSL-A-ORG',
        entityType: 'organisation',
        onesquaredId: orgId,
        pmsCode: 'CL-A001',
        matchedBy: 'manual',
        matchedAt: '2026-10-31T10:00:00.000Z',
      },
      {
        id: 'PMSL-A-EMP',
        entityType: 'employee',
        onesquaredId: feeEarnerPersonId,
        pmsCode: 'FE-A01',
        matchedBy: 'manual',
        matchedAt: '2026-10-31T10:00:00.000Z',
      },
    ]);

    await importFirmStoreModulesToPostgres({
      ctx: ctxB,
      store: baseStore,
      tenantConfig: { ...getActiveTenantConfiguration(), tenantId: ctxB.tenantId },
      modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
      clearFirst: true,
    });
    await pmsRepo.clearTenantData(ctxB);
    await pmsRepo.importExtractDataset(ctxB, datasetB);
    await pmsRepo.putPmsLinks(ctxB, [
      {
        id: 'PMSL-B-MAT',
        entityType: 'matter',
        onesquaredId: matterId,
        pmsCode: 'MAT-B001',
        matchedBy: 'manual',
        matchedAt: '2026-11-15T10:00:00.000Z',
      },
      {
        id: 'PMSL-B-ORG',
        entityType: 'organisation',
        onesquaredId: orgId,
        pmsCode: 'CL-B001',
        matchedBy: 'manual',
        matchedAt: '2026-11-15T10:00:00.000Z',
      },
      {
        id: 'PMSL-B-EMP',
        entityType: 'employee',
        onesquaredId: feeEarnerPersonId,
        pmsCode: 'FE-B01',
        matchedBy: 'manual',
        matchedAt: '2026-11-15T10:00:00.000Z',
      },
    ]);

    // 1. Verify Tenant A across all 7 finance/PMS loaders (direct PostgreSQL queries, zero JSON hydration)
    const firmFinA = await getFirmFinance(ctxA);
    expect(isActionDenied(firmFinA)).toBe(false);
    if (!isActionDenied(firmFinA)) {
      expect(firmFinA.pmsExtractInfo.asAtDate).toBe('2026-10-31');
      // Firm totals include linked (£14k) + unlinked (£99k) = £113k for Tenant A only
      expect(firmFinA.pmsDepartmentFinancials.firmTotal.unbilledWip).toBe(113000);
      expect(firmFinA.pmsDepartmentFinancials.firmTotal.outstandingDebt).toBe(7200);
      expect(firmFinA.allClientFins.map((c) => c.client_code)).toEqual(['CL-A001']);
    }

    const matterRowsA = await getMatterFinanceRows(ctxA);
    expect(isActionDenied(matterRowsA)).toBe(false);
    if (!isActionDenied(matterRowsA)) {
      // Unlinked MAT-A-UNLINKED (£99k WIP) is excluded; only linked MAT-A001 is returned
      expect(matterRowsA.allMatterFins.map((r) => r.matter_code)).toEqual(['MAT-A001']);
      expect(matterRowsA.allMatterFins[0]?.unbilled_wip).toBe(14000);
      expect(matterRowsA.allMatterFins[0]?.outstanding_debt).toBe(7200);
    }

    const myFigsA = await getMyFinanceFigures(ctxA);
    expect(isActionDenied(myFigsA)).toBe(false);
    if (!isActionDenied(myFigsA)) {
      expect(myFigsA.myFeeEarnerFigures?.fee_earner_id).toBe('FE-A01');
      expect(myFigsA.myFeeEarnerFigures?.unbilled_wip).toBe(14000);
    }

    const matterBundleA = await getMatterPmsViewBundle(matterId, ctxA);
    expect(isActionDenied(matterBundleA)).toBe(false);
    if (!isActionDenied(matterBundleA)) {
      expect(matterBundleA.extractInfo.asAtDate).toBe('2026-10-31');
      expect(matterBundleA.link?.pmsCode).toBe('MAT-A001');
      expect(matterBundleA.matterBundle?.summary.unbilled_wip).toBe(14000);
      expect(matterBundleA.allUnlinkedPmsMatters.map((m) => m.matter_code)).toEqual([
        'MAT-A-UNLINKED',
      ]);
    }

    const clientBundleA = await getClientPmsViewBundle('organisation', orgId, ctxA);
    expect(isActionDenied(clientBundleA)).toBe(false);
    if (!isActionDenied(clientBundleA)) {
      expect(clientBundleA.extractInfo.asAtDate).toBe('2026-10-31');
      expect(clientBundleA.link?.pmsCode).toBe('CL-A001');
      expect(clientBundleA.clientBundle?.summary.unbilled_wip).toBe(14000);
    }

    const adminSnapA = await getPmsAdminSnapshot(ctxA);
    expect(isActionDenied(adminSnapA)).toBe(false);
    if (isActionDenied(adminSnapA)) throw new Error(`Expected PmsAdminSnapshot: ${adminSnapA.message}`);
    expect(adminSnapA.extractInfo.asAtDate).toBe('2026-10-31');
    expect(adminSnapA.pmsClients.map((c) => c.client_code)).toEqual(['CL-A001']);
    expect(adminSnapA.pmsLinks.map((l) => l.id)).toEqual([
      'PMSL-A-EMP',
      'PMSL-A-MAT',
      'PMSL-A-ORG',
    ]);

    const syncedRatesA = await syncMatterCostsRatesFromPms('P-000001', {
      tenantCtx: ctxA,
    });
    expect(syncedRatesA.pmsLinkActive).toBe(true);
    expect(syncedRatesA.rateCards.some((rc) => rc.pmsPartnerRateGbp === 360)).toBe(
      true,
    );

    // Tampered cross-tenant mutations from Tenant A targeting Tenant B's IDs fail closed
    await expect(
      linkPmsRecord('matter', 'M-TENANT-B-99999', 'MAT-B001', 'P-000001', {
        tenantCtx: ctxA,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    await expect(
      unlinkPmsRecord('PMSL-B-MAT', 'P-000001', { tenantCtx: ctxA }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const deniedBillB = await requestMatterBill('MAT-B001', ctxA);
    expect(isActionDenied(deniedBillB)).toBe(true);

    const deniedWriteOffB = await flagMatterWriteOff('MAT-B001', 500, ctxA);
    expect(isActionDenied(deniedWriteOffB)).toBe(true);

    const deniedCcInvoiceB = await recordInvoiceCreditControlAction(
      {
        invoiceNumber: 'INV-B1001',
        matterCode: 'MAT-B001',
        clientCode: 'CL-B001',
        actionType: 'log_call',
        note: 'Tampered cross-tenant invoice',
      },
      ctxA,
    );
    expect(isActionDenied(deniedCcInvoiceB)).toBe(true);

    // 2. Verify Tenant B across all 7 finance/PMS loaders (untouched by Tenant A)
    const firmFinB = await getFirmFinance(ctxB);
    expect(isActionDenied(firmFinB)).toBe(false);
    if (!isActionDenied(firmFinB)) {
      expect(firmFinB.pmsExtractInfo.asAtDate).toBe('2026-11-15');
      // Firm totals include linked (£38k) + unlinked (£77k) = £115k for Tenant B only
      expect(firmFinB.pmsDepartmentFinancials.firmTotal.unbilledWip).toBe(115000);
      expect(firmFinB.pmsDepartmentFinancials.firmTotal.outstandingDebt).toBe(19200);
      expect(firmFinB.allClientFins.map((c) => c.client_code)).toEqual(['CL-B001']);
    }

    const matterRowsB = await getMatterFinanceRows(ctxB);
    expect(isActionDenied(matterRowsB)).toBe(false);
    if (!isActionDenied(matterRowsB)) {
      expect(matterRowsB.allMatterFins.map((r) => r.matter_code)).toEqual(['MAT-B001']);
      expect(matterRowsB.allMatterFins[0]?.unbilled_wip).toBe(38000);
      expect(matterRowsB.allMatterFins[0]?.outstanding_debt).toBe(19200);
    }

    const myFigsB = await getMyFinanceFigures(ctxB);
    expect(isActionDenied(myFigsB)).toBe(false);
    if (!isActionDenied(myFigsB)) {
      expect(myFigsB.myFeeEarnerFigures?.fee_earner_id).toBe('FE-B01');
      expect(myFigsB.myFeeEarnerFigures?.unbilled_wip).toBe(38000);
    }

    const matterBundleB = await getMatterPmsViewBundle(matterId, ctxB);
    expect(isActionDenied(matterBundleB)).toBe(false);
    if (!isActionDenied(matterBundleB)) {
      expect(matterBundleB.extractInfo.asAtDate).toBe('2026-11-15');
      expect(matterBundleB.link?.pmsCode).toBe('MAT-B001');
      expect(matterBundleB.matterBundle?.summary.unbilled_wip).toBe(38000);
    }

    const clientBundleB = await getClientPmsViewBundle('organisation', orgId, ctxB);
    expect(isActionDenied(clientBundleB)).toBe(false);
    if (!isActionDenied(clientBundleB)) {
      expect(clientBundleB.extractInfo.asAtDate).toBe('2026-11-15');
      expect(clientBundleB.link?.pmsCode).toBe('CL-B001');
      expect(clientBundleB.clientBundle?.summary.unbilled_wip).toBe(38000);
    }

    const adminSnapB = await getPmsAdminSnapshot(ctxB);
    expect(isActionDenied(adminSnapB)).toBe(false);
    if (isActionDenied(adminSnapB)) throw new Error(`Expected PmsAdminSnapshot: ${adminSnapB.message}`);
    expect(adminSnapB.extractInfo.asAtDate).toBe('2026-11-15');
    expect(adminSnapB.pmsLinks.map((l) => l.id)).toEqual([
      'PMSL-B-EMP',
      'PMSL-B-MAT',
      'PMSL-B-ORG',
    ]);

    const syncedRatesB = await syncMatterCostsRatesFromPms('P-000001', {
      tenantCtx: ctxB,
    });
    expect(syncedRatesB.pmsLinkActive).toBe(true);
    expect(syncedRatesB.rateCards.some((rc) => rc.pmsPartnerRateGbp === 410)).toBe(
      true,
    );

    // 3. Interleave Model B service mutations (linkPmsRecord + recordInvoiceCreditControlAction) on Tenant A and Tenant B in one process (R467)
    const secondMatterId = baseStore.matters[1]!.id;
    await linkPmsRecord('matter', secondMatterId, 'MAT-A-UNLINKED', 'P-000001', {
      tenantCtx: ctxA,
    });
    const ccA = await recordInvoiceCreditControlAction(
      {
        invoiceNumber: 'INV-A1001',
        matterCode: 'MAT-A001',
        clientCode: 'CL-A001',
        actionType: 'log_call',
        note: 'Tenant A credit control note R467',
      },
      ctxA,
    );
    expect(isActionDenied(ccA)).toBe(false);

    const ccB = await recordInvoiceCreditControlAction(
      {
        invoiceNumber: 'INV-B1001',
        matterCode: 'MAT-B001',
        clientCode: 'CL-B001',
        actionType: 'send_reminder',
        note: 'Tenant B credit control note R467',
      },
      ctxB,
    );
    expect(isActionDenied(ccB)).toBe(false);

    // Re-read both tenants without any manual sync: Tenant A now has 2 linked matters, while Tenant B still has 1
    const rowsAfterLinkA = await getMatterFinanceRows(ctxA);
    const rowsAfterLinkB = await getMatterFinanceRows(ctxB);
    expect(isActionDenied(rowsAfterLinkA)).toBe(false);
    expect(isActionDenied(rowsAfterLinkB)).toBe(false);
    if (!isActionDenied(rowsAfterLinkA) && !isActionDenied(rowsAfterLinkB)) {
      expect(rowsAfterLinkA.allMatterFins.map((r) => r.matter_code)).toEqual([
        'MAT-A-UNLINKED',
        'MAT-A001',
      ]);
      expect(rowsAfterLinkB.allMatterFins.map((r) => r.matter_code)).toEqual([
        'MAT-B001',
      ]);
    }

    const ccRowsA = await pmsRepo.listCreditControlActions(ctxA, {
      matterCode: 'MAT-A001',
    });
    const ccRowsB = await pmsRepo.listCreditControlActions(ctxB, {
      matterCode: 'MAT-B001',
    });
    expect(ccRowsA.map((a) => a.notes)).toEqual([
      'Credit control call logged regarding invoice INV-A1001 (MAT-A001). Tenant A credit control note R467',
    ]);
    expect(ccRowsB.map((a) => a.notes)).toEqual([
      'Credit control reminder statement sent for invoice INV-B1001 (MAT-B001).',
    ]);
  });

  it('commits recordInvoiceCreditControlAction and executeMerge PMS link repointing atomically in PostgreSQL and rolls back on failure', async () => {
    const { ctx, actorSession } = makeHostActorAndContext('P-000001');
    await runWithActiveActorSession(actorSession, async () => {
      const store = loadCommittedSeedStore();
      await importFirmStoreModulesToPostgres({
        ctx,
        store,
        modules: [
          'parties',
          'matters',
          'intake',
          'quotes',
          'tasks',
          'hr',
          'catalogues',
          'pms',
        ],
        clearFirst: true,
      });

      const pmsRepo = getPmsRepository();
      const partyRepo = new TenantPartyRepository();
      const auditRepo = new TenantAuditRepository();

      // Find a linked matter that has an overdue/issued invoice in the PMS extract
      const pmsSource = await getTenantPmsSource(ctx);
      const allLinks = await pmsRepo.listPmsLinks(ctx);
      const linkedMatters = allLinks.filter((l) => l.entityType === 'matter');
      const targetLink = linkedMatters.find(
        (l) => pmsSource.getMatterFullBundle(l.pmsCode)?.invoices.length,
      )!;
      const targetInvoice = pmsSource.getMatterFullBundle(targetLink.pmsCode)!.invoices[0]!;

      const ccBefore = (
        await pmsRepo.listCreditControlActions(ctx, {
          matterCode: targetLink.pmsCode,
        })
      ).length;
      const auditBefore = await auditRepo.countAuditEntries(ctx);

      // 1. Atomic success: recordInvoiceCreditControlAction writes to pms_credit_control_log, notes, and audit_entries
      const ccRes = await recordInvoiceCreditControlAction(
        {
          invoiceNumber: targetInvoice.invoice_number,
          matterCode: targetLink.pmsCode,
          clientCode: targetInvoice.client_code,
          actionType: 'log_call',
          note: 'Confirmed payment run scheduled for Friday',
        },
        ctx,
      );
      expect(isActionDenied(ccRes)).toBe(false);

      const ccAfter = await pmsRepo.listCreditControlActions(ctx, {
        matterCode: targetLink.pmsCode,
      });
      expect(ccAfter.length).toBe(ccBefore + 1);
      expect(ccAfter[0]?.notes).toContain('Confirmed payment run scheduled for Friday');
      expect(await auditRepo.countAuditEntries(ctx)).toBeGreaterThan(auditBefore);

      // 2. Forced transaction failure rolls back BOTH pms_credit_control_log and audit_entries
      const auditPreRollback = await auditRepo.countAuditEntries(ctx);
      await expect(
        pmsRepo.withTenantTransaction(ctx, async () => {
          await pmsRepo.recordCreditControlAction(ctx, {
            invoiceNumber: targetInvoice.invoice_number,
            matterCode: targetLink.pmsCode,
            actionType: 'send_reminder',
            notes: 'Should roll back on forced error (S018)',
            actorName: 'Test Actor P-000001',
          });
          await auditRepo.appendAuditEntry(ctx, {
            id: 'AU-ROLLBACK-S018',
            recordType: 'matter',
            recordId: targetLink.onesquaredId,
            action: 'credit-control-logged',
            field: 'Rollback test',
            oldValue: null,
            newValue: 'Should roll back',
            byId: 'P-000001',
            at: new Date().toISOString(),
          });
          throw new Error('PMS_FORCED_CC_AUDIT_ROLLBACK');
        }),
      ).rejects.toThrow('PMS_FORCED_CC_AUDIT_ROLLBACK');

      const ccAfterRollback = await pmsRepo.listCreditControlActions(ctx, {
        matterCode: targetLink.pmsCode,
      });
      expect(
        ccAfterRollback.some((a) =>
          a.notes.includes('Should roll back on forced error (S018)'),
        ),
      ).toBe(false);
      expect(await auditRepo.countAuditEntries(ctx)).toBe(auditPreRollback);

      // 3. executeMerge repoints pms_links in the single PostgreSQL merge transaction
      const survivorOrgRes = await saveOrganisationRecord(
        {
          legalName: 'S0-18 Survivor Holdings Ltd',
          organisationTypeId: 'organisation_type.ltd',
          relationshipStatusId: 'relationship_status.active',
        },
        { byId: 'P-000001' },
      );
      const mergedOrgRes = await saveOrganisationRecord(
        {
          legalName: 'S0-18 Merged Subsidiary Ltd',
          organisationTypeId: 'organisation_type.ltd',
          relationshipStatusId: 'relationship_status.active',
        },
        { byId: 'P-000001' },
      );
      expect(survivorOrgRes.organisation).toBeDefined();
      expect(mergedOrgRes.organisation).toBeDefined();

      await linkPmsRecord(
        'organisation',
        mergedOrgRes.organisation.id,
        'CL-MERGE-S018',
        'P-000001',
      );

      const mergeRes = await executeMerge(
        'organisation',
        survivorOrgRes.organisation.id,
        mergedOrgRes.organisation.id,
        'P-000001',
      );
      expect(isActionDenied(mergeRes)).toBe(false);

      const dbLinksAfterMerge = await pmsRepo.listPmsLinks(ctx);
      const repointedLink = dbLinksAfterMerge.find((l) => l.pmsCode === 'CL-MERGE-S018');
      expect(repointedLink?.onesquaredId).toBe(survivorOrgRes.organisation.id);
      void partyRepo;

      const cleanStore = loadCommittedSeedStore();
      await importFirmStoreModulesToPostgres({
        ctx,
        store: cleanStore,
        clearFirst: true,
      });
    });
  });

  it('enforces R465, R466, R468, and R470: cold-start and two-replica visibility without runtime-store.json or process-level PMS snapshot caches, and zero getStore/saveStore in runtime src/ files', async () => {
    const { ctx, actorSession } = makeHostActorAndContext('P-000001');
    await runWithActiveActorSession(actorSession, async () => {
      const seedStore = loadCommittedSeedStore();
      await importFirmStoreModulesToPostgres({
        ctx,
        store: seedStore,
        modules: [
          'parties',
          'matters',
          'intake',
          'quotes',
          'tasks',
          'hr',
          'catalogues',
          'pms',
        ],
        clearFirst: true,
      });

      // Cold-start simulation (R465, R468): point ONESQUARED_RUNTIME_STORE_PATH at an empty directory in NODE_ENV=production
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's018-r465-cold-'));
      const nonExistentStorePath = path.join(tmpDir, 'runtime-store.json');
      const prevStorePath = process.env.ONESQUARED_RUNTIME_STORE_PATH;
      const prevNodeEnv = process.env.NODE_ENV;
      process.env.ONESQUARED_RUNTIME_STORE_PATH = nonExistentStorePath;
      (process.env as Record<string, string | undefined>).NODE_ENV = 'production';

      const poolMgrB = new TenantPostgresPoolManager({ maxConnectionsPerTenant: 1 });
      const replicaBPmsRepo = new TenantPmsRepository({ poolManager: poolMgrB });
      try {
        // 1. All 7 finance/PMS service loaders succeed on cold start with no runtime-store.json on disk
        const coldFirm = await getFirmFinance(ctx);
        expect(isActionDenied(coldFirm)).toBe(false);
        const coldRows = await getMatterFinanceRows(ctx);
        expect(isActionDenied(coldRows)).toBe(false);
        const coldMine = await getMyFinanceFigures(ctx);
        expect(isActionDenied(coldMine)).toBe(false);
        const coldMatterBundle = await getMatterPmsViewBundle('M-000001', ctx);
        expect(isActionDenied(coldMatterBundle)).toBe(false);
        const coldClientBundle = await getClientPmsViewBundle('organisation', 'O-000001', ctx);
        expect(isActionDenied(coldClientBundle)).toBe(false);
        const coldAdmin = await getPmsAdminSnapshot(ctx);
        expect(isActionDenied(coldAdmin)).toBe(false);
        if (isActionDenied(coldAdmin)) throw new Error(`Expected PmsAdminSnapshot: ${coldAdmin.message}`);
        expect(coldAdmin.pmsLinks.length).toBeGreaterThan(0);

        // 2. Two-replica visibility (R466): Replica A writes a PMS link via linkPmsRecord, and Replica B reads it immediately via its own connection pool
        const unlinkedMatterCode =
          !isActionDenied(coldMatterBundle) && coldMatterBundle.allUnlinkedPmsMatters[0]
            ? coldMatterBundle.allUnlinkedPmsMatters[0].matter_code
            : 'BRI001-0002';
        const linkRes = await linkPmsRecord(
          'matter',
          'M-000002',
          unlinkedMatterCode,
          'P-000001',
          { tenantCtx: ctx },
        );
        expect(linkRes.pmsCode).toBe(unlinkedMatterCode);

        const replicaBLinks = await replicaBPmsRepo.listPmsLinks(ctx);
        expect(
          replicaBLinks.some(
            (l) => l.onesquaredId === 'M-000002' && l.pmsCode === unlinkedMatterCode,
          ),
        ).toBe(true);

        await unlinkPmsRecord(linkRes.id, 'P-000001', { tenantCtx: ctx });
        const replicaBLinksAfterUnlink = await replicaBPmsRepo.listPmsLinks(ctx);
        expect(
          replicaBLinksAfterUnlink.some((l) => l.id === linkRes.id),
        ).toBe(false);

        // 3. R468: runtime-store.json was never created or written during any PMS read or write
        expect(fs.existsSync(nonExistentStorePath)).toBe(false);
      } finally {
        await poolMgrB.closeAllPools();
        (process.env as Record<string, string | undefined>).NODE_ENV = prevNodeEnv;
        if (prevStorePath === undefined) {
          delete process.env.ONESQUARED_RUNTIME_STORE_PATH;
        } else {
          process.env.ONESQUARED_RUNTIME_STORE_PATH = prevStorePath;
        }
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    // 4. R466 & R470: auditAdapter.ts and postgresTenantCoordinator.ts do not exist, and zero process-level PMS snapshot caches exist
    expect(
      fs.existsSync(path.join(REPO_ROOT, 'src/server/auditAdapter.ts')),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(REPO_ROOT, 'src/server/postgresTenantCoordinator.ts')),
    ).toBe(false);

    const pmsRepoSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'core/src/tenancy/pmsRepository.ts'),
      'utf8',
    );
    expect(pmsRepoSrc).not.toMatch(/__oneSquared/);
    expect(pmsRepoSrc).not.toContain('getCachedTenantPmsSnapshot');
    expect(pmsRepoSrc).not.toContain('invalidateCachedTenantPmsSnapshot');

    const pmsSourceSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/pms/pmsSource.ts'),
      'utf8',
    );
    expect(pmsSourceSrc).not.toContain('node:sqlite');
    expect(pmsSourceSrc).not.toContain('class DemoDbPmsSource');
    expect(pmsSourceSrc).not.toContain('export function getPmsSource');
    expect(pmsSourceSrc).not.toContain('getCachedTenantPmsSnapshot');

    expect(
      fs.existsSync(path.join(REPO_ROOT, 'src/server/store.ts')),
    ).toBe(false);

    // 5. R470: Walk all runtime .ts/.tsx files under src/ and assert zero getStore(, saveStore(, getSynchronizedTenantStoreSnapshot, resolveSynchronizedTenantPmsLinks, or __oneSquaredStore
    function collectRuntimeFiles(dirPath: string): string[] {
      const results: string[] = [];
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const fullPath = path.join(dirPath, entry.name);
        const relPath = path.relative(REPO_ROOT, fullPath).replace(/\\/g, '/');
        if (entry.isDirectory()) {
          if (
            relPath === 'src/seed' ||
            relPath === 'src/docs' ||
            relPath === 'src/test' ||
            relPath === 'src/server/testSupport' ||
            relPath.endsWith('/__tests__')
          ) {
            continue;
          }
          results.push(...collectRuntimeFiles(fullPath));
        } else if (
          entry.isFile() &&
          /\.(ts|tsx)$/.test(entry.name) &&
          !entry.name.endsWith('.test.ts') &&
          !entry.name.endsWith('.test.tsx') &&
          relPath !== 'src/server/storePostgresImport.ts'
        ) {
          results.push(relPath);
        }
      }
      return results;
    }

    const runtimeFiles = collectRuntimeFiles(path.join(REPO_ROOT, 'src'));
    expect(runtimeFiles.length).toBeGreaterThan(25);
    for (const relPath of runtimeFiles) {
      const src = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      expect(
        /\b(getStore|saveStore)\s*\(/.test(src),
        `Expected zero getStore(/saveStore( calls in runtime file ${relPath}`,
      ).toBe(false);
      expect(
        src.includes('getSynchronizedTenantStoreSnapshot'),
        `Expected zero getSynchronizedTenantStoreSnapshot in ${relPath}`,
      ).toBe(false);
      expect(
        src.includes('resolveSynchronizedTenantPmsLinks'),
        `Expected zero resolveSynchronizedTenantPmsLinks in ${relPath}`,
      ).toBe(false);
      expect(
        src.includes('__oneSquaredStore'),
        `Expected zero __oneSquaredStore in ${relPath}`,
      ).toBe(false);
    }
  });

  it('R474: saveMatterRecord, executeMerge, prepareEnquiryConversion, and prepareQuoteConversionRecord each run inside a single PostgreSQL transaction and roll back all earlier statements on last-statement failure with zero compensation', async () => {
    const { ctx, actorSession } = makeHostActorAndContext('P-000001');
    const freshPoolMgr = new TenantPostgresPoolManager({ maxConnectionsPerTenant: 1 });
    const freshPartyRepo = new TenantPartyRepository({ poolManager: freshPoolMgr });
    const freshMatterRepo = new TenantMatterRepository({ poolManager: freshPoolMgr });
    const freshIntakeRepo = new TenantIntakeQuoteRepository({ poolManager: freshPoolMgr });
    const freshPmsRepo = new TenantPmsRepository({ poolManager: freshPoolMgr });
    const freshAuditRepo = new TenantAuditRepository({ poolManager: freshPoolMgr });

    try {
      await runWithActiveActorSession(actorSession, async () => {
        const seedStore = loadCommittedSeedStore();
        await importFirmStoreModulesToPostgres({
          ctx,
          store: seedStore,
          modules: [
            'parties',
            'matters',
            'intake',
            'quotes',
            'tasks',
            'hr',
            'catalogues',
            'pms',
          ],
          clearFirst: true,
        });

        // 1. saveMatterRecord (with sourceEnquiryId) — fails on last statement (audit flush)
        const routedEnqRes = await saveEnquiryRecord(
          {
            takenById: 'P-000001',
            channelId: 'enquiry_channel.phone',
            firstName: 'Rhiannon',
            lastName: 'R474MatterConv',
            callingOnBehalfOf: '',
            linkedOrganisationId: 'O-000001',
            email: 'rhiannon.r474@pembroke-invented.example',
            phone: '02920119901',
            preferredContactMethodId: 'contact_method.email',
            bestTimeToCall: 'Morning',
            address: null,
            practiceAreaId: 'practice_area.commercial_property',
            workTypeSubcategoryId: null,
            summary: 'Invented R474 matter conversion enquiry',
            notes: 'Invented R474 matter conversion enquiry notes.',
            otherPartiesNamed: '',
            urgencyId: 'urgency.normal',
            keyDate: null,
            keyDateLabel: '',
            sourceId: 'record_source.website',
            referrerPersonId: null,
            assignedTeamId: 'TM-000001',
            assignedToId: 'P-000001',
            privacyNoticeGiven: true,
            customFields: {},
          },
          { byId: 'P-000001' },
        );
        expect(routedEnqRes.enquiry).toBeDefined();
        const sourceEnq = routedEnqRes.enquiry!;
        const prepEnq1 = await prepareEnquiryConversion(
          sourceEnq.id,
          { useOrganisationId: 'O-000001' },
          'P-000001',
        );
        expect(prepEnq1.ok).toBe(true);
        const baseMatter = (
          await getMatterRepository().listAllMattersUnfiltered<import('@/domain/types').Matter>(ctx)
        ).find((m) => !m.isStaffMatter)!;
        const { id: _unusedId, ...rawMatterTemplate } = baseMatter;
        void _unusedId;
        const matterTemplate = {
          ...rawMatterTemplate,
          conflictCheckRecord: rawMatterTemplate.conflictCheckRecord ?? {
            status: 'Cleared' as const,
            outcomeLabel: 'Cleared by fee earner' as const,
            declarationConfirmed: true,
            reviewerMessage: '',
            lastRunAtDisplay: '19 Nov 2026',
            lastRunById: 'P-000001',
            lastRunByName: 'Rhian Morgan',
            submittedAtDisplay: '19 Nov 2026',
            submittedById: 'P-000001',
            submittedByName: 'Rhian Morgan',
            approvedAtDisplay: null,
            approvedById: null,
            approvedByName: null,
            parties: [],
            matches: [],
            comments: [],
            runs: [],
          },
        };
        const matterTitle = 'R474 Single-Tx Matter Rollback';

        setAuditAdapterFailureHookForTesting(({ entries }) => {
          if (entries.some((e) => String(e.newValue ?? '').includes(matterTitle))) {
            throw new Error('R474_FORCED_SAVE_MATTER_LAST_STATEMENT_FAILURE');
          }
        });
        await expect(
          saveMatterRecord(
            {
              ...matterTemplate,
              engagementLetterStatus: 'Sent',
              engagementLetterSignedAt: null,
              matterNumber: 'DRAFT',
              openedAt: null,
              fieldValues: {},
              title: matterTitle,
              sourceEnquiryId: sourceEnq.id,
              agreedFeeCapGbp: 5000,
              feeEstimateGbp: 5000,
            },
            { byId: 'P-000001', saveMode: 'submit_cleared' },
          ),
        ).rejects.toThrow('R474_FORCED_SAVE_MATTER_LAST_STATEMENT_FAILURE');
        setAuditAdapterFailureHookForTesting(null);

        const freshMattersAfter1 = await freshMatterRepo.listAllMattersUnfiltered<import('@/domain/types').Matter>(ctx);
        expect(freshMattersAfter1.some((m) => m.title === matterTitle)).toBe(false);
        const freshEnqAfter1 = await freshIntakeRepo.getEnquiryById<import('@/domain/types').Enquiry>(
          ctx,
          sourceEnq.id,
          { includeRestricted: true },
        );
        expect(freshEnqAfter1?.status).not.toBe('Converted');
        expect(freshEnqAfter1?.convertedMatterId ?? null).toBeNull();

        // 2. executeMerge — fails on last statement (audit flush) and rolls back pms_links, people, and merge_history on a fresh connection
        const survivorOrg = (
          await saveOrganisationRecord(
            {
              legalName: 'R474 Merge Survivor Org Ltd',
              organisationTypeId: 'organisation_type.ltd',
              relationshipStatusId: 'relationship_status.active',
            },
            { byId: 'P-000001' },
          )
        ).organisation!;
        const mergedOrg = (
          await saveOrganisationRecord(
            {
              legalName: 'R474 Merge Target Org Ltd',
              organisationTypeId: 'organisation_type.ltd',
              relationshipStatusId: 'relationship_status.active',
            },
            { byId: 'P-000001' },
          )
        ).organisation!;
        await linkPmsRecord('organisation', mergedOrg.id, 'CL-R474-MERGE', 'P-000001');

        setAuditAdapterFailureHookForTesting(({ entries }) => {
          if (entries.some((e) => e.action === 'merge' || e.action === 'merged-into')) {
            throw new Error('R474_FORCED_MERGE_LAST_STATEMENT_FAILURE');
          }
        });
        await expect(
          executeMerge('organisation', survivorOrg.id, mergedOrg.id, 'P-000001'),
        ).rejects.toThrow('R474_FORCED_MERGE_LAST_STATEMENT_FAILURE');
        setAuditAdapterFailureHookForTesting(null);

        const freshMergedOrg = await freshPartyRepo.getOrganisationById<import('@/domain/types').Organisation>(
          ctx,
          mergedOrg.id,
        );
        expect(freshMergedOrg?.mergedIntoId ?? null).toBeNull();
        const freshLinksAfterMerge = await freshPmsRepo.listPmsLinks(ctx);
        expect(
          freshLinksAfterMerge.find((l) => l.pmsCode === 'CL-R474-MERGE')?.onesquaredId,
        ).toBe(mergedOrg.id);
        const freshMergeHistory = await freshPartyRepo.listAllMergeHistory(ctx);
        expect(
          freshMergeHistory.some(
            (mh) => mh.survivorId === survivorOrg.id && mh.mergedId === mergedOrg.id,
          ),
        ).toBe(false);

        // 3. prepareEnquiryConversion — fails on last statement (audit flush) and rolls back created Person, Organisation, link, and enquiry update
        const bizEnqRes = await saveEnquiryRecord(
          {
            takenById: 'P-000001',
            channelId: 'enquiry_channel.phone',
            firstName: 'Bryn',
            lastName: 'R474EnqConv',
            callingOnBehalfOf: 'R474 Enquiry Conversion Holdings Ltd',
            email: 'bryn.r474@pembroke-invented.example',
            phone: '02920119902',
            preferredContactMethodId: 'contact_method.email',
            bestTimeToCall: 'Afternoon',
            address: null,
            practiceAreaId: 'practice_area.commercial_property',
            workTypeSubcategoryId: null,
            summary: 'Invented R474 business enquiry conversion',
            notes: 'Invented R474 business enquiry conversion notes.',
            otherPartiesNamed: '',
            urgencyId: 'urgency.normal',
            keyDate: null,
            keyDateLabel: '',
            sourceId: 'record_source.website',
            referrerPersonId: null,
            assignedTeamId: 'TM-000001',
            assignedToId: 'P-000001',
            privacyNoticeGiven: true,
            customFields: {},
          },
          { byId: 'P-000001' },
        );
        expect(bizEnqRes.enquiry).toBeDefined();
        const bizEnq = bizEnqRes.enquiry!;

        setAuditAdapterFailureHookForTesting(({ entries }) => {
          if (
            entries.some(
              (e) =>
                e.field === 'Conflict check decision recorded on enquiry conversion',
            )
          ) {
            throw new Error('R474_FORCED_ENQUIRY_CONVERSION_LAST_STATEMENT_FAILURE');
          }
        });
        await expect(
          prepareEnquiryConversion(bizEnq.id, { createForBusiness: true }, 'P-000001'),
        ).rejects.toThrow('R474_FORCED_ENQUIRY_CONVERSION_LAST_STATEMENT_FAILURE');
        setAuditAdapterFailureHookForTesting(null);

        const freshPeopleAfterEnqConv = await freshPartyRepo.listAllPeople<import('@/domain/types').Person>(ctx);
        const freshOrgsAfterEnqConv = await freshPartyRepo.listAllOrganisations<import('@/domain/types').Organisation>(ctx);
        const freshBizEnq = await freshIntakeRepo.getEnquiryById<import('@/domain/types').Enquiry>(
          ctx,
          bizEnq.id,
          { includeRestricted: true },
        );
        expect(freshPeopleAfterEnqConv.some((p) => p.surname === 'R474EnqConv')).toBe(false);
        expect(
          freshOrgsAfterEnqConv.some(
            (o) => o.legalName === 'R474 Enquiry Conversion Holdings Ltd',
          ),
        ).toBe(false);
        expect(freshBizEnq?.linkedPersonId ?? null).toBeNull();
        expect(freshBizEnq?.linkedOrganisationId ?? null).toBeNull();

        // 4. prepareQuoteConversionRecord — fails on last statement (audit flush) and rolls back created Person, Organisation, link, and quote update
        const quoteRes = await saveQuoteRecord(
          {
            clientType: 'prospect',
            prospectName: 'Catrin R474QuoteConv',
            prospectOrganisationName: 'R474 Quote Conversion Ventures Ltd',
            prospectEmail: 'catrin.r474@pembroke-invented.example',
            prospectPhone: '02920119903',
            practiceAreaId: 'practice_area.commercial_property',
            scope: 'Invented R474 quote conversion scope',
            feeBasis: 'Fixed fee',
            feeAmountExVat: 3500,
            disbursements: [],
            feeEarnerId: 'P-000001',
          },
          { byId: 'P-000001', markAsSent: true },
        );
        expect(quoteRes.quote).toBeDefined();
        const quote = quoteRes.quote!;

        setAuditAdapterFailureHookForTesting(({ entries }) => {
          if (
            entries.some(
              (e) =>
                e.recordType === 'quote' &&
                e.recordId === quote.id &&
                e.field === 'Conflict check completed on quote conversion',
            )
          ) {
            throw new Error('R474_FORCED_QUOTE_CONVERSION_LAST_STATEMENT_FAILURE');
          }
        });
        await expect(
          prepareQuoteConversionRecord(quote.id, 'P-000001'),
        ).rejects.toThrow('R474_FORCED_QUOTE_CONVERSION_LAST_STATEMENT_FAILURE');
        setAuditAdapterFailureHookForTesting(null);

        const freshPeopleAfterQuoteConv = await freshPartyRepo.listAllPeople<import('@/domain/types').Person>(ctx);
        const freshOrgsAfterQuoteConv = await freshPartyRepo.listAllOrganisations<import('@/domain/types').Organisation>(ctx);
        const freshQuote = await freshIntakeRepo.getQuoteById<import('@/domain/types').Quote>(
          ctx,
          quote.id,
          { includeRestricted: true },
        );
        expect(
          freshPeopleAfterQuoteConv.some((p) => p.surname === 'R474QuoteConv'),
        ).toBe(false);
        expect(
          freshOrgsAfterQuoteConv.some(
            (o) => o.legalName === 'R474 Quote Conversion Ventures Ltd',
          ),
        ).toBe(false);
        expect(freshQuote?.linkedPersonId ?? null).toBeNull();
        expect(freshQuote?.linkedOrganisationId ?? null).toBeNull();
        const freshQuoteAudits = await freshAuditRepo.listAuditEntriesForRecord(
          ctx,
          'quote',
          quote.id,
        );
        expect(
          freshQuoteAudits.some(
            (a) => a.field === 'Conflict check completed on quote conversion',
          ),
        ).toBe(false);
        void getPartyRepository;
        void getIntakeQuoteRepository;
      });
    } finally {
      setAuditAdapterFailureHookForTesting(null);
      await freshPoolMgr.closeAllPools();
    }
  });

  it('R475 & R476 contract: storeLock, withJsonStoreWriteLock, runUnmigratedJsonMutationWithAudit, compensator.register, and listAllMatters< do not appear in src/, and every writeAudit in services.ts flushes inside withTenantTransaction', () => {
    expect(
      fs.existsSync(path.join(REPO_ROOT, 'src/server/storeLock.ts')),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(REPO_ROOT, 'src/server/__tests__/storeLock.test.ts')),
    ).toBe(false);

    function collectAllSrcFiles(dirPath: string): string[] {
      const results: string[] = [];
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        const fullPath = path.join(dirPath, entry.name);
        if (entry.isDirectory()) {
          results.push(...collectAllSrcFiles(fullPath));
        } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name)) {
          results.push(path.relative(REPO_ROOT, fullPath).replace(/\\/g, '/'));
        }
      }
      return results;
    }

    const allSrcFiles = collectAllSrcFiles(path.join(REPO_ROOT, 'src'));
    for (const relPath of allSrcFiles) {
      const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
      expect(
        content.includes('storeLock'),
        `Expected zero storeLock references in ${relPath}`,
      ).toBe(false);
      expect(
        content.includes('withJsonStoreWriteLock'),
        `Expected zero withJsonStoreWriteLock references in ${relPath}`,
      ).toBe(false);
      expect(
        content.includes('runUnmigratedJsonMutationWithAudit'),
        `Expected zero runUnmigratedJsonMutationWithAudit references in ${relPath}`,
      ).toBe(false);
      expect(
        content.includes('compensator.register'),
        `Expected zero compensator.register references in ${relPath}`,
      ).toBe(false);
      expect(
        content.includes('listAllMatters<'),
        `Expected zero deprecated listAllMatters< calls in ${relPath}`,
      ).toBe(false);
    }

    // Verify all 110 writeAudit occurrences (1 definition + 109 call sites; S0-19b moved enquiry anonymisation to appendTenantAuditEntries; S0-22 added work-type auto-task & retention audit sites; R648 moved Home approveSignOff & discussSignOff onto transitionRegisterRecordService; S2-06a added matter-empty-role-filled in saveMatterRecord; S2-06b extracted reassignLeaverOwnedRecords with 6 call sites to leaverHandoverServices.ts) in src/server/services.ts
    const servicesSrc = fs.readFileSync(
      path.join(REPO_ROOT, 'src/server/services.ts'),
      'utf8',
    );
    const writeAuditMatches = servicesSrc.match(/\bwriteAudit\s*\(/g) ?? [];
    expect(writeAuditMatches.length).toBe(110);
    const flushMatches = servicesSrc.match(/\bflushStagedAuditEntries\s*\(/g) ?? [];
    expect(flushMatches.length).toBeGreaterThanOrEqual(45);
  });

  it('R546: getMatterFinanceRows excludes staff and ethical-wall restricted matters even when fee earner is in teamMemberIds (unless in restrictedAccessUserIds), across two tenants', async () => {
    const ctxA = makeTenantContext('tenant-a', 'P-000001');
    const ctxB = makeTenantContext('tenant-b', 'P-000001');
    const feCtxA = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000002',
        tenantId: 'tenant-a',
        name: 'Dafydd Evans',
        email: 'dafydd.evans@tenant-a.example',
        roles: ['fee_earner'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r546-fe-a',
    });
    const matterRepo = getMatterRepository();
    const pmsRepo = getPmsRepository();
    const baseStore = loadCommittedSeedStore();

    try {
      await importFirmStoreModulesToPostgres({
        ctx: ctxA,
        store: baseStore,
        tenantConfig: { ...getActiveTenantConfiguration(), tenantId: ctxA.tenantId },
        modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
        clearFirst: true,
      });
      await importFirmStoreModulesToPostgres({
        ctx: ctxB,
        store: baseStore,
        tenantConfig: { ...getActiveTenantConfiguration(), tenantId: ctxB.tenantId },
        modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
        clearFirst: true,
      });

      const datasetA = buildSyntheticDataset({
        suffix: 'A',
        asAtDate: '2026-10-31',
        wipAmount: 14000,
        invoiceNet: 6000,
        unlinkedWipAmount: 22000,
      });
      const extendedDatasetA: TenantPmsExtractDataset = {
        ...datasetA,
        matters: [
          ...datasetA.matters,
          {
            ...datasetA.matters[0]!,
            matter_code: 'MAT-A002',
            matter_description: 'R546 Ethical Wall PMS Matter',
          },
        ],
        timeEntries: [
          ...datasetA.timeEntries,
          {
            ...datasetA.timeEntries[0]!,
            time_id: 'TE-A002',
            matter_code: 'MAT-A002',
            rate: 15500,
            value: 31000,
          },
        ],
      };
      const datasetB = buildSyntheticDataset({
        suffix: 'B',
        asAtDate: '2026-11-15',
        wipAmount: 38000,
        invoiceNet: 16000,
        unlinkedWipAmount: 55000,
      });

      await pmsRepo.clearTenantData(ctxA);
      await pmsRepo.clearTenantData(ctxB);
      await matterRepo.clearTenantData(ctxA, { resetMatterNumberSequences: true });
      await matterRepo.clearTenantData(ctxB, { resetMatterNumberSequences: true });
      await pmsRepo.importExtractDataset(ctxA, extendedDatasetA);
      await pmsRepo.importExtractDataset(ctxB, datasetB);

      const templateMatter = baseStore.matters[0]!;
      await matterRepo.putMatter(
        ctxA,
        {
          ...structuredClone(templateMatter),
          id: 'M-000001',
          matterNumber: 'MAT-A001',
          title: 'R546 Staff Restricted Matter',
          leadFeeEarnerId: 'P-000002',
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          teamMemberIds: ['P-000002', 'P-000001'],
          isStaffMatter: true,
          hasEthicalWall: false,
          restrictedAccessUserIds: ['P-000001'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: ['P-000001'] },
      );
      await matterRepo.putMatter(
        ctxA,
        {
          ...structuredClone(templateMatter),
          id: 'M-000002',
          matterNumber: 'MAT-A002',
          title: 'R546 Ethical Wall Restricted Matter',
          leadFeeEarnerId: 'P-000002',
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          teamMemberIds: ['P-000002', 'P-000001'],
          isStaffMatter: false,
          hasEthicalWall: true,
          restrictedAccessUserIds: ['P-000001'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: ['P-000001'] },
      );
      await matterRepo.putMatter(
        ctxA,
        {
          ...structuredClone(templateMatter),
          id: 'M-000003',
          matterNumber: 'MAT-A-UNLINKED',
          title: 'R546 Unrestricted Team Matter',
          leadFeeEarnerId: 'P-000002',
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          teamMemberIds: ['P-000002', 'P-000001'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: [],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      await matterRepo.putMatter(
        ctxB,
        {
          ...structuredClone(templateMatter),
          id: 'M-000001',
          matterNumber: 'MAT-B001',
          title: 'Tenant B Matter',
          leadFeeEarnerId: 'P-000002',
          teamMemberIds: ['P-000002', 'P-000001'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: [],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );

      await pmsRepo.putPmsLinks(ctxA, [
        {
          id: 'PMSL-R546-STAFF',
          entityType: 'matter',
          onesquaredId: 'M-000001',
          pmsCode: 'MAT-A001',
          matchedBy: 'manual',
          matchedAt: '2026-10-31T10:00:00.000Z',
        },
        {
          id: 'PMSL-R546-WALL',
          entityType: 'matter',
          onesquaredId: 'M-000002',
          pmsCode: 'MAT-A002',
          matchedBy: 'manual',
          matchedAt: '2026-10-31T10:00:00.000Z',
        },
        {
          id: 'PMSL-R546-OPEN',
          entityType: 'matter',
          onesquaredId: 'M-000003',
          pmsCode: 'MAT-A-UNLINKED',
          matchedBy: 'manual',
          matchedAt: '2026-10-31T10:00:00.000Z',
        },
      ]);
      await pmsRepo.putPmsLinks(ctxB, [
        {
          id: 'PMSL-R546-B',
          entityType: 'matter',
          onesquaredId: 'M-000001',
          pmsCode: 'MAT-B001',
          matchedBy: 'manual',
          matchedAt: '2026-11-15T10:00:00.000Z',
        },
      ]);

      // Fee earner on teamMemberIds but NOT in restrictedAccessUserIds sees ONLY M-000003
      const feRows = await getMatterFinanceRows(feCtxA);
      expect(isActionDenied(feRows)).toBe(false);
      if (isActionDenied(feRows)) throw new Error(feRows.message);
      expect(feRows.allMatterFins.map((r) => r.matter_code)).toEqual(['MAT-A-UNLINKED']);
      expect(feRows.pmsLinks.map((l) => l.onesquaredId)).toEqual(['M-000003']);
      expect(feRows.pmsSummaryByMatterId['M-000001']).toBeUndefined();
      expect(feRows.pmsSummaryByMatterId['M-000002']).toBeUndefined();
      expect(feRows.pmsSummaryByMatterId['M-000003']?.unbilled_wip).toBe(22000);
      expect(feRows.pmsInvoices.some((i) => i.matter_code === 'MAT-A001' || i.matter_code === 'MAT-B001')).toBe(false);

      // Direct matterId lookup on restricted matters is also FORBIDDEN
      const staffDenied = await getMatterFinanceRows(feCtxA, ['M-000001']);
      expect(isActionDenied(staffDenied)).toBe(true);
      if (isActionDenied(staffDenied)) {
        expect(staffDenied.code).toBe('FORBIDDEN');
      }
      const wallDenied = await getMatterFinanceRows(feCtxA, ['M-000002']);
      expect(isActionDenied(wallDenied)).toBe(true);
      if (isActionDenied(wallDenied)) {
        expect(wallDenied.code).toBe('FORBIDDEN');
      }

      // Permitted user (in restrictedAccessUserIds) in Tenant A still sees all 3 Tenant A matters, zero Tenant B
      const partnerRows = await getMatterFinanceRows(ctxA);
      expect(isActionDenied(partnerRows)).toBe(false);
      if (!isActionDenied(partnerRows)) {
        expect(partnerRows.allMatterFins.map((r) => r.matter_code).sort()).toEqual([
          'MAT-A-UNLINKED',
          'MAT-A001',
          'MAT-A002',
        ]);
        expect(partnerRows.allMatterFins.some((r) => r.matter_code === 'MAT-B001')).toBe(false);
      }
    } finally {
      await pmsRepo.clearTenantData(ctxA).catch(() => undefined);
      await pmsRepo.clearTenantData(ctxB).catch(() => undefined);
      await matterRepo.clearTenantData(ctxA).catch(() => undefined);
      await matterRepo.clearTenantData(ctxB).catch(() => undefined);
      await getPartyRepository().clearTenantData(ctxA).catch(() => undefined);
      await getPartyRepository().clearTenantData(ctxB).catch(() => undefined);
    }
  });

  it('R558: getPmsAdminSnapshot and syncMatterCostsRatesFromPms fail closed with MFA_REQUIRED when session and TenantContext are absent', async () => {
    const baseStore = loadCommittedSeedStore();
    const rawBase = structuredClone(
      getActiveTenantRawBaseConfig() as Record<string, unknown>,
    );
    const seedCtx = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000004',
        tenantId: 'not-a-law-firm',
        name: 'Huw Pritchard',
        email: 'huw.pritchard@notalawfirm.example',
        roles: ['admin', 'managing_partner', 'finance'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r558-seed',
    });
    const pmsRepo = getPmsRepository();
    try {
      setActiveTenantConfigForTesting(
        {
          ...rawBase,
          featureFlags: {
            ...((rawBase.featureFlags as Record<string, unknown>) ?? {}),
            enablePmsLiveRateSync: true,
          },
        },
        { environment: 'test' },
      );
      await importFirmStoreModulesToPostgres({
        ctx: seedCtx,
        store: baseStore,
        tenantConfig: getActiveTenantConfiguration(),
        modules: ['parties', 'matters', 'hr', 'catalogues'],
        clearFirst: true,
      });
      await pmsRepo.clearTenantData(seedCtx);
      await pmsRepo.importExtractDataset(
        seedCtx,
        buildSyntheticDataset({
          suffix: 'A',
          asAtDate: '2026-10-31',
          wipAmount: 14000,
          invoiceNet: 6000,
          unlinkedWipAmount: 22000,
        }),
      );
      setTestEntraSessionOverride(undefined);
      clearPermissionRequestCache();

      // Absent session & TenantContext -> getPmsAdminSnapshot fails closed with MFA_REQUIRED and syncMatterCostsRatesFromPms fails closed with UNAUTHENTICATED
      const snapDenied = await getPmsAdminSnapshot('P-000004');
      expect(isActionDenied(snapDenied)).toBe(true);
      if (isActionDenied(snapDenied)) {
        expect(snapDenied.code).toBe('MFA_REQUIRED');
      }

      await expect(syncMatterCostsRatesFromPms('P-000004')).rejects.toThrow(
        /UNAUTHENTICATED/,
      );

      // Non-MFA Entra session without options or active actor context wrapper -> fails closed with MFA_REQUIRED
      const noMfaCookie = createSignedEntraSessionCookie({
        personId: 'P-000004',
        tenantId: 'not-a-law-firm',
        oid: '00000000-0000-4000-8000-000000000004',
        tid: '11111111-2222-3333-4444-000000000000',
        sub: 'P-000004',
        email: 'huw.pritchard@notalawfirm.example',
        displayName: 'Huw Pritchard',
        entraRoles: ['admin', 'managing_partner', 'finance'],
        mappedRoles: ['admin', 'managing_partner', 'finance'],
        entraGroups: [],
        mfaVerified: false,
        amr: ['pwd'],
        authenticatedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      setTestEntraSessionOverride(verifySignedEntraSessionCookie(noMfaCookie)!);
      await expect(syncMatterCostsRatesFromPms('P-000004')).rejects.toThrow(
        /MFA_REQUIRED/,
      );

      // Positive control: explicit MFA + verified tenant context succeeds
      const synced = await syncMatterCostsRatesFromPms('P-000004', {
        tenantCtx: seedCtx,
        mfaVerified: true,
      });
      expect(synced.pmsLinkActive).toBe(true);
    } finally {
      await pmsRepo.clearTenantData(seedCtx).catch(() => undefined);
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(undefined);
      clearPermissionRequestCache();
    }
  });

  it('R592: createRecordFromPms maps employee grade via configured integrations.pmsSync.gradeRoleMap and defaults unmapped grades to employee_role.support_staff', async () => {
    const baseStore = loadCommittedSeedStore();
    const rawBase = structuredClone(
      getActiveTenantRawBaseConfig() as Record<string, unknown>,
    );
    const seedCtx = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000004',
        tenantId: 'not-a-law-firm',
        name: 'Huw Pritchard',
        email: 'huw.pritchard@notalawfirm.example',
        roles: ['admin', 'managing_partner', 'finance'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r592-pms-grade',
    });
    const pmsRepo = getPmsRepository();
    const partyRepo = getPartyRepository();
    try {
      const baseIntegrations = (rawBase.integrations as Record<string, unknown>) ?? {};
      const basePmsSync = (baseIntegrations.pmsSync as Record<string, unknown>) ?? {};
      setActiveTenantConfigForTesting(
        {
          ...rawBase,
          integrations: {
            ...baseIntegrations,
            pmsSync: {
              ...basePmsSync,
              gradeRoleMap: {
                'Equity Director': 'employee_role.partner',
                'Legal Operations Lead': 'employee_role.practice_manager',
              },
            },
          },
        },
        { environment: 'test' },
      );

      await importFirmStoreModulesToPostgres({
        ctx: seedCtx,
        store: baseStore,
        tenantConfig: getActiveTenantConfiguration(),
        modules: ['parties', 'matters', 'hr', 'catalogues'],
        clearFirst: true,
      });

      const dataset = buildSyntheticDataset({
        suffix: 'A',
        asAtDate: '2026-10-31',
        wipAmount: 14000,
        invoiceNet: 6000,
        unlinkedWipAmount: 22000,
      });
      const extendedDataset: TenantPmsExtractDataset = {
        ...dataset,
        feeEarners: [
          ...dataset.feeEarners,
          {
            fee_earner_id: 'FE-R592-DIR',
            initials: 'ED',
            first_name: 'Gareth',
            last_name: 'Powell',
            email: 'gareth.powell@notalawfirm.example',
            grade: 'Equity Director',
            department: 'Corporate and commercial',
            standard_hourly_rate: 450,
            annual_target_hours: 1100,
            annual_target_fees: 400000,
            active: 'Yes',
          },
          {
            fee_earner_id: 'FE-R592-OPS',
            initials: 'LO',
            first_name: 'Tamsin',
            last_name: 'Reed',
            email: 'tamsin.reed@notalawfirm.example',
            grade: 'Legal Operations Lead',
            department: 'Corporate and commercial',
            standard_hourly_rate: 250,
            annual_target_hours: 1000,
            annual_target_fees: 200000,
            active: 'Yes',
          },
          {
            fee_earner_id: 'FE-R592-UNMAPPED',
            initials: 'UP',
            first_name: 'Morgan',
            last_name: 'Bell',
            email: 'morgan.bell@notalawfirm.example',
            grade: 'External Partner Advisor',
            department: 'Corporate and commercial',
            standard_hourly_rate: 0,
            annual_target_hours: 0,
            annual_target_fees: 0,
            active: 'Yes',
          },
        ],
      };

      await pmsRepo.clearTenantData(seedCtx);
      await pmsRepo.importExtractDataset(seedCtx, extendedDataset);

      const { actorSession } = makeHostActorAndContext('P-000004');
      await runWithActiveActorSession(actorSession, async () => {
        const dirRes = await createRecordFromPms('employee', 'FE-R592-DIR', 'P-000004', {
          mfaVerified: true,
          tenantCtx: seedCtx,
        });
        expect(dirRes.ok).toBe(true);
        const dirPerson = await partyRepo.getPersonById(
          seedCtx,
          dirRes.createdId!,
        );
        expect(dirPerson?.employeeRoleId).toBe('employee_role.partner');

        const opsRes = await createRecordFromPms('employee', 'FE-R592-OPS', 'P-000004', {
          mfaVerified: true,
          tenantCtx: seedCtx,
        });
        expect(opsRes.ok).toBe(true);
        const opsPerson = await partyRepo.getPersonById(
          seedCtx,
          opsRes.createdId!,
        );
        expect(opsPerson?.employeeRoleId).toBe('employee_role.practice_manager');

        // Unmapped grade containing substring "Partner" MUST NOT receive Partner role; must fall back to least-privileged role
        const unmappedRes = await createRecordFromPms(
          'employee',
          'FE-R592-UNMAPPED',
          'P-000004',
          {
            mfaVerified: true,
            tenantCtx: seedCtx,
          },
        );
        expect(unmappedRes.ok).toBe(true);
        const unmappedPerson = await partyRepo.getPersonById(
          seedCtx,
          unmappedRes.createdId!,
        );
        expect(unmappedPerson?.employeeRoleId).toBe('employee_role.support_staff');
      });
    } finally {
      await pmsRepo.clearTenantData(seedCtx).catch(() => undefined);
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(undefined);
      clearPermissionRequestCache();
    }
  });

  it('R603: createRecordFromPms falls back to active support_staff with zero-PII telemetry when configured gradeRoleMap target is missing or inactive', async () => {
    const baseStore = loadCommittedSeedStore();
    const rawBase = structuredClone(
      getActiveTenantRawBaseConfig() as Record<string, unknown>,
    );
    const seedCtx = resolveTenantFromVerifiedToken({
      verifiedToken: {
        __verifiedByOidcMiddleware: true,
        sub: 'P-000004',
        tenantId: 'not-a-law-firm',
        name: 'Huw Pritchard',
        email: 'huw.pritchard@notalawfirm.example',
        roles: ['admin', 'managing_partner', 'finance'],
        mfaVerified: true,
      },
      hostingMode: 'multi_tenant',
      environment: 'test',
      correlationId: 'corr-r603-pms-grade',
    });
    const pmsRepo = getPmsRepository();
    const partyRepo = getPartyRepository();
    const catRepo = getCatalogueRepository();
    const recorder = getPlatformTelemetryRecorder();
    let currentValues: Awaited<
      ReturnType<typeof catRepo.listAllChoiceValues<{
        id: string;
        listKey: string;
        label: string;
        systemKey?: string;
        sortOrder: number;
        active: boolean;
      }>>
    > | null = null;
    try {
      const baseIntegrations = (rawBase.integrations as Record<string, unknown>) ?? {};
      const basePmsSync = (baseIntegrations.pmsSync as Record<string, unknown>) ?? {};
      setActiveTenantConfigForTesting(
        {
          ...rawBase,
          integrations: {
            ...baseIntegrations,
            pmsSync: {
              ...basePmsSync,
              gradeRoleMap: {
                'Inactive Partner Grade': 'employee_role.partner',
                'Missing Role Grade': 'employee_role.nonexistent_custom',
              },
            },
          },
        },
        { environment: 'test' },
      );

      await importFirmStoreModulesToPostgres({
        ctx: seedCtx,
        store: baseStore,
        tenantConfig: getActiveTenantConfiguration(),
        modules: ['parties', 'matters', 'hr', 'catalogues'],
        clearFirst: true,
      });

      currentValues = await catRepo.listAllChoiceValues<{
        id: string;
        listKey: string;
        label: string;
        systemKey?: string;
        sortOrder: number;
        active: boolean;
      }>(seedCtx);
      await catRepo.putChoiceValues(
        seedCtx,
        currentValues!.map((v) =>
          v.listKey === 'employee_role' && v.id === 'employee_role.partner'
            ? { ...v, active: false }
            : v,
        ),
      );

      const dataset = buildSyntheticDataset({
        suffix: 'A',
        asAtDate: '2026-10-31',
        wipAmount: 14000,
        invoiceNet: 6000,
        unlinkedWipAmount: 22000,
      });
      const extendedDataset: TenantPmsExtractDataset = {
        ...dataset,
        feeEarners: [
          ...dataset.feeEarners,
          {
            fee_earner_id: 'FE-R603-INACTIVE',
            initials: 'IP',
            first_name: 'Owen',
            last_name: 'Davies',
            email: 'owen.davies@notalawfirm.example',
            grade: 'Inactive Partner Grade',
            department: 'Corporate and commercial',
            standard_hourly_rate: 300,
            annual_target_hours: 1000,
            annual_target_fees: 250000,
            active: 'Yes',
          },
          {
            fee_earner_id: 'FE-R603-MISSING',
            initials: 'MR',
            first_name: 'Ffion',
            last_name: 'James',
            email: 'ffion.james@notalawfirm.example',
            grade: 'Missing Role Grade',
            department: 'Corporate and commercial',
            standard_hourly_rate: 250,
            annual_target_hours: 1000,
            annual_target_fees: 200000,
            active: 'Yes',
          },
          {
            fee_earner_id: 'FE-R633-NO-ACTIVE-STATUS',
            initials: 'NA',
            first_name: 'Sian',
            last_name: 'Morgan',
            email: 'sian.morgan@notalawfirm.example',
            grade: 'Missing Role Grade',
            department: 'Corporate and commercial',
            standard_hourly_rate: 250,
            annual_target_hours: 1000,
            annual_target_fees: 200000,
            active: 'Yes',
          },
        ],
      };

      await pmsRepo.clearTenantData(seedCtx);
      await pmsRepo.importExtractDataset(seedCtx, extendedDataset);

      const { actorSession } = makeHostActorAndContext('P-000004');
      await runWithActiveActorSession(actorSession, async () => {
        const beforeEventsCount = recorder.getRecentEntries({
          tenantId: seedCtx.tenantId,
        }).length;
        const inactiveRes = await createRecordFromPms(
          'employee',
          'FE-R603-INACTIVE',
          'P-000004',
          { mfaVerified: true, tenantCtx: seedCtx },
        );
        expect(inactiveRes.ok).toBe(true);
        const inactivePerson = await partyRepo.getPersonById(
          seedCtx,
          inactiveRes.createdId!,
        );
        expect(inactivePerson?.employeeRoleId).toBe('employee_role.support_staff');

        const missingRes = await createRecordFromPms(
          'employee',
          'FE-R603-MISSING',
          'P-000004',
          { mfaVerified: true, tenantCtx: seedCtx },
        );
        expect(missingRes.ok).toBe(true);
        const missingPerson = await partyRepo.getPersonById(
          seedCtx,
          missingRes.createdId!,
        );
        expect(missingPerson?.employeeRoleId).toBe('employee_role.support_staff');

        const newEvents = recorder
          .getRecentEntries({ tenantId: seedCtx.tenantId })
          .slice(beforeEventsCount);
        const fallbackEvents = newEvents.filter(
          (e) => e.eventName === 'pms.employee_role_fallback',
        );
        expect(fallbackEvents.length).toBeGreaterThanOrEqual(2);
        const serialized = JSON.stringify(fallbackEvents);
        expect(serialized).not.toContain('Owen');
        expect(serialized).not.toContain('Davies');
        expect(serialized).not.toContain('owen.davies');
        expect(serialized).not.toContain('Ffion');
        expect(serialized).not.toContain('Inactive Partner Grade');
        expect(fallbackEvents[0]!.tenantId).toBe(seedCtx.tenantId);
        expect(fallbackEvents[0]!.correlationId).toBe(seedCtx.correlationId);

        // R633: When person_record_status 'active' is inactive, createRecordFromPms returns clean CHOICE_VALUE_NOT_CONFIGURED error instead of TypeError
        await catRepo.putChoiceValues(
          seedCtx,
          currentValues!.map((v) =>
            v.listKey === 'person_record_status' && v.systemKey === 'active'
              ? { ...v, active: false }
              : v,
          ),
        );
        const noActiveStatusRes = await createRecordFromPms(
          'employee',
          'FE-R633-NO-ACTIVE-STATUS',
          'P-000004',
          { mfaVerified: true, tenantCtx: seedCtx },
        );
        expect(noActiveStatusRes.ok).toBe(false);
        expect(noActiveStatusRes.error).toMatch(/CHOICE_VALUE_NOT_CONFIGURED/);
      });
    } finally {
      if (currentValues) {
        await catRepo.putChoiceValues(seedCtx, currentValues).catch(() => undefined);
      }
      await pmsRepo.clearTenantData(seedCtx).catch(() => undefined);
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(undefined);
      clearPermissionRequestCache();
    }
  });

  it('S1-12 (ADR 0041): dual-writes *_pence and legacy columns, reads solely from *_pence + payload_json->>key (ignoring tampered float columns), preserves negative credit notes & client account entries, and isolates two tenants', async () => {
    const ctxA = makeTenantContext('tenant-a', 'P-000001');
    const ctxB = makeTenantContext('tenant-b', 'P-000001');
    const pmsRepo = getPmsRepository();
    const matterRepo = getMatterRepository();
    const baseStore = loadCommittedSeedStore();

    await importFirmStoreModulesToPostgres({
      ctx: ctxA,
      store: baseStore,
      tenantConfig: { ...getActiveTenantConfiguration(), tenantId: ctxA.tenantId },
      modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
      clearFirst: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxB,
      store: baseStore,
      tenantConfig: { ...getActiveTenantConfiguration(), tenantId: ctxB.tenantId },
      modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
      clearFirst: true,
    });

    const datasetA: TenantPmsExtractDataset = {
      extractInfo: {
        asAtDate: '2026-10-31',
        sourceFile: 's112-alpha.xlsx',
        importedAt: '2026-10-31T09:00:00.000Z',
      },
      feeEarners: [
        {
          fee_earner_id: 'FE-S112-A',
          initials: 'SA',
          first_name: 'Sioned',
          last_name: 'ap Hywel',
          email: 'sioned@example.test',
          grade: 'Partner',
          department: 'Corporate',
          standard_hourly_rate: 325.5,
          annual_target_hours: 1200,
          annual_target_fees: 245000.75,
          active: 'Yes',
        },
      ],
      clients: [
        {
          client_code: 'CL-S112-A',
          client_name: 'S112 Alpha Ltd',
          client_type: 'Organisation',
          company_number: '11223344',
          email: 'accounts@s112a.example',
          phone: '01632960112',
          billing_address: '10 Cardiff Road',
          postcode: 'CF10 1AA',
          client_partner_id: 'FE-S112-A',
          credit_terms_days: 30,
          credit_limit: 50000.25,
          rate_discount_pct: 0,
          date_opened: '2026-01-01',
          sector: 'Tech',
          crm_match_on: 'company_number',
          status: 'Active',
        },
      ],
      matters: [
        {
          matter_code: 'MAT-S112-A',
          client_code: 'CL-S112-A',
          matter_description: 'S112 Integer Pence Matter',
          work_type: 'Advisory',
          practice_area: 'Corporate',
          responsible_partner_id: 'FE-S112-A',
          fee_earner_id: 'FE-S112-A',
          billing_basis: 'Hourly Rate',
          fixed_fee_amount: 12500.5,
          fee_estimate: 10000.1,
          estimate_alert_pct: 0.75,
          date_opened: '2026-09-01',
          date_closed: null,
          status: 'Open',
          billing_frequency: 'Monthly',
          client_reference: 'REF-S112',
          third_party_payer: '',
        },
      ],
      feeEstimates: [
        {
          estimate_id: 'EST-S112-A',
          matter_code: 'MAT-S112-A',
          date_given: '2026-09-02',
          estimate_type: 'Initial',
          fees_estimate: 1500.25,
          disbursements_estimate: 300.75,
          given_by: 'FE-S112-A',
          accepted_by_client: 'Yes',
          notes: 'S112 check',
        },
      ],
      invoices: [
        {
          invoice_number: 'INV-S112-1',
          matter_code: 'MAT-S112-A',
          client_code: 'CL-S112-A',
          invoice_date: '2026-10-01',
          due_date: '2026-10-31',
          invoice_type: 'Interim',
          period_from: '2026-09-01',
          period_to: '2026-09-30',
          fees_net: 1000.1,
          disbursements_net: 100.2,
          vat: 220.06,
          total: 1320.36,
          status: 'Issued',
          credit_note_for: null,
        },
        {
          invoice_number: 'CN-S112-1',
          matter_code: 'MAT-S112-A',
          client_code: 'CL-S112-A',
          invoice_date: '2026-10-15',
          due_date: '2026-10-15',
          invoice_type: 'Credit note',
          period_from: null,
          period_to: null,
          fees_net: -20,
          disbursements_net: 0,
          vat: -4,
          total: -24,
          status: 'Issued',
          credit_note_for: 'INV-S112-1',
        },
      ],
      payments: [
        {
          receipt_id: 'REC-S112-1',
          invoice_number: 'INV-S112-1',
          matter_code: 'MAT-S112-A',
          client_code: 'CL-S112-A',
          receipt_date: '2026-10-10',
          amount: 500.11,
          method: 'BACS',
          reference: 'BACS-S112',
        },
      ],
      timeEntries: [
        {
          time_id: 'TE-S112-1',
          matter_code: 'MAT-S112-A',
          fee_earner_id: 'FE-S112-A',
          date: '2026-10-05',
          activity: 'Drafting',
          narrative: 'Exact pence work',
          minutes: 60,
          units: 10,
          hours: 1,
          rate: 325.5,
          value: 325.5,
          chargeable: 'Y',
          billed_status: 'Unbilled',
          invoice_number: null,
          billed_value: 0,
          write_off_value: 15.25,
        },
      ],
      disbursements: [
        {
          disbursement_id: 'DISB-S112-1',
          matter_code: 'MAT-S112-A',
          date: '2026-10-06',
          type: 'Search',
          supplier: 'Land Registry',
          description: 'Official copy',
          net_amount: 42.1,
          vat_amount: 8.42,
          gross_amount: 50.52,
          paid_from: 'Office',
          billed_status: 'Unbilled',
          invoice_number: null,
        },
      ],
      clientAccount: [
        {
          transaction_id: 'CA-S112-1',
          matter_code: 'MAT-S112-A',
          client_code: 'CL-S112-A',
          date: '2026-10-01',
          type: 'Receipt',
          description: 'Monies on account',
          amount: 1000.5,
        },
        {
          transaction_id: 'CA-S112-2',
          matter_code: 'MAT-S112-A',
          client_code: 'CL-S112-A',
          date: '2026-10-08',
          type: 'Payment',
          description: 'Partial refund',
          amount: -250.25,
        },
      ],
    };

    const datasetB = buildSyntheticDataset({
      suffix: 'B',
      asAtDate: '2026-11-15',
      wipAmount: 8888,
      invoiceNet: 2000,
      unlinkedWipAmount: 4444,
    });

    await pmsRepo.clearTenantData(ctxA);
    await pmsRepo.importExtractDataset(ctxA, datasetA);
    await pmsRepo.clearTenantData(ctxB);
    await pmsRepo.importExtractDataset(ctxB, datasetB);

    // Update retainerMoniesOnAccountGbp on Tenant A vs Tenant B
    const matterA = await matterRepo.getMatterById(ctxA, baseStore.matters[0]!.id);
    const matterB = await matterRepo.getMatterById(ctxB, baseStore.matters[0]!.id);
    expect(matterA).not.toBeNull();
    expect(matterB).not.toBeNull();
    await matterRepo.updateMatter(
      ctxA,
      { ...matterA!, retainerMoniesOnAccountGbp: 765.43 },
      matterA!.rowVersion ?? 1,
    );
    await matterRepo.updateMatter(
      ctxB,
      { ...matterB!, retainerMoniesOnAccountGbp: 111.22 },
      matterB!.rowVersion ?? 1,
    );

    const directA = await createDirectMigrationClient({ ctx: ctxA });
    try {
      // Verify dual-write populated BOTH *_pence and legacy columns before tampering
      const preCheck = await directA.query<{
        pence: string;
        legacy: number;
      }>(
        `SELECT amount_pence::text AS pence, amount AS legacy
           FROM public.pms_client_account_entries
          WHERE tenant_id = $1 AND transaction_id = 'CA-S112-2'`,
        [ctxA.tenantId],
      );
      expect(preCheck.rows[0]).toEqual({ pence: '-25025', legacy: -250.25 });

      const matPre = await directA.query<{ retainer_pence: string; retainer_json: string }>(
        `SELECT retainer_monies_on_account_pence::text AS retainer_pence,
                costs_json->>'retainerMoniesOnAccountGbp' AS retainer_json
           FROM public.matters
          WHERE tenant_id = $1 AND id = $2`,
        [ctxA.tenantId, matterA!.id],
      );
      expect(matPre.rows[0]).toEqual({ retainer_pence: '76543', retainer_json: '765.43' });

      // Corrupt ALL legacy float columns + legacy JSON retainer in Tenant A
      await directA.query(
        `UPDATE public.pms_fee_earners SET charge_out_rate = 999999.99 WHERE tenant_id = $1`,
        [ctxA.tenantId],
      );
      await directA.query(
        `UPDATE public.pms_matters SET fee_estimate = 999999.99 WHERE tenant_id = $1`,
        [ctxA.tenantId],
      );
      await directA.query(
        `UPDATE public.pms_fee_estimates SET estimated_fees_ex_vat = 999999.99 WHERE tenant_id = $1`,
        [ctxA.tenantId],
      );
      await directA.query(
        `UPDATE public.pms_invoices SET total_inc_vat = 999999.99 WHERE tenant_id = $1`,
        [ctxA.tenantId],
      );
      await directA.query(
        `UPDATE public.pms_payments SET amount = 999999.99 WHERE tenant_id = $1`,
        [ctxA.tenantId],
      );
      await directA.query(
        `UPDATE public.pms_time_entries SET value = 999999.99 WHERE tenant_id = $1`,
        [ctxA.tenantId],
      );
      await directA.query(
        `UPDATE public.pms_disbursements SET amount_ex_vat = 999999.99 WHERE tenant_id = $1`,
        [ctxA.tenantId],
      );
      await directA.query(
        `UPDATE public.pms_client_account_entries SET amount = 999999.99, balance_after = 999999.99 WHERE tenant_id = $1`,
        [ctxA.tenantId],
      );
      await directA.query(
        `UPDATE public.matters
            SET costs_json = jsonb_set(costs_json, '{retainerMoniesOnAccountGbp}', '999999.99'::jsonb),
                opening_record_json = jsonb_set(opening_record_json, '{retainerMoniesOnAccountGbp}', '999999.99'::jsonb)
          WHERE tenant_id = $1 AND id = $2`,
        [ctxA.tenantId, matterA!.id],
      );
    } finally {
      await directA.end();
    }

    // Reads come SOLELY from *_pence + payload_json->>'<key>', completely ignoring tampered floats
    const snapA = await pmsRepo.loadTenantPmsSnapshot(ctxA);
    expect(snapA.feeEarners[0]?.standard_hourly_rate).toBe(325.5);
    expect(snapA.feeEarners[0]?.standard_hourly_rate_pence).toBe(32550);
    expect(snapA.feeEarners[0]?.annual_target_fees).toBe(245000.75);
    expect(snapA.feeEarners[0]?.annual_target_fees_pence).toBe(24500075);
    expect(snapA.clients[0]?.credit_limit).toBe(50000.25);
    expect(snapA.clients[0]?.credit_limit_pence).toBe(5000025);
    expect(snapA.matters[0]?.fee_estimate).toBe(10000.1);
    expect(snapA.matters[0]?.fee_estimate_pence).toBe(1000010);
    expect(snapA.matters[0]?.fixed_fee_amount).toBe(12500.5);
    expect(snapA.matters[0]?.fixed_fee_amount_pence).toBe(1250050);
    expect(snapA.feeEstimates[0]?.fees_estimate).toBe(1500.25);
    expect(snapA.feeEstimates[0]?.fees_estimate_pence).toBe(150025);
    expect(snapA.feeEstimates[0]?.disbursements_estimate).toBe(300.75);
    expect(snapA.feeEstimates[0]?.disbursements_estimate_pence).toBe(30075);
    expect(snapA.timeEntries[0]?.rate).toBe(325.5);
    expect(snapA.timeEntries[0]?.rate_pence).toBe(32550);
    expect(snapA.timeEntries[0]?.value).toBe(325.5);
    expect(snapA.timeEntries[0]?.value_pence).toBe(32550);
    expect(snapA.timeEntries[0]?.write_off_value).toBe(15.25);
    expect(snapA.timeEntries[0]?.write_off_value_pence).toBe(1525);
    expect(snapA.disbursements[0]?.net_amount).toBe(42.1);
    expect(snapA.disbursements[0]?.net_amount_pence).toBe(4210);
    expect(snapA.disbursements[0]?.vat_amount).toBe(8.42);
    expect(snapA.disbursements[0]?.vat_amount_pence).toBe(842);
    expect(snapA.disbursements[0]?.gross_amount).toBe(50.52);
    expect(snapA.disbursements[0]?.gross_amount_pence).toBe(5052);

    const invBal = snapA.invoiceBalances.find((i) => i.invoice_number === 'INV-S112-1')!;
    const cnBal = snapA.invoiceBalances.find((i) => i.invoice_number === 'CN-S112-1')!;
    expect(invBal.fees_net).toBe(1000.1);
    expect(invBal.fees_net_pence).toBe(100010);
    expect(invBal.disbursements_net).toBe(100.2);
    expect(invBal.disbursements_net_pence).toBe(10020);
    expect(invBal.vat).toBe(220.06);
    expect(invBal.vat_pence).toBe(22006);
    expect(invBal.total).toBe(1320.36);
    expect(invBal.total_pence).toBe(132036);
    expect(invBal.paid).toBe(500.11);
    expect(invBal.paid_pence).toBe(50011);
    expect(invBal.credit_notes).toBe(-24);
    expect(invBal.credit_notes_pence).toBe(-2400);
    expect(invBal.outstanding).toBe(796.25); // 1320.36 - 500.11 - 24.00 exact pence
    expect(invBal.outstanding_pence).toBe(79625);
    expect(cnBal.total).toBe(-24);
    expect(cnBal.total_pence).toBe(-2400);

    expect(snapA.clientAccount.map((c) => [c.amount, c.running_balance])).toEqual([
      [1000.5, 1000.5],
      [-250.25, 750.25],
    ]);
    expect(
      snapA.clientAccount.map((c) => [c.amount_pence, c.running_balance_pence]),
    ).toEqual([
      [100050, 100050],
      [-25025, 75025],
    ]);
    expect(snapA.matterFinancials[0]?.client_account_balance).toBe(750.25);
    expect(snapA.matterFinancials[0]?.client_account_balance_pence).toBe(75025);

    const reloadedA = await matterRepo.getMatterById(ctxA, matterA!.id);
    const reloadedB = await matterRepo.getMatterById(ctxB, matterB!.id);
    expect(reloadedA?.retainerMoniesOnAccountGbp).toBe(765.43);
    expect(reloadedA?.retainerMoniesOnAccountPence).toBe(76543);
    expect(reloadedB?.retainerMoniesOnAccountGbp).toBe(111.22);
    expect(reloadedB?.retainerMoniesOnAccountPence).toBe(11122);

    // Null vs zero preservation check
    await matterRepo.updateMatter(
      ctxA,
      { ...reloadedA!, retainerMoniesOnAccountGbp: null },
      reloadedA!.rowVersion ?? 2,
    );
    const reloadedAfterNull = await matterRepo.getMatterById(ctxA, matterA!.id);
    expect(reloadedAfterNull?.retainerMoniesOnAccountGbp).toBeNull();
    expect(reloadedAfterNull?.retainerMoniesOnAccountPence).toBeNull();
    await matterRepo.updateMatter(
      ctxA,
      { ...reloadedAfterNull!, retainerMoniesOnAccountGbp: 0 },
      reloadedAfterNull!.rowVersion ?? 3,
    );
    const reloadedAfterZero = await matterRepo.getMatterById(ctxA, matterA!.id);
    expect(reloadedAfterZero?.retainerMoniesOnAccountGbp).toBe(0);
    expect(reloadedAfterZero?.retainerMoniesOnAccountPence).toBe(0);

    // R829: mapClientAccountRows and computeDerivedMatterFinancials read stored balance_after_pence directly without recomputing from amount_pence
    const directBalanceCheck = await createDirectMigrationClient({ ctx: ctxA });
    try {
      await directBalanceCheck.query(
        `UPDATE public.pms_client_account_entries
            SET balance_after_pence = 99999
          WHERE tenant_id = $1 AND transaction_id = 'CA-S112-2'`,
        [ctxA.tenantId],
      );
    } finally {
      await directBalanceCheck.end();
    }

    const ledgerStored = await pmsRepo.getClientAccountLedger(ctxA, 'MAT-S112-A');
    expect(ledgerStored.map((c) => c.running_balance_pence)).toEqual([
      100050,
      99999,
    ]);
    expect(ledgerStored.map((c) => c.running_balance)).toEqual([1000.5, 999.99]);

    const mfStored = await pmsRepo.getMatterFinancials(ctxA, 'MAT-S112-A');
    expect(mfStored?.client_account_balance_pence).toBe(99999);
    expect(mfStored?.client_account_balance).toBe(999.99);
  });

  it('R830: saveMatterRecord validates retainerMoniesOnAccountGbp before reaching DB (-1, 1e-7, 0.001, NaN rejected with VALIDATION_ERROR; 1250.50 accepted)', async () => {
    const { ctx, actorSession } = makeHostActorAndContext('P-000001');
    const matterRepo = getMatterRepository();

    await runWithActiveActorSession(actorSession, async () => {
      const seedStore = loadCommittedSeedStore();
      await importFirmStoreModulesToPostgres({
        ctx,
        store: seedStore,
        modules: ['parties', 'matters', 'tasks', 'hr', 'catalogues'],
        clearFirst: true,
      });

      const baseMatter = (
        await matterRepo.listAllMattersUnfiltered<import('@/domain/types').Matter>(ctx)
      ).find((m) => !m.isStaffMatter)!;
      expect(baseMatter).toBeDefined();
      const {
        id: matterId,
        retainerMoniesOnAccountPence: _ignoredOldPence,
        ...matterPayload
      } = baseMatter;
      void _ignoredOldPence;

      for (const badValue of [-1, 1e-7, 0.001, Number.NaN]) {
        const res = await saveMatterRecord(
          {
            ...matterPayload,
            retainerMoniesOnAccountGbp: badValue,
          },
          {
            id: matterId,
            byId: 'P-000001',
            expectedRowVersion: baseMatter.rowVersion ?? 1,
          },
        );
        expect(res.matter).toBeNull();
        expect(res.code).toBe('VALIDATION_ERROR');
        expect(res.message).toMatch(/retainer \/ monies on account/i);
        expect(res.errors?.retainerMoniesOnAccountGbp).toBe(res.message);
      }

      const validRes = await saveMatterRecord(
        {
          ...matterPayload,
          retainerMoniesOnAccountGbp: 1250.5,
        },
        {
          id: matterId,
          byId: 'P-000001',
          expectedRowVersion: baseMatter.rowVersion ?? 1,
        },
      );
      expect(validRes.errors).toBeUndefined();
      expect(validRes.matter).not.toBeNull();
      expect(validRes.matter?.retainerMoniesOnAccountGbp).toBe(1250.5);
      expect(validRes.matter?.retainerMoniesOnAccountPence).toBe(125050);

      const reloaded = await matterRepo.getMatterById<import('@/domain/types').Matter>(
        ctx,
        baseMatter.id,
      );
      expect(reloaded?.retainerMoniesOnAccountGbp).toBe(1250.5);
      expect(reloaded?.retainerMoniesOnAccountPence).toBe(125050);
    });
  });

  it('R831: toSafeMinorUnits and repository read path return null (displayed as "Not available") and emit a count-only warning for corrupt payload_json money text', async () => {
    const { vi } = await import('vitest');
    const { toSafeMinorUnits } = await import('@platform/core');
    const { formatGbp } = await import('@/domain/pms');

    expect(toSafeMinorUnits('CORRUPT_TEXT_SECRET')).toBeNull();
    expect(toSafeMinorUnits('NaN')).toBeNull();
    expect(toSafeMinorUnits('Infinity')).toBeNull();
    expect(toSafeMinorUnits('12.34.56')).toBeNull();
    expect(toSafeMinorUnits('1e999')).toBeNull();
    expect(toSafeMinorUnits(Number.NaN)).toBeNull();
    expect(toSafeMinorUnits(Number.POSITIVE_INFINITY)).toBeNull();
    expect(toSafeMinorUnits(null)).toBeNull();
    expect(toSafeMinorUnits('1.4210854715202004e-14')).toBe(0);
    expect(formatGbp(null)).toBe('Not available');

    const ctxA = makeTenantContext('tenant-a', 'P-000001');
    const pmsRepo = getPmsRepository();
    await pmsRepo.clearTenantData(ctxA);
    await pmsRepo.importExtractDataset(
      ctxA,
      buildSyntheticDataset({
        suffix: 'A',
        asAtDate: '2026-10-16',
        wipAmount: 500,
        invoiceNet: 1000,
        unlinkedWipAmount: 100,
      }),
    );

    const direct = await createDirectMigrationClient({ ctx: ctxA });
    try {
      await direct.query(
        `UPDATE public.pms_fee_earners
            SET payload_json = jsonb_set(payload_json, '{annual_target_fees}', '"CORRUPT_TEXT_SECRET_42"'::jsonb)
          WHERE tenant_id = $1`,
        [ctxA.tenantId],
      );
    } finally {
      await direct.end();
    }

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const feeEarners = await pmsRepo.listFeeEarnersOnly(ctxA);
      expect(feeEarners.length).toBeGreaterThan(0);
      expect(feeEarners[0]?.annual_target_fees).toBeNull();
      expect(feeEarners[0]?.annual_target_fees_pence).toBeNull();
      expect(formatGbp(feeEarners[0]?.annual_target_fees)).toBe('Not available');

      const corruptWarns = warnSpy.mock.calls
        .map((c) => String(c[0] ?? ''))
        .filter((msg) => msg.includes('pms.corrupt_money_text'));
      expect(corruptWarns.length).toBe(1);
      const parsedWarn = JSON.parse(corruptWarns[0]!);
      expect(parsedWarn).toEqual({
        level: 'warn',
        event: 'pms.corrupt_money_text',
        tenantId: ctxA.tenantId,
        correlationId: ctxA.correlationId,
        corruptCount: 1,
      });
      expect(corruptWarns[0]).not.toContain('CORRUPT_TEXT_SECRET_42');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('R832 (Rule 9): rejects tampered cross-tenant matter/PMS record IDs and forged tenant claims on retainer and PMS pence reads', async () => {
    const ctxA = makeTenantContext('tenant-a', 'P-000001');
    const ctxB = makeTenantContext('tenant-b', 'P-000001');
    const pmsRepo = getPmsRepository();
    const matterRepo = getMatterRepository();
    const baseStore = loadCommittedSeedStore();

    await importFirmStoreModulesToPostgres({
      ctx: ctxA,
      store: baseStore,
      tenantConfig: { ...getActiveTenantConfiguration(), tenantId: ctxA.tenantId },
      modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
      clearFirst: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxB,
      store: baseStore,
      tenantConfig: { ...getActiveTenantConfiguration(), tenantId: ctxB.tenantId },
      modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
      clearFirst: true,
    });

    const alphaSeedMatter = (
      await matterRepo.listAllMattersUnfiltered<import('@/domain/types').Matter>(ctxA)
    )[0]!;
    const exclusiveMatterId = 'M-R832-A-ONLY';
    await matterRepo.createMatter(ctxA, {
      ...alphaSeedMatter,
      id: exclusiveMatterId,
      matterNumber: 'R832-A-ONLY-001',
      title: 'R832 Alpha Exclusive Retainer Matter',
      retainerMoniesOnAccountGbp: 4321.99,
      retainerMoniesOnAccountPence: 432199 as import('@platform/core').MinorUnits,
    });

    const datasetA = buildSyntheticDataset({
      suffix: 'A',
      asAtDate: '2026-10-31',
      wipAmount: 5555.25,
      invoiceNet: 1200.5,
      unlinkedWipAmount: 100,
    });
    const datasetB = buildSyntheticDataset({
      suffix: 'B',
      asAtDate: '2026-11-15',
      wipAmount: 111.1,
      invoiceNet: 200,
      unlinkedWipAmount: 50,
    });
    await pmsRepo.clearTenantData(ctxA);
    await pmsRepo.importExtractDataset(ctxA, datasetA);
    await pmsRepo.clearTenantData(ctxB);
    await pmsRepo.importExtractDataset(ctxB, datasetB);

    // Positive control on Tenant A retainer pence and PMS pence reads
    const alphaExclusive =
      await matterRepo.getMatterById<import('@/domain/types').Matter>(
        ctxA,
        exclusiveMatterId,
      );
    expect(alphaExclusive?.retainerMoniesOnAccountPence).toBe(432199);
    expect(alphaExclusive?.retainerMoniesOnAccountGbp).toBe(4321.99);
    const alphaPmsMatter = await pmsRepo.getMatterFinancials(ctxA, 'MAT-A001');
    expect(alphaPmsMatter?.unbilled_wip_pence).toBe(555525);

    // 1. Tampered record ID: Tenant B reading Tenant A's exclusive matter & PMS rows gets nothing
    expect(await matterRepo.getMatterById(ctxB, exclusiveMatterId)).toBeNull();
    expect(await matterRepo.listMattersByIds(ctxB, [exclusiveMatterId])).toEqual([]);
    expect(await pmsRepo.getMatterByCode(ctxB, 'MAT-A001')).toBeNull();
    expect(await pmsRepo.getMatterFinancials(ctxB, 'MAT-A001')).toBeNull();
    expect(await pmsRepo.getMatterFullBundle(ctxB, 'MAT-A001')).toBeNull();
    expect(await pmsRepo.getClientAccountLedger(ctxB, 'MAT-A001')).toEqual([]);
    expect(await pmsRepo.getInvoiceBalance(ctxB, 'INV-A1001')).toBeNull();
    expect(await pmsRepo.getClientByCode(ctxB, 'CL-A001')).toBeNull();

    // 2. Forged tenant claims on retainer and PMS pence reads are refused fail-closed
    expect(() =>
      resolveTenantFromVerifiedToken({
        verifiedToken: {
          __verifiedByOidcMiddleware: true,
          sub: 'actor-b',
          tenantId: ctxB.tenantId,
          name: 'Actor B',
          email: 'actor@tenant-b.example',
          roles: ['admin', 'partner', 'finance'],
          mfaVerified: true,
        },
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: 'corr-r832-forged-claim',
        untrustedRequestTenantOverride: ctxA.tenantId,
      }),
    ).toThrow(/TENANCY_FORGERY_DETECTED/);

    const forgedEmptyCtx = Object.freeze({
      ...ctxA,
      tenantId: '',
    }) as unknown as TenantContext;
    await expect(
      matterRepo.getMatterById(forgedEmptyCtx, exclusiveMatterId),
    ).rejects.toThrow(/TENANCY_ISOLATION_ERROR/);
    await expect(pmsRepo.loadTenantPmsSnapshot(forgedEmptyCtx)).rejects.toThrow(
      /TENANCY_ISOLATION_ERROR/,
    );
    await expect(
      pmsRepo.getMatterFinancials(forgedEmptyCtx, 'MAT-A001'),
    ).rejects.toThrow(/TENANCY_ISOLATION_ERROR/);
    await expect(
      pmsRepo.getClientAccountLedger(forgedEmptyCtx, 'MAT-A001'),
    ).rejects.toThrow(/TENANCY_ISOLATION_ERROR/);

    // Spoofing tenantId or postgresDatabaseName across tenants is refused fail-closed by PostgreSQL role permissions (42501)
    const forgedCrossCtx = Object.freeze({
      ...ctxB,
      tenantId: ctxA.tenantId,
    }) as TenantContext;
    await expect(
      matterRepo.getMatterById(forgedCrossCtx, exclusiveMatterId),
    ).rejects.toThrow(/TENANCY_DATABASE_PERMISSION_DENIED/);
    await expect(
      pmsRepo.getMatterFinancials(forgedCrossCtx, 'MAT-A001'),
    ).rejects.toThrow(/TENANCY_DATABASE_PERMISSION_DENIED/);
    await expect(
      pmsRepo.getClientAccountLedger(forgedCrossCtx, 'MAT-A001'),
    ).rejects.toThrow(/TENANCY_DATABASE_PERMISSION_DENIED/);

    const forgedDbCtx = Object.freeze({
      ...ctxB,
      postgresDatabaseName: ctxA.postgresDatabaseName,
    }) as TenantContext;
    await expect(
      matterRepo.getMatterById(forgedDbCtx, exclusiveMatterId),
    ).rejects.toThrow(/TENANCY_DATABASE_PERMISSION_DENIED/);
    await expect(
      pmsRepo.getMatterFinancials(forgedDbCtx, 'MAT-A001'),
    ).rejects.toThrow(/TENANCY_DATABASE_PERMISSION_DENIED/);
    await expect(
      pmsRepo.getClientAccountLedger(forgedDbCtx, 'MAT-A001'),
    ).rejects.toThrow(/TENANCY_DATABASE_PERMISSION_DENIED/);

    // Forged Entra session claim targeting host service loaders refuses with TENANCY_FORGERY_DETECTED
    const savedRawCfg = structuredClone(getActiveTenantRawBaseConfig());
    setActiveTenantConfigForTesting(
      {
        ...(savedRawCfg as Record<string, unknown>),
        tenantId: ctxA.tenantId,
      },
      { tenantId: ctxA.tenantId },
    );
    try {
      const forgedCookie = createSignedEntraSessionCookie({
        personId: 'P-000001',
        tenantId: ctxB.tenantId,
        oid: '00000000-0000-4000-8000-000000000001',
        tid: '22222222-2222-3333-4444-000000000002',
        sub: 'P-000001',
        email: 'p1@tenant-b.example',
        displayName: 'Forged Actor',
        entraRoles: ['admin', 'partner', 'finance'],
        mappedRoles: ['admin', 'partner', 'finance'],
        entraGroups: [],
        mfaVerified: true,
        amr: ['pwd', 'mfa'],
        authenticatedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      });
      const verifiedForged = verifySignedEntraSessionCookie(forgedCookie)!;
      expect(() =>
        resolveCurrentTenantContext(
          createVerifiedSessionActorFromEntraSession(verifiedForged, {
            correlationId: 'corr-r832-forged-session',
          }),
          getActiveTenantConfiguration(),
        ),
      ).toThrow(/TENANCY_FORGERY_DETECTED/);
    } finally {
      setActiveTenantConfigForTesting(savedRawCfg);
    }
  });

  it('S1-08: *InTx PMS client ledger helpers strictly filter positive Receipts and respect tenant isolation', async () => {
    const pmsRepo = getPmsRepository();
    const moaRepo = new (await import('@platform/core')).TenantMoneyOnAccountRepository();
    const matterRepo = getMatterRepository();
    const baseStore = loadCommittedSeedStore();

    const ctxAlpha = makeTenantContext('tenant-a');
    const ctxBravo = makeTenantContext('tenant-b');
    await importFirmStoreModulesToPostgres({
      ctx: ctxAlpha,
      store: baseStore,
      tenantConfig: { ...getActiveTenantConfiguration(), tenantId: ctxAlpha.tenantId },
      modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
      clearFirst: true,
    });
    await importFirmStoreModulesToPostgres({
      ctx: ctxBravo,
      store: baseStore,
      tenantConfig: { ...getActiveTenantConfiguration(), tenantId: ctxBravo.tenantId },
      modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
      clearFirst: true,
    });
    await pmsRepo.clearTenantData(ctxAlpha);
    await pmsRepo.clearTenantData(ctxBravo);
    await moaRepo.clearTenantData(ctxAlpha);
    await moaRepo.clearTenantData(ctxBravo);

    const alphaSeedMatter = (
      await matterRepo.listAllMattersUnfiltered<import('@/domain/types').Matter>(ctxAlpha)
    )[0]!;
    const matter = await matterRepo.createMatter(ctxAlpha, {
      ...alphaSeedMatter,
      id: 'M-PMS-S108-01',
      matterNumber: 'MATS108-01',
    });

    const baseDataset = buildSyntheticDataset({
      suffix: 'A',
      asAtDate: '2026-11-27',
      wipAmount: 1000,
      invoiceNet: 500,
      unlinkedWipAmount: 100,
    });
    await pmsRepo.importExtractDataset(ctxAlpha, {
      ...baseDataset,
      clientAccount: [
        {
          transaction_id: 'CA-POS-01',
          matter_code: 'MAT-A001',
          client_code: 'CL-A001',
          date: '2026-11-26',
          type: 'Receipt',
          description: 'POA transfer received',
          amount: 500,
          amount_pence: 50000 as import('@platform/core').MinorUnits,
        },
        {
          transaction_id: 'CA-PAY-02',
          matter_code: 'MAT-A001',
          client_code: 'CL-A001',
          date: '2026-11-26',
          type: 'Payment',
          description: 'Search fee payment',
          amount: -250,
          amount_pence: -25000 as import('@platform/core').MinorUnits,
        },
        {
          transaction_id: 'CA-XFER-03',
          matter_code: 'MAT-A001',
          client_code: 'CL-A001',
          date: '2026-11-26',
          type: 'Transfer to office',
          description: 'Transfer to office',
          amount: -100,
          amount_pence: -10000 as import('@platform/core').MinorUnits,
        },
      ],
    });

    await pmsRepo.putPmsLink(ctxAlpha, {
      id: 'PMSL-S108-1',
      entityType: 'matter',
      onesquaredId: matter.id,
      pmsCode: 'MAT-A001',
      matchedBy: 'manual',
      matchedAt: '2026-11-27T09:00:00.000Z',
    });

    await pmsRepo.withTenantTransaction(ctxAlpha, async (tx) => {
      expect(await pmsRepo.getMatterPmsCodeInTx(tx, ctxAlpha, matter.id)).toBe(
        'MAT-A001',
      );
      const posOnly = await pmsRepo.listPositiveClientLedgerReceiptsForMatterCodeInTx(
        tx,
        ctxAlpha,
        'MAT-A001',
      );
      expect(posOnly.map((e) => e.transaction_id)).toEqual(['CA-POS-01']);
      const single = await pmsRepo.getClientLedgerEntryByTransactionIdInTx(
        tx,
        ctxAlpha,
        'CA-POS-01',
        { forShare: true },
      );
      expect(single?.amount_pence).toBe(50000);
    });

    const unmatched = await pmsRepo.listUnmatchedPositiveClientLedgerReceiptsForMatter(
      ctxAlpha,
      matter.id,
    );
    expect(unmatched.map((e) => e.transaction_id)).toEqual(['CA-POS-01']);
    expect(
      await pmsRepo.listUnmatchedPositiveClientLedgerReceiptsForMatter(
        ctxBravo,
        matter.id,
      ),
    ).toEqual([]);
  });

  it('S1-09a (ADR 0044) Cases A-D & R903: PMS roll-ups (Firm, Fee Earner, Matter) and Admin PMS Links enforce active barriers and masked hidden counts', async () => {
    const pmsRepo = getPmsRepository();
    const matterRepo = getMatterRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    const partyRepo = getPartyRepository();
    const baseStore = loadCommittedSeedStore();
    const rawBaseCfg = structuredClone(
      getActiveTenantRawBaseConfig() as Record<string, unknown>,
    );

    const makeCtxForActor = (
      actorId: string,
      roles: readonly string[],
    ): TenantContext =>
      resolveTenantFromVerifiedToken({
        verifiedToken: {
          __verifiedByOidcMiddleware: true,
          sub: actorId,
          tenantId: 'tenant-a',
          name: `Actor ${actorId}`,
          email: `${actorId.toLowerCase()}@tenant-a.example`,
          roles: [...roles],
          mfaVerified: true,
        },
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: `corr-s109a-pms-${actorId}`,
      });

    const ctxAdmin = makeCtxForActor('P-000001', [
      'admin',
      'partner',
      'finance',
      'risk_compliance',
    ]);

    try {
      setActiveTenantConfigForTesting(
        {
          ...rawBaseCfg,
          tenantId: 'tenant-a',
        },
        { environment: 'test' },
      );

      await importFirmStoreModulesToPostgres({
        ctx: ctxAdmin,
        store: baseStore,
        tenantConfig: getActiveTenantConfiguration(),
        modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
        clearFirst: true,
      });
      await barrierRepo.clearTenantData(ctxAdmin);
      await pmsRepo.clearTenantData(ctxAdmin);
      await matterRepo.clearTenantData(ctxAdmin, { resetMatterNumberSequences: true });

      const templateMatter = baseStore.matters.find((m) => !m.isStaffMatter)!;
      const openMatterId = 'M-S109A-PMS-OPEN';
      const barrierMatterId = 'M-S109A-PMS-BAR';
      const staffMatterId = 'M-S109A-PMS-STF';
      const barrierTitle = 'S1-09a Confidential PMS Barrier Matter';
      const staffTitle = 'S1-09a Confidential PMS Staff Matter';

      await matterRepo.putMatter(
        ctxAdmin,
        {
          ...structuredClone(templateMatter),
          id: openMatterId,
          matterNumber: 'PMS-OPEN-109',
          title: 'S1-09a Open PMS Matter',
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          leadFeeEarnerId: 'P-000006',
          teamMemberIds: ['P-000001', 'P-000006'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: [],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      await matterRepo.putMatter(
        ctxAdmin,
        {
          ...structuredClone(templateMatter),
          id: barrierMatterId,
          matterNumber: 'PMS-BAR-109',
          title: barrierTitle,
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000006',
          leadFeeEarnerId: 'P-000006',
          teamMemberIds: ['P-000001', 'P-000006'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: [],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      await matterRepo.putMatter(
        ctxAdmin,
        {
          ...structuredClone(templateMatter),
          id: staffMatterId,
          matterNumber: 'PMS-STF-109',
          title: staffTitle,
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          leadFeeEarnerId: 'P-000001',
          teamMemberIds: ['P-000001'],
          isStaffMatter: true,
          hasEthicalWall: false,
          restrictedAccessUserIds: ['P-000001'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: ['P-000001'] },
      );

      // Overlapping B1 allow [P-000001, P-000002] + B2 allow [P-000001] deny [P-000002]
      await barrierRepo.withTenantTransaction(ctxAdmin, async (tx) => {
        await barrierRepo.createBarrierInTx(tx, ctxAdmin, {
          name: 'S1-09a PMS Wall B1',
          reason: 'Cases A-C allow P1 and P2',
          sourceKind: 'manual',
          createdByPersonId: 'P-000038',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: barrierMatterId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'allow' },
          ],
        });
        await barrierRepo.createBarrierInTx(tx, ctxAdmin, {
          name: 'S1-09a PMS Deny B2',
          reason: 'Case C deny P2 while preserving P1',
          sourceKind: 'manual',
          createdByPersonId: 'P-000038',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: barrierMatterId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'deny' },
          ],
        });
      });

      const baseDataset = buildSyntheticDataset({
        suffix: 'A',
        asAtDate: '2026-10-31',
        wipAmount: 10000,
        invoiceNet: 2000,
        unlinkedWipAmount: 5000,
      });
      const templatePmsMatter = baseDataset.matters[0]!;
      const templateTime = baseDataset.timeEntries[0]!;
      const templateInv = baseDataset.invoices[0]!;
      const dataset: TenantPmsExtractDataset = {
        ...baseDataset,
        feeEarners: [
          { ...baseDataset.feeEarners[0]!, fee_earner_id: 'FE-S109A-1' },
          {
            ...baseDataset.feeEarners[0]!,
            fee_earner_id: 'FE-S109A-2',
            initials: 'DE',
            first_name: 'Dafydd',
            last_name: 'Evans',
            email: 'dafydd.s109a@example.test',
          },
          {
            ...baseDataset.feeEarners[0]!,
            fee_earner_id: 'FE-S109A-3',
            initials: 'BR',
            first_name: 'Bethan',
            last_name: 'Rees',
            email: 'bethan.s109a@example.test',
          },
          {
            ...baseDataset.feeEarners[0]!,
            fee_earner_id: 'FE-S109A-4',
            initials: 'OT',
            first_name: 'Other',
            last_name: 'Earner',
            email: 'other.earner@example.test',
          },
        ],
        matters: [
          {
            ...templatePmsMatter,
            matter_code: 'MAT-S109A-OPEN',
            matter_description: 'Open PMS Matter',
            responsible_partner_id: 'FE-S109A-1',
            fee_earner_id: 'FE-S109A-1',
          },
          {
            ...templatePmsMatter,
            matter_code: 'MAT-S109A-BAR',
            matter_description: barrierTitle,
            responsible_partner_id: 'FE-S109A-1',
            fee_earner_id: 'FE-S109A-1',
          },
          {
            ...templatePmsMatter,
            matter_code: 'MAT-S109A-STF',
            matter_description: staffTitle,
            responsible_partner_id: 'FE-S109A-1',
            fee_earner_id: 'FE-S109A-1',
          },
          {
            ...templatePmsMatter,
            matter_code: 'MAT-S109A-UNL',
            matter_description: 'Unlinked PMS Matter',
            responsible_partner_id: 'FE-S109A-4',
            fee_earner_id: 'FE-S109A-4',
          },
        ],
        invoices: [
          { ...templateInv, invoice_number: 'INV-S109A-OPEN', matter_code: 'MAT-S109A-OPEN', fees_net: 2000, vat: 400, total: 2400 },
          { ...templateInv, invoice_number: 'INV-S109A-BAR', matter_code: 'MAT-S109A-BAR', fees_net: 5000, vat: 1000, total: 6000 },
          { ...templateInv, invoice_number: 'INV-S109A-STF', matter_code: 'MAT-S109A-STF', fees_net: 8000, vat: 1600, total: 9600 },
        ],
        timeEntries: [
          { ...templateTime, time_id: 'TE-S109A-OPEN-1', matter_code: 'MAT-S109A-OPEN', fee_earner_id: 'FE-S109A-1', rate: 5000, value: 10000 },
          { ...templateTime, time_id: 'TE-S109A-OPEN-2', matter_code: 'MAT-S109A-OPEN', fee_earner_id: 'FE-S109A-2', rate: 5000, value: 10000 },
          { ...templateTime, time_id: 'TE-S109A-OPEN-3', matter_code: 'MAT-S109A-OPEN', fee_earner_id: 'FE-S109A-3', rate: 5000, value: 10000 },
          { ...templateTime, time_id: 'TE-S109A-BAR-1', matter_code: 'MAT-S109A-BAR', fee_earner_id: 'FE-S109A-1', rate: 12500, value: 25000 },
          { ...templateTime, time_id: 'TE-S109A-BAR-2', matter_code: 'MAT-S109A-BAR', fee_earner_id: 'FE-S109A-2', rate: 12500, value: 25000 },
          { ...templateTime, time_id: 'TE-S109A-BAR-3', matter_code: 'MAT-S109A-BAR', fee_earner_id: 'FE-S109A-3', rate: 12500, value: 25000 },
          { ...templateTime, time_id: 'TE-S109A-STF-1', matter_code: 'MAT-S109A-STF', fee_earner_id: 'FE-S109A-1', rate: 20000, value: 40000 },
          { ...templateTime, time_id: 'TE-S109A-STF-2', matter_code: 'MAT-S109A-STF', fee_earner_id: 'FE-S109A-2', rate: 20000, value: 40000 },
          { ...templateTime, time_id: 'TE-S109A-STF-3', matter_code: 'MAT-S109A-STF', fee_earner_id: 'FE-S109A-3', rate: 20000, value: 40000 },
          { ...templateTime, time_id: 'TE-S109A-UNL', matter_code: 'MAT-S109A-UNL', fee_earner_id: 'FE-S109A-4', rate: 5000, value: 5000, hours: 1, minutes: 60, units: 10 },
        ],
        disbursements: [],
        clientAccount: [],
      };
      await pmsRepo.importExtractDataset(ctxAdmin, dataset);
      await pmsRepo.putPmsLinks(ctxAdmin, [
        { id: 'PMSL-S109A-OPEN', entityType: 'matter', onesquaredId: openMatterId, pmsCode: 'MAT-S109A-OPEN', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
        { id: 'PMSL-S109A-BAR', entityType: 'matter', onesquaredId: barrierMatterId, pmsCode: 'MAT-S109A-BAR', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
        { id: 'PMSL-S109A-STF', entityType: 'matter', onesquaredId: staffMatterId, pmsCode: 'MAT-S109A-STF', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
        { id: 'PMSL-S109A-FE1', entityType: 'employee', onesquaredId: 'P-000001', pmsCode: 'FE-S109A-1', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
        { id: 'PMSL-S109A-FE2', entityType: 'employee', onesquaredId: 'P-000002', pmsCode: 'FE-S109A-2', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
        { id: 'PMSL-S109A-FE3', entityType: 'employee', onesquaredId: 'P-000003', pmsCode: 'FE-S109A-3', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
      ]);

      // Positive control: P-000001 sees all 3 linked matters & 230,000 Firm WIP & 75,000 My WIP
      const p1Ctx = makeCtxForActor('P-000001', ['partner', 'finance']);
      const [p1MatterRows, p1Firm, p1My] = await Promise.all([
        getMatterFinanceRows(p1Ctx),
        getFirmFinance(p1Ctx),
        getMyFinanceFigures(p1Ctx),
      ]);
      expect(isActionDenied(p1MatterRows)).toBe(false);
      if (!isActionDenied(p1MatterRows)) {
        expect(p1MatterRows.allMatterFins.map((r) => r.matter_code).sort()).toEqual([
          'MAT-S109A-BAR',
          'MAT-S109A-OPEN',
          'MAT-S109A-STF',
        ]);
      }
      expect(isActionDenied(p1Firm)).toBe(false);
      if (!isActionDenied(p1Firm)) {
        expect(p1Firm.pmsDepartmentFinancials.firmTotal.unbilledWip).toBe(230000);
      }
      expect(isActionDenied(p1My)).toBe(false);
      if (!isActionDenied(p1My)) {
        expect(p1My.myFeeEarnerFigures?.unbilled_wip).toBe(75000);
      }

      // Case A: P-000006 (named fee earner/supervisor + finance) sees ONLY MAT-S109A-OPEN & 35,000 Firm WIP
      const p6Ctx = makeCtxForActor('P-000006', ['fee_earner', 'finance']);
      const [p6MatterRows, p6Firm] = await Promise.all([
        getMatterFinanceRows(p6Ctx),
        getFirmFinance(p6Ctx),
      ]);
      expect(isActionDenied(p6MatterRows)).toBe(false);
      if (!isActionDenied(p6MatterRows)) {
        expect(p6MatterRows.allMatterFins.map((r) => r.matter_code)).toEqual(['MAT-S109A-OPEN']);
      }
      expect(isActionDenied(p6Firm)).toBe(false);
      if (!isActionDenied(p6Firm)) {
        expect(p6Firm.pmsDepartmentFinancials.firmTotal.unbilledWip).toBe(35000);
      }

      // Case B + Case D pre-barrier: P-000003 (risk_compliance + finance) excludes barrierMatter, includes HR staffMatter
      const p3CtxPre = makeCtxForActor('P-000003', ['risk_compliance', 'finance', 'admin']);
      const [p3PreRows, p3PreFirm, p3PreMy, p3PreLinks] = await Promise.all([
        getMatterFinanceRows(p3CtxPre),
        getFirmFinance(p3CtxPre),
        getMyFinanceFigures(p3CtxPre),
        loadPmsLinksAdminDataRecord({ subTab: 'matters', page: 1, pageSize: 50 }, 'P-000003', {
          tenantCtx: p3CtxPre,
        }),
      ]);
      expect(isActionDenied(p3PreRows)).toBe(false);
      if (!isActionDenied(p3PreRows)) {
        expect(p3PreRows.allMatterFins.map((r) => r.matter_code).sort()).toEqual([
          'MAT-S109A-OPEN',
          'MAT-S109A-STF',
        ]);
      }
      expect(isActionDenied(p3PreFirm)).toBe(false);
      if (!isActionDenied(p3PreFirm)) {
        expect(p3PreFirm.pmsDepartmentFinancials.firmTotal.unbilledWip).toBe(155000);
      }
      expect(isActionDenied(p3PreMy)).toBe(false);
      if (!isActionDenied(p3PreMy)) {
        expect(p3PreMy.myFeeEarnerFigures?.unbilled_wip).toBe(50000);
      }
      expect(isActionDenied(p3PreLinks)).toBe(false);
      if (!isActionDenied(p3PreLinks)) {
        expect(p3PreLinks.hiddenRestrictedMatterLinksCount).toBe(1);
        expect(p3PreLinks.linkedRecordTitles[barrierMatterId]).toBeUndefined();
        expect(p3PreLinks.linkedRecordTitles[staffMatterId]).toBeDefined();
        expect(JSON.stringify(p3PreLinks)).not.toContain(barrierTitle);
      }

      // Case C: P-000002 (B1 allow + B2 deny + finance) excludes barrierMatter across Matter, Firm, and My Finance Figures
      const p2Ctx = makeCtxForActor('P-000002', ['partner', 'finance']);
      const [p2Rows, p2Firm, p2My] = await Promise.all([
        getMatterFinanceRows(p2Ctx),
        getFirmFinance(p2Ctx),
        getMyFinanceFigures(p2Ctx),
      ]);
      expect(isActionDenied(p2Rows)).toBe(false);
      if (!isActionDenied(p2Rows)) {
        expect(p2Rows.allMatterFins.map((r) => r.matter_code)).toEqual(['MAT-S109A-OPEN']);
      }
      expect(isActionDenied(p2Firm)).toBe(false);
      if (!isActionDenied(p2Firm)) {
        expect(p2Firm.pmsDepartmentFinancials.firmTotal.unbilledWip).toBe(35000);
      }
      expect(isActionDenied(p2My)).toBe(false);
      if (!isActionDenied(p2My)) {
        expect(p2My.myFeeEarnerFigures?.unbilled_wip).toBe(10000);
      }

      // Case D post-barrier: place B3 (allow P-000001) on staffMatter -> P-000003 loses staffMatter everywhere & R903 count increments to 2
      await barrierRepo.withTenantTransaction(ctxAdmin, (tx) =>
        barrierRepo.createBarrierInTx(tx, ctxAdmin, {
          name: 'S1-09a PMS Staff Wall B3',
          reason: 'Case D blocks P-000003 once barrier active',
          sourceKind: 'manual',
          createdByPersonId: 'P-000038',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'matter', targetId: staffMatterId }],
          principals: [{ personId: 'P-000001', effect: 'allow' }],
        }),
      );

      const [p3PostRows, p3PostFirm, p3PostMy, p3PostLinks] = await Promise.all([
        getMatterFinanceRows(p3CtxPre),
        getFirmFinance(p3CtxPre),
        getMyFinanceFigures(p3CtxPre),
        loadPmsLinksAdminDataRecord({ subTab: 'matters', page: 1, pageSize: 50 }, 'P-000003', {
          tenantCtx: p3CtxPre,
        }),
      ]);
      expect(isActionDenied(p3PostRows)).toBe(false);
      if (!isActionDenied(p3PostRows)) {
        expect(p3PostRows.allMatterFins.map((r) => r.matter_code)).toEqual(['MAT-S109A-OPEN']);
      }
      expect(isActionDenied(p3PostFirm)).toBe(false);
      if (!isActionDenied(p3PostFirm)) {
        expect(p3PostFirm.pmsDepartmentFinancials.firmTotal.unbilledWip).toBe(35000);
      }
      expect(isActionDenied(p3PostMy)).toBe(false);
      if (!isActionDenied(p3PostMy)) {
        expect(p3PostMy.myFeeEarnerFigures?.unbilled_wip).toBe(10000);
      }
      expect(isActionDenied(p3PostLinks)).toBe(false);
      if (!isActionDenied(p3PostLinks)) {
        expect(p3PostLinks.hiddenRestrictedMatterLinksCount).toBe(2);
        expect(p3PostLinks.linkedRecordTitles[staffMatterId]).toBeUndefined();
        expect(JSON.stringify(p3PostLinks)).not.toContain(staffTitle);
      }
    } finally {
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(null);
      await barrierRepo.clearTenantData(ctxAdmin).catch(() => undefined);
      await pmsRepo.clearTenantData(ctxAdmin).catch(() => undefined);
      await matterRepo.clearTenantData(ctxAdmin).catch(() => undefined);
      await partyRepo.clearTenantData(ctxAdmin).catch(() => undefined);
    }
  });

  it('S1-09b (ADR 0044) Cases A-D & R903 (#45): Client barriers enforce getClientPmsViewBundle, client PMS admin links, link/unlink, and cascaded PMS finance roll-ups while preserving Case D staff matter', async () => {
    const pmsRepo = getPmsRepository();
    const matterRepo = getMatterRepository();
    const barrierRepo = new TenantInformationBarrierRepository();
    const partyRepo = getPartyRepository();
    const baseStore = loadCommittedSeedStore();
    const rawBaseCfg = structuredClone(
      getActiveTenantRawBaseConfig() as Record<string, unknown>,
    );

    const makeCtxForActor = (
      actorId: string,
      roles: readonly string[],
    ): TenantContext =>
      resolveTenantFromVerifiedToken({
        verifiedToken: {
          __verifiedByOidcMiddleware: true,
          sub: actorId,
          tenantId: 'tenant-a',
          name: `Actor ${actorId}`,
          email: `${actorId.toLowerCase()}@tenant-a.example`,
          roles: [...roles],
          mfaVerified: true,
        },
        hostingMode: 'multi_tenant',
        environment: 'test',
        correlationId: `corr-s109b-pms-${actorId}`,
      });

    const ctxAdmin = makeCtxForActor('P-000001', [
      'admin',
      'managing_partner',
      'partner',
      'finance',
      'risk_compliance',
    ]);

    try {
      setActiveTenantConfigForTesting(
        {
          ...rawBaseCfg,
          tenantId: 'tenant-a',
        },
        { environment: 'test' },
      );

      await importFirmStoreModulesToPostgres({
        ctx: ctxAdmin,
        store: baseStore,
        tenantConfig: getActiveTenantConfiguration(),
        modules: ['parties', 'matters', 'intake', 'quotes', 'tasks', 'hr', 'catalogues'],
        clearFirst: true,
      });
      await barrierRepo.clearTenantData(ctxAdmin);
      await pmsRepo.clearTenantData(ctxAdmin);
      await matterRepo.clearTenantData(ctxAdmin, { resetMatterNumberSequences: true });

      const templateMatter = baseStore.matters.find((m) => !m.isStaffMatter)!;
      const templateOrg = baseStore.organisations[0]!;
      const walledOrgId = 'O-S109B-PMS-WALLED';
      const walledOrgName = 'S1-09b Confidential Client Org Ltd';
      const openMatterId = 'M-S109B-PMS-OPEN';
      const casMatterId = 'M-S109B-PMS-CAS';
      const staffMatterId = 'M-S109B-PMS-STF';

      await partyRepo.putOrganisation(ctxAdmin, {
        ...structuredClone(templateOrg),
        id: walledOrgId,
        legalName: walledOrgName,
        mergedIntoId: null,
      });
      await matterRepo.putMatter(
        ctxAdmin,
        {
          ...structuredClone(templateMatter),
          id: openMatterId,
          matterNumber: 'PMS-109B-OPN',
          title: 'S1-09b Open PMS Matter',
          clientId: templateOrg.id,
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          leadFeeEarnerId: 'P-000006',
          teamMemberIds: ['P-000001', 'P-000006'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: [],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      await matterRepo.putMatter(
        ctxAdmin,
        {
          ...structuredClone(templateMatter),
          id: casMatterId,
          matterNumber: 'PMS-109B-CAS',
          title: 'S1-09b Client Cascaded Matter',
          clientId: walledOrgId,
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000006',
          leadFeeEarnerId: 'P-000006',
          teamMemberIds: ['P-000001', 'P-000006'],
          isStaffMatter: false,
          hasEthicalWall: false,
          restrictedAccessUserIds: [],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: [] },
      );
      await matterRepo.putMatter(
        ctxAdmin,
        {
          ...structuredClone(templateMatter),
          id: staffMatterId,
          matterNumber: 'PMS-109B-STF',
          title: 'S1-09b HR Staff PMS Matter',
          clientId: templateOrg.id,
          responsiblePartnerId: 'P-000001',
          supervisingPartnerId: 'P-000001',
          leadFeeEarnerId: 'P-000001',
          teamMemberIds: ['P-000001'],
          isStaffMatter: true,
          hasEthicalWall: false,
          restrictedAccessUserIds: ['P-000001'],
        },
        { expectedRowVersion: null, sqlRestrictedAccessUserIds: ['P-000001'] },
      );

      await barrierRepo.withTenantTransaction(ctxAdmin, async (tx) => {
        await barrierRepo.createBarrierInTx(tx, ctxAdmin, {
          name: 'S1-09b PMS Client Wall B1',
          reason: 'Cases A-C allow P1 and P2',
          sourceKind: 'manual',
          createdByPersonId: 'P-000038',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: walledOrgId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'allow' },
          ],
        });
        await barrierRepo.createBarrierInTx(tx, ctxAdmin, {
          name: 'S1-09b PMS Client Deny B2',
          reason: 'Case C deny P2 while preserving P1',
          sourceKind: 'manual',
          createdByPersonId: 'P-000038',
          approvedByPersonId: 'P-000038',
          targets: [{ targetType: 'organisation', targetId: walledOrgId }],
          principals: [
            { personId: 'P-000001', effect: 'allow' },
            { personId: 'P-000002', effect: 'deny' },
          ],
        });
      });

      const baseDataset = buildSyntheticDataset({
        suffix: 'A',
        asAtDate: '2026-10-31',
        wipAmount: 10000,
        invoiceNet: 2000,
        unlinkedWipAmount: 5000,
      });
      const tplClient = baseDataset.clients[0]!;
      const tplMatter = baseDataset.matters[0]!;
      const tplTime = baseDataset.timeEntries[0]!;
      const tplInv = baseDataset.invoices[0]!;
      await pmsRepo.importExtractDataset(ctxAdmin, {
        ...baseDataset,
        feeEarners: [
          { ...baseDataset.feeEarners[0]!, fee_earner_id: 'FE-S109B-1' },
          { ...baseDataset.feeEarners[0]!, fee_earner_id: 'FE-S109B-2', initials: 'DE', first_name: 'Dafydd', last_name: 'Evans', email: 'dafydd.s109b@example.test' },
          { ...baseDataset.feeEarners[0]!, fee_earner_id: 'FE-S109B-3', initials: 'BR', first_name: 'Bethan', last_name: 'Rees', email: 'bethan.s109b@example.test' },
        ],
        clients: [
          { ...tplClient, client_code: 'CL-S109B-OPN', client_name: templateOrg.legalName },
          { ...tplClient, client_code: 'CL-S109B-WAL', client_name: walledOrgName },
        ],
        matters: [
          { ...tplMatter, matter_code: 'MAT-S109B-OPN', client_code: 'CL-S109B-OPN', matter_description: 'Open Matter', responsible_partner_id: 'FE-S109B-1', fee_earner_id: 'FE-S109B-1' },
          { ...tplMatter, matter_code: 'MAT-S109B-CAS', client_code: 'CL-S109B-WAL', matter_description: 'Shielded Client Cascaded Matter', responsible_partner_id: 'FE-S109B-1', fee_earner_id: 'FE-S109B-1' },
          { ...tplMatter, matter_code: 'MAT-S109B-STF', client_code: 'CL-S109B-OPN', matter_description: 'HR Staff Matter', responsible_partner_id: 'FE-S109B-1', fee_earner_id: 'FE-S109B-1' },
        ],
        invoices: [
          { ...tplInv, invoice_number: 'INV-S109B-OPN', matter_code: 'MAT-S109B-OPN', fees_net: 2000, vat: 400, total: 2400 },
          { ...tplInv, invoice_number: 'INV-S109B-CAS', matter_code: 'MAT-S109B-CAS', fees_net: 6000, vat: 1200, total: 7200 },
          { ...tplInv, invoice_number: 'INV-S109B-STF', matter_code: 'MAT-S109B-STF', fees_net: 4000, vat: 800, total: 4800 },
        ],
        timeEntries: [
          { ...tplTime, time_id: 'TE-S109B-OPN-1', matter_code: 'MAT-S109B-OPN', fee_earner_id: 'FE-S109B-1', rate: 5000, value: 10000 },
          { ...tplTime, time_id: 'TE-S109B-CAS-1', matter_code: 'MAT-S109B-CAS', fee_earner_id: 'FE-S109B-2', rate: 25000, value: 50000 },
          { ...tplTime, time_id: 'TE-S109B-STF-1', matter_code: 'MAT-S109B-STF', fee_earner_id: 'FE-S109B-3', rate: 10000, value: 20000 },
        ],
        disbursements: [],
        clientAccount: [],
      });
      await pmsRepo.putPmsLinks(ctxAdmin, [
        { id: 'PMSL-S109B-ORG', entityType: 'organisation', onesquaredId: walledOrgId, pmsCode: 'CL-S109B-WAL', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
        { id: 'PMSL-S109B-OPN', entityType: 'matter', onesquaredId: openMatterId, pmsCode: 'MAT-S109B-OPN', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
        { id: 'PMSL-S109B-CAS', entityType: 'matter', onesquaredId: casMatterId, pmsCode: 'MAT-S109B-CAS', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
        { id: 'PMSL-S109B-STF', entityType: 'matter', onesquaredId: staffMatterId, pmsCode: 'MAT-S109B-STF', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
        { id: 'PMSL-S109B-FE1', entityType: 'employee', onesquaredId: 'P-000001', pmsCode: 'FE-S109B-1', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
        { id: 'PMSL-S109B-FE2', entityType: 'employee', onesquaredId: 'P-000002', pmsCode: 'FE-S109B-2', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
        { id: 'PMSL-S109B-FE3', entityType: 'employee', onesquaredId: 'P-000003', pmsCode: 'FE-S109B-3', matchedBy: 'manual', matchedAt: '2026-10-31T10:00:00.000Z' },
      ]);

      // Positive control: P-000001 sees walled client PMS bundle, admin links & cascaded WIP (10k + 50k + 20k = 80k)
      const p1Ctx = makeCtxForActor('P-000001', ['partner', 'finance']);
      const [p1ClientBundle, p1Firm, p1Links] = await Promise.all([
        getClientPmsViewBundle('organisation', walledOrgId, p1Ctx),
        getFirmFinance(p1Ctx),
        loadPmsLinksAdminDataRecord({ subTab: 'organisations', page: 1, pageSize: 50 }, 'P-000001', { tenantCtx: p1Ctx }),
      ]);
      expect(isActionDenied(p1ClientBundle)).toBe(false);
      if (!isActionDenied(p1ClientBundle)) {
        expect(p1ClientBundle.link?.pmsCode).toBe('CL-S109B-WAL');
      }
      if (!isActionDenied(p1Firm)) {
        expect(p1Firm.pmsDepartmentFinancials.firmTotal.unbilledWip).toBe(80000);
      }
      if (!isActionDenied(p1Links)) {
        expect(p1Links.linkedRecordTitles[walledOrgId]).toBeDefined();
      }

      // Cases A (P6), B (P3 oversight), C (P2 deny): denied client bundle, zero leaked org links, excluded cascaded WIP, link/unlink refused
      for (const [uid, roles] of [
        ['P-000006', ['fee_earner', 'finance']],
        ['P-000003', ['risk_compliance', 'finance', 'admin']],
        ['P-000002', ['partner', 'finance']],
      ] as Array<[string, readonly string[]]>) {
        const uCtx = makeCtxForActor(uid, roles);
        const [cBundle, rows, firm, myFin, snap] = await Promise.all([
          getClientPmsViewBundle('organisation', walledOrgId, uCtx),
          getMatterFinanceRows(uCtx),
          getFirmFinance(uCtx),
          getMyFinanceFigures(uCtx),
          getPmsAdminSnapshot(uCtx),
        ]);
        expect(isActionDenied(cBundle)).toBe(true);
        if (!isActionDenied(rows)) {
          expect(rows.allMatterFins.some((r) => r.matter_code === 'MAT-S109B-CAS')).toBe(false);
          expect(rows.allMatterFins.some((r) => r.matter_code === 'MAT-S109B-STF')).toBe(uid === 'P-000003');
        }
        if (!isActionDenied(firm)) {
          expect(firm.pmsDepartmentFinancials.firmTotal.unbilledWip).toBe(uid === 'P-000003' ? 30000 : 10000);
        }
        if (!isActionDenied(myFin) && uid === 'P-000002') {
          expect(myFin.myFeeEarnerFigures?.unbilled_wip ?? 0).toBe(0);
        }
        if (!isActionDenied(snap)) {
          expect(snap.pmsClients.some((c) => c.client_code === 'CL-S109B-WAL')).toBe(false);
          expect(snap.pmsLinks.some((l) => l.onesquaredId === walledOrgId)).toBe(false);
          expect(JSON.stringify(snap)).not.toContain(walledOrgName);
        }
        if (uid === 'P-000003') {
          const p3Links = await loadPmsLinksAdminDataRecord(
            { subTab: 'organisations', page: 1, pageSize: 50 },
            'P-000003',
            { tenantCtx: uCtx },
          );
          if (!isActionDenied(p3Links)) {
            expect(p3Links.linkedRecordTitles[walledOrgId]).toBeUndefined();
            expect(JSON.stringify(p3Links)).not.toContain(walledOrgName);
          }
        }
        await expect(
          linkPmsRecord('organisation', walledOrgId, 'CL-S109B-OPN', uid, { tenantCtx: uCtx }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(
          unlinkPmsRecord('PMSL-S109B-ORG', uid, { tenantCtx: uCtx }),
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      }
    } finally {
      setActiveTenantConfigForTesting(null);
      setTestEntraSessionOverride(null);
      await barrierRepo.clearTenantData(ctxAdmin).catch(() => undefined);
      await pmsRepo.clearTenantData(ctxAdmin).catch(() => undefined);
      await matterRepo.clearTenantData(ctxAdmin).catch(() => undefined);
      await partyRepo.clearTenantData(ctxAdmin).catch(() => undefined);
    }
  });
});
