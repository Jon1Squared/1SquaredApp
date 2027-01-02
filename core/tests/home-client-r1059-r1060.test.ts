import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TenantInformationBarrierRepository,
  TenantMatterRepository,
  TenantPmsRepository,
  TenantRegisterRepository,
} from '@platform/core';
import { importPmsWorkbookToPostgres } from '@/pms/importPms';
import { loadHomePageData } from '@/server/pageLoaders';
import { resetAllDemoData } from '@/server/services';
import { runAsTestActor, testTenantCtx } from '@/server/testSupport/auditTestSupport';
import { testDataResetContext } from '@/test/testTenantContexts';
import type { Matter, SignOffItem } from '@/domain/types';

vi.mock('next/navigation', () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
    refresh: vi.fn(),
    back: vi.fn(),
  }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock('next/link', () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children?: React.ReactNode;
    [k: string]: unknown;
  }) => React.createElement('a', { href, ...rest }, children),
}));

vi.mock('@/app/actions', () => ({
  approveSignOffAction: vi.fn(),
  assignEnquiryAction: vi.fn(),
  discussSignOffAction: vi.fn(),
  flagMatterWriteOffAction: vi.fn(),
  getDocumentGenerationSnapshotAction: vi.fn(),
  logEnquiryContactAction: vi.fn(),
  prepareEnquiryConversionAction: vi.fn(),
  previewIntakeDuplicatesAndConflictsAction: vi.fn(),
  recordInvoiceCreditControlActionAction: vi.fn(),
  remindTeamLeadOverdueComplianceAction: vi.fn(),
  requestMatterBillAction: vi.fn(),
  saveEnquiryAction: vi.fn(),
  saveTaskAction: vi.fn(),
  takeTaskAction: vi.fn(),
  transitionRegisterRecordAction: vi.fn(),
}));

import { HomeClient } from '@/components/HomeClient';

const FIXED_NOW_ISO = '2026-12-31T10:00:00.000Z';

function extractPanelHtml(html: string, panelId: string): string {
  const marker = `data-panel-id="${panelId}"`;
  const start = html.indexOf(marker);
  expect(start, `Expected panel ${panelId} to be rendered`).toBeGreaterThanOrEqual(0);
  const sectionStart = html.lastIndexOf('<section', start);
  const sectionEnd = html.indexOf('</section>', start);
  expect(sectionStart).toBeGreaterThanOrEqual(0);
  expect(sectionEnd).toBeGreaterThan(sectionStart);
  return html.slice(sectionStart, sectionEnd + '</section>'.length);
}

function renderHomeFromLoader(
  data: Awaited<ReturnType<typeof loadHomePageData>>,
  overrides?: Partial<React.ComponentProps<typeof HomeClient>>,
): string {
  const { shell, matterFinance, myFinance, firmFinance } = data;
  return renderToStaticMarkup(
    React.createElement(HomeClient, {
      currentUser: shell.currentUser,
      effectiveWorkPerson: shell.effectiveWorkPerson,
      activeRoleKey: data.activeRoleKey,
      serverNowIso: data.serverNowIso,
      serverTodayIso: data.serverTodayIso,
      homeBoundedData: data.homeBoundedData,
      homePagesConfig: shell.homePagesConfig,
      signOffs: data.signOffs,
      people: data.people,
      organisations: data.organisations,
      matters: data.matters,
      enquiries: data.enquiries,
      tasks: data.tasks,
      teams: shell.teams,
      values: shell.values,
      registerTypes: data.registerTypes,
      registerRecords: data.registerRecords,
      canViewCdd: data.canViewCdd,
      cddQueueRecords: data.cddQueueRecords,
      userRoles: shell.currentUserRoles,
      userPermissions: shell.currentUserPermissions,
      finance: shell.finance,
      pmsLinks: matterFinance?.pmsLinks,
      pmsAsAtDate:
        matterFinance?.pmsExtractInfo.asAtDate ?? firmFinance?.pmsExtractInfo.asAtDate,
      pmsSummaryByMatterId: matterFinance?.pmsSummaryByMatterId,
      pmsSummaryByClientId: firmFinance?.pmsSummaryByClientId,
      allMatterFins: matterFinance?.allMatterFins,
      allClientFins: firmFinance?.allClientFins,
      allFeeEarnerPerformance: firmFinance?.allFeeEarnerPerformance,
      myFeeEarnerFigures: myFinance?.myFeeEarnerFigures,
      myWeeklyTime: myFinance?.myWeeklyTime,
      pmsAgedDebt: matterFinance?.pmsAgedDebt,
      pmsInvoices: matterFinance?.pmsInvoices,
      pmsMonthlyFeesBilled: firmFinance?.pmsMonthlyFeesBilled,
      pmsCashReceived: firmFinance?.pmsCashReceived,
      pmsDepartmentFinancials: firmFinance?.pmsDepartmentFinancials,
      pmsAllDisbursements: matterFinance?.pmsAllDisbursements,
      pmsClientAccountByMatterCode: matterFinance?.pmsClientAccountByMatterCode,
      ...overrides,
    }),
  );
}

describe('R1059 & R1060: rendered Home draft links, dedupe, and link labels', () => {
  afterEach(async () => {
    await importPmsWorkbookToPostgres(testDataResetContext());
    await resetAllDemoData('P-000004', testDataResetContext());
  });

  it('R1059: counts, lists, and links three draft partner-attention matters by ID, avoids duplicating a finance-listed matter, and links draft sign-offs accurately', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const adminCtx = testTenantCtx('P-000004');
    const matterRepo = new TenantMatterRepository();
    const pmsRepo = new TenantPmsRepository();
    const regRepo = new TenantRegisterRepository();
    const barrierRepo = new TenantInformationBarrierRepository();

    const template = (
      await matterRepo.listVisibleMatters<Matter>(adminCtx, {
        viewerId: 'P-000004',
        hasRestrictedMatterAccess: true,
        limit: 1,
      })
    )[0]!;

    // Keep exactly 1 finance attention row (MAT-FIN-DUP-1, linked to local high-risk pending-CDD matter)
    // so all 3 draft high-risk matters fit inside the 6-row cap alongside the finance row.
    await pmsRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(`DELETE FROM public.pms_payments WHERE tenant_id = $1`, [adminCtx.tenantId]);
      await tx.query(`DELETE FROM public.pms_invoices WHERE tenant_id = $1`, [adminCtx.tenantId]);
      await tx.query(`DELETE FROM public.pms_disbursements WHERE tenant_id = $1`, [adminCtx.tenantId]);
      await tx.query(`DELETE FROM public.pms_time_entries WHERE tenant_id = $1`, [adminCtx.tenantId]);
      await tx.query(`DELETE FROM public.pms_fee_estimates WHERE tenant_id = $1`, [adminCtx.tenantId]);
      await tx.query(`DELETE FROM public.pms_client_account_entries WHERE tenant_id = $1`, [adminCtx.tenantId]);
      await tx.query(`DELETE FROM public.pms_matter_financials WHERE tenant_id = $1`, [adminCtx.tenantId]);
      await tx.query(`DELETE FROM public.pms_links WHERE tenant_id = $1 AND entity_type = 'matter'`, [adminCtx.tenantId]);

      const tmplPms = await tx.query<{
        client_code: string;
        department: string;
        work_type: string;
        responsible_partner_id: string;
        acting_fee_earner_id: string;
      }>(
        `SELECT client_code, department, work_type, responsible_partner_id, acting_fee_earner_id
         FROM public.pms_matters WHERE tenant_id = $1 LIMIT 1`,
        [adminCtx.tenantId],
      );
      const pm = tmplPms.rows[0]!;
      await tx.query(`DELETE FROM public.pms_matters WHERE tenant_id = $1`, [adminCtx.tenantId]);
      await tx.query(
        `INSERT INTO public.pms_matters (
           tenant_id, matter_code, client_code, matter_description, department, work_type,
           responsible_partner_id, acting_fee_earner_id, billing_basis,
           fee_estimate, fee_estimate_pence, matter_status, payload_json
         ) VALUES (
           $1, 'FIN-DUP-01', $2, 'Finance Attention Overlap', $3, $4,
           $5, $6, 'Hourly',
           1000, 100000, 'Open',
           '{"matter_code":"FIN-DUP-01","status":"Open","estimate_alert_pct":0.75}'::jsonb
         )`,
        [
          adminCtx.tenantId,
          pm.client_code,
          pm.department,
          pm.work_type,
          pm.responsible_partner_id,
          pm.acting_fee_earner_id,
        ],
      );
      await tx.query(
        `INSERT INTO public.pms_time_entries (
           tenant_id, time_id, matter_code, fee_earner_id, entry_date,
           hours, value, value_pence, billing_status, invoice_number, payload_json
         ) VALUES (
           $1, 'TE-R1059-1', 'FIN-DUP-01', $2, '2026-12-20',
           5, 950, 95000, 'Unbilled', NULL,
           '{"time_id":"TE-R1059-1","billed_status":"Unbilled","date":"2026-12-20"}'::jsonb
         )`,
        [adminCtx.tenantId, pm.acting_fee_earner_id],
      );
      await tx.query(
        `INSERT INTO public.pms_links (
           tenant_id, id, entity_type, onesquared_id, pms_code,
           match_status, confidence, match_reason,
           linked_at, linked_by_id, last_synced_at, payload_json
         ) VALUES (
           $1, 'PMSL-R1059-FIN', 'matter', 'MAT-R1059-FIN', 'FIN-DUP-01',
           'Confirmed', 1.0, 'R1059 test link',
           NOW(), 'P-000004', NOW(), '{}'::jsonb
         )`,
        [adminCtx.tenantId],
      );
    });

    await matterRepo.withTenantTransaction(adminCtx, async (tx) => {
      // Lower any pre-existing seeded matters to low risk so only our 3 draft matters
      // (+ 1 finance overlap + 1 barred draft) are high-risk pending CDD for P-000001.
      await tx.query(
        `UPDATE public.matters SET risk_rating_id = 'risk_rating.low' WHERE tenant_id = $1`,
        [adminCtx.tenantId],
      );
      const insertMatter = async (
        id: string,
        matterNumber: string,
        title: string,
        opts?: {
          hasEthicalWall?: boolean;
          restrictedUsers?: string[];
          fieldsJson?: Record<string, unknown>;
        },
      ) => {
        await tx.query(
          `INSERT INTO public.matters (
             tenant_id, id, row_version, matter_number, title, client_type, client_id,
             practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
             responsible_partner_id, responsible_fee_earner_id, supervisor_id, team_id,
             risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
             engagement_letter_status, created_at, updated_at,
             additional_client_ids_json, restricted_access_user_ids_json,
             fields_json, custom_fields_json, opening_record_json, milestones_json
           )
           SELECT
             tenant_id, $3, 1, $4, $5, client_type, client_id,
             practice_area_id, work_type_subcategory_id, 'matter_status.active', current_stage_id,
             'P-000001', 'P-000002', 'P-000001', team_id,
             'risk_rating.high', 'Cleared', FALSE, $6,
             'Signed & returned', NOW(), NOW(),
             '[]'::jsonb, $7::jsonb,
             $8::jsonb, '{}'::jsonb, '{"teamMemberIds":[],"amlStatus":"Pending"}'::jsonb, '{}'::jsonb
           FROM public.matters WHERE tenant_id = $1 AND id = $2`,
          [
            adminCtx.tenantId,
            template.id,
            id,
            matterNumber,
            title,
            Boolean(opts?.hasEthicalWall),
            JSON.stringify(opts?.restrictedUsers ?? []),
            JSON.stringify(opts?.fieldsJson ?? {}),
          ],
        );
      };

      await insertMatter('MAT-R1059-DRAFT-1', 'DRAFT', 'R1059 Draft Alpha');
      await insertMatter('MAT-R1059-DRAFT-2', 'DRAFT', 'R1059 Draft Beta');
      await insertMatter('MAT-R1059-DRAFT-3', 'DRAFT', 'R1059 Draft Gamma');
      await insertMatter('MAT-R1059-FIN', 'FIN-DUP-01', 'Finance Attention Overlap', {
        // S2-07 (R1225): linked matters measure budget usage against 1Squared's fee estimate.
        fieldsJson: { matterCosts: { totalEstimateGbp: 1000 } },
      });
      await insertMatter('MAT-R1059-BARRED', 'DRAFT', 'R1059 Barred Secret Draft', {
        hasEthicalWall: true,
        restrictedUsers: ['P-000003'],
      });
    });

    await barrierRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(
        `INSERT INTO public.information_barriers (
           tenant_id, id, name, reason, status, source_kind,
           approved_by_person_id, approved_at, created_by_person_id, updated_by_person_id, created_at
         ) VALUES ($1, 'BR-R1059', 'R1059 Barrier', 'Test', 'active', 'manual', 'P-000003', NOW(), 'P-000003', 'P-000003', NOW())`,
        [adminCtx.tenantId],
      );
      await tx.query(
        `INSERT INTO public.information_barrier_targets (tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at)
         VALUES ($1, 'BR-R1059', 'matter', 'MAT-R1059-BARRED', 'P-000003', NOW())`,
        [adminCtx.tenantId],
      );
      await tx.query(
        `INSERT INTO public.information_barrier_principals (tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at)
         VALUES ($1, 'BR-R1059', 'P-000003', 'allow', 'P-000003', NOW())`,
        [adminCtx.tenantId],
      );
    });

    await regRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, row_version, created_by_id, created_at, updated_by_id, updated_at, field_values_json
         ) VALUES
         ($1, 'SO-R1059-VIS', 'sign_off', 'SO-R1', 'R1059 Sign-off Draft Beta', 'pending_approval',
          'MAT-R1059-DRAFT-2', 'P-000001', 1, 'P-000002', NOW() - interval '1 day', 'P-000002', NOW(),
          '{"signOffKind":"write_off","matterNumber":"DRAFT","subtitle":"Draft Beta write-off","legacySignOffStatus":"Pending"}'::jsonb),
         ($1, 'SO-R1059-HIDDEN', 'sign_off', 'SO-R2', 'R1059 Hidden Barred Sign-off', 'pending_approval',
          'MAT-R1059-BARRED', 'P-000001', 1, 'P-000003', NOW() - interval '1 day', 'P-000003', NOW(),
          '{"signOffKind":"write_off","matterNumber":"DRAFT","subtitle":"Barred write-off","legacySignOffStatus":"Pending"}'::jsonb)`,
        [adminCtx.tenantId],
      );
    });

    // Partner P-000001 sees 1 finance row + 3 draft CDD rows = 4 total (no duplicate, no barred matter/sign-off)
    const partnerData = await runAsTestActor(
      'P-000001',
      () => loadHomePageData('P-000001', undefined, { nowIso: FIXED_NOW_ISO }),
      { roles: ['partner'], mfaVerified: false },
    );
    expect(partnerData.homeBoundedData.matterPostFinance?.partnerAttentionCdd.totalCount).toBe(3);
    expect(partnerData.signOffs.some((s) => s.id === 'SO-R1059-VIS')).toBe(true);
    expect(partnerData.signOffs.some((s) => s.id === 'SO-R1059-HIDDEN')).toBe(false);
    expect(partnerData.matters.some((m) => m.id === 'MAT-R1059-BARRED')).toBe(false);

    // Positive control: P-000003 (allowed on BR-R1059) CAN see the barred draft matter & sign-off
    const riskData = await runAsTestActor(
      'P-000003',
      () => loadHomePageData('P-000003', { previewRole: 'partner' }, { nowIso: FIXED_NOW_ISO }),
      { roles: ['risk_compliance'], mfaVerified: true },
    );
    expect(riskData.signOffs.some((s) => s.id === 'SO-R1059-HIDDEN')).toBe(true);

    // Render HomeClient with real partnerData and inspect actual HTML links & counts
    const html = renderHomeFromLoader(partnerData);
    const attnPanel = extractPanelHtml(html, 'matters_needing_partner_attention');
    expect(attnPanel).toContain('4 matters');
    expect(attnPanel).not.toContain('R1059 Barred Secret Draft');
    // Overlapping finance matter appears only once (fin row)
    expect((attnPanel.match(/Finance Attention Overlap/g) ?? []).length).toBe(1);
    for (const [id, title] of [
      ['MAT-R1059-DRAFT-1', 'R1059 Draft Alpha'],
      ['MAT-R1059-DRAFT-2', 'R1059 Draft Beta'],
      ['MAT-R1059-DRAFT-3', 'R1059 Draft Gamma'],
    ] as const) {
      expect(attnPanel).toContain(title);
      const hrefCount = (attnPanel.match(new RegExp(`href="/matters/${id}"`, 'g')) ?? []).length;
      expect(hrefCount, `Expected title + Review matter links for ${id}`).toBe(2);
    }

    const soPanel = extractPanelHtml(html, 'sign_offs_and_approvals');
    expect(soPanel).toContain('href="/matters/MAT-R1059-DRAFT-2">R1059 Sign-off Draft Beta</a>');
    expect(soPanel).not.toContain('R1059 Hidden Barred Sign-off');

    // Synthetic hidden-matter DRAFT sign-off passed to HomeClient while visible drafts are present:
    // must fall back to /matters (never mislink to Draft Alpha/Beta/Gamma).
    const hiddenSynthetic: SignOffItem = {
      id: 'SO-SYNTH-HIDDEN',
      kind: 'write_off',
      title: 'Synthetic Hidden Draft Sign-off',
      matterNumber: 'DRAFT',
      matterId: 'MAT-NOT-VISIBLE-999',
      subtitle: 'Hidden matter',
      requestedById: 'P-000002',
      requestedAt: FIXED_NOW_ISO,
      assignedPartnerId: 'P-000001',
      status: 'Pending',
      rowVersion: 1,
    };
    const synthHtml = renderHomeFromLoader(partnerData, {
      signOffs: [...partnerData.signOffs, hiddenSynthetic],
      homeBoundedData: {
        ...partnerData.homeBoundedData,
        signOffs: partnerData.homeBoundedData.signOffs
          ? {
              ...partnerData.homeBoundedData.signOffs,
              items: [...partnerData.homeBoundedData.signOffs.items, hiddenSynthetic],
              totalCount: partnerData.homeBoundedData.signOffs.totalCount + 1,
            }
          : null,
      },
    });
    const synthSoPanel = extractPanelHtml(synthHtml, 'sign_offs_and_approvals');
    expect(synthSoPanel).toContain('href="/matters">Synthetic Hidden Draft Sign-off</a>');
    expect(synthSoPanel).toContain('href="/matters/MAT-R1059-DRAFT-2">R1059 Sign-off Draft Beta</a>');
  }, 60_000);

  it('R1060: renders "All matters →" as /matters, cut fallback "View all" as /matters?tab=mine, and attention cut link as "View high-risk matters"', async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
    const adminCtx = testTenantCtx('P-000004');
    const matterRepo = new TenantMatterRepository();
    const pmsRepo = new TenantPmsRepository();
    const template = (
      await matterRepo.listVisibleMatters<Matter>(adminCtx, {
        viewerId: 'P-000004',
        hasRestrictedMatterAccess: true,
        limit: 1,
      })
    )[0]!;

    // Remove PMS rows so fee earner my_active_matters falls back to 1Squared matters
    await pmsRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(`DELETE FROM public.pms_matter_financials WHERE tenant_id = $1`, [
        adminCtx.tenantId,
      ]);
    });

    // Seed 28 active matters for P-000002 (supervised by P-000001, high risk, pending CDD)
    await matterRepo.withTenantTransaction(adminCtx, async (tx) => {
      await tx.query(
        `INSERT INTO public.matters (
           tenant_id, id, row_version, matter_number, title, client_type, client_id,
           practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
           responsible_partner_id, responsible_fee_earner_id, supervisor_id, team_id,
           risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
           engagement_letter_status, created_at, updated_at,
           additional_client_ids_json, restricted_access_user_ids_json,
           fields_json, custom_fields_json, opening_record_json, milestones_json
         )
         SELECT
           tenant_id, 'MAT-R1060-' || lpad(g::text, 2, '0'), 1,
           'R1060-' || lpad(g::text, 2, '0'), 'R1060 Matter ' || g,
           client_type, client_id, practice_area_id, work_type_subcategory_id,
           'matter_status.active', current_stage_id,
           'P-000001', 'P-000002', 'P-000001', team_id,
           'risk_rating.high', 'Cleared', FALSE, FALSE,
           'Signed & returned', NOW(), NOW(),
           '[]'::jsonb, '[]'::jsonb,
           '{}'::jsonb, '{}'::jsonb, '{"teamMemberIds":[],"amlStatus":"Pending"}'::jsonb, '{}'::jsonb
         FROM public.matters, generate_series(1, 28) g
         WHERE tenant_id = $1 AND id = $2`,
        [adminCtx.tenantId, template.id],
      );
    });

    // 1. Uncut my_active_matters header link says "All matters →" and points to /matters (NOT /matters?tab=mine)
    const feData = await runAsTestActor(
      'P-000002',
      () => loadHomePageData('P-000002', undefined, { nowIso: FIXED_NOW_ISO }),
      { roles: ['fee_earner'], mfaVerified: false },
    );
    const feUncutHtml = renderHomeFromLoader(feData, {
      allMatterFins: [],
      homeBoundedData: {
        ...feData.homeBoundedData,
        matters: feData.homeBoundedData.matters
          ? {
              ...feData.homeBoundedData.matters,
              myActiveMatters: {
                items: feData.homeBoundedData.matters.myActiveMatters.items.slice(0, 5),
                totalCount: 5,
              },
            }
          : null,
      },
    });
    const feUncutPanel = extractPanelHtml(feUncutHtml, 'my_active_matters');
    expect(feUncutPanel).toContain('href="/matters" class="panel-link">All matters →</a>');

    // 2. Cut fallback my_active_matters shows "Showing 25 of Y" + "View all" -> /matters?tab=mine
    const feCutHtml = renderHomeFromLoader(feData, { allMatterFins: [] });
    const feCutPanel = extractPanelHtml(feCutHtml, 'my_active_matters');
    expect(feCutPanel).toMatch(/Showing 25 of \d+/);
    expect(feCutPanel).toContain('href="/matters?tab=mine">View all</a>');

    // 3. Cut matters_needing_partner_attention shows "Showing 6 of Y" + "View high-risk matters"
    const partnerData = await runAsTestActor(
      'P-000001',
      () => loadHomePageData('P-000001', undefined, { nowIso: FIXED_NOW_ISO }),
      { roles: ['partner'], mfaVerified: false },
    );
    const ptHtml = renderHomeFromLoader(partnerData);
    const ptAttnPanel = extractPanelHtml(ptHtml, 'matters_needing_partner_attention');
    expect(ptAttnPanel).toMatch(/Showing 6 of \d+/);
    expect(ptAttnPanel).toContain('href="/matters?focus=high-risk">View high-risk matters</a>');
    expect(ptAttnPanel).not.toContain('>View all</a>');
  }, 60_000);
});
