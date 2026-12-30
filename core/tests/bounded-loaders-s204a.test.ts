import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  TenantCatalogueRepository,
  TenantHrAndRbacRepository,
  TenantIntakeQuoteRepository,
  TenantKeyDateRepository,
  TenantMatterRepository,
  TenantRegisterRepository,
} from '@platform/core';
import type { KeyDate, KeyDateException, RegisterRecord, RegisterTransition } from '@platform/core-api';
import {
  exportKeyDateExceptionsReportRecord,
  getKeyDateExceptionsPageRecord,
  getKeyDateExceptionsReportRecord,
  listRegistersWorkspaceDataRecord,
  queryKeyDatesTeamDiaryPageRecord,
  queryKeyDatesTeamDiaryRecord,
  resetAllDemoData,
  updatePersonPermissionOverrides,
} from '@/server/services';
import {
  exportKeyDateExceptionsReportAction,
  listRegistersWorkspaceAction,
  queryKeyDatesTeamDiaryAction,
} from '@/app/actions';
import { setTestEntraSessionOverride } from '@/server/entraAuth';
import { loadKeyDatesPageData } from '@/server/pageLoaders';
import { createInformationBarrierRecord } from '@/server/informationBarrierServices';
import { getInitializedDocGenContext } from '@/server/documentGenerationServices';
import { getKeyDatesConfig } from '@/server/keyDateCalendarSyncService';
import { computeKeyDateExceptions, queryTeamDiaryEntries } from '@/domain/keyDateDiary';
import { hasKeyDatePermission } from '@/domain/keyDates';
import { createEmptyViewerBarrierContext, hydrateViewerBarrierContextForRecords } from '@/server/informationBarrierServices';
import { loadEffectiveTenantRbacConfig, loadStaffPeople } from '@/server/serviceSupport';
import { hasPersonPermission } from '@/domain/rbac';
import type { ChoiceValue, Enquiry, Team } from '@/domain/types';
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

      // 5. Correction 9 & R1050: Type permissions enforced through `listRegistersWorkspaceDataRecord`
      //    with real roles (no rows, no counts, no selectedRecord for disallowed types).
      //    (a) finance lacks cdd:view -> cannot see client_cdd records, counts, or deep link.
      const cddRecordId = 'RR-S204A-CDD-R1050';
      await regRepo.putRegisterRecords(ctx, [
        makeReg({
          id: cddRecordId,
          tenantId: TENANT_A_ID,
          registerTypeKey: 'cdd',
          reference: 'CDD-R1050-001',
          title: 'Client Due Diligence R1050',
          status: 'recorded',
          matterId: null,
          ownerId: 'P-000001',
          createdById: 'P-000001',
          createdAt: '2026-12-02T10:00:00.000Z',
        }),
      ]);
      const financeView = await runAsTestActor(
        'P-000009',
        () => listRegistersWorkspaceDataRecord({ selectedRecordId: cddRecordId }, 'P-000009'),
        { roles: ['finance'], mfaVerified: false },
      );
      expect(financeView.ok).toBe(true);
      if (!financeView.ok) return;
      expect(financeView.records.some((r) => r.registerTypeKey === 'cdd')).toBe(false);
      expect(financeView.countsByType.cdd).toBeUndefined();
      expect(financeView.selectedRecord).toBeNull();

      //    (b) fee_earner with register:view revoked (keeps undertaking:manage + cdd:view)
      //        cannot see unknown custom type or complaint records, counts, or deep links.
      const revokeRes = await runAsTestActor(
        'P-000004',
        () =>
          updatePersonPermissionOverrides(
            'P-000002',
            { grant: [], revoke: ['register:view'], reason: 'R1050 test' },
            'P-000004',
            { mfaVerified: true },
          ),
        { roles: ['admin'], mfaVerified: true },
      );
      expect(revokeRes.ok).toBe(true);

      const feNoRegView = await runAsTestActor(
        'P-000002',
        () => listRegistersWorkspaceDataRecord({ selectedRecordId: unknownRecId }, 'P-000002'),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(feNoRegView.ok).toBe(true);
      if (!feNoRegView.ok) return;
      expect(feNoRegView.records.some((r) => r.registerTypeKey === 'custom_unregistered_type')).toBe(false);
      expect(feNoRegView.records.some((r) => r.registerTypeKey === 'complaint')).toBe(false);
      expect(feNoRegView.countsByType.custom_unregistered_type).toBeUndefined();
      expect(feNoRegView.countsByType.complaint).toBeUndefined();
      expect(feNoRegView.selectedRecord).toBeNull();

      //    (c) enquiries_coordinator lacks all register permissions -> FORBIDDEN.
      const intakeView = await runAsTestActor(
        'P-000042',
        () => listRegistersWorkspaceDataRecord({}, 'P-000042'),
        { roles: ['enquiries_coordinator'], mfaVerified: false },
      );
      expect(intakeView.ok).toBe(false);

      //    (d) R1051: Type tab counts ignore status and search; Entries totalCount follows filters.
      const filteredPartner = await runAsTestActor(
        'P-000001',
        () =>
          listRegistersWorkspaceDataRecord(
            { status: 'varied', search: 'Undertaking Batch Item 1' },
            'P-000001',
          ),
        { roles: ['partner'], mfaVerified: false },
      );
      expect(filteredPartner.ok).toBe(true);
      if (!filteredPartner.ok) return;
      expect(filteredPartner.totalCount).toBeLessThan(page1.totalCount);
      expect(filteredPartner.allTypesTotalCount).toBeGreaterThanOrEqual(page1.allTypesTotalCount);
      expect(filteredPartner.countsByType.undertaking).toBe(page1.countsByType.undertaking);
      expect(filteredPartner.countsByType.custom_unregistered_type).toBe(1);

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

      // Real forged tenant claim rejected by guardedAction (`TENANCY_FORGERY_DETECTED`)
      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
      try {
        setTestEntraSessionOverride({
          personId: 'P-000001',
          tenantId: 'tenant-beta-forged',
          oid: '00000000-0000-4000-8000-000000000099',
          tid: '99999999-8888-7777-6666-555555555599',
          sub: 'P-000001',
          email: 'forged@pembrokevaughan.example',
          displayName: 'Forged Actor',
          entraRoles: ['partner', 'risk_compliance'],
          mappedRoles: ['partner', 'risk_compliance'],
          entraGroups: [],
          mfaVerified: true,
          amr: ['pwd', 'mfa'],
          authenticatedAt: nowIso,
          expiresAt,
        });
        await expect(
          listRegistersWorkspaceAction({}),
        ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
        await expect(
          queryKeyDatesTeamDiaryAction({}),
        ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
        await expect(
          exportKeyDateExceptionsReportAction({ format: 'csv' }),
        ).rejects.toThrow(/TENANCY_FORGERY_DETECTED/i);
      } finally {
        setTestEntraSessionOverride(undefined);
      }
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

  describe('Key dates team diary (Corrections 2, 3 & 12)', () => {
    it('achieves exact 8-role parity vs legacy in-memory diary query (with barriers, staff matters, enquiry-only dates & orphans)', async () => {
      const ctx = testTenantCtx('P-000001');
      const matterRepo = new TenantMatterRepository();
      const kdRepo = new TenantKeyDateRepository();
      const intakeRepo = new TenantIntakeQuoteRepository();
      const hrRepo = new TenantHrAndRbacRepository();
      const teams = await hrRepo.listAllTeams<Team>(ctx);
      const teamA = teams[0]!.id;
      const teamB = teams[1]?.id ?? teams[0]!.id;

      const openMatters = await matterRepo.listVisibleMatters<Matter>(ctx, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 4,
      });
      const openMatter = openMatters[0]!;
      const barredMatter = openMatters[1]!;

      await runAsTestActor(
        'P-000003',
        async () => {
          const br = await createInformationBarrierRecord(
            {
              name: 'S2-04a Diary Parity Barrier',
              reason: 'Parity test barrier',
              approvedByPersonId: 'P-000003',
              targets: [{ targetType: 'matter', targetId: barredMatter.id }],
              principals: [{ personId: 'P-000003', effect: 'allow' }],
            },
            'P-000003',
          );
          expect(br.ok).toBe(true);
        },
        { roles: ['risk_compliance'], mfaVerified: true },
      );

      // Seed a restricted staff matter (`isStaffMatter: true`, accessible to P-000001 only)
      const staffMatter: Matter = {
        ...openMatter,
        id: 'M-S204A-DIARY-STAFF',
        matterNumber: 'STF-S204A-001',
        title: 'Diary Parity Staff Matter',
        isStaffMatter: true,
        restrictedAccessUserIds: ['P-000001'],
        rowVersion: undefined,
      };
      await matterRepo.putMatter(ctx, staffMatter);

      // Seed key dates covering: open matter, barred matter, staff matter, enquiry-only, critical tie-breaker,
      // superseded, awaiting verification, and missing-matter orphan.
      const enquiries = await intakeRepo.listVisibleEnquiries<Enquiry>(ctx, 'P-000001', {
        hasRestrictedMatterAccess: true,
        limit: 1,
      });
      const sampleEnq = enquiries[0]!;
      const todayIso = '2026-12-30';
      const mkKd = (partial: Partial<KeyDate> & { id: string; title: string; dueDate: string; teamId: string }): KeyDate => ({
        matterId: openMatter.id,
        keyDateTypeId: 'limitation',
        category: 'limitation',
        status: 'confirmed',
        source: 'manual',
        isCritical: false,
        responsiblePersonIds: ['P-000002'],
        verification: { required: false },
        version: 1,
        createdById: 'P-000001',
        createdAt: '2026-12-01T09:00:00.000Z',
        updatedById: 'P-000001',
        updatedAt: '2026-12-01T09:00:00.000Z',
        ...partial,
      });

      const fixtures: KeyDate[] = [
        mkKd({ id: 'KD-S204A-P1', title: 'Normal Same Day', dueDate: '2027-02-01', teamId: teamA, isCritical: false }),
        mkKd({ id: 'KD-S204A-P2', title: 'Critical Same Day', dueDate: '2027-02-01', teamId: teamA, isCritical: true }),
        mkKd({ id: 'KD-S204A-P3', title: 'Barred Matter Date', dueDate: '2027-02-02', teamId: teamA, matterId: barredMatter.id }),
        mkKd({ id: 'KD-S204A-P4', title: 'Enquiry Only Date', dueDate: '2027-02-03', teamId: teamB, matterId: undefined, enquiryId: sampleEnq.id }),
        mkKd({ id: 'KD-S204A-P5', title: 'Superseded Date', dueDate: '2027-02-04', teamId: teamA, status: 'superseded' }),
        mkKd({ id: 'KD-S204A-P6', title: 'Awaiting Verification Date', dueDate: '2027-02-05', teamId: teamA, status: 'awaiting_verification' }),
        mkKd({ id: 'KD-S204A-P7-STAFF', title: 'Staff Matter Date', dueDate: '2027-02-06', teamId: teamA, matterId: staffMatter.id }),
      ];
      for (const kd of fixtures) {
        const writeCtx = kd.matterId === barredMatter.id ? testTenantCtx('P-000003') : ctx;
        await kdRepo.putKeyDate(writeCtx, kd, { expectedVersion: null });
      }
      // Raw insert of missing-matter orphan key date (must be excluded from diary per R949)
      await kdRepo.withTenantTransaction(ctx, async (tx) => {
        await tx.query(
          `INSERT INTO public.key_dates (
             tenant_id, id, matter_id, enquiry_id, key_date_type_id, category, title,
             due_date, is_critical, status, source, team_id,
             responsible_person_ids, verification_json,
             created_by_id, created_at, updated_by_id, updated_at, version
           ) VALUES (
             $1, 'KD-S204A-P8-ORPHAN', 'M-ORPHAN-S204A-DIARY', NULL,
             'limitation', 'limitation', 'Orphan Missing Matter Date',
             DATE '2027-02-07', FALSE, 'confirmed', 'manual', $2,
             '["P-000002"]'::jsonb, '{"required":false}'::jsonb,
             'P-000001', NOW(), 'P-000001', NOW(), 1
           )`,
          [ctx.tenantId, teamA],
        );
      });

      // 8 seeded role holders
      const actors: Array<{ id: string; role: string; mfa: boolean }> = [
        { id: 'P-000002', role: 'fee_earner', mfa: false },
        { id: 'P-000001', role: 'partner', mfa: false },
        { id: 'P-000010', role: 'legal_secretary', mfa: false },
        { id: 'P-000042', role: 'enquiries_coordinator', mfa: false },
        { id: 'P-000009', role: 'finance', mfa: false },
        { id: 'P-000003', role: 'risk_compliance', mfa: true },
        { id: 'P-000038', role: 'managing_partner', mfa: false },
        { id: 'P-000004', role: 'admin', mfa: true },
      ];

      const people = await loadStaffPeople(ctx);
      const rbacConfig = await loadEffectiveTenantRbacConfig(ctx);

      for (const a of actors) {
        await runAsTestActor(
          a.id,
          async () => {
            const actorCtx = testTenantCtx(a.id);
            const viewer = people.find((p) => p.id === a.id)!;
            const rbacOpts = {
              allPeople: people,
              teams,
              config: { rbac: rbacConfig },
              tenantId: actorCtx.tenantId,
              tokenRoles: [a.role as never],
              context: actorCtx,
              tokenRolesActorId: a.id,
            };
            const hasRestricted = hasPersonPermission(viewer, 'matter:restricted:access', rbacOpts);
            const config = await getKeyDatesConfig({ ctx: actorCtx, userId: a.id });

            // Old legacy reference (test helper only)
            const [legacyKds, legacyMatters, legacyEnqs] = await Promise.all([
              kdRepo.listAllVisibleKeyDates(actorCtx, a.id, { hasRestrictedMatterAccess: hasRestricted }),
              matterRepo.listVisibleMatters<Matter>(actorCtx, { viewerId: a.id, hasRestrictedMatterAccess: hasRestricted }),
              intakeRepo.listVisibleEnquiries<Enquiry>(actorCtx, a.id, { hasRestrictedMatterAccess: hasRestricted }),
            ]);
            const legacyReminders = await kdRepo.listReminderStatesForKeyDateIds(
              actorCtx,
              legacyKds.map((k) => k.id),
              { viewerId: a.id, hasRestrictedMatterAccess: hasRestricted },
            );
            const barrierCtx =
              legacyMatters.length > 0
                ? await hydrateViewerBarrierContextForRecords(actorCtx, a.id, { matters: legacyMatters, enquiries: legacyEnqs })
                : createEmptyViewerBarrierContext(a.id, actorCtx.tenantId);
            const expected = queryTeamDiaryEntries({
              viewer,
              query: {},
              todayIso,
              config,
              keyDates: legacyKds,
              reminderStates: legacyReminders,
              matters: legacyMatters,
              enquiries: legacyEnqs,
              teams,
              people,
              rbacOptions: rbacOpts,
              barrierContext: barrierCtx,
            });

            // New bounded query reading every page (pageSize 2 to exercise multi-page sorting/clamping)
            const collectedIds: string[] = [];
            let firstPageTotalCount = -1;
            let pageNum = 1;
            while (true) {
              const p = await queryKeyDatesTeamDiaryPageRecord(
                { mode: 'list', page: pageNum, pageSize: 2 },
                a.id,
                todayIso,
              );
              if (pageNum === 1) {
                firstPageTotalCount = p.totalCount;
              }
              collectedIds.push(...p.entries.map((e) => e.keyDateId));
              if (pageNum >= p.totalPages) break;
              pageNum += 1;
            }
            expect(collectedIds, `role=${a.role} (${a.id})`).toEqual(expected.map((e) => e.keyDateId));
            // R1050: totalCount must match the exact number of returned entries across all pages.
            expect(firstPageTotalCount, `totalCount role=${a.role}`).toBe(collectedIds.length);

            // Explicitly verify is_critical DESC tie-breaker on same due_date (KD-S204A-P2 before KD-S204A-P1)
            const idxCrit = collectedIds.indexOf('KD-S204A-P2');
            const idxNorm = collectedIds.indexOf('KD-S204A-P1');
            if (idxCrit !== -1 && idxNorm !== -1) {
              expect(idxCrit).toBeLessThan(idxNorm);
            }

            // Backwards-compatible queryKeyDatesTeamDiaryRecord matches identically
            const full = await queryKeyDatesTeamDiaryRecord({}, a.id, todayIso);
            expect(full.map((e) => e.keyDateId), `compat role=${a.role}`).toEqual(expected.map((e) => e.keyDateId));
          },
          { roles: [a.role], mfaVerified: a.mfa },
        );
      }
    }, 60_000);

    it('enforces team privacy, overdue counts, outside-window counts, calendar 500 cap, critical tie-break, and two-tenant isolation', async () => {
      const ctx = testTenantCtx('P-000001');
      const kdRepo = new TenantKeyDateRepository();
      const matterRepo = new TenantMatterRepository();
      const hrRepo = new TenantHrAndRbacRepository();
      const teams = await hrRepo.listAllTeams<Team>(ctx);
      const feTeam = teams.find((t) => t.memberIds.includes('P-000002') || t.leadIds.includes('P-000002'))!;
      const otherTeam = teams.find(
        (t) =>
          t.active &&
          !t.memberIds.includes('P-000002') &&
          !t.leadIds.includes('P-000002'),
      )!;
      expect(otherTeam).toBeDefined();
      const openMatter = (await matterRepo.listVisibleMatters<Matter>(ctx, { viewerId: 'P-000001', hasRestrictedMatterAccess: true, limit: 1 }))[0]!;
      const todayIso = '2026-12-30';

      // 1. Team privacy: fee earner without keydate:view_any_team requesting otherTeam gets 0 rows and ALL 0 counts
      await kdRepo.putKeyDate(
        ctx,
        {
          id: 'KD-S204A-OTHERTEAM',
          matterId: openMatter.id,
          keyDateTypeId: 'limitation',
          category: 'limitation',
          title: 'Other Team Overdue Date',
          dueDate: '2026-11-01',
          status: 'confirmed',
          source: 'manual',
          isCritical: true,
          responsiblePersonIds: ['P-000001'],
          teamId: otherTeam.id,
          verification: { required: false },
          version: 1,
          createdById: 'P-000001',
          createdAt: '2026-10-01T09:00:00.000Z',
          updatedById: 'P-000001',
          updatedAt: '2026-10-01T09:00:00.000Z',
        },
        { expectedVersion: null },
      );

      const deniedOtherTeam = await runAsTestActor(
        'P-000002',
        () => queryKeyDatesTeamDiaryPageRecord({ teamIds: [otherTeam.id] }, 'P-000002', todayIso),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(deniedOtherTeam.entries).toEqual([]);
      expect(deniedOtherTeam.totalCount).toBe(0);
      expect(deniedOtherTeam.overdueCount).toBe(0);
      expect(deniedOtherTeam.outsideWindowBeforeCount).toBe(0);
      expect(deniedOtherTeam.outsideWindowAfterCount).toBe(0);
      expect(deniedOtherTeam.awaitingVerificationCount).toBe(0);

      // 2. Seed 110 overdue dates + 405 dates inside January 2027 (515 total in Jan 2027) -> tests overdue >100, calendar >100 and >500 truncation
      await kdRepo.withTenantTransaction(ctx, async (tx) => {
        await tx.query(
          `INSERT INTO public.key_dates (
             tenant_id, id, matter_id, enquiry_id, key_date_type_id, category, title,
             due_date, is_critical, status, source, team_id,
             responsible_person_ids, verification_json,
             created_by_id, created_at, updated_by_id, updated_at, version
           )
           SELECT
             $1,
             'KD-S204A-OVR-' || lpad(g::text, 3, '0'),
             $2, NULL, 'limitation', 'limitation', 'Overdue ' || g,
             (DATE '2026-12-01' - ((g % 20) || ' days')::interval)::date,
             (g % 2 = 0), 'confirmed', 'manual', $3,
             '["P-000002"]'::jsonb, '{"required":false}'::jsonb,
             'P-000001', NOW(), 'P-000001', NOW(), 1
           FROM generate_series(1, 110) g
           UNION ALL
           SELECT
             $1,
             'KD-S204A-JAN-' || lpad(g::text, 3, '0'),
             $2, NULL, 'limitation', 'court_deadline', 'Jan2027 ' || g,
             (DATE '2027-01-01' + ((g - 1) % 28))::date,
             (g % 5 = 0), 'confirmed', 'manual', $3,
             '["P-000002"]'::jsonb, '{"required":false}'::jsonb,
             'P-000001', NOW(), 'P-000001', NOW(), 1
           FROM generate_series(1, 515) g
           UNION ALL
           SELECT
             $1,
             'KD-S204A-FEB-' || lpad(g::text, 3, '0'),
             $2, NULL, 'limitation', 'court_deadline', 'Feb2027 ' || g,
             (DATE '2027-02-01' + ((g - 1) % 27))::date,
             (g % 5 = 0), 'confirmed', 'manual', $3,
             '["P-000002"]'::jsonb, '{"required":false}'::jsonb,
             'P-000001', NOW(), 'P-000001', NOW(), 1
           FROM generate_series(1, 120) g`,
          [ctx.tenantId, openMatter.id, feTeam.id],
        );
      });

      // Calendar mode (>100 and <=500 rows): ALL 120 dates appear with truncated: false
      const febCal = await runAsTestActor(
        'P-000003',
        () => queryKeyDatesTeamDiaryPageRecord({ teamIds: [feTeam.id], from: '2027-02-01', to: '2027-02-28', mode: 'calendar' }, 'P-000003', todayIso),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(febCal.entries.filter((e) => e.keyDateId.startsWith('KD-S204A-FEB-'))).toHaveLength(120);
      expect(febCal.truncated).toBe(false);
      expect(febCal.totalCount).toBe(febCal.entries.length);

      const overduePage = await runAsTestActor(
        'P-000003',
        () => queryKeyDatesTeamDiaryPageRecord({ teamIds: [feTeam.id], overdueOnly: true, page: 1, pageSize: 100 }, 'P-000003', todayIso),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(overduePage.overdueCount).toBeGreaterThanOrEqual(110);
      expect(overduePage.entries).toHaveLength(100);
      expect(overduePage.totalPages).toBeGreaterThanOrEqual(2);

      // Outside-window counts when filtering to Jan 2027
      const janList = await runAsTestActor(
        'P-000003',
        () => queryKeyDatesTeamDiaryPageRecord({ teamIds: [feTeam.id], from: '2027-01-01', to: '2027-01-31', mode: 'list' }, 'P-000003', todayIso),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(janList.outsideWindowBeforeCount).toBeGreaterThanOrEqual(110);

      // Calendar mode (>500 rows): returns exactly 500, truncated: true, exact totalCount >= 515
      const janCal = await runAsTestActor(
        'P-000003',
        () => queryKeyDatesTeamDiaryPageRecord({ teamIds: [feTeam.id], from: '2027-01-01', to: '2027-01-31', mode: 'calendar' }, 'P-000003', todayIso),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(janCal.entries).toHaveLength(500);
      expect(janCal.truncated).toBe(true);
      expect(janCal.totalCount).toBeGreaterThanOrEqual(515);

      // Rule 9: Tenant B cannot see Tenant A's key dates in diary queries
      const ctxB = makeTenantBCtx();
      const bDiary = await kdRepo.queryVisibleKeyDatesDiaryPageWithCount(ctxB, {
        viewerId: 'P-000001',
        permittedTeamIds: [feTeam.id, otherTeam.id],
        todayIso,
      });
      expect(bDiary.keyDates).toEqual([]);
      expect(bDiary.totalCount).toBe(0);
    }, 60_000);
  });

  describe('Key dates exceptions & export (Corrections 4, 5, 6, 12 & R1043)', () => {
    it('achieves exact 8-role parity vs legacy computeKeyDateExceptions (including orphans & hidden existing matters)', async () => {
      const ctx = testTenantCtx('P-000001');
      const matterRepo = new TenantMatterRepository();
      const kdRepo = new TenantKeyDateRepository();
      const hrRepo = new TenantHrAndRbacRepository();
      const catRepo = new TenantCatalogueRepository();
      const teams = await hrRepo.listAllTeams<Team>(ctx);
      const teamA = teams[0]!.id;
      const openMatters = await matterRepo.listVisibleMatters<Matter>(ctx, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 2,
      });
      const openMatter = openMatters[0]!;
      const barredMatter = openMatters[1]!;

      await runAsTestActor(
        'P-000003',
        async () => {
          const br = await createInformationBarrierRecord(
            {
              name: 'S2-04a Exceptions Parity Barrier',
              reason: 'Test hidden existing matter is never treated as orphan',
              approvedByPersonId: 'P-000003',
              targets: [{ targetType: 'matter', targetId: barredMatter.id }],
              principals: [{ personId: 'P-000003', effect: 'allow' }],
            },
            'P-000003',
          );
          expect(br.ok).toBe(true);
        },
        { roles: ['risk_compliance'], mfaVerified: true },
      );

      // Seed: past-due on open matter, past-due on barred matter (must NEVER appear as orphan!), and true orphan
      await kdRepo.withTenantTransaction(ctx, async (tx) => {
        await tx.query(
          `INSERT INTO public.key_dates (
             tenant_id, id, matter_id, enquiry_id, key_date_type_id, category, title,
             due_date, is_critical, status, source, team_id,
             responsible_person_ids, verification_json,
             created_by_id, created_at, updated_by_id, updated_at, version
           ) VALUES
           ($1, 'KD-S204A-EX-OPEN', $2, NULL, 'limitation', 'limitation', 'Open Past Due', DATE '2026-10-01', TRUE, 'confirmed', 'manual', $4, '["P-000002"]'::jsonb, '{"required":false}'::jsonb, 'P-000001', NOW(), 'P-000001', NOW(), 1),
           ($1, 'KD-S204A-EX-BARRED', $3, NULL, 'limitation', 'limitation', 'Barred Past Due', DATE '2026-10-02', TRUE, 'confirmed', 'manual', $4, '["P-000003"]'::jsonb, '{"required":false}'::jsonb, 'P-000003', NOW(), 'P-000003', NOW(), 1),
           ($1, 'KD-S204A-EX-ORPHAN', 'M-DOES-NOT-EXIST', NULL, 'limitation', 'limitation', 'True Orphan', DATE '2026-10-03', FALSE, 'confirmed', 'manual', $4, '[]'::jsonb, '{"required":false}'::jsonb, 'P-000004', NOW(), 'P-000004', NOW(), 1)`,
          [ctx.tenantId, openMatter.id, barredMatter.id, teamA],
        );
      });

      const todayIso = '2026-12-30';
      const nowIso = `${todayIso}T09:00:00.000Z`;
      const people = await loadStaffPeople(ctx);
      const rbacConfig = await loadEffectiveTenantRbacConfig(ctx);
      const values = await catRepo.listAllChoiceValues<ChoiceValue>(ctx);

      const actors: Array<{ id: string; role: string; mfa: boolean }> = [
        { id: 'P-000002', role: 'fee_earner', mfa: false },
        { id: 'P-000001', role: 'partner', mfa: false },
        { id: 'P-000010', role: 'legal_secretary', mfa: false },
        { id: 'P-000042', role: 'enquiries_coordinator', mfa: false },
        { id: 'P-000009', role: 'finance', mfa: false },
        { id: 'P-000003', role: 'risk_compliance', mfa: true },
        { id: 'P-000038', role: 'managing_partner', mfa: false },
        { id: 'P-000004', role: 'admin', mfa: true },
      ];

      for (const a of actors) {
        await runAsTestActor(
          a.id,
          async () => {
            const actorCtx = testTenantCtx(a.id);
            const viewer = people.find((p) => p.id === a.id)!;
            const rbacOpts = {
              allPeople: people,
              teams,
              config: { rbac: rbacConfig },
              tenantId: actorCtx.tenantId,
              tokenRoles: [a.role as never],
              context: actorCtx,
              tokenRolesActorId: a.id,
            };
            const hasRestricted = hasPersonPermission(viewer, 'matter:restricted:access', rbacOpts);
            const config = await getKeyDatesConfig({ ctx: actorCtx, userId: a.id });
            const canConfigure = hasKeyDatePermission(viewer, 'keydate:configure', {
              config,
              allPeople: people,
              teams,
              rbac: rbacOpts,
            });

            // Legacy reference
            const legacyKds = await kdRepo.listKeyDatesForExceptionsReport(actorCtx, a.id, {
              includeMissingMatterOrphans: canConfigure,
              hasRestrictedMatterAccess: hasRestricted,
            });
            const legacyMatters = await matterRepo.listVisibleMatters<Matter>(actorCtx, {
              viewerId: a.id,
              hasRestrictedMatterAccess: hasRestricted,
            });
            const barrierCtx =
              legacyMatters.length > 0
                ? await hydrateViewerBarrierContextForRecords(actorCtx, a.id, { matters: legacyMatters })
                : createEmptyViewerBarrierContext(a.id, actorCtx.tenantId);
            const matterIds = Array.from(
              new Set([...legacyKds.map((k) => k.matterId), ...legacyMatters.map((m) => m.id)].filter((x): x is string => Boolean(x))),
            );
            const kdIds = legacyKds.map((k) => k.id);
            const [na, rem, sync] = await Promise.all([
              kdRepo.listNotApplicableForMatterIds(actorCtx, matterIds, { viewerId: a.id, hasRestrictedMatterAccess: hasRestricted }),
              kdRepo.listReminderStatesForKeyDateIds(actorCtx, kdIds, { viewerId: a.id, hasRestrictedMatterAccess: hasRestricted }),
              kdRepo.listCalendarSyncsForKeyDateIds(actorCtx, kdIds, { viewerId: a.id, hasRestrictedMatterAccess: hasRestricted }),
            ]);
            const expected = computeKeyDateExceptions({
              viewer,
              todayIso,
              nowIso,
              config,
              keyDates: legacyKds,
              notApplicable: na,
              reminderStates: rem,
              calendarSyncs: sync,
              matters: legacyMatters,
              teams,
              people,
              values,
              rbacOptions: rbacOpts,
              barrierContext: barrierCtx,
            });

            const actual = await getKeyDateExceptionsReportRecord({}, a.id, todayIso);
            const sig = (e: KeyDateException) => `${e.kind}|${e.teamId}|${e.matterId ?? ''}|${e.keyDateId ?? ''}`;
            expect(actual.map(sig), `exceptions role=${a.role}`).toEqual(expected.map(sig));
            // Hidden existing barred matter must NEVER be reported as orphan
            expect(
              actual.some((e) => e.kind === 'orphan_key_date_missing_matter' && e.keyDateId === 'KD-S204A-EX-BARRED'),
            ).toBe(false);
          },
          { roles: [a.role], mfaVerified: a.mfa },
        );
      }
    }, 60_000);

    it('finds missing required date past matter #250, caps screen at 250/250/500 with exact total, exports all with R1043 kind filter, and enforces two-tenant isolation', async () => {
      const ctx = testTenantCtx('P-000001');
      const matterRepo = new TenantMatterRepository();
      const kdRepo = new TenantKeyDateRepository();
      const hrRepo = new TenantHrAndRbacRepository();
      const teams = await hrRepo.listAllTeams<Team>(ctx);
      const teamA = teams[0]!.id;
      const baseMatter = (await matterRepo.listVisibleMatters<Matter>(ctx, { viewerId: 'P-000001', hasRestrictedMatterAccess: true, limit: 1 }))[0]!;
      const todayIso = '2026-12-30';

      // Seed 260 active dispute_resolution matters: first 255 HAVE their limitation date; last 5 (#256–#260) are MISSING it!
      // Plus 255 closed matters each with 1 open key date, plus 510 past-due confirmed key dates.
      await kdRepo.withTenantTransaction(ctx, async (tx) => {
        await tx.query(
          `INSERT INTO public.matters (
             tenant_id, id, row_version, matter_number, title, client_type, client_id,
             practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
             responsible_partner_id, responsible_fee_earner_id, team_id,
             risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
             engagement_letter_status, created_at, updated_at,
             additional_client_ids_json, restricted_access_user_ids_json,
             fields_json, custom_fields_json, opening_record_json, milestones_json
           )
           SELECT
             $1, 'MAT-S204A-DR-' || lpad(g::text, 3, '0'), 1, 'DR204A-' || lpad(g::text, 3, '0'),
             'DR Matter ' || g, 'organisation', $2,
             'work_type.dispute_resolution', 'work_type.dispute_resolution',
             'matter_status.active', 'stage.open', 'P-000001', 'P-000002', $3,
             'risk_rating.low', 'Cleared', FALSE, FALSE, 'Signed & returned',
             NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb,
             '{"matterTypeId":"work_type.dispute_resolution"}'::jsonb, '{}'::jsonb
           FROM generate_series(1, 260) g
           UNION ALL
           SELECT
             $1, 'MAT-S204A-CL-' || lpad(g::text, 3, '0'), 1, 'CL204A-' || lpad(g::text, 3, '0'),
             'Closed Matter ' || g, 'organisation', $2,
             'work_type.employment_and_hr', 'work_type.employment_and_hr',
             'matter_status.closed', 'stage.closed', 'P-000001', 'P-000002', $3,
             'risk_rating.low', 'Cleared', FALSE, FALSE, 'Signed & returned',
             NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb,
             '{"matterTypeId":"work_type.employment_and_hr"}'::jsonb, '{"closedAt":"2026-09-01"}'::jsonb
           FROM generate_series(1, 255) g`,
          [ctx.tenantId, baseMatter.clientId, teamA],
        );
        await tx.query(
          `INSERT INTO public.key_dates (
             tenant_id, id, matter_id, enquiry_id, key_date_type_id, category, title,
             due_date, is_critical, status, source, team_id,
             responsible_person_ids, verification_json,
             created_by_id, created_at, updated_by_id, updated_at, version
           )
           SELECT
             $1, 'KD-S204A-DR-' || lpad(g::text, 3, '0'), 'MAT-S204A-DR-' || lpad(g::text, 3, '0'),
             NULL, 'limitation', 'limitation', 'DR Lim ' || g,
             DATE '2028-06-01', TRUE, 'confirmed', 'manual', $2,
             '["P-000002"]'::jsonb, '{"required":false}'::jsonb,
             'P-000001', NOW(), 'P-000001', NOW(), 1
           FROM generate_series(1, 255) g
           UNION ALL
           SELECT
             $1, 'KD-S204A-CL-' || lpad(g::text, 3, '0'), 'MAT-S204A-CL-' || lpad(g::text, 3, '0'),
             NULL, 'limitation', 'limitation', 'Closed Open ' || g,
             DATE '2027-06-01', FALSE, 'confirmed', 'manual', $2,
             '["P-000002"]'::jsonb, '{"required":false}'::jsonb,
             'P-000001', NOW(), 'P-000001', NOW(), 1
           FROM generate_series(1, 255) g
           UNION ALL
           SELECT
             $1, 'KD-S204A-PD-' || lpad(g::text, 3, '0'), 'MAT-S204A-DR-001',
             NULL, 'court_deadline', 'court_deadline', 'Past Due ' || g,
             DATE '2026-11-01', FALSE, 'confirmed', 'manual', $2,
             '["P-000002"]'::jsonb, '{"required":false}'::jsonb,
             'P-000001', NOW(), 'P-000001', NOW(), 1
           FROM generate_series(1, 510) g`,
          [ctx.tenantId, teamA],
        );
      });

      // Screen mode: matter #256–#260 missing required date MUST appear, closed_matter_open_dates capped at 250, other capped at 500
      const screen = await runAsTestActor(
        'P-000003',
        () => getKeyDateExceptionsPageRecord({}, 'P-000003', todayIso),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(screen.exceptions.some((e) => e.matterId === 'MAT-S204A-DR-256' && e.kind === 'matter_missing_required_date')).toBe(true);
      expect(screen.exceptions.some((e) => e.matterId === 'MAT-S204A-DR-001' && e.kind === 'matter_missing_required_date')).toBe(false);
      expect(screen.closedOpenDatesTotal).toBeGreaterThanOrEqual(255);
      expect(screen.exceptions.filter((e) => e.kind === 'closed_matter_open_dates')).toHaveLength(250);
      expect(screen.otherTotal).toBeGreaterThanOrEqual(510);
      expect(screen.exceptions.filter((e) => e.kind !== 'matter_missing_required_date' && e.kind !== 'closed_matter_open_dates')).toHaveLength(500);
      expect(screen.truncated).toBe(true);
      expect(screen.totalCount).toBe(screen.missingRequiredTotal + screen.closedOpenDatesTotal + screen.otherTotal);

      // Export mode: NO truncation, returns EVERY exception and audits full count
      const exportedAll = await runAsTestActor(
        'P-000003',
        () => exportKeyDateExceptionsReportRecord({ format: 'json' }, 'P-000003', todayIso),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(exportedAll.ok).toBe(true);
      expect(exportedAll.count).toBe(screen.totalCount);

      // R1043: Export with kinds filter returns ONLY matching exception kind
      const exportedMissingOnly = await runAsTestActor(
        'P-000003',
        () =>
          exportKeyDateExceptionsReportRecord(
            { kinds: ['matter_missing_required_date'], format: 'json' },
            'P-000003',
            todayIso,
          ),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(exportedMissingOnly.ok).toBe(true);
      expect(exportedMissingOnly.count).toBe(screen.missingRequiredTotal);
      const parsedMissing = JSON.parse(exportedMissingOnly.content!) as KeyDateException[];
      expect(parsedMissing.every((e) => e.kind === 'matter_missing_required_date')).toBe(true);

      // R1043 UI contract check: handleExportExceptions forwards kinds
      const wsSrc = fs.readFileSync(
        path.join(process.cwd(), 'src/components/KeyDatesDiaryWorkspace.tsx'),
        'utf8',
      );
      expect(wsSrc).toContain('kinds: excKinds.length > 0 ? excKinds : undefined');

      // Rule 9: Tenant B cannot see Tenant A exception candidates
      const ctxB = makeTenantBCtx();
      const bMatters = await matterRepo.listVisibleMattersForKeyDateExceptionsBatch(ctxB, {
        viewerId: 'P-000001',
        mode: 'closed_with_open_key_dates',
        statusIds: ['matter_status.closed'],
        limit: 500,
      });
      expect(bMatters).toEqual([]);
      const bKds = await kdRepo.listExceptionCandidateKeyDatesBatch(ctxB, {
        viewerId: 'P-000001',
        kinds: ['past_due_unresolved'],
        todayIso,
        limit: 500,
      });
      expect(bKds.keyDates).toEqual([]);
    }, 60_000);

    it('keeps keyset export free of gaps/duplicates across concurrent batch inserts/updates and evaluates matters with >500 key dates completely', async () => {
      const ctx = testTenantCtx('P-000001');
      const matterRepo = new TenantMatterRepository();
      const kdRepo = new TenantKeyDateRepository();
      const hrRepo = new TenantHrAndRbacRepository();
      const teams = await hrRepo.listAllTeams<Team>(ctx);
      const teamA = teams[0]!.id;
      const baseMatter = (await matterRepo.listVisibleMatters<Matter>(ctx, { viewerId: 'P-000001', hasRestrictedMatterAccess: true, limit: 1 }))[0]!;
      const todayIso = '2026-12-30';

      // Seed 520 past-due key dates on one matter (spans 2 batches at limit 500)
      await kdRepo.withTenantTransaction(ctx, async (tx) => {
        await tx.query(
          `INSERT INTO public.key_dates (
             tenant_id, id, matter_id, enquiry_id, key_date_type_id, category, title,
             due_date, is_critical, status, source, team_id,
             responsible_person_ids, verification_json,
             created_by_id, created_at, updated_by_id, updated_at, version
           )
           SELECT
             $1, 'KD-S204A-KS-' || lpad(g::text, 3, '0'), $2, NULL,
             'court_deadline', 'court_deadline', 'Keyset ' || g,
             DATE '2026-11-01', FALSE, 'confirmed', 'manual', $3,
             '["P-000002"]'::jsonb, '{"required":false}'::jsonb,
             'P-000001', NOW(), 'P-000001', NOW(), 1
           FROM generate_series(1, 520) g`,
          [ctx.tenantId, baseMatter.id, teamA],
        );
      });

      const batch1 = await kdRepo.listExceptionCandidateKeyDatesBatch(ctx, {
        viewerId: 'P-000003',
        hasRestrictedMatterAccess: true,
        kinds: ['past_due_unresolved'],
        todayIso,
        limit: 500,
      });
      expect(batch1.keyDates).toHaveLength(500);
      const cursor = batch1.keyDates[batch1.keyDates.length - 1]!.id;

      // Insert a new row sorting BEFORE cursor AND update an earlier row between batches
      await kdRepo.withTenantTransaction(ctx, async (tx) => {
        await tx.query(
          `INSERT INTO public.key_dates (
             tenant_id, id, matter_id, enquiry_id, key_date_type_id, category, title,
             due_date, is_critical, status, source, team_id,
             responsible_person_ids, verification_json,
             created_by_id, created_at, updated_by_id, updated_at, version
           ) VALUES (
             $1, 'KD-S204A-KS-000-NEW', $2, NULL,
             'court_deadline', 'court_deadline', 'Inserted Early',
             DATE '2026-10-01', FALSE, 'confirmed', 'manual', $3,
             '["P-000002"]'::jsonb, '{"required":false}'::jsonb,
             'P-000001', NOW(), 'P-000001', NOW(), 1
           )`,
          [ctx.tenantId, baseMatter.id, teamA],
        );
        await tx.query(
          `UPDATE public.key_dates SET due_date = DATE '2026-10-15' WHERE tenant_id = $1 AND id = 'KD-S204A-KS-005'`,
          [ctx.tenantId],
        );
      });

      const batch2 = await kdRepo.listExceptionCandidateKeyDatesBatch(ctx, {
        viewerId: 'P-000003',
        hasRestrictedMatterAccess: true,
        kinds: ['past_due_unresolved'],
        todayIso,
        afterId: cursor,
        limit: 500,
      });
      const combined = [...batch1.keyDates.map((k) => k.id), ...batch2.keyDates.map((k) => k.id)];
      // Zero duplicates and ALL 520 original KS rows present with zero gaps!
      expect(new Set(combined).size).toBe(combined.length);
      expect(combined.filter((id) => /^KD-S204A-KS-\d{3}$/.test(id))).toHaveLength(520);
    }, 60_000);
  });

  describe('S2-04a review fixes (R1046–R1049)', () => {
    it('R1049: shows register records whose matter no longer exists while keeping hidden existing matters excluded', async () => {
      const ctx = testTenantCtx('P-000001');
      const regRepo = new TenantRegisterRepository();
      const matterRepo = new TenantMatterRepository();
      const matters = await matterRepo.listVisibleMatters<Matter>(ctx, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        limit: 2,
      });
      const hiddenMatter = matters[0]!;

      await runAsTestActor(
        'P-000003',
        async () => {
          const br = await createInformationBarrierRecord(
            {
              name: 'R1049 Hidden Matter Barrier',
              reason: 'Verify hidden vs missing matter distinction',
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
          id: 'RR-R1049-MISSING',
          tenantId: TENANT_A_ID,
          registerTypeKey: 'undertaking',
          reference: 'UND-R1049-MISS',
          title: 'Missing Matter Undertaking',
          status: 'open',
          matterId: 'M-MISSING-R1049',
          ownerId: 'P-000001',
          createdById: 'P-000001',
          createdAt: '2026-12-20T10:00:00.000Z',
        }),
        makeReg({
          id: 'RR-R1049-HIDDEN',
          tenantId: TENANT_A_ID,
          registerTypeKey: 'undertaking',
          reference: 'UND-R1049-HIDE',
          title: 'Hidden Existing Matter Undertaking',
          status: 'open',
          matterId: hiddenMatter.id,
          ownerId: 'P-000003',
          createdById: 'P-000003',
          createdAt: '2026-12-20T11:00:00.000Z',
        }),
      ]);

      const res = await runAsTestActor(
        'P-000002',
        () =>
          listRegistersWorkspaceDataRecord(
            { search: 'R1049', selectedRecordId: 'RR-R1049-MISSING' },
            'P-000002',
          ),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      // Missing-matter record IS shown (matches SQL count), hidden existing matter is NOT.
      expect(res.records.map((r) => r.id)).toEqual(['RR-R1049-MISSING']);
      expect(res.totalCount).toBe(1);
      expect(res.selectedRecord?.id).toBe('RR-R1049-MISSING');

      // Deep-linking to the hidden existing matter record returns null
      const hiddenLink = await runAsTestActor(
        'P-000002',
        () =>
          listRegistersWorkspaceDataRecord(
            { selectedRecordId: 'RR-R1049-HIDDEN' },
            'P-000002',
          ),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(hiddenLink.ok).toBe(true);
      if (!hiddenLink.ok) return;
      expect(hiddenLink.selectedRecord).toBeNull();

      // Two-tenant check on listExistingMatterIds
      const ctxB = makeTenantBCtx();
      const existingFromA = await matterRepo.listExistingMatterIds(ctx, [hiddenMatter.id, 'M-MISSING-R1049']);
      expect(existingFromA.has(hiddenMatter.id)).toBe(true);
      expect(existingFromA.has('M-MISSING-R1049')).toBe(false);
      const existingFromB = await matterRepo.listExistingMatterIds(ctxB, [hiddenMatter.id]);
      expect(existingFromB.size).toBe(0);
    }, 30_000);

    it('R1046: clearing teams or statuses uses all permitted teams and all non-superseded statuses while respecting team privacy', async () => {
      const ctx = testTenantCtx('P-000001');
      const hrRepo = new TenantHrAndRbacRepository();
      const matterRepo = new TenantMatterRepository();
      const kdRepo = new TenantKeyDateRepository();
      const teams = await hrRepo.listAllTeams<Team>(ctx);
      const feTeam = teams.find((t) => t.memberIds.includes('P-000002') || t.leadIds.includes('P-000002'))!;
      const otherTeam = teams.find(
        (t) =>
          t.active &&
          t.id !== feTeam.id &&
          !t.memberIds.includes('P-000002') &&
          !t.leadIds.includes('P-000002') &&
          !t.memberIds.includes('P-000003') &&
          !t.leadIds.includes('P-000003'),
      )!;
      expect(otherTeam).toBeDefined();
      const matter = (await matterRepo.listVisibleMatters<Matter>(ctx, { viewerId: 'P-000001', hasRestrictedMatterAccess: true, limit: 1 }))[0]!;

      const mk = (id: string, teamId: string, status: KeyDate['status']): KeyDate => ({
        id,
        matterId: matter.id,
        keyDateTypeId: 'limitation',
        category: 'limitation',
        title: `R1046 ${id}`,
        dueDate: '2027-03-01',
        status,
        source: 'manual',
        isCritical: false,
        teamId,
        responsiblePersonIds: ['P-000002'],
        verification: { required: false },
        version: 1,
        createdById: 'P-000001',
        createdAt: '2026-12-01T09:00:00.000Z',
        updatedById: 'P-000001',
        updatedAt: '2026-12-01T09:00:00.000Z',
      });
      await kdRepo.putKeyDate(ctx, mk('KD-R1046-OTHER', otherTeam.id, 'confirmed'), { expectedVersion: null });
      await kdRepo.putKeyDate(ctx, mk('KD-R1046-FE', feTeam.id, 'confirmed'), { expectedVersion: null });
      await kdRepo.putKeyDate(ctx, mk('KD-R1046-DONE', feTeam.id, 'met'), { expectedVersion: null });
      await kdRepo.putKeyDate(ctx, mk('KD-R1046-SUP', feTeam.id, 'superseded'), { expectedVersion: null });

      // Risk & compliance (has keydate:view_any_team) with allTeams=true sees entries from nonRcTeam AND effectiveTeamIds is []
      const rcAllTeams = await runAsTestActor(
        'P-000003',
        () =>
          loadKeyDatesPageData('P-000003', {
            allTeams: true,
            from: '2027-03-01',
            to: '2027-03-01',
            todayIso: '2026-12-30',
          }),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(rcAllTeams.effectiveTeamIds).toEqual([]);
      expect(rcAllTeams.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1046-OTHER')).toBe(true);

      // With allStatuses=true sees completed but still excludes superseded
      const rcAllStatuses = await runAsTestActor(
        'P-000003',
        () =>
          loadKeyDatesPageData('P-000003', {
            allTeams: true,
            allStatuses: true,
            from: '2027-03-01',
            to: '2027-03-01',
            todayIso: '2026-12-30',
          }),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(rcAllStatuses.effectiveStatuses).toEqual([]);
      expect(rcAllStatuses.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1046-DONE')).toBe(true);
      expect(rcAllStatuses.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1046-SUP')).toBe(false);

      // Fee earner without view_any_team with allTeams=true still sees ONLY own teams
      const feAllTeams = await runAsTestActor(
        'P-000002',
        () =>
          loadKeyDatesPageData('P-000002', {
            allTeams: true,
            from: '2027-03-01',
            to: '2027-03-01',
            todayIso: '2026-12-30',
          }),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(feAllTeams.effectiveTeamIds).toEqual([]);
      expect(feAllTeams.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1046-FE')).toBe(true);
      expect(feAllTeams.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1046-OTHER')).toBe(false);
    }, 30_000);

    it('R1047: ignores invalid from/to/month/week dates instead of failing PostgreSQL ::date casts', async () => {
      const res = await runAsTestActor(
        'P-000001',
        () =>
          loadKeyDatesPageData('P-000001', {
            from: '2026-02-30',
            to: 'abc',
            month: '2026-13',
            week: 'not-a-date',
            todayIso: '2026-12-30',
          }),
        { roles: ['partner'], mfaVerified: false },
      );
      expect(res.effectiveFrom).toBe('');
      expect(res.effectiveTo).toBe('');
      expect(res.activeMonth).toBe('2026-12');
      expect(res.activeWeekStart).toBe('2026-12-28');
    }, 30_000);

    it('R1048: uses one real ISO timestamp for exported exceptions instead of hardcoded 09:00', async () => {
      const ctx = testTenantCtx('P-000001');
      const matterRepo = new TenantMatterRepository();
      const kdRepo = new TenantKeyDateRepository();
      const hrRepo = new TenantHrAndRbacRepository();
      const teams = await hrRepo.listAllTeams<Team>(ctx);
      const matter = (await matterRepo.listVisibleMatters<Matter>(ctx, { viewerId: 'P-000001', hasRestrictedMatterAccess: true, limit: 1 }))[0]!;
      await kdRepo.putKeyDate(
        ctx,
        {
          id: 'KD-R1048-TS-1',
          matterId: matter.id,
          keyDateTypeId: 'limitation',
          category: 'limitation',
          title: 'Past due for R1048',
          dueDate: '2026-01-01',
          status: 'confirmed',
          source: 'manual',
          isCritical: false,
          teamId: teams[0]!.id,
          responsiblePersonIds: ['P-000002'],
          verification: { required: false },
          version: 1,
          createdById: 'P-000001',
          createdAt: '2025-12-01T09:00:00.000Z',
          updatedById: 'P-000001',
          updatedAt: '2025-12-01T09:00:00.000Z',
        },
        { expectedVersion: null },
      );
      const beforeMs = Date.now() - 1000;
      const exported = await runAsTestActor(
        'P-000003',
        () =>
          exportKeyDateExceptionsReportRecord(
            { format: 'json', kinds: ['past_due_unresolved'] },
            'P-000003',
            '2026-12-30',
          ),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      const afterMs = Date.now() + 1000;
      expect(exported.ok).toBe(true);
      const rows = JSON.parse(exported.content ?? '[]') as KeyDateException[];
      expect(rows.length).toBeGreaterThan(0);
      const firstTs = rows[0]!.detectedAt;
      expect(firstTs).not.toBe('2026-12-30T09:00:00.000Z');
      const parsedMs = Date.parse(firstTs);
      expect(parsedMs).toBeGreaterThanOrEqual(beforeMs);
      expect(parsedMs).toBeLessThanOrEqual(afterMs);
      for (const row of rows) {
        expect(row.detectedAt).toBe(firstTs);
      }
    }, 30_000);

    it('R1050: enforces two-tenant isolation with tampered IDs on listKeyDatesForMatterIds and listVisibleKeyDatesDiaryBatch', async () => {
      const ctxA = testTenantCtx('P-000001');
      const ctxB = makeTenantBCtx();
      const kdRepo = new TenantKeyDateRepository();
      const hrRepo = new TenantHrAndRbacRepository();
      const teamsB = await hrRepo.listAllTeams<Team>(ctxB);
      const teamBId = teamsB[0]?.id ?? 'TM-B-001';
      const matterBId = 'M-TB-R1050-ISO';
      const matterBNumber = 'TB-R1050-001';
      // Ensure client exists in Tenant B and insert directly via tenant B transaction
      await kdRepo.withTenantTransaction(ctxB, async (tx) => {
        const orgRes = await tx.query<{ id: string }>('SELECT id FROM public.organisations WHERE tenant_id = $1 LIMIT 1', [ctxB.tenantId]);
        const clientId = orgRes.rows[0]?.id ?? 'O-TB-CLIENT';
        await tx.query(
          `INSERT INTO public.matters (
             tenant_id, id, row_version, matter_number, title, client_type, client_id,
             practice_area_id, work_type_subcategory_id, status_id, current_stage_id,
             responsible_partner_id, responsible_fee_earner_id, team_id,
             risk_rating_id, conflict_check_status, is_staff_matter, has_ethical_wall,
             engagement_letter_status, created_at, updated_at,
             additional_client_ids_json, restricted_access_user_ids_json,
             fields_json, custom_fields_json, opening_record_json, milestones_json
           ) VALUES (
             $1, $2, 1, $3, 'Tenant B Matter', 'organisation', $4,
             'work_type.employment_and_hr', 'work_type.employment_and_hr_tribunal_claims',
             'matter_status.active', 'stage.open', 'P-000001', 'P-000001', $5,
             'risk_rating.low', 'Cleared', FALSE, FALSE, 'Signed & returned',
             NOW(), NOW(), '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '{}'::jsonb
           ) ON CONFLICT DO NOTHING`,
          [ctxB.tenantId, matterBId, matterBNumber, clientId, teamBId],
        );
        await tx.query(
          `INSERT INTO public.key_dates (
             tenant_id, id, matter_id, enquiry_id, key_date_type_id, category, title,
             due_date, is_critical, status, source, team_id,
             responsible_person_ids, verification_json,
             created_by_id, created_at, updated_by_id, updated_at, version
           ) VALUES (
             $1, 'KD-TB-R1050-ISO', $2, NULL,
             'limitation', 'limitation', 'Tenant B Secret Key Date',
             DATE '2027-04-01', FALSE, 'confirmed', 'manual', $3,
             '["P-000001"]'::jsonb, '{"required":false}'::jsonb,
             'P-000001', NOW(), 'P-000001', NOW(), 1
           ) ON CONFLICT DO NOTHING`,
          [ctxB.tenantId, matterBId, teamBId],
        );
      });

      const fromAForMatters = await kdRepo.listKeyDatesForMatterIds(
        ctxA,
        [matterBId],
        'P-000001',
        { hasRestrictedMatterAccess: true },
      );
      expect(fromAForMatters).toEqual([]);

      const fromABatch = await kdRepo.listVisibleKeyDatesDiaryBatch(ctxA, {
        viewerId: 'P-000001',
        hasRestrictedMatterAccess: true,
        permittedTeamIds: [teamBId],
        limit: 500,
      });
      expect(fromABatch.some((k) => k.id === 'KD-TB-R1050-ISO')).toBe(false);
    }, 30_000);

    it('R1052: preserves effectiveStatuses when awaitingVerificationOnly is enabled (default, selected, and allStatuses)', async () => {
      const ctx = testTenantCtx('P-000001');
      const matterRepo = new TenantMatterRepository();
      const kdRepo = new TenantKeyDateRepository();
      const hrRepo = new TenantHrAndRbacRepository();
      const teams = await hrRepo.listAllTeams<Team>(ctx);
      const feTeam = teams.find((t) => t.memberIds.includes('P-000002') || t.leadIds.includes('P-000002'))!;
      const matter = (await matterRepo.listVisibleMatters<Matter>(ctx, { viewerId: 'P-000001', hasRestrictedMatterAccess: true, limit: 1 }))[0]!;

      const mk = (id: string, status: KeyDate['status']): KeyDate => ({
        id,
        matterId: matter.id,
        keyDateTypeId: 'limitation',
        category: 'limitation',
        title: `R1052 ${id}`,
        dueDate: '2027-03-02',
        status,
        source: 'manual',
        isCritical: false,
        teamId: feTeam.id,
        responsiblePersonIds: ['P-000002'],
        verification: { required: false },
        version: 1,
        createdById: 'P-000001',
        createdAt: '2026-12-01T09:00:00.000Z',
        updatedById: 'P-000001',
        updatedAt: '2026-12-01T09:00:00.000Z',
      });
      await kdRepo.putKeyDate(ctx, mk('KD-R1052-CONF', 'confirmed'), { expectedVersion: null });
      await kdRepo.putKeyDate(ctx, mk('KD-R1052-MET', 'met'), { expectedVersion: null });
      await kdRepo.putKeyDate(ctx, mk('KD-R1052-AWAIT', 'awaiting_verification'), { expectedVersion: null });

      // 1. Default statuses + awaitingVerificationOnly
      const withDefault = await runAsTestActor(
        'P-000003',
        () =>
          loadKeyDatesPageData('P-000003', {
            allTeams: true,
            from: '2027-03-02',
            to: '2027-03-02',
            todayIso: '2026-12-30',
            awaitingVerificationOnly: true,
          }),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(withDefault.effectiveStatuses).toEqual(['provisional', 'awaiting_verification', 'confirmed']);
      expect(withDefault.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1052-AWAIT')).toBe(true);
      expect(withDefault.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1052-CONF')).toBe(false);
      expect(withDefault.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1052-MET')).toBe(false);
      expect(withDefault.initialDiaryEntries.every((e) => e.status === 'awaiting_verification')).toBe(true);

      // 2. Selected statuses: ['met'] + awaitingVerificationOnly
      const withSelected = await runAsTestActor(
        'P-000003',
        () =>
          loadKeyDatesPageData('P-000003', {
            allTeams: true,
            statuses: ['met'],
            from: '2027-03-02',
            to: '2027-03-02',
            todayIso: '2026-12-30',
            awaitingVerificationOnly: true,
          }),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(withSelected.effectiveStatuses).toEqual(['met']);
      expect(withSelected.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1052-AWAIT')).toBe(true);
      expect(withSelected.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1052-CONF')).toBe(false);
      expect(withSelected.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1052-MET')).toBe(false);
      expect(withSelected.initialDiaryEntries.every((e) => e.status === 'awaiting_verification')).toBe(true);

      // 3. allStatuses: true + awaitingVerificationOnly
      const withAll = await runAsTestActor(
        'P-000003',
        () =>
          loadKeyDatesPageData('P-000003', {
            allTeams: true,
            allStatuses: true,
            from: '2027-03-02',
            to: '2027-03-02',
            todayIso: '2026-12-30',
            awaitingVerificationOnly: true,
          }),
        { roles: ['risk_compliance'], mfaVerified: true },
      );
      expect(withAll.effectiveStatuses).toEqual([]);
      expect(withAll.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1052-AWAIT')).toBe(true);
      expect(withAll.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1052-CONF')).toBe(false);
      expect(withAll.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1052-MET')).toBe(false);
      expect(withAll.initialDiaryEntries.every((e) => e.status === 'awaiting_verification')).toBe(true);
    }, 30_000);

    it('R1053: falls back to default teams when requested teams are unpermitted, and narrows mixed requests to permitted teams only', async () => {
      const ctx = testTenantCtx('P-000001');
      const matterRepo = new TenantMatterRepository();
      const kdRepo = new TenantKeyDateRepository();
      const hrRepo = new TenantHrAndRbacRepository();
      const teams = await hrRepo.listAllTeams<Team>(ctx);
      const expectedOwnTeamIds = teams
        .filter((t) => t.memberIds.includes('P-000002') || t.leadIds.includes('P-000002'))
        .map((t) => t.id);
      const feTeam = teams.find((t) => expectedOwnTeamIds.includes(t.id))!;
      const otherTeam = teams.find(
        (t) =>
          t.active &&
          !t.memberIds.includes('P-000002') &&
          !t.leadIds.includes('P-000002'),
      )!;
      expect(feTeam).toBeDefined();
      expect(otherTeam).toBeDefined();
      const matter = (await matterRepo.listVisibleMatters<Matter>(ctx, { viewerId: 'P-000001', hasRestrictedMatterAccess: true, limit: 1 }))[0]!;

      const mk = (id: string, teamId: string): KeyDate => ({
        id,
        matterId: matter.id,
        keyDateTypeId: 'limitation',
        category: 'limitation',
        title: `R1053 ${id}`,
        dueDate: '2027-03-03',
        status: 'confirmed',
        source: 'manual',
        isCritical: false,
        teamId,
        responsiblePersonIds: ['P-000002'],
        verification: { required: false },
        version: 1,
        createdById: 'P-000001',
        createdAt: '2026-12-01T09:00:00.000Z',
        updatedById: 'P-000001',
        updatedAt: '2026-12-01T09:00:00.000Z',
      });
      await kdRepo.putKeyDate(ctx, mk('KD-R1053-OWN', feTeam.id), { expectedVersion: null });
      await kdRepo.putKeyDate(ctx, mk('KD-R1053-OTHER', otherTeam.id), { expectedVersion: null });

      // 1. Unpermitted-only request falls back to default teams for both query and highlighted buttons
      const unpermittedOnly = await runAsTestActor(
        'P-000002',
        () =>
          loadKeyDatesPageData('P-000002', {
            teamIds: [otherTeam.id],
            from: '2027-03-03',
            to: '2027-03-03',
            todayIso: '2026-12-30',
          }),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(unpermittedOnly.effectiveTeamIds).toEqual(expectedOwnTeamIds);
      expect(unpermittedOnly.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1053-OWN')).toBe(true);
      expect(unpermittedOnly.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1053-OTHER')).toBe(false);

      // 2. Mixed request queries and highlights only permitted teams
      const mixed = await runAsTestActor(
        'P-000002',
        () =>
          loadKeyDatesPageData('P-000002', {
            teamIds: [feTeam.id, otherTeam.id],
            from: '2027-03-03',
            to: '2027-03-03',
            todayIso: '2026-12-30',
          }),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(mixed.effectiveTeamIds).toEqual([feTeam.id]);
      expect(mixed.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1053-OWN')).toBe(true);
      expect(mixed.initialDiaryEntries.some((e) => e.keyDateId === 'KD-R1053-OTHER')).toBe(false);

      // 3. Direct query service still returns nothing for an unpermitted team
      const directService = await runAsTestActor(
        'P-000002',
        () =>
          queryKeyDatesTeamDiaryPageRecord(
            { teamIds: [otherTeam.id], from: '2027-03-03', to: '2027-03-03' },
            'P-000002',
            '2026-12-30',
          ),
        { roles: ['fee_earner'], mfaVerified: false },
      );
      expect(directService.entries).toEqual([]);
      expect(directService.totalCount).toBe(0);
    }, 30_000);
  });
});
