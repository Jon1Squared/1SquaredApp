import { beforeEach, describe, expect, it } from 'vitest';
import {
  TenantMatterRepository,
  TenantRegisterRepository,
} from '@platform/core';
import type { RegisterRecord, RegisterTransition } from '@platform/core-api';
import {
  listRegistersWorkspaceDataRecord,
  resetAllDemoData,
} from '@/server/services';
import { createInformationBarrierRecord } from '@/server/informationBarrierServices';
import { getInitializedDocGenContext } from '@/server/documentGenerationServices';
import { runAsTestActor, testTenantCtx } from '@/server/testSupport/auditTestSupport';
import {
  testDataResetContext,
  testSecondTenantContext,
} from '@/test/testTenantContexts';
import type { Matter } from '@/domain/types';

const TENANT_A_ID = 'not-a-law-firm';

function makeTenantBCtx() {
  return testSecondTenantContext('fictional-chambers-uk');
}

function makeReg(
  partial: Pick<
    RegisterRecord,
    'id' | 'tenantId' | 'registerTypeKey' | 'reference' | 'title' | 'status' | 'matterId' | 'ownerId' | 'createdById' | 'createdAt'
  >,
): RegisterRecord {
  return {
    enquiryId: null,
    personId: null,
    organisationId: null,
    assignedApproverId: null,
    decidedById: null,
    decidedAt: null,
    dueAt: null,
    reviewAt: null,
    reminderScheduleDays: null,
    fieldValues: {},
    rowVersion: 1,
    updatedById: partial.createdById,
    updatedAt: partial.createdAt,
    ...partial,
  };
}

function makeTrans(
  partial: Pick<
    RegisterTransition,
    'id' | 'tenantId' | 'registerRecordId' | 'registerTypeKey' | 'transitionKey' | 'fromStatus' | 'toStatus' | 'actorId' | 'comment' | 'correlationId' | 'transitionedAt'
  >,
): RegisterTransition {
  return {
    payload: {},
    ...partial,
  };
}

async function seedTransitions(
  regRepo: TenantRegisterRepository,
  ctx: ReturnType<typeof testTenantCtx>,
  transitions: readonly RegisterTransition[],
): Promise<void> {
  if (transitions.length === 0) return;
  await regRepo.withTenantTransaction(ctx, async (tx) => {
    for (const t of transitions) {
      await tx.query(
        `INSERT INTO public.register_transitions (
           tenant_id, id, register_record_id, register_type_key, transition_key,
           from_status, to_status, actor_id, comment, payload_json, correlation_id, transitioned_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12::timestamptz)
         ON CONFLICT (tenant_id, id) DO NOTHING`,
        [
          ctx.tenantId,
          t.id,
          t.registerRecordId,
          t.registerTypeKey,
          t.transitionKey,
          t.fromStatus,
          t.toStatus,
          t.actorId,
          t.comment ?? null,
          JSON.stringify(t.payload ?? {}),
          t.correlationId,
          t.transitionedAt,
        ],
      );
    }
  });
}

describe('S2-04a: Bounded registers, documents and key dates', () => {
  beforeEach(async () => {
    await resetAllDemoData('P-000004', testDataResetContext());
  });

  describe('Registers workspace (Corrections 7–12)', () => {
    it('pages firm-wide registers, clamps page, batches transitions, slims staff, and keeps matterId mode unpaged with deep links', async () => {
      const ctx = testTenantCtx('P-000001');
      const regRepo = new TenantRegisterRepository();
      const matterRepo = new TenantMatterRepository();

      const matters = await matterRepo.listVisibleMatters<Matter>(ctx, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 5,
      });
      const targetMatter = matters[0]!;
      expect(targetMatter).toBeDefined();

      // Seed 58 undertakings on targetMatter + 2 custom unknown-type records + 1 complaint
      const seededRecords: RegisterRecord[] = [];
      const seededTransitions: RegisterTransition[] = [];
      for (let i = 1; i <= 58; i += 1) {
        const id = `RR-S204A-M-${String(i).padStart(3, '0')}`;
        const ts = new Date(Date.UTC(2026, 10, 1, 12, 0, i)).toISOString();
        const rec = makeReg({
          id,
          tenantId: TENANT_A_ID,
          registerTypeKey: 'undertaking',
          reference: `UND-S204A-${String(i).padStart(3, '0')}`,
          title: `Undertaking Batch Item ${i}`,
          status: i % 2 === 0 ? 'open' : 'varied',
          matterId: targetMatter.id,
          ownerId: 'P-000001',
          createdById: 'P-000001',
          createdAt: ts,
        });
        seededRecords.push(rec);
        seededTransitions.push(
          makeTrans({
            id: `RT-S204A-${String(i).padStart(3, '0')}`,
            tenantId: TENANT_A_ID,
            registerRecordId: id,
            registerTypeKey: 'undertaking',
            transitionKey: 'create',
            fromStatus: '',
            toStatus: rec.status,
            actorId: 'P-000001',
            comment: `Created ${i}`,
            correlationId: 's204a-seed',
            transitionedAt: ts,
          }),
        );
      }
      const unknownRecId = 'RR-S204A-UNK-001';
      seededRecords.push(
        makeReg({
          id: unknownRecId,
          tenantId: TENANT_A_ID,
          registerTypeKey: 'custom_unregistered_type',
          reference: 'UNK-S204A-001',
          title: 'Unknown Custom Register Entry',
          status: 'open',
          matterId: null,
          ownerId: 'P-000001',
          createdById: 'P-000001',
          createdAt: '2026-09-01T10:00:00.000Z',
        }),
      );
      await regRepo.putRegisterRecords(ctx, seededRecords);
      await seedTransitions(regRepo, ctx, seededTransitions);

      // 1. Firm-wide paged mode as Partner (has register:view)
      const page1 = await runAsTestActor(
        'P-000001',
        () => listRegistersWorkspaceDataRecord({ page: 1, pageSize: 50 }, 'P-000001'),
        { roles: ['partner'], mfaVerified: false },
      );
      expect(page1.ok, JSON.stringify(page1)).toBe(true);
      if (!page1.ok) return;
      expect(page1.records).toHaveLength(50);
      expect(page1.page).toBe(1);
      expect(page1.pageSize).toBe(50);
      expect(page1.totalCount).toBeGreaterThanOrEqual(59);
      expect(page1.allTypesTotalCount).toBe(page1.totalCount);
      expect(page1.countsByType.undertaking).toBeGreaterThanOrEqual(58);
      // Unknown type visible to register:view holder
      expect(page1.countsByType.custom_unregistered_type).toBe(1);
      // Batched transitions present for page 1 rows
      expect(page1.transitionsByRecordId['RR-S204A-M-058']?.length).toBe(1);
      // Correction 10: Slim staff list has ZERO employment property
      expect(page1.people.length).toBeGreaterThan(0);
      for (const p of page1.people) {
        expect('employment' in p).toBe(false);
        expect(typeof p.firstName).toBe('string');
      }

      // 2. Page clamping when requesting page far past end
      const clamped = await runAsTestActor(
        'P-000001',
        () => listRegistersWorkspaceDataRecord({ page: 999, pageSize: 50 }, 'P-000001'),
        { roles: ['partner'], mfaVerified: false },
      );
      expect(clamped.ok).toBe(true);
      if (!clamped.ok) return;
      expect(clamped.page).toBe(clamped.totalPages);
      expect(clamped.records.length).toBeGreaterThan(0);

      // 3. Correction 8: Deep link to a record beyond page 1 (unknownRecId is oldest -> page 2)
      const deepLink = await runAsTestActor(
        'P-000001',
        () =>
          listRegistersWorkspaceDataRecord(
            { page: 1, pageSize: 50, selectedRecordId: unknownRecId },
            'P-000001',
          ),
        { roles: ['partner'], mfaVerified: false },
      );
      expect(deepLink.ok).toBe(true);
      if (!deepLink.ok) return;
      expect(deepLink.records.some((r) => r.id === unknownRecId)).toBe(false);
      expect(deepLink.selectedRecord?.id).toBe(unknownRecId);

      // Non-existent record ID returns selectedRecord: null
      const missingLink = await runAsTestActor(
        'P-000001',
        () =>
          listRegistersWorkspaceDataRecord(
            { page: 1, pageSize: 50, selectedRecordId: 'RR-DOES-NOT-EXIST' },
            'P-000001',
          ),
        { roles: ['partner'], mfaVerified: false },
      );
      expect(missingLink.ok).toBe(true);
      if (!missingLink.ok) return;
      expect(missingLink.selectedRecord).toBeNull();

      // 4. Correction 7: matterId mode returns ALL 58 undertakings unpaged!
      const matterMode = await runAsTestActor(
        'P-000001',
        () => listRegistersWorkspaceDataRecord({ matterId: targetMatter.id }, 'P-000001'),
        { roles: ['partner'], mfaVerified: false },
      );
      expect(matterMode.ok).toBe(true);
      if (!matterMode.ok) return;
      expect(matterMode.records.filter((r) => r.id.startsWith('RR-S204A-M-'))).toHaveLength(58);
      expect(matterMode.totalCount).toBe(matterMode.records.length);
      expect(matterMode.page).toBe(1);
      expect(matterMode.totalPages).toBe(1);
      expect(matterMode.transitionsByRecordId['RR-S204A-M-001']?.length).toBe(1);

      // 5. Correction 9: Type permissions applied in SQL (finance lacks register:view and undertaking:manage?
      //    check SQL counts exclude unknown/disallowed types for a viewer with only registerTypeKeys subset)
      const directRestrictedCounts = await regRepo.countVisibleRegisterRecordsByType(ctx, 'P-000001', {
        registerTypeKeys: ['undertaking'],
      });
      expect(Object.keys(directRestrictedCounts.byType)).toEqual(['undertaking']);
      expect(directRestrictedCounts.byType.custom_unregistered_type).toBeUndefined();
      const emptyKeysPage = await regRepo.listVisibleRegisterRecordsPageWithCount(ctx, 'P-000001', {
        registerTypeKeys: [],
      });
      expect(emptyKeysPage.records).toEqual([]);
      expect(emptyKeysPage.totalCount).toBe(0);

      // 6. Correction 9: Search never matches a matter hidden by an active barrier
      const hiddenMatter = matters[1]!;
      await runAsTestActor(
        'P-000003',
        async () => {
          const br = await createInformationBarrierRecord(
            {
              name: 'S2-04a Hidden Matter Barrier',
              reason: 'Test search non-leakage',
              approvedByPersonId: 'P-000003',
              targets: [{ targetType: 'matter', targetId: hiddenMatter.id }],
              principals: [{ personId: 'P-000003', effect: 'allow' }],
            },
            'P-000003',
          );
          expect(br.ok).toBe(true);
        },
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      await regRepo.putRegisterRecords(ctx, [
        makeReg({
          id: 'RR-S204A-BARRED-1',
          tenantId: TENANT_A_ID,
          registerTypeKey: 'undertaking',
          reference: 'UND-S204A-BARRED',
          title: 'Secret Barrier Undertaking',
          status: 'open',
          matterId: hiddenMatter.id,
          ownerId: 'P-000003',
          createdById: 'P-000003',
          createdAt: '2026-12-01T10:00:00.000Z',
        }),
      ]);

      const searchByHiddenMatter = await runAsTestActor(
        'P-000002',
        () =>
          listRegistersWorkspaceDataRecord(
            { search: hiddenMatter.matterNumber },
            'P-000002',
          ),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(searchByHiddenMatter.ok).toBe(true);
      if (!searchByHiddenMatter.ok) return;
      expect(searchByHiddenMatter.records.some((r) => r.id === 'RR-S204A-BARRED-1')).toBe(false);
      expect(searchByHiddenMatter.totalCount).toBe(0);

      // Hidden deep-link behaves identically to non-existent ID
      const hiddenDeepLink = await runAsTestActor(
        'P-000002',
        () =>
          listRegistersWorkspaceDataRecord(
            { selectedRecordId: 'RR-S204A-BARRED-1' },
            'P-000002',
          ),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(hiddenDeepLink.ok).toBe(true);
      if (!hiddenDeepLink.ok) return;
      expect(hiddenDeepLink.selectedRecord).toBeNull();
    }, 30_000);

    it('enforces Rule 9 two-tenant isolation and forged claim refusal on new register repository methods', async () => {
      const ctxA = testTenantCtx('P-000001');
      const ctxB = makeTenantBCtx();
      const regRepo = new TenantRegisterRepository();

      await regRepo.putRegisterRecords(ctxB, [
        makeReg({
          id: 'RR-TENANT-B-ISO-1',
          tenantId: ctxB.tenantId,
          registerTypeKey: 'undertaking',
          reference: 'UND-TB-ISO-001',
          title: 'Tenant B Private Undertaking',
          status: 'open',
          matterId: null,
          ownerId: 'P-000001',
          createdById: 'P-000001',
          createdAt: '2026-12-01T10:00:00.000Z',
        }),
      ]);
      await seedTransitions(regRepo, ctxB, [
        makeTrans({
          id: 'RT-TENANT-B-ISO-1',
          tenantId: ctxB.tenantId,
          registerRecordId: 'RR-TENANT-B-ISO-1',
          registerTypeKey: 'undertaking',
          transitionKey: 'create',
          fromStatus: '',
          toStatus: 'open',
          actorId: 'P-000001',
          comment: 'Tenant B secret note',
          correlationId: 'tb-iso',
          transitionedAt: '2026-12-01T10:00:00.000Z',
        }),
      ]);

      // Tenant A cannot see Tenant B record, count, or transitions even with tampered ID
      const pageA = await regRepo.listVisibleRegisterRecordsPageWithCount(ctxA, 'P-000001', {
        search: 'UND-TB-ISO-001',
      });
      expect(pageA.records).toEqual([]);
      expect(pageA.totalCount).toBe(0);

      const countsA = await regRepo.countVisibleRegisterRecordsByType(ctxA, 'P-000001', {
        search: 'UND-TB-ISO-001',
      });
      expect(countsA.totalCount).toBe(0);

      const transA = await regRepo.listTransitionsForRecordIds(ctxA, ['RR-TENANT-B-ISO-1']);
      expect(transA['RR-TENANT-B-ISO-1']).toEqual([]);

      // Forged tenant claim rejected/isolated (zero Tenant B rows returned)
      const forgedCtx = { ...ctxA, tenantId: TENANT_A_ID, actorId: 'P-000001' };
      const forgedCheck = await regRepo.listTransitionsForRecordIds(forgedCtx, ['RR-TENANT-B-ISO-1']);
      expect(forgedCheck['RR-TENANT-B-ISO-1']).toEqual([]);
    }, 30_000);
  });

  describe('DocGen template preview (Correction 13)', () => {
    it('selects at most one accessible non-staff sample matter using preferNonStaffFirst and limit 10', async () => {
      const ctx = testTenantCtx('P-000001');
      const matterRepo = new TenantMatterRepository();

      // Seed a staff matter whose ID sorts before every seeded matter (`M-000000-STAFF`)
      const baseMatter = (
        await matterRepo.listVisibleMatters<Matter>(ctx, {
          viewerId: 'P-000001',
          hasRestrictedMatterAccess: true,
          limit: 1,
        })
      )[0]!;
      expect(baseMatter).toBeDefined();
      await matterRepo.putMatter(ctx, {
        ...baseMatter,
        id: 'M-000000-STAFF',
        matterNumber: 'STAFF-0000',
        title: 'Early Sorting Staff Matter',
        isStaffMatter: true,
        restrictedAccessUserIds: ['P-000001'],
        rowVersion: undefined,
      });

      // Default ordering stays m.id ASC (other callers unchanged)
      const defaultOrder = await matterRepo.listVisibleMatters<Matter>(ctx, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 1,
      });
      expect(defaultOrder[0]?.id).toBe('M-000000-STAFF');

      // Opt-in preferNonStaffFirst orders non-staff matters first
      const nonStaffFirst = await matterRepo.listVisibleMatters<Matter>(ctx, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        preferNonStaffFirst: true,
        limit: 10,
      });
      expect(nonStaffFirst.length).toBeGreaterThan(0);
      expect(nonStaffFirst.length).toBeLessThanOrEqual(10);
      expect(nonStaffFirst[0]?.isStaffMatter).toBeFalsy();

      // getInitializedDocGenContext returns exactly ONE non-staff sample matter
      const docGenCtx = await runAsTestActor(
        'P-000001',
        () => getInitializedDocGenContext('P-000001', undefined, { loadVisibleMatters: true }),
        { roles: ['partner'], mfaVerified: false },
      );
      expect(docGenCtx.matters).toHaveLength(1);
      expect(docGenCtx.matters[0]?.isStaffMatter).toBeFalsy();

      // Two-tenant isolation on preferNonStaffFirst + limit
      const ctxB = makeTenantBCtx();
      const tenantBMatters = await matterRepo.listVisibleMatters<Matter>(ctxB, {
        viewerId: 'P-000001',
        preferNonStaffFirst: true,
        limit: 10,
      });
      expect(tenantBMatters.some((m) => m.id === 'M-000000-STAFF')).toBe(false);
    }, 30_000);
  });
});
