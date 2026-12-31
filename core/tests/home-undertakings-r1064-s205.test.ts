import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TenantCatalogueRepository,
  TenantInformationBarrierRepository,
  TenantMatterRepository,
  TenantPmsRepository,
  TenantRegisterRepository,
  resolveTenantFromVerifiedToken,
  type TenantContext,
} from '../src/index';
import { createDefaultRoleConfigs, resolveHomeRoleDataNeeds } from '@/domain/homeConfig';
import type { HomePagesConfig, Matter } from '@/domain/types';
import { loadHomePostFinanceMatterLookup } from '@/server/homeQueryServices';
import { loadAdminPageData, loadHomePageData } from '@/server/pageLoaders';
import { resetAllDemoData, resetHomePagesConfig, saveHomePagesConfig } from '@/server/services';
import { runAsTestActor, setTestActorSession } from '@/server/testSupport/auditTestSupport';
import { testDataResetContext } from '@/test/testTenantContexts';

function makeCtx(
  tenantId: string,
  actorId: string,
  roles: readonly string[],
  mfaVerified = true,
): TenantContext {
  return resolveTenantFromVerifiedToken({
    verifiedToken: {
      __verifiedByOidcMiddleware: true,
      sub: actorId,
      name: `Test ${actorId}`,
      email: `${actorId.toLowerCase()}@${tenantId}.example`,
      tenantId,
      roles,
      mfaVerified,
    },
    hostingMode: 'multi_tenant',
    environment: 'test',
    correlationId: `corr-s205-home-${tenantId}-${actorId}`,
  });
}

async function asActor<R>(
  actorId: string,
  fn: () => Promise<R>,
  options?: { tenantId?: string; roles?: readonly string[]; mfaVerified?: boolean },
): Promise<R> {
  setTestActorSession(actorId, options);
  try {
    return await runAsTestActor(actorId, fn, options);
  } finally {
    setTestActorSession(null);
  }
}

describe('S2-05: Home undertakings (S2-D19, B47 partial), Admin count, and R1064', () => {
  const tenantA = 'not-a-law-firm';
  const tenantB = 'pembroke-vaughan';
  const partnerId = 'P-000001';
  const feeEarnerId = 'P-000002';
  const riskId = 'P-000003';
  const adminId = 'P-000004';
  const ctxA = makeCtx(tenantA, partnerId, ['partner']);
  const ctxB = makeCtx(tenantB, partnerId, ['partner']);

  const catRepo = new TenantCatalogueRepository();
  const regRepo = new TenantRegisterRepository();
  const matterRepo = new TenantMatterRepository();
  const barrierRepo = new TenantInformationBarrierRepository();
  const pmsRepo = new TenantPmsRepository();

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-10T10:00:00.000Z'));
    await resetAllDemoData(partnerId, testDataResetContext());
  });

  afterEach(() => {
    vi.useRealTimers();
    setTestActorSession(null);
    vi.restoreAllMocks();
  });

  it('bounds Home undertakings panel at LIMIT 8 with exact SQL count > 200, keeps file_review for risk_compliance only, and enforces tenant isolation', async () => {
    // Ensure a sample open matter exists for P-000002 (FE) / P-000001 (partner)
    let sampleMatterId = '';
    await matterRepo.withTenantTransaction(ctxA, async (tx) => {
      const mRes = await tx.query<{ id: string }>(
        `SELECT id FROM public.matters WHERE tenant_id = $1 AND client_id <> 'O-KEYDATE-STUB' LIMIT 1`,
        [ctxA.tenantId],
      );
      sampleMatterId = mRes.rows[0]!.id;
      await tx.query(
        `UPDATE public.matters
         SET responsible_fee_earner_id = $3, supervisor_id = $4, responsible_partner_id = $4
         WHERE tenant_id = $1 AND id = $2`,
        [ctxA.tenantId, sampleMatterId, feeEarnerId, partnerId],
      );
    });

    // Seed 205 open undertakings owned by P-000002 + 2 open file_review records
    await regRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, due_at, field_values_json, created_by_id, updated_by_id,
           created_at, updated_at, row_version
         )
         SELECT
           $1,
           'REG-S205-U-' || lpad(g::text, 3, '0'),
           'undertaking',
           'UND-S205-' || lpad(g::text, 3, '0'),
           'Bulk Undertaking ' || g,
           'open',
           $2,
           $3,
           ('2026-12-20T09:00:00Z'::timestamptz + (g || ' hours')::interval),
           jsonb_build_object('givenByPersonId', $4::text),
           $3,
           $3,
           NOW(),
           NOW(),
           1
         FROM generate_series(1, 205) AS g`,
        [ctxA.tenantId, sampleMatterId, feeEarnerId, partnerId],
      );
      await tx.query(
        `INSERT INTO public.register_records (
           tenant_id, id, register_type_key, reference, title, status,
           matter_id, owner_id, review_at, field_values_json, created_by_id, updated_by_id,
           created_at, updated_at, row_version
         )
         SELECT
           $1,
           'REG-S205-FR-' || g,
           'file_review',
           'FR-S205-' || g,
           'Periodic File Review ' || g,
           'scheduled',
           $2,
           $3,
           '2026-12-22T09:00:00Z'::timestamptz,
           '{}'::jsonb,
           $3,
           $3,
           NOW(),
           NOW(),
           1
         FROM generate_series(1, 2) AS g`,
        [ctxA.tenantId, sampleMatterId, riskId],
      );
    });

    // Verify default role configs include undertakings_and_file_reviews for fee_earner & partner
    const defaults = createDefaultRoleConfigs();
    expect(
      defaults.find((r) => r.key === 'fee_earner')?.summaryPanels,
    ).toContain('undertakings_and_file_reviews');
    expect(
      defaults.find((r) => r.key === 'partner')?.summaryPanels,
    ).toContain('undertakings_and_file_reviews');

    // Fee earner sees bounded LIMIT 8, exact count >= 205, NO file_review items, NO legacy 200-slice register load
    const feHome = await asActor(feeEarnerId, () => loadHomePageData(feeEarnerId));
    expect(feHome.homeBoundedData.openUndertakings).not.toBeNull();
    expect(feHome.homeBoundedData.openUndertakings!.items).toHaveLength(8);
    expect(feHome.homeBoundedData.openUndertakings!.totalCount).toBeGreaterThanOrEqual(205);
    expect(
      feHome.homeBoundedData.openUndertakings!.items.every(
        (r) => r.registerTypeKey === 'undertaking',
      ),
    ).toBe(true);
    expect(feHome.registerRecords).toHaveLength(0);

    // Partner sees bounded LIMIT 8, exact count >= 205, NO file_review items
    const partnerHome = await asActor(partnerId, () => loadHomePageData(partnerId));
    expect(partnerHome.homeBoundedData.openUndertakings).not.toBeNull();
    expect(partnerHome.homeBoundedData.openUndertakings!.items).toHaveLength(8);
    expect(partnerHome.homeBoundedData.openUndertakings!.totalCount).toBeGreaterThanOrEqual(205);
    expect(
      partnerHome.homeBoundedData.openUndertakings!.items.every(
        (r) => r.registerTypeKey === 'undertaking',
      ),
    ).toBe(true);

    // Risk & Compliance keeps file_review records alongside undertakings (R1072)
    const riskDirect = await regRepo.listHomeOpenUndertakingsWithCount(ctxA, riskId, {
      scope: 'all_visible',
      limit: 50,
    });
    expect(riskDirect.totalCount).toBeGreaterThanOrEqual(207);
    const riskHome = await asActor(riskId, () =>
      loadHomePageData(riskId, { previewRole: 'risk_compliance' }),
    );
    expect(riskHome.homeBoundedData.openUndertakings).not.toBeNull();
    expect(riskHome.homeBoundedData.openUndertakings!.items).toHaveLength(8);
    expect(riskHome.homeBoundedData.openUndertakings!.totalCount).toBeGreaterThanOrEqual(207);

    // Verify B47: resolveHomeRoleDataNeeds no longer sets needsRegisters for undertakings_and_file_reviews alone
    const feNeeds = resolveHomeRoleDataNeeds(feHome.shell.homePagesConfig, 'fee_earner');
    expect(feNeeds.needsUndertakingsPanel).toBe(true);
    expect(feNeeds.needsRegisters).toBe(false);

    // Tenant B sees 0 of Tenant A's undertakings
    const tenantBCount = await regRepo.listHomeOpenUndertakingsWithCount(ctxB, partnerId, {
      scope: 'all_visible',
      limit: 8,
    });
    expect(tenantBCount.totalCount).toBe(0);
    expect(tenantBCount.items).toHaveLength(0);

    // Forged tenant claim is rejected
    const forgedCtx = { ...ctxA, tenantId: ctxB.tenantId };
    await expect(
      regRepo.listHomeOpenUndertakingsWithCount(forgedCtx, partnerId, {
        scope: 'all_visible',
      }),
    ).rejects.toThrow();
  });

  it('never re-adds undertakings_and_file_reviews on page load after admin removes it, and preserves defaultPanelRollouts on reset (R1073)', async () => {
    const initial = await asActor(adminId, () => loadHomePageData(adminId));
    const currentCfg = initial.shell.homePagesConfig;
    // Simulate migration 0034 stamping defaultPanelRollouts (server intentionally preserves current marker on save)
    await catRepo.putHomePagesConfig(
      ctxA,
      {
        ...currentCfg,
        defaultPanelRollouts: {
          ...(currentCfg.defaultPanelRollouts ?? {}),
          s2_05_undertakings_panel: '2026-12-10T00:00:00.000Z',
        },
      },
      'migration:0034',
    );
    const withoutPanel: HomePagesConfig = {
      ...currentCfg,
      roles: currentCfg.roles.map((r) =>
        r.key === 'fee_earner'
          ? {
              ...r,
              primaryPanels: r.primaryPanels.filter((p) => p !== 'undertakings_and_file_reviews'),
              summaryPanels: r.summaryPanels.filter((p) => p !== 'undertakings_and_file_reviews'),
            }
          : r,
      ),
    };
    const saveRes = await asActor(
      adminId,
      () => saveHomePagesConfig(withoutPanel, adminId, { mfaVerified: true }),
      { mfaVerified: true },
    );
    expect(saveRes.ok).toBe(true);
    expect(saveRes.config.defaultPanelRollouts?.s2_05_undertakings_panel).toBe(
      '2026-12-10T00:00:00.000Z',
    );

    // Repeated page loads never re-add the removed panel
    const feAfter1 = await asActor(feeEarnerId, () => loadHomePageData(feeEarnerId));
    const feRole1 = feAfter1.shell.homePagesConfig.roles.find((r) => r.key === 'fee_earner');
    expect(feRole1?.primaryPanels).not.toContain('undertakings_and_file_reviews');
    expect(feRole1?.summaryPanels).not.toContain('undertakings_and_file_reviews');
    expect(feAfter1.homeBoundedData.openUndertakings).toBeNull();

    // Reset restores defaults and preserves defaultPanelRollouts marker
    const resetRes = await asActor(
      adminId,
      () => resetHomePagesConfig(adminId, { mfaVerified: true }),
      { mfaVerified: true },
    );
    expect(resetRes.ok).toBe(true);
    expect(resetRes.config.defaultPanelRollouts?.s2_05_undertakings_panel).toBe(
      '2026-12-10T00:00:00.000Z',
    );
    const saved = await catRepo.getHomePagesConfig<HomePagesConfig>(ctxA);
    expect(saved?.defaultPanelRollouts?.s2_05_undertakings_panel).toBe(
      '2026-12-10T00:00:00.000Z',
    );
  });

  it('filters Admin open undertakings count strictly to what the viewer may see (barriers & staff matters)', async () => {
    let normalMatterId = '';
    let staffMatterId = '';
    let barredMatterId = '';

    await matterRepo.withTenantTransaction(ctxA, async (tx) => {
      const mRes = await tx.query<{ id: string }>(
        `SELECT id FROM public.matters WHERE tenant_id = $1 AND client_id <> 'O-KEYDATE-STUB' ORDER BY id ASC LIMIT 3`,
        [ctxA.tenantId],
      );
      [normalMatterId, staffMatterId, barredMatterId] = mRes.rows.map((r) => r.id);

      await tx.query(
        `UPDATE public.matters
         SET is_staff_matter = FALSE,
             has_ethical_wall = FALSE,
             restricted_access_user_ids_json = '[]'::jsonb,
             opening_record_json = jsonb_set(
               COALESCE(opening_record_json, '{}'::jsonb),
               '{hasRestrictedAccessUserIds}',
               'false'::jsonb
             )
         WHERE tenant_id = $1 AND id = ANY($2::text[])`,
        [ctxA.tenantId, [normalMatterId, barredMatterId]],
      );
      await tx.query(
        `UPDATE public.matters
         SET is_staff_matter = TRUE,
             has_ethical_wall = FALSE,
             responsible_fee_earner_id = $4,
             restricted_access_user_ids_json = $3::jsonb,
             opening_record_json = jsonb_set(
               COALESCE(opening_record_json, '{}'::jsonb),
               '{hasRestrictedAccessUserIds}',
               'true'::jsonb
             )
         WHERE tenant_id = $1 AND id = $2`,
        [ctxA.tenantId, staffMatterId, JSON.stringify([partnerId]), partnerId],
      );
    });

    // Apply an active information barrier hiding barredMatterId from feeEarnerId
    await barrierRepo.withTenantTransaction(ctxA, async (tx) => {
      await tx.query(
        `INSERT INTO public.information_barriers (
           tenant_id, id, name, reason, status, source_kind,
           source_matter_id, source_conflict_match_id,
           approved_by_person_id, approved_at,
           created_by_person_id, created_at, updated_by_person_id, updated_at,
           row_version
         ) VALUES (
           $1, 'BAR-S205-ADMIN', 'S2-05 Admin Barrier', 'S2-05 visibility test barrier',
           'active', 'manual', $2, NULL,
           $3, NOW(), $3, NOW(), $3, NOW(), 1
         )`,
        [ctxA.tenantId, barredMatterId, riskId],
      );
      await tx.query(
        `INSERT INTO public.information_barrier_targets (
           tenant_id, barrier_id, target_type, target_id, added_by_person_id, added_at
         ) VALUES ($1, 'BAR-S205-ADMIN', 'matter', $2, $3, NOW())`,
        [ctxA.tenantId, barredMatterId, riskId],
      );
      await tx.query(
        `INSERT INTO public.information_barrier_principals (
           tenant_id, barrier_id, person_id, effect, added_by_person_id, added_at, note
         ) VALUES
           ($1, 'BAR-S205-ADMIN', $2, 'deny', $4, NOW(), 'Denied for test'),
           ($1, 'BAR-S205-ADMIN', $3, 'allow', $4, NOW(), 'Allowed for test')`,
        [ctxA.tenantId, feeEarnerId, partnerId, riskId],
      );
      await tx.query(
        `UPDATE public.matters SET has_ethical_wall = TRUE WHERE tenant_id = $1 AND id = $2`,
        [ctxA.tenantId, barredMatterId],
      );
    });

    // Baseline counts before inserting our 3 undertakings
    const baseRestricted = await regRepo.countVisibleOpenUndertakingsForAdmin(ctxA, feeEarnerId, {
      hasRestrictedMatterAccess: false,
    });
    const baseAllowed = await regRepo.countVisibleOpenUndertakingsForAdmin(ctxA, partnerId, {
      hasRestrictedMatterAccess: true,
    });

    await regRepo.withTenantTransaction(ctxA, async (tx) => {
      for (const [suffix, matterId] of [
        ['NORM', normalMatterId],
        ['STAFF', staffMatterId],
        ['BARRED', barredMatterId],
      ] as const) {
        await tx.query(
          `INSERT INTO public.register_records (
             tenant_id, id, register_type_key, reference, title, status,
             matter_id, owner_id, field_values_json, created_by_id, updated_by_id,
             created_at, updated_at, row_version
           ) VALUES (
             $1, $2, 'undertaking', $3, $4, 'open',
             $5, $6, '{}'::jsonb, $6, $6, NOW(), NOW(), 1
           )`,
          [
            ctxA.tenantId,
            `REG-S205-ADM-${suffix}`,
            `UND-ADM-${suffix}`,
            `Admin Count ${suffix}`,
            matterId,
            partnerId,
          ],
        );
      }
    });

    const restrictedCount = await regRepo.countVisibleOpenUndertakingsForAdmin(ctxA, feeEarnerId, {
      hasRestrictedMatterAccess: false,
    });
    const allowedCount = await regRepo.countVisibleOpenUndertakingsForAdmin(ctxA, partnerId, {
      hasRestrictedMatterAccess: true,
    });

    // feeEarnerId sees ONLY the normal undertaking (+1), NOT staff or barred
    expect(restrictedCount).toBe(baseRestricted + 1);
    // partnerId (restricted access, not barred) sees all 3 (+3)
    expect(allowedCount).toBe(baseAllowed + 3);

    // loadAdminPageData returns the viewer-filtered count
    const adminPage = await asActor(
      adminId,
      () => loadAdminPageData(adminId, { mfaVerified: true }),
      { mfaVerified: true },
    );
    expect('redirectTo' in adminPage).toBe(false);
    if (!('redirectTo' in adminPage)) {
      expect(typeof adminPage.visibleOpenUndertakingsCount).toBe('number');
      expect(adminPage.visibleOpenUndertakingsCount).toBeGreaterThanOrEqual(1);
    }

    // Tenant B sees 0 and forged tenant claim throws
    expect(
      await regRepo.countVisibleOpenUndertakingsForAdmin(ctxB, partnerId, {
        hasRestrictedMatterAccess: true,
      }),
    ).toBe(0);
    await expect(
      regRepo.countVisibleOpenUndertakingsForAdmin(
        { ...ctxA, tenantId: ctxB.tenantId },
        partnerId,
      ),
    ).rejects.toThrow();
  });

  it('excludes mismatched-code PMS finance-flagged matters before COUNT(*) OVER() and LIMIT 6 (R1064)', async () => {
    const matterIds = Array.from({ length: 8 }, (_, i) => `MAT-R1064-${i + 1}`);
    const pmsCodes = ['PMS-MISMATCH-R1064-1', 'PMS-MISMATCH-R1064-2'];
    const clearSynthetic = async () => {
      await pmsRepo.withTenantTransaction(ctxA, async (tx) => {
        await tx.query(
          `DELETE FROM public.pms_links WHERE tenant_id = $1 AND onesquared_id = ANY($2::text[])`,
          [ctxA.tenantId, matterIds],
        );
        await tx.query(
          `DELETE FROM public.pms_matters WHERE tenant_id = $1 AND matter_code = ANY($2::text[])`,
          [ctxA.tenantId, pmsCodes],
        );
      });
    };

    await clearSynthetic();
    try {
      await matterRepo.withTenantTransaction(ctxA, async (tx) => {
        // Lower pre-existing matters so our 8 synthetic high-risk matters are isolated
        await tx.query(
          `UPDATE public.matters SET risk_rating_id = 'risk_rating.low' WHERE tenant_id = $1`,
          [ctxA.tenantId],
        );
        const tmpl = await tx.query<{
          client_type: string;
          client_id: string;
          practice_area_id: string;
          work_type_subcategory_id: string;
          current_stage_id: string;
          team_id: string;
        }>(
          `SELECT client_type, client_id, practice_area_id, work_type_subcategory_id, current_stage_id, team_id
           FROM public.matters
           WHERE tenant_id = $1 AND client_id <> 'O-KEYDATE-STUB'
           LIMIT 1`,
          [ctxA.tenantId],
        );
        const t = tmpl.rows[0]!;
        for (let i = 0; i < matterIds.length; i++) {
          const id = matterIds[i]!;
          await tx.query(
            `INSERT INTO public.matters (
               tenant_id, id, row_version, matter_number, title, client_type, client_id,
               practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
               responsible_partner_id, responsible_fee_earner_id, supervisor_id, team_id,
               risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
               engagement_letter_status, created_at, updated_at,
               additional_client_ids_json, restricted_access_user_ids_json,
               fields_json, custom_fields_json, opening_record_json, milestones_json
             ) VALUES (
               $1, $2, 1, $3, $4, $5, $6,
               $7, $8, 'matter_status.active', $9,
               $10, $11, $10, $12,
               'risk_rating.high', 'Cleared', FALSE, FALSE,
               'Signed & returned', NOW(), NOW(),
               '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb,
               '{"amlStatus":"Pending"}'::jsonb, '[]'::jsonb
             )`,
            [
              ctxA.tenantId,
              id,
              `OS-R1064-${i + 1}`,
              `R1064 High Risk Matter ${i + 1}`,
              t.client_type,
              t.client_id,
              t.practice_area_id,
              t.work_type_subcategory_id,
              t.current_stage_id,
              partnerId,
              feeEarnerId,
              t.team_id,
            ],
          );
        }
      });

      const res = await loadHomePostFinanceMatterLookup({
        ctx: ctxA,
        currentUserId: partnerId,
        currentUser: { id: partnerId, supportsIds: [] },
        effectiveWorkPerson: { id: partnerId, supportsIds: [] },
        hasRestrictedMatterAccess: true,
        canViewCdd: true,
        activeStatusIds: ['matter_status.active'],
        values: [],
        roleDataNeeds: {
          ...resolveHomeRoleDataNeeds(
            {
              roles: createDefaultRoleConfigs(),
              firmSettings: {
                demoMode: false,
                workingDayPaceHours: 7,
                wipAgeThresholdDays: 60,
                debtOverdueThresholdDays: 60,
                callbackSlaOverdueMinutes: 0,
              },
              lastViewingRoleByUserId: {},
              updatedAt: '2026-12-10T00:00:00.000Z',
              updatedById: partnerId,
            },
            'partner',
          ),
          needsFinanceMatterLookup: false,
          needsPartnerAttention: true,
          needsRegisterLinkedMatters: false,
        },
        allMatterFins: [
          {
            matter_code: pmsCodes[0]!,
            max_invoice_days_past_due: 90,
            outstanding_debt: 1200,
            estimate_used_pct: 0.2,
          },
          {
            matter_code: pmsCodes[1]!,
            max_invoice_days_past_due: 10,
            outstanding_debt: 0,
            estimate_used_pct: 0.92,
          },
        ],
        pmsAllDisbursements: [],
        pmsAgedDebt: [],
        pmsLinks: [
          { entityType: 'matter', pmsCode: pmsCodes[0]!, onesquaredId: matterIds[0]! },
          { entityType: 'matter', pmsCode: pmsCodes[1]!, onesquaredId: matterIds[1]! },
        ],
        registerRecords: [],
      });

      expect(res).not.toBeNull();
      // 8 total high-risk pending-CDD matters minus 2 mismatched-code finance-flagged matters = 6 exact!
      expect(res!.partnerAttentionCdd.totalCount).toBe(6);
      const returnedIds = res!.partnerAttentionCdd.items.map((m: Matter) => m.id);
      expect(returnedIds).toHaveLength(6);
      expect(returnedIds).not.toContain(matterIds[0]!);
      expect(returnedIds).not.toContain(matterIds[1]!);
      expect(returnedIds).toContain(matterIds[6]!);
      expect(returnedIds).toContain(matterIds[7]!);
    } finally {
      await clearSynthetic();
    }
  });
});
